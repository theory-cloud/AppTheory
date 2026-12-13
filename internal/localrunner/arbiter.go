package localrunner

// Memory-aware admission.
//
// This file is the mechanism behind `local-harness-lane` v0.1 rules L3 to L7, and
// it names no application: a harness states what its stack reserves, and the runner
// admits it only if the engine can hold it beside the lanes already running.
//
//   - **L3 (one book per engine).** The key is the identifier the daemon reports
//     for itself. The registry is one directory per engine under the runner's own
//     cache root, `<cache root>/arbiter/<engine identifier>/`. A lane writes
//     exactly one record, its own, creates it in one step, and removes only that
//     record. The endpoint a lane reached the daemon through is recorded for the
//     log and is never the key.
//   - **L4 (arithmetic, recorded).** A lane is admitted only if
//     `usage + reserved by live other lanes + own reserve` is at most
//     `floor(0.75 x engine memory limit)`. The lane reserves first and then
//     re-reads every live record, giving up its own record if the total would pass
//     the fraction, so a race can only under-admit.
//   - **L5 (a dead owner is ignored and left in place).** A reservation is live
//     only while a process exists with its recorded pid and start time. A live pid
//     with a different start time is a reused pid, so that record is dead. No lane
//     removes another lane's record.
//   - **L6 (an unreadable record counts as the default and is reported).** It is
//     never deleted, and the runner prints one manual remedy for one named record.
//   - **L7 (every command compares the daemon's identity).** Before each command a
//     lane runs, the runner reads the daemon's identity and refuses the command if
//     it differs from the lane's engine.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"syscall"
	"time"
)

const (
	// defaultLaneReserveBytes is what a process that declares nothing is assumed
	// to need. It describes no application: it is measured on this repository's own
	// examples harness (see docs/reference/local-runner-configuration.md) and is the
	// only memory figure in AppTheory.
	//
	// Measured on darwin/arm64 with an 11.66 GiB engine, over 92 one-second samples:
	// one row's stack peaks at 173.1 MiB, its heaviest single container at
	// 185.9 MiB, and two overlapping row stacks peak at 359.0 MiB. The default is
	// one power of two above that peak.
	defaultLaneReserveBytes int64 = 512 << 20

	// laneAdmissionWait is how long an admission waits before it is refused. A
	// stack this runner starts takes seconds to a couple of minutes to come up, so a
	// wait shorter than that would refuse a lane that only had to let a sibling
	// finish; a longer one would hide a real shortage behind a hang.
	laneAdmissionWait = 5 * time.Minute

	// laneAdmissionPoll is how often a waiting admission re-reads the engine.
	laneAdmissionPoll = 2 * time.Second

	// laneArbiterDirName is the registry's directory name under the cache root.
	laneArbiterDirName = "arbiter"
)

// Reservation is one lane's claim on one engine: the record the contract fixes.
type Reservation struct {
	Version      string    `json:"version"`
	Kind         string    `json:"kind"`
	LaneID       string    `json:"lane_id"`
	EngineID     string    `json:"engine_id"`
	ReserveBytes int64     `json:"reserve_bytes"`
	Owner        LaneOwner `json:"owner"`
	CreatedAt    string    `json:"created_at"`
}

// AdmissionDecision is one admission decision, with every number it used.
type AdmissionDecision struct {
	Version          string     `json:"version"`
	Kind             string     `json:"kind"`
	LaneID           string     `json:"lane_id"`
	Engine           LaneEngine `json:"engine"`
	MemoryLimitBytes int64      `json:"memory_limit_bytes"`
	UsageBytes       int64      `json:"usage_bytes"`
	ReservedByOthers int64      `json:"reserved_by_others_bytes"`
	OwnReserveBytes  int64      `json:"own_reserve_bytes"`
	Fraction         float64    `json:"fraction"`
	Decision         string     `json:"decision"`
	WaitedMS         int64      `json:"waited_ms"`
	DecidedAt        string     `json:"decided_at"`
	Reason           string     `json:"reason,omitempty"`
	// Notes carry what the decision saw and did not count, so a refusal names the
	// record an operator has to look at.
	Notes []string `json:"-"`
}

