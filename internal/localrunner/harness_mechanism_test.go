package localrunner

import (
	"archive/tar"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// These tests cover the mechanism's edges: the shapes it refuses, the records it
// renders, and the reads it reports rather than guesses. Every fixture is synthetic.

// The lane record and the role address are what a harness in any language reads, so
// their JSON is part of the contract.
func TestLaneRecordsRenderTheirContractShape(t *testing.T) {
	lane := &LaneRecord{
		Version: LaneRecordVersion, Kind: LaneKind, LaneID: "synthetic-lane-a",
		Engine:     LaneEngine{ID: laneTestEngineID, Architecture: "arm64"},
		NamePrefix: "synthetic-lane-a", Hostnames: []string{"alpha.synthetic-lane-a.localhost"},
		Ports: LanePorts{First: 20000, Last: 20063}, StateDir: "/tmp/state",
		Owner:     LaneOwner{PID: 1, StartedAt: "2026-01-01T00:00:00Z", Marker: "lane:synthetic-lane-a:0123456789abcdef"},
		CreatedAt: "2026-01-01T00:00:00Z",
	}
	encoded, err := lane.JSON()
	if err != nil {
		t.Fatalf("render the lane record: %v", err)
	}
	document := map[string]any{}
	if decodeErr := json.Unmarshal(encoded, &document); decodeErr != nil {
		t.Fatalf("decode the lane record: %v", decodeErr)
	}
	if document["kind"] != LaneKind || document["lane_id"] != "synthetic-lane-a" {
		t.Fatalf("lane record = %s", encoded)
	}
	address := &RoleAddress{
		Version: LaneRecordVersion, Kind: RoleAddressKind, LaneID: "synthetic-lane-a", Role: "alpha",
		Address: "https://alpha.synthetic-lane-a.localhost:20000", Commit: laneTestCommit, Tree: laneTestTree,
		Owner: lane.Owner, PublishedAt: "2026-01-01T00:00:00Z",
	}
	encoded, err = address.JSON()
	if err != nil {
		t.Fatalf("render the role address: %v", err)
	}
	if !strings.Contains(string(encoded), "role_address") {
		t.Fatalf("role address = %s", encoded)
	}
}

// The identifier and role shapes the contract names are checked exactly, so a caller
// learns which value to correct.
func TestLaneIdentifierAndRoleShapes(t *testing.T) {
	valid := []string{"lane-1", "synthetic-lane-a", "run-00001234-abcdef01", strings.Repeat("a", 41)}
	for _, laneID := range valid {
		if !LaneIDValid(laneID) {
			t.Fatalf("%q was refused as a lane id", laneID)
		}
	}
	invalid := []string{"", "lane", strings.Repeat("a", 42), "Lane-1", "-lane", "lane_1", "lane.1", "1lane!"}
	for _, laneID := range invalid {
		if LaneIDValid(laneID) {
			t.Fatalf("%q was accepted as a lane id", laneID)
		}
	}
	for _, role := range []string{"alpha", "a-b", "ab"} {
		if !LaneRoleValid(role) {
			t.Fatalf("%q was refused as a role", role)
		}
	}
	for _, role := range []string{"", "a", "Alpha", "1alpha", "alpha_1", strings.Repeat("a", 42)} {
		if LaneRoleValid(role) {
			t.Fatalf("%q was accepted as a role", role)
		}
	}
}

// The lane root and the cache root are one decision, derived in one place.
func TestLaneAndCacheRoots(t *testing.T) {
	home, err := os.UserCacheDir()
	if err != nil {
		t.Fatalf("read the user cache directory: %v", err)
	}
	want := filepath.Join(home, "apptheory-local", "lanes")
	if got, rootErr := LaneRoot(); rootErr != nil || got != want {
		t.Fatalf("LaneRoot() = %q, %v; want %q", got, rootErr, want)
	}
	if got, rootErr := laneRootOr(""); rootErr != nil || got != want {
		t.Fatalf("the default lane root = %q, %v", got, rootErr)
	}
	if got, rootErr := laneRootOr("/tmp/lanes"); rootErr != nil || got != "/tmp/lanes" {
		t.Fatalf("an explicit lane root = %q, %v", got, rootErr)
	}
	cache, err := CacheRoot("")
	if err != nil || cache != filepath.Join(home, "apptheory-local") {
		t.Fatalf("the default cache root = %q, %v", cache, err)
	}
	cache, err = CacheRoot("/tmp/at/lanes")
	if err != nil || cache != "/tmp/at" {
		t.Fatalf("the derived cache root = %q, %v", cache, err)
	}
	if got := laneRootOrRoot("/tmp/at/lanes"); got != "/tmp/at/lanes" {
		t.Fatalf("laneRootOrRoot = %q", got)
	}
}

// Every resource one run creates carries its labels, and a run in a lane carries the
// lane's marker so the lane removes exactly what it started.
func TestJobLabelsCarryTheLaneMarkerOnlyInALane(t *testing.T) {
	outside := jobLabels("run1", "app1", "")
	if _, ok := outside[labelLane]; ok {
		t.Fatalf("a run outside a lane carries a lane marker: %v", outside)
	}
	if outside[labelRun] != "run1" || outside[labelApp] != "app1" || outside[labelManaged] != "true" {
		t.Fatalf("labels = %v", outside)
	}
	inside := jobLabels("run1", "app1", "lane:synthetic-lane-a:0123456789abcdef")
	if inside[labelLane] != "lane:synthetic-lane-a:0123456789abcdef" {
		t.Fatalf("labels = %v", inside)
	}
	if got := laneContainerLabel("lane:synthetic-lane-a:0123456789abcdef"); got != labelLane+"=lane:synthetic-lane-a:0123456789abcdef" {
		t.Fatalf("container label = %q", got)
	}
}

// A lane marker is the runner's own shape, and a marker of another shape is not an
// owner.
func TestLaneMarkersAndOwnerRefusals(t *testing.T) {
	marker, err := LaneMarker("synthetic-lane-a")
	if err != nil {
		t.Fatalf("mint a marker: %v", err)
	}
	if !laneMarkerValid(marker) {
		t.Fatalf("%q is not a marker", marker)
	}
	other, otherErr := LaneMarker("synthetic-lane-a")
	if otherErr != nil || other == marker {
		t.Fatalf("two markers are the same: %q", marker)
	}
	for _, bad := range []string{"", "lane:", "lane:synthetic", "lane:synthetic-lane-a:xyz", "marker:synthetic-lane-a:0123456789abcdef", "lane:synthetic-lane-a:0123456789abcde"} {
		if laneMarkerValid(bad) {
			t.Fatalf("%q was accepted as a marker", bad)
		}
	}
	request := AdmissionRequest{LaneID: "synthetic-lane-a", Owner: &LaneOwner{PID: 0, Marker: marker}}
	if _, ownerErr := admissionOwner(&request, "synthetic-lane-a"); ownerErr == nil {
		t.Fatal("an owner without a pid was accepted")
	}
	request.Owner = &LaneOwner{PID: 1, Marker: "not-a-marker"}
	if _, ownerErr := admissionOwner(&request, "synthetic-lane-a"); ownerErr == nil {
		t.Fatal("an owner without a marker was accepted")
	}
	request.Owner = &LaneOwner{PID: 1, Marker: marker}
	if owner, ownerErr := admissionOwner(&request, "synthetic-lane-a"); ownerErr != nil || owner.Marker != marker {
		t.Fatalf("an owner was refused: %v", ownerErr)
	}
	// This process is its own owner when no lane's record is supplied.
	owner, err := admissionOwner(&AdmissionRequest{}, "synthetic-lane-a")
	if err != nil {
		t.Fatalf("resolve this process as an owner: %v", err)
	}
	if owner.PID != os.Getppid() || !laneMarkerValid(owner.Marker) {
		t.Fatalf("owner = %+v", owner)
	}
}

// The start instant is what liveness compares, and an unusable pid is reported.
func TestProcessStartInstantAndLiveness(t *testing.T) {
	started, err := ProcessStartInstant(os.Getpid())
	if err != nil {
		t.Fatalf("read this process's start instant: %v", err)
	}
	if _, parseErr := time.Parse(laneInstantLayout, started); parseErr != nil {
		t.Fatalf("start instant %q is not an instant: %v", started, parseErr)
	}
	if _, err := ProcessStartInstant(999999999); err == nil {
		t.Fatal("an impossible pid reported a start instant")
	}
	if live, readable := processIsLive(LaneOwner{PID: 999999999, StartedAt: started, Marker: "lane:x:0123456789abcdef"}); live || !readable {
		t.Fatalf("a dead pid = live %t readable %t", live, readable)
	}
	if live, readable := processIsLive(LaneOwner{}); live || !readable {
		t.Fatalf("an empty owner = live %t readable %t", live, readable)
	}
	if live, readable := processIsLive(LaneOwner{PID: os.Getpid(), StartedAt: "1999-01-01T00:00:00Z"}); live || !readable {
		t.Fatalf("a reused pid = live %t readable %t", live, readable)
	}
	if live, readable := processIsLive(LaneOwner{PID: os.Getpid(), StartedAt: started}); !live || !readable {
		t.Fatalf("this process = live %t readable %t", live, readable)
	}
}

// A lane's blocks never overlap, a declared block is respected, and an impossible
// request is refused.
func TestLanePortAllocationBoundsAndRefusals(t *testing.T) {
	root := t.TempDir()
	if err := os.MkdirAll(root, 0o750); err != nil {
		t.Fatalf("create the lane root: %v", err)
	}
	block, err := allocateLanePorts(context.Background(), root, "synthetic-lane-a", 41000, 8)
	if err != nil {
		t.Fatalf("allocate a block: %v", err)
	}
	if block.First != 41000 || block.Last != 41007 {
		t.Fatalf("block = %+v", block)
	}
	if _, err := allocateLanePorts(context.Background(), root, "synthetic-lane-a", 100, 8); err == nil {
		t.Fatal("a block below 1024 was allocated")
	}
	if _, err := allocateLanePorts(context.Background(), root, "synthetic-lane-a", 65500, 64); err == nil {
		t.Fatal("a block past 65535 was allocated")
	}
	// A port another lane declares is not reused.
	blocked := laneTestUp(t, root, "synthetic-lane-b", "alpha")
	first := laneTestUp(t, root, "synthetic-lane-c", "alpha")
	if overlap := blocked.Ports.First <= first.Ports.Last && first.Ports.First <= blocked.Ports.Last; overlap {
		t.Fatalf("two lanes share a port: %+v %+v", blocked.Ports, first.Ports)
	}
	// A block whose first port is above its last is not a block.
	if first.Ports.First > first.Ports.Last {
		t.Fatalf("an empty block was allocated: %+v", first.Ports)
	}
	if lanePortScanStart("synthetic-lane-a", 100000) < 1024 {
		t.Fatal("a scan start below 1024 was derived")
	}
	if laneBlockAvailable(context.Background(), 41000, 2, map[int]string{41001: "someone"}) {
		t.Fatal("a block another lane declares was reported free")
	}
}

// L5 applied to ports: a record left behind by a lane whose owner is gone does not
// hold its block, a record whose owner is live does, and a record that cannot be
// read is skipped rather than crashing the scan.
func TestLiveLanePortsReleasesDeadLanesAndHoldsLiveOnes(t *testing.T) {
	root := t.TempDir()
	live := laneTestUp(t, root, "synthetic-lane-live", "alpha")
	dead := laneTestUp(t, root, "synthetic-lane-dead", "alpha")
	// The record is made dead the way a lane that died leaves it: the owner names a
	// pid and a start instant no process has.
	rewriteLaneOwner(t, root, dead.LaneID, LaneOwner{PID: 999999, StartedAt: "2020-01-01T00:00:00Z", Marker: dead.Owner.Marker})
	if err := os.MkdirAll(filepath.Join(root, "synthetic-lane-broken"), 0o750); err != nil {
		t.Fatalf("create a broken lane directory: %v", err)
	}
	if err := os.WriteFile(filepath.Join(root, "synthetic-lane-broken", laneRecordFileName), []byte("{ not json"), 0o600); err != nil {
		t.Fatalf("write a broken record: %v", err)
	}
	taken, err := liveLanePorts(root, "synthetic-lane-other")
	if err != nil {
		t.Fatalf("collect the declared ports: %v", err)
	}
	if owner, ok := taken[live.Ports.First]; !ok || owner != "synthetic-lane-live" {
		t.Fatalf("a live lane's block is not held: %v", taken)
	}
	if _, ok := taken[dead.Ports.First]; ok {
		t.Fatalf("a dead lane's block is still held: %v", taken)
	}
	if missing, err := liveLanePorts(filepath.Join(root, "does-not-exist"), ""); err != nil || len(missing) != 0 {
		t.Fatalf("a missing root = %v, %v", missing, err)
	}
}

// The claim book, as the allocation scans it: a live lane's claim holds its span, a
// claim whose holder cannot be tested holds, and a dead holder's claim is ignored.
// The null owner is what a legacy record with no owner field looks like: it is dead,
// because a lane's lifetime is the pair of pid and start instant.
func TestClaimScanHoldsLiveAndUnknownClaimsAndIgnoresDeadOnes(t *testing.T) {
	root := t.TempDir()
	live := laneTestUp(t, root, "synthetic-lane-live", "alpha")
	dead := laneTestUp(t, root, "synthetic-lane-dead", "alpha")
	rewriteLaneOwner(t, root, dead.LaneID, LaneOwner{PID: 999999, StartedAt: "2020-01-01T00:00:00Z", Marker: dead.Owner.Marker})
	claims := filepath.Join(root, laneClaimDirName)
	if err := os.MkdirAll(claims, 0o750); err != nil {
		t.Fatalf("create the claims directory: %v", err)
	}
	unknown := LanePorts{First: 52000, Last: 52009}
	if err := os.WriteFile(laneBlockClaimPath(root, unknown), []byte("synthetic-lane-unknown\n"), 0o600); err != nil {
		t.Fatalf("write an unknown holder's claim: %v", err)
	}
	cases := []struct {
		name  string
		ports LanePorts
		hold  bool
	}{
		{"a live lane's claim", LanePorts{First: live.Ports.First + 1, Last: live.Ports.First + 1}, true},
		{"a dead lane's claim", LanePorts{First: dead.Ports.First + 1, Last: dead.Ports.First + 1}, false},
		{"a claim with no owner record", LanePorts{First: 52002, Last: 52003}, true},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			holder, claim, err := overlappingLaneClaim(root, testCase.ports, "synthetic-lane-other")
			if err != nil {
				t.Fatalf("read the claims: %v", err)
			}
			if held := holder != "" || claim != ""; held != testCase.hold {
				t.Fatalf("the claim %+v held = %v, want %v (holder %q, claim %q)", testCase.ports, held, testCase.hold, holder, claim)
			}
		})
	}
	// A dead lane's block is handed out again, and the block it claimed is not.
	reused, err := allocateLanePorts(context.Background(), root, "synthetic-lane-next", dead.Ports.First, dead.Ports.Last-dead.Ports.First+1)
	if err != nil {
		t.Fatalf("allocate beside a dead lane: %v", err)
	}
	if reused.First != dead.Ports.First {
		t.Fatalf("the allocator skipped a dead lane's block: got %+v, want %d", reused, dead.Ports.First)
	}
	// A live lane's block is not.
	if _, err := allocateLanePorts(context.Background(), root, "synthetic-lane-again", live.Ports.First, live.Ports.Last-live.Ports.First+1); err != nil {
		t.Fatalf("allocate beside a live lane: %v", err)
	}
}

