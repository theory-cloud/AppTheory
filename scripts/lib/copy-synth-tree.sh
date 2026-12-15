#!/usr/bin/env bash
# Purpose: copy a checkout's source tree into a directory the caller owns.
#
# scripts/verify-cdk-synth.sh proves that 26 CDK example stacks still synthesize to
# their pinned template hashes. Proving it installs each example's dependencies,
# synthesizes its app and stages its Lambda assets inside the app, so it cannot run
# in a checkout that other work is using. Two callers therefore work on a copy
# instead, and both take the copy from here so the two cannot drift:
#
#   * scripts/verify-cdk-synth-location-independent.sh, which proves the same hashes
#     hold from a different absolute path;
#   * the examples harness's `cdk-synth-all` row, which runs the whole proof on its
#     own copy of the tree so no app row ever waits for it and no target tree is
#     written.
#
# The copy is a source tree, not a second checkout. Dependency trees, CDK output,
# asset staging, virtualenvs, caches and the agent materializations stay out, and
# `.git` never travels: that is what keeps the copy small and makes it a fair test
# of a fresh tree. Two rules are load-bearing:
#
#   * the lambda-packaging example commits a Lambda layer's node_modules (the Lambda
#     image reads `/opt/nodejs/node_modules` from the layer), so that path is source
#     and its include rules come before the node_modules exclusion;
#   * `ts/dist` stays: it is checked-in build output that the staged assets consume.
#
# A copy without `.git` has no commit time, so `SOURCE_DATE_EPOCH` must be passed by
# the caller (both callers do). Otherwise synthesis would embed a different epoch and
# every pinned hash would differ for a reason that has nothing to do with the tree.
#
# This file creates nothing and deletes nothing. The caller makes the destination,
# owns it, and is the only one that removes it (scripts/lib/cleanup-safety.sh or
# scripts/local/cleanup_safety.py).

synth_tree_excludes=(
  --exclude '.git'
  --include 'examples/cdk/lambda-packaging/layers/node/nodejs/node_modules/'
  --include 'examples/cdk/lambda-packaging/layers/node/nodejs/node_modules/**'
  --exclude 'node_modules'
  --exclude 'cdk.out'
  --exclude '.cdk-asset-stage'
  --exclude '.venv'
  --exclude '__pycache__'
  --exclude '.ruff_cache'
  --exclude '/dist'
  --exclude '.theorymcp'
  --exclude '.agents'
  --exclude '.claude'
  --exclude '.codex'
  --exclude '.kimi-code'
  --exclude 'gov-infra/evidence'
)

# copy_synth_tree <source-root> <destination>: rsync a source tree into a directory
# that must already exist and be empty. A missing or non-empty destination is
# refused rather than merged into, because the caller proves the destination it
# owns and a merge would hide a second caller's copy.
copy_synth_tree() {
  local source="${1:-}"
  local destination="${2:-}"

  if ! command -v rsync >/dev/null 2>&1; then
    echo "copy-synth-tree: BLOCKED (rsync not found)" >&2
    return 2
  fi
  if [[ -z "${source}" || ! -d "${source}" ]]; then
    echo "copy-synth-tree: FAIL (source root ${source:-<empty>} is not a directory)" >&2
    return 2
  fi
  if [[ -z "${destination}" || ! -d "${destination}" ]]; then
    echo "copy-synth-tree: FAIL (destination ${destination:-<empty>} is not a directory)" >&2
    return 2
  fi
  if [[ -n "$(ls -A "${destination}" 2>/dev/null)" ]]; then
    echo "copy-synth-tree: FAIL (destination ${destination} is not empty)" >&2
    return 2
  fi

  # The trailing `/.` copies the contents of the source, not the source directory
  # itself, and `-a` keeps modes, symlinks and modification times.
  rsync -a "${synth_tree_excludes[@]}" "${source}/." "${destination}/"
}

# Run as a command: copy this repository's tree, or an explicit source root, into a
# destination the caller names.
if [[ "${BASH_SOURCE[0]}" == "${0}" ]]; then
  set -euo pipefail
  script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  case "$#" in
    1) copy_synth_tree "$(cd "${script_dir}/../.." && pwd)" "$1" ;;
    2) copy_synth_tree "$1" "$2" ;;
    *)
      echo "usage: copy-synth-tree.sh [source-root] <destination>" >&2
      exit 2
      ;;
  esac
fi
