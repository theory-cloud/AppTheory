package localrunner

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

// The local harness selects its container daemon per command. This file is that
// one selection: every docker CLI command the runner starts runs against the
// daemon selected here, on the architecture the proof needs, and none of them
// can fall back to whichever docker context the host happens to have active.
//
// The model is stated in docs/001 (the third model, operator ruling
// 2026-12-11) and implemented once, here:
//
//  1. Discover every daemon this host offers: the registered docker contexts, an
//     ambient DOCKER_HOST, and the running colima profiles, which are often not
//     registered as contexts.
//  2. Ask, never trust a name: each daemon's architecture is read from that
//     daemon. A context called colima-amd64 is only known to be amd64 because
//     the daemon behind it said so.
//  3. Select exactly one daemon of the architecture the proof needs (this
//     host's native architecture unless a caller declares another). Refuse,
//     printing what it saw, when there is none or when several would need a
//     human to choose. An explicit selection by the caller wins and is verified
//     the same way.
//  4. Apply per command: the selection reaches only the processes the harness
//     starts. Nothing here runs `docker context use`, `colima start` or
//     `colima stop`, and nothing writes a file outside the run's own scratch.
//  5. Say what it used: the profile carries the endpoint, the server
//     architecture and how the daemon was chosen, so the run can print them.

// DockerProfileSchema is the schema id of the record
// `apptheory-local docker-profile` prints. A consumer harness in any language
// reads this document instead of re-implementing the model.
const DockerProfileSchema = "apptheory_local_docker_profile.v1"

// The four things that can name a daemon, which is what a profile's Source
// reports. A docker context and a colima profile are discovered; the flag and an
// ambient selector are what the caller said.
const (
	// DockerSourceFlag is the --docker-host flag.
	DockerSourceFlag = "flag"
	// DockerSourceAmbientHost is an ambient DOCKER_HOST.
	DockerSourceAmbientHost = "DOCKER_HOST"
	// DockerSourceAmbientContext is an ambient DOCKER_CONTEXT.
	DockerSourceAmbientContext = "DOCKER_CONTEXT"
	// DockerSourceContext is a registered docker context.
	DockerSourceContext = "context"
	// DockerSourceColimaProfile is a running colima profile.
	DockerSourceColimaProfile = "colima profile"
)

// A profile's two modes: the caller named the daemon, or the harness discovered
// exactly one that serves the required architecture.
const (
	DockerModeDiscovered = "discovered"
	DockerModeExplicit   = "explicit"
)

// dockerProbeTimeout bounds one daemon probe, so an unreachable socket reports
// itself instead of hanging the run.
const dockerProbeTimeout = 15 * time.Second

// dockerSelectorVariables are the variables that steer the docker CLI, in the
// order the CLI resolves them. DOCKER_HOST outranks DOCKER_CONTEXT, so pinning
// one form has to clear the other, and a TLS pair belonging to a different
// endpoint has to go with it.
var dockerSelectorVariables = []string{"DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_TLS_VERIFY", "DOCKER_CERT_PATH"}

// DockerDaemon is one daemon the selection looked at: where it was found, the
// endpoint it answers on, the architecture that endpoint reported, or the error
// that made it unusable.
type DockerDaemon struct {
	Source     string `json:"source"`
	Name       string `json:"name"`
	Endpoint   string `json:"endpoint"`
	ServerArch string `json:"serverArch,omitempty"`
	Error      string `json:"error,omitempty"`
}

// DockerProfile is the one selection: which daemon this invocation uses, why,
// and every daemon that was considered.
type DockerProfile struct {
	Schema       string         `json:"schema"`
	HostArch     string         `json:"hostArch"`
	RequiredArch string         `json:"requiredArch"`
	Mode         string         `json:"mode"`
	Source       string         `json:"source"`
	Endpoint     string         `json:"endpoint"`
	ServerArch   string         `json:"serverArch"`
	Considered   []DockerDaemon `json:"considered"`
}

// DockerProbe runs one docker CLI command and returns its stdout, stderr and
// error. It is the process boundary a test replaces.
type DockerProbe func(ctx context.Context, argv []string) (string, string, error)