// JSON renders the record a harness reads.
func (decision *AdmissionDecision) JSON() ([]byte, error) {
	return json.MarshalIndent(decision, "", "  ")
}

// Summary names the decision for a log line or a table.
func (decision *AdmissionDecision) Summary() string {
	line := fmt.Sprintf("%s: %s engine=%s limit=%d usage=%d others=%d own=%d fraction=%.2f waited=%dms",
		decision.LaneID, decision.Decision, decision.Engine.ID, decision.MemoryLimitBytes,
		decision.UsageBytes, decision.ReservedByOthers, decision.OwnReserveBytes,
		decision.Fraction, decision.WaitedMS)
	if decision.Reason != "" {
		line += " (" + decision.Reason + ")"
	}
	return line
}

// AdmissionRequest states one lane's claim.
type AdmissionRequest struct {
	LaneID string
	// Reserve is what the stack declares. Nil takes the runner's default reserve,
	// which is what a process that declares nothing is assumed to need. A declared
	// zero is not a declaration and is refused.
	Reserve *int64
	// Root is the runner's cache root. Empty reads the user cache directory.
	Root       string
	DockerHost string
	Arch       string
	// Owner is the lane's own owner record. A claim belongs to a lane, so its owner
	// is the lane's owner: the same pid, start instant and marker, which is what
	// makes a claim removable by its lane and by nothing else.
	Owner *LaneOwner
	// OwnerPID is the process whose lifetime the claim lasts, for a claim that is
	// not a lane's (a run outside a lane reserves under its own process). Zero
	// reads the invoking process's parent, which is the harness.
	OwnerPID       int
	OwnerStartedAt string
	// Wait bounds how long a claim that does not fit waits. Zero uses
	// laneAdmissionWait.
	Wait   time.Duration
	Stdout io.Writer

	// The seams below are what this package's tests use. No flag, environment
	// variable or harness argument reaches them.
	engine func(ctx context.Context) (EngineInfo, error)
	usage  func(ctx context.Context) (int64, error)
	now    func() time.Time
	pause  func(ctx context.Context, d time.Duration) error
	// notify receives every decision the attempt reaches, including a decision
	// that had to wait, so the wait is reported and not only its outcome.
	notify func(*AdmissionDecision)
}

// Admission is an admitted lane's hold on the registry.
type Admission struct {
	Decision *AdmissionDecision
	dir      string
	path     string
	owner    LaneOwner
}

// Release removes this lane's own record, and only when it is still the record this
// admission wrote.
func (admission *Admission) Release() error {
	if admission == nil || admission.path == "" {
		return nil
	}
	record, err := readReservation(admission.path)
	if err != nil {
		// An unreadable record of our own is still ours: it is this invocation's
		// path, and this invocation wrote it.
		if removeErr := os.Remove(admission.path); removeErr != nil && !errors.Is(removeErr, os.ErrNotExist) {
			return fmt.Errorf("remove our own reservation %s: %w", admission.path, removeErr)
		}
		return nil
	}
	if record.Owner.Marker != admission.owner.Marker {
		return fmt.Errorf("the reservation at %s carries marker %q, not this lane's: it is not removed", admission.path, record.Owner.Marker)
	}
	if removeErr := os.Remove(admission.path); removeErr != nil && !errors.Is(removeErr, os.ErrNotExist) {
		return fmt.Errorf("remove our own reservation %s: %w", admission.path, removeErr)
	}
	return nil
}

// CacheRoot is the runner's cache root: the directory lanes live under is
// `<cache root>/lanes`, and the reservation registry is `<cache root>/arbiter`.
// A caller that names a lanes root therefore names a cache root one level up, which
// is why this is derived in one place.
func CacheRoot(laneRoot string) (string, error) {
	if strings.TrimSpace(laneRoot) == "" {
		return ArbiterRoot()
	}
	absolute, err := filepath.Abs(strings.TrimSpace(laneRoot))
	if err != nil {
		return "", fmt.Errorf("resolve the lanes root %s: %w", laneRoot, err)
	}
	return filepath.Dir(absolute), nil
}

