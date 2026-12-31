#!/usr/bin/env bash
# GovTheory Rubric Verifier (Single Entrypoint)
# Generated from pack version: 2ba585f48951
# Project: AppTheory (apptheory)
#
# This script is the deterministic verifier entrypoint for gov.validate.
# It reads planning state from gov-infra/planning/, runs repo-specific check
# commands, writes evidence under gov-infra/evidence/, and emits a fixed JSON
# report at gov-infra/evidence/gov-rubric-report.json.
#
# Usage (from repo root; scripts may be non-executable by default):
#   bash gov-infra/verifiers/gov-verify-rubric.sh
#
# Exit codes:
#   0 - All rubric items PASS
#   1 - One or more rubric items FAIL or BLOCKED
#   2 - Script error (missing dependencies, invalid config, etc.)
#
# Provenance note: git_head is emitted only when this repository is the resolved
# Git worktree root and HEAD is a 40-hex SHA-1 object ID. It is omitted when
# git/the intended Git tree is unavailable and in SHA-256 object-format
# repositories, whose longer object IDs are not yet in the schema.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
GOV_INFRA="${REPO_ROOT}/gov-infra"
PLANNING_DIR="${GOV_INFRA}/planning"
EVIDENCE_DIR="${GOV_INFRA}/evidence"
REPORT_PATH="${EVIDENCE_DIR}/gov-rubric-report.json"

# shellcheck source=../../scripts/lib/blocked.sh
source "${REPO_ROOT}/scripts/lib/blocked.sh"
# shellcheck source=../../scripts/lib/retry.sh
source "${REPO_ROOT}/scripts/lib/retry.sh"
# shellcheck source=../../scripts/lib/ts-runtime-deps.sh
source "${REPO_ROOT}/scripts/lib/ts-runtime-deps.sh"
# shellcheck source=../../scripts/lib/cdk-runtime-deps.sh
source "${REPO_ROOT}/scripts/lib/cdk-runtime-deps.sh"

# Always run checks from repo root so relative commands are stable.
cd "${REPO_ROOT}"

json_escape() {
  local s="$1"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  s="${s//$'\n'/\\n}"
  s="${s//$'\r'/\\r}"
  printf '%s' "$s"
}

validate_report_json() {
  local report_path="$1"

  if ! command -v python3 >/dev/null 2>&1; then
    echo "BLOCKED: missing required tool for report JSON validation: python3" >&2
    return 2
  fi

  python3 - "${report_path}" <<'PY'
import json
import sys
from pathlib import Path

try:
    json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
except Exception as exc:
    print(f"FAIL: generated rubric report is not valid JSON: {exc}", file=sys.stderr)
    sys.exit(1)
PY
}

validate_gov_rubric_report_v1() {
  local report_path="$1"

  if ! command -v python3 >/dev/null 2>&1; then
    echo "BLOCKED: missing required tool for report schema validation: python3" >&2
    return 2
  fi

  python3 - "${report_path}" <<'PY'
import json
import os
import re
import sys
from pathlib import Path

report_path = Path(sys.argv[1])
try:
    report = json.loads(report_path.read_text(encoding="utf-8"))
except Exception as exc:
    print(f"FAIL: generated rubric report is not valid JSON: {exc}", file=sys.stderr)
    sys.exit(1)

allowed_top_level = {"$schema", "schemaVersion", "timestamp", "git_head", "pack", "project", "summary", "results"}
allowed_result_keys = {"id", "category", "status", "message", "evidencePath"}
allowed_categories = {
    "Quality",
    "Consistency",
    "Completeness",
    "Security",
    "Compliance",
    "Maintainability",
    "Docs",
}
allowed_statuses = {"PASS", "FAIL", "BLOCKED"}
id_pattern = re.compile(r"^(QUA|CON|COM|SEC|CMP|MAI|DOC)-[0-9]+$")

errors = []

extra = set(report) - allowed_top_level
missing = {"schemaVersion", "timestamp", "pack", "project", "summary", "results"} - set(report)
if extra:
    errors.append(f"top-level additional properties are not allowed: {sorted(extra)}")
if missing:
    errors.append(f"missing required top-level properties: {sorted(missing)}")

if report.get("$schema") != "https://gov.pai.dev/schemas/gov-rubric-report.schema.json":
    errors.append("unexpected $schema value")
if report.get("schemaVersion") != 1:
    errors.append("schemaVersion must be 1")
if not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z", str(report.get("timestamp", ""))):
    errors.append("timestamp must be UTC seconds precision")
if "git_head" in report and not re.fullmatch(r"[0-9a-fA-F]{40}", str(report["git_head"])):
    errors.append("git_head must be a 40-hex SHA-1 object ID when present")

pack = report.get("pack")
if not isinstance(pack, dict):
    errors.append("pack must be an object")
else:
    if set(pack) != {"version", "digest"}:
        errors.append("pack must contain exactly version and digest")
    if not isinstance(pack.get("version"), str) or not isinstance(pack.get("digest"), str):
        errors.append("pack.version and pack.digest must be strings")

project = report.get("project")
if not isinstance(project, dict):
    errors.append("project must be an object")
else:
    if set(project) != {"name", "slug"}:
        errors.append("project must contain exactly name and slug")
    if not isinstance(project.get("name"), str) or not isinstance(project.get("slug"), str):
        errors.append("project.name and project.slug must be strings")
    elif not re.fullmatch(r"[a-z0-9-]+", project["slug"]):
        errors.append("project.slug must match ^[a-z0-9-]+$")

summary = report.get("summary")
if not isinstance(summary, dict):
    errors.append("summary must be an object")
else:
    if set(summary) != {"status", "pass", "fail", "blocked"}:
        errors.append("summary must contain exactly status, pass, fail, and blocked")
    if summary.get("status") not in allowed_statuses:
        errors.append("summary.status must be PASS, FAIL, or BLOCKED")
    for key in ("pass", "fail", "blocked"):
        if not isinstance(summary.get(key), int) or summary.get(key) < 0:
            errors.append(f"summary.{key} must be a non-negative integer")

results = report.get("results")
if not isinstance(results, list):
    errors.append("results must be an array")
else:
    pass_count = fail_count = blocked_count = 0
    for index, result in enumerate(results):
        if not isinstance(result, dict):
            errors.append(f"results[{index}] must be an object")
            continue
        extra = set(result) - allowed_result_keys
        missing = {"id", "category", "status"} - set(result)
        if extra:
            errors.append(f"results[{index}] has additional properties: {sorted(extra)}")
        if missing:
            errors.append(f"results[{index}] missing required properties: {sorted(missing)}")

        result_id = result.get("id")
        if not isinstance(result_id, str) or not id_pattern.fullmatch(result_id):
            errors.append(f"results[{index}].id is not gov_rubric_report.v1-compatible: {result_id!r}")
        category = result.get("category")
        if category not in allowed_categories:
            errors.append(f"results[{index}].category is not gov_rubric_report.v1-compatible: {category!r}")
        status = result.get("status")
        if status not in allowed_statuses:
            errors.append(f"results[{index}].status must be PASS, FAIL, or BLOCKED")
        elif status == "PASS":
            pass_count += 1
        elif status == "FAIL":
            fail_count += 1
        elif status == "BLOCKED":
            blocked_count += 1

        evidence_path = result.get("evidencePath")
        if evidence_path is not None:
            if not isinstance(evidence_path, str):
                errors.append(f"results[{index}].evidencePath must be a string when present")
            elif os.path.isabs(evidence_path):
                errors.append(f"results[{index}].evidencePath must be repo-relative, got absolute path")

    if isinstance(summary, dict):
        if summary.get("pass") != pass_count:
            errors.append(f"summary.pass={summary.get('pass')} does not match results PASS count {pass_count}")
        if summary.get("fail") != fail_count:
            errors.append(f"summary.fail={summary.get('fail')} does not match results FAIL count {fail_count}")
        if summary.get("blocked") != blocked_count:
            errors.append(
                f"summary.blocked={summary.get('blocked')} does not match results BLOCKED count {blocked_count}"
            )

if errors:
    print("FAIL: generated rubric report does not match gov_rubric_report.v1:", file=sys.stderr)
    for err in errors:
        print(f"- {err}", file=sys.stderr)
    sys.exit(1)
PY
}

initialize_report_provenance() {
  REPORT_TIMESTAMP="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  REPORT_GIT_HEAD=""
  if command -v git >/dev/null 2>&1; then
    REPORT_GIT_HEAD_CANDIDATE="$(git -C "${REPO_ROOT}" rev-parse --verify HEAD 2>/dev/null || true)"
    REPORT_GIT_TOPLEVEL="$(git -C "${REPO_ROOT}" rev-parse --show-toplevel 2>/dev/null || true)"
    if [[ "${REPORT_GIT_TOPLEVEL}" == "${REPO_ROOT}" && "${REPORT_GIT_HEAD_CANDIDATE}" =~ ^[0-9a-fA-F]{40}$ ]]; then
      REPORT_GIT_HEAD="${REPORT_GIT_HEAD_CANDIDATE}"
    fi
  fi
  REPORT_GIT_HEAD_JSON=""
  if [[ -n "${REPORT_GIT_HEAD}" ]]; then
    printf -v REPORT_GIT_HEAD_JSON '  "git_head": "%s",\n' "${REPORT_GIT_HEAD}"
  fi
}

require_intended_git_worktree_or_blocked() {
  if ! command -v git >/dev/null 2>&1; then
    echo "BLOCKED: git is unavailable; this check requires the intended Git worktree" >&2
    return 2
  fi

  local git_toplevel
  git_toplevel="$(git -C "${REPO_ROOT}" rev-parse --show-toplevel 2>/dev/null || true)"
  if [[ -z "${git_toplevel}" || "${git_toplevel}" != "${REPO_ROOT}" ]]; then
    echo "BLOCKED: repository root is not the intended Git worktree root" >&2
    return 2
  fi
}

if [[ "${GOV_RUBRIC_PROVENANCE_HELPER_ONLY:-}" == "1" ]]; then
  if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
    echo "Internal test helper mode is only available when sourced by verifier tests." >&2
    exit 2
  fi
  return 0
fi

# Optional repo-local tools directory (to enforce pinned tool versions deterministically).
# Tools are installed here (never system-wide) and put first on PATH.
GOV_TOOLS_DIR="${GOV_INFRA}/.tools"
GOV_TOOLS_BIN="${GOV_TOOLS_DIR}/bin"
GOV_TOOLS_PY_DIR="${GOV_TOOLS_DIR}/py"
GOV_TOOLS_PY_BIN="${GOV_TOOLS_PY_DIR}/bin"
GOV_TOOLS_PY_COV_DIR="${GOV_TOOLS_DIR}/py-coverage"
GOV_TOOLS_PY_COV_BIN="${GOV_TOOLS_PY_COV_DIR}/bin"
GOV_TOOLS_PY_RUNTIME_DIR="${GOV_TOOLS_DIR}/py-runtime"
GOV_TOOLS_PY_RUNTIME_BIN="${GOV_TOOLS_PY_RUNTIME_DIR}/bin"
mkdir -p "${GOV_TOOLS_BIN}"
export PATH="${GOV_TOOLS_BIN}:${GOV_TOOLS_PY_BIN}:${GOV_TOOLS_PY_RUNTIME_BIN}:${PATH}"

# Tool pins (optional; populated by gov.init when possible).
# If these remain unset, checks that depend on them should be marked BLOCKED (never "use whatever is installed").
PIN_GOLANGCI_LINT_VERSION="v2.14.0"
PIN_GOVULNCHECK_VERSION="v1.8.0"
PIN_OSV_SCANNER_VERSION="v1.9.2"
PIN_PIP_AUDIT_VERSION="2.10.0"
PIN_PY_COVERAGE_VERSION="7.6.10"

# Optional feature flags (opt-in pack features).
FEATURE_OSS_RELEASE="false"

# Coverage threshold (anti-drift; must match rubric docs).
COV_THRESHOLD="90"

# Ensure evidence directory exists
mkdir -p "${EVIDENCE_DIR}"

# Clean previous run outputs to prevent stale evidence from being misattributed.
rm -f \
  "${REPORT_PATH}" \
  "${EVIDENCE_DIR}/"*-output.log \
  "${EVIDENCE_DIR}/DOC-5-parity.log" \
  "${EVIDENCE_DIR}/go-coverage.out" \
  "${EVIDENCE_DIR}/go-coverage-summary.txt" \
  "${EVIDENCE_DIR}/ts-coverage-summary.txt" \
  "${EVIDENCE_DIR}/py-coverage-summary.txt" \
  "${EVIDENCE_DIR}/py-coverage.data"

# Initialize report structure
REPORT_SCHEMA_VERSION=1
initialize_report_provenance
PASS_COUNT=0
FAIL_COUNT=0
BLOCKED_COUNT=0

declare -a RESULTS=()
declare -a NONPASS_IDS=()
declare -a NONPASS_STATUSES=()
declare -a NONPASS_MESSAGES=()
declare -a NONPASS_EVIDENCE_PATHS=()

repo_relative_path() {
  local path="$1"
  if [[ "${path}" == "${REPO_ROOT}/"* ]]; then
    printf '%s' "${path#"${REPO_ROOT}/"}"
  else
    printf '%s' "${path}"
  fi
}