// DockerSelection describes one selection: what the caller named explicitly,
// the architecture the proof needs, and where to look.
type DockerSelection struct {
	// FlagHost is the endpoint `--docker-host` named. An explicit selection by
	// the caller wins and is verified against RequiredArch like any other.
	FlagHost string
	// RequiredArch is the architecture the proof needs, normally this host's
	// native one. It is the daemon architecture the run may use, never a
	// preference: a daemon of another architecture is refused, not emulated.
	RequiredArch string
	// HostArch is this host's own architecture. Empty reads runtime.GOARCH.
	HostArch string
	// Environ is the environment the caller ran with, where an ambient
	// DOCKER_HOST or DOCKER_CONTEXT is an explicit selection. Nil reads the
	// process environment.
	Environ []string
	// Home is where colima keeps its profile sockets. Empty reads the user's
	// home directory.
	Home string
	// Probe runs a docker CLI command. Nil runs the docker CLI on PATH.
	Probe DockerProbe
	// Timeout bounds one probe. Zero uses dockerProbeTimeout.
	Timeout time.Duration
	// Log receives one line naming the selection. Nil discards it.
	Log io.Writer
}

// refuse builds the one refusal shape this file returns, so every refusal
// carries the profile it looked at and the reason it gives.
func dockerRefusal(profile *DockerProfile, reason string, notes []string) error {
	if len(notes) > 0 {
		reason += " (" + strings.Join(notes, "; ") + ")"
	}
	return &DockerProfileRefused{Profile: profile, Reason: reason}
}

// DockerProfileRefused reports that no single daemon of the required
// architecture could be selected. The message carries the table of every daemon
// the selection looked at, so a refusal says what it saw.
type DockerProfileRefused struct {
	Profile *DockerProfile
	Reason  string
}

func (refusal *DockerProfileRefused) Error() string {
	message := "refuse to select a container daemon: " + refusal.Reason
	if refusal.Profile == nil {
		return message
	}
	return message + "\n" + refusal.Profile.Table()
}

// JSON renders the record a consumer harness reads.
func (profile *DockerProfile) JSON() ([]byte, error) {
	document, err := json.Marshal(profile)
	if err != nil {
		return nil, fmt.Errorf("render the docker profile record: %w", err)
	}
	return document, nil
}

// Summary names the selection for a run's log: the endpoint, the architecture
// that endpoint reported, and how the daemon was chosen.
func (profile *DockerProfile) Summary() string {
	return fmt.Sprintf("endpoint=%s serverArch=%s mode=%s source=%s requiredArch=%s",
		profile.Endpoint, profile.ServerArch, profile.Mode, profile.Source, profile.RequiredArch)
}

// CommandEnvironment returns the environment a docker child process runs with:
// the selected endpoint as DOCKER_HOST, and every other selector the caller's
// environment carried removed. A process started with this environment can only
// reach the selected daemon.
func (profile *DockerProfile) CommandEnvironment(base []string) []string {
	selector := make(map[string]bool, len(dockerSelectorVariables))
	for _, name := range dockerSelectorVariables {
		selector[name] = true
	}
	environment := make([]string, 0, len(base)+1)
	for _, entry := range base {
		name, _, _ := strings.Cut(entry, "=")
		if selector[name] {
			continue
		}
		environment = append(environment, entry)
	}
	return append(environment, "DOCKER_HOST="+profile.Endpoint)
}

// Table renders every daemon the selection looked at, one line each. A refusal
// prints it, so the operator sees which daemons exist and which architecture
// each one serves.
func (profile *DockerProfile) Table() string {
	var table strings.Builder
	fmt.Fprintf(&table, "  %-16s %-34s %-52s %s\n", "source", "name", "endpoint", "server architecture")
	for _, daemon := range profile.Considered {
		architecture := daemon.ServerArch
		if architecture == "" {
			architecture = "unusable (" + firstNonEmpty(daemon.Error, "no architecture reported") + ")"
		}
		fmt.Fprintf(&table, "  %-16s %-34s %-52s %s\n", daemon.Source, daemon.Name, daemon.Endpoint, architecture)
	}
	if len(profile.Considered) == 0 {
		table.WriteString("  (no reachable daemon)\n")
	}
	return strings.TrimRight(table.String(), "\n")
}

