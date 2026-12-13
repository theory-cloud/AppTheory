package localrunner

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// These are the contract tests for the admission mechanism behind
// `local-harness-lane` v0.1 rules L3 to L7. Every limit, usage and reservation here
// is fabricated by the test, so the arithmetic is checked exactly and no daemon is
// involved.

const laneTestLimit = 1 << 30 // 1 GiB: the fraction allows 805306368 bytes

// arbiterTestRequest is one admission request over a fabricated engine.
func arbiterTestRequest(root, laneID string, reserve int64, usage int64, wait time.Duration) AdmissionRequest {
	request := AdmissionRequest{
		LaneID: laneID,
		Root:   root,
		engine: func(context.Context) (EngineInfo, error) {
			return EngineInfo{ID: laneTestEngineID, MemoryLimitBytes: laneTestLimit, Architecture: "arm64"}, nil
		},
		usage: func(context.Context) (int64, error) { return usage, nil },
		now:   func() time.Time { return time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC) },
		pause: func(context.Context, time.Duration) error {
			return errors.New("the test never waits")
		},
	}
	if reserve >= 0 {
		request.Reserve = &reserve
	}
	request.Wait = wait
	return request
}

// liveOwner is an owner record for a process that is alive and whose start instant is
// known: this test process.
func liveOwner(t *testing.T, marker string) LaneOwner {
	t.Helper()
	started, err := ProcessStartInstant(os.Getpid())
	if err != nil {
		t.Fatalf("read this process's start time: %v", err)
	}
	return LaneOwner{PID: os.Getpid(), StartedAt: started, Marker: marker}
}

