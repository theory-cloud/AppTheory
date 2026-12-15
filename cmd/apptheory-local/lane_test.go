package main

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/theory-cloud/apptheory/v7/internal/localrunner"
)

// A run outside a lane reserves under its own identifier. The identifier must be one
// the lane contract names, must name the process, and must be unique per invocation:
// a record a killed run left behind stays in the registry, so a reused pid must not
// collide with it.
func TestUnlanedRunLaneIDIsValidAndUnique(t *testing.T) {
	first := unlanedRunLaneID(os.Getpid())
	second := unlanedRunLaneID(os.Getpid())
	if first == second {
		t.Fatalf("two invocations minted the same lane id %q", first)
	}
	for _, laneID := range []string{first, second} {
		if !localrunner.LaneIDValid(laneID) {
			t.Fatalf("lane id %q is not one the contract names", laneID)
		}
		if !strings.HasPrefix(laneID, "run-") {
			t.Fatalf("lane id %q does not name the process", laneID)
		}
	}
}

// testHome is a home of the test's own for the commands it runs. A command derives
// its run scratch, its lane root and the entries it publishes from the user cache
// (`os.UserCacheDir`: `$HOME/Library/Caches` on darwin, `$XDG_CACHE_HOME` then
// `$HOME/.cache` elsewhere), so a test that ran the binary with the machine's own
// home could leave state in the machine's real cache. It also cannot hand the command
// a `--data-dir` the container daemon cannot mount, which is why the directories here
// are inside a home rather than in the platform temporary directory.
type testHome struct {
	path string
	// host keeps the entries that name the machine's container-daemon selection and
	// its Go caches. They are the host's, not the run's scratch, and a command that
	// lost them would refuse on the daemon or re-download the module graph into the
	// test's home.
	host []string
}

func newTestHome(t *testing.T) testHome {
	t.Helper()
	realHome, err := os.UserHomeDir()
	if err != nil {
		t.Fatalf("resolve the host home directory: %v", err)
	}
	cache := filepath.Join(realHome, "Library", "Caches")
	if runtime.GOOS != "darwin" {
		cache = filepath.Join(realHome, ".cache")
	}
	gopath := os.Getenv("GOPATH")
	if gopath == "" {
		gopath = filepath.Join(realHome, "go")
	}
	return testHome{
		path: t.TempDir(),
		host: []string{
			"DOCKER_CONFIG=" + firstNonEmpty(os.Getenv("DOCKER_CONFIG"), filepath.Join(realHome, ".docker")),
			"GOPATH=" + gopath,
			"GOMODCACHE=" + firstNonEmpty(os.Getenv("GOMODCACHE"), filepath.Join(gopath, "pkg", "mod")),
			"GOCACHE=" + firstNonEmpty(os.Getenv("GOCACHE"), filepath.Join(cache, "go-build")),
		},
	}
}

func firstNonEmpty(values ...string) string {
	for _, value := range values {
		if value != "" {
			return value
		}
	}
	return ""
}

// env is the environment for a child process: this process's own, except that HOME
// and XDG_CACHE_HOME name the test's home, and the host entries above are carried
// explicitly. It is built here rather than with t.Setenv because the test also runs
// `go build`, whose module cache belongs to the real home.
func (home testHome) env() []string {
	replaced := map[string]bool{
		"HOME":           true,
		"XDG_CACHE_HOME": true,
		"DOCKER_CONFIG":  true,
		"GOPATH":         true,
		"GOMODCACHE":     true,
		"GOCACHE":        true,
	}
	env := make([]string, 0, len(os.Environ())+len(home.host)+2)
	for _, entry := range os.Environ() {
		name, _, found := strings.Cut(entry, "=")
		if found && replaced[name] {
			continue
		}
		env = append(env, entry)
	}
	env = append(env, "HOME="+home.path, "XDG_CACHE_HOME="+filepath.Join(home.path, ".cache"))
	return append(env, home.host...)
}

