package localrunner

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"
)

// The host this file models has three daemons reachable: the default colima
// profile (arm64, registered as the `colima` context too), a Cloud Keeper
// evidence profile (amd64) and a stopped producer profile whose socket refuses.
// The host's own architecture is arm64 throughout, and its *current* docker
// context is the amd64 one, which is the 2026-12-08 state the model exists to
// survive.
const (
	colimaSocket   = "unix:///Users/host/.colima/default/docker.sock"
	evidenceSocket = "unix:///Users/host/.colima/ck-amd64-evidence/docker.sock"
	producerSocket = "unix:///Users/host/.colima/ck-amd64-producer/docker.sock"
)

// hostDaemon is one daemon the fake host offers.
type hostDaemon struct {
	contexts  []string
	endpoint  string
	arch      string
	unusable  string
	colima    string // colima profile name, when it is one
	colimaRun bool
}

// fakeHost answers the docker and colima CLI commands this package issues, from
// a modeled host. It records every argv it saw, so a test can prove nothing
// mutating was ever run.
type fakeHost struct {
	daemons []hostDaemon
	argv    [][]string
	delay   time.Duration
	mu      sync.Mutex
}

func (host *fakeHost) command(ctx context.Context, argv []string) (string, string, error) {
	host.mu.Lock()
	host.argv = append(host.argv, append([]string(nil), argv...))
	host.mu.Unlock()
	if host.delay > 0 {
		select {
		case <-ctx.Done():
			return "", "", ctx.Err()
		case <-time.After(host.delay):
		}
	}
	switch {
	case argv[0] == "colima" && len(argv) > 1 && argv[1] == "list":
		var lines []string
		for _, daemon := range host.daemons {
			if daemon.colima == "" {
				continue
			}
			status := "Stopped"
			if daemon.colimaRun {
				status = "Running"
			}
			lines = append(lines, fmt.Sprintf(`{"name":%q,"status":%q,"arch":"x86_64"}`, daemon.colima, status))
		}
		if len(lines) == 0 {
			return "", "colima: no profiles", errors.New("exit status 1")
		}
		return strings.Join(lines, "\n") + "\n", "", nil
	case argv[0] != "docker":
		return "", "unknown command", errors.New("exit status 127")
	}
	rest := argv[1:]
	switch {
	case len(rest) >= 2 && rest[0] == "context" && rest[1] == "ls":
		var names []string
		for _, daemon := range host.daemons {
			names = append(names, daemon.contexts...)
		}
		return strings.Join(names, "\n") + "\n", "", nil
	case len(rest) >= 2 && rest[0] == "context" && rest[1] == "inspect":
		for _, daemon := range host.daemons {
			for _, name := range daemon.contexts {
				if name == rest[2] {
					return daemon.endpoint + "\n", "", nil
				}
			}
		}
		return "", "no such context", errors.New("exit status 1")
	}
	// Every remaining command names its daemon with --context or --host.
	endpoint := ""
	if len(rest) >= 2 && rest[0] == "--context" {
		for _, daemon := range host.daemons {
			for _, name := range daemon.contexts {
				if name == rest[1] {
					endpoint = daemon.endpoint
				}
			}
		}
	}
	if len(rest) >= 2 && rest[0] == "--host" {
		endpoint = rest[1]
	}
	for _, daemon := range host.daemons {
		if daemon.endpoint != endpoint {
			continue
		}
		if daemon.unusable != "" {
			return "", daemon.unusable, errors.New("exit status 1")
		}
		return daemon.arch + "\n", "", nil
	}
	return "", "cannot connect to the Docker daemon", errors.New("exit status 1")
}

func (host *fakeHost) commands() []string {
	host.mu.Lock()
	defer host.mu.Unlock()
	out := make([]string, 0, len(host.argv))
	for _, argv := range host.argv {
		out = append(out, strings.Join(argv, " "))
	}
	return out
}

// nativeHost is the host described at the top of this file: one arm64 daemon,
// one amd64 daemon, and a stopped producer profile registered as a context.
func nativeHost() *fakeHost {
	return &fakeHost{daemons: []hostDaemon{
		{contexts: []string{"colima"}, endpoint: colimaSocket, arch: archARM64, colima: "default", colimaRun: true},
		{contexts: []string{"colima-ck-amd64-evidence"}, endpoint: evidenceSocket, arch: "x86_64", colima: "ck-amd64-evidence", colimaRun: true},
		{contexts: []string{"colima-amd64"}, endpoint: producerSocket, unusable: "Cannot connect to the Docker daemon", colima: "ck-amd64-producer"},
	}}
}

