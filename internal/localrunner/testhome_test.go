package localrunner

import (
	"os"
	"path/filepath"
	"sync"
	"testing"
)

// ownHome gives a test a home of its own, so nothing it builds can write into the
// user's real cache.
//
// NewRunner falls back to `os.UserCacheDir()/apptheory-local` when Options carries
// no ScratchDir, and it creates `runs/<app>-<run>` beneath it before any other
// validation runs. A test that constructs a runner without a scratch therefore
// leaves one empty directory in the real cache per construction, for the machine
// that ran it - seven per `go test ./internal/localrunner` when this helper was
// added. The same is true of the lane root, which is derived from the same cache.
//
// `t.TempDir()` cannot be handed to the runner directly: ensureSharedPath accepts
// only `$HOME` and the working directory, because those are what the container
// runtime shares. A temporary home satisfies both at once. `os.UserCacheDir`
// follows `$HOME` on darwin and `$XDG_CACHE_HOME`, then `$HOME/.cache`, elsewhere,
// so both are pointed into the same directory here; nothing the runner derives
// from a home can then reach the real one. The directory belongs to the test and
// is removed when the test ends.
func ownHome(t *testing.T) string {
	t.Helper()
	// One home per test, not one per call: a test that calls testBase twice has two
	// case directories, and the runner holds every path it is given against the home
	// in effect at the time. Moving the home on the second call would make the first
	// directory unshared and the case fail for a reason it is not about.
	if home, ok := testHomes.Load(t); ok {
		if named, isName := home.(string); isName {
			return named
		}
	}
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("XDG_CACHE_HOME", filepath.Join(home, ".cache"))
	testHomes.Store(t, home)
	t.Cleanup(func() { testHomes.Delete(t) })
	return home
}

// testHomes is the home ownHome installed for each running test, so a second call in
// the same test keeps the first one.
var testHomes sync.Map

// testHomeCache is the user cache directory a test's temporary home provides. It
// is the directory `os.UserCacheDir` answers with after ownHome, so a test that
// needs the path the runner would derive asks for it here instead of reading the
// host's real cache.
func testHomeCache(t *testing.T) string {
	t.Helper()
	cache, err := os.UserCacheDir()
	if err != nil {
		t.Fatalf("resolve the test home's cache directory: %v", err)
	}
	return cache
}
