#!/usr/bin/env bash
# Purpose: the one path a release, verification or lab script takes to delete a
# directory, so a caller-controlled value can never reach `rm -rf` unproven.
#
# Factory docs/162 (the 2026-12-07 incident) makes the rule non-negotiable: a
# recursive delete resolves its target and proves the target is a strict
# descendant of an explicitly owned root *before* deleting. A `mktemp -d` result
# is not evidence on its own, because an empty or relative override replaces it
# silently.
#
# Usage, sourced from the script that already knows which root it owns:
#
#   source "$(dirname "${BASH_SOURCE[0]}")/lib/cleanup-safety.sh"
#   cleanup_safety_rm_rf "${repo_root}" "${repo_root}/dist" "build output"
#   scratch="$(cleanup_safety_scratch "${state_root}" apptheory-run-)"
#
# Refused: an empty value, a relative value, `~`, a target that is a symlink, a
# target that resolves outside the owned root, and a target that is or contains
# the filesystem root, `$HOME`, the working directory or the checkout.
#
# A root is held to the same list from the other side (Factory docs/162 R3,
# AT1384-CLN-ROOT-CLAIM): it is refused when it *is* one of those protected
# locations - `/`, `$HOME`, the working directory, the checkout - and when it is
# an *ancestor* of one, because `-rf` beneath an accepted parent reaches the
# protected tree below it. A root that is a git checkout, or that carries a
# checkout anywhere beneath it, is refused too: deleting inside either can take
# a checkout's history. A strict descendant of an owned temporary or cache root
# (`$HOME/.cache/<tool>`) stays legitimate, so ownership is a resolved
# declaration rather than a guess about names.
#
# A refusal is an actionable error on stderr and a nonzero status; it is never
# swallowed.

# cleanup_safety_canonical <path>: echo the physical path, or fail when it does
# not resolve to an existing directory.
cleanup_safety_canonical() {
  local path="$1"
  local resolved
  if ! resolved="$(cd -P -- "${path}" 2>/dev/null && pwd -P)"; then
    return 1
  fi
  printf '%s\n' "${resolved}"
}

cleanup_safety_home() {
  local resolved_home=""
  if [[ -n "${HOME:-}" ]] && resolved_home="$(cleanup_safety_canonical "${HOME}")"; then
    printf '%s\n' "${resolved_home}"
  fi
}

# cleanup_safety_protected_locations: echo one "name:path" line per location no
# cleanup may target or contain, and no owned root may be or hold. A location
# this process cannot resolve is skipped, so a missing checkout never becomes a
# default path.
cleanup_safety_protected_locations() {
  home_real="$(cleanup_safety_home || true)"
  cwd_real="$(cleanup_safety_canonical "${PWD}" || true)"
  if [[ -n "${cwd_real}" ]]; then
    checkout_real="$(cleanup_safety_checkout "${cwd_real}" || true)"
  fi
  printf '%s\n' \
    "the filesystem root:/" \
    "\$HOME:${home_real}" \
    "the working directory:${cwd_real}" \
    "the checkout:${checkout_real}"
}

# cleanup_safety_contained_checkout <root-real>: echo the first git checkout that
# sits beneath the root, or nothing when the tree carries none. The root's own
# `.git` is checked by the caller, so the traversal starts one level down. A walk
# that cannot finish is a refusal for the caller: an uninspected tree is not a
# tree proved free of a checkout.
cleanup_safety_contained_checkout() {
  local root_real="$1"
  local found=""
  if ! found="$(find "${root_real}" -mindepth 2 -name .git -prune -print -quit 2>/dev/null)"; then
    return 1
  fi
  [[ -n "${found}" ]] || return 0
  dirname -- "${found}"
}

