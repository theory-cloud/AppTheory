package localrunner

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Docker talks to the Docker CLI. The local runner never uses the SDK: every
// container, network and port operation is an explicit CLI call with a name and
// label the runner owns.
//
// Every one of those calls is pinned to the daemon one selection named
// (dockerprofile.go). The client resolves that selection once, on its first
// command, and each child process then runs with the selected endpoint as
// DOCKER_HOST and the caller's other selectors removed, so no call can reach
// whichever docker context the host happens to have active.
type Docker struct {
	// exec runs one docker CLI command. It is a field because it is the process
	// boundary a test replaces; production leaves it at (*Docker).run.
	exec func(ctx context.Context, argv []string) (string, string, error)
	// resolve runs the one selection this client is pinned to, and env is what
	// it returned. A client a test built directly leaves resolve nil: it
	// replaces exec and starts no process.
	resolve func(ctx context.Context) ([]string, error)
	once    sync.Once
	env     []string
	envErr  error
}

// NewDocker returns a Docker client pinned to the daemon the caller's selection
// names.
func NewDocker(selection DockerSelection) *Docker {
	docker := &Docker{resolve: selectionResolver(selection)}
	docker.exec = docker.run
	return docker
}

// selectionResolver resolves a selection once and renders the environment every
// docker child process runs with. It is the one place a run says which daemon it
// used: the run's log names the endpoint, the architecture that endpoint
// reported and how it was chosen.
func selectionResolver(selection DockerSelection) func(ctx context.Context) ([]string, error) {
	return func(ctx context.Context) ([]string, error) {
		profile, err := SelectDockerDaemon(ctx, selection)
		if err != nil {
			return nil, err
		}
		if selection.Log != nil {
			// The selection line is progress, not a result: a log writer that
			// fails cannot change which daemon this run uses.
			_, _ = fmt.Fprintf(selection.Log, "local-run: docker daemon %s\n", profile.Summary()) //nolint:errcheck // progress logging
		}
		base := selection.Environ
		if base == nil {
			base = os.Environ()
		}
		return profile.CommandEnvironment(base), nil
	}
}

// environment resolves the selection once and returns the environment every
// docker child process this client starts runs with.
func (d *Docker) environment(ctx context.Context) ([]string, error) {
	if d.resolve == nil {
		return nil, nil
	}
	d.once.Do(func() { d.env, d.envErr = d.resolve(ctx) })
	return d.env, d.envErr
}

// newCommand is the only place this type builds a docker child process, so no
// docker CLI call can escape the selection: the process always carries the
// selected daemon's environment.
func (d *Docker) newCommand(ctx context.Context, argv []string) (*exec.Cmd, error) {
	environment, err := d.environment(ctx)
	if err != nil {
		return nil, err
	}
	command := exec.CommandContext(ctx, argv[0], argv[1:]...) //nolint:gosec // argv is built from fixed docker subcommands and runner-owned names
	if environment != nil {
		command.Env = environment
	}
	return command, nil
}

// run executes one docker CLI command and collects its output.
func (d *Docker) run(ctx context.Context, argv []string) (string, string, error) {
	command, err := d.newCommand(ctx, argv)
	if err != nil {
		return "", "", err
	}
	return runAndCollect(command)
}

// runAndCollect runs one prepared command and keeps its stdout and stderr.
func runAndCollect(command *exec.Cmd) (string, string, error) {
	var stdout, stderr strings.Builder
	command.Stdout = &stdout
	command.Stderr = &stderr
	err := command.Run()
	return stdout.String(), stderr.String(), err
}

// Available verifies the Docker daemon answers.
func (d *Docker) Available(ctx context.Context) error {
	stdout, stderr, err := d.exec(ctx, []string{"docker", "version", "--format", "{{.Server.Arch}}"})
	if err != nil {
		return fmt.Errorf("docker daemon is not available: %s", firstNonEmpty(stderr, stdout, err.Error()))
	}
	if strings.TrimSpace(stdout) == "" {
		return fmt.Errorf("docker daemon returned no server architecture")
	}
	return nil
}