record_result() {
  local id="$1"
  local category="$2"
  local status="$3"
  local message="$4"
  local evidence_path="$5"
  local report_evidence_path
  report_evidence_path="$(repo_relative_path "${evidence_path}")"

  case "$status" in
    PASS) ((PASS_COUNT++)) || true ;;
    FAIL) ((FAIL_COUNT++)) || true ;;
    BLOCKED) ((BLOCKED_COUNT++)) || true ;;
    *) echo "Internal error: invalid status '${status}'" >&2; exit 2 ;;
  esac

  RESULTS+=(
    "{\"id\":\"$(json_escape "$id")\",\"category\":\"$(json_escape "$category")\",\"status\":\"$(json_escape "$status")\",\"message\":\"$(json_escape "$message")\",\"evidencePath\":\"$(json_escape "$report_evidence_path")\"}"
  )

  if [[ "$status" != "PASS" ]]; then
    NONPASS_IDS+=("$id")
    NONPASS_STATUSES+=("$status")
    NONPASS_MESSAGES+=("$message")
    NONPASS_EVIDENCE_PATHS+=("$evidence_path")
  fi
}

is_unset_token() {
  local v="$1"
  [[ -z "${v//[[:space:]]/}" ]] && return 0
  [[ "$v" == "UNSET:"* ]] && return 0
  [[ "$v" == "BLOCKED:"* ]] && return 0
  [[ "$v" == "{{"* ]] && return 0
  return 1
}

normalize_feature_flags() {
  if is_unset_token "$FEATURE_OSS_RELEASE"; then
    FEATURE_OSS_RELEASE="false"
  fi
  FEATURE_OSS_RELEASE="$(printf '%s' "$FEATURE_OSS_RELEASE" | tr '[:upper:]' '[:lower:]')"
  case "$FEATURE_OSS_RELEASE" in
    true|false) ;;
    *) FEATURE_OSS_RELEASE="false" ;;
  esac
}

ensure_golangci_lint_pinned() {
  ensure_go_tool_pinned \
    "golangci-lint" \
    "github.com/golangci/golangci-lint/v2/cmd/golangci-lint" \
    "${PIN_GOLANGCI_LINT_VERSION}"
}

go_tool_mod_version() {
  # Returns the module version embedded in a Go-built tool binary, or exits non-zero if unavailable.
  local tool_name="$1"
  local tool_path
  tool_path="$(command -v "${tool_name}" 2>/dev/null || true)"
  [[ -n "${tool_path}" ]] || return 1
  go version -m "${tool_path}" 2>/dev/null | awk '$1 == "mod" { print $3; exit }'
}

ensure_go_tool_pinned() {
  # Installs a Go tool into ${GOV_TOOLS_BIN} at a pinned version.
  #
  # Returns:
  #   0 - success
  #   2 - BLOCKED (missing go toolchain / install failed)
  local tool_name="$1"       # e.g. golangci-lint
  local module_path="$2"     # e.g. github.com/.../cmd/golangci-lint
  local version="$3"         # e.g. v2.9.0

  if is_unset_token "${version}"; then
    echo "BLOCKED: ${tool_name} version pin missing (set ${tool_name} pin)" >&2
    return 2
  fi
  if [[ "${version}" != v* ]]; then
    version="v${version}"
  fi

  require_cmd_or_blocked go || return $?

  local installed_version
  installed_version="$(go_tool_mod_version "${tool_name}" 2>/dev/null || true)"
  if [[ "${installed_version}" == "${version}" ]]; then
    return 0
  fi

  echo "Installing ${tool_name} ${version} into ${GOV_TOOLS_BIN}..." >&2
  # Tool provisioning is network-dependent: retry a bounded number of times with
  # backoff, and still fail closed (never "use whatever is installed") when every
  # attempt fails.
  if ! run_with_retry 3 5 "install pinned ${tool_name} ${version}" -- \
    env GOBIN="${GOV_TOOLS_BIN}" go install "${module_path}@${version}"; then
    echo "BLOCKED: failed to install pinned ${tool_name} ${version} (check network/toolchain)" >&2
    return 2
  fi

  installed_version="$(go_tool_mod_version "${tool_name}" 2>/dev/null || true)"
  if [[ "${installed_version}" != "${version}" ]]; then
    echo "FAIL: installed ${tool_name} does not match expected version ${version}" >&2
    go version -m "$(command -v "${tool_name}")" 2>/dev/null || true
    return 1
  fi

  return 0
}

ensure_govulncheck_pinned() {
  ensure_go_tool_pinned \
    "govulncheck" \
    "golang.org/x/vuln/cmd/govulncheck" \
    "${PIN_GOVULNCHECK_VERSION}"
}

ensure_osv_scanner_pinned() {
  ensure_go_tool_pinned \
    "osv-scanner" \
    "github.com/google/osv-scanner/cmd/osv-scanner" \
    "${PIN_OSV_SCANNER_VERSION}"
}

ensure_pip_audit_pinned() {
  local v="${PIN_PIP_AUDIT_VERSION}"
  if is_unset_token "${v}"; then
    echo "BLOCKED: pip-audit version pin missing (set PIN_PIP_AUDIT_VERSION)" >&2
    return 2
  fi

  require_cmd_or_blocked python3 || return $?

  local want="pip-audit ${v}"
  if [[ -x "${GOV_TOOLS_PY_BIN}/pip-audit" ]]; then
    if "${GOV_TOOLS_PY_BIN}/pip-audit" --version 2>/dev/null | grep -Fq "${want}"; then
      return 0
    fi
  fi

  rm -rf "${GOV_TOOLS_PY_DIR}"

  echo "Installing pip-audit ${v} into ${GOV_TOOLS_PY_DIR}..." >&2
  if ! python3 -m venv "${GOV_TOOLS_PY_DIR}"; then
    echo "BLOCKED: failed to create python venv at ${GOV_TOOLS_PY_DIR}" >&2
    return 2
  fi

  if ! run_with_retry 3 5 "install pinned pip-audit ${v}" -- \
    "${GOV_TOOLS_PY_BIN}/python" -m pip install --disable-pip-version-check --no-cache-dir "pip-audit==${v}"; then
    echo "BLOCKED: failed to install pinned pip-audit ${v}" >&2
    return 2
  fi

  if ! "${GOV_TOOLS_PY_BIN}/pip-audit" --version 2>/dev/null | grep -Fq "${want}"; then
    echo "FAIL: installed pip-audit does not match expected version ${v}" >&2
    "${GOV_TOOLS_PY_BIN}/pip-audit" --version 2>/dev/null || true
    return 1
  fi

  return 0
}

ensure_cdk_dist_go_bindings_generated() {
  # Ensures the jsii-generated Go module exists under:
  #   cdk/dist/go/apptheorycdk
  #
  # Note: `cdk/dist/**` is ignored by git and should be generated deterministically
  # for checks that scan/compile it (COM-1, SEC-2, SEC-3).
  require_cmd_or_blocked go || return $?
  require_cmd_or_blocked node || return $?
  require_cmd_or_blocked npm || return $?

  if [[ ! -d "cdk" ]] || [[ ! -f "cdk/package-lock.json" ]]; then
    echo "FAIL: expected CDK project missing for Go binding generation" >&2
    return 1
  fi

  ensure_cdk_runtime_deps_installed || return $?
  (cd cdk && npm run build >/dev/null)
  (cd cdk && npx jsii-pacmak -t go --code-only -o dist/go --force-subdirectory false --force >/dev/null)

  if [[ ! -f "cdk/dist/go/apptheorycdk/go.mod" ]]; then
    echo "FAIL: expected generated go.mod missing: cdk/dist/go/apptheorycdk/go.mod" >&2
    return 1
  fi

  # jsii-pacmak emits the consumer floor and nothing else, so this generated
  # module would select whatever Go the scanner happens to run under. SEC-2
  # reports a standard-library advisory against the toolchain it resolves for
  # each module, so an unpinned generated module is scanned as the previous
  # release while the repository is pinned to the current one. Carry the
  # repository's own pin, exactly as scripts/update-cdk-generated.sh does for
  # the tracked copy: read from the root go.mod so the pin has one home.
  local generated_toolchain
  generated_toolchain="$(awk '/^toolchain[[:space:]]+/{print $2; exit}' go.mod)"
  if [[ -z "${generated_toolchain}" ]]; then
    echo "FAIL: the root go.mod declares no toolchain pin to carry into cdk/dist/go/apptheorycdk" >&2
    return 1
  fi
  if ! grep -qx "toolchain ${generated_toolchain}" "cdk/dist/go/apptheorycdk/go.mod"; then
    python3 - "cdk/dist/go/apptheorycdk/go.mod" "${generated_toolchain}" <<'PY'
import sys
from pathlib import Path

path = Path(sys.argv[1])
directive = "toolchain " + sys.argv[2]
lines = path.read_text(encoding="utf-8").split(chr(10))
index = next((i for i, line in enumerate(lines) if line.startswith("go ")), None)
if index is None:
    raise SystemExit("FAIL: cdk/dist/go/apptheorycdk/go.mod declares no go directive")
lines[index + 1:index + 1] = ["", directive]
path.write_text(chr(10).join(lines), encoding="utf-8")
PY
  fi

  # Pacmak output can require a tidy pass to ensure the module graph is complete.
  if ! run_with_retry 3 5 "tidy generated cdk Go module" -- \
    bash -c 'cd cdk/dist/go/apptheorycdk && go mod tidy >/dev/null'; then
    echo "FAIL: failed to tidy the generated cdk Go module (check network/toolchain)" >&2
    return 1
  fi

  return 0
}

read_py_runtime_deps() {
  # Reads Python runtime dependencies from py/pyproject.toml (one requirement per line).
  if [[ ! -f "${REPO_ROOT}/py/pyproject.toml" ]]; then
    echo "FAIL: missing Python pyproject: py/pyproject.toml" >&2
    return 1
  fi

  local deps
  deps="$(
    python3 - <<'PY'
from __future__ import annotations

import pathlib

try:
    import tomllib  # py311+
except Exception as exc:  # noqa: BLE001
    raise SystemExit(f"missing tomllib: {exc}")

p = pathlib.Path("py/pyproject.toml")
data = tomllib.loads(p.read_text(encoding="utf-8"))
deps = data.get("project", {}).get("dependencies", []) or []
for dep in deps:
    if str(dep).strip():
        print(dep)
PY
  )" || {
    echo "BLOCKED: failed to parse py/pyproject.toml (requires python>=3.11 with tomllib)" >&2
    return 2
  }

  printf '%s\n' "${deps}"
}

ensure_py_runtime_deps_installed_into() {
  # Installs pinned Python runtime deps into the interpreter's environment.
  local python_bin="$1"
  if [[ -z "${python_bin//[[:space:]]/}" ]] || [[ ! -x "${python_bin}" ]]; then
    echo "FAIL: expected python executable: ${python_bin}" >&2
    return 1
  fi

  local deps_raw
  deps_raw="$(read_py_runtime_deps)" || return $?

  local -a deps=()
  local dep
  while IFS= read -r dep; do
    [[ -n "${dep//[[:space:]]/}" ]] || continue
    if [[ "${dep}" != *"=="* ]] && [[ "${dep}" != *"@"* ]]; then
      echo "BLOCKED: unpinned Python runtime dependency: ${dep}" >&2
      return 2
    fi
    deps+=("${dep}")
  done <<< "${deps_raw}"

  local venv_dir
  venv_dir="$(cd "$(dirname "${python_bin}")/.." && pwd)"
  local stamp="${venv_dir}/.gov-py-runtime-deps.txt"
  local want
  want="$(printf '%s\n' "${deps[@]}")"

  if [[ -f "${stamp}" ]]; then
    local have
    have="$(cat "${stamp}" 2>/dev/null || true)"
    if [[ "${have}" == "${want}" ]]; then
      return 0
    fi
  fi

  if [[ "${#deps[@]}" -gt 0 ]]; then
    echo "Installing Python runtime deps into ${venv_dir}..." >&2
    if ! run_with_retry 3 5 "install Python runtime deps" -- \
      "${python_bin}" -m pip install --disable-pip-version-check --no-cache-dir "${deps[@]}"; then
      echo "BLOCKED: failed to install Python runtime dependencies (check network/toolchain)" >&2
      return 2
    fi
  fi

  printf '%s\n' "${deps[@]}" > "${stamp}"
  return 0
}

ensure_py_runtime_deps_installed() {
  require_cmd_or_blocked python3 || return $?

  if [[ -x "${GOV_TOOLS_PY_RUNTIME_BIN}/python" ]]; then
    ensure_py_runtime_deps_installed_into "${GOV_TOOLS_PY_RUNTIME_BIN}/python" && return 0
  fi

  rm -rf "${GOV_TOOLS_PY_RUNTIME_DIR}"
  echo "Creating Python runtime venv at ${GOV_TOOLS_PY_RUNTIME_DIR}..." >&2
  if ! python3 -m venv "${GOV_TOOLS_PY_RUNTIME_DIR}"; then
    echo "BLOCKED: failed to create python venv at ${GOV_TOOLS_PY_RUNTIME_DIR}" >&2
    return 2
  fi

  ensure_py_runtime_deps_installed_into "${GOV_TOOLS_PY_RUNTIME_BIN}/python"
}

# --- Repo-specific verifiers (functions called by CMD_* below) ---

gov_cmd_unit() {
  require_cmd_or_blocked go || return $?
  require_cmd_or_blocked node || return $?
  require_cmd_or_blocked npm || return $?
  require_cmd_or_blocked python3 || return $?

  # The collector may have produced the cross-language unit gate independently.
  # Reuse only a verified record; any failure falls through to the real suite.
  if [[ -n "${APPTHEORY_EVIDENCE_REUSE:-}" ]] && scripts/evidence/reuse-if-recorded.sh unit; then
    return 0
  fi

  # QUA-1 is the unit-test gate. The direct, uninstrumented contract suite runs
  # once in CON-3; TS/Python coverage may rerun fixtures under instrumentation
  # for coverage evidence. Keep Go runner meta-tests in QUA-1 without rerunning
  # the full corpus by skipping only TestAllFixturesPass.
  local -a go_unit_pkgs=()
  mapfile -t go_unit_pkgs < <(./scripts/list-go-packages.sh | grep -Ev '^\./contract-tests/runners/go$')
  if [[ "${#go_unit_pkgs[@]}" -eq 0 ]]; then
    echo "FAIL: no Go packages selected for unit tests" >&2
    return 1
  fi
  go test "${go_unit_pkgs[@]}"
  go test ./contract-tests/runners/go -skip '^TestAllFixturesPass$'

  ensure_ts_runtime_deps_installed || return $?
  scripts/verify-ts-tests.sh
  ensure_py_runtime_deps_installed || return $?
  PYTHONPATH="${REPO_ROOT}/py/src" "${GOV_TOOLS_PY_RUNTIME_BIN}/python" -m unittest discover -s py/tests -p "test_*.py"
}

