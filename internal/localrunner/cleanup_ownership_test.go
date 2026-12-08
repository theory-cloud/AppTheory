package localrunner

import (
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// ownedScratch builds a run-shaped scratch tree inside a fresh case root and
// returns (owned root, run scratch directory). It mirrors the layout the runner
// creates (`<scratch>/runs/<hash>-<id>`), so the guard is exercised on the paths
// it actually sees.
func ownedScratch(t *testing.T) (string, string) {
	t.Helper()
	root := t.TempDir()
	scratch := filepath.Join(root, "runs", "app-1")
	if err := os.MkdirAll(filepath.Join(scratch, "cdk.out"), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(scratch, "template.yaml"), []byte("Resources: {}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	return root, scratch
}

func TestRemoveOwnedTreeDeletesOnlyInsideTheOwnedRoot(t *testing.T) {
	root, scratch := ownedScratch(t)

	if err := removeOwnedTree(root, scratch); err != nil {
		t.Fatalf("an owned scratch tree must be removable: %v", err)
	}
	if _, err := os.Lstat(scratch); !os.IsNotExist(err) {
		t.Fatalf("the owned scratch tree still exists: %v", err)
	}
	if _, err := os.Lstat(root); err != nil {
		t.Fatalf("the owned root must survive a descendant delete: %v", err)
	}
	if err := removeOwnedTree(root, scratch); err != nil {
		t.Fatalf("a second delete of an absent target is a no-op, not an error: %v", err)
	}
}

func TestRemoveOwnedTreeRefusesAnUnprovenTarget(t *testing.T) {
	root, scratch := ownedScratch(t)
	sibling := filepath.Join(filepath.Dir(root), filepath.Base(root)+"-sibling")
	if err := os.MkdirAll(sibling, 0o750); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(sibling) }) //nolint:errcheck // test fixture under the case parent
	keep := filepath.Join(sibling, "keep.txt")
	if err := os.WriteFile(keep, []byte("survives\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	home, homeErr := os.UserHomeDir()
	cwd, cwdErr := os.Getwd()

	cases := []struct {
		name   string
		root   string
		target string
		want   string
	}{
		{name: "target outside the root", root: root, target: sibling, want: "outside the owned root"},
		{name: "target is the root", root: root, target: root, want: "is the owned root itself"},
		{name: "empty root", root: "", target: scratch, want: "cleanup root is empty"},
		{name: "empty target", root: root, target: "", want: "cleanup target is empty"},
		{name: "relative root", root: "runs", target: scratch, want: "is relative"},
		{name: "relative target", root: root, target: "runs/app-1", want: "is relative"},
		{name: "filesystem root as root", root: string(filepath.Separator), target: scratch, want: "filesystem root"},
	}
	if homeErr == nil {
		cases = append(cases, struct {
			name   string
			root   string
			target string
			want   string
		}{name: "home as target", root: root, target: home, want: "the home directory"})
	}
	if cwdErr == nil {
		cases = append(cases, struct {
			name   string
			root   string
			target string
			want   string
		}{name: "working directory as target", root: filepath.Dir(cwd), target: cwd, want: "the working directory"})
	}

	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			err := removeOwnedTree(testCase.root, testCase.target)
			if err == nil {
				t.Fatalf("an unproven target must be refused, got no error")
			}
			if !strings.Contains(err.Error(), testCase.want) {
				t.Fatalf("refusal %q does not name %q", err.Error(), testCase.want)
			}
		})
	}

	// A root the runner does not own is refused even when the target does not
	// exist yet, so the refusal never depends on what the filesystem happens to
	// hold.
	if homeErr == nil {
		if _, err := ownedTreePath(home, filepath.Join(home, "apptheory-owned-guard-probe")); err == nil ||
			!strings.Contains(err.Error(), "the home directory") {
			t.Fatalf("a home root must be refused, got %v", err)
		}
	}
	// Read through a root fixed at the sibling directory, so the surviving file
	// is named as a literal relative to a root rather than as a variable path.
	if data, err := fs.ReadFile(os.DirFS(sibling), "keep.txt"); err != nil || string(data) != "survives\n" {
		t.Fatalf("a refused delete changed the target: %q, %v", data, err)
	}
	if _, err := os.Lstat(scratch); err != nil {
		t.Fatalf("a refused delete removed an unrelated scratch tree: %v", err)
	}
}

