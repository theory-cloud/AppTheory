#!/usr/bin/env bash
# Purpose: controls for the owned CDK assembly directory (THE-3929).
#
# aws-cdk-lib writes a temporary cloud assembly into `$TMPDIR/cdk.outXXXXXX`
# whenever a synthesis names no output directory, and removes it only from a
# `process.on("exit")` handler that a killed or timed-out process never runs.
# These controls prove the three surfaces that keep AppTheory's own CDK
# invocations out of that fallback:
#
#   1. the deploy/destroy scripts invoke the CDK CLI only through
#      scripts/lib/cdk-owned-assembly.sh, which passes `-o` and `CDK_OUTDIR`;
#   2. the helper hands the CLI an owned directory inside the run's own root,
#      removes it after a success and after a failure, and refuses a target
#      outside that root;
#   3. the CDK test suite synthesizes into directories it owns and takes away,
#      leaving no `cdk.out*` behind in an isolated `$TMPDIR`.
#
# Every case runs against a throwaway directory with its own `$TMPDIR`, and
# nothing outside that directory is read or removed.
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
tmp="$(mktemp -d "${TMPDIR:-/tmp}/apptheory-cdk-owned-assembly.XXXXXX")"
trap 'rm -rf "${tmp}"' EXIT

pass_count=0
fail_count=0

pass() {
  pass_count=$((pass_count + 1))
  printf 'ok %d - %s\n' "${pass_count}" "$1"
}

fail() {
  fail_count=$((fail_count + 1))
  printf 'not ok %d - %s\n' "$((pass_count + fail_count))" "$1" >&2
}

# --- 1. the deploy scripts have no unowned CDK invocation -------------------

# Every `cdk <subcommand>` or `npx cdk` a repository script runs in the shell
# must either pass its own output directory (`-o`/`--output`) or go through
# cdk_owned_assembly_run. Comment lines and message text are not invocations.
unowned_cdk_lines() {
  local file="$1"
  local line_number=0 line
  while IFS= read -r line; do
    line_number=$((line_number + 1))
    case "${line}" in
      \#*) continue ;;
    esac
    case "${line}" in
      *echo\ *|*printf\ *) continue ;;
    esac
    if [[ "${line}" =~ (^|[[:space:]])npx[[:space:]]+cdk[[:space:]] || "${line}" =~ (^|[[:space:]])cdk[[:space:]]+(synth|deploy|destroy|diff|list|bootstrap|watch)([[:space:]]|$) ]]; then
      if [[ "${line}" != *" -o "* && "${line}" != *"--output "* && "${line}" != *"--output="* && "${line}" != *cdk_owned_assembly_run* ]]; then
        printf '%s:%d: %s\n' "${file}" "${line_number}" "${line}"
      fi
    fi
  done <"${file}"
}

unowned=""
for script in \
  "scripts/verify-ssr-site-smoke.sh" \
  "scripts/verify-ssr-only-provided-assets-site-smoke.sh" \
  "scripts/verify-cdk-synth.sh" \
  "scripts/verify-ssr-only-provided-assets-synth.sh" \
  "scripts/verify-scaffold-examples.sh"; do
  found="$(unowned_cdk_lines "${repo_root}/${script}" || true)"
  if [[ -n "${found}" ]]; then
    unowned="${unowned}${found}"$'\n'
  fi
done
if [[ -n "${unowned}" ]]; then
  fail "a repository CDK invocation names no owned output directory: ${unowned}"
else
  pass "every repository CDK invocation names an owned output directory"
fi

for script in scripts/verify-ssr-site-smoke.sh scripts/verify-ssr-only-provided-assets-site-smoke.sh; do
  body="$(grep -v '^[[:space:]]*#' "${repo_root}/${script}")"
  if [[ "${body}" == *"cdk_owned_assembly_run"* && "${body}" == *"cdk_owned_assembly_remove"* && "${body}" == *"cdk_owned_assembly_create"* ]]; then
    pass "${script} creates, uses and removes an owned CDK assembly directory"
  else
    fail "${script} does not carry the owned CDK assembly lifecycle"
  fi
done

# --- 2. the helper owns, reports and removes its directory ------------------

