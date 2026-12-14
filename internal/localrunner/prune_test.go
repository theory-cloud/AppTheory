package localrunner

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

// The prune and the census, held to contract local-harness-lane v0.2 L9's
// behavioral table.
//
// Every case here builds a private book under its own temporary home - nothing
// reads or writes the host's cache - and hands the prune its own answers about
// which pids exist, so a case states the book it means instead of depending on
// what happens to be running.

const (
	testEngine      = "test-engine-0001"
	testOtherEngine = "other-engine-0002"
	// testDeadPID is a pid no host reaches: the kernel's own maximum is far below it.
	testDeadPID = 999999
	// testOldInstant is well past every window these cases use.
	testOldInstant = "2026-01-01T00:00:00Z"
)

// testBook is one private book.
type testBook struct {
	root  string
	lanes string
	cache string
	alive map[int]bool
	now   time.Time
}

// newTestBook builds an empty book under the test's own home.
func newTestBook(t *testing.T) *testBook {
	t.Helper()
	ownHome(t)
	root := filepath.Join(t.TempDir(), "book")
	book := &testBook{
		root:  root,
		lanes: filepath.Join(root, "lanes"),
		cache: root,
		alive: map[int]bool{},
		now:   time.Date(2026, 12, 14, 3, 0, 0, 0, time.UTC),
	}
	for _, directory := range []string{book.lanes, filepath.Join(root, "runs"), filepath.Join(root, "arbiter")} {
		if err := os.MkdirAll(directory, 0o750); err != nil {
			t.Fatalf("create the book directory %s: %v", directory, err)
		}
	}
	return book
}

// aliveAt states which pids exist for this book's commands.
func (b *testBook) aliveAt(pids ...int) {
	for _, pid := range pids {
		b.alive[pid] = true
	}
}

func (b *testBook) exists(pid int) bool { return b.alive[pid] }

// lane writes one lane record.
func (b *testBook) lane(t *testing.T, laneID string, pid int, startedAt, createdAt, engine string) {
	t.Helper()
	record := &LaneRecord{
		Version:   LaneRecordVersion,
		Kind:      LaneKind,
		LaneID:    laneID,
		Engine:    LaneEngine{ID: engine, Architecture: "arm64"},
		Hostnames: []string{"app." + laneID + ".localhost"},
		Ports:     LanePorts{First: 41000, Last: 41063},
		StateDir:  filepath.Join(b.root, "state", laneID),
		Owner:     LaneOwner{PID: pid, StartedAt: startedAt, Marker: "lane:" + laneID + ":0011223344556677"},
		CreatedAt: createdAt,
	}
	encoded, err := record.JSON()
	if err != nil {
		t.Fatal(err)
	}
	writeBookFile(t, filepath.Join(b.lanes, laneID, laneRecordFileName), encoded)
}

// claim writes one port-block claim naming a lane.
func (b *testBook) claim(t *testing.T, name, laneID string) {
	t.Helper()
	writeBookFile(t, filepath.Join(b.lanes, laneClaimDirName, name), []byte(laneID+"\n"))
}

// reservation writes one reservation record.
func (b *testBook) reservation(t *testing.T, laneID string, pid int, startedAt, createdAt, engine string) {
	t.Helper()
	record := &Reservation{
		Version:   LaneRecordVersion,
		Kind:      ReservationKind,
		LaneID:    laneID,
		EngineID:  engine,
		Owner:     LaneOwner{PID: pid, StartedAt: startedAt, Marker: "lane:" + laneID + ":0011223344556677"},
		CreatedAt: createdAt,
	}
	encoded, err := json.MarshalIndent(record, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	writeBookFile(t, filepath.Join(b.cache, laneArbiterDirName, engine, laneID+laneRecordSuffix), encoded)
}

// run writes one run directory with its owner record.
func (b *testBook) run(t *testing.T, name string, pid int, startedAt, createdAt, harness string) string {
	t.Helper()
	directory := filepath.Join(b.cache, "runs", name)
	record := &RunOwnerRecord{
		Version:   LaneRecordVersion,
		Kind:      RunOwnerKind,
		RunID:     name,
		Root:      directory,
		Owner:     LaneOwner{PID: pid, StartedAt: startedAt, Marker: "run:" + name + ":0011223344556677"},
		CreatedAt: createdAt,
		Harness:   harness,
	}
	encoded, err := record.JSON()
	if err != nil {
		t.Fatal(err)
	}
	writeBookFile(t, filepath.Join(directory, runOwnerFileName), encoded)
	if err := os.MkdirAll(filepath.Join(directory, workDirName), 0o750); err != nil {
		t.Fatal(err)
	}
	return directory
}

func writeBookFile(t *testing.T, path string, body []byte) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		t.Fatalf("create %s: %v", filepath.Dir(path), err)
	}
	if err := os.WriteFile(path, body, 0o600); err != nil {
		t.Fatalf("write %s: %v", path, err)
	}
}

// prune runs the prune against this book with the window the case names.
func (b *testBook) prune(t *testing.T, window time.Duration, mutate func(*PruneRequest)) *PruneResult {
	t.Helper()
	request := &PruneRequest{
		Context:   context.Background(),
		LaneRoot:  b.lanes,
		EngineID:  testEngine,
		OlderThan: window,
		Now:       b.now,
		Stdout:    os.Stdout,
		exists:    b.exists,
	}
	if mutate != nil {
		mutate(request)
	}
	result, err := Prune(request)
	if err != nil {
		t.Fatalf("prune: %v", err)
	}
	return result
}

// census runs the census against this book.
func (b *testBook) census(t *testing.T, marker string) *CensusReport {
	t.Helper()
	report, err := Census(&CensusRequest{
		Context:  context.Background(),
		LaneRoot: b.lanes,
		EngineID: testEngine,
		Marker:   marker,
		Now:      b.now,
		exists:   b.exists,
	})
	if err != nil {
		t.Fatalf("census: %v", err)
	}
	return report
}

// item finds one item of a plan by its identity.
func (result *PruneResult) item(t *testing.T, identity string) *BookItem {
	t.Helper()
	for _, item := range result.Items {
		if item.Identity == identity {
			return item
		}
	}
	t.Fatalf("the plan holds no item %q; it holds %d item(s)", identity, len(result.Items))
	return nil
}

// actionOf is one item's action in a result, by identity.
func actionOf(t *testing.T, result *PruneResult, identity string) string {
	t.Helper()
	return result.item(t, identity).Action
}

// LN-P1: a dry run lists every item with its class and reason and removes nothing.
func TestPruneDryRunListsEveryItemAndRemovesNothing(t *testing.T) {
	sleepPid := os.Getpid()
	started, err := ProcessStartInstant(sleepPid)
	if err != nil {
		t.Fatalf("read this process's start instant: %v", err)
	}
	book := newTestBook(t)
	book.aliveAt(sleepPid)
	book.lane(t, "dead-lane-0001", testDeadPID, testOldInstant, testOldInstant, testEngine)
	book.lane(t, "live-lane-0001", sleepPid, started, testOldInstant, testEngine)
	book.claim(t, "41000-41063", "dead-lane-0001")
	book.claim(t, "42000-42063", "live-lane-0001")
	book.reservation(t, "dead-lane-0001", testDeadPID, testOldInstant, testOldInstant, testEngine)
	book.reservation(t, "live-lane-0001", sleepPid, started, testOldInstant, testEngine)
	deadRun := book.run(t, "aaaa1111-deadbeef", testDeadPID, testOldInstant, testOldInstant, "")
	liveRun := book.run(t, "bbbb2222-livecafe", sleepPid, started, testOldInstant, "")

	result := book.prune(t, defaultPruneWindow, nil)

	if result.Applied {
		t.Fatal("a prune without --apply applied itself")
	}
	if len(result.Items) != 8 {
		t.Fatalf("the plan holds %d item(s), want 8", len(result.Items))
	}
	for _, item := range result.Items {
		if item.Action != PruneRemove && item.Action != PruneKeep {
			t.Fatalf("%s carries no action: %q", item.Identity, item.Action)
		}
		if strings.TrimSpace(item.Reason) == "" || strings.TrimSpace(string(item.Class)) == "" {
			t.Fatalf("%s carries no class or reason: class=%q reason=%q", item.Identity, item.Class, item.Reason)
		}
	}
	// Nothing was removed: every item still exists on disk.
	for _, path := range []string{
		filepath.Join(book.lanes, "dead-lane-0001"),
		filepath.Join(book.lanes, laneClaimDirName, "41000-41063"),
		filepath.Join(book.cache, laneArbiterDirName, testEngine, "dead-lane-0001.json"),
		deadRun,
		liveRun,
	} {
		if _, statErr := os.Stat(path); statErr != nil {
			t.Fatalf("a dry run removed %s: %v", path, statErr)
		}
	}
	// The lines are the plan: the window and the engine once, then the items.
	if len(result.Lines) != len(result.Items)+2 {
		t.Fatalf("the plan printed %d line(s) for %d item(s), want two more", len(result.Lines), len(result.Items))
	}
	if !strings.HasPrefix(result.Lines[0], "window: ") || !strings.HasPrefix(result.Lines[1], "engine: ") {
		t.Fatalf("the plan does not name the window and the engine first: %q", result.Lines[:2])
	}
}

