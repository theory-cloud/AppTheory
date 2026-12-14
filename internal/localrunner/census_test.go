package localrunner

import (
	"context"
	"encoding/json"
	"os"
	"strings"
	"testing"
	"time"
)

// The census report as a harness reads it: one line per class and per owner
// state, the total last, and the marker's verdict after it. The report removes
// nothing, so its only observable behavior is this text and the two predicates
// a harness exits on.

// censusTestReport is a book with one live lane and one dead run directory.
func censusTestReport() *CensusReport {
	return &CensusReport{
		Engine:     testEngine,
		EngineNote: "read from the daemon",
		LanesRoot:  "/tmp/lanes",
		CacheRoot:  "/tmp/cache",
		Classes: []CensusClass{
			{
				Class: BookLane,
				Count: 2,
				Bytes: 4096,
				States: []CensusState{
					{State: BookStateLive, Count: 1, Bytes: 2048},
					{State: BookStateDead, Count: 1, Bytes: 2048},
				},
			},
			{Class: BookRunDirectory, Count: 1, Bytes: 512, States: []CensusState{{State: BookStateDead, Count: 1, Bytes: 512}}},
		},
		Total: CensusClass{Class: "total", Count: 3, Bytes: 4608, States: []CensusState{{State: BookStateLive, Count: 1, Bytes: 2048}, {State: BookStateDead, Count: 2, Bytes: 2560}}},
	}
}

// TestTheCensusPrintsEveryClassStateAndTotal states the report's shape: the
// engine and the book are named once, every class carries its own count and
// bytes, every state is printed under its class, and the total comes last with
// its own states.
func TestTheCensusPrintsEveryClassStateAndTotal(t *testing.T) {
	report := censusTestReport()
	var out strings.Builder
	report.Print(&out)
	text := out.String()

	for _, want := range []string{
		"engine: " + testEngine + " (read from the daemon)",
		"book:   /tmp/lanes",
		"reads:  the book; removes nothing",
		"lane                  2 item(s)         4096 bytes",
		"  live            1 item(s)         2048 bytes",
		"  dead            1 item(s)         2048 bytes",
		"run-directory         1 item(s)          512 bytes",
		"total                 3 item(s)         4608 bytes",
	} {
		if !strings.Contains(text, want) {
			t.Fatalf("the census did not print %q:\n%s", want, text)
		}
	}
	// A report that names no marker says nothing about one.
	if strings.Contains(text, "marker") {
		t.Fatalf("a census with no marker printed a marker line:\n%s", text)
	}
	if report.CensusFails() {
		t.Fatal("a census that named no marker reported a failure")
	}
}

// TestTheCensusNamesWhatStillCarriesTheMarker states the verdict a harness exits
// on: with a marker and something carrying it the text names each item and the
// census fails; with nothing carrying it the text says so and the census passes.
func TestTheCensusNamesWhatStillCarriesTheMarker(t *testing.T) {
	report := censusTestReport()
	report.Marker = "ex-checkout-1"
	report.Marked = []*BookItem{
		{Identity: "lane ex-checkout-1-a", Class: BookLane, State: BookStateLive},
		{Identity: "run ex-checkout-1-b", Class: BookRunDirectory, State: BookStateDead},
	}
	var out strings.Builder
	report.Print(&out)
	text := out.String()
	if !strings.Contains(text, `marker "ex-checkout-1": 2 item(s) still carry it`) {
		t.Fatalf("the census did not report the two marked items:\n%s", text)
	}
	for _, want := range []string{
		"lane ex-checkout-1-a class=lane state=live",
		"run ex-checkout-1-b class=run-directory state=dead",
	} {
		if !strings.Contains(text, want) {
			t.Fatalf("the census did not print the marked item %q:\n%s", want, text)
		}
	}
	if !report.MarkedRemain() || !report.CensusFails() {
		t.Fatal("a census whose marker is still carried reported that it is not")
	}

	// The same marker over a book that no longer carries it.
	clean := censusTestReport()
	clean.Marker = "ex-checkout-1"
	out.Reset()
	clean.Print(&out)
	if !strings.Contains(out.String(), `marker "ex-checkout-1": nothing carrying it remains`) {
		t.Fatalf("the census did not say the marker is gone:\n%s", out.String())
	}
	if clean.MarkedRemain() || clean.CensusFails() {
		t.Fatal("a census whose marker is gone reported a failure")
	}
}

