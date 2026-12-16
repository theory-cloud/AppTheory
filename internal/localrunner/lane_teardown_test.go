package localrunner

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"strings"
	"sync"
	"testing"
)

// A lane's teardown leaves nothing carrying the lane's label, and a start in a lane
// recovers its own lane's leftovers (THE-3888).
//
// The double below models the two things the real daemon does that decide this:
// every object carries labels, a listing by label finds a container in every state
// (running, exited, restarting), and a network is not removable while a container
// is attached to it - a stopped container included. Names are not identities here
// any more than they are on a real engine: what is removed is an identifier.
type laneMarkerDocker struct {
	mu sync.Mutex
	// containers is id -> the container. A name is a label of the object, not its
	// identity.
	containers map[string]*markerContainer
	networks   map[string]*markerNetwork
	// events records what the teardown asked for, in order.
	events []string
	// stuck names containers the daemon refuses to remove, the way it refuses one
	// whose removal is already in progress.
	stuck map[string]bool
}

type markerContainer struct {
	name   string
	state  string // running, exited, restarting
	labels map[string]string
	net    string
}

type markerNetwork struct {
	name   string
	labels map[string]string
}

func newLaneMarkerDocker() *laneMarkerDocker {
	return &laneMarkerDocker{
		containers: map[string]*markerContainer{},
		networks:   map[string]*markerNetwork{},
		stuck:      map[string]bool{},
	}
}

func (d *laneMarkerDocker) docker() *Docker {
	return &Docker{exec: d.exec}
}

// addContainer records one container with its labels, its state and its network.
func (d *laneMarkerDocker) addContainer(id, name, state, network string, labels map[string]string) {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.containers[id] = &markerContainer{name: name, state: state, labels: labels, net: network}
}

func (d *laneMarkerDocker) addNetwork(id, name string, labels map[string]string) {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.networks[id] = &markerNetwork{name: name, labels: labels}
}

func (d *laneMarkerDocker) eventLog() []string {
	d.mu.Lock()
	defer d.mu.Unlock()
	return append([]string(nil), d.events...)
}

func (d *laneMarkerDocker) names() []string {
	d.mu.Lock()
	defer d.mu.Unlock()
	names := make([]string, 0, len(d.containers))
	for _, container := range d.containers {
		names = append(names, container.name)
	}
	sort.Strings(names)
	return names
}

func (d *laneMarkerDocker) networkNames() []string {
	d.mu.Lock()
	defer d.mu.Unlock()
	names := make([]string, 0, len(d.networks))
	for _, network := range d.networks {
		names = append(names, network.name)
	}
	sort.Strings(names)
	return names
}

// matches reports whether an object carries every one of the label selectors.
func matches(labels map[string]string, selectors []string) bool {
	for _, selector := range selectors {
		key, value, found := strings.Cut(selector, "=")
		if !found {
			return false
		}
		if labels[key] != value {
			return false
		}
	}
	return true
}

// dockerLabelFilters reads the --filter label=... arguments of one command.
func dockerLabelFilters(argv []string) []string {
	selectors := []string{}
	for index := 0; index < len(argv); index++ {
		if argv[index] != "--filter" || index+1 >= len(argv) {
			continue
		}
		if value, found := strings.CutPrefix(argv[index+1], "label="); found {
			selectors = append(selectors, value)
		}
	}
	return selectors
}

// dockerNetworkFilter reads the --filter network=... argument of one command.
func dockerNetworkFilter(argv []string) string {
	for index := 0; index < len(argv); index++ {
		if argv[index] != "--filter" || index+1 >= len(argv) {
			continue
		}
		if value, found := strings.CutPrefix(argv[index+1], "network="); found {
			return value
		}
	}
	return ""
}

func (d *laneMarkerDocker) exec(_ context.Context, argv []string) (string, string, error) {
	if len(argv) < 2 {
		return "", "", nil
	}
	switch argv[1] {
	case "version":
		return "arm64\n", "", nil
	case "ps":
		return d.ps(argv), "", nil
	case "rm":
		return d.rm(argv)
	case "network":
		return d.network(argv)
	case "inspect":
		return "true\n", "", nil
	case "logs":
		return "", "", nil
	}
	return "", "", nil
}