// LN-P2: an apply removes only the plan's dead items, and a second dry run lists
// none of them. The re-proof itself has its own case below.
func TestPruneApplyRemovesOnlyThePlansDeadItems(t *testing.T) {
	book := newTestBook(t)
	pid := os.Getpid()
	started, err := ProcessStartInstant(pid)
	if err != nil {
		t.Fatal(err)
	}
	book.aliveAt(pid)
	book.lane(t, "dead-lane-0001", testDeadPID, testOldInstant, testOldInstant, testEngine)
	book.lane(t, "live-lane-0001", pid, started, testOldInstant, testEngine)
	book.claim(t, "41000-41063", "dead-lane-0001")
	book.reservation(t, "dead-lane-0001", testDeadPID, testOldInstant, testOldInstant, testEngine)
	book.run(t, "aaaa1111-deadbeef", testDeadPID, testOldInstant, testOldInstant, "")
	book.run(t, "bbbb2222-livecafe", pid, started, testOldInstant, "")

	dry := book.prune(t, defaultPruneWindow, nil)

	record := filepath.Join(t.TempDir(), "direction.txt")
	writeBookFile(t, record, []byte("I direct this prune.\nplan digest: "+dry.Digest+"\n"))
	applied, err := Prune(&PruneRequest{
		Context:   context.Background(),
		LaneRoot:  book.lanes,
		EngineID:  testEngine,
		OlderThan: defaultPruneWindow,
		Now:       book.now,
		Apply:     true,
		Direction: record + pruneDirectionDigest + dry.Digest,
		exists:    book.exists,
	})
	if err != nil {
		t.Fatalf("apply: %v", err)
	}
	if !applied.Applied {
		t.Fatal("the apply did not report itself applied")
	}
	// The dead items went, and only those.
	for _, gone := range []string{
		filepath.Join(book.lanes, "dead-lane-0001"),
		filepath.Join(book.lanes, laneClaimDirName, "41000-41063"),
		filepath.Join(book.cache, laneArbiterDirName, testEngine, "dead-lane-0001.json"),
		filepath.Join(book.cache, "runs", "aaaa1111-deadbeef"),
	} {
		if _, statErr := os.Stat(gone); !os.IsNotExist(statErr) {
			t.Fatalf("%s was in the plan as dead and survived the apply: %v", gone, statErr)
		}
	}
	for _, kept := range []string{
		filepath.Join(book.lanes, "live-lane-0001"),
		filepath.Join(book.cache, "runs", "bbbb2222-livecafe"),
	} {
		if _, statErr := os.Stat(kept); statErr != nil {
			t.Fatalf("%s was not in the plan as dead and was removed: %v", kept, statErr)
		}
	}
	if actionOf(t, applied, filepath.Join(book.cache, "runs", "bbbb2222-livecafe")) != PruneKeep {
		t.Fatal("the live run was not kept")
	}
	// A second dry run lists none of the removed items.
	after := book.prune(t, defaultPruneWindow, nil)
	for _, identity := range []string{
		filepath.Join(book.lanes, "dead-lane-0001"),
		filepath.Join(book.lanes, laneClaimDirName, "41000-41063"),
		filepath.Join(book.cache, laneArbiterDirName, testEngine, "dead-lane-0001.json"),
		filepath.Join(book.cache, "runs", "aaaa1111-deadbeef"),
	} {
		for _, item := range after.Items {
			if item.Identity == identity {
				t.Fatalf("a second dry run still lists the removed %s", identity)
			}
		}
	}
	if len(after.Items) != 2 {
		t.Fatalf("the second plan holds %d item(s), want the 2 the apply kept", len(after.Items))
	}
}

// The re-proof keeps an item whose owner came back between the plan and its removal,
// and says so on the line.
func TestPruneKeepsAnItemWhoseOwnerCameBack(t *testing.T) {
	book := newTestBook(t)
	pid := os.Getpid()
	started, err := ProcessStartInstant(pid)
	if err != nil {
		t.Fatal(err)
	}
	identity := book.run(t, "aaaa1111-deadbeef", pid, started, testOldInstant, "")

	// One call per question: the dry run asks once and is told the pid is gone, the
	// apply's plan asks once and is told the same, and the re-proof asks again and is
	// told the owner is back.
	questions := 0
	exists := func(int) bool {
		questions++
		return questions > 2
	}
	dry, err := Prune(&PruneRequest{
		Context: context.Background(), LaneRoot: book.lanes, EngineID: testEngine,
		OlderThan: defaultPruneWindow, Now: book.now, exists: exists,
	})
	if err != nil {
		t.Fatalf("dry run: %v", err)
	}
	if actionOf(t, dry, identity) != PruneRemove {
		t.Fatal("the dry run did not class the dead run for removal")
	}
	record := filepath.Join(t.TempDir(), "direction.txt")
	writeBookFile(t, record, []byte("plan digest: "+dry.Digest))

	applied, err := Prune(&PruneRequest{
		Context: context.Background(), LaneRoot: book.lanes, EngineID: testEngine,
		OlderThan: defaultPruneWindow, Now: book.now, Apply: true,
		Direction: record + pruneDirectionDigest + dry.Digest, exists: exists,
	})
	if err != nil {
		t.Fatalf("apply: %v", err)
	}
	if _, statErr := os.Stat(identity); statErr != nil {
		t.Fatalf("an item whose owner came back was removed: %v", statErr)
	}
	item := applied.item(t, identity)
	if item.Action != PruneKeep {
		t.Fatalf("an item whose owner came back is %q, want kept", item.Action)
	}
	if !strings.Contains(item.Reason, "is running with the recorded start time") {
		t.Fatalf("the kept line does not say why: %q", item.Reason)
	}
}

// LN-P3: a reservation record whose pid answers is live and is never removed.
func TestPruneKeepsALiveReservationWhateverItsStartTimeReads(t *testing.T) {
	book := newTestBook(t)
	pid := os.Getpid()
	started, err := ProcessStartInstant(pid)
	if err != nil {
		t.Fatal(err)
	}
	book.aliveAt(pid)
	book.reservation(t, "live-lane-0001", pid, started, testOldInstant, testEngine)

	result := book.prune(t, defaultPruneWindow, nil)
	identity := testEngine + "/live-lane-0001"
	item := result.item(t, identity)
	if item.State != BookStateLive || item.Action != PruneKeep {
		t.Fatalf("a reservation whose pid answers is %s/%s, want live/kept: %s", item.State, item.Action, item.Reason)
	}

	applied := book.prune(t, defaultPruneWindow, func(request *PruneRequest) {
		request.Apply = true
		directory := t.TempDir()
		record := filepath.Join(directory, "direction.txt")
		writeBookFile(t, record, []byte(result.Digest))
		request.Direction = record + pruneDirectionDigest + result.Digest
	})
	if actionOf(t, applied, identity) == PruneRemoved {
		t.Fatal("a live reservation was removed")
	}
	if _, statErr := os.Stat(filepath.Join(book.cache, laneArbiterDirName, testEngine, "live-lane-0001.json")); statErr != nil {
		t.Fatalf("a live reservation record was removed: %v", statErr)
	}
}

// LN-P4: a reused pid's record is dead for L5 and is kept, and the line says why.
func TestPruneKeepsAReusedPid(t *testing.T) {
	book := newTestBook(t)
	pid := os.Getpid()
	book.aliveAt(pid)
	// The record names this process but an instant it did not start at.
	book.reservation(t, "reused-lane-01", pid, "2020-01-01T00:00:00Z", testOldInstant, testEngine)

	result := book.prune(t, defaultPruneWindow, nil)
	item := result.item(t, testEngine+"/reused-lane-01")
	if item.State != BookStateDead {
		t.Fatalf("a reused pid is %s for L5, want dead", item.State)
	}
	if item.Void {
		t.Fatal("a reused pid was classed as no process at all")
	}
	if item.Action != PruneKeep {
		t.Fatalf("a reused pid's record was classed %q, want kept", item.Action)
	}
	if !strings.Contains(item.Reason, "reused pid") || !strings.Contains(item.Reason, "kept by the prune") {
		t.Fatalf("the line does not say why: %q", item.Reason)
	}
}

