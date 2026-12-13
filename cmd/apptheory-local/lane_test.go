package main

import (
	"context"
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
		err := config.applyLane(options)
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