func TestRemoveOwnedTreeRefusesASymlinkedTarget(t *testing.T) {
	root, scratch := ownedScratch(t)
	link := filepath.Join(root, "link")
	if err := os.Symlink(scratch, link); err != nil {
		t.Skipf("symlinks are unavailable: %v", err)
	}

	err := removeOwnedTree(root, link)
	if err == nil || !strings.Contains(err.Error(), "is a symlink") {
		t.Fatalf("a symlinked target must be refused, got %v", err)
	}
	if _, statErr := os.Lstat(filepath.Join(scratch, "template.yaml")); statErr != nil {
		t.Fatalf("the symlink's destination must be untouched: %v", statErr)
	}
}

func TestRemoveOwnedTreeRefusesACheckout(t *testing.T) {
	root := t.TempDir()
	checkout := filepath.Join(root, "checkout")
	if err := os.MkdirAll(filepath.Join(checkout, ".git"), 0o750); err != nil {
		t.Fatal(err)
	}

	// The root holds the checkout, so the root proof refuses it before the target
	// rule can: a target-side checkout refusal is unreachable once the root - an
	// ancestor of every target - may not carry one. The refusal still names the
	// checkout, and the target-side rule stays as defense in depth.
	err := removeOwnedTree(root, checkout)
	if err == nil || !strings.Contains(err.Error(), "contains the git checkout") {
		t.Fatalf("a checkout must be refused, got %v", err)
	}
	if _, statErr := os.Lstat(filepath.Join(checkout, ".git")); statErr != nil {
		t.Fatalf("the refused checkout must survive: %v", statErr)
	}
}