// LN-P5: an unreadable record is reported by both commands and never removed.
func TestPruneAndCensusReportAnUnreadableRecordAndNeverRemoveIt(t *testing.T) {
	book := newTestBook(t)
	broken := filepath.Join(book.cache, laneArbiterDirName, testEngine, "broken-lane-01.json")
	writeBookFile(t, broken, []byte("this is not a record"))

	result := book.prune(t, defaultPruneWindow, nil)
	item := result.item(t, testEngine+"/broken-lane-01")
	if item.State != BookStateUnreadable {
		t.Fatalf("an unreadable record is %s, want unreadable", item.State)
	}
	if item.Action != PruneKeep {
		t.Fatalf("an unreadable record was classed %q", item.Action)
	}

	report := book.census(t, "")
	var unreadable int
	for _, class := range report.Classes {
		for _, state := range class.States {
			if state.State == BookStateUnreadable {
				unreadable += state.Count
			}
		}
	}
	if unreadable != 1 {
		t.Fatalf("the census reports %d unreadable item(s), want 1", unreadable)
	}
	if _, statErr := os.Stat(broken); statErr != nil {
		t.Fatalf("an unreadable record was removed: %v", statErr)
	}
}

// LN-P6: a dead item whose owner record was created inside the window is kept, and
// the same item with a shorter window is removed.
func TestPruneRespectsTheWindow(t *testing.T) {
	book := newTestBook(t)
	fresh := book.now.Add(-1 * time.Hour).Format(laneInstantLayout)
	book.run(t, "cccc3333-fresh0001", testDeadPID, testOldInstant, fresh, "")
	identity := filepath.Join(book.cache, "runs", "cccc3333-fresh0001")

	inside := book.prune(t, 24*time.Hour, nil)
	item := inside.item(t, identity)
	if item.Action != PruneKeep || !strings.Contains(item.Reason, "inside the window") {
		t.Fatalf("an item created inside the window is %q: %s", item.Action, item.Reason)
	}
	older := book.prune(t, 30*time.Minute, nil)
	if actionOf(t, older, identity) != PruneRemove {
		t.Fatalf("the same item with a shorter window is %q, want remove", actionOf(t, older, identity))
	}

	// A window of zero is refused: it would remove an item created now.
	if _, err := Prune(&PruneRequest{
		Context: context.Background(), LaneRoot: book.lanes, EngineID: testEngine,
		OlderThan: -time.Second, Now: book.now, exists: book.exists,
	}); err == nil || !strings.Contains(err.Error(), "not a window") {
		t.Fatalf("a window of zero was not refused: %v", err)
	}
}

// LN-P7: a link where an item should be is neither followed nor removed, and a link
// inside a dead run tree is never followed and is removed with the tree.
func TestPruneNeverFollowsALink(t *testing.T) {
	book := newTestBook(t)
	outside := filepath.Join(t.TempDir(), "outside")
	writeBookFile(t, filepath.Join(outside, "keep.txt"), []byte("not cleanup state\n"))
	link := filepath.Join(book.cache, "runs", "dddd4444-linkitem")
	if err := os.MkdirAll(filepath.Dir(link), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, link); err != nil {
		t.Skipf("this host cannot make a symlink: %v", err)
	}

	result := book.prune(t, defaultPruneWindow, nil)
	item := result.item(t, link)
	if item.Action != PruneKeep {
		t.Fatalf("a link was classed %q", item.Action)
	}
	if _, statErr := os.Lstat(link); statErr != nil {
		t.Fatalf("a link was removed: %v", statErr)
	}
	if _, statErr := os.Stat(filepath.Join(outside, "keep.txt")); statErr != nil {
		t.Fatalf("a link was followed and its target touched: %v", statErr)
	}

	// A link inside a dead run tree: the tree goes as one entry, the link's target
	// survives untouched.
	target := filepath.Join(t.TempDir(), "target")
	writeBookFile(t, filepath.Join(target, "keep.txt"), []byte("not cleanup state\n"))
	nested := book.run(t, "eeee5555-linktree", testDeadPID, testOldInstant, testOldInstant, "")
	if err := os.Symlink(target, filepath.Join(nested, workDirName, "link")); err != nil {
		t.Skipf("this host cannot make a symlink: %v", err)
	}
	dry := book.prune(t, defaultPruneWindow, nil)
	record := filepath.Join(t.TempDir(), "direction.txt")
	writeBookFile(t, record, []byte(dry.Digest))
	if _, err := Prune(&PruneRequest{
		Context: context.Background(), LaneRoot: book.lanes, EngineID: testEngine,
		OlderThan: defaultPruneWindow, Now: book.now, Apply: true,
		Direction: record + pruneDirectionDigest + dry.Digest, exists: book.exists,
	}); err != nil {
		t.Fatalf("apply: %v", err)
	}
	if _, statErr := os.Stat(nested); !os.IsNotExist(statErr) {
		t.Fatalf("a dead run tree holding a link was not removed: %v", statErr)
	}
	if _, statErr := os.Stat(filepath.Join(target, "keep.txt")); statErr != nil {
		t.Fatalf("a link inside a removed tree was followed: %v", statErr)
	}
}

// LN-P8: a run tree with a checkout within it is never removed.
func TestPruneNeverRemovesATreeWithACheckout(t *testing.T) {
	book := newTestBook(t)
	tree := book.run(t, "ffff6666-checkout", testDeadPID, testOldInstant, testOldInstant, "")
	if err := os.MkdirAll(filepath.Join(tree, workDirName, "src", ".git"), 0o750); err != nil {
		t.Fatal(err)
	}

	result := book.prune(t, defaultPruneWindow, nil)
	item := result.item(t, tree)
	if item.Action != PruneKeep {
		t.Fatalf("a tree carrying a checkout was classed %q", item.Action)
	}
	if !strings.Contains(item.Reason, "a checkout lies within it") {
		t.Fatalf("the line does not name the checkout: %q", item.Reason)
	}
	if _, statErr := os.Stat(filepath.Join(tree, workDirName, "src", ".git")); statErr != nil {
		t.Fatalf("the checkout was removed: %v", statErr)
	}
}

// LN-P9: an item with no owner record is classed unknown and never removed.
func TestPruneClassesAnItemWithNoOwnerRecordUnknown(t *testing.T) {
	book := newTestBook(t)
	orphan := filepath.Join(book.cache, "runs", "9999aaaa-orphaned")
	if err := os.MkdirAll(orphan, 0o750); err != nil {
		t.Fatal(err)
	}
	orphanLane := filepath.Join(book.lanes, "no-record-lane")
	if err := os.MkdirAll(orphanLane, 0o750); err != nil {
		t.Fatal(err)
	}
	// A claim whose lane has no record carries no owner it can test either.
	book.claim(t, "43000-43063", "gone-lane-0001")

	result := book.prune(t, defaultPruneWindow, nil)
	for _, identity := range []string{orphan, orphanLane, filepath.Join(book.lanes, laneClaimDirName, "43000-43063")} {
		item := result.item(t, identity)
		if item.State != BookStateUnknown {
			t.Fatalf("%s is %s, want unknown", identity, item.State)
		}
		if item.Action != PruneKeep {
			t.Fatalf("%s was classed %q", identity, item.Action)
		}
	}
	for _, path := range []string{orphan, orphanLane} {
		if _, statErr := os.Stat(path); statErr != nil {
			t.Fatalf("an unknown item was removed: %v", statErr)
		}
	}
}

// LN-P11: the census reports counts and bytes by class and owner state, and removes
// nothing.
func TestCensusReportsByClassAndStateAndRemovesNothing(t *testing.T) {
	book := newTestBook(t)
	pid := os.Getpid()
	started, err := ProcessStartInstant(pid)
	if err != nil {
		t.Fatal(err)
	}
	book.aliveAt(pid)
	book.lane(t, "dead-lane-0001", testDeadPID, testOldInstant, testOldInstant, testEngine)
	book.lane(t, "live-lane-0001", pid, started, testOldInstant, testEngine)
	book.claim(t, "41000-41063", "dead-lane-0001")
	book.reservation(t, "dead-lane-0001", testDeadPID, testOldInstant, testOldInstant, testEngine)
	tree := book.run(t, "aaaa1111-deadbeef", testDeadPID, testOldInstant, testOldInstant, "")
	writeBookFile(t, filepath.Join(tree, workDirName, "payload.bin"), make([]byte, 1024))

	report := book.census(t, "")
	if report.Engine != testEngine {
		t.Fatalf("the census names engine %q, want %q", report.Engine, testEngine)
	}
	byClass := map[BookItemClass]CensusClass{}
	for _, class := range report.Classes {
		byClass[class.Class] = class
	}
	if byClass[BookLane].Count != 2 || byClass[BookPortClaim].Count != 1 ||
		byClass[BookReservation].Count != 1 || byClass[BookRunDirectory].Count != 1 {
		t.Fatalf("the census counts %+v", byClass)
	}
	if byClass[BookRunDirectory].Bytes < 1024 {
		t.Fatalf("the census reports %d bytes for a run holding 1024, want at least 1024", byClass[BookRunDirectory].Bytes)
	}
	states := map[string]int{}
	for _, state := range report.Total.States {
		states[state.State] = state.Count
	}
	if states[BookStateLive] != 1 || states[BookStateDead] != 4 {
		t.Fatalf("the census reports the states %+v, want 1 live and 4 dead", states)
	}
	if report.Total.Count != 5 {
		t.Fatalf("the census reports %d item(s) in total, want 5", report.Total.Count)
	}
	if report.CensusFails() {
		t.Fatal("a census with no marker failed")
	}
	// Nothing was removed.
	for _, path := range []string{
		filepath.Join(book.lanes, "dead-lane-0001"),
		filepath.Join(book.cache, "runs", "aaaa1111-deadbeef"),
	} {
		if _, statErr := os.Stat(path); statErr != nil {
			t.Fatalf("the census removed %s: %v", path, statErr)
		}
	}
}