// The book the harness reads: every lane and every claim, with the state of its
// owner, and nothing removed.
func TestPortBookReportsDeadClaimsAndKeepsThem(t *testing.T) {
	root := t.TempDir()
	live := laneTestUp(t, root, "synthetic-lane-live", "alpha")
	dead := laneTestUp(t, root, "synthetic-lane-dead", "alpha")
	rewriteLaneOwner(t, root, dead.LaneID, LaneOwner{PID: 999999, StartedAt: "2020-01-01T00:00:00Z", Marker: dead.Owner.Marker})
	book, err := ReadPortBook(root)
	if err != nil {
		t.Fatalf("read the port book: %v", err)
	}
	if len(book.Lanes) != 2 || len(book.Claims) != 2 {
		t.Fatalf("book = %+v", book)
	}
	for _, entry := range book.Claims {
		switch entry.LaneID {
		case live.LaneID:
			if entry.State != BookStateLive || !entry.Holds {
				t.Fatalf("the live lane's claim = %+v", entry)
			}
		case dead.LaneID:
			if entry.State != BookStateDead || entry.Holds {
				t.Fatalf("the dead lane's claim = %+v", entry)
			}
		default:
			t.Fatalf("an unexpected claim holder: %+v", entry)
		}
	}
	// Reading the book removes nothing: the dead lane's claim and record are there.
	if _, statErr := os.Stat(laneBlockClaimPath(root, dead.Ports)); statErr != nil {
		t.Fatalf("reading the book removed a claim: %v", statErr)
	}
	if _, statErr := os.Stat(filepath.Join(root, dead.LaneID, laneRecordFileName)); statErr != nil {
		t.Fatalf("reading the book removed a record: %v", statErr)
	}
}

