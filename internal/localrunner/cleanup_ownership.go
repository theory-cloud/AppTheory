package localrunner

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
)

// Owned-root deletion for the local runner.
//
// Factory docs/162 (the 2026-12-07 incident) makes one rule non-negotiable: a
// recursive delete resolves its target and proves the target is a strict
// descendant of an explicitly owned root before deleting. A `MkdirTemp` result is
// not evidence on its own, because the value that reaches the delete can be a
// caller-controlled override.
//
// The runner owns one root - the directory of the run it serves,
// `<scratch>/runs/<app>-<run>`, or the data root a persistent backend was told to
// use - and every recursive delete below is confined to it. A lane likewise owns
// the one directory it names. Confining a root to the run or lane it belongs to
// keeps every proof that runs at exit over a tree the caller owns: a shared cache
// base is never walked, so its size cannot become the cost of a command and a
// sibling's deletion cannot fail this one. `removeOwnedTree` refuses a symlinked
// target, a target outside the owned root, and a target that is or contains `/`,
// the user's home, the working directory or the checkout.
//
// The root is held to the same list from the other side (Factory docs/162 R3,
// AT1384-CLN-ROOT-CLAIM): a root that *is* `/`, the home directory, the working
// directory or the checkout is refused, and so is a root that is an *ancestor* of
// one, because `RemoveAll` beneath an accepted parent reaches the protected tree
// below it. A root that is a git checkout, or that carries one anywhere beneath
// it, is refused too: deleting inside either can take a checkout's history. A
// strict descendant of an owned temporary or cache root stays legitimate, so
// ownership is a resolved declaration rather than a guess about names.

type cleanupProtect struct {
	name string
	path string
}

// protectedCleanupPaths are the paths no deletion may target or contain.
func protectedCleanupPaths() []cleanupProtect {
	protected := []cleanupProtect{{name: "the filesystem root", path: string(filepath.Separator)}}
	if home, err := os.UserHomeDir(); err == nil {
		if resolved, resolveErr := filepath.EvalSymlinks(home); resolveErr == nil {
			protected = append(protected, cleanupProtect{name: "the home directory", path: resolved})
		}
	}
	if cwd, err := os.Getwd(); err == nil {
		if resolved, resolveErr := filepath.EvalSymlinks(cwd); resolveErr == nil {
			protected = append(protected, cleanupProtect{name: "the working directory", path: resolved})
			if checkout := enclosingCheckout(resolved); checkout != "" {
				protected = append(protected, cleanupProtect{name: "the checkout", path: checkout})
			}
		}
	}
	return protected
}

// enclosingCheckout returns the nearest directory at or above start that carries
// a .git entry, or "" when there is none.
func enclosingCheckout(start string) string {
	for current := start; ; {
		if _, err := os.Lstat(filepath.Join(current, ".git")); err == nil {
			return current
		}
		parent := filepath.Dir(current)
		if parent == current {
			return ""
		}
		current = parent
	}
}

// resolveAllowingMissing resolves path through its deepest existing ancestor, so
// a target that does not exist yet is still compared instead of failing to
// resolve at all.
func resolveAllowingMissing(path string) (string, error) {
	absolute, err := filepath.Abs(path)
	if err != nil {
		return "", err
	}
	tail := []string{}
	current := absolute
	for {
		resolved, resolveErr := filepath.EvalSymlinks(current)
		if resolveErr == nil {
			for index := len(tail) - 1; index >= 0; index-- {
				resolved = filepath.Join(resolved, tail[index])
			}
			return resolved, nil
		}
		parent := filepath.Dir(current)
		if parent == current {
			return absolute, nil
		}
		tail = append(tail, filepath.Base(current))
		current = parent
	}
}

// requireAbsoluteCleanupPath refuses an empty or relative cleanup path before
// anything resolves, widens or deletes it. The messages name which end of the
// pair was bad, because the operator has to know which value to correct.
func requireAbsoluteCleanupPath(what, value string) error {
	if strings.TrimSpace(value) == "" {
		if what == "root" {
			return errors.New("the cleanup root is empty, so there is nothing the target can be owned by")
		}
		return errors.New("the cleanup target is empty")
	}
	if !filepath.IsAbs(value) {
		return fmt.Errorf("the cleanup %s %q is relative; a cleanup path must be absolute", what, value)
	}
	return nil
}

