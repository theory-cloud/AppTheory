package localrunner

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// A run directory carries its owner record from the moment it exists (L9), and
// its teardown still leaves nothing behind.
func TestRunDirectoryCarriesItsOwnerRecordFromCreation(t *testing.T) {
	base := testBase(t)
	runner, err := NewRunner(Options{
		AppDir:     base,
		ScratchDir: filepath.Join(base, "scratch"),
		Stdout:     &syncBuffer{},
	})
	if err != nil {
		t.Fatalf("construct a runner: %v", err)
	}
	// The record exists before the run has built anything: the moment the directory
	// exists, it is an item of the book with an owner.
	record, err := ReadRunOwner(runner.scratchRoot)
	if err != nil {
		t.Fatalf("the run directory carries no owner record from creation: %v", err)
	}
	if record.Kind != RunOwnerKind || record.Version != LaneRecordVersion {
		t.Fatalf("unexpected record shape: kind=%q version=%q", record.Kind, record.Version)
	}
	if record.Owner.PID != os.Getpid() {
		t.Fatalf("the record names pid %d, not this process %d", record.Owner.PID, os.Getpid())
	}
	if strings.TrimSpace(record.Owner.StartedAt) == "" || !strings.Contains(record.Owner.Marker, record.RunID) {
		t.Fatalf("the record carries no usable owner: %+v", record.Owner)
	}
	if record.Root != runner.scratchRoot {
		t.Fatalf("the record names root %q, not %q", record.Root, runner.scratchRoot)
	}
	if len(record.CreatedAt) != len("2006-01-02T15:04:05Z") {
		t.Fatalf("the record carries no creation instant: %q", record.CreatedAt)
	}

	// The creation instant is written once and never rewritten: work inside the
	// directory changes the record not at all.
	if mkErr := os.MkdirAll(runner.scratch, 0o750); mkErr != nil {
		t.Fatal(mkErr)
	}
	if writeErr := os.WriteFile(filepath.Join(runner.scratch, "later.txt"), []byte("x"), 0o600); writeErr != nil {
		t.Fatal(writeErr)
	}
	again, err := ReadRunOwner(runner.scratchRoot)
	if err != nil {
		t.Fatal(err)
	}
	if again.CreatedAt != record.CreatedAt || again.Owner.Marker != record.Owner.Marker {
		t.Fatalf("the record was rewritten after creation: %+v then %+v", record, again)
	}

	// Teardown removes the record with the tree, so nothing is left behind.
	runner.CleanScratch()
	if _, err := os.Stat(runner.scratchRoot); !os.IsNotExist(err) {
		t.Fatalf("the run's own directory survived its teardown: %v", err)
	}
}

// A record the run did not write is reported, never swept.
func TestRunDirectoryReportsARecordItDidNotWrite(t *testing.T) {
	base := testBase(t)
	logs := &syncBuffer{}
	runner, err := NewRunner(Options{
		AppDir:     base,
		ScratchDir: filepath.Join(base, "scratch"),
		Stdout:     logs,
	})
	if err != nil {
		t.Fatalf("construct a runner: %v", err)
	}
	foreign := &RunOwnerRecord{
		Version: LaneRecordVersion,
		Kind:    RunOwnerKind,
		RunID:   "someone-else",
		Root:    runner.scratchRoot,
		Owner:   LaneOwner{PID: os.Getpid(), StartedAt: "2020-01-01T00:00:00Z", Marker: "run:someone-else:00"},
	}
	encoded, err := json.Marshal(foreign)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(runOwnerPath(runner.scratchRoot), encoded, 0o600); err != nil {
		t.Fatal(err)
	}

	runner.CleanScratch()

	if _, err := os.Stat(runOwnerPath(runner.scratchRoot)); err != nil {
		t.Fatalf("a record the run did not write was swept: %v", err)
	}
	if !strings.Contains(logs.String(), "clean the run's owner record") {
		t.Fatalf("the foreign record was not reported: %q", logs.String())
	}
	// The directory itself stays too: its last step is a non-recursive remove that
	// must fail while something is still inside it.
	if _, err := os.Stat(runner.scratchRoot); err != nil {
		t.Fatalf("the run's directory was removed with a foreign record still in it: %v", err)
	}
}

