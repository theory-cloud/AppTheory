package localrunner

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
)

// These are the contract tests for the lane mechanism behind `local-harness-lane`
// v0.1 rules L1, L2 and L8. Every role name here is synthetic, and no test contacts
// a container daemon: the daemon's identity is supplied by the request's own seam.

const (
	laneTestEngineID = "9d3c2a60-2f5e-4c8b-9a71-3f6d1e8b0c24"
	laneTestCommit   = "1111111111111111111111111111111111111111"
	laneTestTree     = "2222222222222222222222222222222222222222"
)

// laneTestEngine is the seam that answers the daemon identity without a daemon.
func laneTestEngine(id string) func(context.Context) (LaneEngine, error) {
	return func(context.Context) (LaneEngine, error) {
		return LaneEngine{ID: id, Architecture: "arm64"}, nil
	}
}

// laneTestOwner is a live owner for a lane a test allocates: this test process and
// the instant it started. L5's test decides whether a lane still holds its ports, so
// a lane a test expects to hold a block must have an owner the operating system can
// still find.
func laneTestOwner(t *testing.T) (int, string) {
	t.Helper()
	startedAt, err := ProcessStartInstant(os.Getpid())
	if err != nil {
		t.Fatalf("read this process's start instant: %v", err)
	}
	return os.Getpid(), startedAt
}

// laneTestUp allocates one lane under a fresh root.
func laneTestUp(t *testing.T, root, laneID string, roles ...string) *LaneRecord {
	t.Helper()
	// The owner is this test process and the instant it started, so the lane is
	// live: L5's test is applied to a lane's port block too, which means a record
	// whose owner no process can be found for does not hold its block any more. A
	// test that needs a lane left behind by a dead owner rewrites the record's owner
	// with rewriteLaneOwner.
	ownerPID, ownerStartedAt := laneTestOwner(t)
	record, err := AllocateLane(context.Background(), LaneUpRequest{
		LaneID:         laneID,
		Roles:          roles,
		Root:           root,
		OwnerPID:       ownerPID,
		OwnerStartedAt: ownerStartedAt,
		engine:         laneTestEngine(laneTestEngineID),
	})
	if err != nil {
		t.Fatalf("allocate lane %s: %v", laneID, err)
	}
	return record
}

