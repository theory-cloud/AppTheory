package localrunner

// Harness input resolution.
//
// This file is the mechanism behind two rules of `local-harness-input` v0.2, and
// it names no application: a caller states a repository, a base branch (or a
// release tag) and a directory of its own, and the operation resolves the one
// revision that repository's base branch points at right now, fetches it, and
// materializes exactly that commit into the caller's directory.
//
//   - **I2 (the address actually used).** Before a checkout is used the effective
//     address `origin` will really be fetched from is resolved after every
//     configured rewrite (`url.<base>.insteadOf` and its kind), and anything that
//     is not one of the two canonical spellings of the caller's repository is
//     refused, naming both the configured and the effective address.
//   - **I3 (the head, through one channel).** The head is observed through the
//     GitHub API, whose answer passes through no git configuration, no URL
//     rewrite, no redirect and no proxy a repository or a user can set. If the
//     API cannot answer, the input is refused: there is no second channel, and no
//     flag, environment variable, file or harness argument supplies a head. Only
//     this package's own tests may hand the operation an observed head, which is
//     why the seam is an unexported field.
//
// The fetched objects must be the commit the API named. A commit identifier is
// content-addressed, so a mirror can serve those bytes or fail; it cannot
// substitute others. Every object read the operation makes - fetch, commit and
// tree inspection, archive - runs with git's replace objects disabled, because a
// `refs/replace/*` ref planted in the deriving checkout would otherwise make git
// serve substituted bytes for a genuine commit identifier.

