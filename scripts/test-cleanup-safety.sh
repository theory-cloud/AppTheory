#!/usr/bin/env bash
# Purpose: prove the cleanup guards refuse a dangerous target and delete an owned
# one, and that every corrected cleanup defect in this repository fails closed.
#
# Factory docs/162 makes the failing-first convention non-negotiable: a negative
# case never names the real home, the real checkout or the filesystem root, and a
# destructive case runs in disposable state with a sentinel outside the intended
# deletion root. This gate therefore re-homes every case it runs - HOME, TMPDIR
# and the XDG directories point inside a per-run case directory - and it keeps a
# sentinel beside that home, so a guard that stops refusing deletes case state and
# not operator state. Run against pre-fix source it must fail: that is the
# old-fails half of the proof, and Factory's destructive-test runner is the only
# place it may run (scripts/run-destructive-test-safely.py in the Factry parent).
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."
repo_root="$(pwd -P)"

# shellcheck source=scripts/lib/cleanup-safety.sh
source "scripts/lib/cleanup-safety.sh"

case_parent="${TMPDIR:-/tmp}"
original_home="${HOME}"
# The holder is the narrow root this gate owns. The shared temporary directory
# beside it belongs to everything else on the host - other tools' checkouts live
# there - so proving the case parent would be refused by the very rule this gate
# tests, and proving the holder is the honest declaration: its only entry is the
# case tree this run created.
case_holder="$(mktemp -d "${case_parent%/}/apptheory-cleanup-safety-holder.XXXXXX")"
case_root="${case_holder}/case"
mkdir -p "${case_root}"
cleanup_case() {
  # The case's own home is restored first: the guard refuses a target that is
  # $HOME, and it refuses a tree that contains $HOME, so the operator's home is
  # made current again before the disposable case is emptied through the guard.
  export HOME="${original_home}"
  cleanup_safety_clear_root "${case_holder}" "cleanup-safety case holder" || true
  # The holder is empty once the guard has cleared it, so the fixed path mktemp
  # gave this process is removed directly - the same owned-safe fixed-path delete
  # the rest of the repository uses for its own `mktemp -d` roots.
  rmdir -- "${case_holder}" 2>/dev/null || true
}
trap cleanup_case EXIT

sandbox_home="${case_root}/home"
sandbox_tmp="${case_root}/tmp"
sentinel_dir="${case_root}/sentinel"
mkdir -p "${sandbox_home}" "${sandbox_tmp}" "${sentinel_dir}"
printf 'outside every intended deletion root\n' >"${sentinel_dir}/sentinel.txt"
printf 'beside the redirected home\n' >"${sandbox_home}/keep.txt"

# The Go toolchain cache is captured before HOME is re-homed: a module cache
# written into the disposable case would be read-only and could not be removed.
go_cache="$(go env GOCACHE 2>/dev/null || true)"
go_module_cache="$(go env GOMODCACHE 2>/dev/null || true)"
go_path="$(go env GOPATH 2>/dev/null || true)"

export HOME="${sandbox_home}"
export TMPDIR="${sandbox_tmp}"
export XDG_CACHE_HOME="${sandbox_home}/.cache"
export XDG_CONFIG_HOME="${sandbox_home}/.config"
export XDG_DATA_HOME="${sandbox_home}/.local/share"
export XDG_STATE_HOME="${sandbox_home}/.local/state"

failures=0
pass_count=0

report_pass() {
  pass_count=$((pass_count + 1))
  printf '  PASS  %s\n' "$1"
}

report_fail() {
  failures=$((failures + 1))
  printf '  FAIL  %s\n' "$1" >&2
}

# expect_refusal <label> <expected message fragment> <command...>: the command
# must exit nonzero and say why.
expect_refusal() {
  local label="$1"
  local expected="$2"
  shift 2
  local output=""
  local status=0
  output="$("$@" 2>&1)" || status=$?
  if [[ "${status}" -eq 0 ]]; then
    report_fail "${label}: expected a refusal, the command exited 0 (${output})"
    return 0
  fi
  if [[ "${output}" != *"${expected}"* ]]; then
    report_fail "${label}: refusal did not name '${expected}': ${output}"
    return 0
  fi
  report_pass "${label}"
}

# expect_success <label> <command...>
expect_success() {
  local label="$1"
  shift
  local output=""
  if ! output="$("$@" 2>&1)"; then
    report_fail "${label}: expected success, got: ${output}"
    return 0
  fi
  report_pass "${label}"
}

