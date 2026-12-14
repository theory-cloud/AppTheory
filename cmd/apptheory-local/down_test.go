package main

import (
	"strings"
	"testing"
)

// The app-wide sweep is explicit and gated on its list: `down` removes what one run
// started, and the only verb that removes every run of an application across runs and
// lanes prints what it would remove and needs a direction that carries that list's
// digest.
func TestDownEveryRunGatesOnItsList(t *testing.T) {
	home := newTestHome(t)
	binary := buildLocalRunner(t)
	appDir := t.TempDir()

	// A direction that is not a direction is refused before any daemon is asked, so a
	// caller that mistypes it reads the shape it owes instead of a listing.
	output, code := runLocalRunner(t, home, binary, "down", "--app", appDir, "--all-runs", "--direction", "no-digest-here")
	if code != 1 || !strings.Contains(output, "is not <record>#<plan digest>") {
		t.Fatalf("down --all-runs with a malformed direction (exit %d): %s", code, output)
	}

	// A direction is meaningless without the sweep, and it is refused rather than
	// ignored: a caller that mistypes the flag must not read a removal it did not ask
	// for.
	output, code = runLocalRunner(t, home, binary, "down", "--app", appDir, "--direction", appDir+"#0000000000")
	if code != 2 || !strings.Contains(output, "--direction names the list the sweep removes, so it is only meaningful with --all-runs") {
		t.Fatalf("down --direction without --all-runs (exit %d): %s", code, output)
	}
}