// R2: each lane owns its ports, host names, name prefix and state directory, and no
// two lanes share any of them.
func TestLaneOwnsEveryNamespaceTwoLanesCouldShare(t *testing.T) {
	root := t.TempDir()
	first := laneTestUp(t, root, "synthetic-lane-a", "alpha", "beta")
	second := laneTestUp(t, root, "synthetic-lane-b", "alpha", "beta")

	if first.LaneID == second.LaneID {
		t.Fatal("both lanes have the same identifier")
	}
	// Ports: one contiguous block each, and the blocks do not overlap.
	if first.Ports.First > first.Ports.Last || second.Ports.First > second.Ports.Last {
		t.Fatalf("a port block is empty: %+v %+v", first.Ports, second.Ports)
	}
	if blocksOverlap(first.Ports, second.Ports) {
		t.Fatalf("the port blocks overlap: %+v %+v", first.Ports, second.Ports)
	}
	// Host names: <role>.<lane>.localhost, and no shared parent.
	for _, record := range []*LaneRecord{first, second} {
		for _, hostname := range record.Hostnames {
			parts := strings.Split(hostname, ".")
			if len(parts) != 3 || parts[1] != record.LaneID || parts[2] != "localhost" {
				t.Fatalf("host name %q does not carry lane %s: <role>.<lane>.localhost", hostname, record.LaneID)
			}
		}
	}
	if first.Hostnames[0] == second.Hostnames[0] {
		t.Fatalf("both lanes serve the same host name %q", first.Hostnames[0])
	}
	// Names, directories and owner.
	if first.NamePrefix == second.NamePrefix {
		t.Fatalf("both lanes use the name prefix %q", first.NamePrefix)
	}
	if first.StateDir == second.StateDir {
		t.Fatalf("both lanes use the state directory %q", first.StateDir)
	}
	// The state directory is the per-lane shared directory a run is given: it
	// holds the CA and the IAM plane.
	for _, sub := range []string{"ca", "iam"} {
		info, statErr := os.Stat(filepath.Join(first.StateDir, sub))
		if statErr != nil || !info.IsDir() {
			t.Fatalf("the lane state directory carries no %s: %v", sub, statErr)
		}
	}
	// Owner: pid, start instant and a marker of this lane's own.
	if first.Owner.PID != os.Getpid() || first.Owner.StartedAt == "" {
		t.Fatalf("owner = %+v", first.Owner)
	}
	if !strings.HasPrefix(first.Owner.Marker, "lane:synthetic-lane-a:") || len(first.Owner.Marker) != len("lane:synthetic-lane-a:")+16 {
		t.Fatalf("marker = %q, want lane:<lane>:[0-9a-f]{16}", first.Owner.Marker)
	}
	if first.Owner.Marker == second.Owner.Marker {
		t.Fatal("both lanes carry the same marker")
	}
	// The record is the contract's shape.
	encoded, err := os.ReadFile(filepath.Join(root, first.LaneID, laneRecordFileName)) //nolint:gosec // a lane this test created
	if err != nil {
		t.Fatalf("read the lane record: %v", err)
	}
	document := map[string]any{}
	if err := json.Unmarshal(encoded, &document); err != nil {
		t.Fatalf("decode the lane record: %v", err)
	}
	for _, key := range []string{"version", "kind", "lane_id", "engine", "name_prefix", "hostnames", "ports", "state_dir", "owner", "created_at"} {
		if _, ok := document[key]; !ok {
			t.Fatalf("the lane record carries no %q", key)
		}
	}
	if document["version"] != LaneRecordVersion || document["kind"] != LaneKind {
		t.Fatalf("the lane record names version=%v kind=%v", document["version"], document["kind"])
	}
	engine, _ := document["engine"].(map[string]any) //nolint:errcheck // the record's own shape is asserted next
	if engine["id"] != laneTestEngineID {
		t.Fatalf("the lane record's engine id = %v", engine["id"])
	}
}

// blocksOverlap reports whether two port blocks share a port.
func blocksOverlap(first, second LanePorts) bool {
	return first.First <= second.Last && second.First <= first.Last
}

// R2: an existing lane is not silently reallocated, and an unusable statement is
// refused.
func TestLaneAllocationRefusesAUsedLaneAndAnUnusableStatement(t *testing.T) {
	root := t.TempDir()
	laneTestUp(t, root, "synthetic-lane-a", "alpha")

	_, err := AllocateLane(context.Background(), LaneUpRequest{
		LaneID: "synthetic-lane-a", Roles: []string{"alpha"}, Root: root,
		OwnerPID: 1, OwnerStartedAt: "2026-01-01T00:00:00Z", engine: laneTestEngine(laneTestEngineID),
	})
	if err == nil {
		t.Fatal("an existing lane was allocated a second time")
	}
	for _, request := range []LaneUpRequest{ //nolint:govet // each case is an independent statement
		{LaneID: "Synthetic", Roles: []string{"alpha"}},
		{LaneID: "synthetic-lane-a", Roles: nil},
		{LaneID: "synthetic-lane-a", Roles: []string{"Alpha"}},
		{LaneID: "synthetic-lane-a", Roles: []string{"alpha", "alpha"}},
		{LaneID: "synthetic-lane-a", Roles: []string{"alpha", "beta"}, PortBlock: 1},
	} {
		request.Root = t.TempDir()
		request.OwnerPID = 1
		request.OwnerStartedAt = "2026-01-01T00:00:00Z"
		request.engine = laneTestEngine(laneTestEngineID)
		if _, allocErr := AllocateLane(context.Background(), request); allocErr == nil {
			t.Fatalf("the request %+v was accepted", request)
		}
	}
}