printf 'cleanup-safety: shell guard\n'
guard_root="${case_root}/guard"
mkdir -p "${guard_root}/owned/deep" "${guard_root}/sibling"
printf 'survives\n' >"${guard_root}/owned/deep/keep.txt"
printf 'survives\n' >"${guard_root}/sibling/keep.txt"
ln -s "${guard_root}/owned" "${guard_root}/link"

# The safe case first: an owned descendant is deleted and its root stays.
expect_success "owned descendant is removed" \
  cleanup_safety_rm_rf "${guard_root}" "${guard_root}/owned/deep" "owned descendant"
if [[ -e "${guard_root}/owned/deep" ]]; then
  report_fail "owned descendant is removed: the target still exists"
fi
# A second delete of an absent target is a no-op, not a failure.
expect_success "absent target is a no-op" \
  cleanup_safety_rm_rf "${guard_root}" "${guard_root}/owned/deep" "absent descendant"

expect_refusal "target is \$HOME" "is \$HOME" \
  cleanup_safety_rm_rf "${guard_root}" "${HOME}" "target"
expect_refusal "target is the filesystem root" "filesystem root" \
  cleanup_safety_rm_rf "${guard_root}" "/" "target"
expect_refusal "target is the working directory" "the working directory" \
  cleanup_safety_rm_rf "${guard_root}" "${repo_root}" "target"
expect_refusal "target contains the working directory" "contains" \
  cleanup_safety_rm_rf "$(dirname "$(dirname "${repo_root}")")" "$(dirname "${repo_root}")" "target"
expect_refusal "target is outside the owned root" "outside the owned root" \
  cleanup_safety_rm_rf "${guard_root}/owned" "${guard_root}/sibling" "target"
expect_refusal "target is the owned root itself" "is the owned root itself" \
  cleanup_safety_rm_rf "${guard_root}" "${guard_root}" "target"
expect_refusal "target is a symlink" "is a symlink" \
  cleanup_safety_rm_rf "${guard_root}" "${guard_root}/link" "target"
expect_refusal "target is relative" "is relative" \
  cleanup_safety_rm_rf "${guard_root}" "owned/deep" "target"
expect_refusal "target is empty" "is empty" \
  cleanup_safety_rm_rf "${guard_root}" "" "target"
expect_refusal "target uses home expansion" "home expansion" \
  cleanup_safety_rm_rf "${guard_root}" "~/scratch" "target"
expect_refusal "owned root is the filesystem root" "filesystem root" \
  cleanup_safety_rm_rf "/" "/tmp" "target"
expect_refusal "owned root is \$HOME" "is \$HOME" \
  cleanup_safety_rm_rf "${HOME}" "${HOME}/.cache" "target"
mkdir -p "${guard_root}/checkout/.git"
# The root holds the checkout, so the root proof refuses it before the target
# rule can: a target-side refusal is unreachable once the root - an ancestor of
# every target - may not carry a checkout. The target-side rule stays as defence
# in depth, and the refusal still names the checkout.
expect_refusal "a checkout beneath the owned root is refused" "contains the git checkout" \
  cleanup_safety_rm_rf "${guard_root}" "${guard_root}/checkout" "target"

if [[ -f "${guard_root}/sibling/keep.txt" && -f "${sandbox_home}/keep.txt" && -f "${sentinel_dir}/sentinel.txt" ]]; then
  report_pass "every refusal left its target and the sentinel intact"
else
  report_fail "a refusal deleted case state"
fi