func selectionFor(host *fakeHost, overrides DockerSelection) DockerSelection {
	selection := DockerSelection{
		HostArch: archARM64,
		Environ:  []string{},
		Home:     "/Users/host",
		Probe:    host.command,
		Timeout:  2 * time.Second,
	}
	if overrides.FlagHost != "" {
		selection.FlagHost = overrides.FlagHost
	}
	if overrides.Environ != nil {
		selection.Environ = overrides.Environ
	}
	if overrides.RequiredArch != "" {
		selection.RequiredArch = overrides.RequiredArch
	}
	if overrides.Probe != nil {
		selection.Probe = overrides.Probe
	}
	if overrides.Timeout != 0 {
		selection.Timeout = overrides.Timeout
	}
	return selection
}

// TestDockerSelectionDiscoversTheNativeDaemonWhileTheHostContextIsAmd64 is the
// 2026-12-08 scenario: the host's current docker context was an x86_64 daemon,
// so every docker command without a selection ran under emulation. The native
// daemon is still the one selected, and the host's current context is never
// consulted for the decision.
func TestDockerSelectionDiscoversTheNativeDaemonWhileTheHostContextIsAmd64(t *testing.T) {
	host := nativeHost()
	profile, err := SelectDockerDaemon(context.Background(), selectionFor(host, DockerSelection{}))
	if err != nil {
		t.Fatalf("the native daemon must be selectable: %v", err)
	}
	if profile.Mode != DockerModeDiscovered || profile.Source != DockerSourceContext {
		t.Fatalf("unexpected selection: mode=%q source=%q", profile.Mode, profile.Source)
	}
	if profile.Endpoint != colimaSocket || profile.ServerArch != archARM64 {
		t.Fatalf("selected %s (%s), want the native daemon %s", profile.Endpoint, profile.ServerArch, colimaSocket)
	}
	for _, command := range host.commands() {
		if strings.Contains(command, "context use") || strings.Contains(command, "colima start") || strings.Contains(command, "colima stop") {
			t.Fatalf("the selection must not mutate the host: %s", command)
		}
		if strings.Contains(command, "context show") {
			t.Fatalf("the host's current context must not be consulted for the decision: %s", command)
		}
	}
	// The amd64 daemon was looked at and reported as amd64, not skipped by name.
	amd64 := false
	for _, daemon := range profile.Considered {
		if daemon.Endpoint == evidenceSocket && daemon.ServerArch == archAMD64 {
			amd64 = true
		}
	}
	if !amd64 {
		t.Fatalf("the amd64 daemon must appear in the considered list: %+v", profile.Considered)
	}
}

// TestDockerSelectionJudgesAContextByWhatItServesNotItsName covers the context
// whose name says amd64 but which serves arm64.
func TestDockerSelectionJudgesAContextByWhatItServesNotItsName(t *testing.T) {
	host := &fakeHost{daemons: []hostDaemon{
		{contexts: []string{"colima-amd64"}, endpoint: "unix:///Users/host/.colima/amd64/docker.sock", arch: archARM64},
	}}
	profile, err := SelectDockerDaemon(context.Background(), selectionFor(host, DockerSelection{}))
	if err != nil {
		t.Fatalf("a context named amd64 that serves arm64 is the arm64 daemon: %v", err)
	}
	if profile.ServerArch != archARM64 || profile.Endpoint != "unix:///Users/host/.colima/amd64/docker.sock" {
		t.Fatalf("unexpected selection: %+v", profile)
	}
}

// TestDockerSelectionUsesAnExplicitAmbientDockerHost covers a consumer harness
// that exports DOCKER_HOST naming a daemon of the required architecture.
func TestDockerSelectionUsesAnExplicitAmbientDockerHost(t *testing.T) {
	host := nativeHost()
	profile, err := SelectDockerDaemon(context.Background(), selectionFor(host, DockerSelection{
		Environ: []string{"DOCKER_HOST=" + colimaSocket, "DOCKER_CONTEXT=colima-ck-amd64-evidence"},
	}))
	if err != nil {
		t.Fatalf("an explicit native selection must be used: %v", err)
	}
	if profile.Mode != DockerModeExplicit || profile.Source != DockerSourceAmbientHost {
		t.Fatalf("unexpected mode/source: %q/%q", profile.Mode, profile.Source)
	}
	if profile.Endpoint != colimaSocket || len(profile.Considered) != 1 {
		t.Fatalf("an explicit selection looks at exactly one daemon: %+v", profile)
	}
}

// TestDockerSelectionVerifiesAnExplicitSelectionAgainstTheRequiredArchitecture
// covers an explicit choice that names another architecture.
func TestDockerSelectionVerifiesAnExplicitSelectionAgainstTheRequiredArchitecture(t *testing.T) {
	host := nativeHost()
	_, err := SelectDockerDaemon(context.Background(), selectionFor(host, DockerSelection{
		Environ: []string{"DOCKER_HOST=" + evidenceSocket},
	}))
	assertRefusal(t, err, evidenceSocket, archAMD64, "arm64")
}