// R2 (L2): a role address is published and resolved in its own lane, carries the
// commit and tree of what serves it, and a role of another lane is refused.
func TestRoleAddressBelongsToOneLane(t *testing.T) {
	root := t.TempDir()
	lane := laneTestUp(t, root, "synthetic-lane-a", "alpha", "beta")
	other := laneTestUp(t, root, "synthetic-lane-c", "alpha")

	published, err := PublishRoleAddress(root, lane.LaneID, "alpha", lane.Ports.First, laneTestCommit, laneTestTree)
	if err != nil {
		t.Fatalf("publish the role: %v", err)
	}
	wantAddress := "https://alpha.synthetic-lane-a.localhost:" + strconv.Itoa(lane.Ports.First)
	if published.Address != wantAddress {
		t.Fatalf("address = %q, want %q", published.Address, wantAddress)
	}
	if published.Commit != laneTestCommit || published.Tree != laneTestTree {
		t.Fatalf("the address carries commit=%q tree=%q", published.Commit, published.Tree)
	}

	resolved, err := ResolveRoleAddress(root, lane.LaneID, "alpha")
	if err != nil {
		t.Fatalf("resolve the role in its own lane: %v", err)
	}
	if resolved.Address != wantAddress || resolved.Commit != laneTestCommit {
		t.Fatalf("resolved %+v", resolved)
	}

	// A role published in one lane is not resolved in another.
	if _, resolveErr := ResolveRoleAddress(root, other.LaneID, "alpha"); resolveErr == nil {
		t.Fatal("a role of another lane was resolved")
	}
	// A role the lane did not declare is not published in it.
	if _, publishErr := PublishRoleAddress(root, lane.LaneID, "gamma", lane.Ports.First+1, laneTestCommit, laneTestTree); publishErr == nil {
		t.Fatal("a role the lane never declared was published")
	}
	// A port outside the lane's block is refused.
	if _, blockErr := PublishRoleAddress(root, lane.LaneID, "beta", lane.Ports.Last+1, laneTestCommit, laneTestTree); blockErr == nil {
		t.Fatal("a port outside the lane's block was published")
	}
	// Two roles cannot claim one port.
	if _, portErr := PublishRoleAddress(root, lane.LaneID, "beta", lane.Ports.First, laneTestCommit, laneTestTree); portErr == nil {
		t.Fatal("two roles were published on one port")
	}
	// An address carries a full commit and tree.
	if _, idErr := PublishRoleAddress(root, lane.LaneID, "beta", lane.Ports.First+1, "abc", laneTestTree); idErr == nil {
		t.Fatal("an address without a full commit was published")
	}
	listed, err := ListRoleAddresses(root, lane.LaneID)
	if err != nil {
		t.Fatalf("list the roles: %v", err)
	}
	if len(listed) != 1 || listed[0].Role != "alpha" {
		t.Fatalf("listed %+v", listed)
	}
}

// R2 (L8): teardown removes exactly what the lane started: its own resources by its
// own marker, its own directories, and nothing of a sibling lane.
func TestLaneTeardownRemovesExactlyWhatTheLaneStarted(t *testing.T) {
	root := t.TempDir()
	lane := laneTestUp(t, root, "synthetic-lane-a", "alpha")
	sibling := laneTestUp(t, root, "synthetic-lane-b", "alpha")
	if _, err := PublishRoleAddress(root, lane.LaneID, "alpha", lane.Ports.First, laneTestCommit, laneTestTree); err != nil {
		t.Fatalf("publish the role: %v", err)
	}
	if _, err := PublishRoleAddress(root, sibling.LaneID, "alpha", sibling.Ports.First, laneTestCommit, laneTestTree); err != nil {
		t.Fatalf("publish the sibling's role: %v", err)
	}

	remover := &laneTestRemover{owned: lane.Owner.Marker}
	removed, err := removeLaneWith(context.Background(), root, lane.LaneID, remover)
	if err != nil {
		t.Fatalf("take the lane down: %v", err)
	}
	if removed != 2 {
		t.Fatalf("removed %d resources, want one container and one network", removed)
	}
	// The remover was asked only for this lane's marker.
	if remover.label != laneContainerLabel(lane.Owner.Marker) {
		t.Fatalf("the remover was asked for %q", remover.label)
	}
	if len(remover.containers) != 1 || remover.containers[0] != "container-"+lane.LaneID {
		t.Fatalf("containers removed = %v", remover.containers)
	}
	if len(remover.networks) != 1 || remover.networks[0] != "network-"+lane.LaneID {
		t.Fatalf("networks removed = %v", remover.networks)
	}
	// This lane's directory is gone; the sibling's record and roles remain.
	if _, statErr := os.Stat(filepath.Join(root, lane.LaneID)); statErr == nil {
		t.Fatal("the lane's directory survived its teardown")
	}
	if _, statErr := os.Stat(filepath.Join(root, sibling.LaneID, laneRecordFileName)); statErr != nil {
		t.Fatalf("the sibling lane's record was removed: %v", statErr)
	}
	if _, err := ResolveRoleAddress(root, sibling.LaneID, "alpha"); err != nil {
		t.Fatalf("the sibling lane's role address was removed: %v", err)
	}
}