// ServerArch returns the Docker server architecture (arm64 or amd64).
func (d *Docker) ServerArch(ctx context.Context) (string, error) {
	stdout, stderr, err := d.exec(ctx, []string{"docker", "version", "--format", "{{.Server.Arch}}"})
	if err != nil {
		return "", fmt.Errorf("read docker server architecture: %s", firstNonEmpty(stderr, stdout, err.Error()))
	}
	switch arch := strings.TrimSpace(strings.ToLower(stdout)); arch {
	case archARM64, archARM64Alias:
		return archARM64, nil
	case archAMD64, archAMD64Alias:
		return archAMD64, nil
	default:
		return "", fmt.Errorf("unsupported docker server architecture %q", arch)
	}
}

// CreateNetwork creates the run's private network.
//
// The network is a plain bridge, deliberately, and row 89 of the R2 residual
// analysis is dispositioned as a measured limit rather than a fix: a container's
// egress is denied only by the DNS sinkhole every container carries
// (ContainerOptions.Network adds --dns ClosedDNSServer), not by the network.
//
// Network-level denial is expressible - `--internal` drops the default route and
// stops a literal-address connection - but it also stops the two paths the
// runner itself depends on: a container on an internal network keeps only the
// on-link subnet route, so it cannot reach `host.docker.internal` (measured from
// this runner's own harness: HTTP 000 against a host listener, with the route
// table showing `172.18.0.0/16 dev eth0 ... scope link` and no default route),
// and Docker creates no port publishing for an internal network (measured:
// `docker port` reports `no public port` for a container that asked for one).
// The runner's control fronts are reached at `host.docker.internal`, and its
// emulators are reached through published loopback ports, so an internal run
// network would refuse every local invocation on Docker Desktop and Colima -
// the supported developer path. Disabling the bridge driver's masquerade instead
// keeps the default route but blocks `host.docker.internal` too (measured: 000),
// because reaching the VM's host-gateway address needs that NAT.
//
// A host-daemon Linux deployment could use the internal form (its gateway is
// host-owned, so the runner's listeners are on-link), but that path would be a
// second behavior selected by an environment probe, exercised by no gate here,
// and it needs a second network for the emulators' published ports. It is
// reported as the remaining work on this row rather than smuggled in.
func (d *Docker) CreateNetwork(ctx context.Context, name string, labels map[string]string) error {
	argv := make([]string, 0, 5+2*len(labels))
	argv = append(argv, "docker", "network", "create", "--driver", "bridge")
	for _, label := range sortedLabels(labels) {
		argv = append(argv, "--label", label)
	}
	argv = append(argv, name)
	_, stderr, err := d.exec(ctx, argv)
	if err != nil {
		return fmt.Errorf("create docker network %s: %s", name, firstNonEmpty(stderr, err.Error()))
	}
	return nil
}

// NetworkExists reports whether a network with exactly this name exists. A
// co-resident run attaches to a shared network another run created instead of
// failing on a duplicate create.
func (d *Docker) NetworkExists(ctx context.Context, name string) (bool, error) {
	stdout, stderr, err := d.exec(ctx, []string{
		"docker", "network", "ls", "--filter", "name=" + name, "--format", "{{.Name}}",
	})
	if err != nil {
		return false, fmt.Errorf("list docker networks: %s", firstNonEmpty(stderr, err.Error()))
	}
	for _, line := range strings.Split(stdout, "\n") {
		if strings.TrimSpace(line) == name {
			return true, nil
		}
	}
	return false, nil
}

// RemoveNetwork removes a network the runner created. A missing network is not
// an error: cleanup runs after failures too. Any other refusal is reported,
// because the teardown's caller says what still holds the network.
func (d *Docker) RemoveNetwork(ctx context.Context, name string) error {
	stdout, stderr, err := d.exec(ctx, []string{"docker", "network", "rm", name})
	if err == nil {
		return nil
	}
	message := firstNonEmpty(stderr, stdout, err.Error())
	if missingResource(message, "network") {
		return nil
	}
	return fmt.Errorf("remove network %s: %s", name, message)
}

// ContainerOptions describes one function or probe container.
type ContainerOptions struct {
	Name    string
	Network string
	// Aliases are additional network names, so an emulator can answer on its
	// service name while the container keeps the run's unique name.
	Aliases    []string
	Image      string
	Command    []string
	Entrypoint string
	Env        map[string]string
	AddHosts   []string
	MemoryMB   int
	Mounts     []string
	Publish    int
	// PublishPorts publishes additional container ports on a random loopback
	// port, the same shape as Publish. The mail sink needs both its SMTP and
	// HTTP ports.
	PublishPorts []int
	Labels       map[string]string
	// Detach starts the container in the background (function containers).
	Detach bool
}

