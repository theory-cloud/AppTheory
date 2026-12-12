#!/usr/bin/env bash
# Purpose: run the shared examples-lint gate and prove it fails closed.
#
# The gate enforces the four reference-curriculum invariants (see
# scripts/examples_lint.py and docs/testing-guide.md): no unauthorized mutation
# routes, no unconditionally mounted test seams, no middleware-skipping routes and
# no hardcoded "authorized" guards. This wrapper runs the fixture table first, so
# a gate that stops catching a defect fails here instead of passing quietly.
#
#   bash scripts/verify-examples-lint.sh             # fixtures, then the tree
#   bash scripts/verify-examples-lint.sh --self-test # fixtures only
#   bash scripts/verify-examples-lint.sh --json      # the tree, machine-readable
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

mode="check"
json=""
for arg in "$@"; do
  case "${arg}" in
    --self-test) mode="self-test" ;;
    --json) json="--json" ;;
    *)
      echo "examples-lint: FAIL (unknown argument: ${arg})" >&2
      exit 2
      ;;
  esac
done

if ! command -v python3 >/dev/null 2>&1; then
  echo "examples-lint: BLOCKED (python3 not found)" >&2
  exit 2
fi
if [[ ! -f scripts/examples_lint.py ]]; then
  echo "examples-lint: FAIL (missing scripts/examples_lint.py)" >&2
  exit 1
fi

fixtures="scripts/fixtures/examples-lint"
if [[ ! -d "${fixtures}" ]]; then
  echo "examples-lint: FAIL (missing ${fixtures})" >&2
  exit 1
fi

# The rule ids this gate owns. A fixture that expects a rule outside this set is a
# broken control, not a passing one.
rules="$(python3 scripts/examples_lint.py --list-rules | sort)"

failures=0

# A passing tree must pass: the positive controls are the shapes that satisfy each
# invariant, including the seam the AT-1 remediation produced.
if ! python3 scripts/examples_lint.py --root "${fixtures}/pass" >/dev/null 2>"${TMPDIR:-/tmp}/examples-lint-pass.err"; then
  echo "examples-lint self-test: FAIL (the positive fixtures must pass)" >&2
  python3 scripts/examples_lint.py --root "${fixtures}/pass" >&2 || true
  failures=$((failures + 1))
fi

for case_dir in "${fixtures}"/fail/*; do
  name="$(basename "${case_dir}")"
  expected_file="${case_dir}/expect.txt"
  if [[ ! -f "${expected_file}" ]]; then
    echo "examples-lint self-test: FAIL (${name} has no expect.txt)" >&2
    failures=$((failures + 1))
    continue
  fi

  output="$(python3 scripts/examples_lint.py --root "${case_dir}" 2>&1)" && status=0 || status=$?
  if [[ "${status}" -eq 0 ]]; then
    echo "examples-lint self-test: FAIL (${name} passed but must fail)" >&2
    failures=$((failures + 1))
    continue
  fi

  while IFS= read -r rule; do
    [[ -z "${rule}" ]] && continue
    if ! grep -qx "${rule}" <<<"${rules}"; then
      echo "examples-lint self-test: FAIL (${name} expects unknown rule ${rule})" >&2
      failures=$((failures + 1))
      continue
    fi
    if ! grep -q ": ${rule}:" <<<"${output}"; then
      echo "examples-lint self-test: FAIL (${name} did not report ${rule})" >&2
      printf '%s\n' "${output}" >&2
      failures=$((failures + 1))
    fi
  done <"${expected_file}"
done

# An annotation naming an unknown rule, or one that excuses nothing, is a broken
# exemption: both are covered above by their fixtures. The positive tree proves the
# other direction — that a well-formed exemption passes.

if [[ "${failures}" -ne 0 ]]; then
  echo "examples-lint self-test: FAIL (${failures} control(s))" >&2
  exit 1
fi
echo "examples-lint self-test: PASS ($(ls -d "${fixtures}"/fail/* | wc -l | tr -d ' ') negative controls, 1 positive tree)"

if [[ "${mode}" == "self-test" ]]; then
  exit 0
fi

if [[ -n "${json}" ]]; then
  exec python3 scripts/examples_lint.py --format json
fi
exec python3 scripts/examples_lint.py
