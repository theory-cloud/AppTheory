package localrunner

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

// downObject is one object on the fake daemon: its identifier and the labels it
// carries.
type downObject struct {
	ID     string
	Labels map[string]string
}

// downDaemon is a fake container daemon for the `down` controls: it holds
// containers, networks and images with labels, answers the label listings a
// teardown issues, and records every removal so a test can assert what was removed
// and what was left alone.
//
// It models the engine, not one run: two runs of an application can be on it at
// once, in two lanes, which is the state the defect is about.
type downDaemon struct {
	mu         sync.Mutex
	containers []downObject
	networks   []downObject
	images     []downObject
	calls      []string
	// refuseRemoval makes one removal fail, so a test can read what a teardown
	// reports instead of what it claims.
	refuseRemoval map[string]bool
}

func newDownDaemon() *downDaemon {
	return &downDaemon{refuseRemoval: map[string]bool{}}
}

// addRun puts one run of an application on the engine: its containers, its network,
// and the image it built, each carrying the labels the runner gives them.
func (d *downDaemon) addRun(prefix, appHash, runID, laneMarker string, containers int) {
	d.mu.Lock()
	defer d.mu.Unlock()
	labels := map[string]string{labelApp: appHash, labelRun: runID, labelManaged: "true"}
	if laneMarker != "" {
		labels[labelLane] = laneMarker
	}
	for index := 0; index < containers; index++ {
		d.containers = append(d.containers, downObject{ID: prefix + "-c" + string(rune('a'+index)), Labels: cloneLabels(labels)})
	}
	d.networks = append(d.networks, downObject{ID: prefix + "-net", Labels: cloneLabels(labels)})
	d.images = append(d.images, downObject{ID: prefix + "-image:latest", Labels: cloneLabels(labels)})
}

func cloneLabels(labels map[string]string) map[string]string {
	copied := make(map[string]string, len(labels))
	for key, value := range labels {
		copied[key] = value
	}
	return copied
}

// remaining reports what still carries a run label: the test's assertion about what
// a command removed.
func (d *downDaemon) remaining() []string {
	d.mu.Lock()
	defer d.mu.Unlock()
	names := make([]string, 0, len(d.containers)+len(d.networks)+len(d.images))
	for _, object := range d.containers {
		names = append(names, object.ID)
	}
	for _, object := range d.networks {
		names = append(names, object.ID)
	}
	for _, object := range d.images {
		names = append(names, object.ID)
	}
	return names
}

// removals are the identifiers the fake daemon was asked to remove.
func (d *downDaemon) removals() []string {
	d.mu.Lock()
	defer d.mu.Unlock()
	removed := make([]string, 0, len(d.calls))
	for _, call := range d.calls {
		fields := strings.Fields(call)
		if len(fields) < 2 {
			continue
		}
		switch {
		case fields[1] == "rm":
			removed = append(removed, fields[len(fields)-1])
		case fields[1] == "network" && len(fields) > 2 && fields[2] == "rm":
			removed = append(removed, fields[len(fields)-1])
		case fields[1] == "image" && len(fields) > 2 && fields[2] == "rm":
			removed = append(removed, fields[len(fields)-1])
		}
	}
	return removed
}

func (d *downDaemon) docker() *Docker {
	return &Docker{exec: d.exec}
}

func (d *downDaemon) exec(_ context.Context, argv []string) (string, string, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.calls = append(d.calls, strings.Join(argv, " "))
	labels := filterLabels(argv)
	formatted := hasFlagValue(argv, "--format")
	switch argv[1] {
	case "version":
		return "arm64\n", "", nil
	case "ps":
		matching := matchingObjects(d.containers, labels)
		if formatted {
			return renderRunObjects(matching), "", nil
		}
		return renderIDs(matching), "", nil
	case "rm":
		return "", "", d.remove(&d.containers, argv[len(argv)-1])
	case "network":
		if len(argv) < 3 {
			return "", "", nil
		}
		switch argv[2] {
		case "ls":
			matching := matchingObjects(d.networks, labels)
			if formatted {
				return renderRunObjects(matching), "", nil
			}
			return renderIDs(matching), "", nil
		case "rm":
			return "", "", d.remove(&d.networks, argv[len(argv)-1])
		}
	case "image":
		if len(argv) < 3 {
			return "", "", nil
		}
		switch argv[2] {
		case "ls":
			return renderIDs(matchingObjects(d.images, labels)), "", nil
		case "rm":
			return "", "", d.remove(&d.images, argv[len(argv)-1])
		}
	}
	return "", "", nil
}

