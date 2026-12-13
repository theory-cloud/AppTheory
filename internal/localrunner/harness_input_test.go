package localrunner

import (
	"archive/tar"
	"bytes"
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// These are the contract tests for the resolution mechanism behind
// `local-harness-input` v0.2 rules I2 and I3. Every fixture is a throwaway
// repository in the test's own scratch directory, and every application and role
// name here is synthetic: this mechanism names no consumer.

const (
	harnessTestRepository = "synthetic-owner/synthetic-app"
	harnessTestCanonical  = "https://github.com/synthetic-owner/synthetic-app.git"
	harnessTestBranch     = "staging"
)

// harnessTestGit runs one git command in a test repository with an isolated
// configuration and a fixed identity, so a host's git configuration cannot change
// what these tests observe.
func harnessTestGit(t *testing.T, directory string, argv ...string) string {
	t.Helper()
	full := append([]string{"-C", directory}, argv...)
	command := exec.CommandContext(context.Background(), "git", full...) //nolint:gosec // fixed subcommands in a test
	command.Env = append(os.Environ(),
		"GIT_CONFIG_GLOBAL="+filepath.Join(t.TempDir(), "gitconfig"),
		"GIT_CONFIG_SYSTEM="+os.DevNull,
		"GIT_AUTHOR_NAME=synthetic",
		"GIT_AUTHOR_EMAIL=synthetic@example.invalid",
		"GIT_COMMITTER_NAME=synthetic",
		"GIT_COMMITTER_EMAIL=synthetic@example.invalid",
		"GIT_AUTHOR_DATE=2026-01-01T00:00:00Z",
		"GIT_COMMITTER_DATE=2026-01-01T00:00:00Z",
	)
	stdout, stderr, err := runAndCollect(command)
	if err != nil {
		t.Fatalf("git %s: %v (%s%s)", strings.Join(argv, " "), err, stdout, stderr)
	}
	return strings.TrimSpace(stdout)
}

// harnessTestOrigin creates an origin repository with two commits and returns its
// path, the head commit and the tree of that commit.
func harnessTestOrigin(t *testing.T) (origin, head, tree string) {
	t.Helper()
	root := t.TempDir()
	work := filepath.Join(root, "work")
	if err := os.MkdirAll(work, 0o750); err != nil {
		t.Fatalf("create the work tree: %v", err)
	}
	harnessTestGit(t, work, "init", "--quiet", "--initial-branch", harnessTestBranch)
	harnessTestWrite(t, filepath.Join(work, "README.md"), "first\n")
	harnessTestGit(t, work, "add", "README.md")
	harnessTestGit(t, work, "commit", "--quiet", "-m", "first")
	harnessTestWrite(t, filepath.Join(work, "app.txt"), "genuine bytes\n")
	harnessTestGit(t, work, "add", "app.txt")
	harnessTestGit(t, work, "commit", "--quiet", "-m", "second")
	origin = filepath.Join(root, "origin.git")
	harnessTestGit(t, root, "clone", "--quiet", "--bare", work, origin)
	head = harnessTestGit(t, origin, "rev-parse", "refs/heads/"+harnessTestBranch)
	tree = harnessTestGit(t, origin, "rev-parse", head+"^{tree}")
	return origin, head, tree
}

// harnessTestCheckout creates a registered checkout whose origin is the canonical
// address of the synthetic repository.
func harnessTestCheckout(t *testing.T, origin string) string {
	t.Helper()
	checkout := filepath.Join(t.TempDir(), "checkout")
	if err := os.MkdirAll(checkout, 0o750); err != nil {
		t.Fatalf("create the checkout: %v", err)
	}
	harnessTestGit(t, filepath.Dir(checkout), "clone", "--quiet", origin, checkout)
	harnessTestGit(t, checkout, "remote", "set-url", "origin", harnessTestCanonical)
	return checkout
}

func harnessTestWrite(t *testing.T, path, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		t.Fatalf("create %s: %v", filepath.Dir(path), err)
	}
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatalf("write %s: %v", path, err)
	}
}