// SelectDockerDaemon discovers the daemons this host offers and selects the one
// the proof needs. It is the only selection the framework makes, so the runner,
// the `docker-profile` subcommand and every consumer harness in any language
// reach the same answer. Endpoints are passed to the docker CLI as arguments,
// never through a shell, and every probe is bounded.
func SelectDockerDaemon(ctx context.Context, selection DockerSelection) (*DockerProfile, error) {
	prober := newDockerProber(selection)
	profile, err := prober.requiredProfile(selection)
	if err != nil {
		return nil, err
	}
	if daemon, source, named := prober.explicit(ctx, selection); named {
		return prober.explicitSelection(ctx, profile, daemon, source)
	}
	return prober.discoveredSelection(ctx, profile)
}

// newDockerProber fills in the defaults a selection runs with: the real CLI as
// the process boundary, the bounded probe timeout, this process's environment
// and the user's home directory.
func newDockerProber(selection DockerSelection) *dockerProber {
	prober := &dockerProber{
		probe:   selection.Probe,
		timeout: selection.Timeout,
		environ: environMap(selection.Environ),
		home:    selection.Home,
	}
	if prober.probe == nil {
		prober.probe = runDockerProbe
	}
	if prober.timeout <= 0 {
		prober.timeout = dockerProbeTimeout
	}
	if prober.environ == nil {
		prober.environ = environMap(os.Environ())
	}
	if prober.home == "" {
		if home, err := os.UserHomeDir(); err == nil {
			prober.home = home
		}
	}
	return prober
}

// requiredProfile reads the two architectures the selection compares, and refuses
// a host or a requirement this framework cannot name.
func (prober *dockerProber) requiredProfile(selection DockerSelection) (*DockerProfile, error) {
	hostArch := normalizeDockerArch(selection.HostArch)
	if strings.TrimSpace(selection.HostArch) == "" {
		hostArch = normalizeDockerArch(runtime.GOARCH)
	}
	profile := &DockerProfile{Schema: DockerProfileSchema, HostArch: hostArch}
	profile.RequiredArch = normalizeDockerArch(selection.RequiredArch)
	if strings.TrimSpace(selection.RequiredArch) == "" {
		profile.RequiredArch = hostArch
	}
	if hostArch == "" && profile.RequiredArch == "" {
		return nil, dockerRefusal(profile, fmt.Sprintf(
			"this host's architecture %q is not one this harness names (arm64 or amd64)",
			firstNonEmpty(selection.HostArch, runtime.GOARCH)), nil)
	}
	if profile.RequiredArch == "" {
		return nil, dockerRefusal(profile, fmt.Sprintf(
			"the required architecture %q is not one this harness names (arm64 or amd64)",
			selection.RequiredArch), nil)
	}
	return profile, nil
}

// explicitSelection applies the daemon the caller named, after proving it serves
// the required architecture: an explicit choice names a daemon, it does not
// relax what the proof needs.
func (prober *dockerProber) explicitSelection(ctx context.Context, profile *DockerProfile, daemon DockerDaemon, source string) (*DockerProfile, error) {
	profile.Mode = DockerModeExplicit
	profile.Source = source
	profile.Considered = []DockerDaemon{prober.probeDaemon(ctx, daemon, source)}
	selected := profile.Considered[0]
	if selected.ServerArch != profile.RequiredArch {
		return nil, dockerRefusal(profile, fmt.Sprintf(
			"the %s selection %s serves %s, but this proof needs %s",
			source, selected.Endpoint, architectureOrError(selected), profile.RequiredArch), nil)
	}
	profile.Endpoint = selected.Endpoint
	profile.ServerArch = selected.ServerArch
	return profile, nil
}