// rewriteLaneOwner replaces one lane record's owner, which is how a lane that died
// leaves its record behind.
func rewriteLaneOwner(t *testing.T, root, laneID string, owner LaneOwner) {
	t.Helper()
	record, err := LoadLane(root, laneID)
	if err != nil {
		t.Fatalf("load lane %s: %v", laneID, err)
	}
	record.Owner = owner
	encoded, err := record.JSON()
	if err != nil {
		t.Fatalf("render lane %s: %v", laneID, err)
	}
	if err := os.WriteFile(filepath.Join(root, laneID, laneRecordFileName), encoded, 0o600); err != nil {
		t.Fatalf("write lane %s: %v", laneID, err)
	}
}

// A lane directory that is not a record is reported, and a role list of a lane that
// carries no roles is empty rather than an error.
func TestLaneReadRefusalsAndEmptyLists(t *testing.T) {
	root := t.TempDir()
	lane := laneTestUp(t, root, "synthetic-lane-a", "alpha")
	if err := os.WriteFile(filepath.Join(root, lane.LaneID, laneRecordFileName), []byte("{ not json"), 0o600); err != nil {
		t.Fatalf("write a broken record: %v", err)
	}
	if _, err := LoadLane(root, lane.LaneID); err == nil {
		t.Fatal("a broken lane record was loaded")
	}
	empty, err := ListRoleAddresses(root, "synthetic-lane-empty")
	if err != nil || len(empty) != 0 {
		t.Fatalf("an absent lane's roles = %v, %v", empty, err)
	}
	if _, err := ResolveRoleAddress(root, "Synthetic", "alpha"); err == nil {
		t.Fatal("an unusable lane id was resolved")
	}
}