// ps lists the identifiers carrying every filter, in any state: `docker ps -aq`
// enumerates stopped and restarting containers as well as running ones. A
// `network=` filter is the network's own endpoint list, which is what a network's
// removal is gated on.
func (d *laneMarkerDocker) ps(argv []string) string {
	selectors := dockerLabelFilters(argv)
	network := dockerNetworkFilter(argv)
	d.mu.Lock()
	defer d.mu.Unlock()
	ids := []string{}
	for id, container := range d.containers {
		if !matches(container.labels, selectors) {
			continue
		}
		if network != "" && container.net != network {
			continue
		}
		if strings.Contains(strings.Join(argv, " "), ".Label") {
			ids = append(ids, id+"\t"+container.labels[labelRun]+"\t"+container.labels[labelLane])
			continue
		}
		ids = append(ids, id)
	}
	sort.Strings(ids)
	if len(ids) == 0 {
		return ""
	}
	return strings.Join(ids, "\n") + "\n"
}

// rm removes a container by identifier - or by name, which the tracked names of a
// teardown still use.
func (d *laneMarkerDocker) rm(argv []string) (string, string, error) {
	target := argv[len(argv)-1]
	d.mu.Lock()
	defer d.mu.Unlock()
	for _, container := range d.containers {
		if container.name == target {
			target = d.idOfLocked(container)
			break
		}
	}
	if d.stuck[target] {
		d.events = append(d.events, "rm-refused "+target)
		return "", "Error response from daemon: removal of container " + target + " is already in progress", errors.New("exit status 1")
	}
	if _, exists := d.containers[target]; !exists {
		d.events = append(d.events, "rm-missing "+target)
		return "", "Error response from daemon: No such container: " + target, errors.New("exit status 1")
	}
	delete(d.containers, target)
	d.events = append(d.events, "rm "+target)
	return target + "\n", "", nil
}

// idOfLocked resolves a container's identifier. The caller holds the lock.
func (d *laneMarkerDocker) idOfLocked(wanted *markerContainer) string {
	for id, container := range d.containers {
		if container == wanted {
			return id
		}
	}
	return wanted.name
}

func (d *laneMarkerDocker) network(argv []string) (string, string, error) {
	if len(argv) < 3 {
		return "", "", nil
	}
	target := argv[len(argv)-1]
	switch argv[2] {
	case "create":
		d.mu.Lock()
		defer d.mu.Unlock()
		id := "net-" + target
		d.networks[id] = &markerNetwork{name: target}
		d.events = append(d.events, "network-create "+target)
		return id + "\n", "", nil
	case "ls":
		selectors := dockerLabelFilters(argv)
		d.mu.Lock()
		defer d.mu.Unlock()
		ids := []string{}
		for id, network := range d.networks {
			if !matches(network.labels, selectors) {
				continue
			}
			if strings.Contains(strings.Join(argv, " "), ".Label") {
				ids = append(ids, id+"\t"+network.labels[labelRun]+"\t"+network.labels[labelLane])
				continue
			}
			ids = append(ids, id)
		}
		sort.Strings(ids)
		if len(ids) == 0 {
			return "", "", nil
		}
		return strings.Join(ids, "\n") + "\n", "", nil
	case "rm":
		d.mu.Lock()
		defer d.mu.Unlock()
		for _, container := range d.containers {
			if container.net == target || container.net == d.nameOfNetworkLocked(target) {
				d.events = append(d.events, "network-rm-refused "+target)
				return "", fmt.Sprintf("Error response from daemon: error while removing network: network %s has active endpoints (container %s)", target, container.name), errors.New("exit status 1")
			}
		}
		for id, network := range d.networks {
			if id == target || network.name == target {
				delete(d.networks, id)
				d.events = append(d.events, "network-rm "+network.name)
				return network.name + "\n", "", nil
			}
		}
		d.events = append(d.events, "network-rm-missing "+target)
		return "", "Error response from daemon: network " + target + " not found", errors.New("exit status 1")
	}
	return "", "", nil
}

// nameOfNetworkLocked resolves a network identifier to its name. The caller holds
// the lock.
func (d *laneMarkerDocker) nameOfNetworkLocked(id string) string {
	if network, ok := d.networks[id]; ok {
		return network.name
	}
	return id
}

// laneRunLabels are the labels one run of one lane puts on everything it creates.
func laneRunLabels(runID, appHash, marker string) map[string]string {
	labels := jobLabels(runID, appHash, marker)
	return labels
}

func laneTestRunner(t *testing.T, marker string) *Runner {
	t.Helper()
	runner := newTestRunner(t, testBase(t))
	runner.options.Lane = "lane-teardown-test"
	runner.options.LaneMarker = marker
	runner.options.LaneRoot = t.TempDir()
	runner.network = runner.namePrefix + "-net"
	runner.sharedNetwork = false
	return runner
}