import (
	"archive/tar"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/url"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

const (
	// HarnessInputSchema is the schema id of the record this operation reports.
	HarnessInputSchema = "apptheory_local_harness_input.v1"

	// HarnessInputHeadChannel is the channel a head may be observed through. It
	// is the only one: an input whose head cannot be observed this way is
	// refused.
	HarnessInputHeadChannel = "github-api"

	harnessInputGitHubHost    = "github.com"
	harnessInputRemoteName    = "origin"
	harnessInputMaxTarEntries = 200000
)

// harnessInputRepositoryPattern is the shape a caller states: an owner and a
// name, and nothing else. A scheme, a path, a user or a trailing `.git` is not a
// repository statement, and inferring an identity from a checkout's location, a
// directory name or a raw `origin` spelling is exactly what this mechanism must
// not do.
var harnessInputRepositoryPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9.-]*/[A-Za-z0-9._-]+$`)

var harnessInputCommitPattern = regexp.MustCompile(`^[0-9a-f]{40}$`)

// HarnessInputRefused is a refusal that names the rule it enforces, so a caller
// (and a test) can tell an address refusal from a head refusal.
type HarnessInputRefused struct {
	Rule   string
	Reason string
}

func (refusal *HarnessInputRefused) Error() string {
	return "refuse the harness input (" + refusal.Rule + "): " + refusal.Reason
}

// refuseInput builds the one refusal shape this file returns.
func refuseInput(rule, format string, args ...any) error {
	return &HarnessInputRefused{Rule: rule, Reason: fmt.Sprintf(format, args...)}
}

// CanonicalRemoteAddresses returns the two canonical spellings of a repository's
// remote: the HTTPS form a fetch uses, and the SSH form that is accepted as the
// same repository. Both name `github.com` and nothing else, so a caller cannot
// widen what is accepted by spelling a host of its own.
func CanonicalRemoteAddresses(repository string) (httpsAddress, sshAddress string, err error) {
	repository = strings.TrimSpace(repository)
	if !harnessInputRepositoryPattern.MatchString(repository) {
		return "", "", refuseInput("I1", "%q is not a repository statement: state <owner>/<name>, with no scheme and no path", repository)
	}
	if strings.HasSuffix(repository, ".git") {
		return "", "", refuseInput("I1", "%q carries a .git suffix; state <owner>/<name>", repository)
	}
	return "https://" + harnessInputGitHubHost + "/" + repository + ".git",
		"git@" + harnessInputGitHubHost + ":" + repository, nil
}

// HarnessInputRequest is what a caller states. Every field is a statement about
// the input, never an answer: no field carries a head, a commit, a tree or an
// address that is accepted without being resolved and checked here.
type HarnessInputRequest struct {
	// Repository is <owner>/<name> on the canonical host.
	Repository string
	// BaseBranch is the branch whose head is the input's revision.
	BaseBranch string
	// Tag resolves a named release tag instead of a branch head.
	Tag string
	// Checkout is a registered checkout to read. Empty lets the operation derive
	// a throwaway checkout of its own, which it removes again.
	Checkout string
	// Into is the caller-owned directory the commit is materialized into. It is
	// created, or must be empty.
	Into string
	// Stdout receives progress lines. Nil discards them.
	Stdout io.Writer

	// observeHead is the test seam: this package's tests are the only caller
	// that may hand the operation an observed head. No flag, environment
	// variable, file or harness argument reaches it.
	observeHead func(ctx context.Context, repository, refPath string) (string, error)
	// fetchFrom is the test seam for the transport a fetch runs against. A test
	// has no network, so it serves the bytes from a local path while the address
	// check still runs against the canonical address. No flag, environment
	// variable or harness argument reaches it either.
	fetchFrom string
	// clock is the test seam for the reported resolution time.
	clock func() time.Time
}

// HarnessInput is the record the operation reports: the revision, what serves
// it, the address actually used and the channel the head was observed through.
type HarnessInput struct {
	Schema           string `json:"schema"`
	Repository       string `json:"repository"`
	BaseBranch       string `json:"base_branch,omitempty"`
	Tag              string `json:"tag,omitempty"`
	Ref              string `json:"ref"`
	Remote           string `json:"remote"`
	ConfiguredRemote string `json:"configured_remote,omitempty"`
	Commit           string `json:"commit"`
	Tree             string `json:"tree"`
	HeadObservedVia  string `json:"head_observed_via"`
	RemoteHead       string `json:"remote_head_observed"`
	ArchiveSHA256    string `json:"archive_sha256"`
	Directory        string `json:"directory"`
	ResolvedAt       string `json:"resolved_at"`
}

// Summary names the input for a log line.
func (input *HarnessInput) Summary() string {
	ref := input.BaseBranch
	if input.Tag != "" {
		ref = "tag " + input.Tag
	}
	return fmt.Sprintf("%s at %s: commit=%s tree=%s remote=%s observed=%s directory=%s",
		input.Repository, ref, input.Commit, input.Tree, input.Remote, input.HeadObservedVia, input.Directory)
}

// JSON renders the record a caller reads.
func (input *HarnessInput) JSON() ([]byte, error) {
	document, err := json.MarshalIndent(input, "", "  ")
	if err != nil {
		return nil, fmt.Errorf("render the harness input record: %w", err)
	}
	return document, nil
}

// ResolveHarnessInput resolves the repository at its derived revision and
// materializes exactly that commit into the caller's directory. It switches,
// resets and modifies nothing in the checkout it reads, and it executes nothing
// it materializes.
func ResolveHarnessInput(ctx context.Context, req HarnessInputRequest) (*HarnessInput, error) {
	req, err := normalizeHarnessInputRequest(req)
	if err != nil {
		return nil, err
	}
	httpsAddress, _, err := CanonicalRemoteAddresses(req.Repository)
	if err != nil {
		return nil, err
	}
	work, cleanup, err := harnessInputWorkTree(ctx, &req, httpsAddress)
	if err != nil {
		return nil, err
	}
	defer cleanup()

	input := &HarnessInput{
		Schema:          HarnessInputSchema,
		Repository:      req.Repository,
		BaseBranch:      req.BaseBranch,
		Tag:             req.Tag,
		HeadObservedVia: HarnessInputHeadChannel,
		Directory:       req.Into,
	}
	input.Ref = "refs/heads/" + req.BaseBranch
	if req.Tag != "" {
		input.Ref = "refs/tags/" + req.Tag
	}

	// I2: the address `origin` is actually used as, after every configured
	// rewrite.
	configured, effective, err := harnessInputEffectiveRemote(ctx, work, req.Repository)
	if err != nil {
		return nil, err
	}
	input.ConfiguredRemote = configured
	input.Remote = effective

	// I3: the head, through the one channel that no configured rewrite reaches.
	observed, err := harnessInputObserveHead(ctx, &req)
	if err != nil {
		return nil, err
	}
	input.RemoteHead = observed

	// The fetched objects must be the commit thus observed.
	if err = harnessInputFetch(ctx, work, &req, observed, effective); err != nil {
		return nil, err
	}
	if err = harnessInputVerifyCommit(ctx, work, observed); err != nil {
		return nil, err
	}
	tree, err := harnessInputTree(ctx, work, observed)
	if err != nil {
		return nil, err
	}
	input.Commit = observed
	input.Tree = tree

	digest, err := harnessInputMaterialize(ctx, work, observed, req.Into)
	if err != nil {
		return nil, err
	}
	input.ArchiveSHA256 = digest
	input.ResolvedAt = harnessInputNow(&req).UTC().Format("2006-01-02T15:04:05Z")
	return input, nil
}

// normalizeHarnessInputRequest refuses an incomplete or contradictory statement
// before anything is read, fetched or created.
func normalizeHarnessInputRequest(req HarnessInputRequest) (HarnessInputRequest, error) {
	req.Repository = strings.TrimSpace(req.Repository)
	req.BaseBranch = strings.TrimSpace(req.BaseBranch)
	req.Tag = strings.TrimSpace(req.Tag)
	req.Checkout = strings.TrimSpace(req.Checkout)
	req.Into = strings.TrimSpace(req.Into)
	if req.BaseBranch == "" {
		req.BaseBranch = "staging"
	}
	if req.Tag != "" && strings.ContainsAny(req.Tag, " \t\n/~^:?*[\\") {
		return req, refuseInput("I6", "%q is not a tag name", req.Tag)
	}
	if req.Into == "" {
		return req, errors.New("state the directory the input is materialized into")
	}
	absolute, err := filepath.Abs(req.Into)
	if err != nil {
		return req, fmt.Errorf("resolve the materialization directory %s: %w", req.Into, err)
	}
	req.Into = absolute
	if req.Checkout != "" {
		checkout, checkoutErr := filepath.Abs(req.Checkout)
		if checkoutErr != nil {
			return req, fmt.Errorf("resolve the checkout %s: %w", req.Checkout, checkoutErr)
		}
		req.Checkout = checkout
		if harnessInputWithin(req.Into, checkout) {
			return req, refuseInput("I7", "the materialization directory %s is inside the checkout %s, which this operation never modifies", req.Into, checkout)
		}
	}
	return req, nil
}

// harnessInputWorkTree returns the checkout the operations read: the caller's own
// registered checkout, or a throwaway one this operation derives and removes. The
// caller's checkout is read only - nothing here switches, resets or writes it.
func harnessInputWorkTree(ctx context.Context, req *HarnessInputRequest, httpsAddress string) (string, func(), error) {
	if req.Checkout != "" {
		if _, err := os.Stat(filepath.Join(req.Checkout, ".git")); err != nil {
			return "", func() {}, refuseInput("I7", "%s is not a checkout: %v", req.Checkout, err)
		}
		return req.Checkout, func() {}, nil
	}
	directory, err := os.MkdirTemp("", "apptheory-input-*")
	if err != nil {
		return "", func() {}, fmt.Errorf("create a deriving checkout: %w", err)
	}
	cleanup := func() { _ = os.RemoveAll(directory) } //nolint:errcheck // the directory is this invocation's own
	if _, _, err := harnessInputGit(ctx, directory, "init", "--bare", "--quiet"); err != nil {
		_ = os.RemoveAll(directory) //nolint:errcheck // cleanup on the error path
		return "", func() {}, err
	}
	if _, _, err := harnessInputGit(ctx, directory, "remote", "add", harnessInputRemoteName, httpsAddress); err != nil {
		_ = os.RemoveAll(directory) //nolint:errcheck // cleanup on the error path
		return "", func() {}, err
	}
	return directory, cleanup, nil
}

// harnessInputEffectiveRemote resolves the address `origin` will really be used
// as, and refuses anything that is not one of the two canonical spellings of the
// caller's repository.
func harnessInputEffectiveRemote(ctx context.Context, work, repository string) (configured, effective string, err error) {
	configured, _, configErr := harnessInputGit(ctx, work, "config", "--get", "remote."+harnessInputRemoteName+".url")
	configured = strings.TrimSpace(configured)
	if configErr != nil {
		return "", "", refuseInput("I2", "the checkout %s states no %s remote address: %v", work, harnessInputRemoteName, configErr)
	}
	// `ls-remote --get-url` is the one command that reports the address after
	// every configured rewrite, because git itself applies them. It reads no
	// repository and contacts nothing.
	effective, _, err = harnessInputGit(ctx, work, "ls-remote", "--get-url", harnessInputRemoteName)
	effective = strings.TrimSpace(effective)
	if err != nil {
		return configured, "", refuseInput("I2", "resolve the effective %s address of %s: %v", harnessInputRemoteName, work, err)
	}
	if !harnessInputCanonicalAddress(repository, effective) {
		return configured, effective, refuseInput("I2",
			"the effective %s address of %s is %q but %s's canonical addresses are %q or %q: a fork, a mirror or a configured rewrite is refused",
			harnessInputRemoteName, work, effective, repository,
			"https://"+harnessInputGitHubHost+"/"+repository+".git",
			"git@"+harnessInputGitHubHost+":"+repository)
	}
	return configured, effective, nil
}

// harnessInputCanonicalAddress reports whether address is one of the two
// canonical spellings of repository. `pushInsteadOf` cannot divert a fetch and is
// therefore not consulted: the question is what a fetch uses.
func harnessInputCanonicalAddress(repository, address string) bool {
	httpsAddress, sshAddress, err := CanonicalRemoteAddresses(repository)
	if err != nil {
		return false
	}
	normalized := strings.TrimSpace(address)
	return normalized == httpsAddress || normalized == sshAddress
}

// harnessInputObserveHead observes the head through the GitHub API. There is no
// fallback: when the API cannot answer, the input is refused.
func harnessInputObserveHead(ctx context.Context, req *HarnessInputRequest) (string, error) {
	refPath := "/repos/" + req.Repository + "/git/ref/heads/" + req.BaseBranch
	if req.Tag != "" {
		refPath = "/repos/" + req.Repository + "/git/ref/tags/" + req.Tag
	}
	observe := req.observeHead
	if observe == nil {
		observe = observeHeadThroughGitHubAPI
	}
	observed, err := observe(ctx, req.Repository, refPath)
	if err != nil {
		return "", refuseInput("I3", "the head of %s at %s is not observable through the GitHub API, and there is no second channel: %v",
			req.Repository, refPath, err)
	}
	if !harnessInputCommitPattern.MatchString(observed) {
		return "", refuseInput("I3", "the GitHub API named %q for %s, which is not a full commit identifier", observed, refPath)
	}
	return observed, nil
}

// observeHeadThroughGitHubAPI asks the one channel that no git configuration, no
// URL rewrite, no redirect and no proxy a repository or a user can set reaches.
// A release tag resolves to the commit it names: an annotated tag is peeled
// through the tag object.
func observeHeadThroughGitHubAPI(ctx context.Context, repository, refPath string) (string, error) {
	ref, err := harnessInputGitHubAPI(ctx, refPath)
	if err != nil {
		return "", err
	}
	if commit := harnessInputObjectCommit(ref); commit != "" {
		return commit, nil
	}
	objectType, objectSHA := harnessInputObjectIdentity(ref)
	if objectType == "tag" {
		tag, tagErr := harnessInputGitHubAPI(ctx, "/repos/"+repository+"/git/tags/"+objectSHA)
		if tagErr != nil {
			return "", tagErr
		}
		if commit := harnessInputObjectCommit(tag); commit != "" {
			return commit, nil
		}
	}
	return "", fmt.Errorf("the GitHub answer %s names no commit", refPath)
}

// harnessInputGitHubAPI runs one `gh api` request with an environment built for
// that one command from an allowlist: the toolchain's PATH, the home directory the
// stored credential lives under, and the locale, and nothing else. A token in the
// caller's environment is not a channel this operation accepts.
func harnessInputGitHubAPI(ctx context.Context, refPath string) (map[string]any, error) {
	command := exec.CommandContext(ctx, "gh", "api", "--hostname", harnessInputGitHubHost, refPath) //nolint:gosec // a fixed gh subcommand plus a path this file builds
	command.Env = harnessInputGitHubEnvironment()
	stdout, stderr, err := runAndCollect(command)
	if err != nil {
		return nil, fmt.Errorf("%s", firstNonEmpty(dockerFirstLine(stderr), dockerFirstLine(stdout), err.Error()))
	}
	document := map[string]any{}
	if decodeErr := json.Unmarshal([]byte(stdout), &document); decodeErr != nil {
		return nil, fmt.Errorf("decode the GitHub answer for %s: %w", refPath, decodeErr)
	}
	return document, nil
}

// harnessInputGitHubEnvironment builds the environment one `gh api` command runs
// with: PATH, HOME and the locale, nothing else.
func harnessInputGitHubEnvironment() []string {
	environment := make([]string, 0, 5)
	for _, name := range []string{"PATH", "HOME", "LC_ALL", "LANG", "LC_CTYPE"} {
		if value, ok := os.LookupEnv(name); ok {
			environment = append(environment, name+"="+value)
		}
	}
	return environment
}

// harnessInputObjectCommit reads the commit a GitHub answer names, when it names
// one directly: a ref's object of type commit, or a commit document.
func harnessInputObjectCommit(document map[string]any) string {
	objectType, objectSHA := harnessInputObjectIdentity(document)
	if objectType == "commit" {
		return objectSHA
	}
	if objectType == "" {
		if sha, ok := document["sha"].(string); ok && harnessInputCommitPattern.MatchString(sha) {
			return sha
		}
	}
	return ""
}

// harnessInputObjectIdentity reads the `object` member's type and identifier.
func harnessInputObjectIdentity(document map[string]any) (objectType, objectSHA string) {
	object, ok := document["object"].(map[string]any)
	if !ok {
		return "", ""
	}
	if value, ok := object["type"].(string); ok {
		objectType = value
	}
	if value, ok := object["sha"].(string); ok {
		objectSHA = value
	}
	return objectType, objectSHA
}

// harnessInputFetch fetches only remote-tracking refs, and refuses when the remote
// does not serve the observed commit: a peer one commit behind, or a remote that
// has moved on, is refused naming both identifiers.
func harnessInputFetch(ctx context.Context, work string, req *HarnessInputRequest, observed, effective string) error {
	source := harnessInputRemoteName
	destination := "refs/remotes/" + harnessInputRemoteName + "/" + req.BaseBranch
	refspec := "+refs/heads/" + req.BaseBranch + ":" + destination
	if req.Tag != "" {
		// A release tag lands in this operation's own namespace: an input never
		// writes a tag into the checkout it reads.
		destination = "refs/apptheory/input/tags/" + req.Tag
		refspec = "+refs/tags/" + req.Tag + ":" + destination
	}
	if req.fetchFrom != "" {
		// Test seam: serve the bytes from a local path while the address check
		// above already ran against the canonical address. The refspec names a
		// ref in that repository exactly like the real one does.
		source = req.fetchFrom
	}
	if _, stderr, err := harnessInputGit(ctx, work, "fetch", "--quiet", "--no-tags", source, refspec); err != nil {
		return refuseInput("I3", "fetch %s from %s: %s", req.Repository, effective, firstNonEmpty(dockerFirstLine(stderr), err.Error()))
	}
	fetched, _, err := harnessInputGit(ctx, work, "rev-parse", "--verify", "--quiet", destination+"^{commit}")
	if err != nil {
		return refuseInput("I4", "the fetch produced no %s, so the observed commit cannot be the fetched one", destination)
	}
	fetched = strings.TrimSpace(fetched)
	if fetched != observed {
		return refuseInput("I4",
			"%s's %s is %s but the GitHub API observed %s: the input is not at the observed head",
			req.Repository, destination, fetched, observed)
	}
	return nil
}

// harnessInputVerifyCommit proves the object is a commit and that it exists, with
// replace refs disabled so a planted `refs/replace/*` cannot pass a substitute
// off as the observed identifier.
func harnessInputVerifyCommit(ctx context.Context, work, commit string) error {
	objectType, _, err := harnessInputGit(ctx, work, "cat-file", "-t", commit)
	if err != nil {
		return refuseInput("I3", "the observed commit %s is not in the fetched objects: %v", commit, err)
	}
	if strings.TrimSpace(objectType) != "commit" {
		return refuseInput("I3", "the observed identifier %s is a %s, not a commit", commit, strings.TrimSpace(objectType))
	}
	return nil
}

// harnessInputTree reads the tree the observed commit brings.
func harnessInputTree(ctx context.Context, work, commit string) (string, error) {
	tree, _, err := harnessInputGit(ctx, work, "rev-parse", "--verify", commit+"^{tree}")
	if err != nil {
		return "", fmt.Errorf("read the tree of %s: %w", commit, err)
	}
	tree = strings.TrimSpace(tree)
	if !harnessInputCommitPattern.MatchString(tree) {
		return "", fmt.Errorf("the tree of %s is %q, which is not a full object identifier", commit, tree)
	}
	return tree, nil
}

// harnessInputMaterialize writes exactly the observed commit's bytes into the
// caller-owned directory and reports the digest of the archive it wrote them
// from. It extracts, and it executes nothing.
func harnessInputMaterialize(ctx context.Context, work, commit, into string) (string, error) {
	if err := prepareHarnessInputDirectory(into); err != nil {
		return "", err
	}
	command := exec.CommandContext(ctx, "git", "-C", work, "--no-replace-objects", //nolint:gosec // a fixed git subcommand plus runner-owned values
		"archive", "--format=tar", commit)
	command.Env = harnessInputGitEnvironment()
	stdout, err := command.StdoutPipe()
	if err != nil {
		return "", fmt.Errorf("read the archive of %s: %w", commit, err)
	}
	command.Stderr = io.Discard
	if err := command.Start(); err != nil {
		return "", fmt.Errorf("start the archive of %s: %w", commit, err)
	}
	hasher := sha256.New()
	if _, err := ExtractHarnessArchive(io.TeeReader(stdout, hasher), into); err != nil {
		_ = command.Wait() //nolint:errcheck // the extraction error is the one reported
		return "", err
	}
	if err := command.Wait(); err != nil {
		return "", fmt.Errorf("archive %s: %w", commit, err)
	}
	return "sha256:" + hex.EncodeToString(hasher.Sum(nil)), nil
}

// prepareHarnessInputDirectory makes the caller-owned directory ready: it is
// created, or it exists and is empty. A directory carrying anything else is
// refused, because a materialization must not mix with bytes it did not write.
func prepareHarnessInputDirectory(into string) error {
	entries, err := os.ReadDir(into)
	if err != nil {
		if !errors.Is(err, os.ErrNotExist) {
			return refuseInput("I7", "read the materialization directory %s: %v", into, err)
		}
		if mkdirErr := os.MkdirAll(into, 0o750); mkdirErr != nil {
			return fmt.Errorf("create the materialization directory %s: %w", into, mkdirErr)
		}
		return nil
	}
	if len(entries) > 0 {
		return refuseInput("I7", "the materialization directory %s is not empty; a materialization is written into a fresh directory", into)
	}
	return nil
}

// ExtractHarnessArchive writes one tar stream into directory, refusing every
// entry that could escape it or that is not a plain file or directory. The rule is
// the contract's: no `.git`, no link, no device, no escaping path, and nothing
// ambiguous. It returns the number of entries it wrote.
//
// The destination is resolved once, before anything is written, and every entry is
// confined to the resolved directory: no level between the destination and an entry
// may be a link, so a link standing in the destination where a directory belongs
// cannot redirect a write outside it. The whole tree is then read back and refused
// unless every entry is a plain file or a directory whose resolved location is still
// inside the destination. A materialization that is refused leaves nothing behind.
func ExtractHarnessArchive(stream io.Reader, directory string) (int, error) {
	resolved, err := resolveAllowingMissing(directory)
	if err != nil {
		return 0, refuseInput("I7", "resolve the materialization directory %s: %v", directory, err)
	}
	into := &harnessMaterialization{directory: resolved}
	written, err := extractHarnessArchiveInto(stream, into)
	if err == nil {
		err = verifyHarnessMaterialization(resolved)
	}
	if err != nil {
		into.discard()
		return written, err
	}
	return written, nil
}

// extractHarnessArchiveInto is the extraction itself: it reads one entry at a time
// and writes it through the materialization, which is what confines it.
func extractHarnessArchiveInto(stream io.Reader, into *harnessMaterialization) (int, error) {
	reader := tar.NewReader(stream)
	written := 0
	for {
		header, err := reader.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return written, fmt.Errorf("read the archive: %w", err)
		}
		if header.Typeflag == tar.TypeXGlobalHeader || header.Typeflag == tar.TypeXHeader {
			// A pax extended header carries metadata for the entry that follows,
			// not an entry of the input. `git archive` emits one, so a reader that
			// refused it could not extract a real commit.
			continue
		}
		written++
		if written > harnessInputMaxTarEntries {
			return written, refuseInput("I7", "the archive carries more than %d entries", harnessInputMaxTarEntries)
		}
		name, err := harnessArchiveTarget(header)
		if err != nil {
			return written, err
		}
		if err := into.write(name, reader, header); err != nil {
			return written, err
		}
	}
	return written, nil
}

// harnessMaterialization is one extraction's own account of what it wrote: the
// destination it resolved, the files it created and the directories it created. A
// refusal removes exactly those, so a refused materialization leaves nothing behind
// and touches nothing that was already in the destination.
type harnessMaterialization struct {
	directory string
	created   []string
}

// ensureDestination creates the destination when it is missing, one level at a time,
// remembering each level it created.
func (into *harnessMaterialization) ensureDestination() error {
	missing := make([]string, 0, 4)
	for current := into.directory; ; {
		_, err := os.Lstat(current)
		if err == nil {
			break
		}
		if !errors.Is(err, os.ErrNotExist) {
			return refuseInput("I7", "read the materialization directory %s: %v", current, err)
		}
		missing = append(missing, current)
		parent := filepath.Dir(current)
		if parent == current {
			break
		}
		current = parent
	}
	for index := len(missing) - 1; index >= 0; index-- {
		if err := into.makeDirectory(missing[index]); err != nil {
			return err
		}
	}
	return nil
}

// makeDirectory creates one level of the materialization, and reports a level that
// already stands there as a link rather than following it: a link is what would
// carry a write outside the destination.
func (into *harnessMaterialization) makeDirectory(path string) error {
	err := os.Mkdir(path, 0o750)
	if err == nil {
		into.created = append(into.created, path)
		return nil
	}
	if !errors.Is(err, os.ErrExist) {
		return refuseInput("I7", "create the directory %s: %v", path, err)
	}
	info, statErr := os.Lstat(path)
	if statErr != nil {
		return refuseInput("I7", "read the directory %s: %v", path, statErr)
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return refuseInput("I7", "the materialization directory %s carries the link %s where a directory belongs; a link would carry a write outside the materialization", into.directory, path)
	}
	if !info.IsDir() {
		return refuseInput("I7", "the path %s in the materialization directory is not a directory", path)
	}
	return nil
}

// ensureParents creates every level between the destination and one entry's own
// path.
func (into *harnessMaterialization) ensureParents(relative string) error {
	parts := strings.Split(relative, string(filepath.Separator))
	current := into.directory
	for _, part := range parts[:len(parts)-1] {
		current = filepath.Join(current, part)
		if err := into.makeDirectory(current); err != nil {
			return err
		}
	}
	return nil
}

// discard removes what this extraction wrote, deepest first, and leaves anything it
// did not create alone.
func (into *harnessMaterialization) discard() {
	for index := len(into.created) - 1; index >= 0; index-- {
		_ = os.RemoveAll(into.created[index]) //nolint:errcheck // a refusal removes what it wrote, best effort
	}
}

// write creates one entry inside the destination, refusing a name that is not a
// path inside it, a mode that would carry privilege, a link anywhere on the way to
// it, and an entry it already wrote.
func (into *harnessMaterialization) write(name string, reader io.Reader, header *tar.Header) error {
	if name == "" {
		return nil
	}
	// The name came out of the archive, so it is checked here, at the write: it
	// must be a relative path with no way out, and the resolved destination must
	// sit under the directory the caller named.
	relative := filepath.FromSlash(name)
	if !filepath.IsLocal(relative) {
		return refuseInput("I7", "the archive entry %q is not a name inside the materialization directory", header.Name)
	}
	target := filepath.Join(into.directory, relative)
	if !strings.HasPrefix(target, filepath.Clean(into.directory)+string(filepath.Separator)) {
		return refuseInput("I7", "the archive entry %q resolves outside %s", header.Name, into.directory)
	}
	// The privilege bits are read from the archive's own mode word: os.FileMode
	// keeps them in its high bits, not in the permission field.
	if header.Mode&0o6000 != 0 {
		return refuseInput("I7", "the archive entry %q carries a setuid or setgid mode", header.Name)
	}
	// The archive's mode word is narrowed to its permission bits; the value is
	// bounded by the mask, so the conversion carries no overflow.
	mode := os.FileMode(header.Mode & 0o777) //nolint:gosec // masked to the permission field
	if err := into.ensureDestination(); err != nil {
		return err
	}
	if err := into.ensureParents(relative); err != nil {
		return err
	}
	if header.Typeflag == tar.TypeDir {
		return into.makeDirectory(target)
	}
	fileMode := os.FileMode(0o644)
	if mode&0o111 != 0 {
		fileMode = 0o755
	}
	// An exclusive creation opens a name no link is standing on: the operating
	// system refuses an existing path, which is what a planted link is.
	file, err := os.OpenFile(target, os.O_CREATE|os.O_EXCL|os.O_WRONLY, fileMode) //nolint:gosec // the path is resolved and confined above
	if err != nil {
		return refuseInput("I7", "create the archive entry %q: %v", header.Name, err)
	}
	into.created = append(into.created, target)
	if _, err := io.Copy(file, reader); err != nil { //nolint:gosec // the archive's own bytes, bounded by the archive
		_ = file.Close() //nolint:errcheck // the copy already failed
		return fmt.Errorf("write the archive entry %s: %w", target, err)
	}
	if err := file.Close(); err != nil {
		return fmt.Errorf("close the archive entry %s: %w", target, err)
	}
	// The file mode is set with the open above; an umask can only narrow it,
	// which is why the executable bit is applied again here.
	if fileMode&0o111 != 0 {
		if err := os.Chmod(target, fileMode); err != nil {
			return fmt.Errorf("restore the mode of %s: %w", target, err)
		}
	}
	return nil
}

// verifyHarnessMaterialization reads back the tree an extraction wrote and refuses
// it unless every entry is a plain file or a directory and every file's resolved
// location is still inside the destination. It is the other half of the guarantee
// the write makes: a link that appeared while the archive was being written is
// caught here, and the materialization is refused whole rather than kept in part.
func verifyHarnessMaterialization(directory string) error {
	resolved, err := filepath.EvalSymlinks(directory)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			// An archive that wrote nothing has nothing to verify.
			return nil
		}
		return refuseInput("I7", "resolve the materialization directory %s: %v", directory, err)
	}
	return filepath.WalkDir(resolved, func(path string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return refuseInput("I7", "read the materialization at %s: %v", path, walkErr)
		}
		if entry.Type()&fs.ModeSymlink != 0 {
			return refuseInput("I7", "the materialization carries the link %s; an input has no links", path)
		}
		if entry.IsDir() {
			return nil
		}
		if !entry.Type().IsRegular() {
			return refuseInput("I7", "the materialization carries the entry %s of type %v, which an input never has", path, entry.Type())
		}
		actual, evalErr := filepath.EvalSymlinks(path)
		if evalErr != nil {
			return refuseInput("I7", "resolve the materialization entry %s: %v", path, evalErr)
		}
		if !strings.HasPrefix(actual, resolved+string(filepath.Separator)) {
			return refuseInput("I7", "the materialization entry %s resolves to %s, which is outside %s", path, actual, resolved)
		}
		return nil
	})
}

// harnessArchiveTarget reads one entry's name and refuses every shape the contract
// refuses, returning the name relative to the materialization directory.
func harnessArchiveTarget(header *tar.Header) (string, error) {
	name := header.Name
	if name == "" || strings.ContainsRune(name, 0) || strings.Contains(name, `\`) {
		return "", refuseInput("I7", "the archive carries an unusable entry name %q", name)
	}
	if path.IsAbs(name) || filepath.IsAbs(name) {
		return "", refuseInput("I7", "the archive carries an absolute entry %q", name)
	}
	cleaned := path.Clean(name)
	if cleaned == "." {
		return "", nil
	}
	if cleaned == ".." || strings.HasPrefix(cleaned, "../") {
		return "", refuseInput("I7", "the archive carries an escaping entry %q", name)
	}
	for _, part := range strings.Split(cleaned, "/") {
		if strings.EqualFold(part, ".git") {
			return "", refuseInput("I7", "the archive carries a .git entry %q; an input is an ordinary directory with no .git", name)
		}
	}
	switch header.Typeflag {
	case tar.TypeDir, tar.TypeReg:
	case tar.TypeSymlink, tar.TypeLink:
		return "", refuseInput("I7", "the archive carries a link entry %q; an input has no links", name)
	default:
		return "", refuseInput("I7", "the archive carries the entry %q of type %q, which an input never has", name, header.Typeflag)
	}
	// The destination is resolved where it is written, not here: the write checks
	// that the name is local to the caller's directory before it touches anything.
	return cleaned, nil
}

// writeHarnessArchiveEntry creates one entry inside an existing materialization
// directory, refusing a name that is not a path inside it, a mode that would carry
// privilege, a link standing anywhere between the directory and the entry, and an
// entry it already wrote. It is the write with the materialization's own account
// discarded; a caller that must leave nothing behind on a refusal uses the account.
func writeHarnessArchiveEntry(directory, name string, reader io.Reader, header *tar.Header) error {
	if name == "" {
		return nil
	}
	resolved, err := resolveAllowingMissing(directory)
	if err != nil {
		return refuseInput("I7", "resolve the materialization directory %s: %v", directory, err)
	}
	return (&harnessMaterialization{directory: resolved}).write(name, reader, header)
}

// harnessInputGit runs one git command with replace objects disabled and every
// environment variable that could redirect the object database removed, so the
// bytes read belong to the identifier asked for.
func harnessInputGit(ctx context.Context, directory string, argv ...string) (string, string, error) {
	full := append([]string{"git", "-C", directory, "--no-replace-objects"}, argv...)
	command := exec.CommandContext(ctx, full[0], full[1:]...) //nolint:gosec // fixed subcommands plus runner-owned values
	command.Env = harnessInputGitEnvironment()
	return runAndCollect(command)
}

// harnessInputGitEnvironment is the environment every git command here runs with:
// the caller's, minus the variables that would point git at another object
// database, plus the one that disables replace refs.
func harnessInputGitEnvironment() []string {
	environment := make([]string, 0, len(os.Environ())+1)
	for _, entry := range os.Environ() {
		name, _, _ := strings.Cut(entry, "=")
		if harnessInputGitRedirect(name) {
			continue
		}
		environment = append(environment, entry)
	}
	return append(environment, "GIT_NO_REPLACE_OBJECTS=1")
}

// harnessInputGitRedirect reports whether a variable redirects git's object
// database or repository discovery away from the checkout named on the command
// line.
func harnessInputGitRedirect(name string) bool {
	switch name {
	case "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY",
		"GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_NAMESPACE", "GIT_COMMON_DIR",
		"GIT_REPLACE_REF_BASE", "GIT_NO_REPLACE_OBJECTS", "GIT_PREFIX":
		return true
	}
	return false
}

// harnessInputNow reads the clock through the request's seam.
func harnessInputNow(req *HarnessInputRequest) time.Time {
	if req.clock != nil {
		return req.clock()
	}
	return time.Now()
}

// harnessInputWithin reports whether child is inside parent, resolving both so a
// symlink cannot widen the answer.
func harnessInputWithin(child, parent string) bool {
	resolvedParent, err := resolveAllowingMissing(parent)
	if err != nil {
		return false
	}
	resolvedChild, err := resolveAllowingMissing(child)
	if err != nil {
		return false
	}
	if resolvedChild == resolvedParent {
		return true
	}
	return strings.HasPrefix(resolvedChild, resolvedParent+string(filepath.Separator))
}

// HarnessRepositoryFromURL extracts the <owner>/<name> a git remote address names,
// when it names one on the canonical host. It exists so a diagnostic can say what
// an address pointed at; it is never used to infer an input's identity.
func HarnessRepositoryFromURL(address string) string {
	address = strings.TrimSpace(address)
	if strings.HasPrefix(address, "git@"+harnessInputGitHubHost+":") {
		return strings.TrimSuffix(strings.TrimPrefix(address, "git@"+harnessInputGitHubHost+":"), ".git")
	}
	parsed, err := url.Parse(address)
	if err != nil || parsed.Host != harnessInputGitHubHost {
		return ""
	}
	return strings.TrimSuffix(strings.TrimPrefix(parsed.Path, "/"), ".git")
}