printf 'cleanup-safety: Python guard\n'
python_guard() {
  python3 - "$@" <<'PY'
import sys
from pathlib import Path

sys.path.insert(0, str(Path("scripts/local").resolve()))
from cleanup_safety import UnsafeCleanup, make_scratch, remove_file, remove_tree  # noqa: E402

case = Path(sys.argv[2])
root = case / "owned"
root.mkdir(parents=True, exist_ok=True)
(kind_payload := root / "deep")
kind_payload.mkdir(exist_ok=True)
(root / "deep" / "keep.txt").write_text("survives\n", encoding="utf-8")
sibling = case / "sibling"
sibling.mkdir(exist_ok=True)
(sibling / "keep.txt").write_text("survives\n", encoding="utf-8")
link = case / "link"
if not link.exists():
    link.symlink_to(root)
    link.unlink()
    link.symlink_to(sibling)

kind = sys.argv[1]
targets = {
    "home": Path.home(),
    "root": Path("/"),
    "cwd": Path.cwd(),
    "outside": sibling,
    "symlink": link,
    "relative": Path("owned/deep"),
    "empty": Path(""),
    "owned-root": root,
}
if kind == "scratch":
    created = make_scratch(root, "case-")
    assert created.parent == root, created
    remove_tree(created, root)
    assert not created.exists()
    print("scratch round-trip")
elif kind == "owned":
    remove_tree(root / "deep", root)
    assert not (root / "deep").exists()
    print("owned descendant removed")
elif kind == "file":
    probe = root / "probe.txt"
    probe.write_text("x", encoding="utf-8")
    remove_file(probe, root)
    assert not probe.exists()
    print("owned file removed")
else:
    try:
        remove_tree(targets[kind], root)
    except UnsafeCleanup as refusal:
        print(f"refused: {refusal}")
        raise SystemExit(3) from None
    else:
        raise SystemExit(f"{kind} was not refused")
PY
}

case_dir="${case_root}/python"
mkdir -p "${case_dir}"
for kind in home root cwd outside symlink relative empty owned-root; do
  expect_refusal "python refuses a ${kind} target" "refused:" python_guard "${kind}" "${case_dir}"
done
expect_success "python removes an owned descendant" python_guard owned "${case_dir}"
expect_success "python removes an owned file" python_guard file "${case_dir}"
expect_success "python creates and removes one scratch directory" python_guard scratch "${case_dir}"
if [[ -f "${case_dir}/sibling/keep.txt" && -f "${sandbox_home}/keep.txt" ]]; then
  report_pass "python refusals left their targets intact"
else
  report_fail "python guard deleted case state"
fi

printf 'cleanup-safety: Node guard\n'
node_guard() {
  local kind="$1"
  local case_dir="$2"
  node --input-type=module -e '
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { removeOwnedTree, UnsafeCleanup } from "./scripts/lib/cleanup-safety.mjs";

const [kind, caseDir] = process.argv.slice(1);
const root = join(caseDir, "owned");
mkdirSync(join(root, "deep"), { recursive: true });
writeFileSync(join(root, "deep", "keep.txt"), "survives\n");
const sibling = join(caseDir, "sibling");
mkdirSync(sibling, { recursive: true });
writeFileSync(join(sibling, "keep.txt"), "survives\n");
const link = join(caseDir, "link");
if (!existsSync(link)) symlinkSync(sibling, link);
const targets = {
  home: homedir(),
  root: "/",
  cwd: process.cwd(),
  outside: sibling,
  symlink: link,
  relative: "owned/deep",
  empty: "",
  "owned-root": root,
};
if (kind === "owned") {
  removeOwnedTree(join(root, "deep"), root);
  if (existsSync(join(root, "deep"))) throw new Error("the owned descendant survived");
  console.log("owned descendant removed");
} else {
  try {
    removeOwnedTree(targets[kind], root);
  } catch (error) {
    if (!(error instanceof UnsafeCleanup)) throw error;
    console.log(`refused: ${error.message}`);
    process.exit(3);
  }
  throw new Error(`${kind} was not refused`);
}
' "${kind}" "${case_dir}"
}
case_dir="${case_root}/node"
mkdir -p "${case_dir}"
for kind in home root cwd outside symlink relative empty owned-root; do
  expect_refusal "node refuses a ${kind} target" "refused:" node_guard "${kind}" "${case_dir}"
done
expect_success "node removes an owned descendant" node_guard owned "${case_dir}"
if [[ -f "${case_dir}/sibling/keep.txt" && -f "${sandbox_home}/keep.txt" ]]; then
  report_pass "node refusals left their targets intact"
else
  report_fail "node guard deleted case state"
fi

printf 'cleanup-safety: root admission (AT1384-CLN-ROOT-CLAIM)\n'
# A root is proved from the protected side too: a root that is an ancestor of
# $HOME, or that is or carries a git checkout, reaches the protected tree below
# it, so it is refused before anything beneath it is resolved. Every root below
# is disposable case state and the sentinel sits outside all of them.
roots_case="${case_root}/roots"
mkdir -p "${sandbox_home}/.cache/root-ancestor/deep" \
  "${sandbox_home}/.cache/apptheory-owned/deep" \
  "${roots_case}/foreign/.git" "${roots_case}/foreign/src" \
  "${roots_case}/share/foreign/.git" "${roots_case}/share/plain"
