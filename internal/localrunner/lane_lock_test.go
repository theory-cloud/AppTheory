package localrunner

import (
	"context"
	"os"
	"strings"
	"testing"
	"time"
)

// These are the controls for the two concurrency findings on the lane records:
//
//   - publication, its port-uniqueness check and withdrawal are one step under
//     one cross-process lock per lane (finding F), and
//   - two lanes whose requested port blocks overlap at different alignments never
//     share a port (finding H).
//
// Every lane and role name is synthetic and no test contacts a container daemon.

// TestAWithdrawalAndAPublicationOfTheSameRoleTakeOneLock interleaves one
// publication with one withdrawal of the same role, at the exact point the
// finding names: after the withdrawal has compared the recorded commit and tree,
// and before it removes the record.
//
// Without the lock the publication lands in that gap and is removed by a
// withdrawal that compared a record the publication had already replaced, so the
// address the publisher wrote is gone. With the lock the publication waits for the
// withdrawal to finish and its own record stands.
func TestAWithdrawalAndAPublicationOfTheSameRoleTakeOneLock(t *testing.T) {
	root := t.TempDir()
	lane := laneScopeRecord(t, root, "synthetic-lane-a", "alpha")
	firstCommit, firstTree := strings.Repeat("a", 40), strings.Repeat("b", 40)
	secondCommit, secondTree := strings.Repeat("c", 40), strings.Repeat("d", 40)
	if _, err := PublishRoleAddress(root, lane.LaneID, "alpha", lane.Ports.First, firstCommit, firstTree); err != nil {
		t.Fatalf("publish the first address: %v", err)
	}

	compared := make(chan struct{}, 1)
	release := make(chan struct{})
	laneLockTestHook = func(_ string, stage string) {
		if stage != "withdraw-compared" {
			return
		}
		compared <- struct{}{}
		<-release
	}
	t.Cleanup(func() { laneLockTestHook = nil })

	withdrawn := make(chan error, 1)
	go func() {
		_, err := WithdrawRoleAddress(root, lane.LaneID, "alpha", firstCommit, firstTree)
		withdrawn <- err
	}()
	select {
	case <-compared:
	case <-time.After(10 * time.Second):
		t.Fatal("the withdrawal never reached its comparison")
	}

	published := make(chan error, 1)
	go func() {
		_, err := PublishRoleAddress(root, lane.LaneID, "alpha", lane.Ports.First, secondCommit, secondTree)
		published <- err
	}()
	select {
	case err := <-published:
		t.Fatalf("a publication landed between the withdrawal's comparison and its removal: %v", err)
	case <-time.After(400 * time.Millisecond):
	}

	close(release)
	if err := <-withdrawn; err != nil {
		t.Fatalf("withdraw the first address: %v", err)
	}
	if err := <-published; err != nil {
		t.Fatalf("publish the second address: %v", err)
	}
	address, err := ResolveRoleAddress(root, lane.LaneID, "alpha")
	if err != nil {
		t.Fatalf("the publication was lost when the withdrawal removed the record: %v", err)
	}
	if address.Commit != secondCommit || address.Tree != secondTree {
		t.Fatalf("the standing address carries commit %s tree %s, want the published %s %s",
			address.Commit, address.Tree, secondCommit, secondTree)
	}
}

// TestOverlappingLaneBlocksAtDifferentAlignmentsNeverShareAPort claims a block for
// one lane and asks for a block that overlaps it at another alignment.
//
// A claim file is named by the block's own bounds, so the exclusive create alone
// accepts both: 8200-8211 and 8206-8217 are different names on the same listeners.
func TestOverlappingLaneBlocksAtDifferentAlignmentsNeverShareAPort(t *testing.T) {
	root := t.TempDir()
	first := LanePorts{First: 8200, Last: 8211}
	second := LanePorts{First: 8206, Last: 8217}
	if claimed, err := claimLanePortBlock(root, "synthetic-lane-a", first); err != nil || !claimed {
		t.Fatalf("claim %d-%d for the first lane: claimed=%v err=%v", first.First, first.Last, claimed, err)
	}
	claimed, err := claimLanePortBlock(root, "synthetic-lane-b", second)
	if err != nil {
		t.Fatalf("claim the second block: %v", err)
	}
	if claimed {
		t.Fatalf("lane b was given %d-%d while lane a holds %d-%d: the two blocks share %d-%d",
			second.First, second.Last, first.First, first.Last, second.First, first.Last)
	}
	// A block that starts after the first one ends is free, so the refusal above is
	// about the overlap and not about the claim directory being closed.
	third := LanePorts{First: first.Last + 1, Last: first.Last + 12}
	if claimed, err := claimLanePortBlock(root, "synthetic-lane-b", third); err != nil || !claimed {
		t.Fatalf("claim %d-%d beside the first block: claimed=%v err=%v", third.First, third.Last, claimed, err)
	}
}

// TestAnAllocationMovesOffABlockAnotherLaneClaimedButHasNotRecorded is the same
// finding on the allocation path: a lane that has claimed its block and not yet
// written its record is invisible to the scan of lane records, which is exactly the
// window a second allocation must not use.
func TestAnAllocationMovesOffABlockAnotherLaneClaimedButHasNotRecorded(t *testing.T) {
	root := t.TempDir()
	block := 12
	first := LanePorts{First: freeLaneTestSpan(t, 2*block), Last: 0}
	first.Last = first.First + block - 1
	if claimed, err := claimLanePortBlock(root, "synthetic-lane-a", first); err != nil || !claimed {
		t.Fatalf("claim %d-%d for the lane between its claim and its record: claimed=%v err=%v",
			first.First, first.Last, claimed, err)
	}
	_, err := AllocateLane(context.Background(), LaneUpRequest{
		LaneID:         "synthetic-lane-b",
		Roles:          []string{"beta"},
		Root:           root,
		PortBase:       first.First + block/2,
		PortBlock:      block,
		OwnerPID:       os.Getpid(),
		OwnerStartedAt: "2026-12-14T00:00:00Z",
		engine:         laneTestEngine(laneTestEngineID),
	})
	if err != nil {
		t.Fatalf("allocate the second lane: %v", err)
	}
	record, err := LoadLane(root, "synthetic-lane-b")
	if err != nil {
		t.Fatalf("read the second lane's record: %v", err)
	}
	if record.Ports.First <= first.Last && first.First <= record.Ports.Last {
		t.Fatalf("lane b was given %d-%d, which overlaps the %d-%d lane a holds",
			record.Ports.First, record.Ports.Last, first.First, first.Last)
	}
}

// freeLaneTestSpan finds a span of consecutive loopback ports nothing is listening
// on, so the allocation test above binds only ports this host actually has free.
func freeLaneTestSpan(t *testing.T, span int) int {
	t.Helper()
	ctx := context.Background()
	for base := 24000; base+span < 65000; base += span {
		free := true
		for port := base; port < base+span; port++ {
			if !lanePortIsFree(ctx, port) {
				free = false
				break
			}
		}
		if free {
			return base
		}
	}
	t.Skip("this host has no free span of loopback ports to allocate against")
	return 0
}