// A reservation that is not the lane's own marker is left in place by teardown.
func TestTeardownLeavesAForeignReservationInPlace(t *testing.T) {
	root := t.TempDir()
	lane := laneTestUp(t, root, "synthetic-lane-a", "alpha")
	cache := filepath.Dir(root)
	dir := arbiterDirectory(cache, lane.Engine.ID)
	if err := os.MkdirAll(dir, 0o750); err != nil {
		t.Fatalf("create the registry: %v", err)
	}
	path := filepath.Join(dir, lane.LaneID+laneRecordSuffix)
	foreign := &Reservation{
		Version: LaneRecordVersion, Kind: ReservationKind, LaneID: lane.LaneID, EngineID: lane.Engine.ID,
		ReserveBytes: 1 << 20, Owner: LaneOwner{PID: 1, StartedAt: "2026-01-01T00:00:00Z", Marker: "lane:synthetic-lane-z:0123456789abcdef"},
		CreatedAt: "2026-01-01T00:00:00Z",
	}
	encoded, err := json.Marshal(foreign)
	if err != nil {
		t.Fatalf("encode the foreign reservation: %v", err)
	}
	if err := os.WriteFile(path, encoded, 0o600); err != nil {
		t.Fatalf("write the foreign reservation: %v", err)
	}
	removeLaneReservation(root, lane)
	if _, statErr := os.Stat(path); statErr != nil {
		t.Fatalf("a reservation carrying another marker was removed: %v", statErr)
	}
}