// harnessTestObserve is the test seam for the head: these tests are the only
// caller that may hand the operation an observed head.
func harnessTestObserve(head string) func(context.Context, string, string) (string, error) {
	return func(context.Context, string, string) (string, error) { return head, nil }
}

// R1: the input is accepted at the head, materialized, and reports the commit, the
// tree, the address used and the channel.
func TestHarnessInputAcceptsHeadAndMaterializesExactlyThatCommit(t *testing.T) {
	origin, head, tree := harnessTestOrigin(t)
	checkout := harnessTestCheckout(t, origin)
	into := filepath.Join(t.TempDir(), "input")

	input, err := ResolveHarnessInput(context.Background(), HarnessInputRequest{
		Repository:  harnessTestRepository,
		BaseBranch:  harnessTestBranch,
		Checkout:    checkout,
		Into:        into,
		observeHead: harnessTestObserve(head),
		fetchFrom:   origin,
	})
	if err != nil {
		t.Fatalf("resolve the input: %v", err)
	}
	if input.Commit != head {
		t.Fatalf("commit = %q, want the observed head %q", input.Commit, head)
	}
	if input.Tree != tree {
		t.Fatalf("tree = %q, want %q", input.Tree, tree)
	}
	if input.Remote != harnessTestCanonical {
		t.Fatalf("remote = %q, want the canonical address %q", input.Remote, harnessTestCanonical)
	}
	if input.HeadObservedVia != HarnessInputHeadChannel {
		t.Fatalf("head channel = %q, want %q", input.HeadObservedVia, HarnessInputHeadChannel)
	}
	if !strings.HasPrefix(input.ArchiveSHA256, "sha256:") || len(input.ArchiveSHA256) != len("sha256:")+64 {
		t.Fatalf("archive digest = %q, want one sha256 digest", input.ArchiveSHA256)
	}
	// The materialized bytes are the observed commit's, and the directory is an
	// ordinary one with no .git.
	content, readErr := os.ReadFile(filepath.Join(into, "app.txt")) //nolint:gosec // a path this test built
	if readErr != nil {
		t.Fatalf("read the materialized file: %v", readErr)
	}
	if string(content) != "genuine bytes\n" {
		t.Fatalf("materialized bytes = %q", string(content))
	}
	if _, statErr := os.Stat(filepath.Join(into, ".git")); statErr == nil {
		t.Fatal("the materialized directory carries a .git entry")
	}
	wantFiles := []string{"README.md", "app.txt"}
	for _, name := range wantFiles {
		if _, statErr := os.Stat(filepath.Join(into, name)); statErr != nil {
			t.Fatalf("the materialized directory is missing %s: %v", name, statErr)
		}
	}
}

// R1: the operation reads the checkout and never modifies it.
func TestHarnessInputNeverModifiesTheCheckoutItReads(t *testing.T) {
	origin, head, _ := harnessTestOrigin(t)
	checkout := harnessTestCheckout(t, origin)
	before := harnessTestGit(t, checkout, "rev-parse", "HEAD")
	statusBefore := harnessTestGit(t, checkout, "status", "--porcelain")

	if _, err := ResolveHarnessInput(context.Background(), HarnessInputRequest{
		Repository:  harnessTestRepository,
		BaseBranch:  harnessTestBranch,
		Checkout:    checkout,
		Into:        filepath.Join(t.TempDir(), "input"),
		observeHead: harnessTestObserve(head),
		fetchFrom:   origin,
	}); err != nil {
		t.Fatalf("resolve the input: %v", err)
	}
	if after := harnessTestGit(t, checkout, "rev-parse", "HEAD"); after != before {
		t.Fatalf("the checkout's HEAD moved from %s to %s", before, after)
	}
	if after := harnessTestGit(t, checkout, "status", "--porcelain"); after != statusBefore {
		t.Fatalf("the checkout's working tree changed: %q -> %q", statusBefore, after)
	}
}