// refuseUnownedRoot refuses a root that is a protected path or an ancestor of
// one, and a root that is or carries a git checkout: no runner owns those, so
// nothing beneath them can be proved owned either.
func refuseUnownedRoot(rootPath string) error {
	for _, protected := range protectedCleanupPaths() {
		if rootPath == protected.path {
			return fmt.Errorf("the cleanup root %s is %s, which no runner owns", rootPath, protected.name)
		}
		// Containment runs from the root towards the protected path: a root that
		// is an ancestor of one holds it, so RemoveAll beneath the root reaches
		// it. The reverse direction - a root inside a protected path - is the
		// legitimate owned cache root and is not refused here.
		if isPathAncestor(rootPath, protected.path) {
			return fmt.Errorf("the cleanup root %s contains %s %s; an owned root is never an ancestor of it",
				rootPath, protected.name, protected.path)
		}
	}
	info, statErr := os.Stat(rootPath)
	if statErr != nil {
		if os.IsNotExist(statErr) {
			// A root proved before it is created carries no checkout yet; the
			// protected-path proof above still stands.
			return nil
		}
		return fmt.Errorf("the cleanup root %s cannot be inspected: %w", rootPath, statErr)
	}
	if !info.IsDir() {
		return nil
	}
	if _, err := os.Lstat(filepath.Join(rootPath, ".git")); err == nil {
		return fmt.Errorf("the cleanup root %s is a git checkout; its history is not cleanup state", rootPath)
	}
	contained, err := containedCheckout(rootPath)
	if err != nil {
		return fmt.Errorf("the cleanup root %s cannot be proved free of a git checkout: %w", rootPath, err)
	}
	if contained != "" {
		return fmt.Errorf("the cleanup root %s contains the git checkout %s; an owned root never carries one",
			rootPath, contained)
	}
	return nil
}

// containedCheckout returns the first git checkout that sits beneath root, or ""
// when the tree carries none. The root's own `.git` is a separate refusal, so the
// walk starts one level down. A tree that cannot be read is an error: an
// uninspected tree is not a tree proved free of a checkout.
func containedCheckout(root string) (string, error) {
	contained := ""
	walkErr := filepath.WalkDir(root, func(path string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if path == root {
			return nil
		}
		if entry.Name() == ".git" {
			contained = filepath.Dir(path)
			return filepath.SkipAll
		}
		return nil
	})
	if walkErr != nil {
		return "", walkErr
	}
	return contained, nil
}

// refuseProtectedTarget refuses a target that is a protected path or that
// contains one, so a delete can never take the home directory, the root or a
// checkout with it.
func refuseProtectedTarget(targetPath string) error {
	for _, protected := range protectedCleanupPaths() {
		if targetPath == protected.path {
			return fmt.Errorf("the cleanup target %s is %s", targetPath, protected.name)
		}
		if isPathAncestor(targetPath, protected.path) {
			return fmt.Errorf("the cleanup target %s contains %s %s", targetPath, protected.name, protected.path)
		}
	}
	return nil
}

// ownedTreePath proves target sits strictly inside root and returns the resolved
// target. Both values must be absolute; a symlinked target is refused.
func ownedTreePath(root, target string) (string, error) {
	if err := requireAbsoluteCleanupPath("root", root); err != nil {
		return "", err
	}
	if err := requireAbsoluteCleanupPath("target", target); err != nil {
		return "", err
	}
	rootPath, err := resolveAllowingMissing(root)
	if err != nil {
		return "", fmt.Errorf("resolve the cleanup root %q: %w", root, err)
	}
	if rootErr := refuseUnownedRoot(rootPath); rootErr != nil {
		return "", rootErr
	}
	if info, statErr := os.Lstat(target); statErr == nil && info.Mode()&os.ModeSymlink != 0 {
		return "", fmt.Errorf("the cleanup target %s is a symlink; a link is never followed or deleted", target)
	}
	targetPath, err := resolveAllowingMissing(target)
	if err != nil {
		return "", fmt.Errorf("resolve the cleanup target %q: %w", target, err)
	}
	if targetPath == rootPath {
		return "", fmt.Errorf("the cleanup target %s is the owned root itself, not a descendant of it", targetPath)
	}
	if protectedErr := refuseProtectedTarget(targetPath); protectedErr != nil {
		return "", protectedErr
	}
	if _, gitErr := os.Lstat(filepath.Join(targetPath, ".git")); gitErr == nil {
		return "", fmt.Errorf("the cleanup target %s is a git checkout; its history is not cleanup state", targetPath)
	}
	relative, err := filepath.Rel(rootPath, targetPath)
	if err != nil || relative == ".." || strings.HasPrefix(relative, ".."+string(filepath.Separator)) {
		return "", fmt.Errorf("the cleanup target %s is outside the owned root %s", targetPath, rootPath)
	}
	return targetPath, nil
}

// isPathAncestor reports whether ancestor is a strict ancestor of path.
func isPathAncestor(ancestor, path string) bool {
	if ancestor == path {
		return false
	}
	relative, err := filepath.Rel(ancestor, path)
	if err != nil {
		return false
	}
	return relative != ".." && !strings.HasPrefix(relative, ".."+string(filepath.Separator)) && !filepath.IsAbs(relative)
}