// TestDockerSelectionVerifiesTheFlagSelection covers --docker-host.
func TestDockerSelectionVerifiesTheFlagSelection(t *testing.T) {
	host := nativeHost()
	profile, err := SelectDockerDaemon(context.Background(), selectionFor(host, DockerSelection{FlagHost: evidenceSocket}))
	if err == nil {
		t.Fatalf("an amd64 daemon cannot serve an arm64 proof: %+v", profile)
	}
	assertRefusal(t, err, evidenceSocket, archAMD64, "arm64")

	profile, err = SelectDockerDaemon(context.Background(), selectionFor(host, DockerSelection{
		FlagHost:     evidenceSocket,
		RequiredArch: archAMD64,
	}))
	if err != nil {
		t.Fatalf("the flag selects the amd64 daemon for an amd64 proof: %v", err)
	}
	if profile.Mode != DockerModeExplicit || profile.Source != DockerSourceFlag || profile.ServerArch != archAMD64 {
		t.Fatalf("unexpected selection: %+v", profile)
	}
}

// TestDockerSelectionRefusesWhenNoDaemonServesTheRequiredArchitecture covers a
// host with an amd64 daemon only: the proof is refused, never emulated.
func TestDockerSelectionRefusesWhenNoDaemonServesTheRequiredArchitecture(t *testing.T) {
	host := &fakeHost{daemons: []hostDaemon{
		{contexts: []string{"colima-ck-amd64-evidence"}, endpoint: evidenceSocket, arch: archAMD64},
	}}
	_, err := SelectDockerDaemon(context.Background(), selectionFor(host, DockerSelection{}))
	assertRefusal(t, err, evidenceSocket, archAMD64, "no reachable daemon serves arm64")
}

// TestDockerSelectionRefusesTwoNativeDaemonsWithNoExplicitSelection covers the
// case a human has to decide.
func TestDockerSelectionRefusesTwoNativeDaemonsWithNoExplicitSelection(t *testing.T) {
	second := "unix:///Users/host/.colima/second/docker.sock"
	host := &fakeHost{daemons: []hostDaemon{
		{contexts: []string{"colima"}, endpoint: colimaSocket, arch: archARM64},
		{contexts: []string{"colima-second"}, endpoint: second, arch: archARM64},
	}}
	_, err := SelectDockerDaemon(context.Background(), selectionFor(host, DockerSelection{}))
	assertRefusal(t, err, colimaSocket, archARM64, "point DOCKER_HOST at the one this run should use")
	assertRefusal(t, err, second, archARM64, "2 distinct daemons serve arm64")
}

// TestDockerSelectionReportsAnUnreachableDaemon covers a socket that refuses:
// the daemon is listed with the error that made it unusable.
func TestDockerSelectionReportsAnUnreachableDaemon(t *testing.T) {
	profile, err := SelectDockerDaemon(context.Background(), selectionFor(nativeHost(), DockerSelection{}))
	if err != nil {
		t.Fatalf("the reachable native daemon must still be selected: %v", err)
	}
	unusable := false
	for _, daemon := range profile.Considered {
		if daemon.Endpoint == producerSocket {
			if daemon.Error == "" || daemon.ServerArch != "" {
				t.Fatalf("the stopped profile must be unusable and carry its error: %+v", daemon)
			}
			unusable = true
		}
	}
	if !unusable {
		t.Fatalf("the stopped profile must be considered: %+v", profile.Considered)
	}
}

// TestDockerSelectionBoundsAnUnreachableProbe covers an endpoint that never
// answers: discovery reports the timeout instead of hanging the run.
func TestDockerSelectionBoundsAnUnreachableProbe(t *testing.T) {
	host := nativeHost()
	selection := selectionFor(host, DockerSelection{})
	selection.Probe = func(ctx context.Context, argv []string) (string, string, error) {
		<-ctx.Done()
		return "", "", ctx.Err()
	}
	selection.Timeout = 20 * time.Millisecond
	started := time.Now()
	_, err := SelectDockerDaemon(context.Background(), selection)
	if elapsed := time.Since(started); elapsed > 5*time.Second {
		t.Fatalf("the probe timeout did not bound discovery: %s", elapsed)
	}
	if err == nil {
		t.Fatal("a host whose daemons never answer selects nothing")
	}
	if !strings.Contains(err.Error(), "deadline exceeded") {
		t.Fatalf("the refusal must report why: %v", err)
	}
}