// R1: a revision that is not the observed head is refused naming what the
// operation saw: a remote that has moved past the observation, and an observation
// the remote does not serve.
func TestHarnessInputRefusesARevisionThatIsNotTheObservedHead(t *testing.T) {
	origin, head, _ := harnessTestOrigin(t)
	parent := harnessTestGit(t, origin, "rev-parse", head+"^")

	t.Run("the remote has moved past the observation", func(t *testing.T) {
		checkout := harnessTestCheckout(t, origin)
		_, err := ResolveHarnessInput(context.Background(), HarnessInputRequest{
			Repository:  harnessTestRepository,
			BaseBranch:  harnessTestBranch,
			Checkout:    checkout,
			Into:        filepath.Join(t.TempDir(), "input"),
			observeHead: harnessTestObserve(parent),
			fetchFrom:   origin,
		})
		assertHarnessInputRefused(t, err, "I4")
		assertNamesBoth(t, err, parent, head)
	})

	t.Run("the observation names a commit the remote does not serve", func(t *testing.T) {
		checkout := harnessTestCheckout(t, origin)
		harnessTestWrite(t, filepath.Join(checkout, "local.txt"), "local only\n")
		harnessTestGit(t, checkout, "add", "local.txt")
		harnessTestGit(t, checkout, "commit", "--quiet", "-m", "local only")
		local := harnessTestGit(t, checkout, "rev-parse", "HEAD")
		_, err := ResolveHarnessInput(context.Background(), HarnessInputRequest{
			Repository:  harnessTestRepository,
			BaseBranch:  harnessTestBranch,
			Checkout:    checkout,
			Into:        filepath.Join(t.TempDir(), "input"),
			observeHead: harnessTestObserve(local),
			fetchFrom:   origin,
		})
		assertHarnessInputRefused(t, err, "I4")
		assertNamesBoth(t, err, local, head)
	})
}

// assertNamesBoth requires a refusal to name both identifiers it compared.
func assertNamesBoth(t *testing.T, err error, observed, fetched string) {
	t.Helper()
	if err == nil {
		return
	}
	for _, want := range []string{observed, fetched} {
		if !strings.Contains(err.Error(), want) {
			t.Fatalf("the refusal does not name %s: %v", want, err)
		}
	}
}

// R1: a fork is refused, naming the configured and the effective address.
func TestHarnessInputRefusesAForkOrigin(t *testing.T) {
	origin, head, _ := harnessTestOrigin(t)
	checkout := harnessTestCheckout(t, origin)
	fork := "https://github.com/synthetic-fork/synthetic-app.git"
	harnessTestGit(t, checkout, "remote", "set-url", "origin", fork)

	_, err := ResolveHarnessInput(context.Background(), HarnessInputRequest{
		Repository:  harnessTestRepository,
		BaseBranch:  harnessTestBranch,
		Checkout:    checkout,
		Into:        filepath.Join(t.TempDir(), "input"),
		observeHead: harnessTestObserve(head),
	})
	assertHarnessInputRefused(t, err, "I2")
	for _, want := range []string{fork, harnessTestCanonical} {
		if err != nil && !strings.Contains(err.Error(), want) {
			t.Fatalf("the refusal does not name %s: %v", want, err)
		}
	}
}

// R1: a canonical address rewritten to a mirror is refused, naming the configured
// spelling and the address the fetch would really use.
func TestHarnessInputRefusesACanonicalAddressRewrittenToAMirror(t *testing.T) {
	origin, head, _ := harnessTestOrigin(t)
	checkout := harnessTestCheckout(t, origin)
	mirror := "https://mirror.invalid/synthetic-app.git"
	harnessTestGit(t, checkout, "config", "url."+mirror+".insteadOf", harnessTestCanonical)

	_, err := ResolveHarnessInput(context.Background(), HarnessInputRequest{
		Repository:  harnessTestRepository,
		BaseBranch:  harnessTestBranch,
		Checkout:    checkout,
		Into:        filepath.Join(t.TempDir(), "input"),
		observeHead: harnessTestObserve(head),
	})
	assertHarnessInputRefused(t, err, "I2")
	for _, want := range []string{mirror, harnessTestCanonical} {
		if err != nil && !strings.Contains(err.Error(), want) {
			t.Fatalf("the refusal does not name %s: %v", want, err)
		}
	}
}