gov_cmd_integration() {
  require_cmd_or_blocked node || return $?
  require_cmd_or_blocked npm || return $?
  require_cmd_or_blocked python3 || return $?
  scripts/verify-testkit-examples.sh
}

gov_cmd_fmt() {
  require_cmd_or_blocked gofmt || return $?
  scripts/fmt-check.sh
}

gov_cmd_lint() {
  require_cmd_or_blocked go || return $?
  require_cmd_or_blocked node || return $?
  require_cmd_or_blocked npm || return $?
  require_cmd_or_blocked python3 || return $?

  # Ensure pinned golangci-lint is present so `scripts/verify-go-lint.sh` does not require a global install.
  ensure_golangci_lint_pinned || return $?

  scripts/verify-go-lint.sh
  scripts/verify-ts-lint.sh
  scripts/verify-python-lint.sh
}

gov_cmd_contract() {
  require_cmd_or_blocked go || return $?
  require_cmd_or_blocked node || return $?
  require_cmd_or_blocked npm || return $?
  require_cmd_or_blocked python3 || return $?
  ensure_ts_runtime_deps_installed || return $?
  scripts/verify-contract-tests.sh
}

gov_cmd_sast() {
  require_cmd_or_blocked go || return $?
  ensure_golangci_lint_pinned || return $?
  scripts/verify-go-lint.sh
}

check_visible_ts_brace_finding() {
  local report_path="$1"
  local lockfile_path="$2"

  node scripts/check-visible-ts-brace-finding.mjs "${report_path}" "${lockfile_path}"
}

osv_scan_lockfile() {
  local lf="$1"
  local checker_kind=""

  if [[ "${lf}" == "ts/package-lock.json" ]]; then
    checker_kind="ts"
  elif grep -Fq '"node_modules/aws-cdk-lib/node_modules/brace-expansion"' "${lf}"; then
    checker_kind="aws-cdk"
  else
    osv-scanner scan --lockfile="${lf}"
    return $?
  fi

  local tmp_report
  tmp_report="$(mktemp)"
  local tmp_marker
  tmp_marker="$(mktemp)"

  set +e
  osv-scanner scan --lockfile="${lf}" --format=json >"${tmp_report}"
  local scan_status=$?
  set -e

  local filter_status=0
  local exception_marker=""
  local expected_marker="exception-applied: "
  set +e
  if [[ "${checker_kind}" == "ts" ]]; then
    check_visible_ts_brace_finding "${tmp_report}" "${lf}" >"${tmp_marker}"
    filter_status=$?
  else
    node scripts/check-visible-aws-cdk-finding.mjs osv "${tmp_report}" "${lf}" >"${tmp_marker}"
    filter_status=$?
  fi
  exception_marker="$(cat "${tmp_marker}")"
  [[ -z "${exception_marker}" ]] || printf '%s\n' "${exception_marker}"
  set -e
  rm -f "${tmp_report}" "${tmp_marker}"

  # The aws-cdk checker (scripts/check-visible-aws-cdk-finding.mjs) grants the
  # reviewed, self-expiring E2 exception, the
  # 2026-11-17 dev-chain picomatch exception (E5), the 2026-12-30 SEC-2 bundled
  # minimatch Option A exception E7 (cdk-bundled-minimatch-p9q2:
  # GHSA-p9q2-3w37-w9wr only, on the minimatch 11.0.12 the pinned aws-cdk-lib
  # bundles, recheck_by 2027-01-06), and the two 2026-12-31 AWS-bundling
  # exceptions granted under the operator's ruling "if we cannot resolve a
  # vulnerability because of AWS bundling we make an exception": E8
  # (cdk-bundled-minimatch-69rp-x3pc: the GHSA-69rp-mmxg-f33g + GHSA-x3pc-7mcg-p4r2
  # advisory set npm reports for that same bundled minimatch 11.0.12, which also
  # carries E7's GHSA-p9q2-3w37-w9wr in the same npm entry; recheck_by
  # 2027-01-06) and E9 (cdk-bundled-nonrecursive-glob-match-69rp:
  # GHSA-69rp-mmxg-f33g on the @isaacs/nonrecursive-glob-match 1.1.0 the pinned
  # aws-cdk-lib also bundles; recheck_by 2027-01-06). Each names the exact
  # lockfile, package, version, node path / dependency chain, and advisory ids.
  # The bundled aws-cdk-lib path carries no OTHER exception: the checker still
  # asserts the fixed bundle positively (minimatch 11.0.12, never below 11.0.10,
  # brace-expansion 5.1.4, and exactly one bundled
  # @isaacs/nonrecursive-glob-match at 1.1.0) and fails closed on anything else,
  # so E7's, E8's and E9's findings stay printed here and in the audit evidence
  # while the GitHub Dependabot alerts stay open.
  # The TypeScript checker (scripts/check-visible-ts-brace-finding.mjs) grants
  # exactly one, E5 `ts-dev-picomatch`: picomatch 4.0.7 reached only through the
  # @typescript-eslint lint chain, with a hard recheck_by and a registry-backed
  # removal probe. Everything else still fails closed: osv-scanner exits exactly
  # 1 when it reports findings, and a different status for an operational error
  # (a timeout, a killed scan, or no scanner output at all). Only exit 1 is
  # accepted, and only when the checker passed AND printed the machine marker
  # proving an exact reviewed exception caused it; every other status, or a
  # status-1 finding without that checker's marker, fails closed.
  if [[ "${filter_status}" -ne 0 ]]; then
    return "${filter_status}"
  fi
  if [[ "${scan_status}" -ne 0 ]]; then
    if [[ "${scan_status}" -ne 1 ]]; then
      echo "FAIL: osv-scanner exited ${scan_status} for ${lf}; only exit 1 (findings) is accepted, and any other status is an operational error" >&2
      return 1
    fi
    if [[ -z "${expected_marker}" ]] || ! grep -Fq "${expected_marker}" <<<"${exception_marker}"; then
      echo "FAIL: osv-scanner exited ${scan_status} for ${lf} without the reviewed ${checker_kind} exception marker" >&2
      return 1
    fi
  fi

  return "${filter_status}"
}

gov_cmd_vuln() {
  require_cmd_or_blocked go || return $?
  require_cmd_or_blocked node || return $?
  require_cmd_or_blocked npm || return $?
  require_cmd_or_blocked python3 || return $?

  ensure_govulncheck_pinned || return $?
  ensure_osv_scanner_pinned || return $?
  ensure_pip_audit_pinned || return $?

  ensure_cdk_dist_go_bindings_generated || return $?

  local -a go_mod_dirs=(
    "."
    "cdk/dist/go/apptheorycdk"
  )

  local d
  for d in "${go_mod_dirs[@]}"; do
    if [[ ! -f "${d}/go.mod" ]]; then
      echo "FAIL: expected go.mod missing: ${d}/go.mod" >&2
      return 1
    fi

    echo "==> govulncheck: ${d}"
    if [[ "${d}" == "." ]]; then
      local -a vuln_pkgs=()
      mapfile -t vuln_pkgs < <(./scripts/list-go-packages.sh)
      if [[ "${#vuln_pkgs[@]}" -eq 0 ]]; then
        echo "FAIL: no root Go packages selected for govulncheck" >&2
        return 1
      fi
      govulncheck "${vuln_pkgs[@]}"
    else
      (cd "${d}" && govulncheck ./...)
    fi
  done

  # Every npm lockfile in the repository. Each aws-cdk-lib-carrying lockfile is
  # routed through the fixed bundled-graph anchor and the remaining reviewed
  # exceptions in scripts/check-visible-aws-cdk-finding.mjs, whose
  # AWS_CDK_LOCKFILES list must stay identical to the entries below (that
  # checker's self-test compares them).
  # Scanning the full set keeps "vulnerable" and "explicitly excepted" the two
  # only possible outcomes; an unscanned lockfile would be neither.
  local -a node_lockfiles=(
    "ts/package-lock.json"
    "cdk/package-lock.json"
    "examples/cdk/codebuild-job-runner/package-lock.json"
    "examples/cdk/edge-gateway/package-lock.json"
    "examples/cdk/hello-world/package-lock.json"
    "examples/cdk/import-pipeline/package-lock.json"
    "examples/cdk/kinesis-cloudwatch-logs/package-lock.json"
    "examples/cdk/lambda-packaging/package-lock.json"
    "examples/cdk/lambda-role/package-lock.json"
    "examples/cdk/lesser-parity/package-lock.json"
    "examples/cdk/local-resources/package-lock.json"
    "examples/cdk/local-iam/package-lock.json"
    "examples/cdk/local-iam-peer/package-lock.json"
    "examples/cdk/local-mcp-auth-facade/package-lock.json"
    "examples/cdk/local-tls/package-lock.json"
    "examples/cdk/media-cdn/package-lock.json"
    "examples/cdk/microvm-controller/package-lock.json"
    "examples/cdk/multilang/package-lock.json"
    "examples/cdk/path-routed-frontend/package-lock.json"
    "examples/cdk/protected-public-api-http/package-lock.json"
    "examples/cdk/protected-public-api-rest/package-lock.json"
    "examples/cdk/restv1-router/package-lock.json"
    "examples/cdk/s3-vectors-semantic-search/package-lock.json"
    "examples/cdk/sqs-queue/package-lock.json"
    "examples/cdk/ssr-only-provided-assets-site/package-lock.json"
    "examples/cdk/ssr-site/package-lock.json"
    "examples/cdk/web-function/package-lock.json"
    "examples/cdk/web-function-python/package-lock.json"
  )

  # Fail closed when a tracked npm lockfile is missing from the scan set: an
  # unscanned lockfile is neither reported vulnerable nor reported excepted,
  # which is the one outcome SEC-2 forbids. `git ls-files` is the authority, so
  # adding a new example lockfile without adding it here fails the gate; the
  # visible-finding checker's self-test runs the same comparison.
  if ! command -v git >/dev/null 2>&1 || ! git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    echo "BLOCKED: SEC-2 needs a Git worktree to enumerate every tracked npm lockfile" >&2
    return 2
  fi
  local tracked_lockfile
  while IFS= read -r tracked_lockfile; do
    [[ -n "${tracked_lockfile}" ]] || continue
    if ! printf '%s\n' "${node_lockfiles[@]}" | grep -Fxq -- "${tracked_lockfile}"; then
      echo "FAIL: tracked npm lockfile is missing from the SEC-2 scan set: ${tracked_lockfile}" >&2
      echo "      add it to node_lockfiles here and to AWS_CDK_LOCKFILES in scripts/check-visible-aws-cdk-finding.mjs" >&2
      return 1
    fi
  done < <(git ls-files '*package-lock.json' '*npm-shrinkwrap.json')

  local lf
  for lf in "${node_lockfiles[@]}"; do
    if [[ ! -f "${lf}" ]]; then
      echo "FAIL: expected Node lockfile missing: ${lf}" >&2
      return 1
    fi

    echo "==> osv-scanner (Node): ${lf}"
    osv_scan_lockfile "${lf}"
  done

  local -a py_requirements=(
    "py/requirements-build.txt"
    "py/requirements-lint.txt"
  )

  local req
  local -a pip_audit_args=()
  for req in "${py_requirements[@]}"; do
    if [[ ! -f "${req}" ]]; then
      echo "FAIL: expected Python requirements file missing: ${req}" >&2
      return 1
    fi
    pip_audit_args+=("-r" "${req}")
  done

  echo "==> pip-audit (Python): ${py_requirements[*]}"
  pip-audit "${pip_audit_args[@]}"

  echo "vuln-scans: PASS"
}

gov_cmd_p0() {
  # Treat deterministic builds as a P0 integrity gate.
  require_intended_git_worktree_or_blocked || return $?
  require_cmd_or_blocked go || return $?
  require_cmd_or_blocked node || return $?
  require_cmd_or_blocked npm || return $?
  require_cmd_or_blocked python3 || return $?

  ensure_golangci_lint_pinned || return $?

  scripts/verify-builds.sh
}

check_multi_module_health() {
  require_cmd_or_blocked go || return $?
  require_cmd_or_blocked node || return $?
  require_cmd_or_blocked npm || return $?

  echo "Multi-module health: root module (tracked Go packages)"
  scripts/verify-go.sh

  ensure_cdk_dist_go_bindings_generated || return $?

  local -a mods=(
    "cdk/dist/go/apptheorycdk"
  )

  local d
  for d in "${mods[@]}"; do
    if [[ ! -d "${d}" ]]; then
      echo "FAIL: expected module directory missing: ${d}" >&2
      return 1
    fi
    if [[ ! -f "${d}/go.mod" ]]; then
      echo "FAIL: expected go.mod missing: ${d}/go.mod" >&2
      return 1
    fi
    echo "Multi-module health: ${d} (go test ./...)"
    (cd "${d}" && go test -buildvcs=false ./...)
  done

  echo "multi-module: PASS"
}

