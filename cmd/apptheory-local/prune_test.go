package main

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/theory-cloud/apptheory/v7/internal/localrunner"
)

// The prune's direction gate, exercised the way an operator uses it: the command
// builds its own book, prints a plan, the operator records that plan's digest, and the
// apply - which needs no injected clock, and no frozen instant - removes exactly what
// the dry run listed.
//
// ADV-1420-01: the digest covers the plan's fields and not the clock. The control that
// fails without the fix is the pair of assertions below: two dry runs of one untouched
// book, seconds apart, print one digest while the ages in their commentary move, and an
// apply directed by the first run's digest is accepted rather than refused.

const (
	pruneTestEngine   = "test-engine-0001"
	pruneTestDeadPID  = 999999
	pruneTestOldStamp = "2026-01-01T00:00:00Z"
)

// planDigestLine reads the digest a prune printed last.
func planDigestLine(t *testing.T, output string) string {
	t.Helper()
	matches := regexp.MustCompile(`(?m)^(?:applied )?plan digest: ([0-9a-f]{64})$`).FindAllStringSubmatch(output, -1)
	if len(matches) == 0 {
		t.Fatalf("the prune printed no plan digest: %s", output)
	}
	return matches[len(matches)-1][1]
}

// itemLine finds the printed plan line for one item identity.
func itemLine(t *testing.T, output, identity string) string {
	t.Helper()
	for _, line := range strings.Split(output, "\n") {
		if strings.HasPrefix(line, identity+" class=") {
			return line
		}
	}
	t.Fatalf("the plan holds no line for %q: %s", identity, output)
	return ""
}

// writeBookRecord writes one book file of a fabricated book.
func writeBookRecord(t *testing.T, path string, body []byte) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		t.Fatalf("create %s: %v", filepath.Dir(path), err)
	}
	if err := os.WriteFile(path, body, 0o600); err != nil {
		t.Fatalf("write %s: %v", path, err)
	}
}

// pruneBook is one fabricated book, with the items the prune should remove and the
// ones it must leave alone.
type pruneBook struct {
	lanes  string
	remove []string
	keep   []string
	env    []string
}