// R1: a planted refs/replace/* ref cannot substitute bytes for a genuine commit
// identifier.
func TestHarnessInputYieldsGenuineBytesWithAPlantedReplaceRef(t *testing.T) {
	origin, head, tree := harnessTestOrigin(t)
	checkout := harnessTestCheckout(t, origin)
	// A second commit in the checkout whose content differs, planted as the
	// replacement of the observed commit.
	harnessTestWrite(t, filepath.Join(checkout, "app.txt"), "substituted bytes\n")
	harnessTestGit(t, checkout, "add", "app.txt")
	harnessTestGit(t, checkout, "commit", "--quiet", "-m", "substitute")
	substitute := harnessTestGit(t, checkout, "rev-parse", "HEAD")
	harnessTestGit(t, checkout, "replace", head, substitute)

	into := filepath.Join(t.TempDir(), "input")
	input, err := ResolveHarnessInput(context.Background(), HarnessInputRequest{
		Repository:  harnessTestRepository,
		BaseBranch:  harnessTestBranch,
		Checkout:    checkout,
		Into:        into,
		observeHead: harnessTestObserve(head),
		fetchFrom:   origin,
	})
	if err != nil {
		t.Fatalf("resolve the input with a planted replace ref: %v", err)
	}
	if input.Tree != tree {
		t.Fatalf("tree = %q, want the genuine %q", input.Tree, tree)
	}
	content, readErr := os.ReadFile(filepath.Join(into, "app.txt")) //nolint:gosec // a path this test built
	if readErr != nil {
		t.Fatalf("read the materialized file: %v", readErr)
	}
	if string(content) != "genuine bytes\n" {
		t.Fatalf("materialized bytes = %q, want the genuine bytes", string(content))
	}
}

// R1: with no GitHub API answer the input is refused, and no fallback channel is
// consulted: nothing is fetched or materialized.
func TestHarnessInputRefusesWithNoAPIObservation(t *testing.T) {
	origin, _, _ := harnessTestOrigin(t)
	checkout := harnessTestCheckout(t, origin)
	into := filepath.Join(t.TempDir(), "input")

	_, err := ResolveHarnessInput(context.Background(), HarnessInputRequest{
		Repository: harnessTestRepository,
		BaseBranch: harnessTestBranch,
		Checkout:   checkout,
		Into:       into,
		observeHead: func(context.Context, string, string) (string, error) {
			return "", errors.New("no answer from the API")
		},
		fetchFrom: origin,
	})
	assertHarnessInputRefused(t, err, "I3")
	if _, statErr := os.Stat(into); statErr == nil {
		t.Fatal("a refused input materialized a directory")
	}
	if !strings.Contains(err.Error(), "no second channel") {
		t.Fatalf("the refusal does not say there is no second channel: %v", err)
	}
}

// R1: a named release tag resolves the same way, to the commit it names.
func TestHarnessInputResolvesANamedReleaseTag(t *testing.T) {
	origin, head, tree := harnessTestOrigin(t)
	checkout := harnessTestCheckout(t, origin)
	harnessTestGit(t, origin, "tag", "v9.9.9", head)

	input, err := ResolveHarnessInput(context.Background(), HarnessInputRequest{
		Repository:  harnessTestRepository,
		Tag:         "v9.9.9",
		Checkout:    checkout,
		Into:        filepath.Join(t.TempDir(), "input"),
		observeHead: harnessTestObserve(head),
		fetchFrom:   origin,
	})
	if err != nil {
		t.Fatalf("resolve a release tag: %v", err)
	}
	if input.Commit != head || input.Tree != tree {
		t.Fatalf("tag resolved to commit=%q tree=%q, want %q and %q", input.Commit, input.Tree, head, tree)
	}
	if input.Tag != "v9.9.9" {
		t.Fatalf("tag = %q", input.Tag)
	}
}