// The engine read reports what the daemon said, and refuses anything that is not the
// identifier the daemon reports for itself.
func TestEngineInfoRefusalsAndUsageRendering(t *testing.T) {
	cases := []struct {
		name string
		out  string
	}{
		{"no separator", laneTestEngineID},
		{"a limit that is not a number", laneTestEngineID + "|lots|aarch64"},
		{"a zero limit", laneTestEngineID + "|0|aarch64"},
		{"an architecture this harness does not name", laneTestEngineID + "|1024|riscv64"},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			docker := &Docker{exec: func(context.Context, []string) (string, string, error) {
				return testCase.out, "", nil
			}}
			if _, err := docker.EngineInfo(context.Background()); err == nil {
				t.Fatalf("%q was accepted as engine information", testCase.out)
			}
		})
	}
	failing := &Docker{exec: func(context.Context, []string) (string, string, error) {
		return "", "cannot connect", errors.New("boom")
	}}
	if _, err := failing.EngineInfo(context.Background()); err == nil {
		t.Fatal("an unreachable daemon reported an identity")
	}
	if _, err := failing.ContainerMemoryUsage(context.Background()); err == nil {
		t.Fatal("an unreachable daemon reported a usage")
	}
	if err := failing.RemoveContainerByID(context.Background(), "abc"); err == nil {
		t.Fatal("an unreachable daemon removed a container")
	}
	if err := failing.RemoveNetworkByID(context.Background(), "abc"); err == nil {
		t.Fatal("an unreachable daemon removed a network")
	}
	if summary := (EngineInfo{ID: laneTestEngineID, Architecture: "arm64", MemoryLimitBytes: 1024, Endpoint: "unix:///x"}).MemoryLimitSummary(); !strings.Contains(summary, "memoryLimit=1024") {
		t.Fatalf("summary = %q", summary)
	}
	for _, rendering := range []struct {
		value string
		want  int64
	}{
		{"0B", 0}, {"512KiB", 512 * 1024}, {"12.5MiB", 13107200}, {"1.5GiB", 1610612736},
		{"2TiB", 2 * 1024 * 1024 * 1024 * 1024}, {"1GB", 1000000000}, {"1MB", 1000000}, {"1kB", 1000},
	} {
		got, err := parseDockerMemory(rendering.value)
		if err != nil || got != rendering.want {
			t.Fatalf("parseDockerMemory(%q) = %d, %v; want %d", rendering.value, got, err, rendering.want)
		}
	}
	for _, value := range []string{"", "twelve", "12XB"} {
		if _, err := parseDockerMemory(value); err == nil {
			t.Fatalf("%q was accepted as a memory rendering", value)
		}
	}
	if _, err := parseDockerMemory("12"); err == nil {
		t.Fatal("a rendering with no unit was accepted")
	}
	// A rendering this harness cannot read is reported, never guessed at.
	oneLine := &Docker{exec: func(context.Context, []string) (string, string, error) {
		return "aaa 12MiB / 1GiB\n", "", nil
	}}
	if _, err := oneLine.ContainerMemoryUsage(context.Background()); err == nil {
		t.Fatal("a usage line with no separated field was accepted")
	}
	mixed := &Docker{exec: func(context.Context, []string) (string, string, error) {
		return "aaa|12MiB / 1GiB\nbbb|twelve\n", "", nil
	}}
	if _, err := mixed.ContainerMemoryUsage(context.Background()); err == nil {
		t.Fatal("an unusable per-container rendering was accepted")
	}
}