// TestDockerSelectionNeverMutatesTheHost covers every argv the selection runs:
// no context switch, no colima lifecycle command, and no shell.
func TestDockerSelectionNeverMutatesTheHost(t *testing.T) {
	host := nativeHost()
	if _, err := SelectDockerDaemon(context.Background(), selectionFor(host, DockerSelection{})); err != nil {
		t.Fatalf("selection: %v", err)
	}
	commands := host.commands()
	if len(commands) == 0 {
		t.Fatal("the selection ran no command")
	}
	for _, command := range commands {
		for _, forbidden := range []string{"context use", "colima start", "colima stop", "sh -c", "bash -c"} {
			if strings.Contains(command, forbidden) {
				t.Fatalf("forbidden command %q in %q", forbidden, command)
			}
		}
	}
}

// TestDockerProfileCommandEnvironmentClearsEveryOtherSelector covers what a
// child process receives.
func TestDockerProfileCommandEnvironmentClearsEveryOtherSelector(t *testing.T) {
	profile := &DockerProfile{Endpoint: colimaSocket}
	environment := profile.CommandEnvironment([]string{
		"PATH=/usr/bin",
		"DOCKER_HOST=" + evidenceSocket,
		"DOCKER_CONTEXT=colima-ck-amd64-evidence",
		"DOCKER_TLS_VERIFY=1",
		"DOCKER_CERT_PATH=/tmp/certs",
		"HOME=/Users/host",
	})
	assertEnvironment(t, environment, "PATH=/usr/bin")
	assertEnvironment(t, environment, "HOME=/Users/host")
	assertEnvironment(t, environment, "DOCKER_HOST="+colimaSocket)
	for _, entry := range environment {
		for _, cleared := range []string{"DOCKER_CONTEXT=", "DOCKER_TLS_VERIFY=", "DOCKER_CERT_PATH="} {
			if strings.HasPrefix(entry, cleared) {
				t.Fatalf("%s must be cleared: %v", cleared, environment)
			}
		}
	}
}

// TestDockerProfileRecordCarriesTheModel covers the JSON a consumer harness
// reads: the schema id, the fields the model names, and one entry per daemon
// looked at.
func TestDockerProfileRecordCarriesTheModel(t *testing.T) {
	profile, err := SelectDockerDaemon(context.Background(), selectionFor(nativeHost(), DockerSelection{}))
	if err != nil {
		t.Fatalf("selection: %v", err)
	}
	document, err := profile.JSON()
	if err != nil {
		t.Fatalf("render: %v", err)
	}
	var record map[string]any
	if err := json.Unmarshal(document, &record); err != nil {
		t.Fatalf("the record is one JSON object: %v", err)
	}
	for _, field := range []string{
		"schema", "hostArch", "requiredArch", "mode", "source", "endpoint", "serverArch", "considered",
	} {
		if _, ok := record[field]; !ok {
			t.Fatalf("the record must carry %q: %s", field, document)
		}
	}
	if record["schema"] != DockerProfileSchema {
		t.Fatalf("schema id: %v", record["schema"])
	}
	considered, ok := record["considered"].([]any)
	if !ok || len(considered) != len(profile.Considered) || len(considered) == 0 {
		t.Fatalf("considered must list every daemon looked at: %s", document)
	}
	entry, ok := considered[0].(map[string]any)
	if !ok {
		t.Fatalf("considered entries are objects: %s", document)
	}
	for _, field := range []string{"source", "name", "endpoint"} {
		if _, ok := entry[field]; !ok {
			t.Fatalf("a considered entry must carry %q: %s", field, document)
		}
	}
}

// TestDockerProfileSummaryNamesWhatTheRunUsed covers the run log line: the
// endpoint, the architecture the daemon reported and how it was chosen.
func TestDockerProfileSummaryNamesWhatTheRunUsed(t *testing.T) {
	profile, err := SelectDockerDaemon(context.Background(), selectionFor(nativeHost(), DockerSelection{}))
	if err != nil {
		t.Fatalf("selection: %v", err)
	}
	summary := profile.Summary()
	for _, fragment := range []string{"endpoint=" + colimaSocket, "serverArch=arm64", "mode=discovered", "source=context"} {
		if !strings.Contains(summary, fragment) {
			t.Fatalf("the summary must name %q: %s", fragment, summary)
		}
	}
}

