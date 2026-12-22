package localrunner

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// A lane's record is the only thing that says the lane exists, so its teardown
// must not remove it while the rest of the lane's directory is still there. A
// teardown that stops part-way - here, an entry it cannot empty - must leave the
// lane findable, so `lane hosts`, `lane admit` and every other record reader
// still see the lane rather than being told it is gone beside a half-removed
// tree.
//
// The control reproduces what path order did: `lane.json` sorts before `roles/`
// and `shared/`, so removing entries in that order deleted the record first.
func TestLaneTeardownKeepsTheRecordUntilTheTreeIsGone(t *testing.T) {
	root := t.TempDir()
	lane := laneTestUp(t, root, "synthetic-lane-a", "alpha")

	// One entry the teardown cannot empty: a file inside a directory that refuses
	// writes, so os.RemoveAll fails on it exactly as it fails on a directory a
	// live process wrote to mid-removal.
	stuckDir := filepath.Join(lane.StateDir, "stuck")
	if err := os.MkdirAll(stuckDir, 0o750); err != nil {
		t.Fatalf("create the stuck entry: %v", err)
	}
	if err := os.WriteFile(filepath.Join(stuckDir, "entry"), []byte("x"), 0o600); err != nil {
		t.Fatalf("write the stuck entry: %v", err)
	}
	if err := os.Chmod(stuckDir, 0o500); err != nil { //nolint:gosec // the test makes its own temp directory unwritable
		t.Fatalf("make the stuck entry refuse writes: %v", err)
	}
	// The directory is restored before the test's own cleanup removes it.
	t.Cleanup(func() {
		_ = os.Chmod(stuckDir, 0o750) //nolint:errcheck,gosec // cleanup restores the directory mode
	})

	remover := &laneTestRemover{owned: lane.Owner.Marker}
	if _, err := removeLaneWith(context.Background(), root, lane.LaneID, remover); err == nil {
		t.Fatal("the teardown reported success while an entry of the lane could not be removed")
	}

	// The record outlives the failure: the lane is still there to be found, not
	// gone beside a directory that was never emptied.
	record, err := LoadLane(root, lane.LaneID)
	if err != nil {
		t.Fatalf("the lane's record was removed before its tree: %v", err)
	}
	if record.LaneID != lane.LaneID || record.Owner.Marker != lane.Owner.Marker {
		t.Fatalf("the surviving record names %+v", record)
	}

	// Once the obstruction is gone, the teardown completes synchronously: when it
	// returns, the directory, the record and every entry of them are gone.
	if err := os.Chmod(stuckDir, 0o750); err != nil { //nolint:gosec // cleanup restores the directory mode
		t.Fatalf("release the stuck entry: %v", err)
	}
	if _, err := removeLaneWith(context.Background(), root, lane.LaneID, remover); err != nil {
		t.Fatalf("take the lane down once its tree can be removed: %v", err)
	}
	if _, statErr := os.Lstat(filepath.Join(root, lane.LaneID)); !os.IsNotExist(statErr) {
		t.Fatalf("the lane directory survived its teardown: %v", statErr)
	}
	if _, loadErr := LoadLane(root, lane.LaneID); loadErr == nil || !strings.Contains(loadErr.Error(), "does not exist") {
		t.Fatalf("a completed teardown must leave no lane to find, got: %v", loadErr)
	}
}

// A directory left behind with no record in it is a teardown that has not
// finished, not a free path: a new lane must not write its record into a tree
// another teardown may still be emptying, so `lane up` refuses and names it.
func TestLaneUpRefusesAStaleLaneDirectory(t *testing.T) {
	root := t.TempDir()
	leftover := filepath.Join(root, "synthetic-lane-a")
	if err := os.MkdirAll(filepath.Join(leftover, laneSharedDirName, "ca"), 0o750); err != nil {
		t.Fatalf("create the stale lane tree: %v", err)
	}

	ownerPID, ownerStartedAt := laneTestOwner(t)
	_, err := AllocateLane(context.Background(), LaneUpRequest{
		LaneID:         "synthetic-lane-a",
		Roles:          []string{"alpha"},
		Root:           root,
		OwnerPID:       ownerPID,
		OwnerStartedAt: ownerStartedAt,
		engine:         laneTestEngine(laneTestEngineID),
	})
	if err == nil {
		t.Fatal("a lane was allocated over a directory that still holds another lane's tree")
	}
	if !strings.Contains(err.Error(), leftover) {
		t.Fatalf("the refusal must name the leftover path %s, got: %v", leftover, err)
	}
	// The leftover is a live teardown's, so the refusal leaves it exactly as it
	// was rather than emptying it.
	if _, statErr := os.Stat(filepath.Join(leftover, laneSharedDirName, "ca")); statErr != nil {
		t.Fatalf("the refusal touched the leftover tree: %v", statErr)
	}
	if _, statErr := os.Stat(filepath.Join(leftover, laneRecordFileName)); !os.IsNotExist(statErr) {
		t.Fatalf("the refusal wrote a record into the leftover tree: %v", statErr)
	}
}

// The order is a property of the owned-directory proof itself, so the book's own
// removal of a lane directory inherits it: the record is the last entry to go.
func TestRemoveOwnedDirectoryKeepingRemovesTheRecordLast(t *testing.T) {
	directory := t.TempDir()
	recordPath := filepath.Join(directory, laneRecordFileName)
	if err := os.WriteFile(recordPath, []byte("{}"), 0o600); err != nil {
		t.Fatalf("write the record: %v", err)
	}
	stuck := filepath.Join(directory, laneSharedDirName, "stuck")
	if err := os.MkdirAll(stuck, 0o750); err != nil {
		t.Fatalf("create the stuck entry: %v", err)
	}
	if err := os.WriteFile(filepath.Join(stuck, "entry"), []byte("x"), 0o600); err != nil {
		t.Fatalf("write the stuck entry: %v", err)
	}
	if err := os.Chmod(stuck, 0o500); err != nil { //nolint:gosec // the test makes its own temp directory unwritable
		t.Fatalf("make the stuck entry refuse writes: %v", err)
	}
	t.Cleanup(func() {
		_ = os.Chmod(stuck, 0o750) //nolint:errcheck,gosec // cleanup restores the directory mode
	})

	if err := removeOwnedDirectoryKeeping(directory, laneRecordFileName); err == nil {
		t.Fatal("the removal reported success while an entry of the directory could not be removed")
	}
	if _, statErr := os.Lstat(recordPath); statErr != nil {
		t.Fatalf("the record was removed before the rest of the directory: %v", statErr)
	}

	if err := os.Chmod(stuck, 0o750); err != nil { //nolint:gosec // cleanup restores the directory mode
		t.Fatalf("release the stuck entry: %v", err)
	}
	if err := removeOwnedDirectoryKeeping(directory, laneRecordFileName); err != nil {
		t.Fatalf("remove the directory once it can be emptied: %v", err)
	}
	if _, statErr := os.Lstat(directory); !os.IsNotExist(statErr) {
		t.Fatalf("the directory survived its removal: %v", statErr)
	}
}