// discoveredSelection selects the one daemon of the required architecture, and
// refuses when there is none or when several would need a human to choose.
func (prober *dockerProber) discoveredSelection(ctx context.Context, profile *DockerProfile) (*DockerProfile, error) {
	profile.Mode = DockerModeDiscovered
	profile.Considered = prober.discover(ctx)
	native := make([]DockerDaemon, 0, len(profile.Considered))
	for _, daemon := range profile.Considered {
		if daemon.ServerArch == profile.RequiredArch {
			native = append(native, daemon)
		}
	}
	switch len(native) {
	case 1:
		profile.Source = native[0].Source
		profile.Endpoint = native[0].Endpoint
		profile.ServerArch = native[0].ServerArch
		return profile, nil
	case 0:
		return nil, dockerRefusal(profile, fmt.Sprintf(
			"no reachable daemon serves %s, the architecture this proof needs; "+
				"the harness will not run it under emulation", profile.RequiredArch), prober.notes)
	default:
		return nil, dockerRefusal(profile, fmt.Sprintf(
			"%d distinct daemons serve %s and none was named; "+
				"point DOCKER_HOST at the one this run should use",
			len(native), profile.RequiredArch), nil)
	}
}

// dockerProber asks daemons what they are. It never trusts a name: a context's
// or a profile's architecture comes from the daemon behind it. notes keeps what
// a listing said when it failed, so a refusal can report why it saw nothing.
type dockerProber struct {
	probe   DockerProbe
	timeout time.Duration
	environ map[string]string
	home    string
	notes   []string
}

// explicit reports the daemon the caller named, when the caller named one. The
// order is the docker CLI's own: the flag, then DOCKER_HOST, then
// DOCKER_CONTEXT.
func (prober *dockerProber) explicit(ctx context.Context, selection DockerSelection) (DockerDaemon, string, bool) {
	if endpoint := strings.TrimSpace(selection.FlagHost); endpoint != "" {
		return DockerDaemon{
			Source:   DockerSourceFlag,
			Name:     "--docker-host",
			Endpoint: endpoint,
		}, DockerSourceFlag, true
	}
	if endpoint := strings.TrimSpace(prober.environ["DOCKER_HOST"]); endpoint != "" {
		return DockerDaemon{
			Source:   DockerSourceAmbientHost,
			Name:     "ambient DOCKER_HOST",
			Endpoint: endpoint,
		}, DockerSourceAmbientHost, true
	}
	if name := strings.TrimSpace(prober.environ["DOCKER_CONTEXT"]); name != "" {
		endpoint, err := prober.contextEndpoint(ctx, name)
		detail := ""
		if err != nil {
			detail = err.Error()
		}
		return DockerDaemon{
			Source:   DockerSourceAmbientContext,
			Name:     "ambient DOCKER_CONTEXT " + name,
			Endpoint: firstNonEmpty(endpoint, "context:"+name),
			Error:    detail,
		}, DockerSourceAmbientContext, true
	}
	return DockerDaemon{}, "", false
}

// discover asks every daemon the host offers. A daemon that answers more than
// once (a colima profile that is also a registered context) is one daemon.
func (prober *dockerProber) discover(ctx context.Context) []DockerDaemon {
	observed := make([]DockerDaemon, 0, 8)
	observed = append(observed, prober.contexts(ctx)...)
	observed = append(observed, prober.colimaProfiles(ctx)...)
	deduplicated := make([]DockerDaemon, 0, len(observed))
	seen := map[string]int{}
	for _, daemon := range observed {
		endpoint := strings.TrimRight(daemon.Endpoint, "/")
		if index, ok := seen[endpoint]; ok {
			// Keep the first name for the endpoint, and keep an architecture
			// the other name managed to read.
			if deduplicated[index].ServerArch == "" && daemon.ServerArch != "" {
				deduplicated[index].ServerArch = daemon.ServerArch
				deduplicated[index].Error = ""
			}
			continue
		}
		seen[endpoint] = len(deduplicated)
		deduplicated = append(deduplicated, daemon)
	}
	return deduplicated
}