// The census fails while anything carrying its marker remains, and passes once the
// leftover is gone.
func TestCensusFailsOnALeftoverCarryingItsMarker(t *testing.T) {
	book := newTestBook(t)
	marker := "ex-abcdef12-9f"
	book.run(t, "aaaa1111-deadbeef", testDeadPID, testOldInstant, testOldInstant, marker)
	book.lane(t, "lane-alpha-"+marker, testDeadPID, testOldInstant, testOldInstant, testEngine)

	report := book.census(t, marker)
	if !report.CensusFails() {
		t.Fatal("the census passed while a leftover carried its marker")
	}
	if len(report.Marked) != 2 {
		t.Fatalf("the census names %d marked item(s), want 2", len(report.Marked))
	}
	if err := os.RemoveAll(filepath.Join(book.cache, "runs", "aaaa1111-deadbeef")); err != nil {
		t.Fatal(err)
	}
	if err := os.RemoveAll(filepath.Join(book.lanes, "lane-alpha-"+marker)); err != nil {
		t.Fatal(err)
	}
	if book.census(t, marker).CensusFails() {
		t.Fatal("the census failed after the leftovers were gone")
	}
}

// LN-P13: each removal goes through the ownership proof with its root scoped to the
// one item, and a bare recursive delete on the prune's path fails the repository's
// own guard.
func TestPruneRemovalsGoThroughTheOwnershipProof(t *testing.T) {
	// The guard: the prune's own source carries no bare recursive delete. Its two
	// deletions are the proof (a directory) and os.Remove (a record).
	source, err := os.ReadFile("prune.go")
	if err != nil {
		t.Fatalf("read the prune's source: %v", err)
	}
	if strings.Contains(string(source), "os.RemoveAll") {
		t.Fatal("the prune's source calls os.RemoveAll; every removal must go through the ownership proof")
	}
	for _, required := range []string{"removeOwnedDirectory(", "func removeBookItem("} {
		if !strings.Contains(string(source), required) {
			t.Fatalf("the prune's source does not reach the ownership proof through %s", required)
		}
	}

	// The proof itself refuses a target it does not own, so a removal that reached it
	// with the wrong root would fail rather than delete.
	book := newTestBook(t)
	tree := book.run(t, "aaaa1111-deadbeef", testDeadPID, testOldInstant, testOldInstant, "")
	item := &BookItem{Class: BookRunDirectory, Path: tree, Identity: tree}
	if err := removeBookItem(item); err != nil {
		t.Fatalf("the proof refused an item inside the book: %v", err)
	}
	if !strings.Contains(item.Proof, "removeOwnedDirectory") {
		t.Fatalf("the removal recorded no proof: %q", item.Proof)
	}
	// A record is removed without recursion, and says so.
	record := filepath.Join(book.cache, laneArbiterDirName, testEngine, "dead-lane-0001.json")
	writeBookFile(t, record, []byte("{}"))
	recordItem := &BookItem{Class: BookReservation, Path: record, Identity: testEngine + "/dead-lane-0001"}
	if err := removeBookItem(recordItem); err != nil {
		t.Fatalf("remove a record: %v", err)
	}
	if !strings.Contains(recordItem.Proof, "not recursive") {
		t.Fatalf("the record's removal recorded no proof: %q", recordItem.Proof)
	}
	// A symlinked item is refused by the proof, never followed.
	target := filepath.Join(t.TempDir(), "target")
	writeBookFile(t, filepath.Join(target, "keep.txt"), []byte("x"))
	link := filepath.Join(book.cache, "runs", "dddd4444-linkitem")
	if symlinkErr := os.Symlink(target, link); symlinkErr == nil {
		linkItem := &BookItem{Class: BookRunDirectory, Path: link, Identity: link}
		if err := removeBookItem(linkItem); err == nil {
			t.Fatal("the proof removed a link")
		}
		if _, statErr := os.Stat(filepath.Join(target, "keep.txt")); statErr != nil {
			t.Fatalf("the proof followed a link: %v", statErr)
		}
	}
}

// LN-P14: every item the runner creates carries its owner record from the moment it
// exists, so the census counts no unknown item among them.
func TestCensusCountsNoUnknownAmongWhatTheRunnerCreates(t *testing.T) {
	book := newTestBook(t)
	pid := os.Getpid()
	started, err := ProcessStartInstant(pid)
	if err != nil {
		t.Fatal(err)
	}
	book.aliveAt(pid)
	book.lane(t, "live-lane-0001", pid, started, testOldInstant, testEngine)
	book.claim(t, "41000-41063", "live-lane-0001")
	book.reservation(t, "live-lane-0001", pid, started, testOldInstant, testEngine)
	book.run(t, "aaaa1111-livecafe", pid, started, testOldInstant, "")

	report := book.census(t, "")
	for _, state := range report.Total.States {
		if state.State == BookStateUnknown && state.Count != 0 {
			t.Fatalf("the census counts %d unknown item(s) among what the runner created", state.Count)
		}
	}
	if report.Total.Count != 4 {
		t.Fatalf("the census counts %d item(s), want 4", report.Total.Count)
	}
}

// LN-P15: an apply is refused without a direction, refused when the record is
// missing or does not carry the digest, and names the direction when it goes ahead.
func TestPruneApplyNeedsADirection(t *testing.T) {
	book := newTestBook(t)
	book.run(t, "aaaa1111-deadbeef", testDeadPID, testOldInstant, testOldInstant, "")
	dry := book.prune(t, defaultPruneWindow, nil)

	// Without the flag, and before the book is read: a book that does not exist yet
	// is still refused on the flag alone.
	_, err := Prune(&PruneRequest{
		Context: context.Background(), LaneRoot: filepath.Join(t.TempDir(), "nothing"),
		EngineID: testEngine, OlderThan: defaultPruneWindow, Now: book.now, Apply: true,
	})
	if err == nil || !strings.Contains(err.Error(), "--apply needs --direction") {
		t.Fatalf("an apply without a direction was not refused: %v", err)
	}

	// A record that does not exist.
	_, err = Prune(&PruneRequest{
		Context: context.Background(), LaneRoot: book.lanes, EngineID: testEngine,
		OlderThan: defaultPruneWindow, Now: book.now, Apply: true,
		Direction: filepath.Join(t.TempDir(), "missing.txt") + pruneDirectionDigest + dry.Digest,
		exists:    book.exists,
	})
	if err == nil || !strings.Contains(err.Error(), "cannot be read") {
		t.Fatalf("a missing direction record was not refused: %v", err)
	}

	// A readable record that does not carry the digest.
	record := filepath.Join(t.TempDir(), "direction.txt")
	writeBookFile(t, record, []byte("I looked at a different plan.\n"))
	_, err = Prune(&PruneRequest{
		Context: context.Background(), LaneRoot: book.lanes, EngineID: testEngine,
		OlderThan: defaultPruneWindow, Now: book.now, Apply: true,
		Direction: record + pruneDirectionDigest + dry.Digest, exists: book.exists,
	})
	if err == nil || !strings.Contains(err.Error(), "does not carry the plan digest") {
		t.Fatalf("a record without the digest was not refused: %v", err)
	}

	// A record that carries it: the apply goes ahead, and every line and the receipt
	// name the direction.
	writeBookFile(t, record, []byte("plan digest: "+dry.Digest+"\n"))
	applied, err := Prune(&PruneRequest{
		Context: context.Background(), LaneRoot: book.lanes, EngineID: testEngine,
		OlderThan: defaultPruneWindow, Now: book.now, Apply: true,
		Direction: record + pruneDirectionDigest + dry.Digest, exists: book.exists,
	})
	if err != nil {
		t.Fatalf("apply with a direction: %v", err)
	}
	if applied.Direction != record+pruneDirectionDigest+dry.Digest {
		t.Fatalf("the result names the direction %q", applied.Direction)
	}
	receiptBody, err := os.ReadFile(applied.ReceiptPath)
	if err != nil {
		t.Fatalf("read the receipt: %v", err)
	}
	if !strings.Contains(string(receiptBody), record) || !strings.Contains(string(receiptBody), dry.Digest) {
		t.Fatal("the receipt does not name the direction")
	}
	var printed strings.Builder
	applied.Print(&printed)
	if strings.Count(printed.String(), "direction=") != len(applied.Lines) {
		t.Fatalf("the applied plan does not name the direction on every line:\n%s", printed.String())
	}
}