// ArbiterRoot is the fixed host cache root the registry lives under.
func ArbiterRoot() (string, error) {
	cache, err := os.UserCacheDir()
	if err != nil {
		return "", fmt.Errorf("read the user cache directory: %w", err)
	}
	return filepath.Join(cache, "apptheory-local"), nil
}

// arbiterDirectory is the one directory per engine the registry keeps.
func arbiterDirectory(root, engineID string) string {
	return filepath.Join(root, laneArbiterDirName, engineID)
}

// AdmitLane reserves, re-reads every live record, and admits the lane only if the
// engine can hold it beside them.
func AdmitLane(ctx context.Context, req AdmissionRequest) (*Admission, error) {
	laneID := strings.TrimSpace(req.LaneID)
	if !LaneIDValid(laneID) {
		return nil, fmt.Errorf("lane id %q is not a lane identifier", laneID)
	}
	reserve := defaultLaneReserveBytes
	if req.Reserve != nil {
		switch {
		case *req.Reserve < 0:
			return nil, fmt.Errorf("a reserve of %d bytes is not a declaration", *req.Reserve)
		case *req.Reserve == 0:
			return nil, fmt.Errorf("a reserve of zero is not a declaration: state what this stack reserves, or omit it to take the runner's default of %d bytes", defaultLaneReserveBytes)
		}
		reserve = *req.Reserve
	}
	engine, err := admissionEngine(ctx, &req)
	if err != nil {
		return nil, err
	}
	root := req.Root
	if strings.TrimSpace(root) == "" {
		defaultRoot, rootErr := ArbiterRoot()
		if rootErr != nil {
			return nil, rootErr
		}
		root = defaultRoot
	}
	dir := arbiterDirectory(root, engine.ID)
	if mkdirErr := os.MkdirAll(dir, 0o750); mkdirErr != nil {
		// The registry is the one thing admission cannot do without, so the message
		// names the requirement rather than only the failed path: a host whose cache
		// directory is not writable stops every admission, including the default
		// reserve a run outside a lane makes for itself.
		return nil, fmt.Errorf("create the reservation registry %s: %w; a reservation needs a writable cache directory, which is the user cache directory unless the lane root names another", dir, mkdirErr)
	}
	owner, err := admissionOwner(&req, laneID)
	if err != nil {
		return nil, err
	}
	admission := &Admission{dir: dir, path: filepath.Join(dir, laneID+laneRecordSuffix), owner: owner}
	wait := req.Wait
	if wait <= 0 {
		wait = laneAdmissionWait
	}
	started := admissionNow(&req)
	decision, err := admissionAttempt(ctx, &req, admission, engine, reserve, started, wait)
	if err != nil {
		return nil, err
	}
	admission.Decision = decision
	if decision.Decision != laneAdmitted {
		return admission, nil
	}
	return admission, nil
}

// admissionOwner resolves the owner a claim is written under: the lane's own owner
// when the caller supplied it, and otherwise the process the caller named.
func admissionOwner(req *AdmissionRequest, laneID string) (LaneOwner, error) {
	if req.Owner != nil {
		owner := *req.Owner
		if owner.PID <= 0 || !laneMarkerValid(owner.Marker) {
			return LaneOwner{}, fmt.Errorf("the lane's owner record (%d, %q) is not an owner: it needs a live pid and a lane marker", owner.PID, owner.Marker)
		}
		return owner, nil
	}
	return laneOwner(req.OwnerPID, req.OwnerStartedAt, laneID)
}

// laneMarkerValid reports whether a marker is one this runner mints.
func laneMarkerValid(marker string) bool {
	trimmed := strings.TrimSpace(marker)
	if !strings.HasPrefix(trimmed, "lane:") {
		return false
	}
	parts := strings.Split(trimmed, ":")
	if len(parts) != 3 || parts[1] == "" || len(parts[2]) != laneMarkerPattern {
		return false
	}
	for _, char := range parts[2] {
		digit := char >= '0' && char <= '9'
		letter := char >= 'a' && char <= 'f'
		if !digit && !letter {
			return false
		}
	}
	return true
}