// removeOwnedTree removes target recursively after proving it sits inside root.
func removeOwnedTree(root, target string) error {
	if strings.TrimSpace(target) == "" {
		return fmt.Errorf("the cleanup target is empty")
	}
	if !filepath.IsAbs(target) {
		return fmt.Errorf("the cleanup target %q is relative; a cleanup path must be absolute", target)
	}
	info, statErr := os.Lstat(target)
	if statErr != nil {
		if os.IsNotExist(statErr) {
			return nil
		}
		return fmt.Errorf("inspect the cleanup target %s: %w", target, statErr)
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return fmt.Errorf("the cleanup target %s is a symlink; a link is never followed or deleted", target)
	}
	if !info.IsDir() {
		return fmt.Errorf("the cleanup target %s is not a directory; a recursive delete needs a directory target", target)
	}
	targetPath, err := ownedTreePath(root, target)
	if err != nil {
		return err
	}
	if err := os.RemoveAll(targetPath); err != nil {
		return fmt.Errorf("remove the owned tree %s: %w", targetPath, err)
	}
	return nil
}

// removeOwnedDirectory removes a directory that is itself the owned root, after
// the same proof a descendant delete needs.
//
// A lane owns one directory of its own - `<lanes>/<lane>` - exactly as a run owns
// `<scratch>/runs/<app>-<run>`, so a lane's teardown proves and removes that
// directory and reads nothing beside it. Proving the lanes root instead made one
// lane's teardown walk every sibling lane, and a sibling removed mid-walk failed
// the proof and left the first lane's files behind.
//
// The refusals are the docs/162 R3 ones, unchanged: an empty or relative path, a
// symlink, a protected path or a path that contains one, and a git checkout -
// here, or anywhere beneath. The entries are then deleted and the directory
// itself is removed without recursion, so a failure to empty it is reported
// rather than hidden.
func removeOwnedDirectory(directory string) error {
	return removeOwnedDirectoryKeeping(directory, "")
}

// resolveOwnedDirectoryTarget proves the cleanup target is one this runner may
// remove - absolute, a real directory rather than a symlink, and neither a
// protected path nor an unowned root - and returns the path to empty. An empty
// path and a nil error mean there is nothing there to remove.
func resolveOwnedDirectoryTarget(directory string) (string, error) {
	if err := requireAbsoluteCleanupPath("target", directory); err != nil {
		return "", err
	}
	info, statErr := os.Lstat(directory)
	if statErr != nil {
		if os.IsNotExist(statErr) {
			return "", nil
		}
		return "", fmt.Errorf("inspect the cleanup target %s: %w", directory, statErr)
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return "", fmt.Errorf("the cleanup target %s is a symlink; a link is never followed or deleted", directory)
	}
	if !info.IsDir() {
		return "", fmt.Errorf("the cleanup target %s is not a directory; a recursive delete needs a directory target", directory)
	}
	path, err := resolveAllowingMissing(directory)
	if err != nil {
		return "", fmt.Errorf("resolve the cleanup target %q: %w", directory, err)
	}
	if protectedErr := refuseProtectedTarget(path); protectedErr != nil {
		return "", protectedErr
	}
	if rootErr := refuseUnownedRoot(path); rootErr != nil {
		return "", rootErr
	}
	return path, nil
}

// removeOwnedDirectoryKeeping removes an owned directory entry by entry and then
// the directory itself, with the one entry named by keepLast removed after every
// other entry.
//
// The order matters for a lane. A lane directory holds its record (`lane.json`)
// beside the directories it serves, and the record is the only thing that says
// the lane exists: an id sorts before every other entry, so removing entries in
// path order deleted the record first and left a lane that `lane hosts`, `lane
// admit` and every other record reader reported as gone while `shared/` and
// `roles/` were still being deleted underneath it. Keeping the record until
// last means a reader sees either a lane with its record - however far into its
// teardown it is - or a directory that is already gone, and a teardown that
// fails leaves the record in place to say so.
func removeOwnedDirectoryKeeping(directory, keepLast string) error {
	path, resolveErr := resolveOwnedDirectoryTarget(directory)
	if resolveErr != nil {
		return resolveErr
	}
	if path == "" {
		return nil
	}
	entries, readErr := os.ReadDir(path)
	if readErr != nil {
		return fmt.Errorf("read the owned directory %s: %w", path, readErr)
	}
	for _, entry := range entries {
		if keepLast != "" && entry.Name() == keepLast {
			continue
		}
		if removeErr := os.RemoveAll(filepath.Join(path, entry.Name())); removeErr != nil {
			return fmt.Errorf("remove %s inside the owned directory %s: %w", entry.Name(), path, removeErr)
		}
	}
	if keepLast != "" {
		if removeErr := os.RemoveAll(filepath.Join(path, keepLast)); removeErr != nil {
			return fmt.Errorf("remove %s inside the owned directory %s: %w", keepLast, path, removeErr)
		}
	}
	if removeErr := os.Remove(path); removeErr != nil {
		return fmt.Errorf("remove the owned directory %s: %w", path, removeErr)
	}
	return nil
}

// removeOwnedScratchTree removes one assembly directory inside the run scratch
// and logs why a removal was attempted. Watch re-synthesis is best effort: the
// previous assembly keeps serving, so a refusal to delete is reported and the
// run continues with the directory in place.
func (r *Runner) removeOwnedScratchTree(target, reason string) {
	if err := removeOwnedTree(r.scratch, target); err != nil {
		r.logf("watch: keeping %s: %v (%s)", target, err, reason)
	}
}
