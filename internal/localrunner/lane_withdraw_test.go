package localrunner

import (
	"crypto/sha256"
	"encoding/hex"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// These are the tests for `lane role withdraw`: one role's address is removed, and
// only when the stored record carries the commit and tree the caller published.
// Every lane and role name is synthetic, and no test contacts a container daemon.

// laneTreeDigest hashes every file under root, by relative path and content, so a
// test can compare the whole lane before and after a withdrawal.
func laneTreeDigest(t *testing.T, roots ...string) map[string]string {
	t.Helper()
	digests := map[string]string{}
	for _, root := range roots {
		if _, statErr := os.Lstat(root); os.IsNotExist(statErr) {
			// A directory that does not exist yet is recorded as absent, so the
			// comparison still fails closed when a withdrawal creates one.
			digests[root+"(absent)"] = "absent"
			continue
		}
		walkErr := filepath.Walk(root, func(path string, info os.FileInfo, err error) error {
			if err != nil {
				return err
			}
			relative, relativeErr := filepath.Rel(root, path)
			if relativeErr != nil {
				return relativeErr
			}
			if info.IsDir() {
				digests[filepath.Join(root, relative)+"/"] = "dir"
				return nil
			}
			content, readErr := os.ReadFile(path) //nolint:gosec // a path under a test's own root
			if readErr != nil {
				return readErr
			}
			sum := sha256.Sum256(content)
			digests[filepath.Join(root, relative)] = hex.EncodeToString(sum[:])
			return nil
		})
		if walkErr != nil {
			t.Fatalf("walk %s: %v", root, walkErr)
		}
	}
	return digests
}

// R7: the withdrawal removes exactly one role's address, from a process other than
// the one that published, and leaves the lane record, the reservation, the
// port-block claim and the other role's address byte for byte as they were.
func TestWithdrawRemovesOneRoleAddressAndNothingElse(t *testing.T) {
	root := t.TempDir()
	record := laneTestUp(t, root, "synthetic-lane-a", "alpha", "beta")
	published := publishTestRole(t, root, record, "alpha", record.Ports.First)
	untouched := publishTestRole(t, root, record, "beta", record.Ports.First+1)

	// Everything a lane owns, and the registry its reservation lives in, before the
	// withdrawal. A reservation is only written by admission, which needs a daemon
	// to account against, so the registry is the arbiter directory this lane's
	// engine names: it is empty here, and it must stay exactly as it is.
	registry := arbiterDirectory(filepath.Dir(root), record.Engine.ID)
	before := laneTreeDigest(t, root, registry)

	removed, err := WithdrawRoleAddress(root, record.LaneID, "alpha", published.Commit, published.Tree)
	if err != nil {
		t.Fatalf("withdraw role alpha: %v", err)
	}
	if removed.Role != "alpha" || removed.Address != published.Address {
		t.Fatalf("withdrawal removed %+v, want the published alpha address", removed)
	}

	after := laneTreeDigest(t, root, registry)
	roleFile := filepath.Join(root, record.LaneID, laneRolesDirName, "alpha.json")
	for path, digest := range before {
		if path == roleFile {
			continue
		}
		if after[path] != digest {
			t.Fatalf("%s changed: %q -> %q", path, digest, after[path])
		}
	}
	if _, ok := after[roleFile]; ok {
		t.Fatalf("%s still exists after the withdrawal", roleFile)
	}
	// The lane record and the port-block claim are still there, byte for byte.
	if _, ok := after[filepath.Join(root, record.LaneID, laneRecordFileName)]; !ok {
		t.Fatal("the lane record is gone after the withdrawal")
	}
	claim, err := os.ReadFile(laneBlockClaimPath(root, record.Ports))
	if err != nil {
		t.Fatalf("read the port-block claim after the withdrawal: %v", err)
	}
	if strings.TrimSpace(string(claim)) != record.LaneID {
		t.Fatalf("the port-block claim after the withdrawal = %q, want %q", strings.TrimSpace(string(claim)), record.LaneID)
	}
	// The other role's address is untouched and resolves.
	other, err := ResolveRoleAddress(root, record.LaneID, "beta")
	if err != nil {
		t.Fatalf("resolve beta after the withdrawal: %v", err)
	}
	if other.Commit != untouched.Commit || other.Tree != untouched.Tree {
		t.Fatalf("beta = %+v, want the address published before the withdrawal", other)
	}
	// The withdrawn role is not published, list omits it, and its port is free for
	// another role in the lane.
	if _, withdrawnErr := ResolveRoleAddress(root, record.LaneID, "alpha"); withdrawnErr == nil {
		t.Fatal("alpha still resolves after the withdrawal")
	}
	addresses, err := ListRoleAddresses(root, record.LaneID)
	if err != nil {
		t.Fatalf("list the lane's roles: %v", err)
	}
	for _, address := range addresses {
		if address.Role == "alpha" {
			t.Fatalf("list still reports alpha: %+v", addresses)
		}
	}
	if _, err := PublishRoleAddress(root, record.LaneID, "alpha", record.Ports.First, laneTestCommit, laneTestTree); err != nil {
		t.Fatalf("the withdrawn port cannot be published again: %v", err)
	}
}

// R7: a withdrawal with another commit or tree is refused and prints what is
// recorded; the address stays.
func TestWithdrawRefusesACommitOrTreeThatIsNotRecorded(t *testing.T) {
	root := t.TempDir()
	record := laneTestUp(t, root, "synthetic-lane-a", "alpha")
	published := publishTestRole(t, root, record, "alpha", record.Ports.First)

	cases := []struct {
		commit string
		tree   string
	}{
		{laneTestTree, published.Tree},
		{published.Commit, laneTestCommit},
		{"3333333333333333333333333333333333333333", published.Tree},
		{published.Commit, "4444444444444444444444444444444444444444"},
	}
	for _, testCase := range cases {
		_, err := WithdrawRoleAddress(root, record.LaneID, "alpha", testCase.commit, testCase.tree)
		if err == nil {
			t.Fatalf("withdraw with commit %s tree %s must be refused", testCase.commit, testCase.tree)
		}
		for _, want := range []string{published.Commit, published.Tree, published.Address} {
			if !strings.Contains(err.Error(), want) {
				t.Fatalf("refusal %q does not print the recorded %q", err.Error(), want)
			}
		}
	}
	if _, resolveErr := ResolveRoleAddress(root, record.LaneID, "alpha"); resolveErr != nil {
		t.Fatalf("a refused withdrawal removed the address: %v", resolveErr)
	}
}

// R7: a role that is not published, a role that is not a role name, and a lane that
// does not exist are refused and change nothing.
func TestWithdrawRefusesWhatIsNotPublished(t *testing.T) {
	root := t.TempDir()
	record := laneTestUp(t, root, "synthetic-lane-a", "alpha", "beta")
	publishTestRole(t, root, record, "alpha", record.Ports.First)
	before := laneTreeDigest(t, root)

	if _, err := WithdrawRoleAddress(root, record.LaneID, "beta", laneTestCommit, laneTestTree); err == nil {
		t.Fatal("a role that is not published must be refused")
	} else if !strings.Contains(err.Error(), "not published") {
		t.Fatalf("refusal = %q, want it to say the role is not published", err.Error())
	}
	if _, err := WithdrawRoleAddress(root, record.LaneID, "../alpha", laneTestCommit, laneTestTree); err == nil {
		t.Fatal("a role that is not a role name must be refused")
	}
	if _, err := WithdrawRoleAddress(root, "synthetic-lane-b", "alpha", laneTestCommit, laneTestTree); err == nil {
		t.Fatal("a lane that does not exist must be refused")
	}
	if _, err := WithdrawRoleAddress(root, record.LaneID, "alpha", "short", laneTestTree); err == nil {
		t.Fatal("a commit that is not 40 hex must be refused")
	}
	after := laneTreeDigest(t, root)
	if len(before) != len(after) {
		t.Fatalf("a refused withdrawal changed the lane: %d entries before, %d after", len(before), len(after))
	}
	for path, digest := range before {
		if after[path] != digest {
			t.Fatalf("%s changed after a refused withdrawal", path)
		}
	}
}

// publishTestRole publishes one role's address in a lane and returns it.
func publishTestRole(t *testing.T, root string, record *LaneRecord, role string, port int) *RoleAddress {
	t.Helper()
	address, err := PublishRoleAddress(root, record.LaneID, role, port, laneTestCommit, laneTestTree)
	if err != nil {
		t.Fatalf("publish role %s: %v", role, err)
	}
	return address
}
