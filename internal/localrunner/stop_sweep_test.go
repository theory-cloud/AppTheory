package localrunner

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"
)

// stopSweepDocker is a Docker double that owns one run's containers and
// networks and can hold a `docker run` across the stop, the way a daemon that
// was already told to create a container completes the create after the
// client's context was canceled.
//
// The double models the sequence the Autheory harness caught (THE-3878):
//
//   - a start whose `docker run` has not answered yet is held; its container
//     does not exist in any listing while it is held;
//   - once the create completes, the container exists, is running, carries the
//     run's labels and is attached to the run's network, so the network cannot
//     be removed while it exists;
//   - a removal of a name whose container does not exist yet fails the way
//     Docker fails it ("No such container") instead of quietly succeeding.
//
// containersBeforeCreate says how many failures of that kind the sweep may
// issue before the daemon completes the create: one is what a daemon that
// accepted the create request does, because the sweep's first removal of a
// name it already tracks arrives before the container exists.
type stopSweepDocker struct {
	mu sync.Mutex

	containers map[string]string // container name -> the network it is attached to
	networks   map[string]bool
	foreign    map[string]string // containers and networks of another run
	foreignNet map[string]bool
	stuck      map[string]bool // containers Docker refuses to remove
	events     []string

	network string
	riePort int
	backend int

	// heldName is the container whose start is held across the stop. An empty
	// name holds no start.
	heldName string
	// containersBeforeCreate is how many removals of a container that does not
	// exist yet the daemon tolerates before it completes the held create.
	containersBeforeCreate int
	heldRemovals           int
	created                bool

	heldStarted chan struct{}
	heldOnce    sync.Once
	release     chan struct{}
	releaseOnce sync.Once
	completed   chan struct{}
	completeOne sync.Once
}

func newStopSweepDocker(riePort, backendPort int) *stopSweepDocker {
	return &stopSweepDocker{
		containers:             map[string]string{},
		networks:               map[string]bool{},
		foreign:                map[string]string{},
		foreignNet:             map[string]bool{},
		stuck:                  map[string]bool{},
		riePort:                riePort,
		backend:                backendPort,
		containersBeforeCreate: 1,
		heldStarted:            make(chan struct{}),
		release:                make(chan struct{}),
		completed:              make(chan struct{}),
	}
}

func (d *stopSweepDocker) docker() *Docker {
	return &Docker{exec: d.exec}
}

// completeCreate is the daemon finishing the create it accepted, whatever the
// client's context did in the meantime.
func (d *stopSweepDocker) completeCreate() {
	d.completeOne.Do(func() {
		d.mu.Lock()
		d.created = true
		if d.heldName != "" {
			d.containers[d.heldName] = d.network
			d.events = append(d.events, "create "+d.heldName)
		}
		d.mu.Unlock()
		close(d.completed)
		d.releaseOnce.Do(func() { close(d.release) })
	})
}

func (d *stopSweepDocker) exec(ctx context.Context, argv []string) (string, string, error) {
	if len(argv) < 2 {
		return "", "", nil
	}
	switch argv[1] {
	case "version":
		return "arm64\n", "", nil
	case "network":
		return d.networkCall(argv)
	case "run":
		return d.run(ctx, argv)
	case "inspect":
		if strings.Contains(strings.Join(argv, " "), "IPAddress") {
			return "172.18.0.2\n", "", nil
		}
		return "true\n", "", nil
	case "port":
		if len(argv) > 2 && strings.Contains(argv[2], "dynamodb") {
			return fmt.Sprintf("127.0.0.1:%d\n", d.backend), "", nil
		}
		return fmt.Sprintf("127.0.0.1:%d\n", d.riePort), "", nil
	case "logs":
		return "", "", nil
	case "ps":
		return d.list(), "", nil
	case "rm":
		return d.remove(argv)
	}
	return "", "", nil
}

func (d *stopSweepDocker) networkCall(argv []string) (string, string, error) {
	if len(argv) < 3 {
		return "", "", nil
	}
	name := argv[len(argv)-1]
	switch argv[2] {
	case "create":
		d.mu.Lock()
		d.networks[name] = true
		d.mu.Unlock()
		return "network-id\n", "", nil
	case "rm":
		d.mu.Lock()
		defer d.mu.Unlock()
		for container, attached := range d.containers {
			if attached == name {
				return "", fmt.Sprintf("Error response from daemon: error while removing network: network %s has active endpoints (container %s)", name, container),
					errors.New("exit status 1")
			}
		}
		for container, attached := range d.foreign {
			if attached == name {
				d.networks[name] = true
				return "", fmt.Sprintf("Error response from daemon: error while removing network: network %s has active endpoints (container %s)", name, container),
					errors.New("exit status 1")
			}
		}
		delete(d.networks, name)
		d.events = append(d.events, "network-rm "+name)
		return name + "\n", "", nil
	}
	return "", "", nil
}

