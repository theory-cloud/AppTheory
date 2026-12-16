package localrunner

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// A start in a lane recovers what a dead owner left, removes nothing a live owner
// holds, and refuses what it cannot attribute.

// writeRunOwnerRecord writes one run's own owner record into this runner's scratch
// root, the way a killed run leaves it behind.
func writeRunOwnerRecord(t *testing.T, runner *Runner, runID string, owner LaneOwner) {
	t.Helper()
	directory := filepath.Join(runner.options.ScratchDir, "runs", runner.appHash+"-"+runID)
	if err := os.MkdirAll(directory, 0o750); err != nil {
		t.Fatalf("create the run directory: %v", err)
	}
	record := &RunOwnerRecord{
		Version:   LaneRecordVersion,
		Kind:      RunOwnerKind,
		RunID:     runner.appHash + "-" + runID,
		Root:      directory,
		Owner:     owner,
		CreatedAt: "2026-12-15T00:00:00Z",
	}
	encoded, err := json.Marshal(record)
	if err != nil {
		t.Fatalf("encode the run owner record: %v", err)
	}
	if err := os.WriteFile(runOwnerPath(directory), encoded, 0o600); err != nil {
		t.Fatalf("write the run owner record: %v", err)
	}
}

// deadRunOwner is an owner no process answers for.
func deadRunOwner() LaneOwner {
	return LaneOwner{PID: 999999999, StartedAt: "2026-01-01T00:00:00Z", Marker: "lane:whatever:0123456789abcdef"}
}

// liveRunOwner is an owner this process answers for.
func liveRunOwner(t *testing.T) LaneOwner {
	t.Helper()
	instant, err := processStartInstant(os.Getpid())
	if err != nil {
		t.Fatalf("read this process's start instant: %v", err)
	}
	return LaneOwner{PID: os.Getpid(), StartedAt: instant, Marker: "lane:whatever:0123456789abcdef"}
}

// A start in a lane recovers the containers and the network a dead run left, by
// identifier, containers before the network.
func TestStartInALaneRecoversItsDeadOwnersLeftovers(t *testing.T) {
	runner := laneTestRunner(t, "lane:lane-teardown-test:aaaabbbbccccdddd")
	writeRunOwnerRecord(t, runner, "dead-run", deadRunOwner())

	docker := newLaneMarkerDocker()
	runner.docker = docker.docker()
	labels := laneRunLabels("dead-run", runner.appHash, runner.options.LaneMarker)
	docker.addContainer("dead-a", runner.containerName("Sweep"), "exited", runner.network, labels)
	docker.addContainer("dead-b", runner.containerName("Other"), "running", runner.network, labels)
	docker.addNetwork("net-dead", runner.network, map[string]string{labelLane: runner.options.LaneMarker})

	if err := runner.recoverLaneLeftovers(context.Background()); err != nil {
		t.Fatalf("the recovery refused a lane whose run owner is dead: %v\n%s", err, syncText(runner))
	}
	if names, networks := docker.names(), docker.networkNames(); len(names) != 0 || len(networks) != 0 {
		t.Fatalf("the recovery left containers %v and networks %v behind", names, networks)
	}
	events := docker.eventLog()
	if len(events) < 3 || events[0] != "rm dead-a" || events[1] != "rm dead-b" || events[2] != "network-rm "+runner.network {
		t.Fatalf("the recovery did not remove containers before the network, by identifier: %v", events)
	}
	if !strings.Contains(syncText(runner), "recovered what a dead owner left behind") {
		t.Fatalf("the recovery did not say what it removed:\n%s", syncText(runner))
	}
}

// A live owner's objects are left alone: the lane is in use, and this start's job is
// not to take it.
func TestStartInALaneLeavesALiveOwnersObjectsAlone(t *testing.T) {
	runner := laneTestRunner(t, "lane:lane-teardown-test:1111222233334444")
	writeRunOwnerRecord(t, runner, "live-run", liveRunOwner(t))

	docker := newLaneMarkerDocker()
	runner.docker = docker.docker()
	docker.addContainer("live-a", runner.containerName("Sweep"), "running", runner.network,
		laneRunLabels("live-run", runner.appHash, runner.options.LaneMarker))
	docker.addNetwork("net-live", runner.network, map[string]string{labelLane: runner.options.LaneMarker})

	if err := runner.recoverLaneLeftovers(context.Background()); err != nil {
		t.Fatalf("the recovery refused a lane a live run holds: %v", err)
	}
	if names, networks := docker.names(), docker.networkNames(); len(names) != 1 || len(networks) != 1 {
		t.Fatalf("the recovery removed a live owner's objects: containers %v networks %v", names, networks)
	}
	if !strings.Contains(syncText(runner), "were left alone") {
		t.Fatalf("the recovery did not say it left them alone:\n%s", syncText(runner))
	}
}