// LN-P16: a prune from inside a lane's, a run's or a harness row's environment is
// refused and removes nothing.
func TestPruneIsRefusedInsideAnOwnerEnvironment(t *testing.T) {
	book := newTestBook(t)
	tree := book.run(t, "aaaa1111-deadbeef", testDeadPID, testOldInstant, testOldInstant, "")
	for _, variable := range []string{RunMarkerEnv, LaneMarkerEnv, HarnessMarkerEnv} {
		t.Run(variable, func(t *testing.T) {
			t.Setenv(variable, "marker-under-test")
			if _, err := Prune(&PruneRequest{
				Context: context.Background(), LaneRoot: book.lanes, EngineID: testEngine,
				OlderThan: defaultPruneWindow, Now: book.now, Apply: true,
				exists: book.exists,
			}); err == nil || !strings.Contains(err.Error(), variable) {
				t.Fatalf("a prune inside %s was not refused: %v", variable, err)
			}
			if _, err := os.Stat(tree); err != nil {
				t.Fatalf("a refused prune removed %s: %v", tree, err)
			}
		})
	}
}

// LN-P17: every prune writes a receipt naming the plan, the window, the engine, every
// item and removal with its proof, and the caller; and no prune removes one.
func TestPruneWritesAReceiptAndNeverRemovesOne(t *testing.T) {
	book := newTestBook(t)
	tree := book.run(t, "aaaa1111-deadbeef", testDeadPID, testOldInstant, testOldInstant, "")
	dry := book.prune(t, defaultPruneWindow, nil)

	record := filepath.Join(t.TempDir(), "direction.txt")
	writeBookFile(t, record, []byte(dry.Digest))
	applied, err := Prune(&PruneRequest{
		Context: context.Background(), LaneRoot: book.lanes, EngineID: testEngine,
		OlderThan: defaultPruneWindow, Now: book.now, Apply: true,
		Direction: record + pruneDirectionDigest + dry.Digest, exists: book.exists,
	})
	if err != nil {
		t.Fatalf("apply: %v", err)
	}
	// The dry run's receipt and the apply's are both there.
	receipts := make([]string, 0, 2)
	for _, path := range []string{dry.ReceiptPath, applied.ReceiptPath} {
		if path == "" {
			t.Fatal("a prune wrote no receipt")
		}
		if _, statErr := os.Stat(path); statErr != nil {
			t.Fatalf("the receipt %s is missing: %v", path, statErr)
		}
		receipts = append(receipts, path)
	}
	body, err := os.ReadFile(applied.ReceiptPath)
	if err != nil {
		t.Fatal(err)
	}
	receipt := &PruneReceipt{}
	if err := json.Unmarshal(body, receipt); err != nil {
		t.Fatalf("decode the receipt: %v", err)
	}
	if receipt.Kind != PruneReceiptKind || receipt.PlanDigest != dry.Digest {
		t.Fatalf("the receipt is %q with digest %q", receipt.Kind, receipt.PlanDigest)
	}
	if receipt.Window != defaultPruneWindow.String() || receipt.Engine != testEngine {
		t.Fatalf("the receipt names window %q and engine %q", receipt.Window, receipt.Engine)
	}
	if receipt.Direction == nil || receipt.Direction.Record != record {
		t.Fatalf("the receipt names no direction: %+v", receipt.Direction)
	}
	if len(receipt.Removals) != 1 || !strings.Contains(receipt.Removals[0].Proof, "removeOwnedDirectory") {
		t.Fatalf("the receipt records the removals %+v", receipt.Removals)
	}
	if receipt.Caller.PID <= 0 || receipt.Caller.ParentPID <= 0 || receipt.Caller.User == "" || receipt.Caller.BootTime == "" {
		t.Fatalf("the receipt does not record the caller: %+v", receipt.Caller)
	}
	if len(receipt.Items) != len(dry.Items) {
		t.Fatalf("the receipt lists %d item(s), the plan had %d", len(receipt.Items), len(dry.Items))
	}
	// The prune never removes a receipt: a second prune leaves the first one alone.
	book.prune(t, defaultPruneWindow, nil)
	for _, path := range receipts {
		if _, statErr := os.Stat(path); statErr != nil {
			t.Fatalf("a later prune removed the receipt %s: %v", path, statErr)
		}
	}
	if _, err := os.Stat(tree); !os.IsNotExist(err) {
		t.Fatalf("the applied plan did not remove its dead item: %v", err)
	}
}

// LN-P18: the prune reads and removes only the one engine's book.
func TestPruneReadsOnlyOneEnginesBook(t *testing.T) {
	book := newTestBook(t)
	book.reservation(t, "dead-lane-0001", testDeadPID, testOldInstant, testOldInstant, testEngine)
	book.reservation(t, "other-lane-001", testDeadPID, testOldInstant, testOldInstant, testOtherEngine)

	result := book.prune(t, defaultPruneWindow, nil)
	for _, item := range result.Items {
		if strings.Contains(item.Identity, testOtherEngine) {
			t.Fatalf("the plan lists %s, which belongs to another engine", item.Identity)
		}
	}
	dry := result
	record := filepath.Join(t.TempDir(), "direction.txt")
	writeBookFile(t, record, []byte(dry.Digest))
	if _, err := Prune(&PruneRequest{
		Context: context.Background(), LaneRoot: book.lanes, EngineID: testEngine,
		OlderThan: defaultPruneWindow, Now: book.now, Apply: true,
		Direction: record + pruneDirectionDigest + dry.Digest, exists: book.exists,
	}); err != nil {
		t.Fatalf("apply: %v", err)
	}
	other := filepath.Join(book.cache, laneArbiterDirName, testOtherEngine, "other-lane-001.json")
	if _, statErr := os.Stat(other); statErr != nil {
		t.Fatalf("the prune touched another engine's record: %v", statErr)
	}
}

// LN-P19: a direction recorded for another run is refused, and a plan that no longer
// hashes to the named digest is refused and names what changed.
func TestPruneRefusesADirectionForAnotherRun(t *testing.T) {
	book := newTestBook(t)
	book.run(t, "aaaa1111-deadbeef", testDeadPID, testOldInstant, testOldInstant, "")
	dry := book.prune(t, defaultPruneWindow, nil)

	// A direction whose record carries another plan's digest.
	record := filepath.Join(t.TempDir(), "direction.txt")
	other := strings.Repeat("ab", 32)
	writeBookFile(t, record, []byte("plan digest: "+other+"\n"))
	_, err := Prune(&PruneRequest{
		Context: context.Background(), LaneRoot: book.lanes, EngineID: testEngine,
		OlderThan: defaultPruneWindow, Now: book.now, Apply: true,
		Direction: record + pruneDirectionDigest + other, exists: book.exists,
	})
	if err == nil || !strings.Contains(err.Error(), "the plan has changed") {
		t.Fatalf("a direction for another run was not refused: %v", err)
	}

	// A readable record carrying this plan's digest, over a book that has moved.
	writeBookFile(t, record, []byte("plan digest: "+dry.Digest+"\n"))
	book.run(t, "bbbb2222-newcomer0", testDeadPID, testOldInstant, testOldInstant, "")
	_, err = Prune(&PruneRequest{
		Context: context.Background(), LaneRoot: book.lanes, EngineID: testEngine,
		OlderThan: defaultPruneWindow, Now: book.now, Apply: true,
		Direction: record + pruneDirectionDigest + dry.Digest, exists: book.exists,
	})
	if err == nil || !strings.Contains(err.Error(), "the plan has changed") {
		t.Fatalf("a moved plan was not refused: %v", err)
	}
	if !strings.Contains(err.Error(), dry.Digest) {
		t.Fatalf("the refusal does not name the digest it was given: %v", err)
	}
	// Nothing was removed by the refused apply.
	if _, statErr := os.Stat(filepath.Join(book.cache, "runs", "aaaa1111-deadbeef")); statErr != nil {
		t.Fatalf("a refused apply removed an item: %v", statErr)
	}
}