// remove removes one object, or reports the daemon's own refusal to: a removal that
// fails is an error the caller reads, not a silent keep.
func (d *downDaemon) remove(objects *[]downObject, id string) error {
	if d.refuseRemoval[id] {
		return errors.New("Error response from daemon: conflict: the object is in use")
	}
	kept := (*objects)[:0]
	for _, object := range *objects {
		if object.ID != id {
			kept = append(kept, object)
		}
	}
	*objects = kept
	return nil
}

func filterLabels(argv []string) []string {
	labels := []string{}
	for index, argument := range argv {
		if argument == "--filter" && index+1 < len(argv) {
			if value, found := strings.CutPrefix(argv[index+1], "label="); found {
				labels = append(labels, value)
			}
		}
	}
	return labels
}

func hasFlagValue(argv []string, flagName string) bool {
	for _, argument := range argv {
		if argument == flagName {
			return true
		}
	}
	return false
}

func matchingObjects(objects []downObject, labels []string) []downObject {
	matching := make([]downObject, 0, len(objects))
	for _, object := range objects {
		carries := true
		for _, label := range labels {
			key, value, found := strings.Cut(label, "=")
			if !found {
				carries = carries && object.Labels[key] != ""
				continue
			}
			carries = carries && object.Labels[key] == value
		}
		if carries {
			matching = append(matching, object)
		}
	}
	return matching
}

func renderIDs(objects []downObject) string {
	if len(objects) == 0 {
		return ""
	}
	lines := make([]string, 0, len(objects))
	for _, object := range objects {
		lines = append(lines, object.ID)
	}
	return strings.Join(lines, "\n") + "\n"
}

func renderRunObjects(objects []downObject) string {
	if len(objects) == 0 {
		return ""
	}
	lines := make([]string, 0, len(objects))
	for _, object := range objects {
		lines = append(lines, object.ID+"\t"+object.Labels[labelRun]+"\t"+object.Labels[labelLane])
	}
	return strings.Join(lines, "\n") + "\n"
}

// newDownRunner is a runner built for one lane selection over a given base, with the
// fake daemon attached.
func newDownRunner(t *testing.T, base string, lane, marker string) *Runner {
	t.Helper()
	runner, err := NewRunner(Options{
		AppDir:         base,
		AssemblyDir:    testAssembly(t, base),
		ScratchDir:     filepath.Join(base, "scratch"),
		ProfilePath:    writeTestProfile(t, base),
		MaxConcurrency: 2,
		NamePrefix:     "test-run",
		Lane:           lane,
		LaneMarker:     marker,
		Stdout:         &syncBuffer{},
	})
	if err != nil {
		t.Fatalf("new runner: %v", err)
	}
	return runner
}

// twoLaneRuns is the state the defect is about: two runs of one application, in two
// lanes, on one engine.
func twoLaneRuns(runner *Runner) (*downDaemon, []string) {
	daemon := newDownDaemon()
	daemon.addRun("lane-a", runner.appHash, "run-a", "lane:alpha:aaaa", 3)
	daemon.addRun("lane-b", runner.appHash, "run-b", "lane:beta:bbbb", 2)
	// A run of another application, which no selection of this one may touch.
	daemon.addRun("other", "0000000000", "run-z", "lane:alpha:aaaa", 1)
	return daemon, []string{"lane-a-ca", "lane-a-cb", "lane-a-cc", "lane-a-net", "lane-a-image:latest"}
}