// The materialization directory is the caller's, and it is either fresh or empty.
func TestPrepareMaterializationDirectoryRefusals(t *testing.T) {
	fresh := filepath.Join(t.TempDir(), "fresh")
	if err := prepareHarnessInputDirectory(fresh); err != nil {
		t.Fatalf("prepare a fresh directory: %v", err)
	}
	if err := prepareHarnessInputDirectory(fresh); err != nil {
		t.Fatalf("prepare an empty directory: %v", err)
	}
	if err := os.WriteFile(filepath.Join(fresh, "file"), []byte("x"), 0o600); err != nil {
		t.Fatalf("write a file: %v", err)
	}
	if err := prepareHarnessInputDirectory(fresh); err == nil {
		t.Fatal("a directory carrying files was reused")
	}
	file := filepath.Join(t.TempDir(), "a-file")
	if err := os.WriteFile(file, []byte("x"), 0o600); err != nil {
		t.Fatalf("write a file: %v", err)
	}
	if err := prepareHarnessInputDirectory(filepath.Join(file, "inside")); err == nil {
		t.Fatal("a path below a file was prepared")
	}
}

// A duplicate entry in an archive is refused, because an input never carries one.
func TestExtractHarnessArchiveRefusesADuplicateEntry(t *testing.T) {
	var buffer bytes.Buffer
	writer := tar.NewWriter(&buffer)
	for range 2 {
		header := &tar.Header{Name: "same.txt", Mode: 0o644, Typeflag: tar.TypeReg, Size: 1}
		if err := writer.WriteHeader(header); err != nil {
			t.Fatalf("write the header: %v", err)
		}
		if _, err := writer.Write([]byte("x")); err != nil {
			t.Fatalf("write the content: %v", err)
		}
	}
	if err := writer.Close(); err != nil {
		t.Fatalf("close the archive: %v", err)
	}
	if _, err := ExtractHarnessArchive(bytes.NewReader(buffer.Bytes()), t.TempDir()); err == nil {
		t.Fatal("a duplicate entry was accepted")
	}
}

// The GitHub answer reader understands a commit object, a tag object and a commit
// document, and reports what it cannot read.
func TestGitHubAnswerReading(t *testing.T) {
	commitObject := map[string]any{"object": map[string]any{"type": "commit", "sha": laneTestCommit}}
	if got := harnessInputObjectCommit(commitObject); got != laneTestCommit {
		t.Fatalf("a commit object read as %q", got)
	}
	document := map[string]any{"sha": laneTestCommit}
	if got := harnessInputObjectCommit(document); got != laneTestCommit {
		t.Fatalf("a commit document read as %q", got)
	}
	tagObject := map[string]any{"object": map[string]any{"type": "tag", "sha": laneTestTree}}
	if got := harnessInputObjectCommit(tagObject); got != "" {
		t.Fatalf("a tag object read as a commit %q", got)
	}
	objectType, objectSHA := harnessInputObjectIdentity(tagObject)
	if objectType != "tag" || objectSHA != laneTestTree {
		t.Fatalf("identity = %q, %q", objectType, objectSHA)
	}
	if objectType, objectSHA := harnessInputObjectIdentity(map[string]any{}); objectType != "" || objectSHA != "" {
		t.Fatalf("an empty answer = %q, %q", objectType, objectSHA)
	}
	if got := harnessInputObjectCommit(map[string]any{"object": map[string]any{"type": "tree", "sha": laneTestTree}}); got != "" {
		t.Fatalf("a tree object read as a commit %q", got)
	}
	if got := harnessInputObjectCommit(map[string]any{"sha": "not-a-commit"}); got != "" {
		t.Fatalf("a malformed identifier read as %q", got)
	}
}