// admissionAttempt reserves first, then re-reads every live record, and gives up its
// own record whenever the total would pass the fraction.
func admissionAttempt(ctx context.Context, req *AdmissionRequest, admission *Admission, engine EngineInfo, reserve int64, started time.Time, wait time.Duration) (*AdmissionDecision, error) {
	limit := int64(math.Floor(LaneAdmissionFraction * float64(engine.MemoryLimitBytes)))
	deadline := started.Add(wait)
	for {
		if err := writeReservation(admission, engine.ID, reserve, admissionNow(req)); err != nil {
			return nil, err
		}
		others, notes, err := liveReservationTotal(admission)
		if err != nil {
			return nil, err
		}
		usage, err := admissionUsage(ctx, req)
		if err != nil {
			return nil, err
		}
		decision := &AdmissionDecision{
			Version:          LaneRecordVersion,
			Kind:             AdmissionDecisionKind,
			LaneID:           admission.LaneID(),
			Engine:           LaneEngine{ID: engine.ID, Architecture: engine.Architecture},
			MemoryLimitBytes: engine.MemoryLimitBytes,
			UsageBytes:       usage,
			ReservedByOthers: others,
			OwnReserveBytes:  reserve,
			Fraction:         LaneAdmissionFraction,
			DecidedAt:        admissionNow(req).UTC().Format(laneInstantLayout),
			Notes:            notes,
		}
		total := usage + others + reserve
		if total <= limit {
			decision.Decision = laneAdmitted
			decision.WaitedMS = admissionNow(req).Sub(started).Milliseconds()
			admissionNotify(req, decision)
			return decision, nil
		}
		// This lane gives up its own record before it waits, so a lane that cannot
		// be admitted never holds a claim another lane must count.
		if releaseErr := admission.Release(); releaseErr != nil {
			return nil, releaseErr
		}
		now := admissionNow(req)
		if !now.Before(deadline) {
			decision.Decision = laneRefused
			decision.WaitedMS = now.Sub(started).Milliseconds()
			decision.Reason = fmt.Sprintf(
				"usage %d + reserved by live lanes %d + own reserve %d = %d exceeds floor(%.2f x %d) = %d after waiting %s",
				usage, others, reserve, total, LaneAdmissionFraction, engine.MemoryLimitBytes, limit, now.Sub(started).Round(time.Second))
			admissionNotify(req, decision)
			return decision, nil
		}
		decision.Decision = laneQueued
		decision.WaitedMS = now.Sub(started).Milliseconds()
		admissionNotify(req, decision)
		if pauseErr := admissionPause(ctx, req, laneAdmissionPoll); pauseErr != nil {
			decision.Decision = laneRefused
			decision.Reason = "the wait was interrupted"
			return decision, nil
		}
	}
}

// The three decisions the contract names.
const (
	laneAdmitted = "admitted"
	laneQueued   = "queued"
	laneRefused  = "refused"
)

// LaneID reports the lane the admission holds.
func (admission *Admission) LaneID() string {
	return strings.TrimSuffix(filepath.Base(admission.path), laneRecordSuffix)
}

// LaneRecordSuffix is the suffix every registry record carries.
const laneRecordSuffix = ".json"

// writeReservation creates this lane's own record in one step.
func writeReservation(admission *Admission, engineID string, reserve int64, now time.Time) error {
	record := &Reservation{
		Version:      LaneRecordVersion,
		Kind:         ReservationKind,
		LaneID:       admission.LaneID(),
		EngineID:     engineID,
		ReserveBytes: reserve,
		Owner:        admission.owner,
		CreatedAt:    now.UTC().Format(laneInstantLayout),
	}
	encoded, err := json.MarshalIndent(record, "", "  ")
	if err != nil {
		return fmt.Errorf("encode the reservation: %w", err)
	}
	// One step: the record appears complete or not at all, and a record that
	// another process holds is not overwritten.
	file, err := os.OpenFile(admission.path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		if errors.Is(err, os.ErrExist) {
			return fmt.Errorf("lane %s already holds a reservation at %s; take it down or choose another id", admission.LaneID(), admission.path)
		}
		return fmt.Errorf("create the reservation %s: %w", admission.path, err)
	}
	if _, err := file.Write(encoded); err != nil {
		_ = file.Close() //nolint:errcheck // the write already failed
		return fmt.Errorf("write the reservation %s: %w", admission.path, err)
	}
	if err := file.Close(); err != nil {
		return fmt.Errorf("close the reservation %s: %w", admission.path, err)
	}
	return nil
}