// fabricatePruneBook builds a book under the test's own home: a dead lane with its port
// block claim and reservation record, a dead run directory, and one live lane with its
// claim, which no prune may touch.
//
// Every owner record is written by this test. Nothing here reads or writes the host's
// cache, and the only pids named are ones this host provably has not: the kernel's pid
// maximum is far below the dead pid, and the live lane names this process.
func fabricatePruneBook(t *testing.T, home testHome) *pruneBook {
	t.Helper()
	root := home.dir(t, "prune-")
	lanes := filepath.Join(root, "lanes")
	for _, directory := range []string{lanes, filepath.Join(root, "runs"), filepath.Join(root, "arbiter", pruneTestEngine)} {
		if err := os.MkdirAll(directory, 0o750); err != nil {
			t.Fatalf("create %s: %v", directory, err)
		}
	}

	livePID := os.Getpid()
	liveStarted, err := localrunner.ProcessStartInstant(livePID)
	if err != nil {
		t.Fatalf("read this process's start instant: %v", err)
	}

	deadLane := filepath.Join(lanes, "dead-lane-0001")
	record := &localrunner.LaneRecord{
		Version:   localrunner.LaneRecordVersion,
		Kind:      localrunner.LaneKind,
		LaneID:    "dead-lane-0001",
		Engine:    localrunner.LaneEngine{ID: pruneTestEngine, Architecture: "arm64"},
		Hostnames: []string{"app.dead-lane-0001.localhost"},
		Ports:     localrunner.LanePorts{First: 41000, Last: 41063},
		StateDir:  filepath.Join(root, "state", "dead-lane-0001"),
		Owner:     localrunner.LaneOwner{PID: pruneTestDeadPID, StartedAt: pruneTestOldStamp, Marker: "lane:dead-lane-0001:0011223344556677"},
		CreatedAt: pruneTestOldStamp,
	}
	encoded, err := record.JSON()
	if err != nil {
		t.Fatalf("encode the dead lane's record: %v", err)
	}
	writeBookRecord(t, filepath.Join(deadLane, "lane.json"), encoded)

	liveLane := filepath.Join(lanes, "live-lane-0002")
	live := &localrunner.LaneRecord{
		Version:   localrunner.LaneRecordVersion,
		Kind:      localrunner.LaneKind,
		LaneID:    "live-lane-0002",
		Engine:    localrunner.LaneEngine{ID: pruneTestEngine, Architecture: "arm64"},
		Hostnames: []string{"app.live-lane-0002.localhost"},
		Ports:     localrunner.LanePorts{First: 42000, Last: 42063},
		StateDir:  filepath.Join(root, "state", "live-lane-0002"),
		Owner:     localrunner.LaneOwner{PID: livePID, StartedAt: liveStarted, Marker: "lane:live-lane-0002:8899001122334455"},
		CreatedAt: pruneTestOldStamp,
	}
	if encoded, err = live.JSON(); err != nil {
		t.Fatalf("encode the live lane's record: %v", err)
	}
	writeBookRecord(t, filepath.Join(liveLane, "lane.json"), encoded)

	claim := filepath.Join(lanes, ".claims", "41000-41063")
	writeBookRecord(t, claim, []byte("dead-lane-0001\n"))
	liveClaim := filepath.Join(lanes, ".claims", "42000-42063")
	writeBookRecord(t, liveClaim, []byte("live-lane-0002\n"))

	reservation := &localrunner.Reservation{
		Version:   localrunner.LaneRecordVersion,
		Kind:      localrunner.ReservationKind,
		LaneID:    "dead-lane-0001",
		EngineID:  pruneTestEngine,
		Owner:     localrunner.LaneOwner{PID: pruneTestDeadPID, StartedAt: pruneTestOldStamp, Marker: "lane:dead-lane-0001:0011223344556677"},
		CreatedAt: pruneTestOldStamp,
	}
	if encoded, err = json.MarshalIndent(reservation, "", "  "); err != nil {
		t.Fatalf("encode the reservation: %v", err)
	}
	reservationPath := filepath.Join(root, "arbiter", pruneTestEngine, "dead-lane-0001.json")
	writeBookRecord(t, reservationPath, encoded)

	runDirectory := filepath.Join(root, "runs", "aaaa1111-deadbeef")
	owner := &localrunner.RunOwnerRecord{
		Version:   localrunner.LaneRecordVersion,
		Kind:      localrunner.RunOwnerKind,
		RunID:     "aaaa1111-deadbeef",
		Root:      runDirectory,
		Owner:     localrunner.LaneOwner{PID: pruneTestDeadPID, StartedAt: pruneTestOldStamp, Marker: "run:aaaa1111-deadbeef:0011223344556677"},
		CreatedAt: pruneTestOldStamp,
	}
	if encoded, err = owner.JSON(); err != nil {
		t.Fatalf("encode the run's owner record: %v", err)
	}
	writeBookRecord(t, filepath.Join(runDirectory, "owner.json"), encoded)
	if err := os.MkdirAll(filepath.Join(runDirectory, "work"), 0o750); err != nil {
		t.Fatalf("create the run's work directory: %v", err)
	}

	return &pruneBook{
		lanes:  lanes,
		remove: []string{deadLane, claim, reservationPath, runDirectory},
		keep:   []string{liveLane, liveClaim},
	}
}