printf 'survives\n' >"${sandbox_home}/.cache/root-ancestor/deep/keep.txt"
printf 'survives\n' >"${sandbox_home}/.cache/apptheory-owned/deep/keep.txt"
printf 'survives\n' >"${roots_case}/foreign/src/keep.go"
printf 'survives\n' >"${roots_case}/share/plain/keep.txt"

expect_refusal "owned root is an ancestor of \$HOME" "is never an ancestor of it" \
  cleanup_safety_rm_rf "${case_root}" "${sandbox_home}/.cache/root-ancestor" "target"
expect_refusal "owned root is a git checkout" "is a git checkout" \
  cleanup_safety_rm_rf "${roots_case}/foreign" "${roots_case}/foreign/src" "target"
expect_refusal "owned root carries a git checkout" "contains the git checkout" \
  cleanup_safety_rm_rf "${roots_case}/share" "${roots_case}/share/plain" "target"
# The target under the working directory does not exist, so even a guard that
# stopped refusing could delete nothing: the case proves the refusal, not damage.
expect_refusal "owned root is the working directory" "is the working directory" \
  cleanup_safety_rm_rf "${repo_root}" "${repo_root}/.cleanup-safety-cwd-probe" "target"
# The legitimate control: a strict descendant of an owned cache root still
# deletes, because ownership is a resolved declaration and not a name guess.
expect_success "an owned cache root still deletes its descendant" \
  cleanup_safety_rm_rf "${sandbox_home}/.cache/apptheory-owned" "${sandbox_home}/.cache/apptheory-owned/deep" "owned cache descendant"
if [[ -e "${sandbox_home}/.cache/apptheory-owned/deep" ]]; then
  report_fail "an owned cache descendant was not removed"
fi

python_root_guard() {
  python3 - "$@" <<'PYROOT'
import sys
from pathlib import Path

sys.path.insert(0, str(Path("scripts/local").resolve()))
from cleanup_safety import UnsafeCleanup, owned_work_root, remove_tree  # noqa: E402

kind = sys.argv[1]
case = Path(sys.argv[2])
home = Path.home()
if kind == "work-root":
    try:
        owned_work_root(case / "roots" / "share", label="work directory", create=False)
    except UnsafeCleanup as refusal:
        print(f"refused: {refusal}")
        raise SystemExit(3) from None
    raise SystemExit("work-root was not refused")
roots = {
    "ancestor-root": (case, home / ".cache" / "root-ancestor"),
    "checkout-root": (case / "roots" / "foreign", case / "roots" / "foreign" / "src"),
    "containing-root": (case / "roots" / "share", case / "roots" / "share" / "plain"),
    "home-root": (home, home / ".cache" / "apptheory-owned"),
    "cwd-root": (Path.cwd(), Path.cwd() / ".cleanup-safety-cwd-probe"),
}
root, target = roots[kind]
try:
    remove_tree(target, root)
except UnsafeCleanup as refusal:
    print(f"refused: {refusal}")
    raise SystemExit(3) from None
raise SystemExit(f"{kind} was not refused")
PYROOT
}
for kind in ancestor-root checkout-root containing-root home-root cwd-root work-root; do
  expect_refusal "python refuses a ${kind} root" "refused:" python_root_guard "${kind}" "${case_root}"
done
if [[ -f "${sandbox_home}/.cache/root-ancestor/deep/keep.txt" && -f "${roots_case}/foreign/src/keep.go" && -f "${roots_case}/share/plain/keep.txt" ]]; then
  report_pass "python root refusals left their trees intact"
else
  report_fail "python root refusals deleted case state"
fi