// TestDownRemovesOnlyTheRunItsLaneNames is the failing control of item 1, in a lane:
// a `down` issued for one lane removes that lane's run's objects and leaves the other
// lane's copy standing.
func TestDownRemovesOnlyTheRunItsLaneNames(t *testing.T) {
	base := testBase(t)
	runner := newDownRunner(t, base, "alpha", "lane:alpha:aaaa")
	daemon, want := twoLaneRuns(runner)
	runner.docker = daemon.docker()

	removed, err := runner.Down(context.Background())
	if err != nil {
		t.Fatalf("down in lane alpha: %v", err)
	}
	if removed != len(want) {
		t.Fatalf("down removed %d object(s), want %d (%v)", removed, len(want), daemon.removals())
	}
	removedIDs := map[string]bool{}
	for _, id := range daemon.removals() {
		removedIDs[id] = true
	}
	for _, id := range want {
		if !removedIDs[id] {
			t.Fatalf("down did not remove lane alpha's %s: %v", id, daemon.removals())
		}
	}
	remaining := strings.Join(daemon.remaining(), " ")
	for _, survivor := range []string{"lane-b-ca", "lane-b-cb", "lane-b-net", "lane-b-image:latest", "other-ca"} {
		if !strings.Contains(remaining, survivor) {
			t.Fatalf("down removed %s, which belongs to another lane: remaining %v", survivor, daemon.remaining())
		}
	}
}

// TestDownRefusesTwoRunsWithoutARunIdentified is the second control: a `down` that
// cannot identify its run, with two runs on the engine, refuses by name and has
// removed nothing.
func TestDownRefusesTwoRunsWithoutARunIdentified(t *testing.T) {
	base := testBase(t)
	runner := newDownRunner(t, base, "", "")
	daemon, _ := twoLaneRuns(runner)
	runner.docker = daemon.docker()

	_, err := runner.Down(context.Background())
	if err == nil {
		t.Fatalf("down with two runs on the engine and no run identified must be refused; it removed %v", daemon.removals())
	}
	message := err.Error()
	for _, want := range []string{"run-a", "run-b", "lane:alpha:aaaa", "lane:beta:bbbb", "removed nothing"} {
		if !strings.Contains(message, want) {
			t.Fatalf("the refusal does not name %q: %s", want, message)
		}
	}
	if removed := daemon.removals(); len(removed) > 0 {
		t.Fatalf("a refusal must remove nothing; it removed %v", removed)
	}
}

// TestDownRemovesTheOneRunOnAQuietHost is the third control outside a lane: with one
// run on the engine it removes that run, as it did before lanes existed.
func TestDownRemovesTheOneRunOnAQuietHost(t *testing.T) {
	base := testBase(t)
	runner := newDownRunner(t, base, "", "")
	daemon := newDownDaemon()
	daemon.addRun("solo", runner.appHash, "run-1", "", 2)
	runner.docker = daemon.docker()

	removed, err := runner.Down(context.Background())
	if err != nil {
		t.Fatalf("down on a quiet host: %v", err)
	}
	if removed != 4 {
		t.Fatalf("down removed %d, want 4 (two containers, one network, one image): %v", removed, daemon.removals())
	}
	if remaining := daemon.remaining(); len(remaining) > 0 {
		t.Fatalf("down left %v", remaining)
	}
}

// TestDownRefusesTheOneRunThatBelongsToALane refuses the case that would otherwise
// recreate the defect in a smaller shape: a caller that names no lane, over the one
// run the engine holds, where that run belongs to a lane.
func TestDownRefusesTheOneRunThatBelongsToALane(t *testing.T) {
	base := testBase(t)
	runner := newDownRunner(t, base, "", "")
	daemon := newDownDaemon()
	daemon.addRun("lane-b", runner.appHash, "run-b", "lane:beta:bbbb", 2)
	runner.docker = daemon.docker()

	_, err := runner.Down(context.Background())
	if err == nil {
		t.Fatalf("a lane-less down must not remove the one run, which belongs to a lane; it removed %v", daemon.removals())
	}
	if !strings.Contains(err.Error(), "lane:beta:bbbb") || !strings.Contains(err.Error(), "--lane") {
		t.Fatalf("the refusal must name the lane and the way to name it: %v", err)
	}
	if removed := daemon.removals(); len(removed) > 0 {
		t.Fatalf("a refusal must remove nothing; it removed %v", removed)
	}
}