func (d *stopSweepDocker) run(_ context.Context, argv []string) (string, string, error) {
	if hasArgument(argv, "--name", "preflight") {
		return `{"ok":true,"checks":{"credentials":"dummy static"}}`, "", nil
	}
	name := argumentValue(argv, "--name")
	if !containsArgument(argv, "-d") {
		return "", "", nil
	}
	d.mu.Lock()
	held := d.heldName != "" && name == d.heldName && !d.created
	if held {
		d.events = append(d.events, "run-held "+name)
		d.mu.Unlock()
		d.heldOnce.Do(func() { close(d.heldStarted) })
		// The daemon completes the create on its own schedule: the client's
		// context is not what decides it.
		<-d.release
		return "container-id\n", "", nil
	}
	d.containers[name] = d.network
	d.events = append(d.events, "create "+name)
	d.mu.Unlock()
	return "container-id\n", "", nil
}

func (d *stopSweepDocker) list() string {
	d.mu.Lock()
	defer d.mu.Unlock()
	names := make([]string, 0, len(d.containers))
	for name := range d.containers {
		names = append(names, name)
	}
	sort.Strings(names)
	return strings.Join(names, "\n")
}

func (d *stopSweepDocker) remove(argv []string) (string, string, error) {
	name := argv[len(argv)-1]
	if _, foreign := d.foreign[name]; foreign {
		d.mu.Lock()
		d.events = append(d.events, "rm-foreign "+name)
		d.mu.Unlock()
		return "", "Error response from daemon: refusal: " + name + " belongs to another run", errors.New("exit status 1")
	}
	d.mu.Lock()
	if d.stuck[name] {
		d.events = append(d.events, "rm-refused "+name)
		d.mu.Unlock()
		return "", "Error response from daemon: removal of container " + name + " is already in progress", errors.New("exit status 1")
	}
	if _, exists := d.containers[name]; !exists {
		d.events = append(d.events, "rm-missing "+name)
		trigger := false
		if d.heldName != "" && name == d.heldName && !d.created {
			d.heldRemovals++
			if d.heldRemovals >= d.containersBeforeCreate {
				trigger = true
			}
		}
		d.mu.Unlock()
		if trigger {
			d.completeCreate()
		}
		return "", "Error response from daemon: No such container: " + name, errors.New("exit status 1")
	}
	delete(d.containers, name)
	d.events = append(d.events, "rm "+name)
	d.mu.Unlock()
	return name + "\n", "", nil
}

// leftovers reports the run's own containers and networks that still exist.
func (d *stopSweepDocker) leftovers() (containers, networks []string) {
	d.mu.Lock()
	defer d.mu.Unlock()
	for name := range d.containers {
		containers = append(containers, name)
	}
	for name := range d.networks {
		networks = append(networks, name)
	}
	sort.Strings(containers)
	sort.Strings(networks)
	return containers, networks
}

// foreignLeft reports the other run's containers and networks that still exist.
func (d *stopSweepDocker) foreignLeft() (containers, networks []string) {
	d.mu.Lock()
	defer d.mu.Unlock()
	for name := range d.foreign {
		containers = append(containers, name)
	}
	for name := range d.foreignNet {
		networks = append(networks, name)
	}
	sort.Strings(containers)
	sort.Strings(networks)
	return containers, networks
}

func (d *stopSweepDocker) eventLog() []string {
	d.mu.Lock()
	defer d.mu.Unlock()
	return append([]string(nil), d.events...)
}

func (d *stopSweepDocker) count(event string) int {
	d.mu.Lock()
	defer d.mu.Unlock()
	total := 0
	for _, recorded := range d.events {
		if recorded == event {
			total++
		}
	}
	return total
}

// firstIndexOfEvent returns the position of the first event equal to want, or -1.
func (d *stopSweepDocker) firstIndexOfEvent(want string) int {
	for index, recorded := range d.eventLog() {
		if recorded == want {
			return index
		}
	}
	return -1
}