// ContainerArgv is the exact docker run argv for options, sorted so a test can
// pin what the runner asks Docker to do.
func ContainerArgv(options ContainerOptions) []string {
	argv := []string{"docker", "run"}
	if options.Detach {
		argv = append(argv, "-d")
	} else {
		argv = append(argv, "--rm")
	}
	if options.Name != "" {
		argv = append(argv, "--name", options.Name)
	}
	for _, label := range sortedLabels(options.Labels) {
		argv = append(argv, "--label", label)
	}
	if options.Network != "" {
		argv = append(argv, "--network", options.Network, "--dns", ClosedDNSServer)
	}
	for _, alias := range options.Aliases {
		argv = append(argv, "--network-alias", alias)
	}
	for _, host := range options.AddHosts {
		argv = append(argv, "--add-host", host)
	}
	if options.Publish > 0 {
		argv = append(argv, "-p", fmt.Sprintf("127.0.0.1::%d", options.Publish))
	}
	for _, port := range options.PublishPorts {
		if port > 0 {
			argv = append(argv, "-p", fmt.Sprintf("127.0.0.1::%d", port))
		}
	}
	if options.MemoryMB > 0 {
		argv = append(argv, "--memory", fmt.Sprintf("%dm", options.MemoryMB))
	}
	if options.Entrypoint != "" {
		argv = append(argv, "--entrypoint", options.Entrypoint)
	}
	for _, mount := range options.Mounts {
		argv = append(argv, "-v", mount)
	}
	for _, key := range sortedKeys(options.Env) {
		argv = append(argv, "-e", key+"="+options.Env[key])
	}
	argv = append(argv, options.Image)
	argv = append(argv, options.Command...)
	return argv
}

// EnsureImage pulls a digest-pinned image when the local daemon does not have
// it. A digest reference is immutable, so an existing image is already the
// pinned content.
func (d *Docker) EnsureImage(ctx context.Context, image string) error {
	if _, _, err := d.exec(ctx, []string{"docker", "image", "inspect", "--format", "{{.Id}}", image}); err == nil {
		return nil
	}
	stdout, stderr, err := d.exec(ctx, []string{"docker", "pull", image})
	if err != nil {
		return fmt.Errorf("pull %s: %s", image, firstNonEmpty(stderr, stdout, err.Error()))
	}
	return nil
}

// StartContainer starts one container and returns its id.
func (d *Docker) StartContainer(ctx context.Context, options ContainerOptions) (string, error) {
	stdout, stderr, err := d.exec(ctx, ContainerArgv(options))
	if err != nil {
		return "", fmt.Errorf("start container %s: %s", options.Name, firstNonEmpty(stderr, err.Error()))
	}
	id := strings.TrimSpace(stdout)
	if id == "" {
		return "", fmt.Errorf("docker run %s returned no container id", options.Name)
	}
	return id, nil
}

// RunOnce runs one foreground container and returns its combined output. The
// probe uses it; function containers are detached instead.
func (d *Docker) RunOnce(ctx context.Context, options ContainerOptions) (string, error) {
	stdout, stderr, err := d.exec(ctx, ContainerArgv(options))
	if err != nil {
		return stdout + stderr, fmt.Errorf("run container %s: %s", options.Name, firstNonEmpty(stderr, stdout, err.Error()))
	}
	return stdout, nil
}

// Running reports whether a container is still running.
func (d *Docker) Running(ctx context.Context, name string) (bool, error) {
	stdout, stderr, err := d.exec(ctx, []string{
		"docker", "inspect", "--format", "{{.State.Running}}", name,
	})
	if err != nil {
		return false, fmt.Errorf("inspect container %s: %s", name, firstNonEmpty(stderr, err.Error()))
	}
	return strings.TrimSpace(stdout) == boolTrue, nil
}

// ExitCode returns a stopped container's exit code.
func (d *Docker) ExitCode(ctx context.Context, name string) (int, error) {
	stdout, stderr, err := d.exec(ctx, []string{
		"docker", "inspect", "--format", "{{.State.ExitCode}}", name,
	})
	if err != nil {
		return 0, fmt.Errorf("read exit code of %s: %s", name, firstNonEmpty(stderr, err.Error()))
	}
	code, parseErr := strconv.Atoi(strings.TrimSpace(stdout))
	if parseErr != nil {
		return 0, fmt.Errorf("container %s returned an unreadable exit code %q", name, strings.TrimSpace(stdout))
	}
	return code, nil
}

