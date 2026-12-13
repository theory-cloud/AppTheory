package main

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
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

// The command surface is additive: every existing subcommand still resolves, and the
// new ones are reachable. This runs the real binary built by the test, so a change to
// the command switch cannot pass unnoticed.
func TestCommandSurfaceStaysAdditive(t *testing.T) {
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
	binary := buildLocalRunner(t)
	appDir := t.TempDir()
	laneRoot := t.TempDir()
	output, code := runLocalRunner(t, binary, "plan", "--app", appDir, "--lane", "synthetic-lane-a", "--lane-root", laneRoot)
	if strings.Contains(output, "only valid on run and session") {
		t.Fatalf("plan still refuses the lane selection: %s", output)
	}
	if !strings.Contains(output, "not a lane identifier") && !strings.Contains(output, "does not exist") {
		t.Fatalf("plan did not reach the lane record at all (exit %d): %s", code, output)
	}

	// The same arguments reach the same verdict through `run`, because both
	// commands join the lane through the one applyLane and normalize the same
	// options.
	runOutput, runCode := runLocalRunner(t, binary, "run", "--app", appDir, "--lane", "synthetic-lane-a", "--lane-root", laneRoot)
	if runCode != code || runOutput != output {
		t.Fatalf("plan and run disagree:\nplan (%d): %s\nrun (%d): %s", code, output, runCode, runOutput)
	}
	// A lane selection on a command that joins no lane is still refused.
	downOutput, downCode := runLocalRunner(t, binary, "down", "--app", appDir, "--lane", "synthetic-lane-a")
	if downCode != 2 || !strings.Contains(downOutput, "only valid on run, session and plan") {
		t.Fatalf("down accepted the lane selection (exit %d): %s", downCode, downOutput)
	}
}

// runLocalRunner runs the built binary and returns its combined output and its exit
// code, which is how a refused shape is read.
func runLocalRunner(t *testing.T, binary string, args ...string) (string, int) {
	t.Helper()
	command := exec.CommandContext(t.Context(), binary, args...) //nolint:gosec // the test's own binary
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