check_toolchain_pins() {
  # Verifies that pinned toolchain versions agree between:
  # - go.mod toolchain/go version
  # - GitHub Actions workflow pins

  local wf="${REPO_ROOT}/.github/workflows/ci.yml"
  if [[ ! -f "${wf}" ]]; then
    echo "BLOCKED: missing workflow: ${wf}" >&2
    return 2
  fi

  local go_toolchain
  go_toolchain="$(awk '/^toolchain[[:space:]]+/{print $2; exit}' go.mod 2>/dev/null || true)"
  local go_directive
  go_directive="$(awk '/^go[[:space:]]+/{print $2; exit}' go.mod 2>/dev/null || true)"

  local go_version
  local go_pin_source
  if [[ -n "${go_toolchain}" ]]; then
    go_version="${go_toolchain#go}"
    go_pin_source="toolchain ${go_toolchain}"
  elif [[ -n "${go_directive}" ]]; then
    # Go removes a redundant `toolchain goX.Y.Z` line when it equals the
    # active `go X.Y.Z` directive. Treat the go directive as the canonical
    # pin in that case rather than requiring a line the Go tool immediately
    # tidies away.
    go_version="${go_directive}"
    go_pin_source="go ${go_directive}"
  else
    echo "FAIL: go.mod missing go/toolchain directive" >&2
    return 1
  fi

  echo "Expected pins (from repo):"
  echo "- Go: ${go_version} (${go_pin_source})"
  echo "- Node: 24"
  echo "- Python: 3.14"
  echo "- golangci-lint: ${PIN_GOLANGCI_LINT_VERSION}"

  # Go pin in CI
  if ! grep -Eq "go-version:[[:space:]]*\"${go_version}\"" "${wf}"; then
    echo "FAIL: ci.yml does not pin go-version to ${go_version}" >&2
    grep -n "go-version" "${wf}" || true
    return 1
  fi

  # Node pin in CI
  if ! grep -Eq "node-version:[[:space:]]*\"24\"" "${wf}"; then
    echo "FAIL: ci.yml does not pin node-version to 24" >&2
    grep -n "node-version" "${wf}" || true
    return 1
  fi

  # Python pin in CI
  if ! grep -Eq "python-version:[[:space:]]*\"3\.14\"" "${wf}"; then
    echo "FAIL: ci.yml does not pin python-version to 3.14" >&2
    grep -n "python-version" "${wf}" || true
    return 1
  fi

  # golangci-lint pin. CI verifies a recorded rubric and provisions no linter,
  # so the authoritative pin is the repo-local lint entry point that installs and
  # runs it. A workflow that installs golangci-lint must still agree with that
  # pin, so a stale CI install cannot drift back in unnoticed.
  local lint_script="${REPO_ROOT}/scripts/verify-go-lint.sh"
  if [[ ! -f "${lint_script}" ]]; then
    echo "FAIL: missing local lint entry point: ${lint_script}" >&2
    return 1
  fi
  local lint_pin
  lint_pin="$(awk -F'"' '/^PIN_GOLANGCI_LINT_VERSION=/{print $2; exit}' "${lint_script}")"
  if [[ "${lint_pin}" != "${PIN_GOLANGCI_LINT_VERSION}" ]]; then
    echo "FAIL: scripts/verify-go-lint.sh pins golangci-lint ${lint_pin:-<none>}, expected ${PIN_GOLANGCI_LINT_VERSION}" >&2
    return 1
  fi
  if grep -Eq "golangci-lint" "${wf}"; then
    if ! grep -Eq "golangci-lint.*/v2/cmd/golangci-lint@${PIN_GOLANGCI_LINT_VERSION}" "${wf}"; then
      echo "FAIL: ci.yml installs golangci-lint at a version other than ${PIN_GOLANGCI_LINT_VERSION}" >&2
      grep -n "golangci-lint" "${wf}" || true
      return 1
    fi
  fi

  echo "toolchain-pins: PASS"
}

check_lint_config_valid() {
  # We treat "config validity" as: the pinned golangci-lint successfully parses the config and runs.
  # This check does NOT enforce issue-free output; CON-2 enforces that.

  require_cmd_or_blocked go || return $?
  ensure_golangci_lint_pinned || return $?

  if [[ ! -f ".golangci-v2.yml" ]]; then
    echo "FAIL: missing .golangci-v2.yml" >&2
    return 1
  fi

  echo "Validating golangci-lint config parseability (.golangci-v2.yml)"
  golangci-lint run --timeout=5m --config .golangci-v2.yml --issues-exit-code=0 ./...

  echo "lint-config: PASS"
}

check_coverage_threshold_floor() {
  # Anti-drift: ensure the declared rubric threshold does not silently drop below the target.

  if [[ "${COV_THRESHOLD}" -lt 90 ]]; then
    echo "FAIL: verifier coverage threshold (${COV_THRESHOLD}) is below the required floor (90)" >&2
    return 1
  fi

  local rubric="${PLANNING_DIR}/apptheory-10of10-rubric.md"
  if [[ ! -f "${rubric}" ]]; then
    echo "FAIL: missing rubric: ${rubric}" >&2
    return 1
  fi

  if ! grep -q "Coverage ≥ 90%" "${rubric}"; then
    echo "FAIL: rubric does not declare 'Coverage ≥ 90%' (anti-drift)" >&2
    return 1
  fi

  echo "coverage-threshold-floor: PASS (threshold=${COV_THRESHOLD}%)"
}

check_go_coverage() {
  # Produces:
  # - gov-infra/evidence/go-coverage.out
  # - gov-infra/evidence/go-coverage-summary.txt
  # and enforces total coverage >= COV_THRESHOLD.

  require_cmd_or_blocked go || return $?

  local cover_out="${EVIDENCE_DIR}/go-coverage.out"
  local summary="${EVIDENCE_DIR}/go-coverage-summary.txt"

  rm -f "${cover_out}" "${summary}"

  echo "Generating Go coverage profile..."
  # We exclude generated bindings, examples, CLI/tooling entrypoints, and contract-test
  # harnesses from coverage math so the gate measures shipped AppTheory libraries
  # rather than diluting runtime coverage with non-runtime command packages. Those
  # excluded surfaces are compile/test-checked by QUA-1, QUA-2, COM-1, SEC-4, and
  # the release gate.
  mapfile -t pkgs < <(./scripts/list-go-packages.sh | grep -Ev '^./(cdk-go|examples|contract-tests|scripts|cmd)(/|$)')
  if [[ "${#pkgs[@]}" -eq 0 ]]; then
    echo "FAIL: no Go packages selected for coverage run" >&2
    return 1
  fi
  if ! go test -buildvcs=false "${pkgs[@]}" -coverprofile="${cover_out}"; then
    echo "FAIL: go tests failed during coverage run" >&2
    return 1
  fi

  if [[ ! -f "${cover_out}" ]]; then
    echo "FAIL: missing coverage profile output: ${cover_out}" >&2
    return 1
  fi

  echo "Computing total coverage..."
  local total_line
  total_line="$(go tool cover -func="${cover_out}" | tail -n 1)"

  echo "${total_line}" | tee "${summary}"

  local pct
  pct="$(printf '%s' "${total_line}" | awk '{print $3}' | tr -d '%')"
  if [[ -z "${pct}" ]]; then
    echo "FAIL: unable to parse coverage percentage from: ${total_line}" >&2
    return 1
  fi

  # Compare as decimal using awk (do not rely on `set -e`, since callers may run with `set +e`).
  if ! awk -v pct="${pct}" -v thr="${COV_THRESHOLD}" 'BEGIN { if (pct+0 < thr+0) exit 1; exit 0 }'; then
    echo "FAIL: coverage below threshold (${pct}% < ${COV_THRESHOLD}%)" >&2
    return 1
  fi

  echo "coverage: PASS (${pct}% >= ${COV_THRESHOLD}%)"
}

ensure_py_coverage_pinned() {
  # Install a pinned Coverage.py into a dedicated venv under gov-infra/.tools/.
  require_cmd_or_blocked python3 || return $?

  local v="${PIN_PY_COVERAGE_VERSION}"
  local want="Coverage.py, version ${v}"

  if [[ -x "${GOV_TOOLS_PY_COV_BIN}/coverage" ]]; then
    if "${GOV_TOOLS_PY_COV_BIN}/coverage" --version 2>/dev/null | grep -Fq "${want}"; then
      return 0
    fi
  fi

  rm -rf "${GOV_TOOLS_PY_COV_DIR}"
  echo "Installing Coverage.py ${v} into ${GOV_TOOLS_PY_COV_DIR}..." >&2
  if ! python3 -m venv "${GOV_TOOLS_PY_COV_DIR}"; then
    echo "BLOCKED: failed to create python venv at ${GOV_TOOLS_PY_COV_DIR}" >&2
    return 2
  fi
  if ! run_with_retry 3 5 "install pinned Coverage.py ${v}" -- \
    "${GOV_TOOLS_PY_COV_BIN}/python" -m pip install --disable-pip-version-check --no-cache-dir "coverage==${v}"; then
    echo "BLOCKED: failed to install pinned Coverage.py ${v}" >&2
    return 2
  fi

  if ! "${GOV_TOOLS_PY_COV_BIN}/coverage" --version 2>/dev/null | grep -Fq "${want}"; then
    echo "FAIL: installed Coverage.py does not match expected version ${v}" >&2
    "${GOV_TOOLS_PY_COV_BIN}/coverage" --version 2>/dev/null || true
    return 1
  fi

  return 0
}