// TestTheCensusReadsOnePrivateBook states the census end to end over a book this
// test built: it names the engine it was given, counts the four classes, reports the
// marker's verdict, and removes nothing.
func TestTheCensusReadsOnePrivateBook(t *testing.T) {
	book := newTestBook(t)
	book.lane(t, "census-lane", testDeadPID, testOldInstant, testOldInstant, testEngine)
	book.claim(t, "41000-41063", "census-lane")
	book.run(t, "census-run", testDeadPID, testOldInstant, testOldInstant, "ex-census-1")

	report, err := Census(&CensusRequest{
		LaneRoot: book.lanes,
		EngineID: testEngine,
		Now:      book.now,
		exists:   book.exists,
		engine: func(context.Context) (string, error) {
			t.Fatal("a named engine asked the daemon")
			return "", nil
		},
	})
	if err != nil {
		t.Fatalf("read the census: %v", err)
	}
	if report.Engine != testEngine {
		t.Fatalf("the census named engine %q", report.Engine)
	}
	if report.Removes != "nothing" {
		t.Fatalf("the census removes %q", report.Removes)
	}
	if report.ReadAt != book.now.Format(laneInstantLayout) {
		t.Fatalf("the census was read at %q, want the instant it was given", report.ReadAt)
	}
	// Two lanes' worth of items plus the run directory: one lane, one claim, one
	// run directory, each counted in its own class.
	byClass := map[BookItemClass]CensusClass{}
	for _, class := range report.Classes {
		byClass[class.Class] = class
	}
	for _, want := range []struct {
		class BookItemClass
		count int
	}{{BookLane, 1}, {BookPortClaim, 1}, {BookRunDirectory, 1}} {
		got, ok := byClass[want.class]
		if !ok || got.Count != want.count {
			t.Fatalf("class %q reported %d item(s), want %d", want.class, got.Count, want.count)
		}
	}
	if report.Total.Count != 3 {
		t.Fatalf("the census total is %d item(s), want 3", report.Total.Count)
	}
	// Every class reports all four owner states, even at zero, so two censuses of
	// one book are comparable line by line.
	for _, class := range report.Classes {
		if len(class.States) != len(censusStates) {
			t.Fatalf("class %q reports %d state(s), want %d", class.Class, len(class.States), len(censusStates))
		}
	}
	// The run directory carries the harness marker, so naming it finds it.
	marked, markedErr := Census(&CensusRequest{
		LaneRoot: book.lanes,
		EngineID: testEngine,
		Now:      book.now,
		Marker:   "ex-census-1",
		exists:   book.exists,
	})
	if markedErr != nil {
		t.Fatalf("read the marked census: %v", markedErr)
	}
	if !marked.CensusFails() || len(marked.Marked) != 1 {
		t.Fatalf("the marked census reported %d marked item(s), fails=%v", len(marked.Marked), marked.CensusFails())
	}
	// A marker nothing carries asks and passes.
	clean, cleanErr := Census(&CensusRequest{
		LaneRoot: book.lanes,
		EngineID: testEngine,
		Now:      book.now,
		Marker:   "ex-nothing-here",
		exists:   book.exists,
	})
	if cleanErr != nil {
		t.Fatalf("read the clean census: %v", cleanErr)
	}
	if clean.CensusFails() || len(clean.Marked) != 0 {
		t.Fatalf("a census whose marker is absent reported %d marked item(s)", len(clean.Marked))
	}
}

// TestAnItemCarriesItsMarkerInEveryRecordItHas states where a harness's marker is
// looked for: the item's identity, its path, its owner record's marker, and the
// harness marker its own record kept. A marker it does not carry is not found in
// any of them.
func TestAnItemCarriesItsMarkerInEveryRecordItHas(t *testing.T) {
	cases := []struct {
		name string
		item *BookItem
		want bool
	}{
		{"identity", &BookItem{Identity: "lane ex-1-a"}, true},
		{"path", &BookItem{Path: "/cache/runs/ex-1-a"}, true},
		{"owner", &BookItem{Identity: "lane a", Owner: &LaneOwner{Marker: "lane:ex-1:00"}}, true},
		{"harness", &BookItem{Identity: "run a", Harness: "ex-1"}, true},
		{"neither", &BookItem{Identity: "lane a", Path: "/cache/runs/a"}, false},
	}
	for _, item := range cases {
		if got := itemCarriesMarker(item.item, "ex-1"); got != item.want {
			t.Fatalf("the %s item answered %v, want %v", item.name, got, item.want)
		}
	}
}