// TestDownRemovesNothingWhenItsLaneHoldsNoRun leaves a sibling lane's run alone: a
// lane that holds no run of the application removes nothing and says what it left.
func TestDownRemovesNothingWhenItsLaneHoldsNoRun(t *testing.T) {
	base := testBase(t)
	runner := newDownRunner(t, base, "gamma", "lane:gamma:cccc")
	daemon, _ := twoLaneRuns(runner)
	runner.docker = daemon.docker()

	removed, err := runner.Down(context.Background())
	if err != nil {
		t.Fatalf("down in a lane holding no run of the application: %v", err)
	}
	if removed != 0 || len(daemon.removals()) != 0 {
		t.Fatalf("a lane holding no run removed %d object(s): %v", removed, daemon.removals())
	}
	if report := mustSyncBuffer(t, runner.options.Stdout).String(); !strings.Contains(report, "lane gamma holds no run of this application") {
		t.Fatalf("the report does not say what it left alone: %s", report)
	}
}

// TestDownRemovesTheRunALeftoverRecordNames identifies a run the way the data
// directory does: the killed run left its owner record behind, and a `down` that
// cannot see a lane still removes that one run and not the live one beside it.
func TestDownRemovesTheRunALeftoverRecordNames(t *testing.T) {
	base := testBase(t)
	runner := newDownRunner(t, base, "", "")
	daemon := newDownDaemon()
	daemon.addRun("dead", runner.appHash, "run-dead", "", 2)
	daemon.addRun("live", runner.appHash, "run-live", "", 2)
	runner.docker = daemon.docker()
	writeLeftoverRunRecord(t, runner, "run-dead")

	removed, err := runner.Down(context.Background())
	if err != nil {
		t.Fatalf("down for a run named by its leftover record: %v", err)
	}
	if removed != 4 {
		t.Fatalf("down removed %d, want the dead run's 4: %v", removed, daemon.removals())
	}
	remaining := strings.Join(daemon.remaining(), " ")
	for _, survivor := range []string{"live-ca", "live-cb", "live-net"} {
		if !strings.Contains(remaining, survivor) {
			t.Fatalf("down removed the live run's %s: %v", survivor, daemon.remaining())
		}
	}
}

// writeLeftoverRunRecord writes the run directory and owner record a killed run
// leaves: an owner pid that no longer exists.
func writeLeftoverRunRecord(t *testing.T, runner *Runner, runID string) {
	t.Helper()
	directory := filepath.Join(runner.options.ScratchDir, "runs", runner.appHash+"-"+runID)
	if err := os.MkdirAll(directory, 0o750); err != nil {
		t.Fatalf("create the leftover run directory: %v", err)
	}
	record := &RunOwnerRecord{
		Version:   LaneRecordVersion,
		Kind:      RunOwnerKind,
		RunID:     runner.appHash + "-" + runID,
		Root:      directory,
		Owner:     LaneOwner{PID: 999999, StartedAt: "2000-01-01T00:00:00Z", Marker: "run:" + runID + ":0123456789abcdef"},
		CreatedAt: "2026-12-14T00:00:00Z",
	}
	encoded, err := record.JSON()
	if err != nil {
		t.Fatalf("encode the owner record: %v", err)
	}
	if err := os.WriteFile(runOwnerPath(directory), encoded, 0o600); err != nil {
		t.Fatalf("write the owner record: %v", err)
	}
}

// TestDownRefusesAnObjectThatBelongsToNoRun refuses rather than guessing: an object
// labeled with the application and no run label is not one run's.
func TestDownRefusesAnObjectThatBelongsToNoRun(t *testing.T) {
	base := testBase(t)
	runner := newDownRunner(t, base, "", "")
	daemon := newDownDaemon()
	daemon.containers = append(daemon.containers, downObject{ID: "nameless", Labels: map[string]string{labelApp: runner.appHash}})
	runner.docker = daemon.docker()

	_, err := runner.Down(context.Background())
	if err == nil {
		t.Fatalf("an object with no run label must be refused; it removed %v", daemon.removals())
	}
	if !strings.Contains(err.Error(), "no run label") {
		t.Fatalf("the refusal must say what it saw: %v", err)
	}
	if removed := daemon.removals(); len(removed) > 0 {
		t.Fatalf("a refusal must remove nothing; it removed %v", removed)
	}
}

