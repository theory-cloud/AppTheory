package localrunner

import (
	"archive/tar"
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"testing"
	"time"
)

// These tests drive the shipped entry points — the ones a harness actually calls —
// rather than the unexported seams behind them, and they use one fabricated daemon
// answer and one fabricated `gh` on PATH so no daemon and no network are involved.

const (
	harnessTestCommitA = "1111111111111111111111111111111111111111"
	harnessTestCommitB = "2222222222222222222222222222222222222222"
)

// installFakeGitHubAPI puts a `gh` on PATH that answers one path from a fixed table.
// An answer starting with "refuse" makes the command fail; anything else is printed.
func installFakeGitHubAPI(t *testing.T, answers map[string]string) {
	t.Helper()
	names := make([]string, 0, len(answers))
	for name := range answers {
		names = append(names, name)
	}
	sort.Strings(names)
	script := &strings.Builder{}
	script.WriteString("#!/bin/sh\nfor argument in \"$@\"; do target=\"$argument\"; done\ncase \"$target\" in\n")
	for _, name := range names {
		script.WriteString("  '" + name + "')\n")
		if strings.HasPrefix(answers[name], "refuse") {
			script.WriteString("    echo 'the GitHub API answered nothing' >&2\n    exit 1\n")
		} else {
			script.WriteString("    cat <<'ANSWER'\n" + answers[name] + "\nANSWER\n")
		}
		script.WriteString("    ;;\n")
	}
	script.WriteString("  *)\n    echo \"unexpected path: $target\" >&2\n    exit 1\n    ;;\nesac\n")
	directory := t.TempDir()
	if err := os.WriteFile(filepath.Join(directory, "gh"), []byte(script.String()), 0o755); err != nil { //nolint:gosec // an executable the test wrote itself
		t.Fatalf("write the fabricated gh: %v", err)
	}
	t.Setenv("PATH", directory+string(os.PathListSeparator)+os.Getenv("PATH"))
}

// withEngineAnswer replaces the daemon read for one test.
func withEngineAnswer(t *testing.T, answer func(context.Context, string, string) (EngineInfo, error)) {
	t.Helper()
	original := engineIdentitySeam
	engineIdentitySeam = answer
	t.Cleanup(func() { engineIdentitySeam = original })
}

// oneEngineAnswer is the fabricated daemon: one identity, one limit, one architecture.
func oneEngineAnswer(id string) func(context.Context, string, string) (EngineInfo, error) {
	return func(context.Context, string, string) (EngineInfo, error) {
		return EngineInfo{ID: id, MemoryLimitBytes: 4 << 30, Architecture: "arm64"}, nil
	}
}

// R1 (I3): the head is read through the GitHub API, an annotated tag is peeled to
// the commit it names, and every answer this operation cannot use is refused.
func TestHarnessInputGitHubChannelAnswersAndPeelsATag(t *testing.T) {
	ref := "/repos/synthetic-owner/synthetic-app/git/ref/heads/main"
	tagRef := "/repos/synthetic-owner/synthetic-app/git/ref/tags/v9.9.9"
	tagObject := "/repos/synthetic-owner/synthetic-app/git/tags/" + harnessTestCommitB
	installFakeGitHubAPI(t, map[string]string{
		ref:       `{"object":{"type":"commit","sha":"` + harnessTestCommitA + `"}}`,
		tagRef:    `{"object":{"type":"tag","sha":"` + harnessTestCommitB + `"}}`,
		tagObject: `{"object":{"type":"commit","sha":"` + harnessTestCommitA + `"}}`,
		"/repos/synthetic-owner/synthetic-app/git/ref/heads/refused":   "refuse",
		"/repos/synthetic-owner/synthetic-app/git/ref/heads/nameless":  `{"object":{"type":"blob","sha":"` + harnessTestCommitA + `"}}`,
		"/repos/synthetic-owner/synthetic-app/git/ref/heads/unencoded": `{not json`,
	})
	ctx := context.Background()

	head, err := observeHeadThroughGitHubAPI(ctx, harnessTestRepository, ref)
	if err != nil || head != harnessTestCommitA {
		t.Fatalf("the head through the GitHub API = %q, %v", head, err)
	}
	// An annotated tag names a tag object; the commit it names is the answer.
	peeled, err := observeHeadThroughGitHubAPI(ctx, harnessTestRepository, tagRef)
	if err != nil || peeled != harnessTestCommitA {
		t.Fatalf("the release tag peeled to %q, %v", peeled, err)
	}
	// The answer carries the object, not only the commit.
	document, err := harnessInputGitHubAPI(ctx, ref)
	if err != nil {
		t.Fatalf("read the GitHub answer: %v", err)
	}
	if harnessInputObjectCommit(document) != harnessTestCommitA {
		t.Fatalf("the answer named %v", document)
	}
	for _, refused := range []string{
		"/repos/synthetic-owner/synthetic-app/git/ref/heads/refused",
		"/repos/synthetic-owner/synthetic-app/git/ref/heads/nameless",
		"/repos/synthetic-owner/synthetic-app/git/ref/heads/unencoded",
	} {
		if _, err := observeHeadThroughGitHubAPI(ctx, harnessTestRepository, refused); err == nil {
			t.Fatalf("%s was accepted", refused)
		}
	}
	if _, err := harnessInputGitHubAPI(ctx, "/repos/synthetic-owner/synthetic-app/git/ref/heads/unencoded"); err == nil ||
		!strings.Contains(err.Error(), "decode") {
		t.Fatalf("an undecodable answer = %v", err)
	}
}

// R1 (I3): the one command runs with an environment built from an allowlist, so a
// token in the caller's environment is not a channel this operation accepts.
func TestHarnessInputGitHubCommandEnvironmentIsAnAllowlist(t *testing.T) {
	t.Setenv("GITHUB_TOKEN", "a-token-the-operation-does-not-accept")
	t.Setenv("GH_TOKEN", "another-token-the-operation-does-not-accept")
	environment := harnessInputGitHubEnvironment()
	joined := strings.Join(environment, "\n")
	for _, forbidden := range []string{"GITHUB_TOKEN", "GH_TOKEN"} {
		if strings.Contains(joined, forbidden) {
			t.Fatalf("the command environment carries %s: %v", forbidden, environment)
		}
	}
	if !strings.Contains(joined, "PATH=") || !strings.Contains(joined, "HOME=") {
		t.Fatalf("the command environment lost PATH or HOME: %v", environment)
	}
	for _, entry := range environment {
		name, _, found := strings.Cut(entry, "=")
		if !found {
			t.Fatalf("a command environment entry is not a pair: %q", entry)
		}
		switch name {
		case "PATH", "HOME", "LC_ALL", "LANG", "LC_CTYPE":
		default:
			t.Fatalf("the command environment carries %s", name)
		}
	}
}