// TestAdryPruneLeavesAReceiptWithoutADirection states what a receipt carries: it is
// written for a prune that applied nothing, it names the plan's digest and the
// window, it records no direction when the prune had none, and it carries one when
// the prune was applied under a direction.
func TestADryPruneLeavesAReceiptWithoutADirection(t *testing.T) {
	book := newTestBook(t)
	result := &PruneResult{
		Engine:    testEngine,
		Window:    time.Hour,
		LanesRoot: book.lanes,
		CacheRoot: book.cache,
		Digest:    "0123456789abcdef",
		Items:     []*BookItem{{Identity: "lane a", Class: BookLane, Action: PruneRemove, Proof: "dead"}},
	}
	path, err := writePruneReceipt(result, &PruneRequest{Now: book.now}, nil)
	if err != nil {
		t.Fatalf("write the dry run's receipt: %v", err)
	}
	body, err := os.ReadFile(path) //nolint:gosec // the receipt path the code under test returned
	if err != nil {
		t.Fatalf("read the receipt: %v", err)
	}
	receipt := &PruneReceipt{}
	if decodeErr := json.Unmarshal(body, receipt); decodeErr != nil {
		t.Fatalf("decode the receipt: %v", decodeErr)
	}
	if receipt.Applied || receipt.Direction != nil {
		t.Fatalf("a dry run's receipt says applied=%v direction=%+v", receipt.Applied, receipt.Direction)
	}
	if receipt.PlanDigest != result.Digest || receipt.Window != time.Hour.String() || receipt.Engine != testEngine {
		t.Fatalf("the receipt is %+v", receipt)
	}
	if receipt.CreatedAt != book.now.Format(laneInstantLayout) {
		t.Fatalf("the receipt was written at %q", receipt.CreatedAt)
	}
	if len(receipt.Removals) != 0 {
		t.Fatalf("a dry run's receipt lists %d removal(s)", len(receipt.Removals))
	}

	// An applied prune carries the direction it was given and its removals.
	applied := &PruneResult{
		Engine: testEngine, Window: time.Hour, LanesRoot: book.lanes, CacheRoot: book.cache,
		Digest: "0123456789abcdef", Applied: true,
		Items: []*BookItem{{Identity: "lane a", Class: BookLane, Action: PruneRemoved, Proof: "removed"}},
	}
	path, err = writePruneReceipt(applied, &PruneRequest{Now: book.now}, &PruneDirection{Record: "/tmp/record.txt", Digest: "0123456789abcdef"})
	if err != nil {
		t.Fatalf("write the applied prune's receipt: %v", err)
	}
	body, err = os.ReadFile(path) //nolint:gosec // the receipt path the code under test returned
	if err != nil {
		t.Fatalf("read the applied receipt: %v", err)
	}
	receipt = &PruneReceipt{}
	if decodeErr := json.Unmarshal(body, receipt); decodeErr != nil {
		t.Fatalf("decode the applied receipt: %v", decodeErr)
	}
	if !receipt.Applied || receipt.Direction == nil || receipt.Direction.Record != "/tmp/record.txt" {
		t.Fatalf("an applied receipt says applied=%v direction=%+v", receipt.Applied, receipt.Direction)
	}
	if len(receipt.Removals) != 1 {
		t.Fatalf("an applied receipt lists %d removal(s), want 1", len(receipt.Removals))
	}
}

// TestTheCensusDefaultsItsContextAndItsInstant states the two defaults a census
// takes: a request with no context and no instant is still answerable, and the
// instant it reports is the one it read the book at.
func TestTheCensusDefaultsItsContextAndItsInstant(t *testing.T) {
	book := newTestBook(t)
	report, err := Census(&CensusRequest{
		LaneRoot: book.lanes,
		EngineID: testEngine,
		exists:   book.exists,
	})
	if err != nil {
		t.Fatalf("read a census with no context and no instant: %v", err)
	}
	readAt, err := time.Parse(laneInstantLayout, report.ReadAt)
	if err != nil {
		t.Fatalf("the census's own instant %q is not in the book's layout: %v", report.ReadAt, err)
	}
	if readAt.After(time.Now().Add(time.Minute)) {
		t.Fatalf("the census reported reading the book at %q, which is in the future", report.ReadAt)
	}
}
