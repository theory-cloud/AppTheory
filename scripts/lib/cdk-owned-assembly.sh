#!/usr/bin/env bash
# Purpose: the one way a repository script invokes the CDK CLI, so the synthesis
# it runs writes into an assembly directory the run owns and removes.
#
# aws-cdk-lib creates a temporary cloud assembly under `$TMPDIR/cdk.outXXXXXX`
# whenever a synthesis names no output directory (cloud-assembly-api's
# `determineOutputDirectory`), and it removes that directory only from a
# `process.on("exit")` handler. A killed, timed-out or crashed process never runs
# the handler, so each such invocation can leave one temp assembly behind in the
# operator's `$TMPDIR` (Factory docs/173 item 29, THE-3929).
#
# `-o <owned dir>` and `CDK_OUTDIR=<owned dir>` keep the assembly inside the run:
# `-o` tells the CLI where to synthesize and `CDK_OUTDIR` tells the app the CLI
# runs where to synthesize (`new cdk.App()` reads it into every App that names no
# outdir). The run removes that directory when it ends, after a success and after
# a failure, through the cleanup-safety guard - never an unguarded `rm -rf`.
#
# Usage, from a script that already has an exit trap:
#
#   source "scripts/lib/cdk-owned-assembly.sh"
#   cdk_owned_assembly_create "ssr-site-smoke" || exit 1
#   cdk_owned_assembly_run "examples/cdk/ssr-site" deploy "${stack}" --require-approval never
#   cdk_owned_assembly_remove "ssr-site deploy assembly"
#
# The owned directory lives under this script's own directory beneath
# `$HOME/.cache` and not in the shared cache around it, because an owned root is
# never an ancestor of a protected location and never carries a checkout (Factory
# docs/162, AT1384-CLN-ROOT-CLAIM). Only a strict descendant of that root is ever
# removed.

# shellcheck source=cleanup-safety.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/cleanup-safety.sh"

CDK_OWNED_ASSEMBLY_STATE_ROOT="${HOME}/.cache/apptheory-cdk-assembly"
CDK_OWNED_ASSEMBLY_ROOT_REAL=""
CDK_OWNED_ASSEMBLY_DIR=""

# cdk_owned_assembly_create <label>: create one assembly directory this run owns
# and record it in CDK_OWNED_ASSEMBLY_DIR. The directory is empty and inside the
# run's own root; the label only names it so a leftover is attributable to its
# caller. It sets the variable rather than echoing the path, so it is called
# directly - never in a command substitution, which would lose the record.
cdk_owned_assembly_create() {
  local label="${1:-cdk}"
  label="$(printf '%s' "${label}" | tr -cd '[:alnum:]._-')"
  if [[ -z "${label}" ]]; then
    echo "cdk-owned-assembly: FAIL (a label names the owned directory; an empty one is refused)" >&2
    return 1
  fi
  mkdir -p -- "${CDK_OWNED_ASSEMBLY_STATE_ROOT}"
  CDK_OWNED_ASSEMBLY_ROOT_REAL="$(cleanup_safety_owned_root "${CDK_OWNED_ASSEMBLY_STATE_ROOT}" "CDK assembly state root")" || return 1
  CDK_OWNED_ASSEMBLY_DIR="$(cleanup_safety_scratch "${CDK_OWNED_ASSEMBLY_STATE_ROOT}" "${label}-")" || return 1
}

# cdk_owned_assembly_remove [label]: remove the owned assembly directory. A second
# call, or a call before one was created, does nothing. The removal goes through
# the cleanup-safety guard, so a path outside the run's own root is refused
# instead of deleted.
cdk_owned_assembly_remove() {
  local label="${1:-CDK assembly}"
  if [[ -z "${CDK_OWNED_ASSEMBLY_DIR}" ]]; then
    return 0
  fi
  local target="${CDK_OWNED_ASSEMBLY_DIR}"
  CDK_OWNED_ASSEMBLY_DIR=""
  if [[ ! -e "${target}" ]]; then
    return 0
  fi
  cleanup_safety_rm_rf "${CDK_OWNED_ASSEMBLY_ROOT_REAL}" "${target}" "${label}"
}

# cdk_owned_assembly_run <app-dir> <cdk args...>: run `npx cdk <cdk args> -o
# <owned dir>` in the app directory with CDK_OUTDIR set to the same owned
# directory, so neither the CLI nor the app it runs can fall back to a temporary
# assembly in `$TMPDIR`.
cdk_owned_assembly_run() {
  local app_dir="${1:-}"
  shift || true
  if [[ -z "${app_dir}" ]]; then
    echo "cdk-owned-assembly: FAIL (cdk_owned_assembly_run needs the app directory)" >&2
    return 2
  fi
  if [[ -z "${CDK_OWNED_ASSEMBLY_DIR}" ]]; then
    echo "cdk-owned-assembly: FAIL (no owned assembly directory; call cdk_owned_assembly_create first)" >&2
    return 2
  fi
  (
    cd "${app_dir}" || exit 1
    CDK_OUTDIR="${CDK_OWNED_ASSEMBLY_DIR}" npx cdk "$@" -o "${CDK_OWNED_ASSEMBLY_DIR}"
  )
}