// dir is a fresh directory inside the home, which the container daemon shares. It is
// removed when the test ends.
func (home testHome) dir(t *testing.T, prefix string) string {
	t.Helper()
	parent := filepath.Join(home.path, ".cache", "apptheory-local-plan-flag-tests")
	if err := os.MkdirAll(parent, 0o700); err != nil {
		t.Fatalf("create %s: %v", parent, err)
	}
	directory, err := os.MkdirTemp(parent, prefix)
	if err != nil {
		t.Fatalf("create a directory under %s: %v", parent, err)
	}
	t.Cleanup(func() {
		if err := os.RemoveAll(directory); err != nil {
			t.Logf("remove %s: %v", directory, err)
		}
	})
	return directory
}

// The command surface is additive: every existing subcommand still resolves, and the
// new ones are reachable. This runs the real binary built by the test, so a change to
// the command switch cannot pass unnoticed.
func TestCommandSurfaceStaysAdditive(t *testing.T) {
	home := newTestHome(t)
	binary := buildLocalRunner(t)
	cases := []struct {
		args []string
		want int
	}{
		{[]string{"help"}, 0},
		{[]string{"nope"}, 2},
		{[]string{"input"}, 2},
		{[]string{"lane"}, 2},
		{[]string{"lane", "help"}, 0},
		{[]string{"lane", "role"}, 2},
		{[]string{"lane", "role", "withdraw"}, 2},
		{[]string{"input", "resolve"}, 2},
		{[]string{"plan"}, 2},
	}
	for _, testCase := range cases {
		command := exec.CommandContext(t.Context(), binary, testCase.args...) //nolint:gosec // the test's own binary
		command.Dir = t.TempDir()
		command.Env = home.env()
		// A non-zero exit is the expected result for a refused shape, so the error
		// is read from the process state rather than from Run's return.
		if runErr := command.Run(); runErr != nil && command.ProcessState == nil {
			t.Fatalf("%v could not start: %v", testCase.args, runErr)
		}
		exitCode := 0
		if command.ProcessState != nil {
			exitCode = command.ProcessState.ExitCode()
		}
		if exitCode != testCase.want {
			t.Fatalf("%v exited %d, want %d", testCase.args, exitCode, testCase.want)
		}
	}
}

// buildLocalRunner builds the runner once per test binary into a temporary directory.
func buildLocalRunner(t *testing.T) string {
	t.Helper()
	binary := t.TempDir() + "/apptheory-local"
	command := exec.CommandContext(t.Context(), "go", "build", "-o", binary, ".") //nolint:gosec // the package under test
	if output, err := command.CombinedOutput(); err != nil {
		t.Fatalf("build the runner: %v (%s)", err, output)
	}
	return binary
}

// ADV-1412-03: admission holds for every process that goes through the runner, so an
// invoke outside a lane reserves the runner's default before it starts, exactly as a
// run and a session do. The lane root here cannot be a cache root, so the reservation
// is attempted and refused: that is what makes the attempt visible without a stack
// being started.
func TestInvokeReservesTheDefaultBeforeItStarts(t *testing.T) {
	holder := t.TempDir()
	blocked := filepath.Join(holder, "blocked")
	if err := os.WriteFile(blocked, []byte("not a directory"), 0o600); err != nil {
		t.Fatalf("write the obstruction: %v", err)
	}
	config := &commandConfig{laneRoot: filepath.Join(blocked, "lanes")}
	release, err := config.admitRun(context.Background(), commandInvoke)
	if release == nil {
		t.Fatal("admission returned no release for an invoke")
	}
	release()
	if err == nil {
		t.Fatal("an invoke outside a lane started without reserving the runner's default")
	}

	// A command that starts no process through the runner reserves nothing.
	quiet := &commandConfig{}
	noop, quietErr := quiet.admitRun(context.Background(), "plan")
	if quietErr != nil {
		t.Fatalf("plan was refused admission: %v", quietErr)
	}
	if noop == nil {
		t.Fatal("admission returned no release for plan")
	}
	noop()
}