// A start in one lane removes nothing of another lane, whatever the other lane's
// owner is.
func TestStartInALaneRemovesNothingOfAnotherLane(t *testing.T) {
	runner := laneTestRunner(t, "lane:lane-teardown-test:5555666677778888")
	docker := newLaneMarkerDocker()
	runner.docker = docker.docker()
	// Another lane's objects, whose owner is dead too: they carry another marker,
	// so they are not this run's to take.
	other := "lane:another-lane:9999888877776666"
	docker.addContainer("other-a", "another-lane-sweep", "exited", "another-lane-net",
		laneRunLabels("other-run", runner.appHash, other))
	docker.addNetwork("net-other", "another-lane-net", map[string]string{labelLane: other})

	if err := runner.recoverLaneLeftovers(context.Background()); err != nil {
		t.Fatalf("the recovery refused a lane holding nothing of its own: %v", err)
	}
	if names, networks := docker.names(), docker.networkNames(); len(names) != 1 || len(networks) != 1 {
		t.Fatalf("a start in one lane removed another lane's objects: containers %v networks %v", names, networks)
	}
}

// A leftover that cannot be told apart is refused, naming what holds the network and
// the one command that clears it.
func TestStartInALaneRefusesWhatItCannotAttribute(t *testing.T) {
	runner := laneTestRunner(t, "lane:lane-teardown-test:0000111122223333")
	// No run label names the run, and the lane's own record names no owner: nothing
	// tells this object from one a live lane holds.
	docker := newLaneMarkerDocker()
	runner.docker = docker.docker()
	// A container carrying the marker and no run label: nothing names the run it
	// belongs to, so nothing can be tested for liveness.
	docker.addContainer("unattributed-a", runner.containerName("Sweep"), "exited", runner.network,
		map[string]string{labelApp: runner.appHash, labelLane: runner.options.LaneMarker})
	docker.addNetwork("net-unattributed", runner.network, map[string]string{labelLane: runner.options.LaneMarker})

	err := runner.recoverLaneLeftovers(context.Background())
	if err == nil {
		t.Fatal("the recovery removed objects no record names an owner for")
	}
	if names := docker.names(); len(names) != 1 {
		t.Fatalf("the refusal removed a container: %v", names)
	}
	for _, wanted := range []string{"unattributed-a", "net-unattributed", "apptheory-local lane down --lane-id " + runner.options.Lane} {
		if !strings.Contains(err.Error(), wanted) {
			t.Fatalf("the refusal does not name %q: %v", wanted, err)
		}
	}
}

// A run outside a lane recovers nothing and selects nothing by a marker it does not
// have.
func TestRunOutsideALaneRecoversNothing(t *testing.T) {
	runner := laneTestRunner(t, "")
	docker := newLaneMarkerDocker()
	runner.docker = docker.docker()
	docker.addContainer("foreign", "foreign-sweep", "exited", "foreign-net",
		map[string]string{labelLane: "lane:somebody-else:0123456789abcdef"})
	if err := runner.recoverLaneLeftovers(context.Background()); err != nil {
		t.Fatalf("a run outside a lane refused: %v", err)
	}
	if names := docker.names(); len(names) != 1 {
		t.Fatalf("a run outside a lane removed a container: %v", names)
	}
}

// The network is not taken while a dead run's container and a live run's container
// both carry the marker: only the dead one is removed, and the bridge stays because
// the live one holds it.
func TestStartInALaneKeepsTheNetworkALiveRunHolds(t *testing.T) {
	runner := laneTestRunner(t, "lane:lane-teardown-test:aaaabbbb00001111")
	writeRunOwnerRecord(t, runner, "dead-run", deadRunOwner())
	writeRunOwnerRecord(t, runner, "live-run", liveRunOwner(t))

	docker := newLaneMarkerDocker()
	runner.docker = docker.docker()
	marker := runner.options.LaneMarker
	docker.addContainer("dead-a", "dead-run-sweep", "exited", runner.network, laneRunLabels("dead-run", runner.appHash, marker))
	docker.addContainer("live-a", "live-run-sweep", "running", runner.network, laneRunLabels("live-run", runner.appHash, marker))
	docker.addNetwork("net-shared", runner.network, map[string]string{labelLane: marker})

	err := runner.recoverLaneLeftovers(context.Background())
	if err == nil {
		t.Fatal("the recovery reported a clean lane while a live run's container holds it")
	}
	if names := docker.names(); len(names) != 1 || names[0] != "live-run-sweep" {
		t.Fatalf("the recovery did not leave exactly the live run's container: %v", names)
	}
	if networks := docker.networkNames(); len(networks) != 1 {
		t.Fatalf("the recovery removed the network a live run holds: %v", networks)
	}
}

// laneTestRunner builds one runner that belongs to a lane with the marker.
func laneTestRunnerForRecovery(t *testing.T, marker string) *Runner {
	t.Helper()
	return laneTestRunner(t, marker)
}

var _ = time.Second