// laneTestRemover is a daemon surface that answers with one container and one
// network for the marker asked about, so a teardown test needs no daemon.
type laneTestRemover struct {
	owned      string
	label      string
	containers []string
	networks   []string
}

func (remover *laneTestRemover) ListContainers(_ context.Context, label string) ([]string, error) {
	remover.label = label
	if remover.owned == "" || !strings.Contains(label, remover.owned) {
		return nil, nil
	}
	return []string{"container-synthetic-lane-a"}, nil
}

func (remover *laneTestRemover) ListNetworks(_ context.Context, label string) ([]string, error) {
	if remover.owned == "" || !strings.Contains(label, remover.owned) {
		return nil, nil
	}
	return []string{"network-synthetic-lane-a"}, nil
}

func (remover *laneTestRemover) RemoveContainerByID(_ context.Context, id string) error {
	remover.containers = append(remover.containers, id)
	return nil
}

func (remover *laneTestRemover) RemoveNetworkByID(_ context.Context, id string) error {
	remover.networks = append(remover.networks, id)
	return nil
}

// R2 (L1): a lane's engine identity is the identifier the daemon reports, and an
// address-shaped identity is refused by the engine read.
func TestEngineIdentityRefusesAnAddressAsAKey(t *testing.T) {
	cases := []struct {
		name string
		id   string
	}{
		{"a socket path", "unix:///var/run/docker.sock"},
		{"a context name", "colima"},
		{"an endpoint", "tcp://127.0.0.1:2375"},
		{"an empty identity", ""},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			docker := &Docker{exec: func(context.Context, []string) (string, string, error) {
				return testCase.id + "|12514787328|aarch64", "", nil
			}}
			if _, err := docker.EngineInfo(context.Background()); err == nil {
				t.Fatalf("%q was accepted as an engine key", testCase.id)
			}
		})
	}
	docker := &Docker{exec: func(context.Context, []string) (string, string, error) {
		return laneTestEngineID + "|12514787328|aarch64", "", nil
	}}
	info, err := docker.EngineInfo(context.Background())
	if err != nil {
		t.Fatalf("read the engine identity: %v", err)
	}
	if info.ID != laneTestEngineID || info.MemoryLimitBytes != 12514787328 || info.Architecture != "arm64" {
		t.Fatalf("engine info = %+v", info)
	}
}

// R2 (usage read): the engine's current usage is read through the Docker API alone
// and summed, and an unusable rendering is reported rather than guessed.
func TestContainerMemoryUsageSumsTheEnginesReportedUsage(t *testing.T) {
	docker := &Docker{exec: func(context.Context, []string) (string, string, error) {
		return "aaa|12.5MiB / 7.65GiB\nbbb|0B / 7.65GiB\nccc|1.25GiB / 7.65GiB\n", "", nil
	}}
	usage, err := docker.ContainerMemoryUsage(context.Background())
	if err != nil {
		t.Fatalf("read the usage: %v", err)
	}
	want := int64(12.5*(1024*1024)) + int64(1.25*(1024*1024*1024))
	if usage != want {
		t.Fatalf("usage = %d, want %d", usage, want)
	}
	broken := &Docker{exec: func(context.Context, []string) (string, string, error) {
		return "aaa|not-a-size\n", "", nil
	}}
	if _, err := broken.ContainerMemoryUsage(context.Background()); err == nil {
		t.Fatal("an unusable usage rendering was accepted")
	}
}