// ADV-1420-09: a lanes root whose cache root would be the filesystem root is refused
// by name, before any of the book is read. Without the refusal `--lane-root /tmp`
// derived `/` as the cache root, so the plan listed every entry of `/tmp` as an
// unknown lane, read `/arbiter/<engine>` and `/runs`, and wrote its receipts in
// `/prune-receipts` - the scan and the write were both operator input's to aim at the
// root.
func TestBookRootsRefusesALanesRootUnderTheFilesystemRoot(t *testing.T) {
	root := string(filepath.Separator)
	for _, laneRoot := range []string{root, filepath.Join(root, "tmp"), filepath.Join(root, "tmp") + string(filepath.Separator) + "."} {
		_, cache, err := bookRoots(laneRoot)
		if err == nil {
			t.Fatalf("%q derived the cache root %q instead of refusing", laneRoot, cache)
		}
		if !strings.Contains(err.Error(), "filesystem root") {
			t.Fatalf("%q was refused for another reason: %v", laneRoot, err)
		}
	}

	// A lanes root with a directory of its own above it still derives that directory as
	// the cache root: the refusal is about the root, not about depth for its own sake.
	holder := t.TempDir()
	lanes, cache, err := bookRoots(filepath.Join(holder, "lanes"))
	if err != nil {
		t.Fatalf("a lanes root with its own cache directory was refused: %v", err)
	}
	if lanes != filepath.Join(holder, "lanes") || cache != holder {
		t.Fatalf("the derived roots are %q and %q, want %q and %q", lanes, cache, filepath.Join(holder, "lanes"), holder)
	}
}

// LN-P20: every plan line identifies its item, its class and its reason; two dry runs
// over different books, or one book with another window or engine, differ; the same
// book, window and engine agree.
func TestPlanDigestIsStableAndTracksTheBook(t *testing.T) {
	book := newTestBook(t)
	book.run(t, "aaaa1111-deadbeef", testDeadPID, testOldInstant, testOldInstant, "")

	first := book.prune(t, defaultPruneWindow, nil)
	second := book.prune(t, defaultPruneWindow, nil)
	if first.Digest != second.Digest {
		t.Fatalf("two dry runs of one book print %q and %q", first.Digest, second.Digest)
	}
	// The digest is the SHA-256 of exactly the lines printed, in order.
	sum := sha256.New()
	for _, line := range first.Lines {
		sum.Write([]byte(line))
		sum.Write([]byte("\n"))
	}
	if want := hex.EncodeToString(sum.Sum(nil)); want != first.Digest {
		t.Fatalf("the digest is %q, the sha256 of the printed lines is %q", first.Digest, want)
	}
	// Every hashed line names its item, its class, its state and the action the prune
	// takes, and carries no commentary: the reason is printed after the line and is
	// outside the digest (ADV-1420-01).
	if len(first.Printed) != len(first.Lines) {
		t.Fatalf("the plan prints %d line(s) and hashes %d", len(first.Printed), len(first.Lines))
	}
	for index, line := range first.Lines[2:] {
		if !strings.Contains(line, " class=") || !strings.Contains(line, " state=") || !strings.Contains(line, " action=") {
			t.Fatalf("a plan line does not identify its item, class, state and action: %q", line)
		}
		if strings.Contains(line, planCommentarySep) || strings.Contains(line, "reason=") {
			t.Fatalf("a hashed plan line carries commentary the digest would cover: %q", line)
		}
		printed := first.Printed[index+2]
		if !strings.HasPrefix(printed, line+planCommentarySep) {
			t.Fatalf("the printed line does not begin with the hashed line: %q then %q", line, printed)
		}
		if reason := strings.TrimPrefix(printed, line+planCommentarySep); strings.TrimSpace(reason) == "" {
			t.Fatalf("the printed line drops why the item is in that state: %q", printed)
		}
	}
	// Another window.
	if other := book.prune(t, time.Hour, nil); other.Digest == first.Digest {
		t.Fatal("another window printed the same digest")
	}
	// The clock does not reach the digest: the same book, read six seconds later, hashes
	// to the same digest while its reason moves by those six seconds. The command-level
	// form of this control - a dry run, its recorded digest, and an apply on the wall
	// clock - is TestPruneDryRunThenApplyUnfrozen.
	later := book.prune(t, defaultPruneWindow, func(request *PruneRequest) {
		request.Now = book.now.Add(6 * time.Second)
	})
	if later.Digest != first.Digest {
		t.Fatalf("the same book read six seconds later printed %q and %q", first.Digest, later.Digest)
	}
	if later.Items[0].Reason == first.Items[0].Reason {
		t.Fatalf("six seconds later the reason is byte-identical, so this case never moved the clock: %q", later.Items[0].Reason)
	}
	// Another engine.
	if other := book.prune(t, defaultPruneWindow, func(request *PruneRequest) {
		request.EngineID = testOtherEngine
	}); other.Digest == first.Digest {
		t.Fatal("another engine printed the same digest")
	}
	// Another book.
	book.run(t, "bbbb2222-otherone", testDeadPID, testOldInstant, testOldInstant, "")
	if other := book.prune(t, defaultPruneWindow, nil); other.Digest == first.Digest {
		t.Fatal("a different book printed the same digest")
	}
}

// A prune that cannot read the engine names what to do about it, and the census
// names the engine it reports.
func TestPruneAndCensusNameTheEngineOrAskForOne(t *testing.T) {
	book := newTestBook(t)
	_, err := Prune(&PruneRequest{
		Context: context.Background(), LaneRoot: book.lanes,
		OlderThan: defaultPruneWindow, Now: book.now, exists: book.exists,
		engine: func(context.Context) (string, error) { return "", os.ErrDeadlineExceeded },
	})
	if err == nil || !strings.Contains(err.Error(), "--engine") {
		t.Fatalf("a prune with no engine and no daemon was not refused with a way forward: %v", err)
	}
	report := book.census(t, "")
	if report.Engine != testEngine {
		t.Fatalf("the census names %q", report.Engine)
	}
}

// TestTheHostBootInstantIsAnInstantTheBookCanCompare states the one fact the prune
// depends on about this host: the boot instant is read, it is an instant in the
// book's own layout, and it is not in the future. A launch time earlier than it is
// a launch from before the machine started, so the prune can call that owner dead.
func TestTheHostBootInstantIsAnInstantTheBookCanCompare(t *testing.T) {
	if runtime.GOOS != "darwin" && runtime.GOOS != "linux" {
		t.Skip("the book's boot reading is defined for darwin and linux only")
	}
	instant, err := bootTime()
	if err != nil {
		t.Fatalf("read the host's boot instant: %v", err)
	}
	parsed, err := time.Parse(laneInstantLayout, instant)
	if err != nil {
		t.Fatalf("the boot instant %q is not in the book's layout: %v", instant, err)
	}
	if parsed.After(time.Now().Add(time.Minute)) {
		t.Fatalf("the boot instant %q is in the future", instant)
	}
	if parsed.Year() < 2001 {
		t.Fatalf("the boot instant %q predates every host this runner supports", instant)
	}
}

// TestTheBookRootsSettleTheTwoRoots states how a prune names the book it reads: an
// explicit lanes root is made absolute and its parent is the cache root (the
// reservation registry's own directory), and an unnamed one comes from the
// runner's own lane root.
func TestTheBookRootsSettleTheTwoRoots(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	lanes, cache, err := bookRoots(filepath.Join(home, "cache", "apptheory-local", "lanes"))
	if err != nil {
		t.Fatalf("settle an explicit lanes root: %v", err)
	}
	if lanes != filepath.Join(home, "cache", "apptheory-local", "lanes") {
		t.Fatalf("lanes root = %q", lanes)
	}
	if cache != filepath.Join(home, "cache", "apptheory-local") {
		t.Fatalf("cache root = %q, want the lanes root's parent", cache)
	}
	// A relative root is made absolute, so a plan's lines name one path.
	working, err := os.Getwd()
	if err != nil {
		t.Fatalf("read the working directory: %v", err)
	}
	lanes, _, err = bookRoots("   ")
	if err != nil {
		t.Fatalf("settle the default lanes root: %v", err)
	}
	if !filepath.IsAbs(lanes) || !strings.HasPrefix(lanes, working) && !strings.HasPrefix(lanes, home) {
		t.Fatalf("the default lanes root %q is not an absolute path under this host's cache or checkout", lanes)
	}
}

