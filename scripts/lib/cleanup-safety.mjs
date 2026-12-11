// Purpose: the one path a Node script takes to delete a directory tree, so a
// caller-controlled value can never reach `fs.rmSync(recursive: true)` unproven.
//
// Factory docs/162 (the 2026-12-07 incident) makes the rule non-negotiable: a
// recursive delete resolves its target and proves the target is a strict
// descendant of an explicitly owned root before deleting. `mkdtempSync` is an
// ownership proof only where the returned value is the value deleted; an
// override that replaces it is not.
//
// Refused: an empty value, a relative value, `~`, a target that is a symlink, a
// target that resolves outside the owned root, and a target that is or contains
// `/`, the home directory, the working directory or the checkout.
//
// A root is held to the same list from the other side (Factory docs/162 R3,
// AT1384-CLN-ROOT-CLAIM): it is refused when it *is* one of those protected
// locations or an *ancestor* of one, because `rmSync({recursive})` beneath an
// accepted parent reaches the protected tree below it, and when it is a git
// checkout or carries one anywhere beneath it, because deleting inside either
// can take a checkout's history. A strict descendant of an owned temporary or
// cache root (`$HOME/.cache/<tool>`) stays a legitimate root.
//
// A refusal throws an Error; nothing here passes `force` over an unproven path
// to hide a failure.

import { lstatSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";

export class UnsafeCleanup extends Error {}

const isInside = (root, target) => target.startsWith(root + sep);

const canonical = (path) => realpathSync(resolve(path));

// Resolve through the deepest existing ancestor, so a target that does not exist
// yet is compared rather than throwing ENOENT, and a delete of something that is
// not there stays a no-op instead of an error.
const resolveAllowingMissing = (target) => {
  const parts = [];
  let current = resolve(target);
  for (;;) {
    try {
      const real = realpathSync(current);
      return parts.length === 0 ? real : join(real, ...parts.reverse());
    } catch {
      const parent = dirname(current);
      if (parent === current) {
        return resolve(target);
      }
      parts.push(basename(current));
      current = parent;
    }
  }
};

const exists = (path) => {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
};

const absolute = (value, label) => {
  const text = String(value ?? "").trim();
  if (text === "") {
    throw new UnsafeCleanup(
      `${label} is empty; an empty cleanup path is never resolved against the working directory`,
    );
  }
  if (text === "~" || text.startsWith("~/")) {
    throw new UnsafeCleanup(`${label} ${text} asks for home expansion; name the absolute path instead`);
  }
  if (!text.startsWith("/")) {
    throw new UnsafeCleanup(`${label} ${text} is relative; a cleanup path must be absolute`);
  }
  return text;
};

/**
 * Resolve and validate a root the caller declares it owns.
 *
 * @param {string} root
 * @returns {string} the resolved root
 */
export function ownedRoot(root) {
  const input = absolute(root, "owned root");
  if (lstatSync(input).isSymbolicLink()) {
    throw new UnsafeCleanup(`owned root ${input} is a symlink; an owned root is a real directory`);
  }
  const resolved = canonical(input);
  if (resolved === sep) {
    throw new UnsafeCleanup(`owned root ${resolved} is the filesystem root, which no script owns`);
  }
  for (const [name, path] of protectedPaths()) {
    if (resolved === path) {
      throw new UnsafeCleanup(`owned root ${resolved} is ${name}, which no script owns`);
    }
    // Containment runs from the root towards the protected path: a root that is
    // an ancestor of one holds it, so `rmSync` beneath the root reaches it. The
    // reverse direction - a root inside a protected path - is the legitimate
    // owned cache root and is not refused here.
    if (isInside(resolved, path)) {
      throw new UnsafeCleanup(
        `owned root ${resolved} contains ${name} ${path}; an owned root is never an ancestor of it`,
      );
    }
  }
  if (exists(join(resolved, ".git"))) {
    throw new UnsafeCleanup(`owned root ${resolved} is a git checkout; its history is not cleanup state`);
  }
  const contained = containedCheckout(resolved);
  if (contained !== null) {
    throw new UnsafeCleanup(
      `owned root ${resolved} contains the git checkout ${contained}; an owned root never carries one`,
    );
  }
  return resolved;
}

// The first git checkout beneath `root`, or null when the tree carries none. The
// root's own `.git` is a separate refusal, so the walk starts one level down. A
// tree that cannot be read is a refusal: an uninspected tree is not a tree
// proved free of a checkout.
const containedCheckout = (root) => {
  let unreadable = null;
  const walk = (current, depth) => {
    let names;
    try {
      names = readdirSync(current, { withFileTypes: true });
    } catch (error) {
      unreadable = error;
      return null;
    }
    if (depth > 0) {
      for (const entry of names) {
        if (entry.name === ".git") {
          return current;
        }
      }
    }
    for (const entry of names) {
      if (!entry.isDirectory() || entry.name === ".git") {
        continue;
      }
      const found = walk(join(current, entry.name), depth + 1);
      if (found !== null) {
        return found;
      }
      if (unreadable !== null) {
        return null;
      }
    }
    return null;
  };
  const found = walk(root, 0);
  if (unreadable !== null) {
    throw new UnsafeCleanup(`owned root ${root} cannot be read: ${unreadable.message}`);
  }
  return found;
};

const checkoutRoot = () => {
  let current = canonical(process.cwd());
  for (;;) {
    if (exists(join(current, ".git"))) {
      return current;
    }
    const parent = dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }
};

const protectedPaths = () => {
  const protectedPathsByLabel = [["the filesystem root", sep], ["the home directory", canonical(homedir())]];
  protectedPathsByLabel.push(["the working directory", canonical(process.cwd())]);
  const checkout = checkoutRoot();
  if (checkout !== null) {
    protectedPathsByLabel.push(["the checkout", checkout]);
  }
  return protectedPathsByLabel;
};

/**
 * Prove `target` is removable inside `root`, and return the resolved target.
 *
 * @param {string} target
 * @param {string} root
 * @param {string} [label]
 * @returns {string}
 */
export function resolveOwnedTarget(target, root, label = "cleanup target") {
  const input = absolute(target, label);
  // The root is proved first, so a dangerous root is refused before the target
  // is even inspected (AT1384-CLN-ROOT-CLAIM).
  const rootPath = ownedRoot(root);
  if (lstatSync(input).isSymbolicLink()) {
    throw new UnsafeCleanup(`${label} ${input} is a symlink; a link is never followed or deleted`);
  }
  const targetPath = resolveAllowingMissing(input);
  if (targetPath === rootPath) {
    throw new UnsafeCleanup(`${label} ${targetPath} is the owned root itself, not a descendant of it`);
  }
  for (const [name, path] of protectedPaths()) {
    if (targetPath === path) {
      throw new UnsafeCleanup(`${label} ${targetPath} is ${name}`);
    }
    if (isInside(targetPath, path)) {
      throw new UnsafeCleanup(`${label} ${targetPath} contains ${name} ${path}`);
    }
  }
  if (exists(join(targetPath, ".git"))) {
    throw new UnsafeCleanup(`${label} ${targetPath} is a git checkout; its history is not cleanup state`);
  }
  if (!isInside(rootPath, targetPath)) {
    throw new UnsafeCleanup(`${label} ${targetPath} is outside the owned root ${rootPath}`);
  }
  return targetPath;
}

/**
 * Recursively delete `target`, which must sit strictly inside `root`.
 *
 * @param {string} target
 * @param {string} root
 * @param {string} [label]
 * @returns {string}
 */
export function removeOwnedTree(target, root, label = "cleanup target") {
  const resolved = resolveOwnedTarget(target, root, label);
  if (!exists(resolved)) {
    return resolved;
  }
  if (!lstatSync(resolved).isDirectory()) {
    throw new UnsafeCleanup(
      `${label} ${resolved} is not a directory; a recursive delete needs a directory target`,
    );
  }
  rmSync(resolved, { recursive: true });
  return resolved;
}

/**
 * Delete the single file `target`, which must sit strictly inside `root`.
 *
 * @param {string} target
 * @param {string} root
 * @param {string} [label]
 * @returns {string}
 */
export function removeOwnedFile(target, root, label = "cleanup file") {
  const resolved = resolveOwnedTarget(target, root, label);
  if (!exists(resolved)) {
    return resolved;
  }
  if (lstatSync(resolved).isDirectory()) {
    throw new UnsafeCleanup(`${label} ${resolved} is a directory; use removeOwnedTree for a tree`);
  }
  rmSync(resolved);
  return resolved;
}