// PublishedPort returns the loopback host port Docker assigned to a container
// port, or zero while it is not published yet.
func (d *Docker) PublishedPort(ctx context.Context, name string, containerPort int) (int, error) {
	stdout, stderr, err := d.exec(ctx, []string{
		"docker", "port", name, strconv.Itoa(containerPort),
	})
	if err != nil {
		return 0, fmt.Errorf("read published port of %s: %s", name, firstNonEmpty(stderr, err.Error()))
	}
	for _, line := range strings.Split(stdout, "\n") {
		line = strings.TrimSpace(line)
		port, ok := strings.CutPrefix(line, "127.0.0.1:")
		if !ok {
			// The runner publishes on loopback only; anything else is not a
			// port the transport may use.
			continue
		}
		value, err := strconv.Atoi(port)
		if err != nil {
			continue
		}
		return value, nil
	}
	return 0, nil
}

// ContainerIP returns a container's address on a Docker network.
func (d *Docker) ContainerIP(ctx context.Context, name, network string) (string, error) {
	format := fmt.Sprintf("{{(index .NetworkSettings.Networks %q).IPAddress}}", network)
	stdout, stderr, err := d.exec(ctx, []string{"docker", "inspect", "--format", format, name})
	if err != nil {
		return "", fmt.Errorf("inspect container %s: %s", name, firstNonEmpty(stderr, err.Error()))
	}
	address := strings.TrimSpace(stdout)
	if address == "" {
		return "", fmt.Errorf("container %s has no address on network %s", name, network)
	}
	return address, nil
}

// NetworkGateway returns a network's IPAM gateway address: the address a
// container on that network reaches the host at when the host's loopback is
// not forwarded to it (the Linux bridge case).
func (d *Docker) NetworkGateway(ctx context.Context, name string) (string, error) {
	stdout, stderr, err := d.exec(ctx, []string{
		"docker", "network", "inspect", "--format", "{{range .IPAM.Config}}{{println .Gateway}}{{end}}", name,
	})
	if err != nil {
		return "", fmt.Errorf("inspect network %s: %s", name, firstNonEmpty(stderr, err.Error()))
	}
	for _, line := range strings.Split(stdout, "\n") {
		if address := strings.TrimSpace(line); address != "" {
			return address, nil
		}
	}
	return "", fmt.Errorf("network %s has no IPAM gateway", name)
}

// Logs returns a bounded tail of a container's output.
func (d *Docker) Logs(ctx context.Context, name string) string {
	stdout, stderr, _ := d.exec(ctx, []string{"docker", "logs", "--tail", "60", name}) //nolint:errcheck // logs are diagnostic
	return strings.TrimSpace(stdout + stderr)
}

// RemoveContainer force-removes one container. A container that is already gone
// is not an error: a teardown sweeps the same names more than once, and the
// removal that arrives before the daemon finished creating the container is
// expected. Every other refusal is reported, so a container that survives is
// never mistaken for one that was removed.
func (d *Docker) RemoveContainer(ctx context.Context, name string) error {
	stdout, stderr, err := d.exec(ctx, []string{"docker", "rm", "-f", name})
	if err == nil {
		return nil
	}
	message := firstNonEmpty(stderr, stdout, err.Error())
	if missingResource(message, "container") {
		return nil
	}
	return fmt.Errorf("remove container %s: %s", name, message)
}

// missingResource reports whether Docker's answer says the named object does not
// exist, which a teardown treats as the object being gone rather than as a
// failure.
func missingResource(message, kind string) bool {
	lowered := strings.ToLower(message)
	if strings.Contains(lowered, "no such "+kind) || strings.Contains(lowered, kind+" not found") {
		return true
	}
	// Docker names the object between the kind and the verdict - "network
	// r7-example-net not found" - which is the answer a run's own teardown reads when
	// another invocation removed the object first. `down` is exactly that invocation:
	// it removes a run's network while the run is still alive, and the run's stop must
	// report it gone rather than failed.
	return strings.Contains(lowered, kind+" ") && strings.HasSuffix(lowered, " not found")
}