// TestNewDockerPinsEveryCommandAndResolvesOnce covers the applied selection: the
// environment reaches the child process, and the selection runs once per client.
func TestNewDockerPinsEveryCommandAndResolvesOnce(t *testing.T) {
	host := nativeHost()
	var log bytes.Buffer
	docker := NewDocker(selectionFor(host, DockerSelection{}))
	docker.resolve = func(ctx context.Context) ([]string, error) {
		profile, err := SelectDockerDaemon(ctx, selectionFor(host, DockerSelection{Log: &log}))
		if err != nil {
			return nil, err
		}
		return profile.CommandEnvironment([]string{"PATH=/usr/bin", "DOCKER_CONTEXT=colima-ck-amd64-evidence"}), nil
	}
	ctx := context.Background()
	first, err := docker.newCommand(ctx, []string{"docker", "version"})
	if err != nil {
		t.Fatalf("newCommand: %v", err)
	}
	if !containsEntry(first.Env, "DOCKER_HOST="+colimaSocket) {
		t.Fatalf("the child process must carry the selected endpoint: %v", first.Env)
	}
	if containsEntry(first.Env, "DOCKER_CONTEXT=colima-ck-amd64-evidence") {
		t.Fatalf("the child process must not carry another selector: %v", first.Env)
	}
	probes := len(host.commands())
	second, err := docker.newCommand(ctx, []string{"docker", "ps"})
	if err != nil {
		t.Fatalf("newCommand: %v", err)
	}
	if len(host.commands()) != probes {
		t.Fatalf("the selection must resolve once, not per command: %d -> %d", probes, len(host.commands()))
	}
	if !containsEntry(second.Env, "DOCKER_HOST="+colimaSocket) {
		t.Fatalf("every command carries the same selection: %v", second.Env)
	}
}

// TestDockerSelectionFailureIsReportedByEveryCommand covers a refusal: every
// docker operation fails with the table, so a run cannot start half-selected.
func TestDockerSelectionFailureIsReportedByEveryCommand(t *testing.T) {
	host := &fakeHost{daemons: []hostDaemon{
		{contexts: []string{"colima-ck-amd64-evidence"}, endpoint: evidenceSocket, arch: archAMD64},
	}}
	docker := NewDocker(selectionFor(host, DockerSelection{}))
	_, _, err := docker.exec(context.Background(), []string{"docker", "version"})
	if err == nil || !strings.Contains(err.Error(), "server architecture") {
		t.Fatalf("the refusal must carry the table: %v", err)
	}
}

// TestDockerBuildsChildProcessesInOnePlace pins the structural half of "no call
// can escape": docker.go constructs a process in exactly one place, and that
// place applies the selection's environment.
func TestDockerBuildsChildProcessesInOnePlace(t *testing.T) {
	source, err := os.ReadFile("docker.go")
	if err != nil {
		t.Fatalf("read docker.go: %v", err)
	}
	if count := strings.Count(string(source), "exec.CommandContext("); count != 1 {
		t.Fatalf("docker.go must build every docker child process in one place, found %d", count)
	}
	if !strings.Contains(string(source), "command.Env = environment") {
		t.Fatal("the one construction site must apply the selected environment")
	}
}

func assertRefusal(t *testing.T, err error, fragments ...string) {
	t.Helper()
	if err == nil {
		t.Fatal("the selection must be refused")
	}
	var refusal *DockerProfileRefused
	if !errors.As(err, &refusal) {
		t.Fatalf("unexpected error type %T: %v", err, err)
	}
	for _, fragment := range fragments {
		if !strings.Contains(err.Error(), fragment) {
			t.Fatalf("the refusal must report %q: %v", fragment, err)
		}
	}
	if !strings.Contains(err.Error(), "source") || !strings.Contains(err.Error(), "server architecture") {
		t.Fatalf("the refusal must print the table: %v", err)
	}
}

func assertEnvironment(t *testing.T, environment []string, entry string) {
	t.Helper()
	if !containsEntry(environment, entry) {
		t.Fatalf("environment must carry %q: %v", entry, environment)
	}
}

// TestDockerSelectionUsesAnExplicitAmbientDockerContext covers the other ambient
// selector: a caller that exported DOCKER_CONTEXT named that daemon, and the
// selection reads its endpoint from the context and verifies what it serves.
func TestDockerSelectionUsesAnExplicitAmbientDockerContext(t *testing.T) {
	host := nativeHost()
	profile, err := SelectDockerDaemon(context.Background(), selectionFor(host, DockerSelection{
		Environ:      []string{"DOCKER_CONTEXT=colima-ck-amd64-evidence"},
		RequiredArch: archAMD64,
	}))
	if err != nil {
		t.Fatalf("an explicit amd64 context serves an amd64 proof: %v", err)
	}
	if profile.Mode != DockerModeExplicit || profile.Source != DockerSourceAmbientContext {
		t.Fatalf("unexpected mode/source: %q/%q", profile.Mode, profile.Source)
	}
	if profile.Endpoint != evidenceSocket || profile.ServerArch != archAMD64 {
		t.Fatalf("unexpected selection: %+v", profile)
	}
}

// TestDockerSelectionRefusesAnAmbientContextOfAnotherArchitecture covers an
// ambient DOCKER_CONTEXT naming a daemon the proof cannot use.
func TestDockerSelectionRefusesAnAmbientContextOfAnotherArchitecture(t *testing.T) {
	host := nativeHost()
	_, err := SelectDockerDaemon(context.Background(), selectionFor(host, DockerSelection{
		Environ:      []string{"DOCKER_CONTEXT=colima"},
		RequiredArch: archAMD64,
	}))
	assertRefusal(t, err, "DOCKER_CONTEXT", colimaSocket, "arm64")
}