// contexts lists the registered docker contexts and asks each one's daemon for
// its architecture.
func (prober *dockerProber) contexts(ctx context.Context) []DockerDaemon {
	stdout, stderr, err := prober.run(ctx, []string{"docker", "context", "ls", "--format", "{{.Name}}"})
	if err != nil {
		prober.notes = append(prober.notes, "listing the docker contexts failed: "+firstNonEmpty(dockerFirstLine(stderr), err.Error()))
		return nil
	}
	daemons := make([]DockerDaemon, 0, 4)
	for _, name := range splitLines(stdout) {
		endpoint, endpointErr := prober.contextEndpoint(ctx, name)
		daemon := DockerDaemon{
			Source:   DockerSourceContext,
			Name:     name,
			Endpoint: firstNonEmpty(endpoint, "context:"+name),
			Error:    errorText(endpointErr),
		}
		daemons = append(daemons, prober.probeDaemon(ctx, daemon, DockerSourceContext))
	}
	return daemons
}

// colimaProfiles lists the running colima profiles. A host frequently leaves a
// profile unregistered as a docker context, so reading only the contexts misses
// the daemon the operator actually runs. Reading is all this does: the profile's
// socket is asked for its architecture like any other daemon.
func (prober *dockerProber) colimaProfiles(ctx context.Context) []DockerDaemon {
	stdout, _, err := prober.run(ctx, []string{"colima", "list", "--json"})
	if err != nil {
		// colima is one way to run a daemon, not a requirement: a host without
		// it simply has no profiles to report. The reason is kept, because a
		// refusal that saw no profile is more useful with it than without.
		prober.notes = append(prober.notes, "listing the colima profiles failed: "+err.Error())
		return nil
	}
	daemons := make([]DockerDaemon, 0, 2)
	for _, profile := range parseColimaProfiles(stdout) {
		if profile.name == "" {
			continue
		}
		if !strings.EqualFold(profile.status, "running") {
			continue
		}
		daemon := DockerDaemon{
			Source:   DockerSourceColimaProfile,
			Name:     profile.name,
			Endpoint: "unix://" + filepath.Join(prober.home, ".colima", profile.name, "docker.sock"),
		}
		daemons = append(daemons, prober.probeDaemon(ctx, daemon, DockerSourceColimaProfile))
	}
	return daemons
}

// probeDaemon asks one daemon for its architecture and records what came back.
func (prober *dockerProber) probeDaemon(ctx context.Context, daemon DockerDaemon, source string) DockerDaemon {
	if daemon.Error != "" {
		return daemon
	}
	var selector []string
	switch source {
	case DockerSourceContext:
		selector = []string{"--context", daemon.Name}
	default:
		selector = []string{"--host", daemon.Endpoint}
	}
	argv := append([]string{"docker"}, selector...)
	argv = append(argv, "version", "--format", "{{.Server.Arch}}")
	stdout, stderr, err := prober.run(ctx, argv)
	if err != nil {
		daemon.Error = firstNonEmpty(dockerFirstLine(stderr), err.Error())
		return daemon
	}
	architecture, ok := canonicalDockerArchitecture(dockerFirstLine(stdout))
	if !ok {
		daemon.Error = fmt.Sprintf("reports an architecture this harness does not name: %q", dockerFirstLine(stdout))
		return daemon
	}
	daemon.ServerArch = architecture
	return daemon
}

// contextEndpoint reads one context's docker endpoint. The endpoint is an
// argument to the CLI, never a shell word.
func (prober *dockerProber) contextEndpoint(ctx context.Context, name string) (string, error) {
	stdout, stderr, err := prober.run(ctx, []string{
		"docker", "context", "inspect", name, "--format", "{{.Endpoints.docker.Host}}",
	})
	if err != nil {
		return "", errors.New(firstNonEmpty(dockerFirstLine(stderr), err.Error()))
	}
	return dockerFirstLine(stdout), nil
}

// run executes one probe under this prober's bounded timeout.
func (prober *dockerProber) run(ctx context.Context, argv []string) (string, string, error) {
	probeCtx, cancel := context.WithTimeout(ctx, prober.timeout)
	defer cancel()
	return prober.probe(probeCtx, argv)
}

