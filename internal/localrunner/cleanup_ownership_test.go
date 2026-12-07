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

	err := removeOwnedTree(root, checkout)
	if err == nil || !strings.Contains(err.Error(), "is a git checkout") {
		t.Fatalf("a checkout must be refused, got %v", err)
	}
	if _, statErr := os.Lstat(filepath.Join(checkout, ".git")); statErr != nil {
		t.Fatalf("the refused checkout must survive: %v", statErr)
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