// TestDockerSelectionRefusesAnUnreachableExplicitSelection covers an explicit
// endpoint that answers nothing: the refusal names what it saw instead of an
// architecture.
func TestDockerSelectionRefusesAnUnreachableExplicitSelection(t *testing.T) {
	host := nativeHost()
	_, err := SelectDockerDaemon(context.Background(), selectionFor(host, DockerSelection{
		FlagHost: "unix:///nonexistent/docker.sock",
	}))
	assertRefusal(t, err, "unix:///nonexistent/docker.sock", "nothing (")
}

// TestDockerSelectionRefusesArchitecturesItCannotName covers a host and a
// requirement outside arm64/amd64.
func TestDockerSelectionRefusesArchitecturesItCannotName(t *testing.T) {
	host := nativeHost()
	_, err := SelectDockerDaemon(context.Background(), DockerSelection{
		HostArch: "riscv64",
		Environ:  []string{},
		Probe:    host.command,
	})
	assertRefusal(t, err, "riscv64", "not one this harness names")
	_, err = SelectDockerDaemon(context.Background(), DockerSelection{
		HostArch:     archARM64,
		RequiredArch: "ppc64le",
		Environ:      []string{},
		Probe:        host.command,
	})
	assertRefusal(t, err, "ppc64le")
}

// TestDockerProberDefaultsAreTheRealOnes covers the defaults a selection runs
// with when the caller states nothing.
func TestDockerProberDefaultsAreTheRealOnes(t *testing.T) {
	prober := newDockerProber(DockerSelection{})
	if prober.probe == nil {
		t.Fatal("the probe must default to the real docker CLI")
	}
	if prober.timeout != dockerProbeTimeout {
		t.Fatalf("timeout default = %s, want %s", prober.timeout, dockerProbeTimeout)
	}
	if prober.environ == nil {
		t.Fatal("the environment default must be this process's")
	}
	if prober.home == "" {
		t.Fatal("the home default must be the user's home directory")
	}
}

// TestDockerProbeRunsWithoutTheSelectors covers the probe's own environment: it
// asks the daemon its arguments name, so an ambient selection cannot answer for
// it.
func TestDockerProbeRunsWithoutTheSelectors(t *testing.T) {
	t.Setenv("DOCKER_HOST", "unix:///ambient/should-not-reach-the-probe")
	t.Setenv("DOCKER_CONTEXT", "colima-ck-amd64-evidence")
	stdout, _, err := runDockerProbe(context.Background(), []string{"/usr/bin/env"})
	if err != nil {
		t.Fatalf("runDockerProbe: %v", err)
	}
	for _, entry := range strings.Split(stdout, "\n") {
		if strings.HasPrefix(entry, "DOCKER_HOST=") || strings.HasPrefix(entry, "DOCKER_CONTEXT=") {
			t.Fatalf("the probe inherited a selector: %q", entry)
		}
	}
	if _, _, err := runDockerProbe(context.Background(), []string{"definitely-not-a-command"}); err == nil {
		t.Fatal("a missing CLI must fail the probe")
	}
}

// TestDockerProfileRendersAndDescribesTheRecord covers the rendering helpers a
// harness and the run log consume.
func TestDockerProfileRendersAndDescribesTheRecord(t *testing.T) {
	profile := &DockerProfile{
		Schema:       DockerProfileSchema,
		HostArch:     archARM64,
		RequiredArch: archARM64,
		Mode:         DockerModeDiscovered,
		Source:       DockerSourceColimaProfile,
		Endpoint:     colimaSocket,
		ServerArch:   archARM64,
		Considered: []DockerDaemon{
			{Source: DockerSourceColimaProfile, Name: "default", Endpoint: colimaSocket, ServerArch: archARM64},
			{Source: DockerSourceContext, Name: "default", Endpoint: "unix:///var/run/docker.sock", Error: "no socket"},
		},
	}
	document, err := profile.JSON()
	if err != nil {
		t.Fatalf("JSON: %v", err)
	}
	if !strings.Contains(string(document), `"error":"no socket"`) {
		t.Fatalf("the record must carry why a daemon was unusable: %s", document)
	}
	table := profile.Table()
	if !strings.Contains(table, "unusable (no socket)") || !strings.Contains(table, "server architecture") {
		t.Fatalf("table: %s", table)
	}
	empty := (&DockerProfile{}).Table()
	if !strings.Contains(empty, "(no reachable daemon)") {
		t.Fatalf("an empty table must say so: %s", empty)
	}
	refusal := &DockerProfileRefused{Reason: "no daemon"}
	if refusal.Error() != "refuse to select a container daemon: no daemon" {
		t.Fatalf("a refusal without a profile: %s", refusal.Error())
	}
}