// operatorEnv is the environment a prune runs in: the test's home, and none of the
// owner markers. The markers exist to refuse a prune that runs inside a run, a lane or
// an adopting harness row; this test stands where an operator does, with a book it
// fabricated itself, so an ambient marker inherited from whatever started the suite
// cannot turn the control into a refusal of the wrong thing.
func operatorEnv(home testHome) []string {
	markers := map[string]bool{
		localrunner.RunMarkerEnv:     true,
		localrunner.LaneMarkerEnv:    true,
		localrunner.HarnessMarkerEnv: true,
	}
	kept := make([]string, 0, len(home.env()))
	for _, entry := range home.env() {
		name, _, found := strings.Cut(entry, "=")
		if found && markers[name] {
			continue
		}
		kept = append(kept, entry)
	}
	return kept
}

// runPruneAsOperator runs the built command with operatorEnv.
func runPruneAsOperator(t *testing.T, home testHome, binary string, args ...string) (string, int) {
	t.Helper()
	command := exec.CommandContext(t.Context(), binary, args...) //nolint:gosec // the test's own binary
	command.Env = operatorEnv(home)
	combined, err := command.CombinedOutput()
	code := 0
	if command.ProcessState != nil {
		code = command.ProcessState.ExitCode()
	} else if err != nil {
		t.Fatalf("%v could not start: %v", args, err)
	}
	return string(combined), code
}

// TestPruneDryRunThenApplyUnfrozen is the operator's own flow, run against the wall
// clock: a dry run, its recorded digest, and an apply directed by it.
func TestPruneDryRunThenApplyUnfrozen(t *testing.T) {
	home := newTestHome(t)
	binary := buildLocalRunner(t)
	book := fabricatePruneBook(t, home)

	dryOutput, dryCode := runPruneAsOperator(t, home, binary, "prune", "--lane-root", book.lanes, "--engine", pruneTestEngine, "--older-than", "1h")
	if dryCode != 0 {
		t.Fatalf("the dry run exited %d: %s", dryCode, dryOutput)
	}
	digest := planDigestLine(t, dryOutput)

	// The same book, several seconds later. This is the control the finding names:
	// the commentary's ages have moved, so a digest over the whole line moves with
	// them and the operator's recorded direction can never be applied.
	time.Sleep(2200 * time.Millisecond)
	secondOutput, secondCode := runPruneAsOperator(t, home, binary, "prune", "--lane-root", book.lanes, "--engine", pruneTestEngine, "--older-than", "1h")
	if secondCode != 0 {
		t.Fatalf("the second dry run exited %d: %s", secondCode, secondOutput)
	}
	deadLine := itemLine(t, dryOutput, filepath.Join(book.lanes, "dead-lane-0001"))
	secondLine := itemLine(t, secondOutput, filepath.Join(book.lanes, "dead-lane-0001"))
	if secondLine == deadLine {
		t.Fatalf("the second dry run printed a byte-identical line, so this control never moved the clock: %q", secondLine)
	}
	if secondDigest := planDigestLine(t, secondOutput); secondDigest != digest {
		t.Fatalf("two dry runs of one unchanged book printed %q and %q; their dead-lane lines differ only in age: %q then %q",
			digest, secondDigest, deadLine, secondLine)
	}

	// The printed plan still says why each item would go: the reason is commentary on
	// the line, and the digest does not cover it.
	if !strings.Contains(deadLine, "action=remove") || !strings.Contains(deadLine, "  # ") || !strings.Contains(deadLine, "past the 1h0m0s window") {
		t.Fatalf("the dry run's line for the dead lane does not say what would happen and why: %q", deadLine)
	}
	if !strings.Contains(itemLine(t, dryOutput, filepath.Join(book.lanes, "live-lane-0002")), "action=kept") {
		t.Fatalf("the dry run does not keep the live lane: %s", dryOutput)
	}

	// The direction: a record that carries the digest the operator read.
	record := filepath.Join(home.dir(t, "direction-"), "direction.txt")
	writeBookRecord(t, record, []byte("I direct this prune.\nplan digest: "+digest+"\n"))
	appliedOutput, appliedCode := runPruneAsOperator(t, home, binary, "prune", "--lane-root", book.lanes, "--engine", pruneTestEngine,
		"--older-than", "1h", "--apply", "--direction", record+"#"+digest)
	if appliedCode != 0 {
		t.Fatalf("the apply directed by the dry run's digest exited %d: %s", appliedCode, appliedOutput)
	}
	for _, path := range book.remove {
		if _, err := os.Lstat(path); err == nil {
			t.Fatalf("the apply left %s behind", path)
		}
	}
	for _, path := range book.keep {
		if _, err := os.Lstat(path); err != nil {
			t.Fatalf("the apply removed %s, which the dry run kept: %v", path, err)
		}
	}
}