// R2 (round-1 follow-up on ADV-1412-02): a command never joins a lane id that is not
// a lane identifier into a path. applyLane loads the lane record first, so a walking
// id is refused before any name prefix, state directory, host mapping or ownership
// marker is applied, and before the daemon identity is compared.
func TestApplyLaneRefusesALaneIDThatIsNotALaneIdentifier(t *testing.T) {
	root := t.TempDir()
	for _, laneID := range []string{"../outside-lane", "..", "synthetic/lane", "./synthetic-lane-a"} {
		config := &commandConfig{laneRoot: root, lane: laneID}
		options := &localrunner.Options{}
		err := config.applyLane(options, commandRun)
		if err == nil {
			t.Fatalf("applyLane accepted lane id %q", laneID)
		}
		if !strings.Contains(err.Error(), "not a lane identifier") {
			t.Fatalf("applyLane refused lane id %q for the wrong reason: %v", laneID, err)
		}
		if options.NamePrefix != "" {
			t.Fatalf("applyLane applied a name prefix for lane id %q", laneID)
		}
	}
}

// R1: a run that joins a lane takes the lane record's host names into its options,
// so the runner's one host validator accepts exactly the names that lane declares.
func TestApplyLaneTakesTheLanesOwnHostNames(t *testing.T) {
	root := t.TempDir()
	record := writeLaneTestRecord(t, root, "synthetic-lane-a", "alpha", "beta")
	config := &commandConfig{laneRoot: root, lane: record.LaneID}
	options := &localrunner.Options{}
	// This lane holds no reservation, so applyLane refuses it after taking the
	// record's identity: the host names come from the record, which is what the
	// test reads.
	if err := config.applyLane(options, commandRun); err == nil {
		t.Fatal("applyLane accepted a lane that holds no live reservation")
	}
	if len(options.LaneHosts) != len(record.Hostnames) {
		t.Fatalf("options carry %v, want the lane's host names %v", options.LaneHosts, record.Hostnames)
	}
	for index, hostname := range record.Hostnames {
		if options.LaneHosts[index] != hostname {
			t.Fatalf("options host names %v, want %v", options.LaneHosts, record.Hostnames)
		}
	}
}

// R4: `plan` joins a lane, so a harness previews inside its lane exactly what it then
// runs. Before this change the lane selection was refused outside run and session.
func TestPlanAcceptsTheLaneSelection(t *testing.T) {
	home := newTestHome(t)
	binary := buildLocalRunner(t)
	appDir := t.TempDir()
	laneRoot := t.TempDir()
	output, code := runLocalRunner(t, home, binary, "plan", "--app", appDir, "--lane", "synthetic-lane-a", "--lane-root", laneRoot)
	if strings.Contains(output, "only valid on run and session") {
		t.Fatalf("plan still refuses the lane selection: %s", output)
	}
	if !strings.Contains(output, "not a lane identifier") && !strings.Contains(output, "does not exist") {
		t.Fatalf("plan did not reach the lane record at all (exit %d): %s", code, output)
	}

	// The same arguments reach the same verdict through `run`, because both
	// commands join the lane through the one applyLane and normalize the same
	// options.
	runOutput, runCode := runLocalRunner(t, home, binary, "run", "--app", appDir, "--lane", "synthetic-lane-a", "--lane-root", laneRoot)
	if runCode != code || runOutput != output {
		t.Fatalf("plan and run disagree:\nplan (%d): %s\nrun (%d): %s", code, output, runCode, runOutput)
	}
	// down takes the lane selection too, and for a reason of its own: the lane names
	// the run it removes, so a caller in a lane removes that lane's copy of the
	// application and never another lane's. It reaches the lane record exactly as
	// plan does.
	downOutput, downCode := runLocalRunner(t, home, binary, "down", "--app", appDir, "--lane", "synthetic-lane-a", "--lane-root", laneRoot)
	if strings.Contains(downOutput, "only valid on run, session") {
		t.Fatalf("down still refuses the lane selection: %s", downOutput)
	}
	if !strings.Contains(downOutput, "does not exist") && !strings.Contains(downOutput, "not a lane identifier") {
		t.Fatalf("down did not reach the lane record at all (exit %d): %s", downCode, downOutput)
	}

	// A command with its own flag set still refuses it, by name.
	tlsOutput, tlsCode := runLocalRunner(t, home, binary, "prune", "--lane", "synthetic-lane-a")
	if tlsCode != 2 || !strings.Contains(tlsOutput, "flag provided but not defined: -lane") {
		t.Fatalf("prune accepted the lane selection (exit %d): %s", tlsCode, tlsOutput)
	}
}