// TestColimaProfilesAcceptBothListingShapes covers the CLI's one-object-per-line
// output, the array form, and a line that is neither.
func TestColimaProfilesAcceptBothListingShapes(t *testing.T) {
	lines := strings.Join([]string{
		`{"name":"default","status":"Running","arch":"aarch64"}`,
		`{"name":"stopped","status":"Stopped"}`,
		`not json`,
		`{"name":7,"status":true}`,
	}, "\n")
	profiles := parseColimaProfiles(lines)
	if len(profiles) != 2 || profiles[0].name != "default" || profiles[1].status != "Stopped" {
		t.Fatalf("line listing: %+v", profiles)
	}
	array := parseColimaProfiles(`[{"name":"a","status":"Running"},{"name":"b","status":"Running"}]`)
	if len(array) != 2 || array[1].name != "b" {
		t.Fatalf("array listing: %+v", array)
	}
	if got := parseColimaProfiles(""); len(got) != 0 {
		t.Fatalf("an empty listing has no profiles: %+v", got)
	}
}

// TestDockerSelectionSkipsAStoppedColimaProfile covers a profile that is not
// running: its socket is not asked, because starting it is not this harness's
// business.
func TestDockerSelectionSkipsAStoppedColimaProfile(t *testing.T) {
	host := &fakeHost{daemons: []hostDaemon{
		{colima: "stopped", endpoint: producerSocket, arch: archAMD64},
	}}
	_, err := SelectDockerDaemon(context.Background(), selectionFor(host, DockerSelection{}))
	assertRefusal(t, err, "no reachable daemon serves arm64")
	for _, command := range host.commands() {
		if strings.Contains(command, producerSocket) {
			t.Fatalf("a stopped profile's socket must not be probed: %s", command)
		}
	}
}

// TestDockerContextEndpointFailureIsReported covers a registered context whose
// endpoint cannot be read: it is listed with the error, not dropped.
func TestDockerContextEndpointFailureIsReported(t *testing.T) {
	host := &fakeHost{daemons: []hostDaemon{
		{contexts: []string{"colima"}, endpoint: colimaSocket, arch: archARM64},
	}}
	broken := &fakeHost{daemons: []hostDaemon{
		{contexts: []string{"broken"}, endpoint: "unix:///broken/docker.sock", arch: archAMD64},
	}}
	selection := selectionFor(host, DockerSelection{})
	selection.Probe = func(ctx context.Context, argv []string) (string, string, error) {
		if strings.Contains(strings.Join(argv, " "), "context inspect broken") {
			return "", "no such context", errors.New("exit status 1")
		}
		if strings.Contains(strings.Join(argv, " "), "context inspect") {
			return colimaSocket + "\n", "", nil
		}
		if len(argv) > 1 && argv[1] == "context" && argv[2] == "ls" {
			return "colima\nbroken\n", "", nil
		}
		return archARM64 + "\n", "", nil
	}
	profile, err := SelectDockerDaemon(ctxOrBackground(), selection)
	if err != nil {
		t.Fatalf("the reachable native daemon must still be selected: %v", err)
	}
	found := false
	for _, daemon := range profile.Considered {
		if daemon.Name == "broken" {
			found = true
			if daemon.Error == "" || daemon.Endpoint != "context:broken" {
				t.Fatalf("an unreadable context must be listed with its error: %+v", daemon)
			}
		}
	}
	if !found || len(broken.commands()) != 0 {
		t.Fatalf("the broken context must be considered: %+v", profile.Considered)
	}
}

// TestDockerArchitectureNamesAndAliases covers the spellings this framework
// accepts and the ones it refuses.
func TestDockerArchitectureNamesAndAliases(t *testing.T) {
	accepted := map[string]string{
		"arm64":    archARM64,
		"aarch64":  archARM64,
		"arm64/v8": archARM64,
		"armv8":    archARM64,
		"amd64":    archAMD64,
		"x86_64":   archAMD64,
		"x64":      archAMD64,
		"amd64\n":  archAMD64,
	}
	for value, want := range accepted {
		if got := normalizeDockerArch(value); got != want {
			t.Fatalf("normalizeDockerArch(%q) = %q, want %q", value, got, want)
		}
	}
	for _, value := range []string{"", "riscv64", "s390x"} {
		if got := normalizeDockerArch(value); got != "" {
			t.Fatalf("normalizeDockerArch(%q) = %q, want no name", value, got)
		}
	}
	if value := environMap([]string{"A=1", "malformed", "B=2"}); value["A"] != "1" || value["B"] != "2" || len(value) != 2 {
		t.Fatalf("environMap: %v", value)
	}
	if environMap(nil) != nil {
		t.Fatal("a nil environment must stay nil")
	}
}

func ctxOrBackground() context.Context { return context.Background() }

