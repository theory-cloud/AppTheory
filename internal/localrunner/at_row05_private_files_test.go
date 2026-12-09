package localrunner

import (
	"os"
	"path/filepath"
	"testing"
)

// The F4 finding (THE-3780 row 05) is that a credential copied with a plain
// write and a later chmod exists at the umask default for the whole write. The
// old shape also followed a symlink at the destination, so writing a key could
// truncate and rewrite whatever the link named. These controls pin the
// replacement: the file is created at its final mode in the destination
// directory, filled, synced and renamed into place.

func TestControl_AT05_private_file_is_created_at_0600_from_the_first_byte(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "ca-key.pem")
	if err := writePrivateFile(path, []byte("private")); err != nil {
		t.Fatalf("write a private file: %v", err)
	}
	info, statErr := os.Stat(path)
	if statErr != nil {
		t.Fatalf("stat the private file: %v", statErr)
	}
	if got := info.Mode().Perm(); got != 0o600 {
		t.Fatalf("private file mode = %o, want 600", got)
	}
	contents, readErr := os.ReadFile(path) //nolint:gosec // a test fixture
	if readErr != nil {
		t.Fatalf("read the private file: %v", readErr)
	}
	if string(contents) != "private" {
		t.Fatalf("private file contents = %q", contents)
	}
	entries, dirErr := os.ReadDir(dir)
	if dirErr != nil {
		t.Fatalf("read the directory: %v", dirErr)
	}
	if len(entries) != 1 {
		t.Fatalf("the directory keeps %d entries, want only the key", len(entries))
	}
}

func TestRepro_AT05_a_private_write_never_follows_a_destination_symlink(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "unrelated.txt")
	if err := os.WriteFile(target, []byte("keep me"), 0o600); err != nil { //nolint:gosec // a test fixture
		t.Fatalf("write the unrelated file: %v", err)
	}
	path := filepath.Join(dir, "ca-key.pem")
	linkErr := os.Symlink(target, path)
	if linkErr != nil {
		t.Fatalf("plant the symlink: %v", linkErr)
	}

	// The pre-fix shape: open the destination for writing and truncate it. It
	// follows the link, so the unrelated file is destroyed.
	legacy, err := os.OpenFile(path, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600) //nolint:gosec // the reproduced defect
	if err != nil {
		t.Fatalf("open the destination the legacy way: %v", err)
	}
	if _, writeErr := legacy.Write([]byte("legacy")); writeErr != nil {
		t.Fatalf("write the legacy way: %v", writeErr)
	}
	if closeErr := legacy.Close(); closeErr != nil {
		t.Fatalf("close the legacy write: %v", closeErr)
	}
	truncated, err := os.ReadFile(target) //nolint:gosec // a test fixture
	if err != nil {
		t.Fatalf("read the unrelated file: %v", err)
	}
	if string(truncated) != "legacy" {
		t.Fatalf("the reproduced defect did not follow the symlink: %q", truncated)
	}

	// The fixed shape replaces the link instead of writing through it.
	moveErr := os.Remove(path)
	if moveErr != nil {
		t.Fatalf("clear the reproduced link: %v", moveErr)
	}
	if restoreErr := os.WriteFile(target, []byte("keep me"), 0o600); restoreErr != nil { //nolint:gosec // a test fixture
		t.Fatalf("restore the unrelated file: %v", restoreErr)
	}
	replantErr := os.Symlink(target, path)
	if replantErr != nil {
		t.Fatalf("replant the symlink: %v", replantErr)
	}
	privateErr := writePrivateFile(path, []byte("private"))
	if privateErr != nil {
		t.Fatalf("write a private file: %v", privateErr)
	}
	preserved, err := os.ReadFile(target) //nolint:gosec // a test fixture
	if err != nil {
		t.Fatalf("read the unrelated file: %v", err)
	}
	if string(preserved) != "keep me" {
		t.Fatalf("the private write followed the symlink: %q", preserved)
	}
	info, err := os.Lstat(path)
	if err != nil {
		t.Fatalf("lstat the private file: %v", err)
	}
	if info.Mode()&os.ModeSymlink != 0 {
		t.Fatal("the private file is still a symlink")
	}
	if got := info.Mode().Perm(); got != 0o600 {
		t.Fatalf("private file mode = %o, want 600", got)
	}
}

func TestControl_AT05_rewriting_an_existing_key_keeps_it_private(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "ca-key.pem")
	if err := os.WriteFile(path, []byte("first"), 0o600); err != nil { //nolint:gosec // a test fixture
		t.Fatalf("seed the key: %v", err)
	}
	if err := writePrivateFile(path, []byte("second")); err != nil {
		t.Fatalf("write a private file: %v", err)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatalf("stat the private file: %v", err)
	}
	if got := info.Mode().Perm(); got != 0o600 {
		t.Fatalf("private file mode = %o, want 600", got)
	}
	contents, err := os.ReadFile(path) //nolint:gosec // a test fixture
	if err != nil {
		t.Fatalf("read the private file: %v", err)
	}
	if string(contents) != "second" {
		t.Fatalf("private file contents = %q", contents)
	}
}
