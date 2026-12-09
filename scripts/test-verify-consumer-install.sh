#!/usr/bin/env bash
# Purpose: negative and positive controls for the consumer-install proof
# environment (THE-3794).
#
# The gate used to resolve its Python from ambient PATH and require it to import
# pip without ever checking that it could. A host whose `python3` was a pip-less
# virtual environment failed inside the bundling proof, and the only way through
# was to repair that interpreter by hand. These controls prove the precondition now
# fails closed with a named cause, that a usable interpreter passes, and that the
# proof environment is built under the gate's own scratch directory rather than in
# the operator's HOME.
#
# Every case is local and offline: nothing is built, installed or downloaded.
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
gate="${repo_root}/scripts/verify-consumer-install.sh"
pass_count=0

tmp="$(mktemp -d "${TMPDIR:-/tmp}/apptheory-consumer-install.XXXXXX")"
trap 'rm -rf "${tmp}"' EXIT

fail_case() {
  echo "test-verify-consumer-install: FAIL ($1)" >&2
  shift
  if [[ $# -gt 0 ]]; then cat "$@" >&2; fi
  exit 1
}

# A stub interpreter that answers `-c "import venv, ensurepip"` but refuses pip:
# the shape of the pip-less proof venv that broke this gate.
mkdir -p "${tmp}/stub/bin" "${tmp}/home" "${tmp}/scratch"
real_python="$(command -v python3)"
cat >"${tmp}/stub/bin/python3" <<STUB
#!/usr/bin/env bash
if [[ "\${1:-}" == "-m" && "\${2:-}" == "pip" ]]; then
  echo "No module named pip" >&2
  exit 1
fi
exec "${real_python}" "\$@"
STUB
chmod +x "${tmp}/stub/bin/python3"

# Case A: a pip-less interpreter is refused with exit 2 and an actionable message.
status=0
HOME="${tmp}/home" TMPDIR="${tmp}/scratch" PATH="${tmp}/stub/bin:${PATH}" \
  bash "${gate}" --check-bootstrap >"${tmp}/pip-less.log" 2>&1 || status=$?
[[ "${status}" -eq 2 ]] || fail_case "a pip-less interpreter exited ${status}, want 2" "${tmp}/pip-less.log"
grep -Fq "consumer-install: BLOCKED" "${tmp}/pip-less.log" ||
  fail_case "a pip-less interpreter did not report BLOCKED" "${tmp}/pip-less.log"
grep -Fq "pip" "${tmp}/pip-less.log" ||
  fail_case "the refusal did not name pip" "${tmp}/pip-less.log"
grep -Fq "ensurepip" "${tmp}/pip-less.log" ||
  fail_case "the refusal did not name the repair" "${tmp}/pip-less.log"
pass_count=$((pass_count + 1))
echo "test-verify-consumer-install: PASS a pip-less interpreter fails closed with a named cause"

# Case B: a usable interpreter passes, and both the base and the proof interpreter
# are reported.
HOME="${tmp}/home" TMPDIR="${tmp}/scratch" bash "${gate}" --check-bootstrap \
  >"${tmp}/ok.log" 2>&1 || fail_case "a usable interpreter was refused" "${tmp}/ok.log"
grep -Fq "consumer-install: bootstrap OK" "${tmp}/ok.log" ||
  fail_case "the bootstrap check did not confirm a usable interpreter" "${tmp}/ok.log"
grep -Fq "proof environment Python" "${tmp}/ok.log" ||
  fail_case "the bootstrap check did not report the proof environment" "${tmp}/ok.log"
pass_count=$((pass_count + 1))
echo "test-verify-consumer-install: PASS a usable interpreter proves its own environment"

# Case C: the proof environment is built under the gate's own scratch directory, so
# the proof is reproducible from an empty HOME and TMPDIR and never depends on a
# repaired ambient environment. An interpreter may cache its own bytecode under
# HOME (CPython does on macOS); what must not appear there is the gate's proof
# environment or any consumer environment it builds.
HOME="${tmp}/home" TMPDIR="${tmp}/scratch" bash "${gate}" --check-bootstrap \
  >"${tmp}/proof.log" 2>&1 || fail_case "the bootstrap check failed with an empty HOME" "${tmp}/proof.log"
proof_path="$(awk '/proof-venv\/bin\/python/ {print; exit}' "${tmp}/proof.log")"
[[ -n "${proof_path}" ]] || fail_case "the proof environment path was not reported" "${tmp}/proof.log"
# It must live in a temporary directory, never under the operator's HOME.
case "${proof_path}" in
  "${tmp}/home"/*) fail_case "the proof environment was built under HOME: ${proof_path}" ;;
esac
case "${proof_path}" in
  *proof-venv/bin/python) ;;
  *) fail_case "the reported proof interpreter is not a venv interpreter: ${proof_path}" ;;
esac
# A consumer environment under HOME would mean the proof ran against persisted
# state rather than a fresh one. (An interpreter may write its own bytecode cache
# under HOME, so only the gate's own environment names are checked.)
if find "${tmp}/home" -type d \( -name 'consumer-py' -o -name 'consumer-ts' -o -name 'consumer-cdk' \) | grep -q .; then
  fail_case "the gate created a consumer environment under HOME: $(find "${tmp}/home" -type d -name 'consumer-*' | head -3)"
fi
pass_count=$((pass_count + 1))
echo "test-verify-consumer-install: PASS the proof environment stays out of HOME"

echo "test-verify-consumer-install: PASS (${pass_count} checks)"