// readReservation reads one record.
func readReservation(path string) (*Reservation, error) {
	encoded, err := os.ReadFile(path) //nolint:gosec // a path inside the registry this process resolved
	if err != nil {
		return nil, err
	}
	record := &Reservation{}
	if err := json.Unmarshal(encoded, record); err != nil {
		return nil, err
	}
	return record, nil
}

// readArbiterRecord reads one registry record for a report, and counts what a live
// record counts.
func readArbiterRecord(path string) ArbiterRecord {
	record, err := readReservation(path)
	if err != nil {
		return ArbiterRecord{Path: path, Unreadable: true, Counted: defaultLaneReserveBytes}
	}
	live, startReadable := processIsLive(record.Owner)
	counted := int64(0)
	if live {
		counted = record.ReserveBytes
		if !startReadable || counted < 1 {
			counted = defaultLaneReserveBytes
		}
	}
	reading := ArbiterRecord{Path: path, Record: record, Live: live, Counted: counted}
	reading.startReadable = startReadable
	return reading
}

// liveReservationTotal sums the reservations live lanes count, and reports the
// records an operator has to look at.
func liveReservationTotal(admission *Admission) (int64, []string, error) {
	entries, err := os.ReadDir(admission.dir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return 0, nil, nil
		}
		return 0, nil, fmt.Errorf("read the reservation registry %s: %w", admission.dir, err)
	}
	own := filepath.Base(admission.path)
	names := make([]string, 0, len(entries))
	for _, entry := range entries {
		if entry.IsDir() || entry.Name() == own || !strings.HasSuffix(entry.Name(), laneRecordSuffix) {
			continue
		}
		names = append(names, entry.Name())
	}
	sort.Strings(names)
	total := int64(0)
	notes := make([]string, 0, 2)
	for _, name := range names {
		path := filepath.Join(admission.dir, name)
		record, readErr := readReservation(path)
		if readErr != nil {
			// L6: an unreadable record counts as the default reserve and is
			// reported. It is never deleted.
			total += defaultLaneReserveBytes
			notes = append(notes, fmt.Sprintf("an unreadable reservation counts as the default reserve of %d bytes: %s", defaultLaneReserveBytes, path))
			notes = append(notes, remedyFor(path))
			continue
		}
		if record.EngineID != filepath.Base(admission.dir) {
			// L3: a record made against another engine is not counted. The registry
			// is already one directory per engine; this keeps a copied record out of
			// the arithmetic.
			continue
		}
		live, startReadable := processIsLive(record.Owner)
		if !live {
			// L5: a dead owner's reservation is ignored and left in place.
			continue
		}
		if !startReadable {
			total += defaultLaneReserveBytes
			notes = append(notes, fmt.Sprintf("a reservation whose owner's start time could not be read counts as the default reserve of %d bytes: %s", defaultLaneReserveBytes, path))
			notes = append(notes, remedyFor(path))
			continue
		}
		reserve := record.ReserveBytes
		if reserve < 1 {
			reserve = defaultLaneReserveBytes
			notes = append(notes, fmt.Sprintf("a reservation declaring %d bytes counts as the default reserve: %s", record.ReserveBytes, path))
		}
		total += reserve
	}
	return total, notes, nil
}

// remedyFor is the one manual remedy the runner prints for one named record. It is
// printed, never run: the runner does not delete another lane's record.
func remedyFor(path string) string {
	return fmt.Sprintf("after looking at it, remove that one record yourself: rm %s", path)
}

// admissionEngine resolves the engine, through the test seam when one is set.
func admissionEngine(ctx context.Context, req *AdmissionRequest) (EngineInfo, error) {
	if req.engine != nil {
		return req.engine(ctx)
	}
	return EngineIdentity(ctx, req.DockerHost, req.Arch)
}

// admissionUsage reads the engine's usage, through the test seam when one is set.
func admissionUsage(ctx context.Context, req *AdmissionRequest) (int64, error) {
	if req.usage != nil {
		return req.usage(ctx)
	}
	return NewDocker(DockerSelection{FlagHost: req.DockerHost, RequiredArch: req.Arch}).ContainerMemoryUsage(ctx)
}

