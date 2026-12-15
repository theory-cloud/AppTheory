package localrunner

import (
	"errors"
	"sort"
	"strings"
	"sync"
	"time"
)

// errRunClosing reports a container start the teardown refused: the run is
// shutting down and the teardown has already listed what exists, so a container
// created now would be one it never looks for again.
var errRunClosing = errors.New("the run is shutting down, so no container is started")

// startLedger counts the container starts a run has in flight.
//
// A `docker run` is not over when the client's context is canceled: the daemon
// may already have accepted the create, and it finishes it on its own schedule.
// The container then exists while no listing the teardown ran has seen it, which
// is how a stop left one function container and its network behind (THE-3878).
// The ledger is what the teardown waits on: a start is recorded before the
// daemon is asked and released after it has answered, so the teardown can wait
// for every start the stop interrupted, and a start that would begin after that
// wait is refused instead of creating a container nothing will sweep.
type startLedger struct {
	mu      sync.Mutex
	names   map[string]int
	closing bool
	changed chan struct{}
}

func newStartLedger() *startLedger {
	return &startLedger{names: map[string]int{}, changed: make(chan struct{})}
}

// begin records one start in flight, or refuses it once the run is closing.
func (l *startLedger) begin(name string) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.closing {
		return errRunClosing
	}
	l.names[name]++
	l.notify()
	return nil
}

// end releases one start. A start that never began is not an error: end is the
// counterpart of a begin a caller may have skipped.
func (l *startLedger) end(name string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if count := l.names[name]; count > 1 {
		l.names[name] = count - 1
	} else {
		delete(l.names, name)
	}
	l.notify()
}

// close refuses every later start. The starts already recorded stay on the
// ledger until they answer, because the daemon may still be creating them.
func (l *startLedger) close() {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.closing = true
	l.notify()
}

// pending lists the containers whose start has not answered yet, sorted.
func (l *startLedger) pending() []string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.pendingLocked()
}

func (l *startLedger) pendingLocked() []string {
	names := make([]string, 0, len(l.names))
	for name := range l.names {
		names = append(names, name)
	}
	sort.Strings(names)
	return names
}

// wait returns when no start is in flight, or at the deadline with the starts
// that never answered. The caller reports those; they are not assumed removed.
func (l *startLedger) wait(deadline time.Time) []string {
	for {
		l.mu.Lock()
		pending := l.pendingLocked()
		changed := l.changed
		l.mu.Unlock()
		if len(pending) == 0 {
			return nil
		}
		remaining := time.Until(deadline)
		if remaining <= 0 {
			return pending
		}
		timer := time.NewTimer(remaining)
		select {
		case <-changed:
			timer.Stop()
		case <-timer.C:
			return l.pending()
		}
	}
}

// notify wakes every waiter. The caller holds the lock.
func (l *startLedger) notify() {
	close(l.changed)
	l.changed = make(chan struct{})
}

// recordStart puts one container start on the run's ledger and returns the
// function that releases it. A runner assembled by hand - a unit test of one
// start - has no ledger, so its starts are neither waited for nor refused.
func (r *Runner) recordStart(name string) (func(), error) {
	if r.starts == nil {
		return func() {}, nil
	}
	if err := r.starts.begin(name); err != nil {
		return nil, err
	}
	return func() { r.starts.end(name) }, nil
}

// closeStarts refuses every start that has not begun yet.
func (r *Runner) closeStarts() {
	if r.starts != nil {
		r.starts.close()
	}
}

// awaitInterruptedStarts waits, bounded by the cleanup deadline, for the
// container starts the stop interrupted. It says what it waits for before it
// waits, because that line is how a caller sees the teardown holding a stop for
// a start instead of sweeping past it.
func (r *Runner) awaitInterruptedStarts(deadline time.Time) {
	if r.starts == nil {
		return
	}
	if pending := r.starts.pending(); len(pending) > 0 {
		r.logf("%s%d interrupted container start(s) before removing the run's containers: %s",
			cleanupWaitLogPrefix, len(pending), joinNames(pending))
	}
	if pending := r.starts.wait(deadline); len(pending) > 0 {
		r.logf("cleanup: %d interrupted container start(s) did not answer before the cleanup deadline: %s; sweeping what exists",
			len(pending), joinNames(pending))
	}
}

// joinNames formats a list of container names for one log line.
func joinNames(names []string) string {
	return strings.Join(names, ", ")
}