// lastIndexOfEvent returns the position of the last event equal to want, or -1.
func (d *stopSweepDocker) lastIndexOfEvent(want string) int {
	last := -1
	for index, recorded := range d.eventLog() {
		if recorded == want {
			last = index
		}
	}
	return last
}

// wantCleanupWaitLine is the line this file's double waits to see: the teardown
// announcing that it waits for the starts a stop interrupted. The test states
// the line it expects rather than reusing the runner's own constant, so the
// expectation stays an expectation.
const wantCleanupWaitLine = "cleanup: waiting for "

// observeWaitMarker closes the returned channel once the run's log carries
// wantCleanupWaitLine.
func observeWaitMarker(log *syncBuffer, completed <-chan struct{}) <-chan struct{} {
	seen := make(chan struct{})
	var once sync.Once
	go func() {
		deadline := time.Now().Add(30 * time.Second)
		for {
			if strings.Contains(log.String(), wantCleanupWaitLine) {
				once.Do(func() { close(seen) })
				return
			}
			select {
			case <-completed:
				return
			case <-time.After(2 * time.Millisecond):
			}
			if time.Now().After(deadline) {
				return
			}
		}
	}()
	return seen
}

// waitForTheCreateToLand unblocks the held start: the daemon completes the
// create either on its own (a sweep removed a container that did not exist yet)
// or when the teardown announces that it waits for the interrupted start.
func waitForTheCreateToLand(t *testing.T, docker *stopSweepDocker, waitMarker <-chan struct{}) {
	t.Helper()
	select {
	case <-docker.completed:
	case <-waitMarker:
		docker.completeCreate()
	case <-time.After(30 * time.Second):
		t.Fatalf("the held start never completed; events: %v", docker.eventLog())
	}
	select {
	case <-docker.completed:
	case <-time.After(30 * time.Second):
		t.Fatal("the daemon never completed the held create")
	}
}

// lateFunctionAsset writes one Node.js handler into a directory Docker would
// share and returns it.
func lateFunctionAsset(t *testing.T) string {
	t.Helper()
	dir := testSharedDir(t)
	if err := os.WriteFile(filepath.Join(dir, "index.js"), []byte("exports.handler = async () => ({statusCode:200});"), 0o600); err != nil {
		t.Fatalf("write the function asset: %v", err)
	}
	return dir
}

// readyRun starts one run against the double and waits for its ready marker.
func readyRun(t *testing.T, runner *Runner) (context.CancelFunc, <-chan error) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- runner.Run(ctx) }()
	waitForRunnerReady(t, runner, done)
	return cancel, done
}

func assertRunLeftNothing(t *testing.T, docker *stopSweepDocker) {
	t.Helper()
	containers, networks := docker.leftovers()
	if len(containers) > 0 || len(networks) > 0 {
		t.Fatalf("the stop left containers %v and networks %v behind; events: %v", containers, networks, docker.eventLog())
	}
}

func TestStopRemovesTheContainerAnInterruptedStartCreated(t *testing.T) {
	base := testBase(t)
	asset := lateFunctionAsset(t)
	runner := newTestRunner(t, base)
	rie := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
		writer.WriteHeader(http.StatusNotFound)
	}))
	defer rie.Close()
	docker := newStopSweepDocker(serverPort(t, rie.URL), serverPort(t, newBackendStub(t).URL))
	runner.docker = docker.docker()
	runner.options.RIEMode = true

	late := FunctionSpec{LogicalID: "Late", Runtime: "nodejs24.x", Handler: "index.handler", AssetDir: asset, MemoryMB: 128, Timeout: 3}
	lateName := runner.containerName(late.LogicalID)
	docker.network = runner.network
	docker.networks[runner.network] = true
	docker.heldName = lateName

	cancel, done := readyRun(t, runner)
	waitMarker := observeWaitMarker(mustSyncBuffer(t, runner.options.Stdout), docker.completed)

	// The run starts one more function; the stop lands while its `docker run`
	// is still with the daemon.
	started := make(chan error, 1)
	go func() { started <- runner.startFunction(context.Background(), late, "image") }()
	select {
	case <-docker.heldStarted:
	case err := <-started:
		t.Fatalf("the start returned before the daemon held it: %v", err)
	case <-time.After(30 * time.Second):
		t.Fatalf("the held start was never reached; events: %v", docker.eventLog())
	}

	cancel()
	waitForTheCreateToLand(t, docker, waitMarker)
	if err := waitForRunEnd(t, done, 30*time.Second); err != nil {
		t.Fatalf("run: %v\n%s", err, mustSyncBuffer(t, runner.options.Stdout).String())
	}
	<-started

	assertRunLeftNothing(t, docker)
	if created := docker.count("create " + lateName); created != 1 {
		t.Fatalf("the daemon must have created %s once, not %d times; events: %v", lateName, created, docker.eventLog())
	}
	if removed := docker.count("rm " + lateName); removed != 1 {
		t.Fatalf("the teardown must remove %s once, not %d times; events: %v", lateName, removed, docker.eventLog())
	}
	logText := mustSyncBuffer(t, runner.options.Stdout).String()
	if !strings.Contains(logText, wantCleanupWaitLine) {
		t.Fatalf("the teardown did not wait for the interrupted start:\n%s", logText)
	}
}

