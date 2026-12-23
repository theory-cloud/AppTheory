#!/usr/bin/env bash
# Purpose: prove the staged AppTheory 7.0 Go module survives jsii release generation and artifact sync.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

for cmd in go npm npx python3 rsync; do
  if ! command -v "${cmd}" >/dev/null 2>&1; then
    echo "cdk-go-major-version: BLOCKED (${cmd} not found)" >&2
    exit 2
  fi
done

synthetic_version="6.0.0-rc"
canonical_module="github.com/theory-cloud/apptheory/cdk-go/apptheorycdk/v7"
tmp_dir="$(mktemp -d)"
cleanup() {
  rm -rf "${tmp_dir}"
}
trap cleanup EXIT

fixture_root="${tmp_dir}/fixture"
baseline_root="${tmp_dir}/baseline"
mkdir -p "${fixture_root}/scripts/lib" "${baseline_root}/cdk" "${baseline_root}/cdk-go"

rsync -a \
  --exclude node_modules \
  --exclude cdk.out \
  cdk/ \
  "${fixture_root}/cdk/"
rsync -a cdk-go/ "${fixture_root}/cdk-go/"
# The generated Go module's contract tests read the CDK fixture family from the
# repository tree, so the fixture root carries it at the same relative path.
mkdir -p "${fixture_root}/contract-tests/fixtures"
rsync -a contract-tests/fixtures/cdk-protected-public-api/ \
  "${fixture_root}/contract-tests/fixtures/cdk-protected-public-api/"
cp VERSION go.mod "${fixture_root}/"
cp \
  scripts/render-release-artifact-sync-plan.py \
  scripts/update-cdk-generated.sh \
  scripts/verify-cdk-go.sh \
  "${fixture_root}/scripts/"
