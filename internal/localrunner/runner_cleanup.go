package localrunner

// The run's teardown: what a stop removes, in the order it must be removed.
//
// It lives beside runner.go rather than inside it because the repository caps a
// tracked Go file at 2000 lines (gov-verify-rubric's file-budgets check) and the
// runner's own file had grown past it. The code is unchanged: same functions,
// same order, same messages.

import (
	"context"
	"sort"
	"strings"
	"sync"
	"time"
)

// cleanupFunc removes everything the run created. It closes the start ledger
// first, so no new container is started while the teardown runs and every start
// already in flight is waited for instead of raced. It then drains and stops the
// delivery engine while the containers can still accept a delivery that is in
// flight; then it stops accepting requests, then force-removes the containers
// (which also aborts an in-flight RIE invocation), then closes any transport
// connections that are still open. The order matters: waiting for a graceful
// HTTP shutdown before touching Docker can consume the whole cleanup budget and
// leave containers and the network behind when a handler is still running.
func (r *Runner) cleanupFunc() func() {
	return func() {
		// A stop that lands while a `docker run` is with the daemon must wait
		// for that start: the daemon finishes the create on its own schedule,
		// after the client's context was canceled, and a sweep that ran
		// earlier would list the run before the container existed and then
		// leave it running with the network it is attached to (THE-3878).
		r.closeStarts()
		if r.delivery != nil {
			stopCtx, cancel := context.WithTimeout(context.Background(), cleanupStepTimeout)
			if err := r.delivery.Stop(stopCtx); err != nil {
				r.logf("delivery engine shutdown: %v", err)
			}
			cancel()
		}
		if r.webSocketManagement != nil {
			r.webSocketManagement.close()
		}
		for _, listener := range r.listeners {
			_ = listener.Close() //nolint:errcheck // shutting down the run's own listeners
		}
		r.removeRunContainers()
		for _, server := range r.servers {
			_ = server.Close() //nolint:errcheck // abort connections whose containers are gone
		}
		if !r.sharedNetwork {
			r.removeRunNetwork()
		}
		r.stopIAMPlane()
		r.cleanRunScratch()
	}
}

// removeRunContainers removes every container the run created.
//
// It waits for the starts the stop interrupted first, because a `docker run`
// whose client context was canceled can still create its container: the daemon
// had already been asked. The sweep then lists by the run label, removes what it
// found, and lists again until a listing returns nothing of the run's, so a
// container the daemon created while the sweep was running is caught by the
// listing after it. Tracked names are attempted once each, so a failed listing
// cannot leak a known container; a container without the run's label is never
// named by either source and is therefore never touched.
//
// Whatever survives the cleanup deadline is reported with the last failure; it
// is never swallowed.
func (r *Runner) removeRunContainers() {
	deadline := time.Now().Add(cleanupTimeout)
	r.awaitInterruptedStarts(deadline)
	attempted := map[string]struct{}{}
	var lastFailure error
	var lastListFailure error
	var remaining []string
	for {
		listed, listErr := r.listRunContainers(deadline)
		switch {
		case listErr != nil:
			lastListFailure = listErr
		default:
			lastListFailure = nil
			remaining = listed
		}
		attempts := r.containerRemovalAttempts(listed, attempted)
		if len(attempts) == 0 {
			break
		}
		removed, failure := r.removeContainersNamed(attempts, attempted, deadline)
		if failure != nil {
			lastFailure = failure
		}
		if len(listed) > 0 && removed == 0 {
			// Nothing this pass removed: give Docker a moment instead of asking
			// again immediately, and stop at the deadline rather than spin.
			time.Sleep(cleanupRetryPause)
		}
		if time.Until(deadline) <= 0 {
			break
		}
	}
	if len(remaining) > 0 {
		r.logf("cleanup: %d container(s) of the run survived the cleanup deadline: %s (last failure: %v)",
			len(remaining), joinNames(remaining), lastFailure)
	}
	if lastListFailure != nil {
		// A listing that failed is never read as a clean run: the sweep removed
		// every container the run's own records named, and that is all it can
		// claim.
		r.logf("cleanup: the run's containers could not be listed: %v", lastListFailure)
	}
	for _, process := range r.invokers {
		process.closeRuntimeAPI()
	}
	r.removeRunImages(deadline)
	r.invokers = map[string]*FunctionProcess{}
	r.backends = map[string]backendProcess{}
}