// TestThePruneEngineIsNamedOrRead states the engine rule: a caller's name is the
// book, otherwise the daemon's own identifier is read, an empty answer is refused
// rather than turned into a book, and a failure to read is refused with the remedy.
func TestThePruneEngineIsNamedOrRead(t *testing.T) {
	named, err := resolvePruneEngine(context.Background(), &PruneRequest{EngineID: "named-engine", engine: func(context.Context) (string, error) {
		t.Fatal("a named engine asked the daemon")
		return "", nil
	}})
	if err != nil || named != "named-engine" {
		t.Fatalf("named engine = %q, %v", named, err)
	}
	read, err := resolvePruneEngine(context.Background(), &PruneRequest{engine: func(context.Context) (string, error) {
		return testEngine, nil
	}})
	if err != nil || read != testEngine {
		t.Fatalf("read engine = %q, %v", read, err)
	}
	if _, err := resolvePruneEngine(context.Background(), &PruneRequest{engine: func(context.Context) (string, error) {
		return "  ", nil
	}}); err == nil || !strings.Contains(err.Error(), "no engine identifier") {
		t.Fatalf("an empty engine identifier was accepted: %v", err)
	}
	if _, err := resolvePruneEngine(context.Background(), &PruneRequest{engine: func(context.Context) (string, error) {
		return "", errors.New("no daemon")
	}}); err == nil || !strings.Contains(err.Error(), "--engine") {
		t.Fatalf("a failed engine read did not name its remedy: %v", err)
	}
}

// TestAnOwnerIsLiveOnlyWhenItsProcessAnswers states what the book may conclude from
// a pid: no pid and a pid the kernel has finished are dead, this process is live.
func TestAnOwnerIsLiveOnlyWhenItsProcessAnswers(t *testing.T) {
	if processExists(0) || processExists(-1) {
		t.Fatal("a non-positive pid was read as a live owner")
	}
	if !processExists(os.Getpid()) {
		t.Fatal("this process's own pid was read as dead")
	}
	if processExists(testDeadPID) {
		t.Fatalf("the unreachable pid %d was read as live", testDeadPID)
	}
}

// TestAPlanLineRoundsItsDurations states the one rendering rule the plan lines use:
// nothing negative, milliseconds under a second, whole seconds above it.
func TestAPlanLineRoundsItsDurations(t *testing.T) {
	for _, item := range []struct {
		in   time.Duration
		want time.Duration
	}{
		{-5 * time.Second, 0},
		{1500 * time.Microsecond, 2 * time.Millisecond},
		{1500 * time.Millisecond, 2 * time.Second},
		{90 * time.Minute, 90 * time.Minute},
	} {
		if got := roundDuration(item.in); got != item.want {
			t.Fatalf("roundDuration(%v) = %v, want %v", item.in, got, item.want)
		}
	}
}

// TestACheckoutIsFoundOnlyContained states what a removal may conclude about a
// tree: a directory carrying its own .git is that checkout, a directory holding one
// beneath it is that inner checkout, and a tree that holds none is answered as
// holding none rather than resolved to its ancestor.
func TestACheckoutIsFoundOnlyContained(t *testing.T) {
	root := t.TempDir()
	inner := filepath.Join(root, "tree")
	if mkdirErr := os.MkdirAll(filepath.Join(inner, ".git"), 0o750); mkdirErr != nil {
		t.Fatalf("make the checkout: %v", mkdirErr)
	}
	found, err := containedCheckoutOrSelf(inner)
	if err != nil {
		t.Fatalf("find the checkout at its root: %v", err)
	}
	if found != inner {
		t.Fatalf("the checkout at %q was found at %q", inner, found)
	}
	// A directory that holds a checkout below it names that inner checkout.
	outer := t.TempDir()
	nested := filepath.Join(outer, "trees", "one")
	if mkdirErr := os.MkdirAll(filepath.Join(nested, ".git"), 0o750); mkdirErr != nil {
		t.Fatalf("make the nested checkout: %v", mkdirErr)
	}
	found, err = containedCheckoutOrSelf(outer)
	if err != nil {
		t.Fatalf("find the nested checkout: %v", err)
	}
	if found != nested {
		t.Fatalf("the nested checkout was found at %q, want %q", found, nested)
	}
	// A tree above a checkout is not that checkout: only what is below counts.
	nestedUnder := filepath.Join(inner, "a", "b")
	if mkdirErr := os.MkdirAll(nestedUnder, 0o750); mkdirErr != nil {
		t.Fatalf("make the directory above no checkout: %v", mkdirErr)
	}
	found, err = containedCheckoutOrSelf(nestedUnder)
	if err != nil {
		t.Fatalf("walk a directory above no checkout: %v", err)
	}
	if found != "" {
		t.Fatalf("a directory holding no checkout answered %q", found)
	}
}

// TestReprovingAnItemSaysWhyItIsKeptOrRemoved states the second proof a prune makes
// over every item before it removes anything: the item's own record is read again,
// and an item whose owner record cannot be read is kept with the reason rather than
// removed on the strength of the first reading.
func TestReprovingAnItemSaysWhyItIsKeptOrRemoved(t *testing.T) {
	book := newTestBook(t)
	// A lane whose owner pid no host reaches is dead, and its own proof says which
	// process it was.
	book.lane(t, "dead-lane", testDeadPID, testOldInstant, testOldInstant, testEngine)
	dead := &BookItem{
		Class:  BookLane,
		Path:   filepath.Join(book.lanes, "dead-lane"),
		Reason: "admits a live reservation",
	}
	action, reason := reproveBookItem(dead, book.lanes, book.exists, book.now, time.Hour)
	if action != PruneRemove {
		t.Fatalf("a dead lane's own proof = %q %q, want it removed", action, reason)
	}
	if !strings.Contains(reason, fmt.Sprint(testDeadPID)) {
		t.Fatalf("the reason %q does not name the owner pid", reason)
	}
	if dead.Owner == nil || dead.Owner.PID != testDeadPID {
		t.Fatalf("the second reading did not carry the owner: %+v", dead.Owner)
	}

	// An item that is already gone is removable: there is nothing left to prove.
	gone := &BookItem{Class: BookLane, Path: filepath.Join(book.lanes, "absent"), Reason: "was dead"}
	action, reason = reproveBookItem(gone, book.lanes, book.exists, book.now, time.Hour)
	if action != PruneRemove || !strings.Contains(reason, "already gone") {
		t.Fatalf("an absent item's proof = %q %q", action, reason)
	}

	// A lane directory with no readable record is kept: the item cannot be proved
	// dead, so it is not removed.
	unreadable := filepath.Join(book.lanes, "no-record")
	if err := os.MkdirAll(unreadable, 0o750); err != nil {
		t.Fatalf("make the unreadable lane: %v", err)
	}
	item := &BookItem{Class: BookLane, Path: unreadable, Reason: "was dead"}
	action, reason = reproveBookItem(item, book.lanes, book.exists, book.now, time.Hour)
	if action != PruneKeep || !strings.Contains(reason, "no owner record") {
		t.Fatalf("an unreadable record's proof = %q %q", action, reason)
	}
	if item.State != BookStateUnknown {
		t.Fatalf("the item's state is %q after an unreadable record", item.State)
	}

	// A port-block claim names its lane; a claim whose lane has no record cannot
	// be proved dead either.
	book.claim(t, "41000-41063", "missing-lane")
	claim := &BookItem{Class: BookPortClaim, Path: filepath.Join(book.lanes, laneClaimDirName, "41000-41063")}
	action, reason = reproveBookItem(claim, book.lanes, book.exists, book.now, time.Hour)
	if action != PruneKeep || !strings.Contains(reason, "cannot be read") {
		t.Fatalf("a claim naming no lane's proof = %q %q", action, reason)
	}

	// A run directory whose owner record is absent is kept for the same reason.
	loose := filepath.Join(book.cache, "runs", "unowned")
	if err := os.MkdirAll(loose, 0o750); err != nil {
		t.Fatalf("make the unowned run directory: %v", err)
	}
	action, reason = reproveBookItem(&BookItem{Class: BookRunDirectory, Path: loose}, book.lanes, book.exists, book.now, time.Hour)
	if action != PruneKeep || !strings.Contains(reason, "no owner record") {
		t.Fatalf("an unowned run directory's proof = %q %q", action, reason)
	}

	// A class this runner cannot read an owner record for is kept and named.
	action, reason = reproveBookItem(&BookItem{Class: "mystery", Path: book.root}, book.lanes, book.exists, book.now, time.Hour)
	if action != PruneKeep || !strings.Contains(reason, "no owner record") {
		t.Fatalf("an unknown class's proof = %q %q", action, reason)
	}
}