// R3 (L4, L6): a run inside a lane starts only when that lane holds a live claim made
// with its own marker on this engine.
func TestAdmissionHeldRequiresThisLanesLivingClaim(t *testing.T) {
	cache := t.TempDir()
	root := filepath.Join(cache, "lanes")
	lane := liveLane(t, root, "synthetic-lane-a", "alpha")
	withEngineAnswer(t, oneEngineAnswer(lane.Engine.ID))
	ctx := context.Background()

	if held, err := AdmissionHeld(ctx, root, lane.LaneID, "", "arm64"); err != nil || held {
		t.Fatalf("a lane with no record is held = %v, %v", held, err)
	}
	writeTestReservation(t, cache, lane.Engine.ID, lane.LaneID, 1<<20, lane.Owner)
	if held, err := AdmissionHeld(ctx, root, lane.LaneID, "", "arm64"); err != nil || !held {
		t.Fatalf("a lane with its own live claim is held = %v, %v", held, err)
	}
	// A record under another marker is not this lane's claim.
	foreign := lane.Owner
	foreign.Marker = "lane:synthetic-other:0123456789abcdef"
	writeTestReservation(t, cache, lane.Engine.ID, lane.LaneID, 1<<20, foreign)
	if held, err := AdmissionHeld(ctx, root, lane.LaneID, "", "arm64"); err != nil || held {
		t.Fatalf("a foreign record was taken as this lane's claim = %v, %v", held, err)
	}
	// An owner that is no longer running holds nothing.
	dead := liveOwner(t, lane.Owner.Marker)
	dead.StartedAt = "1970-01-01T00:00:00Z"
	writeTestReservation(t, cache, lane.Engine.ID, lane.LaneID, 1<<20, dead)
	if held, err := AdmissionHeld(ctx, root, lane.LaneID, "", "arm64"); err != nil || held {
		t.Fatalf("a dead owner's record was taken as a claim = %v, %v", held, err)
	}
	// The engine read is required: with no answer there is nothing to check against.
	withEngineAnswer(t, func(context.Context, string, string) (EngineInfo, error) {
		return EngineInfo{}, errors.New("the daemon did not answer")
	})
	if _, err := AdmissionHeld(ctx, root, lane.LaneID, "", "arm64"); err == nil {
		t.Fatal("an unanswerable daemon was accepted")
	}
	if _, err := AdmissionHeld(ctx, root, "synthetic-lane-unknown", "", "arm64"); err == nil {
		t.Fatal("an unknown lane was accepted")
	}
}

// liveLane allocates one lane whose owner is this test process, so the lane's owner
// is genuinely alive and its start instant is genuinely readable.
func liveLane(t *testing.T, root, laneID string, roles ...string) *LaneRecord {
	t.Helper()
	started, err := ProcessStartInstant(os.Getpid())
	if err != nil {
		t.Fatalf("read this process's start instant: %v", err)
	}
	if mkdirErr := os.MkdirAll(root, 0o750); mkdirErr != nil {
		t.Fatalf("create the lanes root: %v", mkdirErr)
	}
	lane, err := AllocateLane(context.Background(), LaneUpRequest{
		LaneID:         laneID,
		Roles:          roles,
		Root:           root,
		OwnerPID:       os.Getpid(),
		OwnerStartedAt: started,
		engine:         laneTestEngine(laneTestEngineID),
	})
	if err != nil {
		t.Fatalf("allocate lane %s: %v", laneID, err)
	}
	return lane
}

// R3: the shipped engine checks — one for a command inside a lane, one for the book —
// read the daemon through the one seam and pass its answer through to the caller.
func TestLaneEngineChecksReadTheDaemonThroughOneSeam(t *testing.T) {
	cache := t.TempDir()
	root := filepath.Join(cache, "lanes")
	lane := liveLane(t, root, "synthetic-lane-a", "alpha")
	ctx := context.Background()

	var asked, askedArch string
	withEngineAnswer(t, func(_ context.Context, dockerHost, arch string) (EngineInfo, error) {
		asked, askedArch = dockerHost, arch
		return EngineInfo{ID: lane.Engine.ID, MemoryLimitBytes: 4 << 30, Architecture: "arm64"}, nil
	})
	read, err := EngineIdentity(ctx, "unix:///synthetic/engine.sock", "arm64")
	if err != nil || read.ID != lane.Engine.ID {
		t.Fatalf("the identity read = %+v, %v", read, err)
	}
	if asked != "unix:///synthetic/engine.sock" || askedArch != "arm64" {
		t.Fatalf("the read was asked for %q/%q", asked, askedArch)
	}
	resolved, err := laneEngine(ctx, "", "arm64", nil)
	if err != nil || resolved.ID != lane.Engine.ID {
		t.Fatalf("the lane engine = %+v, %v", resolved, err)
	}
	checked, err := CheckLaneEngine(ctx, root, lane.LaneID, "", "arm64")
	if err != nil || checked.ID != lane.Engine.ID {
		t.Fatalf("the lane's engine = %+v, %v", checked, err)
	}
	writeTestReservation(t, cache, lane.Engine.ID, "synthetic-lane-b", 0, lane.Owner)
	report, err := ReportArbiter(ctx, cache, "", "arm64")
	if err != nil {
		t.Fatalf("report the registry: %v", err)
	}
	if report.Engine.ID != lane.Engine.ID || len(report.Records) != 1 || report.DefaultBytes != defaultLaneReserveBytes {
		t.Fatalf("the report = %+v", report)
	}
	// A declaration of zero bytes counts as the default reserve, and the record is
	// reported rather than deleted.
	if report.Records[0].Counted != defaultLaneReserveBytes {
		t.Fatalf("a zero declaration counted %d bytes", report.Records[0].Counted)
	}
	if _, statErr := os.Stat(filepath.Join(cache, laneArbiterDirName, lane.Engine.ID, "synthetic-lane-b"+laneRecordSuffix)); statErr != nil {
		t.Fatalf("the report deleted a record: %v", statErr)
	}

	// A daemon that reports another identity refuses the command and says why.
	withEngineAnswer(t, oneEngineAnswer("99999999-9999-4999-8999-999999999999"))
	if _, checkErr := CheckLaneEngine(ctx, root, lane.LaneID, "", "arm64"); checkErr == nil ||
		!strings.Contains(checkErr.Error(), "99999999-9999-4999-8999-999999999999") {
		t.Fatalf("a changed engine = %v", checkErr)
	}
	// The lane's own read reports what the daemon says; the comparison, not the
	// read, is what refuses a command.
	changed, err := laneEngine(ctx, "", "arm64", nil)
	if err != nil || changed.ID != "99999999-9999-4999-8999-999999999999" {
		t.Fatalf("the lane engine after the daemon changed = %+v, %v", changed, err)
	}
}