// R2: a lane whose record cannot be read is reported, and an unknown lane is named.
func TestLoadLaneRefusesAnUnknownOrMismatchedRecord(t *testing.T) {
	root := t.TempDir()
	if _, err := LoadLane(root, "synthetic-lane-a"); err == nil {
		t.Fatal("an unknown lane was loaded")
	}
	lane := laneTestUp(t, root, "synthetic-lane-a", "alpha")
	// A record whose lane_id disagrees with its directory is refused.
	mismatched := *lane
	mismatched.LaneID = "synthetic-lane-z"
	if err := writeJSONAtomic(filepath.Join(root, "synthetic-lane-a", laneRecordFileName), &mismatched); err != nil {
		t.Fatalf("write the mismatched record: %v", err)
	}
	if _, err := LoadLane(root, "synthetic-lane-a"); err == nil {
		t.Fatal("a mismatched lane record was accepted")
	}
}

// R2 (L2, ADV-1412-01): a role resolves only inside its own lane's roles directory.
// A role name is a name the contract defines, so it is validated before it joins a
// path: a name carrying `..` or a separator cannot read a document that was never
// published in the lane, and it cannot leave the roles directory to do it.
func TestRoleAddressRefusesARoleThatIsNotARoleName(t *testing.T) {
	root := t.TempDir()
	lane := laneTestUp(t, root, "synthetic-lane-a", "alpha")
	// A document that looks exactly like a published role address, sitting outside
	// the lane's own roles directory. Only a role name that walks the path can reach
	// it, so resolving one is what proves the walk happened.
	escaped := filepath.Join(root, lane.LaneID, "escaped")
	if err := os.MkdirAll(escaped, 0o750); err != nil {
		t.Fatalf("create the escape directory: %v", err)
	}
	planted := &RoleAddress{
		Version:     LaneRecordVersion,
		Kind:        RoleAddressKind,
		LaneID:      lane.LaneID,
		Role:        "alpha",
		Address:     "https://alpha." + lane.LaneID + ".localhost:" + strconv.Itoa(lane.Ports.First),
		Commit:      laneTestCommit,
		Tree:        laneTestTree,
		PublishedAt: "2026-01-01T00:00:00Z",
	}
	encoded, err := planted.JSON()
	if err != nil {
		t.Fatalf("render the planted address: %v", err)
	}
	if err := os.WriteFile(filepath.Join(escaped, "alpha.json"), encoded, 0o600); err != nil {
		t.Fatalf("plant the address outside the roles directory: %v", err)
	}

	for _, role := range []string{"../escaped/alpha", "..", "alpha/../escaped/alpha", "../" + lane.LaneID + "/escaped/alpha"} {
		if _, resolveErr := ResolveRoleAddress(root, lane.LaneID, role); resolveErr == nil {
			t.Fatalf("role %q resolved a document outside the lane's roles directory", role)
		}
	}
	// A declared role still resolves, so the refusal is the name's and not the read's.
	if _, err := PublishRoleAddress(root, lane.LaneID, "alpha", lane.Ports.First, laneTestCommit, laneTestTree); err != nil {
		t.Fatalf("publish the declared role: %v", err)
	}
	if _, err := ResolveRoleAddress(root, lane.LaneID, "alpha"); err != nil {
		t.Fatalf("resolve the declared role: %v", err)
	}
}