func TestStopRemovesBothContainersOfAnInterruptedReset(t *testing.T) {
	base := testBase(t)
	runner := newTestRunner(t, base)
	rie := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
		writer.WriteHeader(http.StatusNotFound)
	}))
	defer rie.Close()
	docker := newStopSweepDocker(serverPort(t, rie.URL), serverPort(t, newBackendStub(t).URL))
	runner.docker = docker.docker()
	runner.options.RIEMode = true
	docker.network = runner.network
	docker.networks[runner.network] = true

	cancel, done := readyRun(t, runner)
	waitMarker := observeWaitMarker(mustSyncBuffer(t, runner.options.Stdout), docker.completed)

	process := runner.invokers["Fn"]
	if process == nil {
		t.Fatalf("the run served no Fn container; events: %v", docker.eventLog())
	}
	old := process.Container
	docker.heldName = old

	// A reset is a start: the old container is removed and the replacement is
	// told to start. The invocation path replaces the environment with a
	// context detached from the run's (context.WithoutCancel), so the stop
	// cannot cancel it.
	resetCtx := context.WithoutCancel(context.Background())
	reset := make(chan error, 1)
	go func() { reset <- runner.resetFunction(resetCtx, process) }()
	select {
	case <-docker.heldStarted:
	case err := <-reset:
		t.Fatalf("the replacement returned before the daemon held it: %v", err)
	case <-time.After(30 * time.Second):
		t.Fatalf("the replacement start was never reached; events: %v", docker.eventLog())
	}

	cancel()
	waitForTheCreateToLand(t, docker, waitMarker)
	if err := waitForRunEnd(t, done, 30*time.Second); err != nil {
		t.Fatalf("run: %v\n%s", err, mustSyncBuffer(t, runner.options.Stdout).String())
	}
	<-reset

	assertRunLeftNothing(t, docker)
	if removed := docker.count("rm " + old); removed != 2 {
		t.Fatalf("the old and the new container must both be removed, not %d of them; events: %v", removed, docker.eventLog())
	}
	oldRemoval := docker.firstIndexOfEvent("rm " + old)
	replacement := docker.lastIndexOfEvent("create " + old)
	sweptReplacement := docker.lastIndexOfEvent("rm " + old)
	if oldRemoval < 0 || replacement < 0 || sweptReplacement < 0 {
		t.Fatalf("the reset must remove the old container, create the replacement and have it swept; events: %v", docker.eventLog())
	}
	if oldRemoval > replacement {
		t.Fatalf("the old container must be removed before the replacement is created; events: %v", docker.eventLog())
	}
	if replacement > sweptReplacement {
		t.Fatalf("the replacement created after the stop was never removed; events: %v", docker.eventLog())
	}
}

