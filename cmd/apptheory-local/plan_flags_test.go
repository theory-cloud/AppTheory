package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// sharedTempDir is a fresh directory inside the test's own home, which the container
// daemon shares with this host: the runner refuses a --data-dir the daemon cannot
// mount, and the platform temporary directory is not shared. Writing it inside a
// temporary home also keeps a test from leaving state in the machine's real cache.
func sharedTempDir(t *testing.T, home testHome) string {
	t.Helper()
	return home.dir(t, "state-")
}

// verdictLine is the last line a command printed: the verdict both `plan` and `run`
// end on, with the progress a run prints along the way left out.
func verdictLine(output string) string {
	lines := strings.Split(strings.TrimSpace(output), "\n")
	for index := len(lines) - 1; index >= 0; index-- {
		if trimmed := strings.TrimSpace(lines[index]); trimmed != "" {
			return trimmed
		}
	}
	return ""
}

// TestPlanTakesTheTLSFlagsAndAgreesWithRun states the flags: plan accepts them,
// down does not, and plan and run report the same verdict on the same arguments.
func TestPlanTakesTheTLSFlagsAndAgreesWithRun(t *testing.T) {
	home := newTestHome(t)
	binary := buildLocalRunner(t)
	appDir := sharedTempDir(t, home)
	dataDir := sharedTempDir(t, home)
	flags := []string{
		"--app", appDir,
		"--tls", "--tls-host", "app.localhost",
		"--tls-aux", "idp.localhost",
		"--mail", "--mail-host", "mail.localhost",
		"--data-dir", dataDir,
		"--scratch", sharedTempDir(t, home),
	}

	planOutput, planCode := runLocalRunner(t, home, binary, append([]string{"plan"}, flags...)...)
	if strings.Contains(planOutput, "only valid on run") {
		t.Fatalf("plan still refuses the flags a TLS run takes: %s", planOutput)
	}
	runOutput, runCode := runLocalRunner(t, home, binary, append([]string{"run"}, flags...)...)

	// An empty app directory has no assembly, so both commands refuse the same
	// input in the same place - after the flags were accepted, which is what this
	// control is about. A plan that refused the flags would exit 2 with its own
	// message and disagree here.
	if planCode == 2 && strings.Contains(planOutput, "--tls") {
		t.Fatalf("plan refused a TLS flag (exit %d): %s", planCode, planOutput)
	}
	if planCode != runCode || verdictLine(planOutput) != verdictLine(runOutput) {
		t.Fatalf("plan and run disagree on the same arguments:\nplan (%d): %s\nrun (%d): %s",
			planCode, planOutput, runCode, runOutput)
	}

	// down starts nothing, so it still refuses the TLS flags and --data-dir. It takes
	// the lane selection, which names the run it removes, and nothing of a run it
	// does not start.
	downOutput, downCode := runLocalRunner(t, home, binary, "down", "--app", appDir, "--tls")
	if downCode != 2 || !strings.Contains(downOutput, "--tls, --tls-host and --tls-aux are only valid on run, session and plan") {
		t.Fatalf("down accepted --tls (exit %d): %s", downCode, downOutput)
	}
	downData, downDataCode := runLocalRunner(t, home, binary, "down", "--app", appDir, "--data-dir", dataDir)
	if downDataCode != 2 || !strings.Contains(downData, "--data-dir is only valid on run, session, plan and invoke") {
		t.Fatalf("down accepted --data-dir (exit %d): %s", downDataCode, downData)
	}
}

// TestPlanReachesTheRunsTLSHostVerdictOnARealApp is the same control with a real
// assembly: in a checkout whose example app is installed, plan accepts the run's
// host name and refuses another, and run refuses the same name with the same
// message.
func TestPlanReachesTheRunsTLSHostVerdictOnARealApp(t *testing.T) {
	app := filepath.Join("..", "..", "examples", "cdk", "hello-world")
	profile := filepath.Join("..", "..", "scripts", "local", "examples-local.json")
	if _, err := os.Stat(filepath.Join(app, "node_modules", ".bin", "cdk")); err != nil {
		t.Skip("the hello-world example's CDK CLI is not installed in this checkout")
	}
	home := newTestHome(t)
	binary := buildLocalRunner(t)
	base := []string{
		"plan", "--app", app, "-c", "lang=go",
		"--profile", profile,
		"--scratch", sharedTempDir(t, home),
	}
	accepted := append(append([]string{}, base...), "--tls", "--tls-host", "app.localhost", "--data-dir", sharedTempDir(t, home))
	output, code := runLocalRunner(t, home, binary, accepted...)
	if code != 0 || !strings.Contains(output, "app:") {
		t.Fatalf("plan refused the name a run accepts (exit %d): %s", code, output)
	}
	refused := append(append([]string{}, base...), "--tls", "--tls-host", "one.two.localhost")
	planOutput, planCode := runLocalRunner(t, home, binary, refused...)
	if planCode == 0 || !strings.Contains(planOutput, "must be a single *.localhost label") {
		t.Fatalf("plan accepted an unusable TLS host (exit %d): %s", planCode, planOutput)
	}
	runRefused := append([]string{"run"}, refused[1:]...)
	runOutput, runCode := runLocalRunner(t, home, binary, runRefused...)
	if runCode != planCode || verdictLine(runOutput) != verdictLine(planOutput) {
		t.Fatalf("plan and run disagree on an unusable TLS host:\nplan (%d): %s\nrun (%d): %s",
			planCode, planOutput, runCode, runOutput)
	}
}