node_root_guard() {
  node --input-type=module -e '
import { join } from "node:path";
import { homedir } from "node:os";
import { removeOwnedTree, UnsafeCleanup } from "./scripts/lib/cleanup-safety.mjs";

const [kind, caseDir] = process.argv.slice(1);
const home = homedir();
const roots = {
  "ancestor-root": [caseDir, join(home, ".cache", "root-ancestor")],
  "checkout-root": [join(caseDir, "roots", "foreign"), join(caseDir, "roots", "foreign", "src")],
  "containing-root": [join(caseDir, "roots", "share"), join(caseDir, "roots", "share", "plain")],
  "home-root": [home, join(home, ".cache", "apptheory-owned")],
  "cwd-root": [process.cwd(), join(process.cwd(), ".cleanup-safety-cwd-probe")],
};
const [root, target] = roots[kind];
try {
  removeOwnedTree(target, root);
} catch (error) {
  if (!(error instanceof UnsafeCleanup)) throw error;
  console.log(`refused: ${error.message}`);
  process.exit(3);
}
throw new Error(`${kind} was not refused`);
' "${1}" "${2}"
}
for kind in ancestor-root checkout-root containing-root home-root cwd-root; do
  expect_refusal "node refuses a ${kind} root" "refused:" node_root_guard "${kind}" "${case_root}"
done
if [[ -f "${sandbox_home}/.cache/root-ancestor/deep/keep.txt" && -f "${roots_case}/foreign/src/keep.go" && -f "${roots_case}/share/plain/keep.txt" && -f "${sentinel_dir}/sentinel.txt" ]]; then
  report_pass "node root refusals left their trees and the sentinel intact"
else
  report_fail "node root refusals deleted case state"
fi

# The synthetic checkouts are this gate's own empty markers: they are removed by
# their fixed paths once every case has run, so the disposable case tree carries
# no checkout when the holder is cleared at exit. A marker that is already gone
# means a delete that had to refuse went through.
if ! rmdir -- "${roots_case}/foreign/.git" "${roots_case}/share/foreign/.git" "${guard_root}/checkout/.git"; then
  report_fail "a synthetic checkout marker did not survive the root refusals"
fi

printf 'cleanup-safety: corrected cleanup defects\n'

# 1. scripts/stage-theorycloud-apptheory-subtree.sh deletes whatever --output (or
#    its environment override) names. Pre-fix, an override naming $HOME deleted
#    the home directory.
stage_case="${case_root}/stage"
mkdir -p "${stage_case}"
# $HOME's parent is an ancestor of $HOME, so the output parent is refused as an
# owned root before the output itself is resolved.
expect_refusal "subtree staging refuses \$HOME as its output" "is never an ancestor of it" \
  env THEORYCLOUD_APPTHEORY_SUBTREE_OUTPUT_DIR="${HOME}" \
  bash scripts/stage-theorycloud-apptheory-subtree.sh
expect_refusal "subtree staging refuses the filesystem root" "no ownable parent" \
  bash scripts/stage-theorycloud-apptheory-subtree.sh --output /
expect_refusal "subtree staging refuses the checkout itself" "the working directory" \
  bash scripts/stage-theorycloud-apptheory-subtree.sh --output "${repo_root}"
mkdir -p "${stage_case}/unowned"
printf 'survives\n' >"${stage_case}/unowned/keep.txt"
expect_refusal "subtree staging refuses a directory it did not stage" "cannot prove the directory is its own" \
  bash scripts/stage-theorycloud-apptheory-subtree.sh --output "${stage_case}/unowned"
if [[ -f "${stage_case}/unowned/keep.txt" && -f "${sandbox_home}/keep.txt" ]]; then
  report_pass "subtree staging refusals left their targets intact"
else
  report_fail "subtree staging deleted case state"
fi

# 1b. The TheoryCloud subtree publish stages into a directory the run itself
#     creates under the runner's temp directory, and that directory is the owned
#     root the stage script asks the guard to prove. Naming the output directly
#     in the shared temp directory - the publish path's shape until 2026-12-11 -
#     asks the guard to vouch for a tree that also holds other people's entries,
#     and on a GitHub-hosted runner that scan cannot finish, so the correct
#     refusal stopped the publish that followed the 2026-12-11 promotion
#     (run 48800088663, step "Sync AppTheory subtree into shared theorycloud
#     source state"). These two cases are that pair, proved here rather than on
#     a promotion: the old location refuses with the guard's message, and the
#     default stages into a parent it creates.
#
#     A hosted /tmp is simulated by a shared temp directory that holds an entry
#     the runner user cannot enter. A scan that cannot finish must stay a
#     refusal: if the guard ever treats an unfinished scan as a pass, the first
#     case below fails here instead of on a promotion.
shared_temp_case="${stage_case}/shared-temp"
mkdir -p "${shared_temp_case}/foreign"
chmod 000 "${shared_temp_case}/foreign"
# The path a default of "<shared temp directory>/apptheory-theorycloud" expands
# to, which is what the publish workflow passed before this fix.
old_shape_output="${shared_temp_case}/apptheory-theorycloud"
if [[ "$(id -u)" -eq 0 ]]; then
  # root enters every directory, so no scan can be made to fail this way; the
  # refusal itself is covered by the unowned and protected-location cases.
  printf '  SKIP  subtree publish refuses an output named directly in a shared temp directory (root can scan every entry)\n'