// R1 (I7): extraction refuses every entry that could escape or substitute.
func TestExtractHarnessArchiveRefusesUnsafeEntries(t *testing.T) {
	cases := []struct {
		name    string
		header  *tar.Header
		content string
		want    string
	}{
		{"an escaping path", &tar.Header{Name: "../escape.txt", Mode: 0o644, Typeflag: tar.TypeReg, Size: 1}, "x", "escaping"},
		{"an absolute path", &tar.Header{Name: "/etc/passwd", Mode: 0o644, Typeflag: tar.TypeReg, Size: 1}, "x", "absolute"},
		{"a .git entry", &tar.Header{Name: ".git/config", Mode: 0o644, Typeflag: tar.TypeReg, Size: 1}, "x", ".git"},
		{"a nested .git entry", &tar.Header{Name: "vendor/.git/config", Mode: 0o644, Typeflag: tar.TypeReg, Size: 1}, "x", ".git"},
		{"a symlink", &tar.Header{Name: "link", Mode: 0o777, Typeflag: tar.TypeSymlink, Linkname: "/etc/passwd"}, "", "link"},
		{"a hard link", &tar.Header{Name: "hard", Mode: 0o644, Typeflag: tar.TypeLink, Linkname: "README.md"}, "", "link"},
		{"a device", &tar.Header{Name: "dev", Mode: 0o644, Typeflag: tar.TypeChar, Devmajor: 1}, "", "never has"},
		{"a setuid file", &tar.Header{Name: "setuid", Mode: 0o4755, Typeflag: tar.TypeReg, Size: 1}, "x", "setuid"},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			var buffer bytes.Buffer
			writer := tar.NewWriter(&buffer)
			if err := writer.WriteHeader(testCase.header); err != nil {
				t.Fatalf("write the header: %v", err)
			}
			if testCase.content != "" {
				if _, err := writer.Write([]byte(testCase.content)); err != nil {
					t.Fatalf("write the content: %v", err)
				}
			}
			if err := writer.Close(); err != nil {
				t.Fatalf("close the archive: %v", err)
			}
			into := t.TempDir()
			_, err := ExtractHarnessArchive(bytes.NewReader(buffer.Bytes()), into)
			if err == nil {
				t.Fatalf("the entry was accepted")
			}
			if !strings.Contains(err.Error(), testCase.want) {
				t.Fatalf("refusal = %v, want it to mention %q", err, testCase.want)
			}
			// Nothing escaped into the parent of the target directory.
			if _, statErr := os.Stat(filepath.Join(filepath.Dir(into), "escape.txt")); statErr == nil {
				t.Fatal("an entry escaped the materialization directory")
			}
		})
	}
}

// R1 (I7): a plain archive is accepted, and a directory that already carries
// anything is refused.
func TestExtractHarnessArchiveAcceptsAPlainArchive(t *testing.T) {
	var buffer bytes.Buffer
	writer := tar.NewWriter(&buffer)
	entries := []struct {
		header  *tar.Header
		content string
	}{
		{&tar.Header{Name: "docs/", Mode: 0o755, Typeflag: tar.TypeDir}, ""},
		{&tar.Header{Name: "docs/readme.md", Mode: 0o644, Typeflag: tar.TypeReg, Size: 5}, "hello"},
		{&tar.Header{Name: "run.sh", Mode: 0o755, Typeflag: tar.TypeReg, Size: 4}, "true"},
	}
	for _, entry := range entries {
		if err := writer.WriteHeader(entry.header); err != nil {
			t.Fatalf("write the header: %v", err)
		}
		if entry.content != "" {
			if _, err := writer.Write([]byte(entry.content)); err != nil {
				t.Fatalf("write the content: %v", err)
			}
		}
	}
	if err := writer.Close(); err != nil {
		t.Fatalf("close the archive: %v", err)
	}
	into := filepath.Join(t.TempDir(), "fresh")
	written, err := ExtractHarnessArchive(bytes.NewReader(buffer.Bytes()), into)
	if err != nil {
		t.Fatalf("extract: %v", err)
	}
	if written != len(entries) {
		t.Fatalf("wrote %d entries, want %d", written, len(entries))
	}
	info, statErr := os.Stat(filepath.Join(into, "run.sh"))
	if statErr != nil {
		t.Fatalf("stat the executable: %v", statErr)
	}
	if info.Mode().Perm()&0o111 == 0 {
		t.Fatalf("the executable bit was dropped: %v", info.Mode())
	}
	if _, err := ExtractHarnessArchive(bytes.NewReader(buffer.Bytes()), into); err == nil {
		t.Fatal("a directory that already carries entries was reused")
	}
}

