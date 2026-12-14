package localrunner

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

// These are the controls for the scratch-ownership scope: a run owns the one
// directory it was created with, a lane owns the one directory it was given, and
// the teardown proof reads that directory and nothing beside it.
//
// Before that scope existed the proof ran over the shared base, so any sibling
// carrying a `.git` refused the delete and a sibling removed mid-walk failed it.
// Both are how a run directory was left behind, and both are reproduced here by
// the sibling trees the tests seed. The controls therefore distinguish reading a
// sibling from reading it quickly by consequence, not by a clock: a proof that
// reads a sibling checkout must refuse, and a proof that reads a sibling that
// disappears under it must fail.

// seedScratchSibling writes one sibling run directory with a known number of
// files, and a `.git` entry when the caller asks for a checkout.
func seedScratchSibling(t *testing.T, runsRoot, name string, files int, checkout bool) string {
	t.Helper()
	sibling := filepath.Join(runsRoot, name)
	for index := 0; index < files; index++ {
		directory := filepath.Join(sibling, fmt.Sprintf("dir-%02d", index%20))
		if index < 20 {
			if err := os.MkdirAll(directory, 0o750); err != nil {
				t.Fatal(err)
			}
		}
		if err := os.WriteFile(filepath.Join(directory, fmt.Sprintf("file-%05d.txt", index)), []byte("sibling\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if checkout {
		if err := os.MkdirAll(filepath.Join(sibling, ".git"), 0o750); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(sibling, ".git", "HEAD"), []byte("ref: refs/heads/main\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	return sibling
}

// countFiles counts the files beneath a tree, so a test can say a sibling was
// neither removed nor altered rather than only that it still exists.
func countFiles(t *testing.T, root string) int {
	t.Helper()
	count := 0
	if err := filepath.WalkDir(root, func(path string, entry os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if !entry.IsDir() {
			count++
		}
		return nil
	}); err != nil {
		t.Fatalf("count files under %s: %v", root, err)
	}
	return count
}

// newScopedTestRunner builds a runner whose scratch base is a fresh case
// directory under the user cache, which is where the runner requires it to be.
func newScopedTestRunner(t *testing.T, base string) (*Runner, *syncBuffer) {
	t.Helper()
	log := &syncBuffer{}
	runner, err := NewRunner(Options{
		AppDir:     base,
		ScratchDir: filepath.Join(base, "scratch"),
		Stdout:     log,
	})
	if err != nil {
		t.Fatalf("new runner: %v", err)
	}
	return runner, log
}

// Control 1: with sibling run directories present - several, carrying thousands
// of files, one of them carrying a `.git` - cleaning one run's scratch is
// neither refused because of the siblings nor reads them.
//
// On the pre-fix runner this test fails: the proof runs over the scratch base,
// meets `zzz-other-run/.git`, and refuses, which is one way a run directory is
// left behind.
func TestRunCleanupNeitherReadsNorIsRefusedBySiblingRunDirectories(t *testing.T) {
	base := testBase(t)
	scratchBase := filepath.Join(base, "scratch")
	runsRoot := filepath.Join(scratchBase, "runs")
	plain := seedScratchSibling(t, runsRoot, "aaa-other-run", 2000, false)
	checkout := seedScratchSibling(t, runsRoot, "zzz-other-run", 2000, true)
	plainFiles := countFiles(t, plain)
	checkoutFiles := countFiles(t, checkout)

	runner, log := newScopedTestRunner(t, base)
	own := filepath.Join(runner.Scratch(), "cdk.out")
	if err := os.MkdirAll(own, 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(own, "manifest.json"), []byte("{}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(runner.Scratch(), "template.yaml"), []byte("Resources: {}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	scratch := runner.Scratch()

	runner.CleanScratch()

	if message := log.String(); message != "" {
		t.Fatalf("cleaning one run's scratch reported %q; a sibling must not decide it", message)
	}
	if _, err := os.Lstat(scratch); !os.IsNotExist(err) {
		t.Fatalf("the run's own scratch survived its cleanup: %v", err)
	}
	// The run's own directory is its ownership: it sits beside the siblings under
	// the runs container and is the whole of what its teardown proves.
	runRoot := runner.scratchRoot
	if filepath.Dir(runRoot) != runsRoot {
		t.Fatalf("the run's owned root is %s, not a directory of %s", runRoot, runsRoot)
	}
	if _, err := os.Lstat(runRoot); !os.IsNotExist(err) {
		t.Fatalf("the run's own directory survived its cleanup: %v", err)
	}
	// Neither sibling was read: the sibling carrying a checkout is still there,
	// file for file, and so is the plain one.
	if got := countFiles(t, plain); got != plainFiles {
		t.Fatalf("a plain sibling lost files: %d of %d remain", got, plainFiles)
	}
	if got := countFiles(t, checkout); got != checkoutFiles {
		t.Fatalf("the sibling checkout lost files: %d of %d remain", got, checkoutFiles)
	}
	if _, err := os.Lstat(filepath.Join(checkout, ".git", "HEAD")); err != nil {
		t.Fatalf("the sibling checkout was touched: %v", err)
	}
	// The base itself is the harness's, not the run's: it is never a delete target.
	if _, err := os.Lstat(scratchBase); err != nil {
		t.Fatalf("the cleanup removed the scratch base: %v", err)
	}
}

// Control 2: a `.git` inside the run's own tree still refuses its removal, and
// nothing else is removed - not the run's other files, not a sibling.
func TestRunCleanupRefusesACheckoutInsideItsOwnTree(t *testing.T) {
	base := testBase(t)
	scratchBase := filepath.Join(base, "scratch")
	runsRoot := filepath.Join(scratchBase, "runs")
	sibling := seedScratchSibling(t, runsRoot, "aaa-other-run", 200, false)
	siblingFiles := countFiles(t, sibling)

	runner, log := newScopedTestRunner(t, base)
	if err := os.MkdirAll(filepath.Join(runner.Scratch(), ".git"), 0o750); err != nil {
		t.Fatal(err)
	}
	keep := filepath.Join(runner.Scratch(), "template.yaml")
	if err := os.WriteFile(keep, []byte("Resources: {}\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	runner.CleanScratch()

	message := log.String()
	if !strings.Contains(message, "cannot be proved free of a git checkout") &&
		!strings.Contains(message, "contains the git checkout") {
		t.Fatalf("a checkout inside the run's own tree must refuse its cleanup, got %q", message)
	}
	if _, err := os.Lstat(filepath.Join(runner.Scratch(), ".git")); err != nil {
		t.Fatalf("the refused checkout did not survive: %v", err)
	}
	if _, err := os.Lstat(keep); err != nil {
		t.Fatalf("a refused cleanup removed the run's own file: %v", err)
	}
	if got := countFiles(t, sibling); got != siblingFiles {
		t.Fatalf("a refused cleanup removed a sibling's files: %d of %d remain", got, siblingFiles)
	}
}

// Control 3: runs finishing at the same moment do not refuse each other. Each
// teardown proves its own directory only, and nothing else deletes inside that
// directory, so the `ENOENT` refusal an interleaved walk produced cannot occur.
func TestConcurrentRunCleanupsDoNotRefuseEachOther(t *testing.T) {
	base := testBase(t)
	scratchBase := filepath.Join(base, "scratch")
	runsRoot := filepath.Join(scratchBase, "runs")
	sibling := seedScratchSibling(t, runsRoot, "aaa-other-run", 500, false)
	siblingFiles := countFiles(t, sibling)

	const runs = 6
	runners := make([]*Runner, 0, runs)
	logs := make([]*syncBuffer, 0, runs)
	scratches := make([]string, 0, runs)
	for index := 0; index < runs; index++ {
		runner, log := newScopedTestRunner(t, base)
		directory := filepath.Join(runner.Scratch(), "cdk.out")
		if err := os.MkdirAll(directory, 0o750); err != nil {
			t.Fatal(err)
		}
		for file := 0; file < 200; file++ {
			if err := os.WriteFile(filepath.Join(directory, fmt.Sprintf("file-%03d.json", file)), []byte("{}\n"), 0o600); err != nil {
				t.Fatal(err)
			}
		}
		runners = append(runners, runner)
		logs = append(logs, log)
		scratches = append(scratches, runner.Scratch())
	}

	var wait sync.WaitGroup
	wait.Add(len(runners))
	for _, runner := range runners {
		go func(runner *Runner) {
			defer wait.Done()
			runner.CleanScratch()
		}(runner)
	}
	wait.Wait()

	for index, log := range logs {
		if message := log.String(); message != "" {
			t.Fatalf("run %d reported %q; two runs finishing together must not refuse each other", index, message)
		}
	}
	for index, scratch := range scratches {
		if _, err := os.Lstat(scratch); !os.IsNotExist(err) {
			t.Fatalf("run %d's own scratch survived its cleanup: %v", index, err)
		}
	}
	if got := countFiles(t, sibling); got != siblingFiles {
		t.Fatalf("concurrent cleanups touched a sibling: %d of %d files remain", got, siblingFiles)
	}
	entries, err := os.ReadDir(runsRoot)
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range entries {
		if entry.Name() != filepath.Base(sibling) {
			t.Fatalf("a run directory was left behind: %s", entry.Name())
		}
	}
}

// The lane half of the same control: a lane's teardown proves the lane's own
// directory, so a sibling lane carrying a `.git` neither refuses it nor is read.
//
// On the pre-fix code the proof ran over the lanes root and met the sibling's
// checkout, so a lane could not be taken down at all.
func TestLaneTeardownNeitherReadsNorIsRefusedBySiblingLaneDirectories(t *testing.T) {
	root := t.TempDir()
	lane := laneTestUp(t, root, "synthetic-lane-a", "alpha")
	sibling := laneTestUp(t, root, "synthetic-lane-b", "alpha")
	if err := os.MkdirAll(filepath.Join(root, sibling.LaneID, ".git"), 0o750); err != nil {
		t.Fatal(err)
	}
	siblingRecord := filepath.Join(root, sibling.LaneID, laneRecordFileName)

	removed, err := removeLaneWith(context.Background(), root, lane.LaneID, &laneTestRemover{owned: lane.Owner.Marker})
	if err != nil {
		t.Fatalf("take the lane down: %v", err)
	}
	if removed != 2 {
		t.Fatalf("removed %d resources, want one container and one network", removed)
	}
	if _, statErr := os.Lstat(filepath.Join(root, lane.LaneID)); !os.IsNotExist(statErr) {
		t.Fatalf("the lane's own directory survived its teardown: %v", statErr)
	}
	if _, statErr := os.Lstat(siblingRecord); statErr != nil {
		t.Fatalf("the sibling lane's record was removed: %v", statErr)
	}
	if _, statErr := os.Lstat(filepath.Join(root, sibling.LaneID, ".git")); statErr != nil {
		t.Fatalf("the sibling lane's checkout was removed: %v", statErr)
	}
	// The lanes root is the host's, not any lane's.
	if _, statErr := os.Lstat(root); statErr != nil {
		t.Fatalf("the teardown removed the lanes root: %v", statErr)
	}
}

// A lane's own directory carrying a checkout is still refused.
func TestLaneTeardownRefusesACheckoutInItsOwnDirectory(t *testing.T) {
	root := t.TempDir()
	lane := laneTestUp(t, root, "synthetic-lane-a", "alpha")
	if err := os.MkdirAll(filepath.Join(root, lane.LaneID, ".git"), 0o750); err != nil {
		t.Fatal(err)
	}
	if _, err := removeLaneWith(context.Background(), root, lane.LaneID, &laneTestRemover{owned: lane.Owner.Marker}); err == nil {
		t.Fatal("a lane directory carrying a git checkout must be refused")
	}
	if _, statErr := os.Lstat(filepath.Join(root, lane.LaneID, laneRecordFileName)); statErr != nil {
		t.Fatalf("the refused lane directory was removed: %v", statErr)
	}
}

// A runner releases the directory it created even when it ran nothing: `down`
// builds a runner to find a killed run's containers and starts no run at all, so
// a directory that only the run would have used is still the runner's to remove.
func TestAFreshRunnerReleasesTheDirectoryItCreated(t *testing.T) {
	base := testBase(t)
	runner, log := newScopedTestRunner(t, base)
	runRoot := runner.scratchRoot
	if _, err := os.Lstat(runRoot); err != nil {
		t.Fatalf("a runner owns its directory from the moment it is built: %v", err)
	}
	if _, err := os.Lstat(runner.Scratch()); !os.IsNotExist(err) {
		t.Fatalf("a runner that ran nothing must not have written its work tree: %v", err)
	}

	runner.CleanScratch()

	if message := log.String(); message != "" {
		t.Fatalf("releasing an unused directory reported %q", message)
	}
	if _, err := os.Lstat(runRoot); !os.IsNotExist(err) {
		t.Fatalf("the directory the runner created survived: %v", err)
	}
}

// The shared base is never a delete target: the paths the run and the lane own
// are the ones their teardown may remove, and a caller cannot widen that by
// naming the base.
func TestOwnedDirectoryRefusesTheSharedBaseItself(t *testing.T) {
	base := t.TempDir()
	runs := filepath.Join(base, "runs")
	if err := os.MkdirAll(filepath.Join(runs, "app-1"), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := removeOwnedDirectory(runs); err != nil {
		t.Fatalf("an empty owned directory must be removable: %v", err)
	}
	if _, err := os.Lstat(runs); !os.IsNotExist(err) {
		t.Fatalf("the owned directory survived: %v", err)
	}
	if _, err := os.Lstat(base); err != nil {
		t.Fatalf("removing an owned directory removed its parent: %v", err)
	}
	if err := removeOwnedDirectory(filepath.Join(base, "absent")); err != nil {
		t.Fatalf("an absent owned directory is a no-op, not an error: %v", err)
	}
	if err := removeOwnedDirectory(""); err == nil || !strings.Contains(err.Error(), "is empty") {
		t.Fatalf("an empty path must be refused, got %v", err)
	}
	if err := removeOwnedDirectory("relative/dir"); err == nil || !strings.Contains(err.Error(), "is relative") {
		t.Fatalf("a relative path must be refused, got %v", err)
	}
}
