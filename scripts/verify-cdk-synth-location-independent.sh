#!/usr/bin/env bash
# Purpose: prove CDK example templates hash identically from a relocated copy.
#
# scripts/verify-cdk-synth.sh pins one SHA-256 per example. A hash only proves
# location independence if synthesis from another absolute path produces the
# same bytes, so this gate copies the working tree (without dependency trees or
# build output), synthesizes there, and requires every pinned hash to match
# again. Nothing outside $HOME is written: the copy is scratch for the Docker
# share and is removed unless --keep is passed.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."
root="$(pwd -P)"

# shellcheck source=scripts/lib/cleanup-safety.sh
source "scripts/lib/cleanup-safety.sh"
# shellcheck source=scripts/lib/copy-synth-tree.sh
source "scripts/lib/copy-synth-tree.sh"

keep=0
for arg in "$@"; do
  case "${arg}" in
    --keep) keep=1 ;;
    *) echo "cdk-synth-location-independent: FAIL (unknown argument ${arg})" >&2; exit 2 ;;
  esac
done

if ! command -v rsync >/dev/null 2>&1; then
  echo "cdk-synth-location-independent: BLOCKED (rsync not found)" >&2
  exit 2
fi

# The copy is scratch the gate owns: it lives under this gate's own directory
# beneath $HOME/.cache, and it is the only thing this gate deletes. The gate owns
# that directory and not the shared cache around it, because an owned root is
# never an ancestor of a protected location and never carries a checkout - a
# shared cache holds other tools' trees and can hold a nested repository
# (Factory docs/162, AT1384-CLN-ROOT-CLAIM). An override that names $HOME, the
# filesystem root, the working directory or the checkout - or that resolves
# outside the gate's own directory - is refused before anything is removed, so a
# mistyped override cannot reach `rm -rf`. The default is a directory inside the
# gate's own root, so the default run deletes a strict descendant and never the
# root itself.
cache_root="${HOME}/.cache"
state_root="${cache_root}/apptheory-cdk-synth-location-independent"
scratch="${APPTHEORY_CDK_SYNTH_COPY_DIR:-${state_root}/copy}"
copy="${scratch}/repo"
if [[ "${scratch}" != "${state_root}/"* || "${scratch}" == "${state_root}/" ]]; then
  echo "cdk-synth-location-independent: FAIL (APPTHEORY_CDK_SYNTH_COPY_DIR must be a directory inside ${state_root}; ${scratch} is refused before any delete)" >&2
  exit 2
fi
mkdir -p -- "${state_root}"
if ! state_root_real="$(cleanup_safety_owned_root "${state_root}" "synth scratch root")"; then
  echo "cdk-synth-location-independent: FAIL (${state_root} is not an owned scratch root)" >&2
  exit 2
fi
if ! cleanup_safety_rm_rf "${state_root_real}" "${scratch}" "synth copy scratch"; then
  echo "cdk-synth-location-independent: FAIL (refusing to clear ${scratch}: see cleanup-safety above)" >&2
  exit 2
fi
mkdir -p "${copy}"

# The copy is a source tree, not a second checkout; scripts/lib/copy-synth-tree.sh
# holds the one exclusion list (dependency trees, CDK output, asset staging,
# virtualenvs, caches and agent materializations stay out, `.git` never travels, the
# lambda-packaging example's committed layer node_modules stays in, and ts/dist is
# kept because the staged assets consume it). The examples harness's `cdk-synth-all`
# row copies its tree the same way, so the two cannot drift.
if ! copy_synth_tree "${root}" "${copy}"; then
  echo "cdk-synth-location-independent: FAIL (could not copy the tree into ${copy})" >&2
  exit 2
fi

epoch="0"
if git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  epoch="$(git show -s --format=%ct HEAD)"
fi
export SOURCE_DATE_EPOCH="${epoch}"

echo "cdk-synth-location-independent: synthesizing ${copy}"
if ! (cd "${copy}" && bash scripts/verify-cdk-synth.sh); then
  echo "cdk-synth-location-independent: FAIL (copied checkout did not reproduce the pinned hashes)" >&2
  exit 1
fi

if [[ "${keep}" -eq 0 ]]; then
  if ! cleanup_safety_rm_rf "${state_root_real}" "${scratch}" "synth copy scratch"; then
    echo "cdk-synth-location-independent: FAIL (could not clear ${scratch})" >&2
    exit 2
  fi
fi
echo "cdk-synth-location-independent: PASS"