// R1: a repository statement is <owner>/<name>, and nothing else is inferred from a
// spelling.
func TestCanonicalRemoteAddressesRefusesAnythingButARepository(t *testing.T) {
	for _, statement := range []string{"", "https://github.com/owner/name", "owner", "owner/name.git", "/name", "owner/name/path"} {
		if _, _, err := CanonicalRemoteAddresses(statement); err == nil {
			t.Fatalf("%q was accepted as a repository statement", statement)
		}
	}
	https, ssh, err := CanonicalRemoteAddresses(harnessTestRepository)
	if err != nil {
		t.Fatalf("resolve the canonical addresses: %v", err)
	}
	if https != harnessTestCanonical {
		t.Fatalf("https = %q", https)
	}
	if ssh != "git@github.com:"+harnessTestRepository {
		t.Fatalf("ssh = %q", ssh)
	}
	if got := HarnessRepositoryFromURL(ssh); got != harnessTestRepository {
		t.Fatalf("repository from the ssh spelling = %q", got)
	}
}

func assertHarnessInputRefused(t *testing.T, err error, rule string) {
	t.Helper()
	if err == nil {
		t.Fatalf("the input was accepted, want a %s refusal", rule)
	}
	var refusal *HarnessInputRefused
	if !errors.As(err, &refusal) {
		t.Fatalf("error %v is not a refusal", err)
	}
	if refusal.Rule != rule {
		t.Fatalf("refused by %q, want %q: %v", refusal.Rule, rule, err)
	}
}

// R1 (I7, ADV-1412-02): the destination's own tree is checked, not only the archive's
// names. A link standing where a directory belongs cannot carry a write outside the
// materialization: the entry is refused, nothing is written past the destination, and
// a refused materialization leaves nothing of its own behind.
func TestExtractHarnessArchiveRefusesALinkInTheDestination(t *testing.T) {
	cases := []struct {
		name   string
		header *tar.Header
		entry  string
	}{
		{"a file under a linked directory", &tar.Header{Name: "docs/notes.txt", Mode: 0o644, Typeflag: tar.TypeReg, Size: 5}, "docs"},
		{"a directory entry standing on a link", &tar.Header{Name: "docs/", Mode: 0o755, Typeflag: tar.TypeDir}, "docs"},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			var buffer bytes.Buffer
			writer := tar.NewWriter(&buffer)
			if err := writer.WriteHeader(testCase.header); err != nil {
				t.Fatalf("write the header: %v", err)
			}
			if testCase.header.Size > 0 {
				if _, err := writer.Write([]byte("hello")); err != nil {
					t.Fatalf("write the content: %v", err)
				}
			}
			if err := writer.Close(); err != nil {
				t.Fatalf("close the archive: %v", err)
			}

			holder := t.TempDir()
			outside := filepath.Join(holder, "outside")
			into := filepath.Join(holder, "materialization")
			for _, directory := range []string{outside, into} {
				if err := os.MkdirAll(directory, 0o750); err != nil {
					t.Fatalf("create %s: %v", directory, err)
				}
			}
			if err := os.Symlink(outside, filepath.Join(into, testCase.entry)); err != nil {
				t.Fatalf("plant the link: %v", err)
			}

			if _, err := ExtractHarnessArchive(bytes.NewReader(buffer.Bytes()), into); err == nil {
				t.Fatal("an entry was accepted through a link planted in the destination")
			}
			// Nothing reached the far side of the link.
			outsideEntries, err := os.ReadDir(outside)
			if err != nil {
				t.Fatalf("read the outside directory: %v", err)
			}
			if len(outsideEntries) != 0 {
				t.Fatalf("the materialization wrote %d entr(y/ies) outside its directory", len(outsideEntries))
			}
			// And nothing of its own is left behind: the planted link is all that is
			// there, because the link was not the extraction's to remove.
			intoEntries, err := os.ReadDir(into)
			if err != nil {
				t.Fatalf("read the materialization directory: %v", err)
			}
			if len(intoEntries) != 1 || intoEntries[0].Name() != testCase.entry {
				t.Fatalf("the refused materialization left %d entr(y/ies) behind", len(intoEntries))
			}
		})
	}
}