// R3 (L5, L6): the book reports what it cannot count and never removes it, and it
// refuses to read a registry it cannot open.
func TestArbiterReportSurfacesARefusedRegistry(t *testing.T) {
	withEngineAnswer(t, oneEngineAnswer(laneTestEngineID))
	ctx := context.Background()
	file := filepath.Join(t.TempDir(), "not-a-directory")
	if err := os.WriteFile(file, []byte("x"), 0o600); err != nil {
		t.Fatalf("write the file: %v", err)
	}
	// A registry path that is a file is reported, not invented away.
	if report, err := ReportArbiter(ctx, file, "", "arm64"); err == nil || report != nil {
		t.Fatalf("a registry that is a file = %+v, %v", report, err)
	}
	// A registry that does not exist yet is an empty book, not an error.
	empty, err := ReportArbiter(ctx, filepath.Join(t.TempDir(), "fresh"), "", "arm64")
	if err != nil || len(empty.Records) != 0 {
		t.Fatalf("an empty registry = %+v, %v", empty, err)
	}
}

// R3 (L4): a claim appears complete or not at all, and a claim another process holds
// is never overwritten.
func TestReservationClaimsAreWrittenInOneStep(t *testing.T) {
	directory := t.TempDir()
	admission := &Admission{
		dir:   directory,
		path:  filepath.Join(directory, "synthetic-lane-a"+laneRecordSuffix),
		owner: liveOwner(t, "lane:synthetic-a:0123456789abcdef"),
	}
	now := time.Date(2026, 12, 12, 0, 0, 0, 0, time.UTC)
	if err := writeReservation(admission, laneTestEngineID, 1<<20, now); err != nil {
		t.Fatalf("write the claim: %v", err)
	}
	if err := writeReservation(admission, laneTestEngineID, 1<<20, now); err == nil ||
		!strings.Contains(err.Error(), "already holds a reservation") {
		t.Fatalf("a second claim on one record = %v", err)
	}
	writeTestReservation(t, filepath.Dir(directory), laneTestEngineID, "synthetic-lane-b", 1<<20, admission.owner)
	missing := &Admission{
		dir:   filepath.Join(directory, "absent"),
		path:  filepath.Join(directory, "absent", "synthetic-lane-c"+laneRecordSuffix),
		owner: admission.owner,
	}
	if err := writeReservation(missing, laneTestEngineID, 1<<20, now); err == nil ||
		!strings.Contains(err.Error(), "create the reservation") {
		t.Fatalf("a claim in an absent registry = %v", err)
	}
	// A book it cannot read is an error, never a zero total.
	unreadable := &Admission{dir: filepath.Join(t.TempDir(), "a-file"), path: filepath.Join(directory, "x"+laneRecordSuffix)}
	if err := os.WriteFile(unreadable.dir, []byte("x"), 0o600); err != nil {
		t.Fatalf("write the file: %v", err)
	}
	if _, _, err := liveReservationTotal(unreadable); err == nil {
		t.Fatal("an unreadable book read as an empty book")
	}
}

// R2 (L8): teardown reports what the daemon refused, and stops at the first refusal.
func TestLaneTeardownSurfacesDaemonRefusals(t *testing.T) {
	root := t.TempDir()
	lane := liveLane(t, root, "synthetic-lane-a", "alpha")
	refusal := errors.New("the daemon refused")
	cases := []struct {
		name    string
		remover *failingRemover
	}{
		{name: "list containers", remover: &failingRemover{listContainers: refusal}},
		{name: "remove container", remover: &failingRemover{removeContainer: refusal}},
		{name: "list networks", remover: &failingRemover{listNetworks: refusal}},
		{name: "remove network", remover: &failingRemover{removeNetwork: refusal}},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			removed, err := removeLaneWith(context.Background(), root, lane.LaneID, testCase.remover)
			if !errors.Is(err, refusal) {
				t.Fatalf("%s = %d, %v", testCase.name, removed, err)
			}
		})
	}
	// The shipped entry point asks the selected daemon, and an unreachable daemon is
	// an error rather than a silent success.
	if _, err := RemoveLane(context.Background(), root, lane.LaneID, "unix:///nonexistent/synthetic.sock", "arm64", os.Stderr); err == nil {
		t.Fatal("teardown through an unreachable daemon succeeded")
	}
	// The lane is still there: nothing was removed on a refusal.
	if _, err := LoadLane(root, lane.LaneID); err != nil {
		t.Fatalf("the lane's record was removed by a refused teardown: %v", err)
	}
}

// failingRemover is a daemon surface that refuses exactly one operation.
type failingRemover struct {
	listContainers  error
	removeContainer error
	listNetworks    error
	removeNetwork   error
}

func (remover *failingRemover) ListContainers(context.Context, string) ([]string, error) {
	if remover.listContainers != nil {
		return nil, remover.listContainers
	}
	return []string{"container-synthetic-lane-a"}, nil
}

func (remover *failingRemover) RemoveContainerByID(context.Context, string) error {
	return remover.removeContainer
}

func (remover *failingRemover) ListNetworks(context.Context, string) ([]string, error) {
	if remover.listNetworks != nil {
		return nil, remover.listNetworks
	}
	return []string{"network-synthetic-lane-a"}, nil
}

func (remover *failingRemover) RemoveNetworkByID(context.Context, string) error {
	return remover.removeNetwork
}