// writeTestReservation writes one record into one engine's registry.
func writeTestReservation(t *testing.T, root, engineID, laneID string, reserve int64, owner LaneOwner) {
	t.Helper()
	dir := arbiterDirectory(root, engineID)
	if err := os.MkdirAll(dir, 0o750); err != nil {
		t.Fatalf("create the registry: %v", err)
	}
	record := &Reservation{
		Version:      LaneRecordVersion,
		Kind:         ReservationKind,
		LaneID:       laneID,
		EngineID:     engineID,
		ReserveBytes: reserve,
		Owner:        owner,
		CreatedAt:    "2026-01-01T00:00:00Z",
	}
	encoded, err := json.MarshalIndent(record, "", "  ")
	if err != nil {
		t.Fatalf("encode the record: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dir, laneID+".json"), encoded, 0o600); err != nil {
		t.Fatalf("write the record: %v", err)
	}
}

// R3 (L4, L6): with a fabricated limit, a lane that fits is admitted; one that does
// not is refused after its wait expires, and the decision carries every number.
func TestAdmissionAdmitsAndRefusesAgainstTheFraction(t *testing.T) {
	root := t.TempDir()
	fits := arbiterTestRequest(root, "synthetic-lane-ok", 100<<20, 300<<20, time.Minute)
	admission, err := AdmitLane(context.Background(), fits)
	if err != nil {
		t.Fatalf("admit the fitting lane: %v", err)
	}
	if admission.Decision.Decision != laneAdmitted {
		t.Fatalf("decision = %q, want admitted", admission.Decision.Decision)
	}
	decision := admission.Decision
	if decision.MemoryLimitBytes != laneTestLimit || decision.UsageBytes != 300<<20 ||
		decision.OwnReserveBytes != 100<<20 || decision.ReservedByOthers != 0 {
		t.Fatalf("the decision does not carry the numbers it used: %+v", decision)
	}
	if decision.Fraction != LaneAdmissionFraction || decision.Engine.ID != laneTestEngineID {
		t.Fatalf("the decision does not name the fraction and the engine: %+v", decision)
	}
	if releaseErr := admission.Release(); releaseErr != nil {
		t.Fatalf("release the admission: %v", releaseErr)
	}

	// 300 MiB usage + 600 MiB reserve is 900 MiB, over floor(0.75 x 1 GiB) = 768 MiB.
	over := arbiterTestRequest(root, "synthetic-lane-over", 600<<20, 300<<20, 0)
	// The clock jumps past the deadline after the first attempt, so the wait is
	// bounded and the outcome is a refusal carrying the arithmetic.
	calls := 0
	over.now = func() time.Time {
		calls++
		if calls == 1 {
			return time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
		}
		return time.Date(2026, 1, 1, 1, 0, 0, 0, time.UTC)
	}
	overAdmission, err := AdmitLane(context.Background(), over)
	if err != nil {
		t.Fatalf("attempt the over-fraction lane: %v", err)
	}
	if overAdmission.Decision.Decision != laneRefused {
		t.Fatalf("decision = %q, want refused", overAdmission.Decision.Decision)
	}
	if overAdmission.Decision.Reason == "" || !strings.Contains(overAdmission.Decision.Reason, "exceeds") {
		t.Fatalf("the refusal does not say what it compared: %+v", overAdmission.Decision)
	}
	// A refused lane holds no record.
	if _, statErr := os.Stat(filepath.Join(arbiterDirectory(root, laneTestEngineID), "synthetic-lane-over.json")); statErr == nil {
		t.Fatal("a refused lane left a reservation behind")
	}
}

// R3 (L4): "reserves first, then re-reads" means a wait is reported as a decision and
// the lane keeps waiting while the deadline has not passed.
func TestAdmissionQueuesBeforeItDecides(t *testing.T) {
	root := t.TempDir()
	writeTestReservation(t, root, laneTestEngineID, "synthetic-lane-other", 700<<20, liveOwner(t, "lane:synthetic-lane-other:0123456789abcdef"))

	decisions := make([]*AdmissionDecision, 0, 4)
	request := arbiterTestRequest(root, "synthetic-lane-wait", 200<<20, 100<<20, time.Hour)
	request.notify = func(decision *AdmissionDecision) {
		// The attempt keeps mutating one decision, so a test keeps its own copy.
		copied := *decision
		decisions = append(decisions, &copied)
	}
	admission, err := AdmitLane(context.Background(), request)
	if err != nil {
		t.Fatalf("attempt the queued lane: %v", err)
	}
	if admission.Decision.Decision != laneRefused {
		t.Fatalf("decision = %q, want refused after the interrupted wait", admission.Decision.Decision)
	}
	queued := 0
	for _, decision := range decisions {
		if decision.Decision == laneQueued {
			queued++
		}
	}
	if queued == 0 {
		t.Fatalf("no queued decision was reported: %+v", decisions)
	}
}

// R3 (L3): two spellings of one engine are one book, because the key is the
// identifier the daemon reports, and a record made against another engine is not
// counted.
func TestReservationsAreKeyedByIdentityAndOtherEnginesAreNotCounted(t *testing.T) {
	root := t.TempDir()
	// A live record on this engine counts.
	writeTestReservation(t, root, laneTestEngineID, "synthetic-lane-same", 400<<20, liveOwner(t, "lane:synthetic-lane-same:0123456789abcdef"))
	// A live record against another engine, in that engine's own directory, does not.
	otherEngine := "11111111-2222-3333-4444-555555555555"
	writeTestReservation(t, root, otherEngine, "synthetic-lane-elsewhere", 800<<20, liveOwner(t, "lane:synthetic-lane-elsewhere:0123456789abcdef"))

	request := arbiterTestRequest(root, "synthetic-lane-new", 100<<20, 100<<20, 0)
	admission, err := AdmitLane(context.Background(), request)
	if err != nil {
		t.Fatalf("admit the lane: %v", err)
	}
	if got := admission.Decision.ReservedByOthers; got != 400<<20 {
		t.Fatalf("counted %d bytes of others, want only the 400 MiB record on this engine", got)
	}
	if admission.Decision.Decision != laneAdmitted {
		t.Fatalf("decision = %q, want admitted: %s", admission.Decision.Decision, admission.Decision.Summary())
	}
	admission.Release() //nolint:errcheck // best effort in the test
}

// R3 (L5): a dead owner's reservation is ignored and left in place; a reused pid (same
// pid, different start instant) is dead too.
func TestADeadOwnersReservationIsIgnoredAndKept(t *testing.T) {
	root := t.TempDir()
	// A pid that cannot be running: the record's owner is dead.
	writeTestReservation(t, root, laneTestEngineID, "synthetic-lane-dead", 700<<20,
		LaneOwner{PID: 999999, StartedAt: "2026-01-01T00:00:00Z", Marker: "lane:synthetic-lane-dead:0123456789abcdef"})
	// A live pid with a different start instant is a reused pid: dead as well.
	writeTestReservation(t, root, laneTestEngineID, "synthetic-lane-reused", 700<<20,
		LaneOwner{PID: os.Getpid(), StartedAt: "1999-01-01T00:00:00Z", Marker: "lane:synthetic-lane-reused:0123456789abcdef"})

	request := arbiterTestRequest(root, "synthetic-lane-live", 100<<20, 100<<20, 0)
	admission, err := AdmitLane(context.Background(), request)
	if err != nil {
		t.Fatalf("admit the lane: %v", err)
	}
	if admission.Decision.ReservedByOthers != 0 {
		t.Fatalf("a dead owner's reservation was counted: %d bytes", admission.Decision.ReservedByOthers)
	}
	if admission.Decision.Decision != laneAdmitted {
		t.Fatalf("decision = %q", admission.Decision.Decision)
	}
	// Both dead records are still in place: no lane removes another lane's record.
	for _, laneID := range []string{"synthetic-lane-dead", "synthetic-lane-reused"} {
		path := filepath.Join(arbiterDirectory(root, laneTestEngineID), laneID+".json")
		if _, statErr := os.Stat(path); statErr != nil {
			t.Fatalf("the dead lane's record was removed: %v", statErr)
		}
	}
	admission.Release() //nolint:errcheck // best effort in the test
}

// R3 (L6): an unreadable record counts as the default reserve, is reported with one
// manual remedy naming it, and is never deleted.
func TestAnUnreadableRecordCountsAsTheDefaultAndIsReported(t *testing.T) {
	root := t.TempDir()
	dir := arbiterDirectory(root, laneTestEngineID)
	if err := os.MkdirAll(dir, 0o750); err != nil {
		t.Fatalf("create the registry: %v", err)
	}
	broken := filepath.Join(dir, "synthetic-lane-corrupt.json")
	if err := os.WriteFile(broken, []byte("{ not json"), 0o600); err != nil {
		t.Fatalf("write the unreadable record: %v", err)
	}

	request := arbiterTestRequest(root, "synthetic-lane-new", 100<<20, 100<<20, 0)
	admission, err := AdmitLane(context.Background(), request)
	if err != nil {
		t.Fatalf("admit the lane: %v", err)
	}
	if admission.Decision.ReservedByOthers != defaultLaneReserveBytes {
		t.Fatalf("counted %d bytes, want the default reserve %d", admission.Decision.ReservedByOthers, defaultLaneReserveBytes)
	}
	notes := strings.Join(admission.Decision.Notes, "\n")
	if !strings.Contains(notes, broken) {
		t.Fatalf("the decision does not name the unreadable record: %v", admission.Decision.Notes)
	}
	if strings.Count(notes, "rm ") != 1 {
		t.Fatalf("the decision does not print exactly one manual remedy: %v", admission.Decision.Notes)
	}
	if _, statErr := os.Stat(broken); statErr != nil {
		t.Fatalf("the unreadable record was deleted: %v", statErr)
	}
	admission.Release() //nolint:errcheck // best effort in the test
}

// R3 (L7): the daemon's identity is compared with the lane's, and a changed engine
// refuses the command.
func TestCheckLaneEngineRefusesAChangedEngine(t *testing.T) {
	root := t.TempDir()
	lane := laneTestUp(t, root, "synthetic-lane-a", "alpha")
	// The lane's engine is laneTestEngineID; make the live daemon answer another.
	otherID := "11111111-2222-3333-4444-555555555555"
	if _, err := checkLaneEngineWith(context.Background(), root, lane.LaneID, otherID); err == nil {
		t.Fatal("a changed engine did not refuse the command")
	} else if !strings.Contains(err.Error(), otherID) || !strings.Contains(err.Error(), lane.Engine.ID) {
		t.Fatalf("the refusal does not name both engines: %v", err)
	}
	if _, err := checkLaneEngineWith(context.Background(), root, lane.LaneID, lane.Engine.ID); err != nil {
		t.Fatalf("the lane's own engine was refused: %v", err)
	}
}

// R3: a declared reserve of zero is not a declaration, and a refused declaration
// leaves no record.
func TestAdmissionRefusesAZeroDeclaration(t *testing.T) {
	root := t.TempDir()
	zero := int64(0)
	request := arbiterTestRequest(root, "synthetic-lane-zero", 0, 0, 0)
	request.Reserve = &zero
	if _, err := AdmitLane(context.Background(), request); err == nil {
		t.Fatal("a declared reserve of zero was accepted")
	}
	if _, statErr := os.Stat(filepath.Join(arbiterDirectory(root, laneTestEngineID), "synthetic-lane-zero.json")); statErr == nil {
		t.Fatal("a refused declaration left a record behind")
	}
}

// R3: only the lane's own record is removed, and only while it is still ours.
func TestReleaseRemovesOnlyOurOwnRecord(t *testing.T) {
	root := t.TempDir()
	writeTestReservation(t, root, laneTestEngineID, "synthetic-lane-other", 10<<20, liveOwner(t, "lane:synthetic-lane-other:0123456789abcdef"))
	admission, err := AdmitLane(context.Background(), arbiterTestRequest(root, "synthetic-lane-mine", 10<<20, 0, 0))
	if err != nil {
		t.Fatalf("admit the lane: %v", err)
	}
	// A record replaced under us by another marker is not removed.
	writeTestReservation(t, root, laneTestEngineID, "synthetic-lane-mine", 10<<20, liveOwner(t, "lane:synthetic-lane-mine:ffffffffffffffff"))
	if err := admission.Release(); err == nil {
		t.Fatal("a record carrying another marker was removed")
	}
	if _, statErr := os.Stat(filepath.Join(arbiterDirectory(root, laneTestEngineID), "synthetic-lane-other.json")); statErr != nil {
		t.Fatalf("another lane's record was removed: %v", statErr)
	}
}

// R3 (L6 remedy): the arbiter report reads the registry, counts what a live record
// counts, and names one remedy without deleting anything.
func TestArbiterReportCountsAndNamesARemedy(t *testing.T) {
	root := t.TempDir()
	cache := t.TempDir()
	dir := arbiterDirectory(cache, laneTestEngineID)
	if err := os.MkdirAll(dir, 0o750); err != nil {
		t.Fatalf("create the registry: %v", err)
	}
	broken := filepath.Join(dir, "synthetic-lane-corrupt.json")
	if err := os.WriteFile(broken, []byte("{ not json"), 0o600); err != nil {
		t.Fatalf("write the unreadable record: %v", err)
	}
	writeTestReservation(t, cache, laneTestEngineID, "synthetic-lane-live", 32<<20, liveOwner(t, "lane:synthetic-lane-live:0123456789abcdef"))

	report, err := reportArbiterWith(context.Background(), cache, laneTestEngineID)
	if err != nil {
		t.Fatalf("report the registry: %v", err)
	}
	remedies := 0
	for _, record := range report.Records {
		if record.Remedy != "" {
			remedies++
			if !strings.Contains(record.Remedy, record.Path) {
				t.Fatalf("the remedy does not name its record: %+v", record)
			}
		}
	}
	if remedies != 1 {
		t.Fatalf("the report names %d remedies, want exactly one: %+v", remedies, report.Records)
	}
	if _, statErr := os.Stat(broken); statErr != nil {
		t.Fatalf("the report deleted a record: %v", statErr)
	}
	_ = root
}

// L3-L7 (the one sanctioned behavior change of this work): an unlaned run reserves
// the runner's default, so a host whose cache directory is not writable now stops
// instead of running. The refusal says which requirement it failed, not only which
// path it tried.
func TestAdmissionNamesAWritableCacheDirectory(t *testing.T) {
	holder := t.TempDir()
	blocked := filepath.Join(holder, "blocked")
	if err := os.WriteFile(blocked, []byte("not a directory"), 0o600); err != nil {
		t.Fatalf("write the obstruction: %v", err)
	}
	_, err := AdmitLane(context.Background(), AdmissionRequest{
		LaneID:         "synthetic-lane-a",
		Root:           blocked,
		OwnerStartedAt: "2026-01-01T00:00:00Z",
		engine: func(context.Context) (EngineInfo, error) {
			return EngineInfo{ID: laneTestEngineID, MemoryLimitBytes: laneTestLimit, Architecture: "arm64"}, nil
		},
		usage: func(context.Context) (int64, error) { return 0, nil },
	})
	if err == nil {
		t.Fatal("an admission into an unwritable cache root was accepted")
	}
	if !strings.Contains(err.Error(), "writable cache directory") {
		t.Fatalf("the refusal = %v, want it to name the writable cache directory a reservation needs", err)
	}
}