// R2 (L1, ADV-1412-05): the claim on a block is one step, so two allocations that
// reach the same block at the same moment cannot both hold it. Several allocations
// started together end with distinct blocks and none of them fails, and each lane's
// claim names the lane that holds it.
func TestConcurrentAllocationsClaimDistinctBlocks(t *testing.T) {
	const lanes = 8
	ownerPID, ownerStartedAt := laneTestOwner(t)
	for round := 0; round < 3; round++ {
		root := t.TempDir()
		base := 41200
		results := make([]struct {
			record *LaneRecord
			err    error
		}, lanes)
		start := make(chan struct{})
		var waiting sync.WaitGroup
		for index := 0; index < lanes; index++ {
			waiting.Add(1)
			go func(index int) {
				defer waiting.Done()
				<-start
				record, err := AllocateLane(context.Background(), LaneUpRequest{
					LaneID:         fmt.Sprintf("synthetic-lane-%c", 'a'+index),
					Roles:          []string{"alpha"},
					Root:           root,
					PortBlock:      4,
					PortBase:       base,
					OwnerPID:       ownerPID,
					OwnerStartedAt: ownerStartedAt,
					engine:         laneTestEngine(laneTestEngineID),
				})
				results[index] = struct {
					record *LaneRecord
					err    error
				}{record, err}
			}(index)
		}
		close(start)
		waiting.Wait()

		holders := map[int]string{}
		for _, result := range results {
			if result.err != nil {
				t.Fatalf("round %d: a concurrent allocation failed: %v", round, result.err)
			}
			if owner, taken := holders[result.record.Ports.First]; taken {
				t.Fatalf("round %d: lanes %s and %s recorded the same block starting at %d",
					round, owner, result.record.LaneID, result.record.Ports.First)
			}
			holders[result.record.Ports.First] = result.record.LaneID
			held, err := os.ReadFile(laneBlockClaimPath(root, result.record.Ports))
			if err != nil {
				t.Fatalf("round %d: lane %s holds no claim on its block: %v", round, result.record.LaneID, err)
			}
			if strings.TrimSpace(string(held)) != result.record.LaneID {
				t.Fatalf("round %d: the claim on block %d-%d names %q, not lane %s",
					round, result.record.Ports.First, result.record.Ports.Last, strings.TrimSpace(string(held)), result.record.LaneID)
			}
		}
		if len(holders) != lanes {
			t.Fatalf("round %d: %d lanes share %d blocks", round, lanes, len(holders))
		}
	}
}

// R2 (L7, ADV-1412-05): a claim belongs to the lane that made it. Teardown gives the
// block back and leaves a sibling's claim alone, and an allocation that cannot finish
// gives its own claim back instead of holding a block the runner cannot attribute.
func TestPortBlockClaimIsGivenBackOnlyByTheLaneThatMadeIt(t *testing.T) {
	ownerPID, ownerStartedAt := laneTestOwner(t)
	root := t.TempDir()
	lane := laneTestUp(t, root, "synthetic-lane-a", "alpha")
	sibling := laneTestUp(t, root, "synthetic-lane-b", "alpha")

	if _, err := removeLaneWith(context.Background(), root, lane.LaneID, &laneTestRemover{owned: lane.Owner.Marker}); err != nil {
		t.Fatalf("take the lane down: %v", err)
	}
	if _, statErr := os.Stat(laneBlockClaimPath(root, lane.Ports)); statErr == nil {
		t.Fatal("the taken-down lane's own block is still claimed")
	}
	if _, statErr := os.Stat(laneBlockClaimPath(root, sibling.Ports)); statErr != nil {
		t.Fatalf("a sibling lane's claim was removed: %v", statErr)
	}

	// A lane that cannot be created gives its block back: a claim this runner
	// abandoned would hold a block for good, because a claim is released only by the
	// lane that made it.
	stuck := "synthetic-lane-stuck"
	stuckDirectory := filepath.Join(root, stuck)
	if err := os.MkdirAll(stuckDirectory, 0o750); err != nil {
		t.Fatalf("create the lane directory: %v", err)
	}
	if err := os.WriteFile(filepath.Join(stuckDirectory, laneRolesDirName), []byte("not a directory"), 0o600); err != nil {
		t.Fatalf("obstruct the lane's roles directory: %v", err)
	}
	_, err := AllocateLane(context.Background(), LaneUpRequest{
		LaneID:         stuck,
		Roles:          []string{"alpha"},
		Root:           root,
		PortBlock:      4,
		PortBase:       sibling.Ports.Last + 1,
		OwnerPID:       ownerPID,
		OwnerStartedAt: ownerStartedAt,
		engine:         laneTestEngine(laneTestEngineID),
	})
	if err == nil {
		t.Fatal("a lane whose directory could not be created was allocated")
	}
	claims, readErr := os.ReadDir(filepath.Join(root, laneClaimDirName))
	if readErr != nil && !errors.Is(readErr, os.ErrNotExist) {
		t.Fatalf("read the claims: %v", readErr)
	}
	for _, entry := range claims {
		held, readFileErr := os.ReadFile(filepath.Join(root, laneClaimDirName, entry.Name())) //nolint:gosec // a directory this package wrote
		if readFileErr != nil {
			t.Fatalf("read the claim %s: %v", entry.Name(), readFileErr)
		}
		if strings.TrimSpace(string(held)) == stuck {
			t.Fatalf("the claim %s was left behind by a lane that was never created", entry.Name())
		}
	}
}