# A stand-in for the CDK CLI that behaves like aws-cdk-lib's App: it drops a
# tempcached assembly in $TMPDIR whenever the synthesis names no output
# directory, and records the invocation so the case can read it.
stub_bin="${tmp}/bin"
mkdir -p "${stub_bin}"
cat >"${stub_bin}/npx" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$*" >>"${CDK_STUB_LOG}"
printf '%s\n' "${CDK_OUTDIR:-}" >>"${CDK_STUB_LOG}"
printf '%s\n' "${PWD}" >>"${CDK_STUB_LOG}"
if [[ -z "${CDK_OUTDIR:-}" ]]; then
  mkdir -p "${TMPDIR:-/tmp}/cdk.out.stub.$$"
fi
if [[ "${CDK_STUB_FAIL:-0}" == "1" ]]; then
  exit 1
fi
out=""
previous=""
for arg in "$@"; do
  if [[ "${previous}" == "-o" ]]; then
    out="${arg}"
  fi
  previous="${arg}"
done
if [[ -z "${out}" ]]; then
  mkdir -p "${TMPDIR:-/tmp}/cdk.out.stub.$$"
fi
SH
chmod +x "${stub_bin}/npx"

app_dir="${tmp}/app"
mkdir -p "${app_dir}"

case_tmpdir="$(mktemp -d "${tmp}/isolated-tmp.XXXXXX")"

# shellcheck source=scripts/lib/cdk-owned-assembly.sh
source "${repo_root}/scripts/lib/cdk-owned-assembly.sh"
# The helper's own state root is this case's home, so the case never touches the
# operator's cache.
CDK_OWNED_ASSEMBLY_STATE_ROOT="${tmp}/state"

stub_log="${tmp}/stub-success.log"
cdk_owned_assembly_create "control-success"
owned="${CDK_OWNED_ASSEMBLY_DIR}"
if [[ -n "${owned}" && -d "${owned}" ]]; then
  pass "the helper creates an assembly directory it owns"
else
  fail "the helper did not create an assembly directory"
fi

PATH="${stub_bin}:${PATH}" TMPDIR="${case_tmpdir}" CDK_STUB_LOG="${stub_log}" \
  cdk_owned_assembly_run "${app_dir}" deploy Stack --require-approval never >/dev/null
recorded_args="$(sed -n '1p' "${stub_log}")"
recorded_outdir="$(sed -n '2p' "${stub_log}")"
recorded_cwd="$(sed -n '3p' "${stub_log}")"

if [[ "${recorded_args}" == *"-o ${owned}"* ]]; then
  pass "the CDK invocation passes -o <owned directory>"
else
  fail "the CDK invocation did not pass -o <owned directory>: ${recorded_args}"
fi
if [[ "${recorded_outdir}" == "${owned}" ]]; then
  pass "the CDK invocation exports CDK_OUTDIR=<owned directory>"
else
  fail "the CDK invocation exported CDK_OUTDIR=${recorded_outdir}, want ${owned}"
fi
app_dir_real="$(cd "${app_dir}" && pwd -P)"
if [[ "${recorded_cwd}" == "${app_dir_real}" ]]; then
  pass "the CDK invocation runs in the app directory"
else
  fail "the CDK invocation ran in ${recorded_cwd}, want ${app_dir_real}"
fi

cdk_owned_assembly_remove "control-success assembly"
if [[ ! -e "${owned}" ]]; then
  pass "the helper removes the owned assembly directory"
else
  fail "the helper left the owned assembly directory behind"
fi

leaked="$(find "${case_tmpdir}" -maxdepth 1 -name 'cdk.out*' -print 2>/dev/null | wc -l | tr -d ' ')"
if [[ "${leaked}" == "0" ]]; then
  pass "a successful CDK invocation leaks no cdk.out* directory into TMPDIR"
else
  fail "a successful CDK invocation leaked ${leaked} cdk.out* directory into TMPDIR"
fi