// ListContainers returns container ids carrying a label.
func (d *Docker) ListContainers(ctx context.Context, label string) ([]string, error) {
	stdout, stderr, err := d.exec(ctx, []string{"docker", "ps", "-aq", "--filter", "label=" + label})
	if err != nil {
		return nil, fmt.Errorf("list containers with label %s: %s", label, firstNonEmpty(stderr, err.Error()))
	}
	return splitLines(stdout), nil
}

// RunObject is one Docker object that carries an application's label, with the run
// and lane labels the same object carries.
//
// It is what tells one run of an application apart from another: every object a run
// creates carries `apptheory.local.run` with the run's own identifier, and in a lane
// the lane's marker as well (`apptheory.local.lane`), so a listing that reads those
// two values answers "which runs are on this engine" without a second request per
// object.
type RunObject struct {
	// ID is what the removal takes: a container id, or a network id.
	ID string
	// Run is the value of the run label, empty when the object carries none.
	Run string
	// Lane is the value of the lane label, empty when the run is not in a lane.
	Lane string
}

// runObjectFormat is the daemon's own template for one line per object: the id,
// then the run and lane labels. The tab is the separator because neither a label
// value nor an identifier can contain one.
const runObjectFormat = `{{.ID}}` + "\t" + `{{.Label "` + labelRun + `"}}` + "\t" + `{{.Label "` + labelLane + `"}}`

// ListRunContainers returns every container carrying a label, with the run and lane
// labels each one carries.
func (d *Docker) ListRunContainers(ctx context.Context, label string) ([]RunObject, error) {
	stdout, stderr, err := d.exec(ctx, []string{"docker", "ps", "-a", "--filter", "label=" + label, "--format", runObjectFormat})
	if err != nil {
		return nil, fmt.Errorf("list containers with label %s: %s", label, firstNonEmpty(stderr, err.Error()))
	}
	return parseRunObjects(stdout), nil
}

// ListRunNetworks returns every network carrying a label, with the run and lane
// labels each one carries.
func (d *Docker) ListRunNetworks(ctx context.Context, label string) ([]RunObject, error) {
	stdout, stderr, err := d.exec(ctx, []string{"docker", "network", "ls", "--filter", "label=" + label, "--format", runObjectFormat})
	if err != nil {
		return nil, fmt.Errorf("list networks with label %s: %s", label, firstNonEmpty(stderr, err.Error()))
	}
	return parseRunObjects(stdout), nil
}

// parseRunObjects reads one RunObject per line.
//
// A line the template did not produce (no tab at all) is read as an object whose
// labels are unknown, so a caller that must not guess sees an empty run instead of
// a wrong one.
func parseRunObjects(stdout string) []RunObject {
	lines := splitLines(stdout)
	objects := make([]RunObject, 0, len(lines))
	for _, line := range lines {
		if line == "" {
			continue
		}
		id, rest, found := strings.Cut(line, "\t")
		if !found {
			objects = append(objects, RunObject{ID: strings.TrimSpace(line)})
			continue
		}
		run, lane, _ := strings.Cut(rest, "\t")
		objects = append(objects, RunObject{ID: strings.TrimSpace(id), Run: strings.TrimSpace(run), Lane: strings.TrimSpace(lane)})
	}
	return objects
}

// ContainersOnNetwork returns the ids of the containers attached to a network, in
// every state.
//
// It is the one question a network's removal can be gated on. A stopped container
// holds its endpoint exactly as a running one does, so the listing asks for all of
// them; `docker network inspect` reports the endpoints by name only, which is not an
// identity this runner removes by.
func (d *Docker) ContainersOnNetwork(ctx context.Context, network string) ([]string, error) {
	stdout, stderr, err := d.exec(ctx, []string{"docker", "ps", "-aq", "--filter", "network=" + network})
	if err != nil {
		return nil, fmt.Errorf("list the containers on network %s: %s", network, firstNonEmpty(stderr, err.Error()))
	}
	return splitLines(stdout), nil
}

// ListContainersByLabels returns the container ids carrying every one of the labels.
func (d *Docker) ListContainersByLabels(ctx context.Context, labels []string) ([]string, error) {
	argv := make([]string, 0, 3+2*len(labels))
	argv = append(argv, "docker", "ps", "-aq")
	for _, label := range labels {
		argv = append(argv, "--filter", "label="+label)
	}
	stdout, stderr, err := d.exec(ctx, argv)
	if err != nil {
		return nil, fmt.Errorf("list containers with labels %s: %s", strings.Join(labels, ", "), firstNonEmpty(stderr, err.Error()))
	}
	return splitLines(stdout), nil
}

