package localrunner

import (
	"io"
	"os"
	"path/filepath"
	"testing"
)

// TestRepro_AT29_APersistedStoreIsNotWorldWritable pins scan row 29. The
// persistent data directory and every backend directory under it were created
// world-writable with no sticky bit, so any other local user on the machine could
// enumerate what a run persisted, delete a store and let the emulator recreate
// it, or replace a store file. The container users still need to create and
// write their stores through the bind mount, so the fix narrows what other users
// can do rather than removing their write access: the root is traverse-only for
// them and each backend directory is sticky.
func TestRepro_AT29_APersistedStoreIsNotWorldWritable(t *testing.T) {
	root := filepath.Join(testSharedDir(t), "data")
	if err := os.MkdirAll(root, 0o700); err != nil {
		t.Fatal(err)
	}
	normalized, err := normalizeDataDir(root)
	if err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(normalized)
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm()&0o004 != 0 {
		t.Fatalf("the root data directory is world-listable (%o); other local users must not enumerate it", info.Mode().Perm())
	}
	if info.Mode().Perm()&0o001 == 0 {
		t.Fatalf("the root data directory is not traversable (%o); the container users must still reach their store", info.Mode().Perm())
	}

	runner := &Runner{dataDir: normalized, scratch: testSharedDir(t), options: Options{Stdout: io.Discard}}
	for _, backend := range []string{"dynamodb", "s3proxy", "sqs"} {
		dir, err := runner.backendDataDir(backend)
		if err != nil {
			t.Fatalf("%s: %v", backend, err)
		}
		info, err := os.Stat(dir)
		if err != nil {
			t.Fatalf("%s: %v", backend, err)
		}
		if info.Mode()&os.ModeSticky == 0 {
			t.Fatalf("the %s data directory is not sticky (%v); an unrelated local user could remove the store", backend, info.Mode())
		}
		// The container's own user must still be able to create its store there.
		if info.Mode().Perm()&0o002 == 0 {
			t.Fatalf("the %s data directory is not writable by the container user (%o)", backend, info.Mode().Perm())
		}
		// The runner still owns and can unlink what it created.
		if err := os.RemoveAll(dir); err != nil {
			t.Fatalf("%s: the runner cannot clean up its own store: %v", backend, err)
		}
		if _, statErr := os.Stat(dir); !os.IsNotExist(statErr) {
			t.Fatalf("%s: the cleaned-up directory still exists: %v", backend, statErr)
		}
	}
}