// R2 (usage read, ADV-1412-03's caller): a container the engine has only just
// started is listed before its cgroup has been sampled, and its usage is rendered
// `--` until it has. That absence is waited for, a bounded number of times, and it
// is not the absence of a number the runner may fill in: a container the engine
// never samples is refused rather than counted as free.
func TestContainerMemoryUsageWaitsForAContainerItHasNotSampled(t *testing.T) {
	samples := 0
	docker := &Docker{exec: func(context.Context, []string) (string, string, error) {
		samples++
		if samples == 1 {
			return "aaa|2MiB / 7.65GiB\nbbb|--\n", "", nil
		}
		return "aaa|2MiB / 7.65GiB\nbbb|3MiB / 7.65GiB\n", "", nil
	}}
	usage, err := docker.ContainerMemoryUsage(context.Background())
	if err != nil {
		t.Fatalf("read the usage of a container the engine had not sampled yet: %v", err)
	}
	if want := int64(5 * 1024 * 1024); usage != want {
		t.Fatalf("usage = %d, want %d", usage, want)
	}
	if samples < 2 {
		t.Fatalf("the read took %d sample(s), so it accepted the absence of a reading", samples)
	}

	// A container the engine never samples is refused, and the refusal names it.
	never := &Docker{exec: func(context.Context, []string) (string, string, error) {
		return "aaa|2MiB / 7.65GiB\nbbb|--\n", "", nil
	}}
	_, err = never.ContainerMemoryUsage(context.Background())
	if err == nil {
		t.Fatal("a container the engine never sampled was counted as free")
	}
	if !strings.Contains(err.Error(), "bbb") {
		t.Fatalf("the refusal = %v, want it to name the unsampled container", err)
	}
}