# cleanup_safety_owned_root <path>: echo the resolved owned root, or refuse.
cleanup_safety_owned_root() {
  local root="${1:-}"
  local label="${2:-owned root}"
  local root_real=""

  if [[ -z "${root}" ]]; then
    echo "cleanup-safety: FAIL (${label} is empty; an empty path is never resolved against the working directory)" >&2
    return 1
  fi
  if [[ "${root}" == "~" || "${root}" == "~/"* ]]; then
    echo "cleanup-safety: FAIL (${label} ${root} asks for home expansion; name the absolute path instead)" >&2
    return 1
  fi
  if [[ "${root}" != /* ]]; then
    echo "cleanup-safety: FAIL (${label} ${root} is relative; a cleanup path must be absolute)" >&2
    return 1
  fi
  if [[ -L "${root}" ]]; then
    echo "cleanup-safety: FAIL (${label} ${root} is a symlink; an owned root is a real directory)" >&2
    return 1
  fi
  if ! root_real="$(cleanup_safety_canonical "${root}")"; then
    echo "cleanup-safety: FAIL (${label} ${root} is not an existing directory)" >&2
    return 1
  fi
  local protected_name="" protected_path="" protected_line=""
  while IFS= read -r protected_line; do
    protected_name="${protected_line%%:*}"
    protected_path="${protected_line#*:}"
    [[ -n "${protected_path}" ]] || continue
    if [[ "${root_real}" == "${protected_path}" ]]; then
      echo "cleanup-safety: FAIL (${label} ${root_real} is ${protected_name}, which no script owns)" >&2
      return 1
    fi
    # Containment runs from the root towards the protected path: a root that is
    # an ancestor of one holds it, so `rm -rf` beneath the root reaches it. The
    # reverse direction - a root inside a protected path - is the legitimate
    # owned cache root and is not refused here.
    if [[ "${protected_path}" == "${root_real}/"* ]]; then
      echo "cleanup-safety: FAIL (${label} ${root_real} contains ${protected_name} ${protected_path}; an owned root is never an ancestor of it)" >&2
      return 1
    fi
  done < <(cleanup_safety_protected_locations)
  if [[ -e "${root_real}/.git" ]]; then
    echo "cleanup-safety: FAIL (${label} ${root_real} is a git checkout; its history is not cleanup state)" >&2
    return 1
  fi
  local contained_checkout=""
  if ! contained_checkout="$(cleanup_safety_contained_checkout "${root_real}")"; then
    echo "cleanup-safety: FAIL (${label} ${root_real} cannot be proved free of a git checkout)" >&2
    return 1
  fi
  if [[ -n "${contained_checkout}" ]]; then
    echo "cleanup-safety: FAIL (${label} ${root_real} contains the git checkout ${contained_checkout}; an owned root never carries one)" >&2
    return 1
  fi
  printf '%s\n' "${root_real}"
}

# cleanup_safety_check <root-real> <target> <label>: echo the resolved target or
# refuse. Split from the delete so a caller can prove a path it only inspects.
cleanup_safety_check() {
  local root_real="$1"
  local target="${2:-}"
  local label="${3:-cleanup target}"
  local parent="" base="" parent_real="" target_real=""

  if [[ -z "${target}" ]]; then
    echo "cleanup-safety: FAIL (${label} is empty; an empty cleanup path is never resolved against the working directory)" >&2
    return 1
  fi
  if [[ "${target}" == "~" || "${target}" == "~/"* ]]; then
    echo "cleanup-safety: FAIL (${label} ${target} asks for home expansion; name the absolute path instead)" >&2
    return 1
  fi
  if [[ "${target}" != /* ]]; then
    echo "cleanup-safety: FAIL (${label} ${target} is relative; a cleanup path must be absolute)" >&2
    return 1
  fi
  if [[ -L "${target}" ]]; then
    echo "cleanup-safety: FAIL (${label} ${target} is a symlink; a link is never followed or deleted)" >&2
    return 1
  fi

  parent="$(dirname -- "${target}")"
  base="$(basename -- "${target}")"
  if ! parent_real="$(cleanup_safety_canonical "${parent}")"; then
    # No parent means no directory to delete; the path is still checked below so
    # a dangerous *name* cannot pass silently.
    target_real="${target}"
  else
    target_real="${parent_real}/${base}"
  fi

  # `.`/`..` are resolved by the parent's physical path above; a target that is a
  # bare separator (or one spelled with repeated separators) is normalised here
  # so it is compared as the filesystem root it is.
  while [[ "${target_real}" == */ && "${target_real}" != "/" ]]; do
    target_real="${target_real%/}"
  done
  if [[ -z "${target_real}" ]]; then
    target_real="/"
  fi
  if [[ "${target_real}" == "${root_real}" ]]; then
    echo "cleanup-safety: FAIL (${label} ${target_real} is the owned root itself, not a descendant of it)" >&2
    return 1
  fi

  local protected_name="" protected_path="" protected_line=""
  while IFS= read -r protected_line; do
    protected_name="${protected_line%%:*}"
    protected_path="${protected_line#*:}"
    [[ -n "${protected_path}" ]] || continue
    if [[ "${target_real}" == "${protected_path}" ]]; then
      echo "cleanup-safety: FAIL (${label} ${target_real} is ${protected_name})" >&2
      return 1
    fi
    if [[ "${protected_path}" == "${target_real}/"* ]]; then
      echo "cleanup-safety: FAIL (${label} ${target_real} contains ${protected_name} ${protected_path})" >&2
      return 1
    fi
  done < <(cleanup_safety_protected_locations)
  if [[ -e "${target_real}/.git" ]]; then
    echo "cleanup-safety: FAIL (${label} ${target_real} is a git checkout; its history is not cleanup state)" >&2
    return 1
  fi
  if [[ "${target_real}" != "${root_real}/"* ]]; then
    echo "cleanup-safety: FAIL (${label} ${target_real} is outside the owned root ${root_real})" >&2
    return 1
  fi
  printf '%s\n' "${target_real}"
}