func TestStopLeavesAContainerWithoutTheRunLabelAlone(t *testing.T) {
	base := testBase(t)
	runner := newTestRunner(t, base)
	rie := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
		writer.WriteHeader(http.StatusNotFound)
	}))
	defer rie.Close()
	docker := newStopSweepDocker(serverPort(t, rie.URL), serverPort(t, newBackendStub(t).URL))
	runner.docker = docker.docker()
	runner.options.RIEMode = true
	docker.network = runner.network
	docker.networks[runner.network] = true
	// Another run's container and network: they carry no label of this run, so
	// no listing of this run returns them.
	docker.foreign["another-run-fn"] = "another-run-net"
	docker.foreignNet["another-run-net"] = true

	cancel, done := readyRun(t, runner)
	cancel()
	if err := waitForRunEnd(t, done, 30*time.Second); err != nil {
		t.Fatalf("run: %v\n%s", err, mustSyncBuffer(t, runner.options.Stdout).String())
	}

	assertRunLeftNothing(t, docker)
	containers, networks := docker.foreignLeft()
	if len(containers) != 1 || containers[0] != "another-run-fn" {
		t.Fatalf("the teardown touched another run's containers: %v", containers)
	}
	if len(networks) != 1 || networks[0] != "another-run-net" {
		t.Fatalf("the teardown touched another run's networks: %v", networks)
	}
	if touched := docker.count("rm-foreign another-run-fn"); touched != 0 {
		t.Fatalf("the teardown asked Docker to remove another run's container; events: %v", docker.eventLog())
	}
}

func TestStopRefusesAStartThatWouldBeginAfterTheSweep(t *testing.T) {
	base := testBase(t)
	asset := lateFunctionAsset(t)
	runner := newTestRunner(t, base)
	rie := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
		writer.WriteHeader(http.StatusNotFound)
	}))
	defer rie.Close()
	docker := newStopSweepDocker(serverPort(t, rie.URL), serverPort(t, newBackendStub(t).URL))
	runner.docker = docker.docker()
	runner.options.RIEMode = true
	docker.network = runner.network
	docker.networks[runner.network] = true

	cancel, done := readyRun(t, runner)
	cancel()
	if err := waitForRunEnd(t, done, 30*time.Second); err != nil {
		t.Fatalf("run: %v\n%s", err, mustSyncBuffer(t, runner.options.Stdout).String())
	}
	assertRunLeftNothing(t, docker)

	// A start that lands after the teardown swept cannot be swept again by it,
	// so it is refused instead of creating a container nothing will remove.
	late := FunctionSpec{LogicalID: "Late", Runtime: "nodejs24.x", Handler: "index.handler", AssetDir: asset, MemoryMB: 128, Timeout: 3}
	err := runner.startFunction(context.Background(), late, "image")
	if err == nil {
		t.Fatal("a start after the stop must be refused")
	}
	if !strings.Contains(err.Error(), "the run is shutting down") {
		t.Fatalf("the refusal must name the closing run: %v", err)
	}
	if created := docker.count("create " + runner.containerName(late.LogicalID)); created != 0 {
		t.Fatalf("a refused start created a container; events: %v", docker.eventLog())
	}
	assertRunLeftNothing(t, docker)
}

func TestStopReportsAContainerItCouldNotRemoveAndTheNetworkItHolds(t *testing.T) {
	base := testBase(t)
	runner := newTestRunner(t, base)
	rie := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
		writer.WriteHeader(http.StatusNotFound)
	}))
	defer rie.Close()
	docker := newStopSweepDocker(serverPort(t, rie.URL), serverPort(t, newBackendStub(t).URL))
	runner.docker = docker.docker()
	runner.options.RIEMode = true
	docker.network = runner.network
	docker.networks[runner.network] = true
	docker.stuck[runner.containerName("Fn")] = true

	cancel, done := readyRun(t, runner)
	cancel()
	if err := waitForRunEnd(t, done, 40*time.Second); err != nil {
		t.Fatalf("run: %v\n%s", err, mustSyncBuffer(t, runner.options.Stdout).String())
	}

	// The container Docker would not remove is left, and both the sweep and the
	// network say so by name instead of reporting a clean stop.
	containers, networks := docker.leftovers()
	if len(containers) != 1 || containers[0] != runner.containerName("Fn") {
		t.Fatalf("the surviving container must be the one Docker refused: %v", containers)
	}
	if len(networks) != 1 || networks[0] != runner.network {
		t.Fatalf("the network the surviving container holds must be left and reported: %v", networks)
	}
	logText := mustSyncBuffer(t, runner.options.Stdout).String()
	if !strings.Contains(logText, "survived the cleanup deadline") || !strings.Contains(logText, runner.containerName("Fn")) {
		t.Fatalf("the sweep must report the container it could not remove:\n%s", logText)
	}
	if !strings.Contains(logText, "still attached") || !strings.Contains(logText, runner.containerName("Fn")) {
		t.Fatalf("the network must be reported with the container holding it:\n%s", logText)
	}
}