// A remote address is read for a diagnostic only: the two canonical spellings name
// their repository, and anything else names nothing.
func TestHarnessRepositoryFromAddress(t *testing.T) {
	if got := HarnessRepositoryFromURL(harnessTestCanonical); got != harnessTestRepository {
		t.Fatalf("the https spelling read as %q", got)
	}
	if got := HarnessRepositoryFromURL("git@github.com:" + harnessTestRepository); got != harnessTestRepository {
		t.Fatalf("the ssh spelling read as %q", got)
	}
	for _, address := range []string{"", "https://mirror.invalid/x/y.git", "git@gitlab.com:x/y", "::"} {
		if got := HarnessRepositoryFromURL(address); got != "" {
			t.Fatalf("%q read as %q", address, got)
		}
	}
}

// A statement that is not a repository is refused before anything is read, and an
// unusable materialization directory is named.
func TestHarnessInputRequestRefusals(t *testing.T) {
	for _, request := range []HarnessInputRequest{
		{Repository: "https://github.com/synthetic-owner/synthetic-app", Into: t.TempDir()},
		{Repository: harnessTestRepository},
		{Repository: harnessTestRepository, Into: t.TempDir(), Tag: "v1/../2"},
		{Repository: harnessTestRepository, Into: t.TempDir(), Checkout: filepath.Join(t.TempDir(), "missing")},
	} {
		if _, err := ResolveHarnessInput(context.Background(), request); err == nil {
			t.Fatalf("the request %+v was accepted", request)
		}
	}
	// A materialization directory inside the checkout is refused: the operation
	// never writes the tree it reads.
	origin, _, _ := harnessTestOrigin(t)
	checkout := harnessTestCheckout(t, origin)
	if _, err := ResolveHarnessInput(context.Background(), HarnessInputRequest{
		Repository: harnessTestRepository, Checkout: checkout, Into: filepath.Join(checkout, "input"),
	}); err == nil {
		t.Fatal("a materialization inside the checkout was accepted")
	}
}

// A deriving checkout of the operation's own is created and removed again, so a
// caller with no checkout of its own can still resolve an input.
func TestHarnessInputDerivesItsOwnCheckout(t *testing.T) {
	origin, head, tree := harnessTestOrigin(t)
	into := filepath.Join(t.TempDir(), "input")
	input, err := ResolveHarnessInput(context.Background(), HarnessInputRequest{
		Repository:  harnessTestRepository,
		BaseBranch:  harnessTestBranch,
		Into:        into,
		observeHead: harnessTestObserve(head),
		fetchFrom:   origin,
	})
	if err != nil {
		t.Fatalf("resolve without a caller's checkout: %v", err)
	}
	if input.Commit != head || input.Tree != tree {
		t.Fatalf("input = %+v", input)
	}
	if input.Remote != harnessTestCanonical {
		t.Fatalf("remote = %q", input.Remote)
	}
	if _, statErr := os.Stat(filepath.Join(into, "app.txt")); statErr != nil {
		t.Fatalf("the materialized file is missing: %v", statErr)
	}
	summary := input.Summary()
	if !strings.Contains(summary, head) || !strings.Contains(summary, HarnessInputHeadChannel) {
		t.Fatalf("summary = %q", summary)
	}
	encoded, err := input.JSON()
	if err != nil || !strings.Contains(string(encoded), "apptheory_local_harness_input.v1") {
		t.Fatalf("record = %s, %v", encoded, err)
	}
}

// The decision record is what a harness reads, and its summary names every number.
func TestAdmissionDecisionRendering(t *testing.T) {
	decision := &AdmissionDecision{
		Version: LaneRecordVersion, Kind: AdmissionDecisionKind, LaneID: "synthetic-lane-a",
		Engine:           LaneEngine{ID: laneTestEngineID, Architecture: "arm64"},
		MemoryLimitBytes: 1 << 30, UsageBytes: 1 << 20, ReservedByOthers: 2 << 20, OwnReserveBytes: 3 << 20,
		Fraction: LaneAdmissionFraction, Decision: laneAdmitted, WaitedMS: 12, DecidedAt: "2026-01-01T00:00:00Z",
	}
	summary := decision.Summary()
	for _, want := range []string{laneTestEngineID, "admitted", "fraction=0.75", "waited=12ms"} {
		if !strings.Contains(summary, want) {
			t.Fatalf("summary %q does not name %q", summary, want)
		}
	}
	encoded, err := decision.JSON()
	if err != nil || !strings.Contains(string(encoded), "admission_decision") {
		t.Fatalf("record = %s, %v", encoded, err)
	}
	decision.Decision = laneRefused
	decision.Reason = "too big"
	if !strings.Contains(decision.Summary(), "too big") {
		t.Fatalf("a refusal does not name its reason: %q", decision.Summary())
	}
}