// A stop removes every container carrying the run's and the lane's labels, in any
// state, and leaves the network alone while anything carrying the lane's label
// still holds it - naming the survivor by identifier.
func TestStopRemovesTheLanesContainersInAnyStateAndGatesTheNetwork(t *testing.T) {
	marker := "lane:lane-teardown-test:0123456789abcdef"
	runner := laneTestRunner(t, marker)
	docker := newLaneMarkerDocker()
	runner.docker = docker.docker()

	own := laneRunLabels(runner.runID, runner.appHash, marker)
	other := laneRunLabels("another-run", runner.appHash, marker)
	docker.addNetwork("net-own", runner.network, map[string]string{labelRun: runner.runID, labelApp: runner.appHash, labelLane: marker})
	docker.addContainer("own-exited", runner.containerName("Sweep"), "exited", runner.network, own)
	docker.addContainer("own-restarting", runner.containerName("Other"), "restarting", runner.network, own)
	docker.addContainer("another-running", "another-run-sweep", "running", runner.network, other)

	runner.removeRunContainers()
	if names := docker.names(); len(names) != 1 || names[0] != "another-run-sweep" {
		t.Fatalf("the stop left %v; it must remove its own containers in any state and no other run's", names)
	}

	// The network is not attempted while another run's container carries the lane's
	// label: that container holds the bridge, and the survivor is named by id.
	runner.removeRunNetwork()
	if names := docker.networkNames(); len(names) != 1 {
		t.Fatalf("the network was removed while a container carrying the lane's label held it: %v", names)
	}
	if !strings.Contains(syncText(runner), "another-running") {
		t.Fatalf("the teardown did not name the survivor by identifier:\n%s", syncText(runner))
	}

	// Once the lane holds nothing, the network goes.
	delete(docker.containers, "another-running")
	runner.removeRunNetwork()
	if names := docker.networkNames(); len(names) != 0 {
		t.Fatalf("the network survived a lane holding nothing: %v", names)
	}
}

// A container the daemon refuses to remove is reported by identifier and is never
// mistaken for one that was removed, and the network stays because it holds it.
func TestStopNamesAContainerItCouldNotRemoveAndKeepsTheNetwork(t *testing.T) {
	marker := "lane:lane-teardown-test:fedcba9876543210"
	runner := laneTestRunner(t, marker)
	docker := newLaneMarkerDocker()
	runner.docker = docker.docker()
	docker.addNetwork("net-own", runner.network, map[string]string{labelLane: marker})
	docker.addContainer("stuck-id", runner.containerName("Sweep"), "running", runner.network,
		laneRunLabels(runner.runID, runner.appHash, marker))
	docker.stuck["stuck-id"] = true

	runner.removeRunContainers()
	runner.removeRunNetwork()

	if names := docker.names(); len(names) != 1 {
		t.Fatalf("the refusal was read as a removal: %v", names)
	}
	if names := docker.networkNames(); len(names) != 1 {
		t.Fatalf("the network was removed while a container held it: %v", names)
	}
	text := syncText(runner)
	if !strings.Contains(text, "stuck-id") {
		t.Fatalf("the surviving container was not named by identifier:\n%s", text)
	}
	if !strings.Contains(text, "container(s) of the run survived") {
		t.Fatalf("the sweep did not report what survived its deadline:\n%s", text)
	}
}

// syncText is the run's own log.
func syncText(runner *Runner) string {
	buffer, ok := runner.options.Stdout.(*syncBuffer)
	if !ok || buffer == nil {
		return ""
	}
	return buffer.String()
}

// A sibling run in the same lane holding another bridge does not keep this run's
// bridge: the gate is the network's own endpoints, not the lane's marker.
func TestStopRemovesTheBridgeWhileASiblingRunHoldsAnother(t *testing.T) {
	marker := "lane:lane-teardown-test:cafebabecafebabe"
	runner := laneTestRunner(t, marker)
	docker := newLaneMarkerDocker()
	runner.docker = docker.docker()

	docker.addNetwork("net-own", runner.network, map[string]string{labelLane: marker})
	docker.addNetwork("net-sibling", "sibling-net", map[string]string{labelLane: marker})
	docker.addContainer("sibling-a", "sibling-sweep", "running", "sibling-net",
		laneRunLabels("sibling-run", runner.appHash, marker))

	runner.removeRunNetwork()

	if names := docker.networkNames(); len(names) != 1 || names[0] != "sibling-net" {
		t.Fatalf("the sibling run's bridge was taken, or this run's was kept: %v\n%s", names, syncText(runner))
	}
}