else
  expect_refusal "subtree publish refuses an output named directly in a shared temp directory" \
    "cannot be proved free of a git checkout" \
    env THEORYCLOUD_S3_SYNC_DRY_RUN=true THEORYCLOUD_APPTHEORY_SUBTREE_OUTPUT_DIR='' \
    bash scripts/sync-theorycloud-apptheory-subtree.sh --stage lab --output "${old_shape_output}"
fi
chmod 700 "${shared_temp_case}/foreign"

runner_temp_case="${stage_case}/runner-temp"
default_stage_parent="${runner_temp_case}/apptheory-theorycloud"
default_stage_output="${default_stage_parent}/subtree"
if [[ -e "${default_stage_parent}" ]]; then
  report_fail "the default staging case did not start from an absent staging parent"
fi
expect_success "the subtree publish default stages into a parent the run creates" \
  env RUNNER_TEMP="${runner_temp_case}" THEORYCLOUD_APPTHEORY_SUBTREE_OUTPUT_DIR='' \
  THEORYCLOUD_S3_SYNC_DRY_RUN=true \
  bash scripts/sync-theorycloud-apptheory-subtree.sh --stage lab
# The parent exists because the run created it, it holds only this run's output,
# and the staged subtree - with the provenance manifest the publish relies on -
# sits strictly inside it.
if [[ -d "${default_stage_parent}" ]] \
  && [[ "$(ls -A "${default_stage_parent}")" == "subtree" ]] \
  && [[ -f "${default_stage_output}/source-manifest.json" ]]; then
  report_pass "the default staging output sits strictly inside the parent the run created"
else
  report_fail "the default staging output is not strictly inside ${default_stage_parent}"
fi

# 2. scripts/verify-cdk-synth-location-independent.sh deletes its scratch root,
#    which an environment override can replace.
expect_refusal "synth location independence refuses \$HOME as its copy root" "refused before any delete" \
  env APPTHEORY_CDK_SYNTH_COPY_DIR="${HOME}" bash scripts/verify-cdk-synth-location-independent.sh
expect_refusal "synth location independence refuses a relative copy root" "refused before any delete" \
  env APPTHEORY_CDK_SYNTH_COPY_DIR="cache/synth" bash scripts/verify-cdk-synth-location-independent.sh
expect_refusal "synth location independence refuses the checkout as its copy root" "refused before any delete" \
  env APPTHEORY_CDK_SYNTH_COPY_DIR="${repo_root}" bash scripts/verify-cdk-synth-location-independent.sh

# 3. scripts/local/verify-lambda-assets.py deletes its --work-dir and everything it
#    put beneath it.
expect_refusal "lambda assets refuse \$HOME as the work directory" "is \$HOME" \
  python3 scripts/local/verify-lambda-assets.py --work-dir "${HOME}"
expect_refusal "lambda assets refuse a relative work directory" "is relative" \
  python3 scripts/local/verify-lambda-assets.py --work-dir assets/work

# 4. scripts/local/local_clients.py deletes the one scratch tree of a run.
expect_refusal "local clients refuse a scratch root that is a home scratch" "is not" \
  python3 -c '
import sys
from pathlib import Path
sys.path.insert(0, str(Path("scripts/local").resolve()))
import local_clients as suite
try:
    suite.remove_scratch(Path(sys.argv[1]) / "kept", Path(sys.argv[1]).parent / "elsewhere")
except suite.UnsafeCleanup as refusal:
    print(f"refused: {refusal}")
    raise SystemExit(3) from None
else:
    raise SystemExit("the scratch root was not refused")
' "${case_root}"
mkdir -p "${case_root}/kept"
printf 'survives\n' >"${case_root}/kept/keep.txt"
expect_refusal "local clients refuse a scratch sibling of their root" "refused:" \
  python3 -c '