# cleanup_safety_checkout <path>: echo the nearest enclosing git checkout.
cleanup_safety_checkout() {
  local current="$1"
  while :; do
    if [[ -e "${current}/.git" ]]; then
      printf '%s\n' "${current}"
      return 0
    fi
    if [[ "${current}" == "/" ]]; then
      return 1
    fi
    current="$(dirname -- "${current}")"
  done
}

# cleanup_safety_rm_rf <owned-root> <target> [label]: delete a directory tree
# that provably sits inside the owned root.
cleanup_safety_rm_rf() {
  local root="${1:-}"
  local target="${2:-}"
  local label="${3:-cleanup target}"
  local root_real="" target_real=""

  root_real="$(cleanup_safety_owned_root "${root}" "owned root")" || return 1
  target_real="$(cleanup_safety_check "${root_real}" "${target}" "${label}")" || return 1
  if [[ ! -e "${target_real}" ]]; then
    return 0
  fi
  if [[ ! -d "${target_real}" ]]; then
    echo "cleanup-safety: FAIL (${label} ${target_real} is not a directory; a recursive delete needs a directory target)" >&2
    return 1
  fi
  # A tree copied from a package cache can hold 0555 directories; unlinking their
  # contents needs the directory writable again. Only the proven target is
  # widened, and a second failure is reported rather than hidden.
  if ! rm -rf -- "${target_real}" 2>/dev/null; then
    chmod -R u+w -- "${target_real}" 2>/dev/null || true
    rm -rf -- "${target_real}"
  fi
}

# cleanup_safety_rm_f <owned-root> <target> [label]: delete one file that
# provably sits inside the owned root.
cleanup_safety_rm_f() {
  local root="${1:-}"
  local target="${2:-}"
  local label="${3:-cleanup file}"
  local root_real="" target_real=""

  root_real="$(cleanup_safety_owned_root "${root}" "owned root")" || return 1
  target_real="$(cleanup_safety_check "${root_real}" "${target}" "${label}")" || return 1
  if [[ ! -e "${target_real}" ]]; then
    return 0
  fi
  if [[ -d "${target_real}" ]]; then
    echo "cleanup-safety: FAIL (${label} ${target_real} is a directory; a recursive delete needs cleanup_safety_rm_rf)" >&2
    return 1
  fi
  rm -f -- "${target_real}"
}

# cleanup_safety_clear_root <owned-root> [label]: remove every entry inside an
# owned root, and only those entries. A caller that must empty a build directory
# proves the directory it owns instead of naming the directory's parent - which
# is a checkout or an ancestor of one - as its root.
cleanup_safety_clear_root() {
  local root="${1:-}"
  local label="${2:-owned root contents}"
  local root_real="" entry="" entries=()
  local nullglob_was_set=0 dotglob_was_set=0

  root_real="$(cleanup_safety_owned_root "${root}" "${label}")" || return 1
  shopt -q nullglob && nullglob_was_set=1
  shopt -q dotglob && dotglob_was_set=1
  shopt -s nullglob dotglob
  for entry in "${root_real}"/*; do
    entries+=("${entry}")
  done
  if ((nullglob_was_set == 0)); then
    shopt -u nullglob
  fi
  if ((dotglob_was_set == 0)); then
    shopt -u dotglob
  fi
  for entry in "${entries[@]+"${entries[@]}"}"; do
    if [[ -d "${entry}" && ! -L "${entry}" ]]; then
      cleanup_safety_rm_rf "${root_real}" "${entry}" "${label}" || return 1
    else
      cleanup_safety_rm_f "${root_real}" "${entry}" "${label}" || return 1
    fi
  done
}

# cleanup_safety_scratch <owned-root> <prefix>: create one fresh scratch
# directory inside an owned root and echo its path.
cleanup_safety_scratch() {
  local root="${1:-}"
  local prefix="${2:-scratch-}"
  local root_real=""

  root_real="$(cleanup_safety_owned_root "${root}" "scratch root")" || return 1
  mkdir -p -- "${root_real}"
  mktemp -d "${root_real}/${prefix}XXXXXX"
}