// R2 (L1): every lane allocation input is checked before anything is written.
func TestLaneAllocationRefusals(t *testing.T) {
	ctx := context.Background()
	root := t.TempDir()
	refusal := errors.New("the daemon refused")
	request := func(laneID string) LaneUpRequest {
		return LaneUpRequest{
			LaneID:         laneID,
			Roles:          []string{"alpha"},
			Root:           root,
			OwnerPID:       os.Getpid(),
			OwnerStartedAt: "2026-12-12T00:00:00Z",
			engine:         laneTestEngine(laneTestEngineID),
		}
	}
	if _, err := AllocateLane(ctx, request("synthetic-lane-a")); err != nil {
		t.Fatalf("allocate a lane: %v", err)
	}
	if _, err := AllocateLane(ctx, request("synthetic-lane-a")); err == nil || !strings.Contains(err.Error(), "already exists") {
		t.Fatalf("a lane allocated twice = %v", err)
	}
	// An engine the daemon would not name is a refusal.
	unanswered := request("synthetic-lane-c")
	unanswered.engine = func(context.Context) (LaneEngine, error) { return LaneEngine{}, refusal }
	if _, err := AllocateLane(ctx, unanswered); !errors.Is(err, refusal) {
		t.Fatalf("a lane with no engine = %v", err)
	}
	// An owner that is not a process is a refusal.
	ownerless := request("synthetic-lane-d")
	ownerless.OwnerPID = -1
	ownerless.OwnerStartedAt = ""
	if _, err := AllocateLane(ctx, ownerless); err == nil {
		t.Fatal("a lane with no owner was allocated")
	}
	// A port block too small for the roles is a refusal.
	cramped := request("synthetic-lane-e")
	cramped.Roles = []string{"alpha", "beta"}
	cramped.PortBlock = 1
	if _, err := AllocateLane(ctx, cramped); err == nil || !strings.Contains(err.Error(), "cannot hold") {
		t.Fatalf("a cramped port block = %v", err)
	}
	// A root that cannot be created is a refusal.
	file := filepath.Join(t.TempDir(), "not-a-directory")
	if err := os.WriteFile(file, []byte("x"), 0o600); err != nil {
		t.Fatalf("write the file: %v", err)
	}
	blocked := request("synthetic-lane-f")
	blocked.Root = filepath.Join(file, "lanes")
	if _, err := AllocateLane(ctx, blocked); err == nil {
		t.Fatal("a lane was allocated under a root that cannot be created")
	}
	// A lane that names no role is a refusal.
	roleless := request("synthetic-lane-g")
	roleless.Roles = nil
	if _, err := AllocateLane(ctx, roleless); err == nil {
		t.Fatal("a lane with no role was allocated")
	}
}

// R3 (L4): admission refuses an owner it cannot trust, a declaration it cannot read,
// and a usage read that failed.
func TestAdmissionRefusalsBeforeItReserves(t *testing.T) {
	ctx := context.Background()
	root := t.TempDir()
	request := arbiterTestRequest(root, "synthetic-lane-a", 1<<20, 0, time.Second)
	request.Owner = &LaneOwner{PID: 0, Marker: "lane:synthetic-a:0123456789abcdef"}
	if _, err := AdmitLane(ctx, request); err == nil {
		t.Fatal("an owner record with no pid was admitted")
	}
	unreadableUsage := arbiterTestRequest(root, "synthetic-lane-a", 1<<20, 0, time.Second)
	unreadableUsage.usage = func(context.Context) (int64, error) {
		return 0, errors.New("the daemon would not say")
	}
	if _, err := AdmitLane(ctx, unreadableUsage); err == nil {
		t.Fatal("an unreadable usage was admitted")
	}
	noEngine := arbiterTestRequest(root, "synthetic-lane-a", 1<<20, 0, time.Second)
	noEngine.engine = func(context.Context) (EngineInfo, error) {
		return EngineInfo{}, errors.New("the daemon would not name itself")
	}
	if _, err := AdmitLane(ctx, noEngine); err == nil {
		t.Fatal("an engine that would not name itself was admitted")
	}
	negative := arbiterTestRequest(root, "synthetic-lane-a", 1<<20, 0, time.Second)
	value := int64(-1)
	negative.Reserve = &value
	if _, err := AdmitLane(ctx, negative); err == nil {
		t.Fatal("a negative declaration was admitted")
	}
	// A lane id that is not an identifier is a refusal.
	if _, err := AdmitLane(ctx, arbiterTestRequest(root, "Bad Lane", 1<<20, 0, time.Second)); err == nil {
		t.Fatal("an unusable lane id was admitted")
	}
	// A registry that cannot be created is a refusal.
	file := filepath.Join(t.TempDir(), "not-a-directory")
	if err := os.WriteFile(file, []byte("x"), 0o600); err != nil {
		t.Fatalf("write the file: %v", err)
	}
	blocked := arbiterTestRequest(file, "synthetic-lane-a", 1<<20, 0, time.Second)
	if _, err := AdmitLane(ctx, blocked); err == nil {
		t.Fatal("a registry that cannot be created was used")
	}
}

// writeReservationFile writes one record where a caller names it.
func writeReservationFile(t *testing.T, path string, owner LaneOwner, reserve int64) {
	t.Helper()
	record := &Reservation{
		Version:      LaneRecordVersion,
		Kind:         ReservationKind,
		LaneID:       strings.TrimSuffix(filepath.Base(path), laneRecordSuffix),
		EngineID:     laneTestEngineID,
		ReserveBytes: reserve,
		Owner:        owner,
		CreatedAt:    "2026-12-12T00:00:00Z",
	}
	encoded, err := json.MarshalIndent(record, "", "  ")
	if err != nil {
		t.Fatalf("encode the record: %v", err)
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		t.Fatalf("create the registry: %v", err)
	}
	if err := os.WriteFile(path, encoded, 0o600); err != nil {
		t.Fatalf("write the record: %v", err)
	}
}

// R3: an admission releases its own claim when the operator takes the lane down, and
// reports the refusal when the record is no longer its own.
func TestReleaseNamesARecordItWillNotRemove(t *testing.T) {
	directory := t.TempDir()
	path := filepath.Join(directory, "synthetic-lane-a"+laneRecordSuffix)
	owner := liveOwner(t, "lane:synthetic-a:0123456789abcdef")
	writeReservationFile(t, path, owner, 1<<20)
	admission := &Admission{dir: directory, path: path, owner: owner}
	if err := admission.Release(); err != nil {
		t.Fatalf("release our own claim: %v", err)
	}
	if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("our own claim survived its release: %v", err)
	}
	// Releases are idempotent, and a nil admission is not a claim.
	if err := admission.Release(); err != nil {
		t.Fatalf("release a claim that is already gone: %v", err)
	}
	var absent *Admission
	if err := absent.Release(); err != nil {
		t.Fatalf("release nothing: %v", err)
	}
	// A record another lane wrote under this lane's id is named, never removed.
	writeReservationFile(t, path, liveOwner(t, "lane:synthetic-b:fedcba9876543210"), 1<<20)
	if err := admission.Release(); err == nil || !strings.Contains(err.Error(), "not this lane's") {
		t.Fatalf("a foreign record = %v", err)
	}
	if _, err := os.Stat(path); err != nil {
		t.Fatalf("a foreign record was removed: %v", err)
	}
}