import sys
from pathlib import Path
sys.path.insert(0, str(Path("scripts/local").resolve()))
import local_clients as suite
case = Path(sys.argv[1])
(case / "owned").mkdir(exist_ok=True)
try:
    suite.remove_scratch(case / "kept", case / "owned")
except suite.UnsafeCleanup as refusal:
    print(f"refused: {refusal}")
    raise SystemExit(3) from None
else:
    raise SystemExit("the scratch root was not refused")
' "${case_root}"

# 5. The scaffold bundlers clear their asset output directory.
expect_refusal "the TypeScript scaffold bundler refuses \$HOME as its output" "refusing to clear" \
  node templates/apptheory-init/ts/cdk/bundle.cjs . "${HOME}"
expect_refusal "the Python scaffold bundler refuses \$HOME as its output" "refusing to clear" \
  node templates/apptheory-init/py/cdk/bundle.cjs . "${HOME}"
expect_refusal "the TypeScript scaffold bundler refuses the filesystem root" "refusing to clear" \
  node templates/apptheory-init/ts/cdk/bundle.cjs . /

# 6. The release asset build destroys the checkout it builds in.
#
# The property moved rather than changed. The build used to be one leg of
# scripts/publish-release-assets.sh, which built and published from the same
# file; it is now scripts/build-release-assets.sh alone, the only release script
# that clears dist/, and the publish half (scripts/publish-draft-release-assets.sh)
# fills a draft that is already built. So the guard is asserted where the clear
# is: a checkout that may persist, and a workspace carrying work the build would
# delete, are both refused.
printf 'cleanup-safety: release build workspace\n'
build_repo="${case_root}/release-build/repo"
mkdir -p "${build_repo}/scripts/lib" "${build_repo}/scripts/release" "${build_repo}/bin"
cp scripts/build-release-assets.sh "${build_repo}/scripts/build-release-assets.sh"
cp scripts/read-version.sh "${build_repo}/scripts/read-version.sh"
if [[ -f scripts/lib/cleanup-safety.sh ]]; then
  cp scripts/lib/cleanup-safety.sh "${build_repo}/scripts/lib/cleanup-safety.sh"