// ListNetworkIDsByLabels returns the network ids carrying every one of the labels.
func (d *Docker) ListNetworkIDsByLabels(ctx context.Context, labels []string) ([]string, error) {
	argv := make([]string, 0, 4+2*len(labels))
	argv = append(argv, "docker", "network", "ls", "-q")
	for _, label := range labels {
		argv = append(argv, "--filter", "label="+label)
	}
	stdout, stderr, err := d.exec(ctx, argv)
	if err != nil {
		return nil, fmt.Errorf("list networks with labels %s: %s", strings.Join(labels, ", "), firstNonEmpty(stderr, err.Error()))
	}
	return splitLines(stdout), nil
}

// ListNetworks returns network names carrying a label.
func (d *Docker) ListNetworks(ctx context.Context, label string) ([]string, error) {
	stdout, stderr, err := d.exec(ctx, []string{"docker", "network", "ls", "-q", "--filter", "label=" + label})
	if err != nil {
		return nil, fmt.Errorf("list networks with label %s: %s", label, firstNonEmpty(stderr, err.Error()))
	}
	return splitLines(stdout), nil
}

func sortedLabels(labels map[string]string) []string {
	out := make([]string, 0, len(labels))
	for key, value := range labels {
		out = append(out, key+"="+value)
	}
	sort.Strings(out)
	return out
}

func splitLines(value string) []string {
	var out []string
	for _, line := range strings.Split(value, "\n") {
		if trimmed := strings.TrimSpace(line); trimmed != "" {
			out = append(out, trimmed)
		}
	}
	return out
}

func firstNonEmpty(values ...string) string {
	for _, value := range values {
		if trimmed := strings.TrimSpace(value); trimmed != "" {
			return trimmed
		}
	}
	return ""
}

// FollowLogs streams a container's stdout and stderr until the context ends.
// Docker prefixes each line with an RFC3339 timestamp because the runner asks
// for --timestamps; the caller parses it. The command is killed with the
// context, so a stopped run leaves no follower behind.
func (d *Docker) FollowLogs(ctx context.Context, name string, since time.Time, onLine func(string)) error {
	command, err := d.newCommand(ctx, []string{
		"docker", "logs", "--follow", "--timestamps", "--since", since.UTC().Format(time.RFC3339Nano), name,
	})
	if err != nil {
		return fmt.Errorf("follow logs of %s: %w", name, err)
	}
	stdout, err := command.StdoutPipe()
	if err != nil {
		return fmt.Errorf("follow logs of %s: %w", name, err)
	}
	stderr, err := command.StderrPipe()
	if err != nil {
		return fmt.Errorf("follow logs of %s: %w", name, err)
	}
	if err := command.Start(); err != nil {
		return fmt.Errorf("start log follower for %s: %w", name, err)
	}
	var wait sync.WaitGroup
	scan := func(reader io.Reader) {
		defer wait.Done()
		scanner := bufio.NewScanner(reader)
		scanner.Buffer(make([]byte, 64*1024), 1<<20)
		for scanner.Scan() {
			onLine(scanner.Text())
		}
	}
	wait.Add(2)
	go scan(stdout)
	go scan(stderr)
	wait.Wait()
	if ctx.Err() != nil {
		return nil
	}
	return command.Wait()
}

// ImageBuildOptions describes one locally built container-image function.
type ImageBuildOptions struct {
	Tag        string
	Directory  string
	DockerFile string
	BuildArgs  map[string]string
	Target     string
	Platform   string
	Labels     map[string]string
}

// BuildImageArgv is the exact docker build argv for options, sorted so a test
// can pin what the runner asks Docker to do.
func BuildImageArgv(options ImageBuildOptions) []string {
	argv := []string{"docker", "build", "-t", options.Tag}
	for _, label := range sortedLabels(options.Labels) {
		argv = append(argv, "--label", label)
	}
	dockerFile := options.DockerFile
	if dockerFile != "" {
		if !filepath.IsAbs(dockerFile) {
			dockerFile = filepath.Join(options.Directory, dockerFile)
		}
		argv = append(argv, "-f", dockerFile)
	}
	if options.Target != "" {
		argv = append(argv, "--target", options.Target)
	}
	if options.Platform != "" {
		argv = append(argv, "--platform", options.Platform)
	}
	for _, argument := range sortedBuildArgs(options.BuildArgs) {
		argv = append(argv, "--build-arg", argument)
	}
	return append(argv, options.Directory)
}