// R2 (L2): publishing a role address accepts only a role its lane declared, a port
// inside the lane's block, and the full commit and tree of what serves it.
func TestRoleAddressPublishingRefusals(t *testing.T) {
	root := t.TempDir()
	lane := liveLane(t, root, "synthetic-lane-a", "alpha", "beta")
	if _, err := PublishRoleAddress(root, "synthetic-lane-unknown", "alpha", lane.Ports.First, laneTestCommit, laneTestTree); err == nil {
		t.Fatal("a role was published in a lane that does not exist")
	}
	if _, err := PublishRoleAddress(root, lane.LaneID, "gamma", lane.Ports.First, laneTestCommit, laneTestTree); err == nil ||
		!strings.Contains(err.Error(), "does not declare") {
		t.Fatalf("an undeclared role = %v", err)
	}
	if _, err := PublishRoleAddress(root, lane.LaneID, "Alpha", lane.Ports.First, laneTestCommit, laneTestTree); err == nil {
		t.Fatal("an unusable role name was published")
	}
	if _, err := PublishRoleAddress(root, lane.LaneID, "alpha", lane.Ports.Last+1, laneTestCommit, laneTestTree); err == nil ||
		!strings.Contains(err.Error(), "outside") {
		t.Fatalf("a port outside the block = %v", err)
	}
	if _, err := PublishRoleAddress(root, lane.LaneID, "alpha", lane.Ports.First, "abc", laneTestTree); err == nil {
		t.Fatal("a role address without a full commit was published")
	}
	published, err := PublishRoleAddress(root, lane.LaneID, "alpha", lane.Ports.First, laneTestCommit, laneTestTree)
	if err != nil {
		t.Fatalf("publish the role: %v", err)
	}
	if published.Commit != laneTestCommit || published.Tree != laneTestTree ||
		!strings.Contains(published.Address, ".localhost") || published.Owner.Marker != lane.Owner.Marker {
		t.Fatalf("the published address = %+v", published)
	}
	// A second role cannot claim a port the first one serves.
	if _, err := PublishRoleAddress(root, lane.LaneID, "beta", lane.Ports.First, laneTestCommit, laneTestTree); err == nil ||
		!strings.Contains(err.Error(), "already serves") {
		t.Fatalf("a taken port = %v", err)
	}
	// Publishing the same role again at its own port is not a conflict.
	if _, err := PublishRoleAddress(root, lane.LaneID, "alpha", lane.Ports.First, laneTestCommit, laneTestTree); err != nil {
		t.Fatalf("re-publish the same role: %v", err)
	}
}

// R2 (L2): a role address belongs to one lane, and every record that does not say so
// is refused, by name.
func TestRoleAddressResolutionRefusals(t *testing.T) {
	root := t.TempDir()
	lane := liveLane(t, root, "synthetic-lane-a", "alpha", "beta")
	if _, err := ResolveRoleAddress(root, "Bad Lane", "alpha"); err == nil {
		t.Fatal("a role was resolved in an unusable lane id")
	}
	if _, err := ResolveRoleAddress(root, lane.LaneID, "beta"); err == nil ||
		!strings.Contains(err.Error(), "is not published") {
		t.Fatalf("an unpublished role = %v", err)
	}
	roles := filepath.Join(root, lane.LaneID, laneRolesDirName)
	writeRoleAddressFile := func(role string, address *RoleAddress) {
		t.Helper()
		encoded, encodeErr := json.Marshal(address)
		if encodeErr != nil {
			t.Fatalf("encode the role address: %v", encodeErr)
		}
		if writeErr := os.WriteFile(filepath.Join(roles, role+".json"), encoded, 0o600); writeErr != nil {
			t.Fatalf("write the role address: %v", writeErr)
		}
	}
	writeRoleAddressFile("alpha", &RoleAddress{LaneID: "synthetic-lane-other", Role: "alpha", Address: "https://alpha.synthetic-lane-other.localhost:1"})
	if _, err := ResolveRoleAddress(root, lane.LaneID, "alpha"); err == nil ||
		!strings.Contains(err.Error(), "belongs to one lane") {
		t.Fatalf("a record naming another lane = %v", err)
	}
	writeRoleAddressFile("alpha", &RoleAddress{LaneID: lane.LaneID, Role: "alpha", Address: "https://elsewhere.invalid:1"})
	if _, err := ResolveRoleAddress(root, lane.LaneID, "alpha"); err == nil ||
		!strings.Contains(err.Error(), "carries no lane label") {
		t.Fatalf("an address with no lane label = %v", err)
	}
	writeRoleAddressFile("beta", &RoleAddress{})
	if _, err := os.Stat(filepath.Join(roles, "beta.json")); err != nil {
		t.Fatalf("the role record: %v", err)
	}
	if err := os.WriteFile(filepath.Join(roles, "beta.json"), []byte("{not json"), 0o600); err != nil {
		t.Fatalf("write the unreadable record: %v", err)
	}
	if _, err := ResolveRoleAddress(root, lane.LaneID, "beta"); err == nil ||
		!strings.Contains(err.Error(), "read the role address") {
		t.Fatalf("an unreadable role record = %v", err)
	}
	// The list refuses the same record rather than returning a partial answer.
	if _, err := ListRoleAddresses(root, lane.LaneID); err == nil {
		t.Fatal("a list with an unreadable record was returned")
	}
	// The list is empty for a lane that has published nothing.
	if addresses, err := ListRoleAddresses(root, "synthetic-lane-other"); err != nil || len(addresses) != 0 {
		t.Fatalf("the roles of a lane that does not exist = %v, %v", addresses, err)
	}
}