// TestDownEveryRunListsAndNeedsADirection gates the app-wide sweep on its list.
func TestDownEveryRunListsAndNeedsADirection(t *testing.T) {
	base := testBase(t)
	runner := newDownRunner(t, base, "", "")
	daemon, _ := twoLaneRuns(runner)
	runner.docker = daemon.docker()

	plan, err := runner.DownPlan(context.Background())
	if err != nil {
		t.Fatalf("down plan: %v", err)
	}
	if len(plan.Runs) != 2 {
		t.Fatalf("the plan lists %d run(s), want 2: %v", len(plan.Runs), plan.Runs)
	}
	joined := strings.Join(plan.Lines, "\n")
	for _, want := range []string{"lane:alpha:aaaa", "lane:beta:bbbb", "containers: 3", "containers: 2"} {
		if !strings.Contains(joined, want) {
			t.Fatalf("the plan does not carry %q:\n%s", want, joined)
		}
	}
	if len(daemon.removals()) != 0 {
		t.Fatalf("building the plan removed %v", daemon.removals())
	}
	dryPlan, _, gateErr := runner.DownEveryRun(context.Background(), "")
	if gateErr == nil {
		t.Fatal("the sweep must be refused without a direction")
	}
	if dryPlan == nil || dryPlan.Digest != plan.Digest {
		t.Fatal("the refusal must carry the list the caller has to confirm")
	}
	if len(daemon.removals()) != 0 {
		t.Fatalf("a refused sweep removed %v", daemon.removals())
	}
	if _, _, gateErr := runner.DownEveryRun(context.Background(), "/nonexistent"+"#"+plan.Digest); gateErr == nil {
		t.Fatal("the sweep must be refused when the record cannot be read")
	}
	record := filepath.Join(base, "direction.txt")
	if writeErr := os.WriteFile(record, []byte("read the plan: "+plan.Digest+"\n"), 0o600); writeErr != nil {
		t.Fatalf("write the direction record: %v", writeErr)
	}
	if _, _, gateErr := runner.DownEveryRun(context.Background(), record+"#0000000000"); gateErr == nil {
		t.Fatal("the sweep must be refused when the direction names another digest")
	}
	if len(daemon.removals()) != 0 {
		t.Fatalf("a refused sweep removed %v", daemon.removals())
	}
	_, removed, err := runner.DownEveryRun(context.Background(), record+"#"+plan.Digest)
	if err != nil {
		t.Fatalf("the sweep with its own digest: %v", err)
	}
	if removed != 9 {
		t.Fatalf("the sweep removed %d, want 9 (both runs' containers, networks and images): %v", removed, daemon.removals())
	}
	remaining := daemon.remaining()
	if joined := strings.Join(remaining, " "); joined != "other-ca other-net other-image:latest" {
		t.Fatalf("the sweep must leave another application's objects and nothing else; remaining: %v", remaining)
	}
}

// TestDownRemovesWhatARunsOwnStopWouldAlsoRemoveKeepsTheStopGone is the shape an
// operator produces when it removes a run's network by hand while the run is still
// alive: the run's own stop then reads Docker's answer naming the network, and that
// answer is the object being gone, not a failure.
func TestMissingResourceNamesTheObject(t *testing.T) {
	if !missingResource("Error response from daemon: network r7-example-net not found", "network") {
		t.Fatal("a network Docker names as not found must read as gone")
	}
	if !missingResource("No such container: r7-example-fn", "container") {
		t.Fatal("a container Docker names as missing must read as gone")
	}
	if missingResource("Error response from daemon: network r7-example-net is in use", "network") {
		t.Fatal("a network in use is not gone")
	}
	if missingResource("removal of network r7-example-net failed: not found in the network database", "network") {
		// The verdict is not the last thing Docker said, so this invocation reports it
		// instead of guessing: only the trailing form is Docker's "the object is gone".
		t.Fatal("only the trailing verdict reads as gone")
	}
}