// runDockerProbe runs one probe command with the selector variables cleared, so
// a `--context` or `--host` argument decides which daemon answers and an
// ambient selection cannot leak into the answer.
func runDockerProbe(ctx context.Context, argv []string) (string, string, error) {
	command := exec.CommandContext(ctx, argv[0], argv[1:]...) //nolint:gosec // argv is a fixed docker/colima subcommand plus an endpoint passed as an argument
	command.Env = commandEnvironmentWithoutSelectors(os.Environ())
	return runAndCollect(command)
}

// commandEnvironmentWithoutSelectors removes the docker selector variables from
// an environment, which is what a probe needs: the daemon it asks is the one its
// arguments name.
func commandEnvironmentWithoutSelectors(base []string) []string {
	environment := make([]string, 0, len(base))
	for _, entry := range base {
		name, _, _ := strings.Cut(entry, "=")
		if isDockerSelector(name) {
			continue
		}
		environment = append(environment, entry)
	}
	return environment
}

func isDockerSelector(name string) bool {
	for _, selector := range dockerSelectorVariables {
		if name == selector {
			return true
		}
	}
	return false
}

// colimaProfile is one line of `colima list --json`.
type colimaProfile struct {
	name   string
	status string
}

// parseColimaProfiles reads the CLI's one-object-per-line listing, and accepts a
// single JSON array too so a CLI that changes shape is still understood.
func parseColimaProfiles(document string) []colimaProfile {
	profiles := make([]colimaProfile, 0, 4)
	appendProfile := func(raw map[string]any) {
		// A profile's name and status are strings when the CLI prints them; a
		// shape that is neither is skipped rather than guessed at.
		name, nameOK := raw["name"].(string)
		status, statusOK := raw["status"].(string)
		if !nameOK || !statusOK {
			return
		}
		profiles = append(profiles, colimaProfile{name: strings.TrimSpace(name), status: strings.TrimSpace(status)})
	}
	if trimmed := strings.TrimSpace(document); strings.HasPrefix(trimmed, "[") {
		var array []map[string]any
		if err := json.Unmarshal([]byte(trimmed), &array); err == nil {
			for _, raw := range array {
				appendProfile(raw)
			}
			return profiles
		}
	}
	for _, line := range splitLines(document) {
		var raw map[string]any
		if err := json.Unmarshal([]byte(line), &raw); err != nil {
			continue
		}
		appendProfile(raw)
	}
	return profiles
}

// normalizeDockerArch maps an architecture onto the two families this framework
// names. A variant suffix (arm64/v8) is dropped before the lookup: the variant
// says which arm64 revision, not which family.
func normalizeDockerArch(value string) string {
	architecture, ok := canonicalDockerArchitecture(value)
	if !ok {
		return ""
	}
	return architecture
}

func canonicalDockerArchitecture(value string) (string, bool) {
	base := strings.ToLower(strings.TrimSpace(value))
	base, _, _ = strings.Cut(base, "/")
	switch base {
	case archARM64, archARM64Alias:
		return archARM64, true
	case archAMD64, archAMD64Alias:
		return archAMD64, true
	}
	switch base {
	case "armv8", "armv8l":
		return archARM64, true
	case "x64":
		return archAMD64, true
	}
	return "", false
}

func architectureOrError(daemon DockerDaemon) string {
	if daemon.ServerArch != "" {
		return daemon.ServerArch
	}
	return "nothing (" + firstNonEmpty(daemon.Error, "it did not answer") + ")"
}

func environMap(environment []string) map[string]string {
	if environment == nil {
		return nil
	}
	values := make(map[string]string, len(environment))
	for _, entry := range environment {
		name, value, found := strings.Cut(entry, "=")
		if !found {
			continue
		}
		values[name] = value
	}
	return values
}

func dockerFirstLine(text string) string {
	for _, line := range strings.Split(text, "\n") {
		if trimmed := strings.TrimSpace(line); trimmed != "" {
			return trimmed
		}
	}
	return ""
}

func errorText(err error) string {
	if err == nil {
		return ""
	}
	return err.Error()
}
