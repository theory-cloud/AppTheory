package localrunner

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

// The runner builds no peer path of its own.
//
// A peer tree is a harness's own directory for one repository at one commit, and
// the defect this control guards against is a path keyed only by the repository
// and the commit — `/tmp/<repo>-peer-<sha>` — because two concurrent harnesses
// then share one mutable tree and one harness's teardown removes the peer the
// other is serving. Nothing in `internal/localrunner` or `cmd/apptheory-local`
// derives a destination from a repository name and a commit id: `input resolve`
// writes into the caller's own fresh directory (`--into`), a lane owns one state
// directory keyed by its own lane id (which is what a harness passes as the peer
// tree's parent), and the only temp directory the runner creates is a throwaway
// deriving checkout from `os.MkdirTemp`, unique per invocation.
//
// This control pins the consequences: two concurrent materializations of the
// same repository and the same commit into two lane-scoped destinations are two
// trees, one run's teardown removes only its own tree, and a materialization
// into a tree another live run holds is refused by name and leaves its bytes
// alone.
func TestPeerInputMaterializationsAreRunOwnedAndDistinct(t *testing.T) {
	origin, head, tree := harnessTestOrigin(t)
	checkout := harnessTestCheckout(t, origin)

	root := t.TempDir()
	firstLane := filepath.Join(laneDirectory(root, "peer-lane-a"), laneSharedDirName)
	secondLane := filepath.Join(laneDirectory(root, "peer-lane-b"), laneSharedDirName)
	if firstLane == secondLane {
		t.Fatalf("two lanes share the state directory %q", firstLane)
	}

	destinations := []string{
		filepath.Join(firstLane, "inputs", "peer", "tree"),
		filepath.Join(secondLane, "inputs", "peer", "tree"),
	}
	digests := make([]string, len(destinations))
	errs := make([]error, len(destinations))
	var wait sync.WaitGroup
	for index := range destinations {
		wait.Add(1)
		go func(index int) {
			defer wait.Done()
			digests[index], errs[index] = harnessInputMaterialize(context.Background(), checkout, head, destinations[index])
		}(index)
	}
	wait.Wait()

	for index, err := range errs {
		if err != nil {
			t.Fatalf("materialization %d into %s: %v", index, destinations[index], err)
		}
	}
	if destinations[0] == destinations[1] {
		t.Fatalf("both materializations use %q", destinations[0])
	}
	if digests[0] != digests[1] {
		t.Fatalf("the same commit produced two archive digests: %q and %q", digests[0], digests[1])
	}
	for _, destination := range destinations {
		content, readErr := os.ReadFile(filepath.Join(destination, "app.txt")) //nolint:gosec // a path this test built
		if readErr != nil {
			t.Fatalf("read %s: %v", destination, readErr)
		}
		if string(content) != "genuine bytes\n" {
			t.Fatalf("%s carries %q, want the observed commit's bytes", destination, string(content))
		}
	}
	if got := harnessTestGit(t, checkout, "rev-parse", head+"^{tree}"); got != tree {
		t.Fatalf("the fixture's tree moved: %q != %q", got, tree)
	}

	// One run retires its own tree — what a harness's teardown does — and the
	// other run's materialization is untouched.
	if err := os.RemoveAll(destinations[0]); err != nil {
		t.Fatalf("retire the first run's tree: %v", err)
	}
	if _, err := os.Stat(destinations[0]); err == nil {
		t.Fatalf("%s still stands after its own run retired it", destinations[0])
	}
	content, err := os.ReadFile(filepath.Join(destinations[1], "app.txt")) //nolint:gosec // a path this test built
	if err != nil {
		t.Fatalf("the second run's tree did not survive the first run's teardown: %v", err)
	}
	if string(content) != "genuine bytes\n" {
		t.Fatalf("the second run's tree now carries %q", string(content))
	}

	// A materialization into a tree another live run holds refuses by name and
	// writes nothing: the live peer tree is not overwritten, mixed with or
	// removed.
	if _, secondErr := harnessInputMaterialize(context.Background(), checkout, head, destinations[1]); secondErr == nil {
		t.Fatalf("a materialization into a live peer tree succeeded, want a refusal naming the occupied directory")
	} else if !strings.Contains(secondErr.Error(), "is not empty") {
		t.Fatalf("a materialization into a live peer tree = %v, want a refusal naming the occupied directory", secondErr)
	}
	content, err = os.ReadFile(filepath.Join(destinations[1], "app.txt")) //nolint:gosec // a path this test built
	if err != nil {
		t.Fatalf("the refused materialization removed the live tree: %v", err)
	}
	if string(content) != "genuine bytes\n" {
		t.Fatalf("the refused materialization rewrote the live tree to %q", string(content))
	}
}