// admissionNow reads the clock, through the test seam when one is set.
func admissionNow(req *AdmissionRequest) time.Time {
	if req.now != nil {
		return req.now()
	}
	return time.Now()
}

// admissionNotify reports one decision: through the test seam when one is set, and
// otherwise as one progress line naming every number, so a decision that had to wait
// is visible while it waits.
func admissionNotify(req *AdmissionRequest, decision *AdmissionDecision) {
	if req.notify != nil {
		req.notify(decision)
		return
	}
	if req.Stdout != nil {
		_, _ = fmt.Fprintf(req.Stdout, "local-run: admission %s\n", decision.Summary()) //nolint:errcheck // progress logging
		for _, note := range decision.Notes {
			_, _ = fmt.Fprintf(req.Stdout, "local-run: %s\n", note) //nolint:errcheck // progress logging
		}
	}
}

// admissionPause waits, through the test seam when one is set.
func admissionPause(ctx context.Context, req *AdmissionRequest, wait time.Duration) error {
	if req.pause != nil {
		return req.pause(ctx, wait)
	}
	timer := time.NewTimer(wait)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}

// AdmissionHeld reports whether a lane currently holds a live reservation on the
// daemon this invocation reaches, made with that lane's own marker. A run inside a
// lane refuses to start without one: admission holds for every process that goes
// through the runner.
func AdmissionHeld(ctx context.Context, root, laneID, dockerHost, arch string) (bool, error) {
	lane, err := LoadLane(root, laneID)
	if err != nil {
		return false, err
	}
	info, err := EngineIdentity(ctx, dockerHost, arch)
	if err != nil {
		return false, err
	}
	cacheRoot := filepath.Dir(laneRootOrRoot(root))
	path := filepath.Join(arbiterDirectory(cacheRoot, info.ID), laneID+laneRecordSuffix)
	record, err := readReservation(path)
	if err != nil {
		return false, nil
	}
	if record.EngineID != info.ID || record.Owner.Marker != lane.Owner.Marker {
		return false, nil
	}
	live, readable := processIsLive(record.Owner)
	return live && readable, nil
}

// laneRootOrRoot fills in the default lanes root.
func laneRootOrRoot(root string) string {
	if strings.TrimSpace(root) != "" {
		return root
	}
	resolved, err := LaneRoot()
	if err != nil {
		return root
	}
	return resolved
}

// CheckLaneEngine compares the daemon's identity with the lane's, for every command
// a lane runs.
func CheckLaneEngine(ctx context.Context, root, laneID, dockerHost, arch string) (*LaneEngine, error) {
	return checkLaneEngineWithSeam(ctx, root, laneID, func(ctx context.Context) (EngineInfo, error) {
		return EngineIdentity(ctx, dockerHost, arch)
	})
}

// checkLaneEngineWith is checkLaneEngineWithSeam with a named engine, which is what
// this package's tests use.
func checkLaneEngineWith(ctx context.Context, root, laneID, engineID string) (*LaneEngine, error) {
	return checkLaneEngineWithSeam(ctx, root, laneID, func(context.Context) (EngineInfo, error) {
		return EngineInfo{ID: engineID, MemoryLimitBytes: laneTestLimitBytes, Architecture: "arm64"}, nil
	})
}

// laneTestLimitBytes is only used by the seam above; a real read always comes from
// the daemon.
const laneTestLimitBytes int64 = 1 << 30

// checkLaneEngineWithSeam compares the lane's engine with the one the seam reports.
func checkLaneEngineWithSeam(ctx context.Context, root, laneID string, engine func(context.Context) (EngineInfo, error)) (*LaneEngine, error) {
	lane, err := LoadLane(root, laneID)
	if err != nil {
		return nil, err
	}
	info, err := engine(ctx)
	if err != nil {
		return nil, err
	}
	if info.ID != lane.Engine.ID {
		return nil, fmt.Errorf("lane %s was admitted on engine %s but the daemon reached now reports %s; the command is refused", laneID, lane.Engine.ID, info.ID)
	}
	return &lane.Engine, nil
}