// TestRemovingOneItemSaysWhatItRemoved states the one removal path a prune has: a
// file is removed not recursively, a directory through the owned-directory proof, a
// link is refused outright because a link is not the item it points at, and an item
// that is already gone is not an error.
func TestRemovingOneItemSaysWhatItRemoved(t *testing.T) {
	book := newTestBook(t)
	book.claim(t, "41000-41063", "any-lane")
	claim := &BookItem{Class: BookPortClaim, Path: filepath.Join(book.lanes, laneClaimDirName, "41000-41063")}
	if err := removeBookItem(claim); err != nil {
		t.Fatalf("remove a claim file: %v", err)
	}
	if !strings.HasPrefix(claim.Proof, "os.Remove") {
		t.Fatalf("the claim's proof is %q", claim.Proof)
	}
	if _, err := os.Lstat(claim.Path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("the claim survived its removal: %v", err)
	}

	// An item that is already gone is a no-op that says so.
	gone := &BookItem{Class: BookPortClaim, Path: claim.Path}
	if err := removeBookItem(gone); err != nil {
		t.Fatalf("remove an absent item: %v", err)
	}
	if gone.Proof != "already gone" {
		t.Fatalf("an absent item's proof is %q", gone.Proof)
	}

	// A link is refused: the prune removes what it proved, never what a link points
	// at.
	target := filepath.Join(book.root, "outside")
	if err := os.MkdirAll(target, 0o750); err != nil {
		t.Fatalf("make the link target: %v", err)
	}
	link := filepath.Join(book.lanes, "linked-claim")
	if err := os.Symlink(target, link); err != nil {
		t.Fatalf("make the link: %v", err)
	}
	if err := removeBookItem(&BookItem{Class: BookPortClaim, Path: link}); err == nil {
		t.Fatal("a link was removed")
	}
	if _, err := os.Lstat(link); err != nil {
		t.Fatalf("the link did not survive its refusal: %v", err)
	}
}

// TestAClaimDirectoryIsReadByWhatItHolds states how one claim directory is read: a
// claim that is a link is reported as a link and never followed, a claim whose file
// cannot be read is unknown with the reason, a claim naming a lane with no record is
// unknown with that lane's name, and a claim naming a live lane carries that lane's
// owner.
func TestAClaimDirectoryIsReadByWhatItHolds(t *testing.T) {
	book := newTestBook(t)
	claims := filepath.Join(book.lanes, laneClaimDirName)
	// A live lane and a claim naming it.
	book.lane(t, "claim-lane", 4242, testOldInstant, testOldInstant, testEngine)
	book.claim(t, "42000-42063", "claim-lane")
	// A claim naming a lane with no record at all.
	book.claim(t, "42100-42163", "no-such-lane")
	// A claim that is a link, and a claim that is a directory (never a claim).
	link := filepath.Join(claims, "42200-42263")
	if err := os.Symlink(filepath.Join(book.root, "elsewhere"), link); err != nil {
		t.Fatalf("make a linked claim: %v", err)
	}
	if err := os.MkdirAll(filepath.Join(claims, "42300-42363"), 0o750); err != nil {
		t.Fatalf("make a claim directory: %v", err)
	}
	// A dotted entry is not a claim either.
	if err := os.WriteFile(filepath.Join(claims, ".lock"), []byte("x"), 0o600); err != nil {
		t.Fatalf("make the lock file: %v", err)
	}

	lanes := map[string]*LaneRecord{}
	record, err := LoadLane(book.lanes, "claim-lane")
	if err != nil {
		t.Fatalf("read the lane's own record: %v", err)
	}
	lanes["claim-lane"] = record
	items := readClaimItems(claims, book.lanes, lanes, func(pid int) bool { return pid == 4242 })
	if len(items) != 3 {
		t.Fatalf("the claim directory was read as %d item(s), want 3: %+v", len(items), items)
	}
	byIdentity := map[string]*BookItem{}
	for _, item := range items {
		byIdentity[item.Identity] = item
	}
	// The linked claim is a link, reported and not followed.
	linked, ok := byIdentity[link]
	if !ok || linked.State != BookStateUnknown || !strings.Contains(linked.Reason, "never followed") {
		t.Fatalf("the linked claim was read as %+v", linked)
	}
	// The claim naming no lane is unknown and names it.
	missing := byIdentity[filepath.Join(claims, "42100-42163")]
	if missing == nil || missing.State != BookStateUnknown || !strings.Contains(missing.Reason, "no-such-lane") {
		t.Fatalf("the claim naming no lane was read as %+v", missing)
	}
	// The claim naming the live lane carries that lane's owner.
	held := byIdentity[filepath.Join(claims, "42000-42063")]
	if held == nil || held.Owner == nil || held.Owner.PID != 4242 {
		t.Fatalf("the claim naming a live lane was read as %+v", held)
	}
	if !strings.Contains(held.Reason, "held by lane claim-lane") {
		t.Fatalf("the claim's reason is %q", held.Reason)
	}
}

// TestThePruneKeepsWhatItCannotRemove states the apply's last safeguard: an item the
// plan classed dead whose removal is then refused is kept with the refusal as its
// reason, so a plan can never remove something the removal rules protect.
func TestThePruneKeepsWhatItCannotRemove(t *testing.T) {
	book := newTestBook(t)
	// A run directory that holds a checkout: the single-checkout rule refuses to
	// remove it.
	directory := book.run(t, "locked-run", testDeadPID, testOldInstant, testOldInstant, "")
	if err := os.MkdirAll(filepath.Join(directory, ".git"), 0o750); err != nil {
		t.Fatalf("make the checkout inside the run directory: %v", err)
	}
	dry, err := Prune(&PruneRequest{
		Context: context.Background(), LaneRoot: book.lanes, EngineID: testEngine,
		OlderThan: defaultPruneWindow, Now: book.now, exists: book.exists,
	})
	if err != nil {
		t.Fatalf("dry run: %v", err)
	}
	record := filepath.Join(book.root, "direction.txt")
	if writeErr := os.WriteFile(record, []byte(dry.Digest), 0o600); writeErr != nil { //nolint:gosec // a test fixture
		t.Fatalf("write the direction record: %v", writeErr)
	}
	applied, err := Prune(&PruneRequest{
		Context: context.Background(), LaneRoot: book.lanes, EngineID: testEngine,
		OlderThan: defaultPruneWindow, Now: book.now, Apply: true,
		Direction: record + pruneDirectionDigest + dry.Digest, exists: book.exists,
	})
	if err != nil {
		t.Fatalf("apply: %v", err)
	}
	kept := 0
	for _, item := range applied.Items {
		if item.Path == directory {
			// The single-checkout rule keeps it, and the reason names the checkout.
			if item.Action != PruneKeep || !strings.Contains(item.Reason, "checkout") {
				t.Fatalf("the protected run directory was %q with reason %q", item.Action, item.Reason)
			}
			kept++
		}
	}
	if kept != 1 {
		t.Fatalf("the plan did not carry the protected run directory exactly once")
	}
	if _, err := os.Lstat(filepath.Join(directory, ".git")); err != nil {
		t.Fatalf("the checkout did not survive the apply: %v", err)
	}
}

// TestAClaimThatCannotBeReadIsUnknown states the claim reader's unreadable branch: a
// claim whose file cannot be read is reported unknown with the reason, so it is
// never classed dead on a reading that did not happen.
func TestAClaimThatCannotBeReadIsUnknown(t *testing.T) {
	book := newTestBook(t)
	claims := filepath.Join(book.lanes, laneClaimDirName)
	if err := os.MkdirAll(claims, 0o750); err != nil {
		t.Fatalf("make the claims directory: %v", err)
	}
	unreadable := filepath.Join(claims, "43000-43063")
	if err := os.WriteFile(unreadable, []byte("lane"), 0o000); err != nil {
		t.Fatalf("make the unreadable claim: %v", err)
	}
	items := readClaimItems(claims, book.lanes, map[string]*LaneRecord{}, func(int) bool { return false })
	if len(items) != 1 {
		t.Fatalf("the claim directory was read as %d item(s)", len(items))
	}
	item := items[0]
	if item.State != BookStateUnreadable || !strings.Contains(item.Reason, "could not be read") {
		t.Fatalf("the unreadable claim was read as %+v", item)
	}
}

// TestTheEngineIsReadFromTheDaemonWhenNoneIsNamed states the default engine reader:
// with no name and no injected reader the daemon is asked, and an endpoint that
// answers nothing is refused with the remedy rather than turned into a book name.
func TestTheEngineIsReadFromTheDaemonWhenNoneIsNamed(t *testing.T) {
	if _, err := resolvePruneEngine(context.Background(), &PruneRequest{DockerHost: "unix:///nonexistent/apptheory-prune-test.sock", Arch: "arm64"}); err == nil {
		t.Fatal("an unreachable daemon produced an engine name")
	} else if !strings.Contains(err.Error(), "--engine") {
		t.Fatalf("the refusal %q does not name its remedy", err)
	}
}
