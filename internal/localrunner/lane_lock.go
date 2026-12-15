package localrunner

// Cross-process locks for one lane's records.
//
// A lane is a directory several processes write to: the run that publishes a
// role address, the harness that withdraws it later, and the allocation of the
// next lane that has to know this one's port block. Two of those are always
// different processes - a stop command is never the process that started the
// run - so an in-process mutex would serialize nothing. The lock here is a file
// lock held for the length of one read-compare-write, which is what makes
// publication, its port-uniqueness check and withdrawal one step:
//
//   - `lane role publish` holds the lane's lock across reading the lane record,
//     refusing a port another role already serves, and writing the address.
//   - `lane role withdraw` holds the same lock across reading the record,
//     comparing the commit and tree, and removing it, so a publication that
//     carries another tree cannot land between the comparison and the removal.
//   - taking a port block holds the claims lock across scanning the claims
//     already made and creating this lane's claim, so two blocks that overlap at
//     different alignments cannot both be handed out.
//
// The lock is a file in the directory it protects: `<lane>/.lock` for a lane's
// records and `<lanes root>/.claims/.lock` for the port claims. The leading dot
// is the same rule the claim and role files follow - no lane or role identifier
// may start with one - so neither lock can be mistaken for a record.

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"syscall"
)

const (
	// laneLockFileName is the lock of one lane's records.
	laneLockFileName = ".lock"
	// laneClaimLockName is the lock of the whole claims directory: one block is
	// chosen against every claim already made, so the scan and the create are one
	// step for every lane, not one step per lane.
	laneClaimLockName = ".lock"
)

// laneLockTestHook is the seam this package's tests use to observe or delay what
// happens inside a lock. No flag, argument or environment variable reaches it: a
// production process leaves it nil.
var laneLockTestHook func(laneID, stage string)

// withLaneLock runs fn while holding one lane's lock, and reports a lock that
// cannot be opened or taken rather than proceeding unlocked. A lane whose
// directory does not exist has no lock to take: the caller's own record read is
// what refuses it, with the message that names the missing lane.
func withLaneLock(root, laneID string, fn func() error) error {
	return withFileLock(filepath.Join(laneDirectory(root, laneID), laneLockFileName), "lane "+laneID, func() error {
		if hook := laneLockTestHook; hook != nil {
			hook(laneID, "held")
		}
		return fn()
	})
}

// withClaimsLock runs fn while holding the port-claims lock.
func withClaimsLock(root string, fn func() error) error {
	dir := filepath.Join(root, laneClaimDirName)
	if err := os.MkdirAll(dir, 0o750); err != nil {
		return fmt.Errorf("create the port claim directory %s: %w", dir, err)
	}
	return withFileLock(filepath.Join(dir, laneClaimLockName), "port claims", fn)
}

// withFileLock takes an exclusive advisory lock on path for the duration of fn.
// The lock is released when fn returns or panics, and the handle is closed with
// it, so a caller never holds a lock it forgot about.
func withFileLock(path, label string, fn func() error) error {
	file, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0o600) //nolint:gosec // a lock this package owns
	if err != nil {
		return fmt.Errorf("open the %s lock %s: %w", label, path, err)
	}
	defer file.Close() //nolint:errcheck // closing the file releases the lock with it
	if err := syscall.Flock(int(file.Fd()), syscall.LOCK_EX); err != nil {
		return fmt.Errorf("take the %s lock %s: %w", label, path, err)
	}
	defer func() {
		_ = syscall.Flock(int(file.Fd()), syscall.LOCK_UN) //nolint:errcheck // releasing on the way out
	}()
	return fn()
}

// overlappingLaneClaim reports the lane that already claimed any port of the
// candidate block, and the claim file that says so. Two blocks whose bounds
// differ but whose ranges overlap are two claims on the same listeners, so a
// block is free only when no claim overlaps it at all - not only when no claim
// is spelled with the same bounds.
//
// A claim holds its span while its lane is live or cannot be tested, which is
// L5's rule for a reservation applied to a block: a dead owner's claim is
// ignored, so a lane that died without taking its namespaces down does not hold a
// block for ever. It stays in the book until the operator's prune removes it, and
// the listener probe in laneBlockAvailable is what still refuses a port a
// leftover container answers on.
func overlappingLaneClaim(root string, ports LanePorts, laneID string) (string, string, error) {
	dir := filepath.Join(root, laneClaimDirName)
	entries, err := os.ReadDir(dir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", "", nil
		}
		return "", "", fmt.Errorf("read the port claim directory %s: %w", dir, err)
	}
	for _, entry := range entries {
		name := entry.Name()
		if entry.IsDir() || strings.HasPrefix(name, ".") {
			continue
		}
		first, last, ok := parseLaneClaimName(name)
		if !ok {
			continue
		}
		if first > ports.Last || last < ports.First {
			continue
		}
		encoded, readErr := os.ReadFile(filepath.Join(dir, name)) //nolint:gosec // a file this package wrote
		holder := ""
		if readErr == nil {
			holder = strings.TrimSpace(string(encoded))
		}
		if holder == laneID {
			continue
		}
		if readErr == nil && !claimHolderHolds(root, holder) {
			// A dead owner's claim is ignored; an unreadable one holds.
			continue
		}
		return holder, name, nil
	}
	return "", "", nil
}

// claimHolderHolds reports whether the lane a claim names still holds its block.
func claimHolderHolds(root, laneID string) bool {
	holds, _ := laneHolderState(root, laneID)
	return holds
}

// parseLaneClaimName splits a claim file's name back into the block it names.
func parseLaneClaimName(name string) (int, int, bool) {
	firstText, lastText, found := strings.Cut(name, "-")
	if !found {
		return 0, 0, false
	}
	first, firstErr := parsePort(firstText)
	last, lastErr := parsePort(lastText)
	if firstErr != nil || lastErr != nil || first <= 0 || last < first {
		return 0, 0, false
	}
	return first, last, true
}

// parsePort reads one decimal port.
func parsePort(text string) (int, error) {
	value := 0
	if text == "" {
		return 0, errors.New("empty port")
	}
	for _, char := range text {
		if char < '0' || char > '9' {
			return 0, fmt.Errorf("%q is not a port", text)
		}
		value = value*10 + int(char-'0')
		if value > 65535 {
			return 0, fmt.Errorf("%q is not a port", text)
		}
	}
	return value, nil
}