// TestOwnedRootRefusesAncestorsAndCheckouts is the AT1384-CLN-ROOT-CLAIM
// regression: the root - not only the target - must be held to the protected
// list and to the checkout rule, because removing anything beneath an accepted
// parent reaches the protected tree below it.
//
// Every case runs on a synthetic tree under the test's own directory with HOME
// redirected into it, so the real home and the registered checkout are never the
// subject of a deletion, and the sentinel sits outside every deletion root.
func TestOwnedRootRefusesAncestorsAndCheckouts(t *testing.T) {
	caseRoot := t.TempDir()
	home := filepath.Join(caseRoot, "home")
	sentinel := filepath.Join(caseRoot, "sentinel")
	if err := os.MkdirAll(home, 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(sentinel, []byte("outside every intended deletion root\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", home)

	writeKeep := func(path string) string {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte("survives\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		return path
	}

	// Control: a strict descendant of an owned cache root is still removable.
	cacheRoot := filepath.Join(home, ".cache", "apptheory-owned")
	cacheKeep := filepath.Join(cacheRoot, "deep", "keep.txt")
	writeKeep(cacheKeep)
	if err := removeOwnedTree(cacheRoot, filepath.Join(cacheRoot, "deep")); err != nil {
		t.Fatalf("an owned cache root must keep deleting its descendants: %v", err)
	}
	if _, err := os.Lstat(filepath.Join(cacheRoot, "deep")); !os.IsNotExist(err) {
		t.Fatalf("the owned descendant survived: %v", err)
	}

	// An owned root that is an ancestor of HOME reaches the home directory.
	ancestorKeep := writeKeep(filepath.Join(cacheRoot, "sibling", "keep.txt"))
	if err := removeOwnedTree(caseRoot, filepath.Join(cacheRoot, "sibling")); err == nil ||
		!strings.Contains(err.Error(), "is never an ancestor of it") {
		t.Fatalf("a root that is an ancestor of $HOME must be refused, got %v", err)
	}
	if _, err := os.Lstat(ancestorKeep); err != nil {
		t.Fatalf("the refused delete removed case state beneath the synthetic home: %v", err)
	}

	// A root that is a foreign checkout would delete inside its history.
	foreign := filepath.Join(caseRoot, "foreign")
	if err := os.MkdirAll(filepath.Join(foreign, ".git"), 0o750); err != nil {
		t.Fatal(err)
	}
	foreignKeep := writeKeep(filepath.Join(foreign, "src", "keep.go"))
	if err := removeOwnedTree(foreign, filepath.Join(foreign, "src")); err == nil ||
		!strings.Contains(err.Error(), "is a git checkout") {
		t.Fatalf("a root that is a git checkout must be refused, got %v", err)
	}
	if _, err := os.Lstat(foreignKeep); err != nil {
		t.Fatalf("the refused delete removed a foreign checkout's file: %v", err)
	}

	// A root that carries a checkout reaches it from one level down.
	share := filepath.Join(caseRoot, "share")
	if err := os.MkdirAll(filepath.Join(share, "foreign", ".git"), 0o750); err != nil {
		t.Fatal(err)
	}
	shareKeep := writeKeep(filepath.Join(share, "plain", "keep.txt"))
	if err := removeOwnedTree(share, filepath.Join(share, "plain")); err == nil ||
		!strings.Contains(err.Error(), "contains the git checkout") {
		t.Fatalf("a root that carries a git checkout must be refused, got %v", err)
	}
	if _, err := os.Lstat(shareKeep); err != nil {
		t.Fatalf("the refused delete removed an unrelated file: %v", err)
	}

	// The same rule guards --data-dir, which creates and widens its root.
	if _, err := normalizeDataDir(share); err == nil || !strings.Contains(err.Error(), "contains the git checkout") {
		t.Fatalf("--data-dir must refuse a root that carries a git checkout, got %v", err)
	}

	// Read through a root fixed at the request directory, so the sentinel is named
	// as a literal relative to a root rather than as a variable path.
	if data, err := fs.ReadFile(os.DirFS(caseRoot), "sentinel"); err != nil ||
		string(data) != "outside every intended deletion root\n" {
		t.Fatalf("the sentinel outside every deletion root did not survive: %q, %v", data, err)
	}
}

func TestNormalizeDataDirRefusesAPathTheRunDoesNotOwn(t *testing.T) {
	home, homeErr := os.UserHomeDir()
	cwd, cwdErr := os.Getwd()

	if _, err := normalizeDataDir("relative/data"); err == nil || !strings.Contains(err.Error(), "is relative") {
		t.Fatalf("a relative data directory must be refused, got %v", err)
	}
	if _, err := normalizeDataDir("/"); err == nil || !strings.Contains(err.Error(), "filesystem root") {
		t.Fatalf("the filesystem root must be refused, got %v", err)
	}
	if homeErr == nil {
		if _, err := normalizeDataDir(home); err == nil || !strings.Contains(err.Error(), "the home directory") {
			t.Fatalf("the home directory must be refused, got %v", err)
		}
	}
	if cwdErr == nil {
		if _, err := normalizeDataDir(cwd); err == nil || !strings.Contains(err.Error(), "the working directory") {
			t.Fatalf("the working directory must be refused, got %v", err)
		}
	}

	// The data directory must also satisfy the Docker share rule (under $HOME or
	// the checkout), so the accepted case lives under the test's own home scratch.
	owned := filepath.Join(testSharedDir(t), "data")
	resolved, err := normalizeDataDir(owned)
	if err != nil {
		t.Fatalf("an owned data directory must be accepted: %v", err)
	}
	if info, statErr := os.Stat(resolved); statErr != nil || !info.IsDir() {
		t.Fatalf("the accepted data directory must exist: %v", statErr)
	}
	if value, emptyErr := normalizeDataDir(""); emptyErr != nil || value != "" {
		t.Fatalf("empty must keep the documented ephemeral default: %q, %v", value, emptyErr)
	}
}