// Every process a run starts carries the run's marker, which is what lets the
// prune refuse inside a run's environment.
func TestRunCarriesItsMarkerIntoTheEnvironmentItBuilds(t *testing.T) {
	base := testBase(t)
	runner, err := NewRunner(Options{
		AppDir:     base,
		ScratchDir: filepath.Join(base, "scratch"),
		Stdout:     &syncBuffer{},
	})
	if err != nil {
		t.Fatalf("construct a runner: %v", err)
	}
	t.Cleanup(runner.CleanScratch)
	record, err := ReadRunOwner(runner.scratchRoot)
	if err != nil {
		t.Fatal(err)
	}
	markers := runner.markerEnvironment()
	if markers[RunMarkerEnv] != record.Owner.Marker {
		t.Fatalf("the run's environment carries %q, the record carries %q", markers[RunMarkerEnv], record.Owner.Marker)
	}
	t.Setenv(HarnessMarkerEnv, "harness-under-test")
	if got := runner.markerEnvironment()[HarnessMarkerEnv]; got != "harness-under-test" {
		t.Fatalf("a harness marker in the environment was not carried into the run's children: %q", got)
	}
}

// TestAnOwnerRecordIsReadOnlyWhenItSaysWhatItIs states the four answers
// ReadRunOwner has and the two the removal has: a record that is missing, is not
// JSON, is another kind, or names no owner is refused with the reason, and only a
// record carrying this run's own marker is removed - another run's is left exactly
// where it is.
func TestAnOwnerRecordIsReadOnlyWhenItSaysWhatItIs(t *testing.T) {
	directory := t.TempDir()
	if _, err := ReadRunOwner(directory); err == nil {
		t.Fatal("a missing owner record was read")
	}

	write := func(body string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(directory, runOwnerFileName), []byte(body), 0o600); err != nil {
			t.Fatalf("write the owner record: %v", err)
		}
	}
	write(`{"kind":"not-a-run-owner"`)
	if _, err := ReadRunOwner(directory); err == nil || !strings.Contains(err.Error(), "decode") {
		t.Fatalf("a record that is not JSON was read: %v", err)
	}
	write(`{"version":"` + LaneRecordVersion + `","kind":"lane","runId":"r","root":"` + directory + `","owner":{"pid":42,"marker":"run:r:00"},"createdAt":"2026-01-01T00:00:00Z"}`)
	if _, err := ReadRunOwner(directory); err == nil || !strings.Contains(err.Error(), "not") {
		t.Fatalf("a record of another kind was read: %v", err)
	}
	write(`{"version":"` + LaneRecordVersion + `","kind":"` + RunOwnerKind + `","runId":"r","root":"` + directory + `","owner":{"pid":0,"marker":""},"createdAt":"2026-01-01T00:00:00Z"}`)
	if _, err := ReadRunOwner(directory); err == nil || !strings.Contains(err.Error(), "no owner") {
		t.Fatalf("a record carrying no owner was read: %v", err)
	}

	// A record this run wrote is read back whole.
	write(`{"version":"` + LaneRecordVersion + `","kind":"` + RunOwnerKind + `","runId":"r","root":"` + directory + `","owner":{"pid":42,"marker":"run:r:00"},"createdAt":"2026-01-01T00:00:00Z"}`)
	record, err := ReadRunOwner(directory)
	if err != nil {
		t.Fatalf("read this run's own record: %v", err)
	}
	if record.Owner.PID != 42 || record.Owner.Marker != "run:r:00" {
		t.Fatalf("the record read back is %+v", record.Owner)
	}

	// Another run's record is refused and left in place.
	if err := removeOwnRunOwner(directory, "run:someone-else:01"); err == nil {
		t.Fatal("another run's owner record was removed")
	}
	if _, err := os.Lstat(filepath.Join(directory, runOwnerFileName)); err != nil {
		t.Fatalf("the foreign record did not survive: %v", err)
	}
	// This run's own record is removed.
	if err := removeOwnRunOwner(directory, "run:r:00"); err != nil {
		t.Fatalf("remove this run's own record: %v", err)
	}
	if _, err := os.Lstat(filepath.Join(directory, runOwnerFileName)); !os.IsNotExist(err) {
		t.Fatalf("this run's record survived its removal: %v", err)
	}
	// A directory that already lost its record is not an error.
	if err := removeOwnRunOwner(directory, "run:r:00"); err != nil {
		t.Fatalf("remove an absent record: %v", err)
	}
}