// ADV-1420-10: a removal the daemon refuses is reported and not counted. `down`
// reports what it removed, so an image it could not remove must not be added to that
// number: the operator reads how much of the run is still on the engine from the
// count, and the line names the image that is still there.
func TestDownDoesNotCountAnImageItCouldNotRemove(t *testing.T) {
	base := testBase(t)
	runner := newDownRunner(t, base, "alpha", "lane:alpha:aaaa")
	daemon, want := twoLaneRuns(runner)
	runner.docker = daemon.docker()
	daemon.refuseRemoval["lane-a-image:latest"] = true

	removed, err := runner.Down(context.Background())
	if err != nil {
		t.Fatalf("down in lane alpha: %v", err)
	}
	if removed != len(want)-1 {
		t.Fatalf("down counted %d object(s) removed; it removed %d and the daemon refused one (%v)", removed, len(want)-1, daemon.removals())
	}
	report := mustSyncBuffer(t, runner.options.Stdout).String()
	if !strings.Contains(report, "image lane-a-image:latest of run run-a was not removed") {
		t.Fatalf("down did not report the image it could not remove: %q", report)
	}
	remaining := strings.Join(daemon.remaining(), " ")
	if !strings.Contains(remaining, "lane-a-image:latest") {
		t.Fatalf("the image the daemon refused is gone from the engine: remaining %v", daemon.remaining())
	}
	// The rest of the run went: the refusal is one object, not a reason to stop.
	for _, survivor := range []string{"lane-a-ca", "lane-a-cb", "lane-a-cc", "lane-a-net"} {
		if strings.Contains(remaining, survivor) {
			t.Fatalf("down left %s behind after one refused removal: remaining %v", survivor, daemon.remaining())
		}
	}
}

// ADV-1420-11, the engine half: a lane and a run whose identifiers are a prefix of
// another's are still two identifiers. The run in `a-lane` goes and the run in
// `a-lane-two` stays, containers and networks alike.
func TestDownKeepsLanesAndRunsThatShareAPrefix(t *testing.T) {
	base := testBase(t)
	runner := newDownRunner(t, base, "a-lane", "lane:a-lane:1111")
	daemon := newDownDaemon()
	daemon.addRun("short", runner.appHash, "a-lane", "lane:a-lane:1111", 2)
	daemon.addRun("long", runner.appHash, "a-lane-two", "lane:a-lane-two:2222", 2)
	runner.docker = daemon.docker()

	removed, err := runner.Down(context.Background())
	if err != nil {
		t.Fatalf("down in lane a-lane: %v", err)
	}
	if removed != 4 {
		t.Fatalf("down removed %d object(s), want the short lane's four (%v)", removed, daemon.removals())
	}
	remaining := strings.Join(daemon.remaining(), " ")
	for _, survivor := range []string{"long-ca", "long-cb", "long-net", "long-image:latest"} {
		if !strings.Contains(remaining, survivor) {
			t.Fatalf("down removed %s of the lane a-lane-two, whose id only shares a prefix: remaining %v", survivor, daemon.remaining())
		}
	}
	if strings.Contains(remaining, "short-") {
		t.Fatalf("down left the short lane's own objects behind: remaining %v", daemon.remaining())
	}
}