# A failing invocation: the exit trap the deploy scripts use still removes the
# owned directory, and nothing reaches TMPDIR.
failure_tmpdir="$(mktemp -d "${tmp}/isolated-tmp-fail.XXXXXX")"
failure_log="${tmp}/stub-failure.log"
harness="${tmp}/failing-run.sh"
cat >"${harness}" <<SH
#!/usr/bin/env bash
set -euo pipefail
source "${repo_root}/scripts/lib/cdk-owned-assembly.sh"
CDK_OWNED_ASSEMBLY_STATE_ROOT="${tmp}/state-failure"
cleanup() {
  cdk_owned_assembly_remove "control-failure assembly" || true
}
trap cleanup EXIT
cdk_owned_assembly_create "control-failure"
cdk_owned_assembly_run "${app_dir}" deploy Stack >/dev/null
SH
chmod +x "${harness}"
if PATH="${stub_bin}:${PATH}" TMPDIR="${failure_tmpdir}" CDK_STUB_LOG="${failure_log}" CDK_STUB_FAIL=1 \
  "${harness}" >/dev/null 2>&1; then
  fail "a failing CDK invocation was reported as a success"
else
  pass "a failing CDK invocation fails the run"
fi
left="$(find "${tmp}/state-failure" -mindepth 1 -maxdepth 1 -type d 2>/dev/null | wc -l | tr -d ' ')"
if [[ "${left}" == "0" ]]; then
  pass "the exit trap removes the owned assembly directory after a failure"
else
  fail "the exit trap left ${left} owned assembly directory behind after a failure"
fi
leaked="$(find "${failure_tmpdir}" -maxdepth 1 -name 'cdk.out*' -print 2>/dev/null | wc -l | tr -d ' ')"
if [[ "${leaked}" == "0" ]]; then
  pass "a failing CDK invocation leaks no cdk.out* directory into TMPDIR"
else
  fail "a failing CDK invocation leaked ${leaked} cdk.out* directory into TMPDIR"
fi

# --- 3. the helper refuses a target outside its own root --------------------

outside="${tmp}/outside-target"
mkdir -p "${outside}"
CDK_OWNED_ASSEMBLY_STATE_ROOT="${tmp}/state"
cdk_owned_assembly_create "control-refusal"
CDK_OWNED_ASSEMBLY_DIR="${outside}"
if cdk_owned_assembly_remove "control-refusal assembly" >/dev/null 2>&1; then
  fail "the helper removed a directory outside its own root"
elif [[ -d "${outside}" ]]; then
  pass "the helper refuses to remove a directory outside its own root"
else
  fail "a refused removal still deleted the target"
fi
CDK_OWNED_ASSEMBLY_DIR=""

if cdk_owned_assembly_run "${app_dir}" deploy Stack >/dev/null 2>&1; then
  fail "the helper ran the CDK CLI with no owned assembly directory"
else
  pass "the helper refuses to run the CDK CLI with no owned assembly directory"
fi

# --- 4. the CDK test suite owns and removes every assembly it synthesizes ----

if [[ -d "${repo_root}/cdk/node_modules/aws-cdk-lib" ]] && command -v node >/dev/null 2>&1; then
  test_tmpdir="$(mktemp -d "${tmp}/isolated-tmp-cdktest.XXXXXX")"
  if (cd "${repo_root}/cdk" && TMPDIR="${test_tmpdir}" node \
    --require ./test/helpers/owned-assembly.cjs \
    --test test/refusal-label-bounds.test.cjs >/dev/null 2>&1); then
    leaked="$(find "${test_tmpdir}" -maxdepth 1 -name 'cdk.out*' -print 2>/dev/null | wc -l | tr -d ' ')"
    roots="$(find "${test_tmpdir}" -maxdepth 1 -name 'apptheory-cdk-assemblies-*' -print 2>/dev/null | wc -l | tr -d ' ')"
    if [[ "${leaked}" == "0" && "${roots}" == "0" ]]; then
      pass "a CDK test run leaves no cdk.out* directory and no owned root behind"
    else
      fail "a CDK test run left ${leaked} cdk.out* director(y/ies) and ${roots} owned root(s) behind"
    fi
  else
    fail "the CDK test run with the owned-assembly preload failed"
  fi
else
  printf 'skip - the CDK test census needs cdk/node_modules and node\n'
fi

if [[ "${fail_count}" -ne 0 ]]; then
  echo "cdk-owned-assembly: FAIL (${fail_count} failed, ${pass_count} passed)" >&2
  exit 1
fi
echo "cdk-owned-assembly: PASS (${pass_count} cases)"