check_ts_coverage() {
  # Enforces TypeScript runtime coverage >= COV_THRESHOLD for the shipped JS under ts/dist/.
  # Instrumented coverage deliberately reruns the fixture corpus after CON-3 so
  # the coverage denominator measures shipped ts/dist/** behavior. This is not
  # a second direct/uninstrumented contract pass.
  require_cmd_or_blocked node || return $?
  ensure_ts_runtime_deps_installed || return $?

  local summary="${EVIDENCE_DIR}/ts-coverage-summary.txt"
  rm -f "${summary}"

  if [[ ! -f "ts/dist/index.js" ]]; then
    echo "FAIL: missing TypeScript dist entrypoint: ts/dist/index.js" >&2
    return 1
  fi

  local -a test_files=(
    "contract-tests/runners/ts/fixtures.test.cjs"
    ts/test/*.test.mjs
  )
  local test_file
  for test_file in "${test_files[@]}"; do
    if [[ ! -f "${test_file}" ]]; then
      echo "FAIL: missing TS coverage test driver: ${test_file}" >&2
      return 1
    fi
  done

  local tmp
  tmp="$(mktemp)"

  # Notes:
  # - Coverage thresholds are enforced by Node itself (no external coverage toolchain).
  # - We include only shipped runtime output under ts/dist/** to prevent denominator games.
  # - We run both contract fixtures and package unit tests so coverage evidence matches
  #   the TypeScript test surface enforced elsewhere in the release gate.
  if ! NO_COLOR=1 node --test --experimental-test-coverage \
    --test-coverage-lines="${COV_THRESHOLD}" \
    --test-coverage-include="ts/dist/**/*.js" \
    "${test_files[@]}" >"${tmp}" 2>&1; then
    cat "${tmp}"
    if grep -i -F "all files" "${tmp}" > "${summary}"; then :; else tail -n 80 "${tmp}" > "${summary}"; fi
    rm -f "${tmp}"
    return 1
  fi

  cat "${tmp}"
  if grep -i -F "all files" "${tmp}" > "${summary}"; then :; else tail -n 80 "${tmp}" > "${summary}"; fi
  rm -f "${tmp}"
  echo "ts-coverage: PASS (see ${summary})"
}

check_py_coverage() {
  # Enforces Python runtime coverage >= COV_THRESHOLD for the shipped package under py/src/apptheory/.
  # Instrumented coverage deliberately reruns the fixture corpus after CON-3 so
  # the coverage denominator measures shipped py/src/apptheory/** behavior. This
  # is not a second direct/uninstrumented contract pass.
  require_cmd_or_blocked python3 || return $?
  ensure_py_coverage_pinned || return $?
  ensure_py_runtime_deps_installed_into "${GOV_TOOLS_PY_COV_BIN}/python" || return $?

  local summary="${EVIDENCE_DIR}/py-coverage-summary.txt"
  local data="${EVIDENCE_DIR}/py-coverage.data"
  rm -f "${summary}" "${data}"

  if [[ ! -d "py/src/apptheory" ]]; then
    echo "FAIL: missing Python runtime source dir: py/src/apptheory" >&2
    return 1
  fi
  if [[ ! -f "contract-tests/runners/py/run.py" ]]; then
    echo "FAIL: missing Python contract runner: contract-tests/runners/py/run.py" >&2
    return 1
  fi

  local src_dir="${REPO_ROOT}/py/src/apptheory"
  if ! PYTHONPATH="${REPO_ROOT}/py/src" COVERAGE_FILE="${data}" "${GOV_TOOLS_PY_COV_BIN}/python" -m coverage run \
    --source="${src_dir}" \
    contract-tests/runners/py/run.py; then
    echo "FAIL: python coverage run failed" >&2
    return 1
  fi

  if ! PYTHONPATH="${REPO_ROOT}/py/src" COVERAGE_FILE="${data}" "${GOV_TOOLS_PY_COV_BIN}/python" -m coverage run \
    --append \
    --source="${src_dir}" \
    -m unittest discover -s py/tests -p "test_*.py"; then
    echo "FAIL: python unit tests failed during coverage run" >&2
    return 1
  fi

  if ! COVERAGE_FILE="${data}" "${GOV_TOOLS_PY_COV_BIN}/python" -m coverage report \
    --fail-under="${COV_THRESHOLD}" \
    --precision=1 > "${summary}" 2>&1; then
    cat "${summary}" || true
    echo "FAIL: python coverage below threshold (${COV_THRESHOLD}%)" >&2
    return 1
  fi

  cat "${summary}"
  echo "py-coverage: PASS (see ${summary})"
}

check_coverage() {
  # Multi-language coverage gate (Go/TypeScript/Python).
  local fail=0
  local blocked=0

  echo "==> coverage: Go"
  set +e
  check_go_coverage
  local ec_go=$?
  set -e
  if [[ $ec_go -eq 2 ]]; then
    blocked=1
  elif [[ $ec_go -ne 0 ]]; then
    fail=1
  fi

  echo ""
  echo "==> coverage: TypeScript"
  set +e
  check_ts_coverage
  local ec_ts=$?
  set -e
  if [[ $ec_ts -eq 2 ]]; then
    blocked=1
  elif [[ $ec_ts -ne 0 ]]; then
    fail=1
  fi

  echo ""
  echo "==> coverage: Python"
  set +e
  check_py_coverage
  local ec_py=$?
  set -e
  if [[ $ec_py -eq 2 ]]; then
    blocked=1
  elif [[ $ec_py -ne 0 ]]; then
    fail=1
  fi

  if [[ "${fail}" -ne 0 ]]; then
    return 1
  fi
  if [[ "${blocked}" -ne 0 ]]; then
    return 2
  fi
  return 0
}

check_security_config() {
  # Anti-drift: ensure security linters remain enabled and are not broadly excluded.
  local cfg="${REPO_ROOT}/.golangci-v2.yml"
  if [[ ! -f "${cfg}" ]]; then
    echo "FAIL: missing ${cfg}" >&2
    return 1
  fi

  grep -Eq '^[[:space:]]*- gosec[[:space:]]*$' "${cfg}" || {
    echo "FAIL: .golangci-v2.yml does not enable 'gosec'" >&2
    return 1
  }

  # Fail closed if the config disables all linters.
  if grep -Eq '^[[:space:]]*disable-all:[[:space:]]*true' "${cfg}"; then
    echo "FAIL: .golangci-v2.yml sets disable-all: true (not allowed)" >&2
    return 1
  fi

  # Minimal guardrail: do not allow a large number of gosec excludes without review.
  # Current repo config excludes only G104; allowing up to 3 keeps the gate strict.
  local exclude_count
  exclude_count="$(awk '
    $1=="gosec:" {ing=1}
    ing && $1=="excludes:" {inex=1; next}
    ing && inex {
      if ($1 ~ /^-/) c++
      # stop when leaving gosec block (heuristic)
      if ($1 ~ /^[^[:space:]]/ && $1 != "gosec:") {ing=0; inex=0}
    }
    END {print c+0}
  ' "${cfg}")"

  echo "gosec excludes count: ${exclude_count}"
  if [[ "${exclude_count}" -gt 3 ]]; then
    echo "FAIL: too many gosec excludes (${exclude_count}); justify and narrow" >&2
    return 1
  fi

  echo "security-config: PASS"
}

check_logging_ops_standards() {
  # COM-6: logging/operational standards enforced (deterministic).
  #
  # AppTheory is a framework/runtime with multi-language surfaces. For the Go
  # implementation, enforce:
  # - explicit, versioned standards doc
  # - no stdout / stdlib logging in in-scope framework code
  # - operational tests validating sanitization/redaction

  local standards="${PLANNING_DIR}/apptheory-logging-ops-standards.md"
  if [[ ! -f "${standards}" ]]; then
    echo "BLOCKED: missing logging/ops standards doc: ${standards}" >&2
    return 2
  fi

  local missing=0
  for heading in \
    "## Scope" \
    "## Allowed patterns" \
    "## Prohibited patterns" \
    "## Tests (operational standards)"; do
    if ! grep -Fq "${heading}" "${standards}"; then
      echo "FAIL: logging/ops standards missing required heading: ${heading}" >&2
      missing=1
    fi
  done

  if [[ "${missing}" -ne 0 ]]; then
    return 1
  fi

  require_intended_git_worktree_or_blocked || return $?

  local files
  files="$(
    git ls-files '*.go' \
      ':!:vendor/**' \
      ':!:**/node_modules/**' \
      ':!:**/dist/**' \
      ':!:**/build/**' \
      ':!:**/third_party/**' \
      ':!:**/testdata/**' \
      | grep -vE '^(examples/|testkit/|contract-tests/|gov-infra/)' \
      | grep -vE '_test[.]go$' \
      || true
  )"

  if [[ -z "${files}" ]]; then
    echo "FAIL: no in-scope Go files found for logging policy scan" >&2
    return 1
  fi

  local hits
  hits="$(
    printf '%s\n' "${files}" \
      | xargs -r grep -nE \
        '\\bfmt\\.(Print|Printf|Println)\\b|\\bprint(ln)?\\s*\\(|\\blog\\.Print(ln|f)?\\b|\\blog\\.(Fatal|Fatalln|Fatalf|Panic|Panicln|Panicf)\\b' \
      || true
  )"

  if [[ -n "${hits}" ]]; then
    echo "FAIL: prohibited logging/printing patterns found in in-scope code:" >&2
    echo "${hits}" >&2
    return 1
  fi

  require_cmd_or_blocked go || return $?

  local -a pkgs=(
    "./pkg/observability/zap"
    "./pkg/observability"
  )

  local listed
  listed="$(go test -list '^TestOps_' "${pkgs[@]}" 2>/dev/null | grep -E '^TestOps_' || true)"
  if [[ -z "${listed}" ]]; then
    echo "FAIL: no operational standards tests found (expected TestOps_* in: ${pkgs[*]})" >&2
    return 1
  fi

  go test -count=1 -run '^TestOps_' "${pkgs[@]}"

  echo "logging-ops: PASS"
  return 0
}

check_doc_integrity() {
  # Ensures governance docs are rendered (no leftover template tokens) and pack metadata is consistent.

  # Only scan governance artifacts (exclude verifier code, generated evidence, and pinned tools).
  if grep -R --line-number --binary-files=without-match \
    --exclude-dir="evidence" \
    --exclude-dir="verifiers" \
    --exclude-dir=".tools" \
    "{{" "${GOV_INFRA}" >/dev/null 2>&1; then
    echo "FAIL: found unrendered template token(s) under gov-infra/" >&2
    grep -R --line-number --binary-files=without-match \
      --exclude-dir="evidence" \
      --exclude-dir="verifiers" \
      --exclude-dir=".tools" \
      "{{" "${GOV_INFRA}" || true
    return 1
  fi

  local pack="${GOV_INFRA}/pack.json"
  if [[ ! -f "${pack}" ]]; then
    echo "FAIL: missing pack.json" >&2
    return 1
  fi

  grep -q '"packDigest": "22406dbb1031ebc4dcd83e02912bbc307ab0983629463aa6106b76415e6280af"' "${pack}" || {
    echo "FAIL: pack.json packDigest mismatch" >&2
    return 1
  }
  grep -q '"packVersion": "2ba585f48951"' "${pack}" || {
    echo "FAIL: pack.json packVersion mismatch" >&2
    return 1
  }
  grep -q '"projectSlug": "apptheory"' "${pack}" || {
    echo "FAIL: pack.json projectSlug mismatch" >&2
    return 1
  }
  grep -q '"commitSha": "3ec561ac6d516fce6a5ca955b1b02132926a2ac3"' "${pack}" || {
    echo "FAIL: pack.json source.commitSha mismatch for current packVersion" >&2
    return 1
  }
  grep -q '"branch": "main"' "${pack}" || {
    echo "FAIL: pack.json source.branch mismatch for current packVersion" >&2
    return 1
  }
  grep -q '"profile_version": "verified-2026-06-07-apptheory-no-gemini"' "${pack}" || {
    echo "FAIL: pack.json profile_version marker mismatch" >&2
    return 1
  }

  # The materialization tracking and ignore assertions below genuinely require
  # the intended Git worktree; copied non-Git trees cannot prove either state.
  require_intended_git_worktree_or_blocked || return $?

  local failures=0
  local materialized_surface
  for materialized_surface in \
    ".codex/steward.md" \
    ".codex/theorymcp/" \
    ".theorymcp/" \
    ".agents/" \
    ".claude/" \
    ".kimi-code/" \
    ".mcp.json" \
    "GEMINI.md" \
    "AGENTS.md"; do
    if git -C "${REPO_ROOT}" ls-files --error-unmatch -- "${materialized_surface}" >/dev/null 2>&1; then
      echo "FAIL: TheoryCloud materialization must not be tracked: ${materialized_surface}"
      failures=$((failures + 1))
    fi
    if ! git -C "${REPO_ROOT}" check-ignore -q -- "${materialized_surface}"; then
      echo "FAIL: TheoryCloud materialization must be covered by .gitignore: ${materialized_surface}"
      failures=$((failures + 1))
    fi
  done

  # The profile claim must also stay consistent on the repo side: the tracked
  # governance docs keep pointing readers at the repo-local verifier, so nothing
  # can imply the MCP route retired or replaced repo-local gov-infra.
  local governance_doc
  for governance_doc in "gov-infra/README.md" "gov-infra/AGENTS.md"; do
    if [[ ! -f "${governance_doc}" ]]; then
      echo "FAIL: missing tracked governance doc: ${governance_doc}"
      failures=$((failures + 1))
      continue
    fi
    if ! grep -Fq "bash gov-infra/verifiers/gov-verify-rubric.sh" "${governance_doc}"; then
      echo "FAIL: ${governance_doc} must keep directing readers to the repo-local verifier"
      failures=$((failures + 1))
    fi
  done

  if [[ "${failures}" -ne 0 ]]; then
    return 1
  fi

  echo "doc-integrity: PASS"
}

check_docs_standard() {
  # Ensures shipped packages follow the Pay Theory documentation standard (docs file set + YAML triad).
  bash ./scripts/verify-docs-standard.sh
}

check_release_lifecycle_invariants() {
  # GovTheory release lifecycle evidence is intentionally read-only and deterministic.
  # It records the existing release state fixtures, release-train promotion classifier,
  # and workflow/publisher hardening assertions without mutating branches, tags, PRs,
  # or GitHub Releases.
  echo "==> release state fixtures"
  bash ./scripts/verify-release-state.sh --self-test

  echo "==> release train promotion classifier"
  bash ./scripts/verify-release-train-promotion.sh --self-test

  echo "==> release workflow invariants"
  bash ./scripts/verify-release-workflows.sh

  echo "release-lifecycle: PASS"
}

check_file_budgets() {
  # Maintainability heuristic: prevent "god files" from growing unchecked.
  # This is intentionally simple and deterministic.

  local max_go_lines=2000

  # The budget applies to the tracked source surface, not every file that may
  # happen to exist in a copied directory.
  require_intended_git_worktree_or_blocked || return $?

  # Avoid scanning vendored/generated caches; keep deterministic signal.
  local tmp
  tmp="$(mktemp)"
  trap 'rm -f "${tmp}"' RETURN

  git ls-files '*.go' \
    ':!:vendor/**' \
    ':!:**/node_modules/**' \
    ':!:**/dist/**' \
    ':!:**/build/**' \
    ':!:**/third_party/**' \
    ':!:**/testdata/**' \
    > "${tmp}"

  if [[ ! -s "${tmp}" ]]; then
    echo "file-budgets: PASS (no Go files)"
    return 0
  fi

  local worst_lines=0
  local worst_file=""

  local f
  while IFS= read -r f; do
    [[ -f "${f}" ]] || continue
    local n
    n="$(wc -l < "${f}" | tr -d ' ')"
    if [[ "${n}" -gt "${worst_lines}" ]]; then
      worst_lines="${n}"
      worst_file="${f}"
    fi
    if [[ "${n}" -gt "${max_go_lines}" ]]; then
      echo "FAIL: Go file exceeds budget (${max_go_lines} lines): ${f} (${n} lines)" >&2
      return 1
    fi
  done < "${tmp}"

  echo "file-budgets: PASS (max_go_lines=${max_go_lines}; worst=${worst_file}:${worst_lines})"
}

check_maintainability_roadmap() {
  local roadmap="${PLANNING_DIR}/apptheory-10of10-roadmap.md"
  if [[ ! -f "${roadmap}" ]]; then
    echo "FAIL: missing roadmap: ${roadmap}" >&2
    return 1
  fi

  local rubric="${PLANNING_DIR}/apptheory-10of10-rubric.md"
  if [[ ! -f "${rubric}" ]]; then
    echo "FAIL: missing rubric: ${rubric}" >&2
    return 1
  fi

  local rubric_version=""
  rubric_version="$(awk -F'`' '/\\*\\*Rubric version:\\*\\*/ {print $2; exit}' "${rubric}" 2>/dev/null || true)"
  if [[ -z "${rubric_version}" ]]; then
    echo "FAIL: could not parse rubric version from ${rubric}" >&2
    return 1
  fi

  grep -q "Rubric ${rubric_version}" "${roadmap}" || {
    echo "FAIL: roadmap does not reference current rubric version (${rubric_version})" >&2
    return 1
  }
  echo "maintainability-roadmap: PASS"
}

check_duplicate_semantics() {
  # MAI-3: canonical implementations / duplicate semantics (heuristic initial gate).
  #
  # Enforce duplicate detection for Go code using the `dupl` linter under the
  # pinned golangci-lint toolchain. This is intentionally narrow and can be
  # expanded later to additional languages/semantics as the pack evolves.

  require_cmd_or_blocked go || return $?
  ensure_golangci_lint_pinned || return $?

  local cfg="${REPO_ROOT}/.golangci-v2.yml"
  if [[ ! -f "${cfg}" ]]; then
    echo "FAIL: missing ${cfg}" >&2
    return 1
  fi

  grep -Eq '^[[:space:]]*- dupl[[:space:]]*$' "${cfg}" || {
    echo "FAIL: ${cfg} does not enable 'dupl' (required for MAI-3)" >&2
    return 1
  }

  if [[ ! -f "./go.mod" ]]; then
    echo "FAIL: expected go.mod missing: ./go.mod" >&2
    return 1
  fi

  # Scope note: we intentionally scan only the root Go module. CDK Go bindings
  # under cdk-go/ are jsii-generated and contain large, mechanical duplication
  # that would drown out meaningful signal for this gate.
  echo "==> dupl scan: ."
  local -a dupl_pkgs=()
  mapfile -t dupl_pkgs < <(./scripts/list-go-packages.sh | grep -Ev '^./cdk-go(/|$)')
  if [[ "${#dupl_pkgs[@]}" -eq 0 ]]; then
    echo "FAIL: no root Go packages selected for dupl scan" >&2
    return 1
  fi
  golangci-lint run --timeout=5m --config "${cfg}" --enable-only=dupl "${dupl_pkgs[@]}"

  echo "duplicate-semantics: PASS"
  return 0
}