// TestDockerSelectionDefaultsToThisHostsArchitecture covers a caller that states
// no architecture: the requirement is this host's own.
func TestDockerSelectionDefaultsToThisHostsArchitecture(t *testing.T) {
	hostArch := normalizeDockerArch(runtime.GOARCH)
	host := &fakeHost{daemons: []hostDaemon{
		{contexts: []string{"colima"}, endpoint: colimaSocket, arch: hostArch},
	}}
	profile, err := SelectDockerDaemon(context.Background(), DockerSelection{
		Environ: []string{},
		Probe:   host.command,
	})
	if err != nil {
		t.Fatalf("selection: %v", err)
	}
	if profile.HostArch != hostArch || profile.RequiredArch != hostArch {
		t.Fatalf("the host's own architecture is the requirement: %+v", profile)
	}
}

// TestDockerSelectionRefusesAnAmbientContextThatDoesNotExist covers a
// DOCKER_CONTEXT the docker CLI cannot resolve: the refusal names the context and
// the error, and nothing is selected.
func TestDockerSelectionRefusesAnAmbientContextThatDoesNotExist(t *testing.T) {
	_, err := SelectDockerDaemon(context.Background(), selectionFor(nativeHost(), DockerSelection{
		Environ: []string{"DOCKER_CONTEXT=no-such-profile"},
	}))
	assertRefusal(t, err, "DOCKER_CONTEXT", "context:no-such-profile", "no such context")
}

// TestDockerSelectionKeepsTheArchitectureOneNameManagedToRead covers one daemon
// that answers under two names: the profile that reports its architecture wins
// over the context that could not read it.
func TestDockerSelectionKeepsTheArchitectureOneNameManagedToRead(t *testing.T) {
	shared := "unix:///Users/host/.colima/shared/docker.sock"
	host := &fakeHost{daemons: []hostDaemon{
		{contexts: []string{"shared-context"}, endpoint: shared, arch: archAMD64},
		{colima: "shared", endpoint: shared, arch: archAMD64, colimaRun: true},
	}}
	selection := selectionFor(host, DockerSelection{RequiredArch: archAMD64})
	selection.Probe = func(ctx context.Context, argv []string) (string, string, error) {
		joined := strings.Join(argv, " ")
		if strings.Contains(joined, "--context shared-context") {
			return "", "context probe refused", errors.New("exit status 1")
		}
		return host.command(ctx, argv)
	}
	profile, err := SelectDockerDaemon(context.Background(), selection)
	if err != nil {
		t.Fatalf("the daemon is reachable under its profile name: %v", err)
	}
	if len(profile.Considered) != 1 {
		t.Fatalf("one endpoint is one daemon: %+v", profile.Considered)
	}
	if profile.Considered[0].ServerArch != archAMD64 || profile.Considered[0].Error != "" {
		t.Fatalf("the architecture another name read must survive the merge: %+v", profile.Considered[0])
	}
}

// TestDockerSelectionSkipsANamelessColimaEntry covers a listing entry with no
// name: it names no daemon, so it is not considered.
func TestDockerSelectionSkipsANamelessColimaEntry(t *testing.T) {
	host := &fakeHost{daemons: []hostDaemon{
		{colima: "", endpoint: "", arch: archARM64},
		{contexts: []string{"colima"}, endpoint: colimaSocket, arch: archARM64},
	}}
	selection := selectionFor(host, DockerSelection{})
	selection.Probe = func(ctx context.Context, argv []string) (string, string, error) {
		if argv[0] == "colima" {
			return `{"name":"","status":"Running"}` + "\n", "", nil
		}
		return host.command(ctx, argv)
	}
	profile, err := SelectDockerDaemon(context.Background(), selection)
	if err != nil {
		t.Fatalf("selection: %v", err)
	}
	if len(profile.Considered) != 1 {
		t.Fatalf("a nameless entry is not a daemon: %+v", profile.Considered)
	}
}

// TestDockerSelectionReportsAnArchitectureItCannotName covers a daemon that
// answers with an architecture outside arm64/amd64: it is unusable and says so.
func TestDockerSelectionReportsAnArchitectureItCannotName(t *testing.T) {
	host := &fakeHost{daemons: []hostDaemon{
		{contexts: []string{"colima"}, endpoint: colimaSocket, arch: "riscv64"},
		{contexts: []string{"other"}, endpoint: evidenceSocket, arch: archARM64},
	}}
	profile, err := SelectDockerDaemon(context.Background(), selectionFor(host, DockerSelection{}))
	if err != nil {
		t.Fatalf("the usable daemon must still be selected: %v", err)
	}
	for _, daemon := range profile.Considered {
		if daemon.Name == "colima" && !strings.Contains(daemon.Error, "does not name") {
			t.Fatalf("an unnamed architecture must be reported: %+v", daemon)
		}
	}
}