// R3 (L3, L5, L6): the book counts every live record, ignores one made against
// another engine and one whose owner is gone, and reports an unreadable record while
// counting it conservatively.
func TestReservationBookCountsWhatItMustInspect(t *testing.T) {
	cache := t.TempDir()
	root := filepath.Join(cache, "lanes")
	lane := liveLane(t, root, "synthetic-lane-a", "alpha")
	directory := filepath.Join(cache, laneArbiterDirName, lane.Engine.ID)
	own := liveOwner(t, "lane:synthetic-b:0123456789abcdef")
	// A live record declaring nothing counts as the default reserve.
	writeReservationFile(t, filepath.Join(directory, "synthetic-lane-b"+laneRecordSuffix), own, 0)
	// A record made against another engine is not counted, even in this directory.
	otherEngine := own
	writeReservationFile(t, filepath.Join(directory, "synthetic-lane-c"+laneRecordSuffix), otherEngine, 1<<20)
	if err := os.WriteFile(filepath.Join(directory, "synthetic-lane-c"+laneRecordSuffix),
		[]byte(`{"version":"1","kind":"`+ReservationKind+`","lane_id":"synthetic-lane-c","engine_id":"another-engine","reserve_bytes":1048576,"owner":{"pid":`+strconv.Itoa(own.PID)+`,"started_at":"`+own.StartedAt+`","marker":"`+own.Marker+`"},"created_at":"2026-12-12T00:00:00Z"}`), 0o600); err != nil {
		t.Fatalf("write the other engine's record: %v", err)
	}
	// A dead owner's record is ignored and left in place.
	dead := own
	dead.StartedAt = "1970-01-01T00:00:00Z"
	writeReservationFile(t, filepath.Join(directory, "synthetic-lane-d"+laneRecordSuffix), dead, 1<<20)
	// A record that cannot be read counts as the default and is reported.
	if err := os.WriteFile(filepath.Join(directory, "synthetic-lane-e"+laneRecordSuffix), []byte("{not json"), 0o600); err != nil {
		t.Fatalf("write the unreadable record: %v", err)
	}
	// An entry that is not a record is not counted.
	if err := os.MkdirAll(filepath.Join(directory, "synthetic-lane-f"+laneRecordSuffix), 0o750); err != nil {
		t.Fatalf("create the directory entry: %v", err)
	}
	if err := os.WriteFile(filepath.Join(directory, "notes.txt"), []byte("x"), 0o600); err != nil {
		t.Fatalf("write the stray file: %v", err)
	}

	request := arbiterTestRequest(cache, lane.LaneID, 1<<20, 0, time.Second)
	request.engine = func(context.Context) (EngineInfo, error) {
		return EngineInfo{ID: lane.Engine.ID, MemoryLimitBytes: 4 << 30, Architecture: "arm64"}, nil
	}
	admission, err := AdmitLane(context.Background(), request)
	if err != nil {
		t.Fatalf("admit the lane: %v", err)
	}
	if admission.Decision.Decision != laneAdmitted {
		t.Fatalf("the decision = %+v", admission.Decision)
	}
	if admission.Decision.ReservedByOthers != 2*defaultLaneReserveBytes {
		t.Fatalf("the reservation by others = %d, want two default reserves", admission.Decision.ReservedByOthers)
	}
	notes := strings.Join(admission.Decision.Notes, "\n")
	if !strings.Contains(notes, "unreadable reservation") || !strings.Contains(notes, "synthetic-lane-e") {
		t.Fatalf("the decision's notes = %v", admission.Decision.Notes)
	}
	// Nothing the book inspected was deleted.
	for _, name := range []string{"synthetic-lane-b", "synthetic-lane-c", "synthetic-lane-d", "synthetic-lane-e"} {
		if _, statErr := os.Stat(filepath.Join(directory, name+laneRecordSuffix)); statErr != nil {
			t.Fatalf("the book deleted %s: %v", name, statErr)
		}
	}
	if err := admission.Release(); err != nil {
		t.Fatalf("release the admitted lane: %v", err)
	}
}

// R1 (I7): an archive entry is written with its permission bits and never with a
// privilege bit, and an entry is never overwritten.
func TestArchiveEntriesCarryNoPrivilege(t *testing.T) {
	directory := t.TempDir()
	if err := writeHarnessArchiveEntry(directory, "", strings.NewReader("x"), &tar.Header{Name: "plain", Mode: 0o644}); err != nil {
		t.Fatalf("an entry that resolves to nothing = %v", err)
	}
	if err := writeHarnessArchiveEntry(directory, "setuid", strings.NewReader("x"), &tar.Header{Name: "setuid", Mode: 0o4755}); err == nil ||
		!strings.Contains(err.Error(), "setuid") {
		t.Fatalf("a setuid entry = %v", err)
	}
	// A name that is not a path inside the directory is refused where it is
	// written, whatever the archive says.
	for _, escaping := range []string{"../escape.txt", "/abs/escape.txt", "nested/../../escape.txt"} {
		if err := writeHarnessArchiveEntry(directory, escaping, strings.NewReader("x"), &tar.Header{Name: escaping, Mode: 0o644}); err == nil {
			t.Fatalf("the name %q was written", escaping)
		}
	}
	if err := writeHarnessArchiveEntry(directory, "nested", nil, &tar.Header{Name: "nested", Typeflag: tar.TypeDir, Mode: 0o755}); err != nil {
		t.Fatalf("a directory entry = %v", err)
	}
	script := filepath.Join(directory, "nested", "run.sh")
	if err := writeHarnessArchiveEntry(directory, "nested/run.sh", strings.NewReader("#!/bin/sh\n"), &tar.Header{Name: "nested/run.sh", Mode: 0o755}); err != nil {
		t.Fatalf("an executable entry = %v", err)
	}
	info, err := os.Stat(script)
	if err != nil {
		t.Fatalf("stat the entry: %v", err)
	}
	if info.Mode().Perm() != 0o755 {
		t.Fatalf("the executable entry carries %v", info.Mode().Perm())
	}
	if err := writeHarnessArchiveEntry(directory, "nested/run.sh", strings.NewReader("again"), &tar.Header{Name: "nested/run.sh", Mode: 0o755}); err == nil ||
		!strings.Contains(err.Error(), "create the archive entry") {
		t.Fatalf("an entry written twice = %v", err)
	}
}

// R1 (I2): the operation refuses a checkout it cannot read, and it never falls back
// to another channel for the head.
func TestHarnessInputWorkTreeRefusals(t *testing.T) {
	ctx := context.Background()
	notACheckout := t.TempDir()
	request := &HarnessInputRequest{Repository: harnessTestRepository, BaseBranch: "main", Checkout: notACheckout}
	if _, _, err := harnessInputWorkTree(ctx, request, "https://github.com/theory-cloud/nothing.git"); err == nil ||
		!strings.Contains(err.Error(), "is not a checkout") {
		t.Fatalf("a directory that is not a checkout = %v", err)
	}
	// A deriving checkout that cannot be created is refused, never worked around.
	t.Setenv("TMPDIR", filepath.Join(t.TempDir(), "absent"))
	if _, _, err := harnessInputWorkTree(ctx, &HarnessInputRequest{Repository: harnessTestRepository, BaseBranch: "main"}, "https://github.com/x/y.git"); err == nil {
		t.Fatal("a deriving checkout was created in a directory that does not exist")
	}
}

// R1 (I4): an observed head that the repository cannot produce is refused, so a
// diverting mirror cannot pass its own tip off as the observed commit.
func TestHarnessInputRefusesAnObservedCommitItCannotProduce(t *testing.T) {
	origin, _, _ := harnessTestOrigin(t)
	checkout := harnessTestCheckout(t, origin)
	absent := strings.Repeat("a", 40)
	_, err := ResolveHarnessInput(context.Background(), HarnessInputRequest{
		Repository:  harnessTestRepository,
		BaseBranch:  harnessTestBranch,
		Checkout:    checkout,
		Into:        filepath.Join(t.TempDir(), "input"),
		observeHead: harnessTestObserve(absent),
		fetchFrom:   origin,
	})
	if err == nil {
		t.Fatal("an unproducible observed head was accepted")
	}
	if !strings.Contains(err.Error(), "I4") && !strings.Contains(err.Error(), "I3") {
		t.Fatalf("the refusal names no rule: %v", err)
	}
}