// R2 (round-1 follow-up on ADV-1412-02): a lane identifier is validated where a
// lane record is LOADED, before it joins a path - the same place and the same way
// the role fix validated a role. LoadLane joins the id into the record path, so a
// walking id used to read a record outside the lanes root and return it whenever
// that record claimed the id; it is reachable from `lane publish --lane ...`
// (LoadLane, then a write under the same directory) and from applyLane. A refused
// id must read nothing outside the root and write nothing there, and a lane id the
// contract names must still load.
func TestLoadLaneRefusesALaneIDThatIsNotALaneIdentifier(t *testing.T) {
	parent := t.TempDir()
	root := filepath.Join(parent, "lanes")
	if err := os.MkdirAll(root, 0o750); err != nil {
		t.Fatalf("create the lanes root: %v", err)
	}
	lane := laneTestUp(t, root, "synthetic-lane-a", "alpha")

	// A record that sits OUTSIDE the lanes root and claims the walking id. Only a
	// load that joins the unvalidated id into a path can reach it, so reading it is
	// what proves the walk happened.
	outside := filepath.Join(parent, "outside-lane")
	if err := os.MkdirAll(outside, 0o750); err != nil {
		t.Fatalf("create the directory outside the lanes root: %v", err)
	}
	planted := *lane
	planted.LaneID = "../outside-lane"
	encoded, err := planted.JSON()
	if err != nil {
		t.Fatalf("render the planted record: %v", err)
	}
	plantedPath := filepath.Join(outside, laneRecordFileName)
	if writeErr := os.WriteFile(plantedPath, encoded, 0o600); writeErr != nil {
		t.Fatalf("plant the record outside the lanes root: %v", writeErr)
	}

	walking := []string{
		"../outside-lane",
		"..",
		"./synthetic-lane-a",
		"synthetic-lane-a/../synthetic-lane-a",
		"synthetic/lane",
		"synthetic-lane-a/",
	}
	for _, laneID := range walking {
		if record, loadErr := LoadLane(root, laneID); loadErr == nil {
			t.Fatalf("lane id %q loaded %+v from outside the lanes root", laneID, record)
		}
		// `lane publish --lane ...` loads and then writes under the same directory.
		if _, publishErr := PublishRoleAddress(root, laneID, "alpha", lane.Ports.First, laneTestCommit, laneTestTree); publishErr == nil {
			t.Fatalf("lane id %q published a role address", laneID)
		}
	}

	// Nothing outside the lanes root was written, and the planted record is intact:
	// the id was refused, not read and discarded.
	if _, statErr := os.Stat(filepath.Join(outside, laneRolesDirName)); statErr == nil {
		t.Fatal("a walking lane id created a roles directory outside the lanes root")
	}
	intact, err := os.ReadFile(plantedPath) //nolint:gosec // the test's own planted fixture
	if err != nil {
		t.Fatalf("re-read the planted record: %v", err)
	}
	if string(intact) != string(encoded) {
		t.Fatal("a refused lane load modified the record outside the lanes root")
	}

	// A lane id the contract names still loads, so the refusal is the id's and not
	// the read's.
	loaded, err := LoadLane(root, "synthetic-lane-a")
	if err != nil {
		t.Fatalf("load a declared lane: %v", err)
	}
	if loaded.LaneID != "synthetic-lane-a" {
		t.Fatalf("loaded lane %q, not the lane asked for", loaded.LaneID)
	}
}

// TestTheRoleVerbsRefuseWhatTheirLaneCannotAnswer states the refusals around the
// role verbs: a role the lane never declared cannot be published, a role that was
// never published cannot be resolved or withdrawn, and a lane identifier that is
// not one is refused before it becomes a path.
func TestTheRoleVerbsRefuseWhatTheirLaneCannotAnswer(t *testing.T) {
	root := t.TempDir()
	lane := laneScopeRecord(t, root, "role-lane", "alpha")

	// A role the lane did not declare is refused by name.
	if _, err := PublishRoleAddress(root, lane.LaneID, "beta", lane.Ports.First, "c0ffee", "t0ffee"); err == nil {
		t.Fatal("a role the lane did not declare was published")
	} else if !strings.Contains(err.Error(), "beta") {
		t.Fatalf("the refusal %q does not name the role", err)
	}
	// A declared role that was never published resolves as nothing published.
	if _, err := ResolveRoleAddress(root, lane.LaneID, "alpha"); err == nil {
		t.Fatal("an unpublished role resolved to an address")
	}
	// Nothing is listed for a lane with no published address.
	addresses, err := ListRoleAddresses(root, lane.LaneID)
	if err != nil {
		t.Fatalf("list a lane's addresses: %v", err)
	}
	if len(addresses) != 0 {
		t.Fatalf("a lane with no published role listed %d address(es)", len(addresses))
	}
	// A lane identifier that is not one is refused before it becomes a path.
	for _, invalid := range []string{"", "Not A Lane", "../escape"} {
		if _, err := ResolveRoleAddress(root, invalid, "alpha"); err == nil {
			t.Fatalf("the lane id %q resolved a role", invalid)
		}
	}
	// Listing is a read of one directory, so an identifier that names no lane
	// lists nothing rather than inventing a lane.
	none, listErr := ListRoleAddresses(root, "")
	if listErr != nil {
		t.Fatalf("list for an empty lane id: %v", listErr)
	}
	if len(none) != 0 {
		t.Fatalf("an empty lane id listed %d address(es)", len(none))
	}
	// Withdrawal of a role that was never published names what it could not find.
	if _, err := WithdrawRoleAddress(root, lane.LaneID, "alpha", "c0ffee", "t0ffee"); err == nil {
		t.Fatal("an unpublished role was withdrawn")
	}
}
