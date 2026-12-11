package localrunner

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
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
