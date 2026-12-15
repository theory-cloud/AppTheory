#!/usr/bin/env bash
# Purpose: print the canonical repo version from VERSION with release-please comments stripped.
#
# Usage:
#   scripts/read-version.sh              # the working tree's VERSION
#   scripts/read-version.sh --at <sha>   # the VERSION that commit records
#
# `--at` exists so a caller can reconcile a dispatch against a commit it has not
# checked out yet - the recovery names a release merge by commit, and the tag it
# names must be that commit's version. One parser, so the two readings cannot
# drift.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

commit=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --at)
      commit="${2:-}"
      shift 2
      ;;
    --help | -h)
      sed -n '3,12p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      echo "version: FAIL (unknown argument $1)" >&2
      exit 1
      ;;
  esac
done

if [[ -n "${commit}" ]]; then
  if [[ ! "${commit}" =~ ^[0-9a-fA-F]{40}$ ]]; then
    echo "version: FAIL (--at ${commit} is not a full commit SHA)" >&2
    exit 1
  fi
  if ! raw="$(git show "${commit}:VERSION" 2>/dev/null)"; then
    echo "version: FAIL (commit ${commit} records no VERSION)" >&2
    exit 1
  fi
else
  if [[ ! -f "VERSION" ]]; then
    echo "version: FAIL (missing VERSION)" >&2
    exit 1
  fi
  raw="$(cat VERSION)"
fi

line="${raw%%$'\n'*}"
line="${line%%#*}"
version="$(printf "%s" "${line}" | tr -d ' \t\r\n')"

if [[ -z "${version}" ]]; then
  echo "version: FAIL (empty VERSION)" >&2
  exit 1
fi

echo "${version}"