fi
# The release tree's guard: the build sources it, so the fixture carries it whole -
# the same rule, run against the fixture's workspace.
for release_lib in scripts/release/*.sh; do
  cp "${release_lib}" "${build_repo}/scripts/release/"
done
# The version-alignment check before the build is stubbed and the build itself is
# a stub, so this case reaches the dist/ clear without building anything: what it
# judges is the workspace that clear leaves behind. The make stub names itself,
# which is how the case observes that the run got past the guard.
cat >"${build_repo}/scripts/verify-version-alignment.sh" <<'SH'
#!/usr/bin/env bash
exit 0
SH
chmod +x "${build_repo}/scripts/verify-version-alignment.sh"
cat >"${build_repo}/bin/make" <<'SH'
#!/usr/bin/env bash
echo "fixture reached make build"
exit 0
SH
chmod +x "${build_repo}/bin/make"
printf '/dist/\n' >"${build_repo}/.gitignore"
printf '0.0.0\n' >"${build_repo}/VERSION"
printf 'survives\n' >"${build_repo}/tracked.txt"
mkdir -p "${build_repo}/dist"
printf 'stale\n' >"${build_repo}/dist/stale-artifact.txt"
# The fixture keeps its git directory outside the worktree, so the disposable
# case tree carries no checkout and stays removable through the guard: an owned
# root that carries a checkout is refused (AT1384-CLN-ROOT-CLAIM).
build_gitdir="${case_root}/release-build/gitdir"
(
  export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
  export GIT_AUTHOR_NAME=cleanup-safety GIT_AUTHOR_EMAIL=cleanup-safety@example.invalid
  export GIT_COMMITTER_NAME=cleanup-safety GIT_COMMITTER_EMAIL=cleanup-safety@example.invalid
  export GIT_DIR="${build_gitdir}" GIT_WORK_TREE="${build_repo}"
  git init -q -b main
  git add -A
  git commit -q -m "fixture"
)
build_real="$(cd "${build_repo}" && pwd -P)"
build_commit="$(GIT_DIR="${build_gitdir}" GIT_WORK_TREE="${build_repo}" git rev-parse HEAD)"
printf 'modified by the operator\n' >"${build_repo}/tracked.txt"
printf 'untracked operator work\n' >"${build_repo}/untracked.txt"

expect_refusal "the release build refuses a checkout that is not a hosted workspace" "not a hosted runner workspace" \
  env -u GITHUB_ACTIONS GIT_DIR="${build_gitdir}" GIT_WORK_TREE="${build_repo}" \
  PATH="${build_repo}/bin:${PATH}" \
  RELEASE_COMMIT="${build_commit}" \
  bash "${build_repo}/scripts/build-release-assets.sh" 0.0.0
expect_refusal "the release build refuses a workspace carrying surviving work" "carries modified or untracked files" \
  env GITHUB_ACTIONS=true GITHUB_WORKSPACE="${build_real}" \
  GIT_DIR="${build_gitdir}" GIT_WORK_TREE="${build_repo}" \
  PATH="${build_repo}/bin:${PATH}" \
  RELEASE_COMMIT="${build_commit}" \
  bash "${build_repo}/scripts/build-release-assets.sh" 0.0.0

if [[ -f "${build_repo}/untracked.txt" ]] &&
  grep -Fq 'modified by the operator' "${build_repo}/tracked.txt" &&
  [[ -f "${build_repo}/dist/stale-artifact.txt" ]]; then
  report_pass "the release build's refusals left the surviving work and the stale artifact untouched"
else
  report_fail "the release build destroyed checkout state it was supposed to refuse"
fi

# A clean, disposable workspace must still reach the build: the guard lets the
# run through, clears only the owned build output, and the build stub runs. The
# run is expected to stop at the first real step after the stub (this fixture
# stubs nothing further), so the exit status is not the assertion - the marker
# the make stub prints is, because reaching it means the dist/ clear already
# happened.
rm -f "${build_repo}/untracked.txt"
(
  cd "${build_repo}"
  export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
  export GIT_DIR="${build_gitdir}" GIT_WORK_TREE="${build_repo}"
  git checkout -q -- tracked.txt
)
build_output="$(env GITHUB_ACTIONS=true GITHUB_WORKSPACE="${build_real}" \
  GIT_DIR="${build_gitdir}" GIT_WORK_TREE="${build_repo}" \
  PATH="${build_repo}/bin:${PATH}" \
  RELEASE_COMMIT="${build_commit}" \
  bash "${build_repo}/scripts/build-release-assets.sh" 0.0.0 2>&1)" || true
if [[ "${build_output}" != *"fixture reached make build"* ]]; then
  report_fail "a clean disposable workspace did not reach the build: ${build_output}"
# dist/ is the build's owned root, so the stale artifact is gone and the
# directory itself may remain: nothing outside dist/ may be touched.
elif [[ -e "${build_repo}/dist/stale-artifact.txt" ]]; then
  report_fail "a clean disposable workspace reached the build, but the stale artifact inside the owned root survived"
elif [[ ! -f "${build_repo}/tracked.txt" || ! -f "${build_repo}/VERSION" ]]; then
  report_fail "a clean disposable workspace reached the build, but tracked workspace files did not survive"
else
  report_pass "a clean disposable workspace reaches the build after clearing only the owned dist/ contents"
fi

# 7. The Go local runner proves ownership before removing run scratch state.
#
# The filter names every surface this gate advertises, including the
# root-admission regression TestOwnedRootRefusesAncestorsAndCheckouts: #1384's
# standalone filter omitted it, so the one named regression the cleanup work
# introduced was covered by the full Go gate and hosted CI but not by this gate
# (ADV-1384-R3-01).
# The prune's own guard is here too: TestPruneRemovalsGoThroughTheOwnershipProof
# fails when the prune's source reaches for a bare recursive delete instead of the
# ownership proof with its root scoped to the one item it removes (L9, LN-P13).
cleanup_go_tests='TestRemoveOwnedTree|TestNormalizeDataDir|TestOwnedRootRefusesAncestorsAndCheckouts|TestPruneRemovalsGoThroughTheOwnershipProof'
expect_success "the local runner's ownership tests pass" \
  env GOCACHE="${go_cache}" GOMODCACHE="${go_module_cache}" GOPATH="${go_path}" \
  go test ./internal/localrunner -run "${cleanup_go_tests}" -count=1

printf 'cleanup-safety: %d passed, %d failed\n' "${pass_count}" "${failures}"
if ((failures > 0)); then
  echo "cleanup-safety: FAIL (${failures} case(s))" >&2
  exit 1
fi
echo "cleanup-safety: PASS"