// A claim reports its decisions through a log when no test seam is set, and a nil
// admission releases nothing.
func TestAdmissionReportingAndNilRelease(t *testing.T) {
	var logged strings.Builder
	request := AdmissionRequest{Stdout: &logged}
	admissionNotify(&request, &AdmissionDecision{LaneID: "synthetic-lane-a", Decision: laneQueued, Engine: LaneEngine{ID: laneTestEngineID}})
	if !strings.Contains(logged.String(), "queued") {
		t.Fatalf("the decision was not reported: %q", logged.String())
	}
	collected := 0
	request = AdmissionRequest{notify: func(*AdmissionDecision) { collected++ }}
	admissionNotify(&request, &AdmissionDecision{Decision: laneAdmitted})
	if collected != 1 {
		t.Fatalf("the seam saw %d decisions", collected)
	}
	admissionNotify(&AdmissionRequest{}, &AdmissionDecision{Decision: laneAdmitted})
	var nilAdmission *Admission
	if err := nilAdmission.Release(); err != nil {
		t.Fatalf("a nil admission released with %v", err)
	}
	if err := (&Admission{}).Release(); err != nil {
		t.Fatalf("an empty admission released with %v", err)
	}
}

// A wait is bounded by the context: an interrupted wait is reported, never ignored.
func TestAdmissionPauseHonorsTheContext(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := admissionPause(ctx, &AdmissionRequest{}, time.Hour); err == nil {
		t.Fatal("an interrupted wait reported success")
	}
	if err := admissionPause(context.Background(), &AdmissionRequest{pause: func(context.Context, time.Duration) error {
		return errors.New("the test never waits")
	}}, time.Hour); err == nil {
		t.Fatal("the test seam's error was swallowed")
	}
	if err := admissionPause(context.Background(), &AdmissionRequest{}, time.Millisecond); err != nil {
		t.Fatalf("a short wait failed: %v", err)
	}
}

// The arbiter report names what it counted and what an operator has to look at.
func TestArbiterReportRendering(t *testing.T) {
	root := t.TempDir()
	cache := t.TempDir()
	writeTestReservation(t, cache, laneTestEngineID, "synthetic-lane-live", 1<<20, liveOwner(t, "lane:synthetic-lane-live:0123456789abcdef"))
	report, err := reportArbiterWith(context.Background(), cache, laneTestEngineID)
	if err != nil {
		t.Fatalf("report the registry: %v", err)
	}
	if report.DefaultBytes != defaultLaneReserveBytes || report.Engine.ID != laneTestEngineID {
		t.Fatalf("report = %+v", report)
	}
	if len(report.Records) != 1 || !report.Records[0].Live || !report.Records[0].CountedExactly() {
		t.Fatalf("records = %+v", report.Records)
	}
	if report.Records[0].Remedy != "" {
		t.Fatalf("a readable live record was given a remedy: %+v", report.Records[0])
	}
	empty, err := reportArbiterWith(context.Background(), filepath.Join(cache, "elsewhere"), laneTestEngineID)
	if err != nil || len(empty.Records) != 0 {
		t.Fatalf("an absent registry = %+v, %v", empty, err)
	}
	_ = root
}

// A claim that names an engine the daemon does not report is refused, and a lane whose
// record cannot be read is named.
func TestCheckLaneEngineRefusals(t *testing.T) {
	root := t.TempDir()
	if _, err := checkLaneEngineWith(context.Background(), root, "synthetic-lane-absent", laneTestEngineID); err == nil {
		t.Fatal("an absent lane was checked")
	}
	lane := laneTestUp(t, root, "synthetic-lane-a", "alpha")
	if err := os.WriteFile(filepath.Join(root, lane.LaneID, laneRecordFileName), []byte("{ not json"), 0o600); err != nil {
		t.Fatalf("write a broken record: %v", err)
	}
	if _, err := checkLaneEngineWith(context.Background(), root, lane.LaneID, laneTestEngineID); err == nil {
		t.Fatal("a broken lane record was checked")
	}
}