// R3: every engine read this package performs reports the daemon's refusal instead of
// a number it did not read.
func TestDockerEngineReadsReportTheirRefusal(t *testing.T) {
	refused := errors.New("the daemon refused")
	failing := &Docker{exec: func(context.Context, []string) (string, string, error) {
		return "", "a refusal the daemon printed", refused
	}}
	ctx := context.Background()
	if _, err := failing.EngineInfo(ctx); err == nil || !strings.Contains(err.Error(), "a refusal the daemon printed") {
		t.Fatalf("an identity the daemon refused = %v", err)
	}
	if _, err := failing.ContainerMemoryUsage(ctx); err == nil {
		t.Fatal("a usage the daemon refused was read")
	}
	if err := failing.RemoveContainerByID(ctx, "synthetic-container"); err == nil {
		t.Fatal("a container the daemon would not remove was removed")
	}
	if err := failing.RemoveNetworkByID(ctx, "synthetic-network"); err == nil {
		t.Fatal("a network the daemon would not remove was removed")
	}
}

// R2 (L1): the roots the operations live under are derived from the host's cache
// directory, and a host that has none is an error rather than a guess.
func TestRunnerRootsNeedAHostCacheDirectory(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("XDG_CACHE_HOME", "")
	lanes, err := LaneRoot()
	if err != nil || !strings.HasSuffix(lanes, filepath.Join("apptheory-local", "lanes")) {
		t.Fatalf("the lanes root = %q, %v", lanes, err)
	}
	cache, err := ArbiterRoot()
	if err != nil || !strings.HasSuffix(cache, "apptheory-local") {
		t.Fatalf("the registry root = %q, %v", cache, err)
	}
	if derived, err := CacheRoot(""); err != nil || derived != cache {
		t.Fatalf("the cache root = %q, %v", derived, err)
	}
	if named, err := CacheRoot(filepath.Join(cache, "lanes")); err != nil || named != cache {
		t.Fatalf("a named cache root = %q, %v", named, err)
	}
	if filled := laneRootOrRoot(""); filled != lanes {
		t.Fatalf("the default lanes root = %q", filled)
	}
	// With no cache directory there is nothing to key a book on.
	t.Setenv("HOME", "")
	if _, err := LaneRoot(); err == nil {
		t.Fatal("a host with no cache directory produced a lanes root")
	}
	if root := laneRootOrRoot(""); root != "" {
		t.Fatalf("a host with no cache directory produced %q", root)
	}
}

// R2 (L1): a lane directory that cannot be created is reported, and no record is
// written for a lane that does not exist.
func TestLaneAllocationReportsADirectoryItCannotCreate(t *testing.T) {
	root := t.TempDir()
	blocked := filepath.Join(root, "synthetic-lane-a")
	if err := os.WriteFile(blocked, []byte("x"), 0o600); err != nil {
		t.Fatalf("write the blocking file: %v", err)
	}
	_, err := AllocateLane(context.Background(), LaneUpRequest{
		LaneID:         "synthetic-lane-a",
		Roles:          []string{"alpha"},
		Root:           root,
		OwnerPID:       os.Getpid(),
		OwnerStartedAt: "2026-12-12T00:00:00Z",
		engine:         laneTestEngine(laneTestEngineID),
	})
	if err == nil {
		t.Fatal("a lane was allocated over a file")
	}
	if _, statErr := os.Stat(filepath.Join(blocked, laneRecordFileName)); statErr == nil {
		t.Fatal("a record was written for a lane that does not exist")
	}
}

// R3 (L6): one manual remedy is printed, for one named record, and the report never
// removes what it reports.
func TestArbiterReportNamesOneRemedyForOneRecord(t *testing.T) {
	cache := t.TempDir()
	directory := filepath.Join(cache, laneArbiterDirName, laneTestEngineID)
	if err := os.MkdirAll(directory, 0o750); err != nil {
		t.Fatalf("create the registry: %v", err)
	}
	for _, name := range []string{"synthetic-lane-a", "synthetic-lane-b"} {
		if err := os.WriteFile(filepath.Join(directory, name+laneRecordSuffix), []byte("{not json"), 0o600); err != nil {
			t.Fatalf("write the unreadable record: %v", err)
		}
	}
	report, err := reportArbiterWith(context.Background(), cache, laneTestEngineID)
	if err != nil {
		t.Fatalf("report the registry: %v", err)
	}
	if len(report.Records) != 2 {
		t.Fatalf("the report holds %d records", len(report.Records))
	}
	remedies := 0
	for _, reading := range report.Records {
		if !reading.Unreadable || reading.Counted != defaultLaneReserveBytes {
			t.Fatalf("an unreadable record = %+v", reading)
		}
		if reading.Remedy != "" {
			remedies++
			if !strings.Contains(reading.Remedy, reading.Path) {
				t.Fatalf("the remedy names no record: %q", reading.Remedy)
			}
		}
	}
	if remedies != 1 {
		t.Fatalf("the report printed %d remedies", remedies)
	}
	if _, statErr := os.Stat(filepath.Join(directory, "synthetic-lane-a"+laneRecordSuffix)); statErr != nil {
		t.Fatalf("the report removed a record: %v", statErr)
	}
}

// R2, R3: an operation with no root named uses the host's cache directory, for a lane
// and for a claim, and writes nothing when the host has none.
func TestLaneAndClaimFallBackToTheHostCacheDirectory(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("XDG_CACHE_HOME", "")
	ctx := context.Background()
	started, err := ProcessStartInstant(os.Getpid())
	if err != nil {
		t.Fatalf("read this process's start instant: %v", err)
	}
	lane, err := AllocateLane(ctx, LaneUpRequest{
		LaneID:         "synthetic-lane-a",
		Roles:          []string{"alpha"},
		OwnerPID:       os.Getpid(),
		OwnerStartedAt: started,
		engine:         laneTestEngine(laneTestEngineID),
	})
	if err != nil {
		t.Fatalf("allocate a lane under the host cache directory: %v", err)
	}
	if _, statErr := os.Stat(filepath.Dir(lane.StateDir)); statErr != nil {
		t.Fatalf("the lane's directory: %v", statErr)
	}
	request := arbiterTestRequest("", "synthetic-lane-a", 1<<20, 0, time.Second)
	admission, err := AdmitLane(ctx, request)
	if err != nil {
		t.Fatalf("admit under the host cache directory: %v", err)
	}
	if admission.Decision.Decision != laneAdmitted {
		t.Fatalf("the decision = %+v", admission.Decision)
	}
	if err := admission.Release(); err != nil {
		t.Fatalf("release the claim: %v", err)
	}
	// With no cache directory there is nothing to fall back to, for either operation.
	t.Setenv("HOME", "")
	if _, err := AllocateLane(ctx, LaneUpRequest{LaneID: "synthetic-lane-b", Roles: []string{"alpha"}, OwnerPID: os.Getpid(), OwnerStartedAt: started, engine: laneTestEngine(laneTestEngineID)}); err == nil {
		t.Fatal("a lane was allocated with no cache directory")
	}
	if _, err := AdmitLane(ctx, arbiterTestRequest("", "synthetic-lane-b", 1<<20, 0, time.Second)); err == nil {
		t.Fatal("a claim was written with no cache directory")
	}
}