// BuildImage builds one container image from the cloud assembly's Docker asset.
func (d *Docker) BuildImage(ctx context.Context, options ImageBuildOptions) error {
	stdout, stderr, err := d.exec(ctx, BuildImageArgv(options))
	if err != nil {
		return fmt.Errorf("docker build %s: %s", options.Tag, firstNonEmpty(stderr, stdout, err.Error()))
	}
	return nil
}

// ImageEnv reads the environment the image itself declares, so the layer
// paths can be prepended to the image's own PATH and LD_LIBRARY_PATH.
func (d *Docker) ImageEnv(ctx context.Context, image string) (map[string]string, error) {
	stdout, stderr, err := d.exec(ctx, []string{
		"docker", "image", "inspect", "--format", "{{range .Config.Env}}{{println .}}{{end}}", image,
	})
	if err != nil {
		return nil, fmt.Errorf("inspect image %s: %s", image, firstNonEmpty(stderr, err.Error()))
	}
	values := map[string]string{}
	for _, line := range splitLines(stdout) {
		name, value, found := strings.Cut(line, "=")
		if !found || strings.TrimSpace(name) == "" {
			continue
		}
		values[strings.TrimSpace(name)] = value
	}
	return values, nil
}

// ImageID resolves an image reference to the daemon's immutable id. A watch
// reload records it before a rebuild can move the tag, and a rollback starts
// the previous container from that id, so the tag's new target cannot leak into
// the restored container.
func (d *Docker) ImageID(ctx context.Context, image string) (string, error) {
	stdout, stderr, err := d.exec(ctx, []string{
		"docker", "image", "inspect", "--format", "{{.Id}}", image,
	})
	if err != nil {
		return "", fmt.Errorf("inspect image %s: %s", image, firstNonEmpty(stderr, err.Error()))
	}
	id := strings.TrimSpace(stdout)
	if id == "" {
		return "", fmt.Errorf("inspect image %s: docker returned no id", image)
	}
	return id, nil
}

// TagImage points tag at a source image id (or another tag). A watch rollback
// uses it to put back the tag a rebuild moved.
func (d *Docker) TagImage(ctx context.Context, source, tag string) error {
	stdout, stderr, err := d.exec(ctx, []string{"docker", "tag", source, tag})
	if err != nil {
		return fmt.Errorf("tag image %s as %s: %s", source, tag, firstNonEmpty(stderr, stdout, err.Error()))
	}
	return nil
}

// RemoveImage removes an image the run built. A missing image is not an error:
// cleanup runs after failures too.
func (d *Docker) RemoveImage(ctx context.Context, tag string) error {
	stdout, stderr, err := d.exec(ctx, []string{"docker", "image", "rm", "-f", tag})
	if err != nil {
		return fmt.Errorf("remove image %s: %s", tag, firstNonEmpty(stderr, stdout, err.Error()))
	}
	return nil
}

// ImageReferences is what still names or uses an image: the repo tags and repo
// digests that point at it and the containers (running or stopped) that run it.
type ImageReferences struct {
	RepoTags    []string
	RepoDigests []string
	Containers  []string
}