// ADV-1420-11, the run-record half: two leftover run directories whose names share a
// prefix are two runs. `down` names both and removes nothing; directed at one lane it
// removes that lane's run and leaves the sibling's objects standing.
func TestDownKeepsLeftoverRunDirectoriesThatShareAPrefix(t *testing.T) {
	base := testBase(t)
	runner := newDownRunner(t, base, "", "")
	daemon := newDownDaemon()
	daemon.addRun("short", runner.appHash, "a-lane", "lane:a-lane:1111", 1)
	daemon.addRun("long", runner.appHash, "a-lane-two", "lane:a-lane-two:2222", 1)
	runner.docker = daemon.docker()
	runsRoot := filepath.Join(runner.options.ScratchDir, "runs")
	for _, name := range []string{"a-lane", "a-lane-two"} {
		directory := filepath.Join(runsRoot, runner.appHash+"-"+name)
		record := &RunOwnerRecord{
			Version:   LaneRecordVersion,
			Kind:      RunOwnerKind,
			RunID:     runner.appHash + "-" + name,
			Root:      directory,
			Owner:     LaneOwner{PID: testDeadPID, StartedAt: testOldInstant, Marker: "run:" + name + ":0011223344556677"},
			CreatedAt: testOldInstant,
		}
		encoded, err := record.JSON()
		if err != nil {
			t.Fatalf("encode the leftover record for %s: %v", name, err)
		}
		writeBookFile(t, filepath.Join(directory, runOwnerFileName), encoded)
	}

	if _, err := runner.Down(context.Background()); err == nil ||
		!strings.Contains(err.Error(), "a-lane") || !strings.Contains(err.Error(), "a-lane-two") {
		t.Fatalf("down over two runs whose ids share a prefix did not name both: %v", err)
	}
	if removed := daemon.removals(); len(removed) != 0 {
		t.Fatalf("a refused selection removed %v", removed)
	}

	// Directed at one lane, exactly that lane's run goes. The lane selection is the
	// one this invocation was given, which is what `--lane` sets.
	runner.options.Lane = "a-lane"
	runner.options.LaneMarker = "lane:a-lane:1111"
	if removed, err := runner.Down(context.Background()); err != nil || removed != 3 {
		t.Fatalf("down --lane a-lane removed %d object(s): %v", removed, err)
	}
	remaining := strings.Join(daemon.remaining(), " ")
	if !strings.Contains(remaining, "long-ca") || !strings.Contains(remaining, "long-net") || !strings.Contains(remaining, "long-image:latest") {
		t.Fatalf("down --lane a-lane touched the run in lane a-lane-two: remaining %v", daemon.remaining())
	}
	// `down` never deletes run scratch: both records are still there to be read.
	for _, name := range []string{"a-lane", "a-lane-two"} {
		if _, err := os.Lstat(filepath.Join(runsRoot, runner.appHash+"-"+name, runOwnerFileName)); err != nil {
			t.Fatalf("down removed the run record of %s: %v", name, err)
		}
	}
}

// ADV-1420-11, the directory half: a run whose id shares a prefix with a sibling's
// removes its own directory and leaves the sibling's tree and its owner record exactly
// as they were.
func TestRunCleanupKeepsADirectoryWhoseIDSharesAPrefix(t *testing.T) {
	base := testBase(t)
	runner, log := newScopedTestRunner(t, base)
	runsRoot := filepath.Dir(runner.scratchRoot)
	sibling := seedScratchSibling(t, runsRoot, runner.appHash+"-a-lane", 40, false)
	siblingRecord := filepath.Join(sibling, runOwnerFileName)
	writeBookFile(t, siblingRecord, []byte("{\"run_id\":\"a-lane\",\"marker\":\"run:a-lane:0011223344556677\"}\n"))
	siblingFiles := countFiles(t, sibling)

	// The run's own directory is the one whose id shares the sibling's prefix.
	runner.runID = "a-lane-two"
	runner.scratchRoot = filepath.Join(runsRoot, runner.appHash+"-a-lane-two")
	runner.scratch = filepath.Join(runner.scratchRoot, workDirName)
	for _, directory := range []string{runner.scratchRoot, runner.scratch} {
		if err := os.MkdirAll(directory, 0o750); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(runner.scratch, "own.txt"), []byte("own\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := runner.markOwnRunDirectory(); err != nil {
		t.Fatalf("write the run's own owner record: %v", err)
	}

	runner.CleanScratch()

	if message := log.String(); message != "" {
		t.Fatalf("cleaning the run's own directory reported %q", message)
	}
	if _, err := os.Lstat(runner.scratchRoot); !os.IsNotExist(err) {
		t.Fatalf("the run's own directory survived its cleanup: %v", err)
	}
	if _, err := os.Lstat(sibling); err != nil {
		t.Fatalf("the sibling whose id shares the run's prefix was removed: %v", err)
	}
	if got := countFiles(t, sibling); got != siblingFiles {
		t.Fatalf("the sibling holds %d file(s), want the %d it had", got, siblingFiles)
	}
	if body, err := os.ReadFile(siblingRecord); err != nil || !strings.Contains(string(body), "run:a-lane:0011223344556677") { //nolint:gosec // the path is the sibling this test just wrote under its own home
		t.Fatalf("the sibling's owner record was rewritten or removed: %v (%q)", err, body)
	}
}