// R1 (I7, ADV-1412-02): the tree an extraction wrote is read back, and any entry that
// is not a plain file or directory, or that resolves outside the destination, refuses
// the whole materialization.
func TestVerifyHarnessMaterializationRefusesALinkOrAnEscape(t *testing.T) {
	holder := t.TempDir()
	into := filepath.Join(holder, "materialization")
	outside := filepath.Join(holder, "outside")
	for _, directory := range []string{into, outside} {
		if err := os.MkdirAll(directory, 0o750); err != nil {
			t.Fatalf("create %s: %v", directory, err)
		}
	}
	if err := os.WriteFile(filepath.Join(into, "plain.txt"), []byte("x"), 0o600); err != nil {
		t.Fatalf("write the plain entry: %v", err)
	}
	if err := os.WriteFile(filepath.Join(outside, "elsewhere.txt"), []byte("x"), 0o600); err != nil {
		t.Fatalf("write the outside entry: %v", err)
	}
	if err := verifyHarnessMaterialization(into); err != nil {
		t.Fatalf("a plain materialization was refused: %v", err)
	}
	link := filepath.Join(into, "linked.txt")
	if err := os.Symlink(filepath.Join(outside, "elsewhere.txt"), link); err != nil {
		t.Fatalf("plant the link: %v", err)
	}
	if err := verifyHarnessMaterialization(into); err == nil {
		t.Fatal("a materialization carrying a link was verified")
	}
	if err := os.Remove(link); err != nil {
		t.Fatalf("remove the link: %v", err)
	}
	// An empty destination has nothing to verify, which is what an empty archive has.
	empty := filepath.Join(holder, "empty")
	if err := verifyHarnessMaterialization(empty); err != nil {
		t.Fatalf("a destination that was never created was refused: %v", err)
	}
}

// R1 (I7, ADV-1412-02): a refusal leaves nothing behind, including the destination
// levels the extraction had to create for itself. The destination a caller already
// had is not the extraction's to remove, so only what it created goes.
func TestRefusedMaterializationRemovesWhatItCreated(t *testing.T) {
	var buffer bytes.Buffer
	writer := tar.NewWriter(&buffer)
	if err := writer.WriteHeader(&tar.Header{Name: "kept.txt", Mode: 0o644, Typeflag: tar.TypeReg, Size: 1}); err != nil {
		t.Fatalf("write the header: %v", err)
	}
	if _, err := writer.Write([]byte("x")); err != nil {
		t.Fatalf("write the content: %v", err)
	}
	if err := writer.WriteHeader(&tar.Header{Name: "privileged", Mode: 0o4755, Typeflag: tar.TypeReg, Size: 1}); err != nil {
		t.Fatalf("write the refused header: %v", err)
	}
	if _, err := writer.Write([]byte("x")); err != nil {
		t.Fatalf("write the refused content: %v", err)
	}
	if err := writer.Close(); err != nil {
		t.Fatalf("close the archive: %v", err)
	}

	holder := t.TempDir()
	created := filepath.Join(holder, "created")
	into := filepath.Join(created, "materialization")
	if _, err := ExtractHarnessArchive(bytes.NewReader(buffer.Bytes()), into); err == nil {
		t.Fatal("an archive carrying a setuid mode was accepted")
	}
	if _, statErr := os.Stat(created); statErr == nil {
		t.Fatal("the destination the refused extraction created survived its refusal")
	}
}