// listRunContainers names the containers carrying this run's label, and in a lane
// the containers carrying the lane's marker as well.
//
// The two selectors are both required, so the sweep enumerates exactly this run's
// objects in this lane: a container of another run that carries the lane's marker
// is that run's, and is left for its own teardown or for the next start's recovery
// (lane_recovery.go). The lane label is in the selector because the run label alone
// was not the whole of "what this run created in this lane": a container whose
// creation completed after the sweep's last listing carried both labels and was
// enumerated by neither pass (THE-3888), and a listing by both is what makes the
// object visible in every state - running, exited, restarting.
func (r *Runner) listRunContainers(deadline time.Time) ([]string, error) {
	listCtx, cancel := cleanupOperationContext(deadline)
	defer cancel()
	return r.docker.ListContainersByLabels(listCtx, r.teardownLabels())
}

// teardownLabels are the labels that identify one run's own objects: the run label
// every object the run created carries, and - in a lane - the lane's marker.
func (r *Runner) teardownLabels() []string {
	labels := []string{labelRun + "=" + r.runID}
	if marker := strings.TrimSpace(r.options.LaneMarker); marker != "" {
		labels = append(labels, labelLane+"="+marker)
	}
	return labels
}

// networkGateLabels are the labels that answer "does anything of this run or this
// lane still hold the network": the lane's marker when the run is in a lane, and
// the run's own label otherwise.
//
// The lane is the unit because the network is the lane's: one bridge serves every
// run the lane holds, so it is only removable when no container carrying the
// lane's marker is attached to it. Listing by the marker catches the containers
// the sweep is not entitled to remove, which is what turns "the network would not
// come off" into "the network was not attempted".
func (r *Runner) networkGateLabels() []string {
	if marker := strings.TrimSpace(r.options.LaneMarker); marker != "" {
		return []string{labelLane + "=" + marker}
	}
	return []string{labelRun + "=" + r.runID}
}

// trackedContainerNames names the containers the run's own maps remember.
func (r *Runner) trackedContainerNames() []string {
	names := make([]string, 0, len(r.invokers)+len(r.backends))
	for _, process := range r.invokers {
		if process == nil || process.Container == "" {
			continue
		}
		names = append(names, process.Container)
	}
	for _, backend := range r.backends {
		if backend.Container == "" {
			continue
		}
		names = append(names, backend.Container)
	}
	sort.Strings(names)
	return names
}

// containerRemovalAttempts decides which containers this pass removes: every
// name a listing returned - a listing is proof the container exists now - and
// each tracked name once, so a tracking map that outlived the container cannot
// keep the sweep running.
func (r *Runner) containerRemovalAttempts(listed []string, attempted map[string]struct{}) []string {
	attempts := make([]string, 0, len(listed)+len(r.invokers)+len(r.backends))
	seen := map[string]struct{}{}
	for _, name := range listed {
		if name == "" {
			continue
		}
		if _, duplicate := seen[name]; duplicate {
			continue
		}
		seen[name] = struct{}{}
		attempts = append(attempts, name)
	}
	for _, name := range r.trackedContainerNames() {
		if _, duplicate := seen[name]; duplicate {
			continue
		}
		if _, done := attempted[name]; done {
			continue
		}
		seen[name] = struct{}{}
		attempts = append(attempts, name)
	}
	sort.Strings(attempts)
	return attempts
}