# --- Supply-chain checks (SEC-3) ---

allowlist_has_id() {
  local allowlist_path="$1"
  local id="$2"
  [[ -f "${allowlist_path}" ]] || return 1
  grep -Fqx -- "${id}" "${allowlist_path}"
}

sha256_12() {
  local s="$1"
  local hash=""
  hash="$(printf '%s' "${s}" | sha256_stdin)" || return $?
  printf '%s' "${hash:0:12}"
  return 0
}

check_supply_chain_actions_pinned() {
  # Enforces integrity pinning for GitHub Actions.
  # Requirements:
  # - No floating tags like @v4
  # - All remote actions pinned by full commit SHA (40 hex chars)
  local wf_dir="${REPO_ROOT}/.github/workflows"
  if [[ ! -d "${wf_dir}" ]]; then
    echo "GitHub Actions pin check: no workflows detected; skipping."
    return 0
  fi

  local failures=0

  local line
  while IFS= read -r line; do
    [[ -z "${line}" ]] && continue

    local loc="${line%%:*}"
    local rest="${line#*:}"
    local lineno="${rest%%:*}"
    local content="${rest#*:}"

    local spec
    spec="$(printf '%s' "${content}" | sed -E 's/^[[:space:]]*-?[[:space:]]*uses:[[:space:]]*//; s/[[:space:]]*#.*$//; s/[[:space:]]+$//')"
    [[ -z "${spec}" ]] && continue

    # Local actions do not require pinning.
    if [[ "${spec}" == ./* || "${spec}" == ../* ]]; then
      continue
    fi

    # Docker actions are handled separately (digest pinning), out-of-scope for now.
    if [[ "${spec}" == docker://* ]]; then
      continue
    fi

    if [[ "${spec}" != *"@"* ]]; then
      echo "FAIL: GitHub Action missing ref pin: ${loc}:${lineno}: ${spec}"
      failures=$((failures + 1))
      continue
    fi

    local ref="${spec##*@}"

    if [[ ! "${ref}" =~ ^[0-9a-fA-F]{40}$ ]]; then
      echo "FAIL: GitHub Action not pinned by commit SHA (expected 40 hex): ${loc}:${lineno}: ${spec}"
      failures=$((failures + 1))
      continue
    fi
  done < <(grep -R --include='*.yml' --include='*.yaml' -nE '^[[:space:]]*-?[[:space:]]*uses:[[:space:]]*[^#[:space:]]+' "${wf_dir}" 2>/dev/null || true)

  if [[ "${failures}" -ne 0 ]]; then
    return 1
  fi

  echo "GitHub Actions pin check: PASS (all remote uses pinned by commit SHA)"
  return 0
}

install_node_deps_ignore_scripts_in_dir() {
  local dir="$1"

  require_cmd_or_blocked node || return $?
  require_cmd_or_blocked npm || return $?

  if [[ ! -f "${dir}/package.json" ]]; then
    echo "FAIL: missing ${dir}/package.json" >&2
    return 1
  fi
  if [[ ! -f "${dir}/package-lock.json" ]] && [[ ! -f "${dir}/npm-shrinkwrap.json" ]]; then
    echo "FAIL: missing npm lockfile in ${dir} (package-lock.json or npm-shrinkwrap.json)" >&2
    return 1
  fi

  (cd "${dir}" && npm ci --ignore-scripts --no-audit --no-fund)
}

scan_node_modules_supply_chain_in_dir() {
  local base_dir="$1"
  local allowlist_path="$2"

  if [[ ! -d "${base_dir}/node_modules" ]]; then
    echo "BLOCKED: node_modules/ not found in ${base_dir} (install step did not produce it)" >&2
    return 2
  fi
  require_cmd_or_blocked node || return $?

  local pkg_json_list
  pkg_json_list="$(mktemp)"
  find "${base_dir}/node_modules" -type f -name package.json 2>/dev/null | LC_ALL=C sort > "${pkg_json_list}"

  if [[ ! -s "${pkg_json_list}" ]]; then
    echo "No dependency package.json files found under ${base_dir}/node_modules; nothing to scan."
    rm -f "${pkg_json_list}"
    return 0
  fi

  # Use a node inline scanner (same ID format as allowlist template).
  set +e
  ALLOWLIST_PATH="${allowlist_path}" node - "${pkg_json_list}" "${base_dir}" <<'__GOV_NODE_SUPPLY_SCAN__'
const fs = require('fs');
const path = require('path');

const pkgListPath = process.argv[2];
const baseDir = process.argv[3] || process.cwd();
const allowlistPath = process.env.ALLOWLIST_PATH || '';

function readAllowlist(p) {
  if (!p) return new Set();
  try {
    if (!fs.existsSync(p)) return new Set();
    const lines = fs.readFileSync(p, 'utf8').split(/\r?\n/);
    const ids = new Set();
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      ids.add(trimmed);
    }
    return ids;
  } catch (e) {
    console.error(`BLOCKED: failed to read allowlist at ${p}: ${e.message}`);
    process.exit(2);
  }
}

function sanitizeValue(v) {
  return String(v ?? '').split('\n').join(' ').split('\r').join(' ').trim();
}

function makeId(parts) {
  const segs = [
    'GOV-SUPPLY',
    'NODE',
    parts.kind,
    `pkg=${sanitizeValue(parts.pkg)}`,
    `ver=${sanitizeValue(parts.ver)}`,
    `hook=${sanitizeValue(parts.hook)}`
  ];
  if (parts.kind === 'FILE') {
    segs.push(`file=${sanitizeValue(parts.file)}`);
  }
  if (parts.ioc) {
    segs.push(`ioc=${sanitizeValue(parts.ioc)}`);
  } else {
    segs.push(`rule=${sanitizeValue(parts.rule)}`);
  }
  return segs.join(':');
}

const allowlist = readAllowlist(allowlistPath);
const hooks = ['preinstall', 'install', 'postinstall', 'prepack', 'prepare', 'prepublishOnly'];

const patterns = [
  { id: 'CURL_PIPE_SHELL', re: /curl\s+[^|]*\|\s*(sh|bash)\b/i },
  { id: 'WGET_PIPE_SHELL', re: /wget\s+[^|]*\|\s*(sh|bash)\b/i },
  { id: 'EVAL', re: /\beval\s*\(/i },
  { id: 'FUNCTION_CONSTRUCTOR', re: /\bFunction\s*\(/i },
  { id: 'BASE64_DECODE', re: /\b(base64\s+(-d|--decode)|base64\.b64decode|Buffer\.from\([^)]*base64|atob\s*\(|b64decode)\b/i },
  { id: 'CRED_FILE_ACCESS', re: /(\.npmrc|\.netrc|\.pypirc|pip\.conf)\b/i },
  { id: 'TOKEN_ENV_ACCESS', re: /\b(NPM_TOKEN|GITHUB_TOKEN|AWS_SECRET|AWS_ACCESS_KEY_ID|GOOGLE_APPLICATION|PYPI_TOKEN|TWINE_PASSWORD)\b/i },
  { id: 'WEBHOOK_EXFIL', re: /\b(webhook\.site|pipedream\.net|requestbin|pastebin\.com|transfer\.sh)\b/i }
];

const iocs = [
  'shai-hulud',
  'shai_hulud',
  'Shai-Hulud Repository',
  'Shai-Hulud Migration',
  'webhook.site',
  'bb8ca5f6-4175-45d2-b042-fc9ebb8170b7'
].map(s => s.toLowerCase());

function listPackageJsonPaths(listFile) {
  try {
    return fs.readFileSync(listFile, 'utf8').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  } catch (e) {
    console.error(`BLOCKED: failed to read package.json path list: ${e.message}`);
    process.exit(2);
  }
}

function safeReadJson(p) {
  try {
    const txt = fs.readFileSync(p, 'utf8');
    return JSON.parse(txt);
  } catch {
    return null;
  }
}

function normalizeScript(s) {
  return String(s ?? '').split('\n').join(' ').split('\r').join(' ').trim();
}

function scanTextForIocs(text, add) {
  const lower = text.toLowerCase();
  for (const ioc of iocs) {
    if (lower.includes(ioc)) {
      add(ioc);
    }
  }
}

const findings = [];
let allowlisted = 0;
let scannedPackages = 0;

const pkgJsonPaths = listPackageJsonPaths(pkgListPath);
for (const pkgJsonPath of pkgJsonPaths) {
  const pkg = safeReadJson(pkgJsonPath);
  if (!pkg) continue;
  const pkgName = pkg.name || path.basename(path.dirname(pkgJsonPath));
  const pkgVer = pkg.version || '';
  const scripts = pkg.scripts || {};

  scannedPackages++;

  for (const hook of hooks) {
    const rawScript = scripts[hook];
    if (typeof rawScript !== 'string' || rawScript.trim() === '') continue;
    const script = normalizeScript(rawScript);

    for (const { id, re } of patterns) {
      if (re.test(script)) {
        const fid = makeId({ kind: 'SCRIPT', pkg: pkgName, ver: pkgVer, hook, rule: id });
        if (allowlist.has(fid)) {
          allowlisted++;
        } else {
          findings.push({ id: fid, pkg: pkgName, ver: pkgVer, hook, where: pkgJsonPath, detail: script, rule: id });
        }
      }
    }

    const iocHits = new Set();
    scanTextForIocs(script, (ioc) => iocHits.add(ioc));
    for (const ioc of Array.from(iocHits).sort()) {
      const fid = makeId({ kind: 'SCRIPT', pkg: pkgName, ver: pkgVer, hook, ioc });
      if (allowlist.has(fid)) {
        allowlisted++;
      } else {
        findings.push({ id: fid, pkg: pkgName, ver: pkgVer, hook, where: pkgJsonPath, detail: script, ioc });
      }
    }

    // If a lifecycle hook runs a JS file via `node`, scan that file too.
    const pkgDir = path.dirname(pkgJsonPath);
    const nodeFileRe = /(^|[;&|]\s*)node\s+([^\s;&|]+\.js)\b/gi;
    const fileCandidates = new Set();
    let m;
    while ((m = nodeFileRe.exec(script)) !== null) {
      let p = m[2] || '';
      p = p.replace(/^['\"]/, '').replace(/['\"]$/, '');
      if (!p) continue;
      const resolved = path.isAbsolute(p) ? p : path.resolve(pkgDir, p);
      fileCandidates.add(resolved);
    }

    for (const absPath of Array.from(fileCandidates).sort()) {
      try {
        if (!fs.existsSync(absPath)) continue;
        const st = fs.statSync(absPath);
        const rel = path.relative(pkgDir, absPath);

        if (st.size > 1000000) {
          const fid = makeId({ kind: 'FILE', pkg: pkgName, ver: pkgVer, hook, file: rel, rule: 'LARGE_LIFECYCLE_SCRIPT' });
          if (allowlist.has(fid)) {
            allowlisted++;
          } else {
            findings.push({ id: fid, pkg: pkgName, ver: pkgVer, hook, where: absPath, detail: `${rel} (${st.size} bytes)`, rule: 'LARGE_LIFECYCLE_SCRIPT' });
          }
        }

        if (st.size <= 5000000) {
          const content = fs.readFileSync(absPath, 'utf8');
          const contentNorm = normalizeScript(content);

          const fileIocs = new Set();
          scanTextForIocs(contentNorm, (ioc) => fileIocs.add(ioc));
          for (const ioc of Array.from(fileIocs).sort()) {
            const fid = makeId({ kind: 'FILE', pkg: pkgName, ver: pkgVer, hook, file: rel, ioc });
            if (allowlist.has(fid)) {
              allowlisted++;
            } else {
              findings.push({ id: fid, pkg: pkgName, ver: pkgVer, hook, where: absPath, detail: rel, ioc });
            }
          }

          for (const { id, re } of patterns) {
            if (re.test(contentNorm)) {
              const fid = makeId({ kind: 'FILE', pkg: pkgName, ver: pkgVer, hook, file: rel, rule: id });
              if (allowlist.has(fid)) {
                allowlisted++;
              } else {
                findings.push({ id: fid, pkg: pkgName, ver: pkgVer, hook, where: absPath, detail: rel, rule: id });
              }
            }
          }
        }
      } catch {
        // ignore
      }
    }
  }
}

findings.sort((a, b) => a.id.localeCompare(b.id));

console.log(`Supply-chain scan (Node): baseDir=${baseDir} scannedPackages=${scannedPackages} findings=${findings.length} allowlisted=${allowlisted}`);
if (allowlistPath) {
  console.log(`Allowlist: ${allowlistPath} (entries=${allowlist.size})`);
} else {
  console.log('Allowlist: (none)');
}

if (findings.length > 0) {
  console.log('');
  console.log('Findings (copy IDs into allowlist to suppress with justification):');
  for (const f of findings) {
    const loc = f.where ? ` where=${f.where}` : '';
    const extra = f.ioc ? ` ioc=${f.ioc}` : (f.rule ? ` rule=${f.rule}` : '');
    console.log(`- ${f.id}${extra}${loc}`);
    if (f.detail) {
      console.log(`  detail=${sanitizeValue(f.detail).slice(0, 200)}`);
    }
  }
  process.exit(1);
}

process.exit(0);
__GOV_NODE_SUPPLY_SCAN__
  local ec=$?
  set -e

  rm -f "${pkg_json_list}"

  if [[ $ec -eq 2 ]]; then
    return 2
  fi
  if [[ $ec -ne 0 ]]; then
    return 1
  fi
  return 0
}

extract_go_mod_replaces() {
  local mod="$1"
  [[ -f "${mod}" ]] || return 0

  awk '
    BEGIN { inblock=0 }
    $1 == "replace" && $2 == "(" { inblock=1; next }
    $1 == "replace" && $2 != "(" {
      $1=""; sub(/^[[:space:]]+/, ""); print; next
    }
    inblock && $1 == ")" { inblock=0; next }
    inblock { print; next }
  ' "${mod}"
}

scan_go_supply_chain_for_mod() {
  local go_mod_path="$1"
  local allowlist_path="$2"

  local mod_dir
  mod_dir="$(cd "$(dirname "${go_mod_path}")" && pwd)"

  local failures=0
  local allowlisted=0

  if [[ ! -f "${go_mod_path}" ]]; then
    echo "FAIL: missing go.mod at ${go_mod_path}" >&2
    return 1
  fi

  local go_sum_path="${mod_dir}/go.sum"
  if [[ ! -f "${go_sum_path}" ]]; then
    local id="GOV-SUPPLY:GO:MOD:rule=MISSING_GO_SUM:file=${go_sum_path#${REPO_ROOT}/}"
    if allowlist_has_id "${allowlist_path}" "${id}"; then
      allowlisted=$((allowlisted + 1))
    else
      failures=$((failures + 1))
      echo "- ${id}"
    fi
  fi

  local known_malicious=(
    "github.com/boltdb-go/bolt"
    "github.com/gin-goinc"
    "github.com/go-chi/chi/v6"
  )

  local mod
  for mod in "${known_malicious[@]}"; do
    if grep -Fq -- "${mod}" "${go_mod_path}" 2>/dev/null || ( [[ -f "${go_sum_path}" ]] && grep -Fq -- "${mod}" "${go_sum_path}" 2>/dev/null ); then
      local id="GOV-SUPPLY:GO:MOD:rule=KNOWN_MALICIOUS_MODULE:module=${mod}:file=${go_mod_path#${REPO_ROOT}/}"
      if allowlist_has_id "${allowlist_path}" "${id}"; then
        allowlisted=$((allowlisted + 1))
      else
        failures=$((failures + 1))
        echo "- ${id}"
      fi
    fi
  done

  local line
  while IFS= read -r line; do
    [[ -z "${line//[[:space:]]/}" ]] && continue
    [[ "${line}" == "//"* ]] && continue
    [[ "${line}" == *"=>"* ]] || continue

    local left="${line%%=>*}"
    local right="${line#*=>}"
    left="$(printf '%s' "${left}" | xargs)"
    right="$(printf '%s' "${right}" | xargs)"
    [[ -z "${left}" || -z "${right}" ]] && continue

    local from_mod=""
    local from_ver=""
    local to_mod=""
    local to_ver=""
    from_mod="$(printf '%s' "${left}" | awk '{print $1}')"
    from_ver="$(printf '%s' "${left}" | awk '{print $2}')"
    to_mod="$(printf '%s' "${right}" | awk '{print $1}')"
    to_ver="$(printf '%s' "${right}" | awk '{print $2}')"
    [[ -z "${from_mod}" || -z "${to_mod}" ]] && continue

    if [[ "${to_mod}" == ./* || "${to_mod}" == ../* || "${to_mod}" == /* ]]; then
      continue
    fi

    local from="${from_mod}@${from_ver:-_}"
    local to="${to_mod}@${to_ver:-_}"
    local id="GOV-SUPPLY:GO:REPLACE:rule=REMOTE_REPLACE:from=${from}:to=${to}:file=${go_mod_path#${REPO_ROOT}/}"
    if allowlist_has_id "${allowlist_path}" "${id}"; then
      allowlisted=$((allowlisted + 1))
    else
      failures=$((failures + 1))
      echo "- ${id} detail=$(printf '%s' "${line}" | tr -d '\r')"
    fi
  done < <(extract_go_mod_replaces "${go_mod_path}")

  echo "Supply-chain scan (Go): go.mod=${go_mod_path#${REPO_ROOT}/} findings=${failures} allowlisted=${allowlisted}"

  if [[ "${failures}" -ne 0 ]]; then
    return 1
  fi
  return 0
}

strip_python_dependency_comment() {
  local raw="$1"
  local out=""
  local in_single=false
  local in_double=false
  local escaped=false
  local i ch out_lower

  for ((i = 0; i < ${#raw}; i++)); do
    ch="${raw:i:1}"

    if [[ "${in_double}" == "true" ]]; then
      out+="${ch}"
      if [[ "${escaped}" == "true" ]]; then
        escaped=false
      elif [[ "${ch}" == "\\" ]]; then
        escaped=true
      elif [[ "${ch}" == '"' ]]; then
        in_double=false
      fi
      continue
    fi

    if [[ "${in_single}" == "true" ]]; then
      out+="${ch}"
      if [[ "${ch}" == "'" ]]; then
        in_single=false
      fi
      continue
    fi

    case "${ch}" in
      '"')
        in_double=true
        out+="${ch}"
        ;;
      "'")
        in_single=true
        out+="${ch}"
        ;;
      "#")
        out_lower="${out,,}"
        if [[ "${out_lower}" =~ (git\+)?(https?|ssh|file)://[^[:space:],\"]+$ ]]; then
          out+="${ch}"
        else
          break
        fi
        ;;
      *)
        out+="${ch}"
        ;;
    esac
  done

  printf '%s' "${out}"
}

python_line_has_unhashed_direct_url() {
  local effective lower rest match url
  effective="$(strip_python_dependency_comment "$1")"
  lower="$(printf '%s' "${effective}" | tr '[:upper:]' '[:lower:]')"
  rest="${lower}"

  while [[ "${rest}" =~ [[:space:]]@[[:space:]]*((https?|file|ssh)://[^[:space:],\"\']+) ]]; do
    match="${BASH_REMATCH[0]}"
    url="${BASH_REMATCH[1]}"
    if ! [[ "${url}" =~ \#sha256=[0-9a-f]{64} ]]; then
      return 0
    fi

    # Continue scanning after this URL so same-line TOML arrays cannot let
    # one hashed direct dependency cover another unhashed direct dependency.
    rest="${rest#*"${match}"}"
    if [[ "${rest}" == "${lower}" ]]; then
      break
    fi
    lower="${rest}"
  done

  return 1
}

verify_python_dependency_comment_parser() {
  local hash="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

  if python_line_has_unhashed_direct_url "\"safe @ https://example.com/safe.whl#sha256=${hash}\","; then
    echo "Python supply-chain scan: internal parser failed to preserve TOML URL hash fragments" >&2
    return 1
  fi
  if ! python_line_has_unhashed_direct_url "\"evil @ https://example.com/evil.whl\", #sha256=${hash}"; then
    echo "Python supply-chain scan: internal parser treated TOML comment text as a URL hash fragment" >&2
    return 1
  fi
  if ! python_line_has_unhashed_direct_url "\"evil @ https://example.com/evil.whl\", \"#sha256=${hash}\""; then
    echo "Python supply-chain scan: internal parser treated a separate TOML string as a URL hash fragment" >&2
    return 1
  fi
  if ! python_line_has_unhashed_direct_url "dependencies = [\"safe @ https://example.com/safe.whl#sha256=${hash}\", \"evil @ https://example.com/evil.whl\"]"; then
    echo "Python supply-chain scan: internal parser let one hashed TOML dependency cover an unhashed direct URL" >&2
    return 1
  fi
  if python_line_has_unhashed_direct_url "dependencies = [\"safe @ https://example.com/safe.whl#sha256=${hash}\", \"also-safe @ https://example.com/also-safe.whl#sha256=${hash}\"]"; then
    echo "Python supply-chain scan: internal parser rejected a TOML line where every direct URL has its own hash" >&2
    return 1
  fi
  if python_line_has_unhashed_direct_url "safe @ https://example.com/safe.whl#sha256=${hash}"; then
    echo "Python supply-chain scan: internal parser failed to preserve requirements URL hash fragments" >&2
    return 1
  fi
  if ! python_line_has_unhashed_direct_url "evil @ https://example.com/evil.whl #sha256=${hash}"; then
    echo "Python supply-chain scan: internal parser treated requirements comment text as a URL hash fragment" >&2
    return 1
  fi
}

scan_python_supply_chain() {
  local allowlist_path="$1"

  local -a files=()
  while IFS= read -r f; do
    files+=("$f")
  done < <(
    find "${REPO_ROOT}" -maxdepth 6 -type f \( \
      -name 'requirements*.txt' -o \
      -name 'constraints*.txt' -o \
      -name 'Pipfile' -o \
      -name 'Pipfile.lock' -o \
      -name 'poetry.lock' -o \
      -name 'pdm.lock' -o \
      -name 'uv.lock' -o \
      -name 'pyproject.toml' \
    \) \
    -not -path '*/node_modules/*' \
    -not -path '*/.git/*' \
    -not -path '*/.venv/*' \
    -not -path '*/venv/*' \
    -not -path '*/__pycache__/*' \
    2>/dev/null | LC_ALL=C sort
  )

  if [[ "${#files[@]}" -eq 0 ]]; then
    echo "Python supply-chain scan: no Python dependency files detected; skipping."
    return 0
  fi

  local known_malicious=(
    "python3-dateutil"
    "jeilyfish"
    "python-binance"
    "request"
    "urllib"
    "djanga"
    "coloursama"
    "larpexodus"
    "graphalgo"
    "acloud-client"
    "tcloud-python-test"
  )

  local failures=0
  local allowlisted=0
  local file_count=0

  verify_python_dependency_comment_parser || return $?

  local f
  for f in "${files[@]}"; do
    file_count=$((file_count + 1))
    local rel="${f#${REPO_ROOT}/}"

    local line
    while IFS= read -r line || [[ -n "${line}" ]]; do
      local raw="${line//$'\r'/}"
      local effective
      effective="$(strip_python_dependency_comment "${raw}")"
      local trimmed
      trimmed="$(printf '%s' "${effective}" | sed -E 's/[[:space:]]+/ /g; s/^ +//; s/ +$//')"
      [[ -z "${trimmed}" ]] && continue

      local lower
      lower="$(printf '%s' "${trimmed}" | tr '[:upper:]' '[:lower:]')"

      local rule=""

      local pkg
      for pkg in "${known_malicious[@]}"; do
        if [[ "${lower}" == *"${pkg}"* ]]; then
          rule="KNOWN_MALICIOUS_PACKAGE"
          break
        fi
      done

      local has_unhashed_direct_url=false
      if python_line_has_unhashed_direct_url "${raw}"; then
        has_unhashed_direct_url=true
      fi

      if [[ -z "${rule}" ]]; then
        if [[ "${lower}" == *"git+https://"* || "${lower}" == *"git+http://"* || "${lower}" == *"git+ssh://"* || "${lower}" == *"hg+http"* || "${lower}" == *"svn+http"* || "${lower}" == *"bzr+http"* ]]; then
          rule="VCS_OR_URL_DEP"
        elif [[ "${lower}" == *" @ https://"* || "${lower}" == *" @ http://"* || "${lower}" == *" @ file://"* || "${lower}" == *" @ ssh://"* ]]; then
          if [[ "${has_unhashed_direct_url}" == "true" ]]; then
            rule="VCS_OR_URL_DEP"
          fi
        elif [[ "${lower}" == *"git = \""* && ( "${lower}" == *"http://"* || "${lower}" == *"https://"* || "${lower}" == *"ssh://"* ) ]]; then
          rule="VCS_OR_URL_DEP"
        fi
      fi

      if [[ -z "${rule}" ]]; then
        if [[ "${lower}" == *"--index-url"* || "${lower}" == *"--extra-index-url"* || "${lower}" == *"--find-links"* ]] || [[ "${lower}" =~ (^|[[:space:]])-f([[:space:]]|$) ]]; then
          rule="CUSTOM_INDEX"
        elif [[ "${lower}" == *"--trusted-host"* ]]; then
          rule="TRUSTED_HOST"
        elif [[ "${lower}" == "-e "* || "${lower}" == "--editable "* ]]; then
          rule="EDITABLE_INSTALL"
        fi
      fi

      [[ -z "${rule}" ]] && continue

      local h
      h="$(sha256_12 "${rel}|${rule}|${trimmed}")" || return $?
      local id="GOV-SUPPLY:PYTHON:LINE:file=${rel}:rule=${rule}:sha256=${h}"

      if allowlist_has_id "${allowlist_path}" "${id}"; then
        allowlisted=$((allowlisted + 1))
      else
        failures=$((failures + 1))
        echo "- ${id} detail=${trimmed:0:200}"
      fi
    done < "${f}"
  done

  echo "Supply-chain scan (Python): files=${file_count} findings=${failures} allowlisted=${allowlisted}"

  if [[ "${failures}" -ne 0 ]]; then
    return 1
  fi
  return 0
}

check_supply_chain_apptheory() {
  local allowlist="${PLANNING_DIR}/apptheory-supply-chain-allowlist.txt"
  if [[ -f "${allowlist}" ]]; then
    echo "Supply-chain allowlist: ${allowlist}"
  else
    echo "Supply-chain allowlist: missing (treated as empty): ${allowlist}"
  fi

  local fail=0
  local blocked=0

  set +e
  check_supply_chain_actions_pinned
  local ec_actions=$?
  set -e
  if [[ $ec_actions -ne 0 ]]; then
    fail=1
  fi

  # Node install hygiene (R-G3): every package install in an executable surface
  # must use the lockfile with lifecycle scripts disabled, so a compromised
  # dependency's install hooks never run inside CI or the rubric.
  set +e
  scripts/verify-npm-install-hygiene.sh
  local ec_npm=$?
  set -e
  if [[ $ec_npm -eq 2 ]]; then
    blocked=1
  elif [[ $ec_npm -ne 0 ]]; then
    fail=1
  fi

  # Node projects to scan (explicit to prevent "green by removing a directory").
  local -a node_projects=(
    "ts"
    "cdk"
    "examples/cdk/multilang"
    "examples/cdk/ssr-site"
    "examples/cdk/sqs-queue"
    "examples/cdk/lambda-role"
  )

  require_intended_git_worktree_or_blocked || return $?
  require_cmd_or_blocked tar || return $?

  local tmp_dir
  tmp_dir="$(mktemp -d)"
  local tmp_repo="${tmp_dir}/repo"

  mkdir -p "${tmp_repo}"

  # Snapshot the repo deterministically from the working tree (tracked + non-ignored).
  #
  # Rationale: some Node projects use local `file:` dependencies (examples -> cdk, and/or vendor tarballs).
  # Copying only a subdirectory breaks those relative paths and makes this verifier depend on npm cache state.
  if ! git ls-files -z --cached --others --exclude-standard \
    | tar --ignore-failed-read --null -T - -cf - \
    | tar -xf - -C "${tmp_repo}"; then
    echo "BLOCKED: failed to snapshot repo for Node supply-chain scan" >&2
    rm -rf "${tmp_dir}"
    return 2
  fi

  local proj
  for proj in "${node_projects[@]}"; do
    local proj_dir="${tmp_repo}/${proj}"
    if [[ ! -d "${proj_dir}" ]]; then
      echo "FAIL: expected Node project directory missing: ${proj}" >&2
      fail=1
      continue
    fi

    echo ""
    echo "=== Node supply-chain project: ${proj} ==="

    set +e
    install_node_deps_ignore_scripts_in_dir "${proj_dir}"
    local ec_install=$?
    set -e

    if [[ $ec_install -eq 2 ]]; then
      blocked=1
      continue
    elif [[ $ec_install -ne 0 ]]; then
      fail=1
      continue
    fi

    set +e
    scan_node_modules_supply_chain_in_dir "${proj_dir}" "${allowlist}"
    local ec_scan=$?
    set -e

    if [[ $ec_scan -eq 2 ]]; then
      blocked=1
    elif [[ $ec_scan -ne 0 ]]; then
      fail=1
    fi

    rm -rf "${proj_dir}/node_modules" >/dev/null 2>&1 || true
  done

  rm -rf "${tmp_dir}"

  set +e
  ensure_cdk_dist_go_bindings_generated
  local ec_cdk_go=$?
  set -e
  if [[ $ec_cdk_go -eq 2 ]]; then
    blocked=1
  elif [[ $ec_cdk_go -ne 0 ]]; then
    fail=1
  fi

  # Go supply-chain scanning across in-scope go.mod files.
  local -a go_mods=(
    "${REPO_ROOT}/go.mod"
    "${REPO_ROOT}/cdk/dist/go/apptheorycdk/go.mod"
  )

  local gm
  for gm in "${go_mods[@]}"; do
    set +e
    scan_go_supply_chain_for_mod "${gm}" "${allowlist}"
    local ec_go=$?
    set -e
    if [[ $ec_go -eq 2 ]]; then
      blocked=1
    elif [[ $ec_go -ne 0 ]]; then
      fail=1
    fi
  done

  set +e
  scan_python_supply_chain "${allowlist}"
  local ec_py=$?
  set -e
  if [[ $ec_py -eq 2 ]]; then
    blocked=1
  elif [[ $ec_py -ne 0 ]]; then
    fail=1
  fi

  if [[ "${fail}" -ne 0 ]]; then
    return 1
  fi
  if [[ "${blocked}" -ne 0 ]]; then
    return 2
  fi
  return 0
}

# Helper: run a single check and record result
run_check() {
  local id="$1"
  local category="$2"
  local cmd="$3"

  local output_file="${EVIDENCE_DIR}/${id}-output.log"

  if [[ -z "${cmd//[[:space:]]/}" ]] || [[ "${cmd}" == "UNSET:"* ]] || [[ "${cmd}" == "BLOCKED:"* ]] || [[ "${cmd}" == "{{CMD_"* ]]; then
    printf '%s\n' "Verifier command not configured: ${cmd}" > "${output_file}"
    record_result "$id" "$category" "BLOCKED" "Verifier command not configured" "$output_file"
    return 0
  fi

  set +e
  (
    set -euo pipefail
    eval "${cmd}"
  ) >"${output_file}" 2>&1
  local ec=$?
  set -e

  if [[ $ec -eq 0 ]]; then
    record_result "$id" "$category" "PASS" "Command succeeded" "$output_file"
  elif [[ $ec -eq 2 || $ec -eq 126 || $ec -eq 127 ]]; then
    record_result "$id" "$category" "BLOCKED" "Command reported BLOCKED (exit code ${ec})" "$output_file"
  else
    record_result "$id" "$category" "FAIL" "Command failed with exit code ${ec}" "$output_file"
  fi
}

check_file_exists() {
  local id="$1"
  local category="$2"
  local file_path="$3"

  if [[ -f "${file_path}" ]]; then
    record_result "$id" "$category" "PASS" "File exists" "$file_path"
  else
    record_result "$id" "$category" "FAIL" "Required file missing" "$file_path"
  fi
}

check_parity() {
  local threat_model="${PLANNING_DIR}/apptheory-threat-model.md"
  local controls_matrix="${PLANNING_DIR}/apptheory-controls-matrix.md"
  local evidence_path="${EVIDENCE_DIR}/DOC-5-parity.log"

  if [[ ! -f "${threat_model}" ]] || [[ ! -f "${controls_matrix}" ]]; then
    printf '%s\n' "Threat model or controls matrix missing" > "${evidence_path}"
    record_result "DOC-5" "Docs" "BLOCKED" "Threat model or controls matrix missing" "${evidence_path}"
    return 0
  fi

  local threat_ids
  threat_ids="$(grep -oE 'THR-[0-9]+' "${threat_model}" | sort -u || true)"

  local missing=""
  local thr_id
  for thr_id in ${threat_ids}; do
    if ! grep -q "${thr_id}" "${controls_matrix}"; then
      missing="${missing} ${thr_id}"
    fi
  done

  {
    echo "Threat IDs found: ${threat_ids:-none}"
    echo "Missing from controls:${missing:-none}"
  } > "${evidence_path}"

  if [[ -z "${missing}" ]]; then
    record_result "DOC-5" "Docs" "PASS" "All threat IDs mapped in controls matrix" "${evidence_path}"
  else
    record_result "DOC-5" "Docs" "FAIL" "Unmapped threats:${missing}" "${evidence_path}"
  fi
}

echo "=== GovTheory Rubric Verifier ==="
echo "Project: AppTheory"
echo "Timestamp: ${REPORT_TIMESTAMP}"
echo ""

normalize_feature_flags

# Commands are centralized here so docs and verifier stay aligned.
CMD_UNIT="gov_cmd_unit"
CMD_INTEGRATION="gov_cmd_integration"
CMD_COVERAGE="check_coverage"

CMD_FMT="gov_cmd_fmt"
CMD_LINT="gov_cmd_lint"
CMD_CONTRACT="gov_cmd_contract"

CMD_MODULES="check_multi_module_health"
CMD_TOOLCHAIN="check_toolchain_pins"
CMD_LINT_CONFIG="check_lint_config_valid"
CMD_COV_THRESHOLD="check_coverage_threshold_floor"
CMD_SEC_CONFIG="check_security_config"
CMD_LOGGING="check_logging_ops_standards"

CMD_SAST="gov_cmd_sast"
CMD_VULN="gov_cmd_vuln"
CMD_SUPPLY="check_supply_chain_apptheory"
CMD_P0="gov_cmd_p0"

CMD_FILE_BUDGET="check_file_budgets"
CMD_MAINTAINABILITY="check_maintainability_roadmap"
CMD_SINGLETON="check_duplicate_semantics"

CMD_DOC_INTEGRITY="check_doc_integrity"
CMD_DOCS_STANDARD="check_docs_standard"
CMD_RELEASE_LIFECYCLE="check_release_lifecycle_invariants"

# === Quality (QUA) ===
run_check "QUA-1" "Quality" "$CMD_UNIT"
run_check "QUA-2" "Quality" "$CMD_INTEGRATION"
run_check "QUA-3" "Quality" "$CMD_COVERAGE"

# === Consistency (CON) ===
run_check "CON-1" "Consistency" "$CMD_FMT"
run_check "CON-2" "Consistency" "$CMD_LINT"
run_check "CON-3" "Consistency" "$CMD_CONTRACT"

# === Completeness (COM) ===
run_check "COM-1" "Completeness" "$CMD_MODULES"
run_check "COM-2" "Completeness" "$CMD_TOOLCHAIN"
run_check "COM-3" "Completeness" "$CMD_LINT_CONFIG"
run_check "COM-4" "Completeness" "$CMD_COV_THRESHOLD"
run_check "COM-5" "Completeness" "$CMD_SEC_CONFIG"
run_check "COM-6" "Completeness" "$CMD_LOGGING"

# === Security (SEC) ===
run_check "SEC-1" "Security" "$CMD_SAST"
run_check "SEC-2" "Security" "$CMD_VULN"
run_check "SEC-3" "Security" "$CMD_SUPPLY"
run_check "SEC-4" "Security" "$CMD_P0"

# === Compliance Readiness (CMP) ===
check_file_exists "CMP-1" "Compliance" "${PLANNING_DIR}/apptheory-controls-matrix.md"
check_file_exists "CMP-2" "Compliance" "${PLANNING_DIR}/apptheory-evidence-plan.md"
check_file_exists "CMP-3" "Compliance" "${PLANNING_DIR}/apptheory-threat-model.md"
run_check "CMP-4" "Compliance" "$CMD_RELEASE_LIFECYCLE"

# === Maintainability (MAI) ===
run_check "MAI-1" "Maintainability" "$CMD_FILE_BUDGET"
run_check "MAI-2" "Maintainability" "$CMD_MAINTAINABILITY"
run_check "MAI-3" "Maintainability" "$CMD_SINGLETON"

# === Docs (DOC) ===
check_file_exists "DOC-1" "Docs" "${PLANNING_DIR}/apptheory-threat-model.md"
check_file_exists "DOC-2" "Docs" "${PLANNING_DIR}/apptheory-evidence-plan.md"
check_file_exists "DOC-3" "Docs" "${PLANNING_DIR}/apptheory-10of10-rubric.md"
run_check "DOC-4" "Docs" "$CMD_DOC_INTEGRITY"
run_check "DOC-6" "Docs" "$CMD_DOCS_STANDARD"
check_parity

# === Release (REL) — optional ===
if [[ "${FEATURE_OSS_RELEASE}" == "true" ]]; then
  # Feature not enabled for this init; fail closed by not running optional gates.
  :
fi

# === Generate Report ===
echo ""
echo "=== Generating Report ==="

RESULTS_JSON=$(printf "%s," "${RESULTS[@]}")
RESULTS_JSON="[${RESULTS_JSON%,}]"

OVERALL_STATUS="PASS"
if [[ ${FAIL_COUNT} -gt 0 ]]; then
  OVERALL_STATUS="FAIL"
elif [[ ${BLOCKED_COUNT} -gt 0 ]]; then
  OVERALL_STATUS="BLOCKED"
fi

cat > "${REPORT_PATH}" <<EOF
{
  "\$schema": "https://gov.pai.dev/schemas/gov-rubric-report.schema.json",
  "schemaVersion": ${REPORT_SCHEMA_VERSION},
  "timestamp": "$(json_escape "$REPORT_TIMESTAMP")",
${REPORT_GIT_HEAD_JSON}  "pack": {
    "version": "2ba585f48951",
    "digest": "22406dbb1031ebc4dcd83e02912bbc307ab0983629463aa6106b76415e6280af"
  },
  "project": {
    "name": "AppTheory",
    "slug": "apptheory"
  },
  "summary": {
    "status": "${OVERALL_STATUS}",
    "pass": ${PASS_COUNT},
    "fail": ${FAIL_COUNT},
    "blocked": ${BLOCKED_COUNT}
  },
  "results": ${RESULTS_JSON}
}
EOF

validate_report_json "${REPORT_PATH}"
validate_gov_rubric_report_v1 "${REPORT_PATH}"

echo "Report written to: ${REPORT_PATH}"
echo ""
echo "=== Summary ==="
echo "Status: ${OVERALL_STATUS}"
echo "Pass: ${PASS_COUNT}"
echo "Fail: ${FAIL_COUNT}"
echo "Blocked: ${BLOCKED_COUNT}"

if [[ "${OVERALL_STATUS}" != "PASS" ]]; then
  echo ""
  echo "=== Failed/Blocked Checks ==="

  failure_tail_lines="${GOV_FAILURE_TAIL_LINES:-80}"
  if ! [[ "${failure_tail_lines}" =~ ^[0-9]+$ ]]; then
    failure_tail_lines=80
  fi

  for i in "${!NONPASS_IDS[@]}"; do
    echo "${NONPASS_IDS[$i]} ${NONPASS_STATUSES[$i]}: ${NONPASS_MESSAGES[$i]}"
    echo "Evidence: ${NONPASS_EVIDENCE_PATHS[$i]}"
    if [[ -f "${NONPASS_EVIDENCE_PATHS[$i]}" ]]; then
      echo "--- evidence tail (${failure_tail_lines} lines) ---"
      tail -n "${failure_tail_lines}" "${NONPASS_EVIDENCE_PATHS[$i]}" || true
      echo "--- end evidence tail ---"
    fi
  done
fi

if [[ "${OVERALL_STATUS}" == "PASS" ]]; then
  exit 0
else
  exit 1
fi