// R1 (I7): a path question is answered by resolving both sides, and an archive whose
// stream cannot be read is refused rather than partly extracted.
func TestInputPathAndArchiveRefusals(t *testing.T) {
	directory := t.TempDir()
	if !harnessInputWithin(directory, directory) {
		t.Fatal("a directory was not inside itself")
	}
	if harnessInputWithin(directory, "\x00unusable") {
		t.Fatal("an unusable parent resolved")
	}
	if harnessInputWithin("\x00unusable", directory) {
		t.Fatal("an unusable child resolved")
	}
	if _, err := ExtractHarnessArchive(strings.NewReader("this is not a tar stream"), t.TempDir()); err == nil ||
		!strings.Contains(err.Error(), "read the archive") {
		t.Fatalf("an unreadable archive = %v", err)
	}
	if target, err := harnessArchiveTarget(&tar.Header{Name: "."}); err != nil || target != "" {
		t.Fatalf("an entry naming the directory itself = %q, %v", target, err)
	}
	if _, err := harnessArchiveTarget(&tar.Header{Name: `nested\entry.txt`}); err == nil {
		t.Fatal("an entry with a backslash was accepted")
	}
}

// R2 (L2): the roles list reads only records, sorts them, and stops at one it cannot
// read; the lane read reports a record it cannot open.
func TestRoleListingAndLaneReadRefusals(t *testing.T) {
	root := t.TempDir()
	lane := liveLane(t, root, "synthetic-lane-a", "alpha", "beta")
	for _, role := range []string{"beta", "alpha"} {
		port := lane.Ports.First
		if role == "beta" {
			port = lane.Ports.First + 1
		}
		if _, err := PublishRoleAddress(root, lane.LaneID, role, port, laneTestCommit, laneTestTree); err != nil {
			t.Fatalf("publish %s: %v", role, err)
		}
	}
	roles := filepath.Join(root, lane.LaneID, laneRolesDirName)
	if err := os.MkdirAll(filepath.Join(roles, "a-directory"), 0o750); err != nil {
		t.Fatalf("create the extra entry: %v", err)
	}
	addresses, err := ListRoleAddresses(root, lane.LaneID)
	if err != nil {
		t.Fatalf("list the roles: %v", err)
	}
	if len(addresses) != 2 || addresses[0].Role != "alpha" || addresses[1].Role != "beta" {
		t.Fatalf("the roles = %+v", addresses)
	}
	// A lane record that cannot be read is an error, not a lane.
	broken := filepath.Join(root, "synthetic-lane-b", laneRecordFileName)
	if err := os.MkdirAll(broken, 0o750); err != nil {
		t.Fatalf("create the unusable record: %v", err)
	}
	if _, err := LoadLane(root, "synthetic-lane-b"); err == nil {
		t.Fatal("an unreadable lane record was read as a lane")
	}
	// A process that is not running has no start instant, so it cannot own a lane.
	if _, err := laneOwner(999999, "", "synthetic-lane-c"); err == nil {
		t.Fatal("a process that is not running owned a lane")
	}
	// A book whose directory does not exist yet is an empty book.
	absent := &Admission{dir: filepath.Join(t.TempDir(), "absent"), path: filepath.Join(t.TempDir(), "absent.json")}
	if total, notes, err := liveReservationTotal(absent); err != nil || total != 0 || len(notes) != 0 {
		t.Fatalf("a book that does not exist = %d, %v, %v", total, notes, err)
	}
}

// R1: the daemon read records the endpoint this invocation reached, beside the
// identity, and never keys anything on it.
func TestEngineReadRecordsTheEndpointBesideTheIdentity(t *testing.T) {
	read := &Docker{
		exec: func(_ context.Context, argv []string) (string, string, error) {
			if argv[1] == "info" {
				return "f3964378-2625-435c-a8e6-ee36a3c33266|12514787328|arm64\n", "", nil
			}
			return "", "", nil
		},
		resolve: func(context.Context) ([]string, error) {
			return []string{"PATH=/usr/bin", "DOCKER_HOST=unix:///synthetic/engine.sock"}, nil
		},
	}
	info, err := read.EngineInfo(context.Background())
	if err != nil {
		t.Fatalf("read the identity: %v", err)
	}
	if info.Endpoint != "unix:///synthetic/engine.sock" {
		t.Fatalf("the endpoint recorded = %q", info.Endpoint)
	}
	if !strings.Contains(info.MemoryLimitSummary(), info.ID) || !strings.Contains(info.MemoryLimitSummary(), "12514787328") {
		t.Fatalf("the summary = %q", info.MemoryLimitSummary())
	}
}

// R1 (I7): an archive entry whose directory cannot be created is refused, and a
// materialization refuses a directory that carries bytes it did not write.
func TestArchiveDirectoriesAndMaterializationRefusals(t *testing.T) {
	directory := t.TempDir()
	if err := os.WriteFile(filepath.Join(directory, "obstruction"), []byte("x"), 0o600); err != nil {
		t.Fatalf("write the obstruction: %v", err)
	}
	if err := writeHarnessArchiveEntry(directory, "obstruction/entry.txt", strings.NewReader("x"), &tar.Header{Name: "obstruction/entry.txt", Mode: 0o644}); err == nil ||
		!strings.Contains(err.Error(), "create the parent") {
		t.Fatalf("an entry under a file = %v", err)
	}
	if err := writeHarnessArchiveEntry(directory, "obstruction/child", nil, &tar.Header{Name: "obstruction/child", Typeflag: tar.TypeDir, Mode: 0o755}); err == nil ||
		!strings.Contains(err.Error(), "create the directory") {
		t.Fatalf("a directory under a file = %v", err)
	}

	origin, head, _ := harnessTestOrigin(t)
	checkout := harnessTestCheckout(t, origin)
	occupied := t.TempDir()
	harnessTestWrite(t, filepath.Join(occupied, "occupant.txt"), "bytes this operation did not write\n")
	if _, err := harnessInputMaterialize(context.Background(), checkout, head, occupied); err == nil {
		t.Fatal("a materialization was written into an occupied directory")
	}
	if _, err := harnessInputMaterialize(context.Background(), checkout, strings.Repeat("a", 40), filepath.Join(t.TempDir(), "fresh")); err == nil {
		t.Fatal("a materialization of an absent commit succeeded")
	}
}