// invoke joins a lane as well: a harness that admitted a lane for a row hands every
// command that row makes the lane, so an invoke inside the row never reserves the
// runner's default a second time under the admission the harness already holds.
func TestInvokeAcceptsTheLaneSelection(t *testing.T) {
	home := newTestHome(t)
	binary := buildLocalRunner(t)
	appDir := t.TempDir()
	laneRoot := t.TempDir()
	output, _ := runLocalRunner(t, home, binary, "invoke", "--app", appDir, "--function", "Handler",
		"--event", "{}", "--lane", "synthetic-lane-a", "--lane-root", laneRoot)
	if strings.Contains(output, "only valid on run, session, plan and invoke") {
		t.Fatalf("invoke still refuses the lane selection: %s", output)
	}
	if !strings.Contains(output, "not a lane identifier") && !strings.Contains(output, "does not exist") {
		t.Fatalf("invoke did not reach the lane record at all: %s", output)
	}
}

// runLocalRunner runs the built binary and returns its combined output and its exit
// code, which is how a refused shape is read.
func runLocalRunner(t *testing.T, home testHome, binary string, args ...string) (string, int) {
	t.Helper()
	command := exec.CommandContext(t.Context(), binary, args...) //nolint:gosec // the test's own binary
	command.Env = home.env()
	combined, runErr := command.CombinedOutput()
	code := 0
	if command.ProcessState != nil {
		code = command.ProcessState.ExitCode()
	} else if runErr != nil {
		t.Fatalf("%v could not start: %v", args, runErr)
	}
	return string(combined), code
}

// writeLaneTestRecord writes one lane record the command reads, without a daemon:
// allocation needs an engine identity to account against, and this test only needs
// the record's host names.
func writeLaneTestRecord(t *testing.T, root, laneID string, roles ...string) *localrunner.LaneRecord {
	t.Helper()
	record := &localrunner.LaneRecord{
		Version:    localrunner.LaneRecordVersion,
		Kind:       localrunner.LaneKind,
		LaneID:     laneID,
		NamePrefix: laneID,
		Ports:      localrunner.LanePorts{First: 18000, Last: 18063},
		StateDir:   filepath.Join(root, laneID, "shared"),
		Engine:     localrunner.LaneEngine{ID: "9d3c2a60-2f5e-4c8b-9a71-3f6d1e8b0c24", Architecture: "arm64"},
		Owner:      localrunner.LaneOwner{PID: 4242, StartedAt: "2026-01-01T00:00:00Z", Marker: "lane:" + laneID + ":0000000000000000"},
		CreatedAt:  "2026-01-01T00:00:00Z",
	}
	for _, role := range roles {
		record.Hostnames = append(record.Hostnames, localrunner.LaneHostName(laneID, role))
	}
	directory := filepath.Join(root, laneID)
	if err := os.MkdirAll(filepath.Join(directory, "roles"), 0o750); err != nil {
		t.Fatalf("create the lane directory: %v", err)
	}
	document, err := json.MarshalIndent(record, "", "  ")
	if err != nil {
		t.Fatalf("encode the lane record: %v", err)
	}
	if err := os.WriteFile(filepath.Join(directory, "lane.json"), document, 0o600); err != nil {
		t.Fatalf("write the lane record: %v", err)
	}
	return record
}