# Copy the whole shared helper directory rather than a hand-maintained list: a
# helper that exists in the repo but is missing from this fixture root fails
# inside the fixture with no obvious cause (scripts/lib/retry.sh did).
cp scripts/lib/* "${fixture_root}/scripts/lib/"

python3 - "${fixture_root}" "${synthetic_version}" <<'PY'
import json
import sys
from pathlib import Path

root = Path(sys.argv[1])
version = sys.argv[2]
root.joinpath("VERSION").write_text(f"{version} # synthetic major-version fixture\n", encoding="utf-8")

for relative in ("cdk/package.json", "cdk/package-lock.json", "cdk/.jsii"):
    path = root / relative
    data = json.loads(path.read_text(encoding="utf-8"))
    data["version"] = version
    packages = data.get("packages")
    if isinstance(packages, dict) and isinstance(packages.get(""), dict):
        packages[""]["version"] = version
    path.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")

package = json.loads(root.joinpath("cdk/package.json").read_text(encoding="utf-8"))
go_target = package.get("jsii", {}).get("targets", {}).get("go", {})
if go_target.get("moduleName") != "github.com/theory-cloud/apptheory/cdk-go":
    raise SystemExit("cdk-go-major-version: FAIL (unexpected jsii Go moduleName)")
if go_target.get("packageName") != "apptheorycdk":
    raise SystemExit("cdk-go-major-version: FAIL (unexpected jsii Go packageName)")
PY

cp "${fixture_root}/cdk-go/apptheorycdk/bindings_test.go" "${tmp_dir}/bindings_test.go"
cp "${fixture_root}/cdk-go/apptheorycdk/generated_sync_test.go" "${tmp_dir}/generated_sync_test.go"
cp "${fixture_root}/cdk-go/apptheorycdk/naming_synth_test.go" "${tmp_dir}/naming_synth_test.go"

# Snapshot the Release Please-authored state before generated artifacts move.
cp "${fixture_root}/cdk/.jsii" "${baseline_root}/cdk/.jsii"
cp -a "${fixture_root}/cdk/lib" "${baseline_root}/cdk/lib"
cp -a "${fixture_root}/cdk-go/." "${baseline_root}/cdk-go/"

(cd "${fixture_root}" && bash scripts/update-cdk-generated.sh >/dev/null)

if [[ -e "${fixture_root}/cdk-go/go.mod" || -e "${fixture_root}/cdk-go/go.sum" ]]; then
  echo "cdk-go-major-version: FAIL (synthetic v7 generation retained legacy parent module files)" >&2
  exit 1
fi

canonical_go_mod="${fixture_root}/cdk-go/apptheorycdk/go.mod"
if [[ ! -f "${canonical_go_mod}" ]]; then
  echo "cdk-go-major-version: FAIL (synthetic v7 generation did not create nested go.mod)" >&2
  exit 1
fi
observed_module="$(awk '/^module[[:space:]]+/{print $2; exit}' "${canonical_go_mod}")"
if [[ "${observed_module}" != "${canonical_module}" ]]; then
  echo "cdk-go-major-version: FAIL (generated module '${observed_module}' != '${canonical_module}')" >&2
  exit 1
fi

for handwritten_test in bindings_test.go generated_sync_test.go naming_synth_test.go; do
  if ! cmp -s \
    "${tmp_dir}/${handwritten_test}" \
    "${fixture_root}/cdk-go/apptheorycdk/${handwritten_test}"
  then
    echo "cdk-go-major-version: FAIL (synthetic generation did not preserve ${handwritten_test})" >&2
    exit 1
  fi
done

if grep -R -F \
  "github.com/theory-cloud/apptheory/cdk-go/apptheorycdk/internal" \
  "${fixture_root}/cdk-go/apptheorycdk" \
  --include='*.go' >/dev/null
then
  echo "cdk-go-major-version: FAIL (generated v7 bindings contain legacy internal imports)" >&2
  exit 1
fi
if ! grep -R -F \
  "${canonical_module}/internal" \
  "${fixture_root}/cdk-go/apptheorycdk" \
  --include='*.go' >/dev/null
then
  echo "cdk-go-major-version: FAIL (generated v7 bindings do not use canonical internal imports)" >&2
  exit 1
fi

(cd "${fixture_root}" && bash scripts/verify-cdk-go.sh >/dev/null)

payload_file="${tmp_dir}/payload.json"
summary_file="${tmp_dir}/summary.json"
(
  cd "${fixture_root}"
  python3 scripts/render-release-artifact-sync-plan.py \
    --branch release-please--branches--premain \
    --expected-head 0000000000000000000000000000000000000000 \
    --repository theory-cloud/AppTheory \
    --message "fix(release): sync generated release artifacts" \
    --body "[skip ci]" \
    --mode fixture \
    --payload-file "${payload_file}" \
    --summary-file "${summary_file}" \
    --baseline-root "${baseline_root}"
)

python3 - \
  "${summary_file}" \
  "${payload_file}" \
  "${baseline_root}" \
  "${fixture_root}" \
  "${synthetic_version}" <<'PY'
import json
import sys
from pathlib import Path

summary = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
payload = json.loads(Path(sys.argv[2]).read_text(encoding="utf-8"))
baseline_root = Path(sys.argv[3])
generated_root = Path(sys.argv[4])
synthetic_version = sys.argv[5]
additions = set(summary.get("additions", []))
deletions = set(summary.get("deletions", []))

# jsii names the synthetic archive from the version the fixture generates, so
# the expected artifact is derived from ${synthetic_version}: a hardcoded name
# would compare the plan against an archive generation never wrote.
generated_dir = "cdk-go/apptheorycdk/jsii"
archive_name = f"theory-cloud-apptheory-cdk-{synthetic_version}.tgz"
target_archive = f"{generated_dir}/{archive_name}"
required_generated = {
    f"{generated_dir}/jsii.go",
    target_archive,
}
post_sync = baseline_root.joinpath(target_archive).is_file()

if post_sync:
    missing_generated = []
    modified_generated = []
    for relative in sorted(required_generated):
        baseline_path = baseline_root / relative
        generated_path = generated_root / relative
        if not baseline_path.is_file() or not generated_path.is_file():
            missing_generated.append(relative)
        elif baseline_path.read_bytes() != generated_path.read_bytes():
            modified_generated.append(relative)
    if missing_generated or modified_generated:
        details = []
        if missing_generated:
            details.append(f"missing {missing_generated}")
        if modified_generated:
            details.append(f"modified {modified_generated}")
        raise SystemExit(
            "cdk-go-major-version: FAIL (post-sync baseline does not match the regenerated jsii artifacts: "
            + "; ".join(details)
            + ")"
        )
else:
    if summary.get("additionCount", 0) <= 0:
        raise SystemExit("cdk-go-major-version: FAIL (synthetic GitHub artifact-sync plan is empty)")
    if not required_generated.issubset(additions):
        raise SystemExit(
            "cdk-go-major-version: FAIL (artifact-sync plan is missing generated additions: "
            f"{sorted(required_generated - additions)})"
        )
    superseded_archives = sorted(
        path
        for path in deletions
        if path.startswith(f"{generated_dir}/") and path.endswith(".tgz")
    )
    if not superseded_archives:
        raise SystemExit(
            "cdk-go-major-version: FAIL (artifact-sync plan is missing the superseded jsii archive deletion "
            f"under {generated_dir}/; adding {archive_name} must delete the archive it replaces)"
        )
legacy_module_files = {"cdk-go/go.mod", "cdk-go/go.sum"}
if legacy_module_files.intersection(additions | deletions):
    raise SystemExit("cdk-go-major-version: FAIL (v7 artifact sync touched legacy parent module files)")

file_changes = payload.get("variables", {}).get("input", {}).get("fileChanges", {})
if len(file_changes.get("additions", [])) != summary["additionCount"]:
    raise SystemExit("cdk-go-major-version: FAIL (payload addition count does not match summary)")
if len(file_changes.get("deletions", [])) != summary["deletionCount"]:
    raise SystemExit("cdk-go-major-version: FAIL (payload deletion count does not match summary)")

print(
    "cdk-go-major-version: PASS "
    f"(state={'post-sync' if post_sync else 'pre-sync'}, "
    f"additions={summary['additionCount']}, deletions={summary['deletionCount']})"
)
PY