// ImageReferences reports the repo tags and repo digests that name an image and
// the containers that run it, so a cleanup can tell the dangling image a reload
// built from an image a foreign tag, a digest reference or a container still
// holds. Docker exposes no reference count; these are the references its
// removal rule consults (https://docs.docker.com/reference/cli/docker/image/rm/).
//
// A daemon using the containerd image store records one RepoDigest for each
// repository its RepoTags name: a fresh build with one tag reports
// "<tag repository>@sha256:<image id>", and moving the tag away removes the
// digest with it (observed on docker 29.5.2; two tags in one repository share
// one entry). A digest entry whose repository no tag on the image carries is
// therefore a reference that outlives the run, such as a foreign
// "repository@sha256:<digest>" pin with no tag of its own.
// removeDanglingImage is where that distinction is made.
func (d *Docker) ImageReferences(ctx context.Context, image string) (ImageReferences, error) {
	stdout, stderr, err := d.exec(ctx, []string{
		"docker", "image", "inspect", "--format", "{{json .RepoTags}} {{json .RepoDigests}}", image,
	})
	if err != nil {
		return ImageReferences{}, fmt.Errorf("inspect image %s: %s", image, firstNonEmpty(stderr, err.Error()))
	}
	references := ImageReferences{}
	decoder := json.NewDecoder(strings.NewReader(strings.TrimSpace(stdout)))
	if parseErr := decoder.Decode(&references.RepoTags); parseErr != nil {
		return ImageReferences{}, fmt.Errorf("inspect image %s: parse its repo tags: %w", image, parseErr)
	}
	if parseErr := decoder.Decode(&references.RepoDigests); parseErr != nil {
		return ImageReferences{}, fmt.Errorf("inspect image %s: parse its repo digests: %w", image, parseErr)
	}
	stdout, stderr, err = d.exec(ctx, []string{
		"docker", "ps", "-a", "--filter", "ancestor=" + image, "--format", "{{.ID}}",
	})
	if err != nil {
		return ImageReferences{}, fmt.Errorf("list the containers using image %s: %s", image, firstNonEmpty(stderr, err.Error()))
	}
	references.Containers = splitLines(stdout)
	return references, nil
}

// imageReferenceTagRepository returns the repository of a "repository:tag"
// reference. A digest reference ("repository@sha256:...") and a bare repository
// name report false: neither is a tag the run wrote.
func imageReferenceTagRepository(reference string) (string, bool) {
	if strings.Contains(reference, "@") {
		return "", false
	}
	index := strings.LastIndex(reference, ":")
	if index <= 0 || index < strings.LastIndex(reference, "/") {
		return "", false
	}
	return reference[:index], true
}

// imageTagReference names the reference docker records for a tag this run
// wrote. A repository with no tag defaults to :latest, and docker reports that
// form in RepoTags: a build with "-t run-fn-image" reports
// ["run-fn-image:latest"] (observed on docker 29.5.2). A cleanup compares an
// owned tag against this form rather than the bare name it passed to docker.
func imageTagReference(reference string) string {
	if reference == "" || strings.Contains(reference, "@") {
		return reference
	}
	if _, ok := imageReferenceTagRepository(reference); ok {
		return reference
	}
	return reference + ":latest"
}

// imageReferenceDigestRepository returns the repository of a
// "repository@sha256:..." reference. Anything else reports false, and the
// caller leaves the image in place rather than guess at a malformed reference.
func imageReferenceDigestRepository(reference string) (string, bool) {
	repository, digest, found := strings.Cut(reference, "@")
	if !found || repository == "" || !strings.HasPrefix(digest, "sha256:") {
		return "", false
	}
	return repository, true
}

// RemoveImageByID removes an image by its immutable id without forcing. Docker
// refuses while a container (running or stopped) references the image or while
// two or more repo tags name it, and untags the last tag and deletes the image
// when exactly one does. It never forces, so a refusal leaves every reference
// intact. https://docs.docker.com/reference/cli/docker/image/rm/
func (d *Docker) RemoveImageByID(ctx context.Context, image string) error {
	stdout, stderr, err := d.exec(ctx, []string{"docker", "image", "rm", image})
	if err != nil {
		return fmt.Errorf("remove image %s: %s", image, firstNonEmpty(stderr, stdout, err.Error()))
	}
	return nil
}

// ListImages lists the images carrying one label.
func (d *Docker) ListImages(ctx context.Context, label string) ([]string, error) {
	return d.ListImagesByLabels(ctx, []string{label})
}

// ListImagesByLabels lists the images carrying every one of the labels.
//
// An image's labels are read through the filter rather than through a format
// template: `docker image ls` prints no label columns, so the label set is the only
// way to ask whose image it is. Every image a run builds carries its run, app and
// lane labels, so the filter is the run's own identity and not a name prefix.
func (d *Docker) ListImagesByLabels(ctx context.Context, labels []string) ([]string, error) {
	argv := make([]string, 0, 4+2*len(labels))
	argv = append(argv, "docker", "image", "ls")
	for _, label := range labels {
		argv = append(argv, "--filter", "label="+label)
	}
	argv = append(argv, "--format", "{{.Repository}}:{{.Tag}}")
	stdout, stderr, err := d.exec(ctx, argv)
	if err != nil {
		return nil, fmt.Errorf("list docker images: %s", firstNonEmpty(stderr, err.Error()))
	}
	return splitLines(stdout), nil
}