// TestPruneRefusesAnApplyTheBookMovedPast states the other half: the gate still refuses
// an apply whose plan no longer matches, so the digest is not simply ignored. The book
// moves between the dry run and the apply, and the apply removes nothing.
func TestPruneRefusesAnApplyTheBookMovedPast(t *testing.T) {
	home := newTestHome(t)
	binary := buildLocalRunner(t)
	book := fabricatePruneBook(t, home)

	dryOutput, dryCode := runPruneAsOperator(t, home, binary, "prune", "--lane-root", book.lanes, "--engine", pruneTestEngine, "--older-than", "1h")
	if dryCode != 0 {
		t.Fatalf("the dry run exited %d: %s", dryCode, dryOutput)
	}
	digest := planDigestLine(t, dryOutput)

	// A second dead run appears after the operator read the plan: the plan's set of
	// removals is no longer the one the digest names.
	owner := &localrunner.RunOwnerRecord{
		Version:   localrunner.LaneRecordVersion,
		Kind:      localrunner.RunOwnerKind,
		RunID:     "cccc3333-latebeef",
		Root:      filepath.Join(book.lanes, "..", "runs", "cccc3333-latebeef"),
		Owner:     localrunner.LaneOwner{PID: pruneTestDeadPID, StartedAt: pruneTestOldStamp, Marker: "run:cccc3333-latebeef:2233445566778899"},
		CreatedAt: pruneTestOldStamp,
	}
	encoded, err := owner.JSON()
	if err != nil {
		t.Fatalf("encode the late run's owner record: %v", err)
	}
	writeBookRecord(t, filepath.Join(book.lanes, "..", "runs", "cccc3333-latebeef", "owner.json"), encoded)

	record := filepath.Join(home.dir(t, "direction-"), "direction.txt")
	writeBookRecord(t, record, []byte("plan digest: "+digest))
	appliedOutput, appliedCode := runPruneAsOperator(t, home, binary, "prune", "--lane-root", book.lanes, "--engine", pruneTestEngine,
		"--older-than", "1h", "--apply", "--direction", record+"#"+digest)
	if appliedCode != 1 || !strings.Contains(appliedOutput, "the plan has changed") {
		t.Fatalf("an apply over a book that moved exited %d: %s", appliedCode, appliedOutput)
	}
	for _, path := range book.remove {
		if _, err := os.Lstat(path); err != nil {
			t.Fatalf("a refused apply removed %s: %v", path, err)
		}
	}
}

// ADV-1420-09's operator face: a lanes root whose cache root would be the filesystem
// root is refused by name and before the book is read, so nothing under the root is
// listed and no receipt is aimed at it.
func TestPruneRefusesALanesRootAtTheFilesystemRoot(t *testing.T) {
	home := newTestHome(t)
	binary := buildLocalRunner(t)
	for _, laneRoot := range []string{"/", "/tmp"} {
		output, code := runPruneAsOperator(t, home, binary, "prune", "--lane-root", laneRoot, "--engine", pruneTestEngine, "--older-than", "1h")
		if code != 1 || !strings.Contains(output, "filesystem root") {
			t.Fatalf("prune --lane-root %s exited %d: %s", laneRoot, code, output)
		}
		if strings.Contains(output, "window: ") {
			t.Fatalf("prune --lane-root %s printed a plan, so it read the book it was refused: %s", laneRoot, output)
		}
	}
}
