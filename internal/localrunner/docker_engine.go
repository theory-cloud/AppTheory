package localrunner

// The daemon's own identity and the engine's current usage.
//
// `local-harness-lane` v0.1 keys every reservation on the identifier the daemon
// reports for itself, never on the spelling of an endpoint: one engine is
// reachable through several spellings, and two lanes keying two spellings would
// each keep their own book. Both reads below go through the selected daemon, so a
// lane states nothing about the engine that the engine did not say.

import (
	"context"
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// EngineIDPattern is the shape of the identifier a daemon reports for itself. A
// Docker engine reports a hyphenated form such as
// 9d3c2a60-2f5e-4c8b-9a71-3f6d1e8b0c24; an address, a context name and a socket
// path are not identifiers.
var EngineIDPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9-]{11,63}$`)

// EngineInfo is what one daemon reported about itself.
type EngineInfo struct {
	// ID is the identifier the daemon reports for itself: the key every
	// reservation is written under.
	ID string
	// MemoryLimitBytes is the memory the engine says it has.
	MemoryLimitBytes int64
	// Architecture is the architecture the daemon reported.
	Architecture string
	// Endpoint is the endpoint this invocation reached the daemon through. It is
	// recorded beside the identifier for the log and is never a key.
	Endpoint string
}

// MemoryLimitSummary renders the limit for a log line.
func (info EngineInfo) MemoryLimitSummary() string {
	return fmt.Sprintf("engine=%s architecture=%s memoryLimit=%d bytes endpoint=%s",
		info.ID, info.Architecture, info.MemoryLimitBytes, info.Endpoint)
}

// EngineInfo asks the selected daemon for the identity it reports for itself, the
// memory it has and the architecture it serves.
func (d *Docker) EngineInfo(ctx context.Context) (EngineInfo, error) {
	stdout, stderr, err := d.exec(ctx, []string{"docker", "info", "--format", "{{.ID}}|{{.MemTotal}}|{{.Architecture}}"})
	if err != nil {
		return EngineInfo{}, fmt.Errorf("read the daemon's identity: %s", firstNonEmpty(dockerFirstLine(stderr), dockerFirstLine(stdout), err.Error()))
	}
	fields := strings.Split(strings.TrimSpace(stdout), "|")
	if len(fields) != 3 {
		return EngineInfo{}, fmt.Errorf("the daemon reported %q, which is not an identity, a memory limit and an architecture", dockerFirstLine(stdout))
	}
	id := strings.TrimSpace(fields[0])
	if !EngineIDPattern.MatchString(id) {
		return EngineInfo{}, fmt.Errorf("the daemon reported the identity %q, which is not the identifier it reports for itself: an endpoint, a context name or a socket path is never a key", id)
	}
	limit, parseErr := strconv.ParseInt(strings.TrimSpace(fields[1]), 10, 64)
	if parseErr != nil || limit <= 0 {
		return EngineInfo{}, fmt.Errorf("the daemon reported the memory limit %q, which is not a positive number of bytes", strings.TrimSpace(fields[1]))
	}
	architecture, ok := canonicalDockerArchitecture(strings.TrimSpace(fields[2]))
	if !ok {
		return EngineInfo{}, fmt.Errorf("the daemon reported the architecture %q, which this harness does not name", strings.TrimSpace(fields[2]))
	}
	endpoint := ""
	if environment, envErr := d.environment(ctx); envErr == nil {
		for _, entry := range environment {
			if name, value, found := strings.Cut(entry, "="); found && name == "DOCKER_HOST" {
				endpoint = value
			}
		}
	}
	return EngineInfo{ID: id, MemoryLimitBytes: limit, Architecture: architecture, Endpoint: endpoint}, nil
}

// engineIdentitySeam is the daemon read every caller in this package performs
// through EngineIdentity. It exists so this package's tests need no daemon; no flag,
// environment variable or argument reaches it, and the shipped read is the daemon's
// own answer.
var engineIdentitySeam = func(ctx context.Context, dockerHost, arch string) (EngineInfo, error) {
	return NewDocker(DockerSelection{FlagHost: dockerHost, RequiredArch: arch}).EngineInfo(ctx)
}

// EngineIdentity asks the selected daemon for its own identity. It is the one read
// a lane makes to key its book and to compare before each command it runs.
func EngineIdentity(ctx context.Context, dockerHost, arch string) (EngineInfo, error) {
	return engineIdentitySeam(ctx, dockerHost, arch)
}

// containerUsageNoReading is how the engine renders a container it has not sampled
// yet: Docker prints `--` for a container whose cgroup it has not read, which is a
// container that has only just started.
const containerUsageNoReading = "--"

const (
	// containerUsageAttempts bounds how many samples one read takes while a
	// container the engine has not sampled yet is waited for.
	containerUsageAttempts = 4
	// containerUsagePause is how long one read waits between samples.
	containerUsagePause = 250 * time.Millisecond
)

// ContainerMemoryUsage reads the memory the engine's running containers are using
// now, through the Docker API alone.
//
// The figure is the sum of each container's own memory usage as the engine reports
// it, with the page cache the engine counts as reclaimable left out of the sum
// where the engine breaks it out. This is the candidate the lane contract names,
// and it is the honest one: a process that never went through the runner is
// counted by current usage only when it is already running.
//
// A container that has only just started is listed before the engine has sampled
// its cgroup, and its usage is rendered `--` until it has. The absence of a reading
// is not a reading the runner can add, and it is not a number it may guess at
// either: the sample is taken again, a bounded number of times, and a container the
// engine still reports nothing for is refused rather than counted as free.
func (d *Docker) ContainerMemoryUsage(ctx context.Context) (int64, error) {
	waiting := ""
	for attempt := 0; attempt < containerUsageAttempts; attempt++ {
		total, unsampled, err := d.containerMemoryUsageSample(ctx)
		if err != nil {
			return 0, err
		}
		if unsampled == "" {
			return total, nil
		}
		waiting = unsampled
		if attempt+1 == containerUsageAttempts {
			break
		}
		if err := waitForContainerUsage(ctx, containerUsagePause); err != nil {
			return 0, err
		}
	}
	return 0, fmt.Errorf("the engine reported no memory reading for container %s after %d samples: a container it has not sampled yet is waited for, never counted as free", waiting, containerUsageAttempts)
}

// containerMemoryUsageSample reads one sample, and reports the first container the
// engine had no reading for, if any.
func (d *Docker) containerMemoryUsageSample(ctx context.Context) (int64, string, error) {
	stdout, stderr, err := d.exec(ctx, []string{
		"docker", "stats", "--no-stream", "--format", "{{.ID}}|{{.MemUsage}}",
	})
	if err != nil {
		return 0, "", fmt.Errorf("read the engine's current memory usage: %s", firstNonEmpty(dockerFirstLine(stderr), dockerFirstLine(stdout), err.Error()))
	}
	total := int64(0)
	unsampled := ""
	for _, line := range splitLines(stdout) {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		id, usage, found := strings.Cut(line, "|")
		if !found {
			return 0, "", fmt.Errorf("the engine reported the usage line %q, which carries no separated usage field", line)
		}
		// "12.34MiB / 7.65GiB" - the first value is the container's own usage.
		used, _, _ := strings.Cut(strings.TrimSpace(usage), "/")
		used = strings.TrimSpace(used)
		if used == containerUsageNoReading {
			if unsampled == "" {
				unsampled = strings.TrimSpace(id)
			}
			continue
		}
		bytes, parseErr := parseDockerMemory(used)
		if parseErr != nil {
			return 0, "", fmt.Errorf("read the engine's reported usage %q: %w", used, parseErr)
		}
		total += bytes
	}
	return total, unsampled, nil
}

// waitForContainerUsage waits one pause before the next sample, or stops when the
// command that asked for the reading is done.
func waitForContainerUsage(ctx context.Context, pause time.Duration) error {
	timer := time.NewTimer(pause)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return fmt.Errorf("wait for a memory reading: %w", ctx.Err())
	case <-timer.C:
		return nil
	}
}

// parseDockerMemory converts one Docker memory rendering ("0B", "512KiB",
// "12.34MiB", "1.5GiB") into bytes.
func parseDockerMemory(value string) (int64, error) {
	value = strings.TrimSpace(value)
	if value == "" {
		return 0, fmt.Errorf("no value")
	}
	units := []struct {
		suffix string
		scale  float64
	}{
		{"GiB", 1024 * 1024 * 1024},
		{"MiB", 1024 * 1024},
		{"KiB", 1024},
		{"TiB", 1024 * 1024 * 1024 * 1024},
		{"GB", 1000 * 1000 * 1000},
		{"MB", 1000 * 1000},
		{"kB", 1000},
		{"B", 1},
	}
	for _, unit := range units {
		if !strings.HasSuffix(value, unit.suffix) {
			continue
		}
		number := strings.TrimSpace(strings.TrimSuffix(value, unit.suffix))
		parsed, err := strconv.ParseFloat(number, 64)
		if err != nil {
			return 0, fmt.Errorf("%q is not a number", number)
		}
		return int64(parsed * unit.scale), nil
	}
	return 0, fmt.Errorf("%q carries no unit this harness names", value)
}

// RemoveContainerByID removes one container by identifier, force included: the
// teardown removes a container that may still be running, so `docker rm -f` is what
// makes it complete rather than refuse. The force reaches the container this
// runner started and nothing else.
func (d *Docker) RemoveContainerByID(ctx context.Context, id string) error {
	if _, stderr, err := d.exec(ctx, []string{"docker", "rm", "-f", id}); err != nil {
		return fmt.Errorf("remove container %s: %s", id, firstNonEmpty(dockerFirstLine(stderr), err.Error()))
	}
	return nil
}

// RemoveNetworkByID removes one network by identifier.
func (d *Docker) RemoveNetworkByID(ctx context.Context, id string) error {
	if _, stderr, err := d.exec(ctx, []string{"docker", "network", "rm", id}); err != nil {
		return fmt.Errorf("remove network %s: %s", id, firstNonEmpty(dockerFirstLine(stderr), err.Error()))
	}
	return nil
}