// `lane ports` is the reading a harness takes of the port book: every lane's block
// and every block claim, with the owner's state and whether the span is still held.
// It removes nothing, and it classes a dead holder exactly as the allocation does.
func TestLanePortsReportsTheBookItAllocatesAgainst(t *testing.T) {
	home := newTestHome(t)
	binary := buildLocalRunner(t)
	laneRoot := t.TempDir()
	live := writeLaneTestRecord(t, laneRoot, "synthetic-lane-live", "alpha")
	dead := writeLaneTestRecord(t, laneRoot, "synthetic-lane-dead", "alpha")
	// The live lane is this process; the dead one names a pid no process has, and a
	// span of its own so its claim is a claim on another block.
	live.Owner = localrunner.LaneOwner{PID: os.Getpid(), StartedAt: startedAtOrFail(t), Marker: live.Owner.Marker}
	rewriteRecord(t, laneRoot, live)
	dead.Ports = localrunner.LanePorts{First: dead.Ports.Last + 1, Last: dead.Ports.Last + 64}
	rewriteRecord(t, laneRoot, dead)
	claims := filepath.Join(laneRoot, ".claims")
	if err := os.MkdirAll(claims, 0o750); err != nil {
		t.Fatalf("create the claims directory: %v", err)
	}
	writeClaimFile(t, claims, live)
	writeClaimFile(t, claims, dead)

	output, code := runLocalRunner(t, home, binary, "lane", "ports", "--lane-root", laneRoot, "--json")
	if code != 0 {
		t.Fatalf("lane ports failed (exit %d): %s", code, output)
	}
	var book localrunner.PortBook
	if err := json.Unmarshal([]byte(output), &book); err != nil {
		t.Fatalf("lane ports printed no book: %v (%s)", err, output)
	}
	if len(book.Claims) != 2 {
		t.Fatalf("the book reported %d claim(s): %s", len(book.Claims), output)
	}
	for _, entry := range book.Claims {
		switch entry.LaneID {
		case "synthetic-lane-live":
			if entry.State != "live" || !entry.Holds {
				t.Fatalf("the live lane's claim = %+v", entry)
			}
		case "synthetic-lane-dead":
			if entry.State != "dead" || entry.Holds {
				t.Fatalf("the dead lane's claim = %+v", entry)
			}
		default:
			t.Fatalf("an unexpected claim holder: %+v", entry)
		}
	}
	// Reading the book removes nothing.
	for _, lane := range []*localrunner.LaneRecord{live, dead} {
		if _, statErr := os.Stat(filepath.Join(laneRoot, lane.LaneID, "lane.json")); statErr != nil {
			t.Fatalf("lane ports removed lane %s: %v", lane.LaneID, statErr)
		}
		if _, statErr := os.Stat(filepath.Join(claims, claimName(lane.Ports))); statErr != nil {
			t.Fatalf("lane ports removed the claim on %d-%d: %v", lane.Ports.First, lane.Ports.Last, statErr)
		}
	}
	// The plain form says the same thing in words, and names the reason.
	text, textCode := runLocalRunner(t, home, binary, "lane", "ports", "--lane-root", laneRoot)
	if textCode != 0 || !strings.Contains(text, "ignored (dead owner)") || !strings.Contains(text, "held") {
		t.Fatalf("lane ports printed no reading (exit %d): %s", textCode, text)
	}
}

// startedAtOrFail is this process's start instant, in the record's layout.
func startedAtOrFail(t *testing.T) string {
	t.Helper()
	instant, err := localrunner.ProcessStartInstant(os.Getpid())
	if err != nil {
		t.Fatalf("read this process's start instant: %v", err)
	}
	return instant
}

// rewriteRecord writes one lane record back, which is how a test makes its owner the
// live one or the dead one.
func rewriteRecord(t *testing.T, root string, record *localrunner.LaneRecord) {
	t.Helper()
	document, err := json.MarshalIndent(record, "", "  ")
	if err != nil {
		t.Fatalf("encode the lane record: %v", err)
	}
	if err := os.WriteFile(filepath.Join(root, record.LaneID, "lane.json"), document, 0o600); err != nil {
		t.Fatalf("write the lane record: %v", err)
	}
}

// writeClaimFile writes one block claim, whose content is the lane that holds it.
func writeClaimFile(t *testing.T, dir string, lane *localrunner.LaneRecord) {
	t.Helper()
	path := filepath.Join(dir, claimName(lane.Ports))
	if err := os.WriteFile(path, []byte(lane.LaneID+"\n"), 0o600); err != nil {
		t.Fatalf("write the claim %s: %v", path, err)
	}
}

// claimName is a claim file's name: the block's own bounds.
func claimName(ports localrunner.LanePorts) string {
	return fmt.Sprintf("%d-%d", ports.First, ports.Last)
}