// processIsLive reports whether a process with a pid and a start instant is still
// the process the record names, and whether that could be read at all.
func processIsLive(owner LaneOwner) (live bool, startReadable bool) {
	if owner.PID <= 0 {
		return false, true
	}
	if err := signalZero(owner.PID); err != nil {
		return false, true
	}
	instant, err := processStartInstant(owner.PID)
	if err != nil {
		// The pid answers but its start time could not be read: the record is not
		// dead, it is unreadable, and an unreadable record counts conservatively.
		return true, false
	}
	return instant == owner.StartedAt, true
}

// signalZero asks the operating system whether a process exists, without signaling
// it: signal 0 is the kernel's existence probe.
func signalZero(pid int) error {
	process, err := os.FindProcess(pid)
	if err != nil {
		return err
	}
	return process.Signal(syscall.Signal(0))
}

// ArbiterRecord is one record the registry holds, as a report reads it.
type ArbiterRecord struct {
	Path       string       `json:"path"`
	Record     *Reservation `json:"record,omitempty"`
	Unreadable bool         `json:"unreadable"`
	Live       bool         `json:"live"`
	Counted    int64        `json:"counted_bytes"`
	Remedy     string       `json:"remedy,omitempty"`

	// startReadable is false when the pid answers but its start instant could not
	// be read: such a record is counted conservatively and reported.
	startReadable bool
}

// CountedExactly reports whether the record was read and counted for what it
// declares, rather than conservatively.
func (record ArbiterRecord) CountedExactly() bool {
	return !record.Unreadable && record.startReadable && record.Record != nil && record.Record.ReserveBytes >= 1
}

// ArbiterReport is the registry's state on one engine, with what an operator needs
// to look at.
type ArbiterReport struct {
	Engine       LaneEngine      `json:"engine"`
	Registry     string          `json:"registry"`
	Records      []ArbiterRecord `json:"records"`
	DefaultBytes int64           `json:"default_reserve_bytes"`
	Note         string          `json:"note,omitempty"`
}

// ReportArbiter reads the registry for one engine, counts what a live record counts,
// and names one remedy when a record could not be read. It deletes nothing.
func ReportArbiter(ctx context.Context, root, dockerHost, arch string) (*ArbiterReport, error) {
	return reportArbiterWithSeam(ctx, root, func(ctx context.Context) (EngineInfo, error) {
		return EngineIdentity(ctx, dockerHost, arch)
	})
}

// reportArbiterWith reads the registry for a named engine, which is what this
// package's tests use.
func reportArbiterWith(ctx context.Context, root, engineID string) (*ArbiterReport, error) {
	return reportArbiterWithSeam(ctx, root, func(context.Context) (EngineInfo, error) {
		return EngineInfo{ID: engineID, MemoryLimitBytes: laneTestLimitBytes, Architecture: "arm64"}, nil
	})
}

// reportArbiterWithSeam is ReportArbiter with the engine read supplied.
func reportArbiterWithSeam(ctx context.Context, root string, engine func(context.Context) (EngineInfo, error)) (*ArbiterReport, error) {
	info, err := engine(ctx)
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(root) == "" {
		defaultRoot, rootErr := ArbiterRoot()
		if rootErr != nil {
			return nil, rootErr
		}
		root = defaultRoot
	}
	dir := arbiterDirectory(root, info.ID)
	report := &ArbiterReport{
		Engine:       LaneEngine{ID: info.ID, Architecture: info.Architecture},
		Registry:     dir,
		DefaultBytes: defaultLaneReserveBytes,
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return report, nil
		}
		return nil, fmt.Errorf("read the reservation registry %s: %w", dir, err)
	}
	remedied := false
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), laneRecordSuffix) {
			continue
		}
		reading := readArbiterRecord(filepath.Join(dir, entry.Name()))
		// The runner prints one manual remedy, for one named record.
		if reading.Remedy == "" && (reading.Unreadable || !reading.CountedExactly()) && !remedied {
			reading.Remedy = remedyFor(reading.Path)
		}
		if reading.Remedy != "" {
			remedied = true
		}
		report.Records = append(report.Records, reading)
	}
	return report, nil
}