// removeContainersNamed force-removes the given containers and reports how many
// removals succeeded and the last failure.
func (r *Runner) removeContainersNamed(names []string, attempted map[string]struct{}, deadline time.Time) (int, error) {
	var removed int
	var removedMu sync.Mutex
	var failure error
	var failureMu sync.Mutex
	var wait sync.WaitGroup
	for _, name := range names {
		attempted[name] = struct{}{}
		wait.Add(1)
		go func(name string) {
			defer wait.Done()
			removeCtx, cancel := cleanupOperationContext(deadline)
			defer cancel()
			if err := r.docker.RemoveContainer(removeCtx, name); err != nil {
				failureMu.Lock()
				failure = err
				failureMu.Unlock()
				return
			}
			removedMu.Lock()
			removed++
			removedMu.Unlock()
		}(name)
	}
	wait.Wait()
	return removed, failure
}

// removeRunNetwork removes the run's own network, once every container carrying
// the run's label - or, in a lane, the lane's marker - is gone.
//
// The gate is a listing, not an assumption: the network's removal is attempted
// only when a listing by the lane's marker (the run's label outside a lane) returns
// nothing, so a container that survived the sweep is reported by identifier instead
// of being mistaken for one the sweep removed. Docker refuses to remove a network
// that still has an endpoint, and that refusal is the evidence that a container of
// the run survived; a refused removal with nothing enumerated is reported on its own
// terms, because nothing else can explain it.
func (r *Runner) removeRunNetwork() {
	gateCtx, cancelGate := context.WithTimeout(context.Background(), cleanupStepTimeout)
	remaining, listErr := r.docker.ListContainersByLabels(gateCtx, r.networkGateLabels())
	cancelGate()
	if listErr != nil {
		r.logf("cleanup: network %s was not removed: what still holds it could not be listed: %v", r.network, listErr)
		return
	}
	if len(remaining) > 0 {
		r.logf("cleanup: network %s was not removed: %d container(s) still attached, carrying %s: %s",
			r.network, len(remaining), strings.Join(r.networkGateLabels(), " "), joinNames(remaining))
		return
	}
	networkCtx, cancel := context.WithTimeout(context.Background(), cleanupStepTimeout)
	defer cancel()
	if err := r.docker.RemoveNetwork(networkCtx, r.network); err != nil {
		r.logf("cleanup: network %s was not removed: %v", r.network, err)
	}
}

// removeRunImages removes every image the run built for a container-image
// function, including one whose function failed before it was tracked.
func (r *Runner) removeRunImages(deadline time.Time) {
	removed := map[string]struct{}{}
	imageCtx, cancel := cleanupOperationContext(deadline)
	images, err := r.docker.ListImages(imageCtx, labelRun+"="+r.runID)
	cancel()
	if err == nil {
		for _, image := range images {
			removed[image] = struct{}{}
		}
	}
	for _, tag := range r.builtImages {
		removed[tag] = struct{}{}
	}
	for image := range removed {
		removeCtx, removeCancel := cleanupOperationContext(deadline)
		// A run's own teardown counts nothing, so an image the daemon refuses to remove
		// is not reported here: the sweep that counts what it removed is `down`, and it
		// reads this error.
		_ = r.docker.RemoveImage(removeCtx, image) //nolint:errcheck // a run's teardown counts nothing; `down` reports refusals
		removeCancel()
	}
	r.builtImages = map[string]string{}
}

// cleanupOperationContext returns a context bounded by both the remaining
// run-wide budget and one step, so a single slow Docker call cannot consume the
// budget needed to remove the rest.
func cleanupOperationContext(deadline time.Time) (context.Context, context.CancelFunc) {
	remaining := time.Until(deadline)
	if remaining <= 0 {
		remaining = time.Millisecond
	}
	if remaining > cleanupStepTimeout {
		remaining = cleanupStepTimeout
	}
	return context.WithTimeout(context.Background(), remaining)
}
