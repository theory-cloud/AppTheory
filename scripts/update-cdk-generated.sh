#!/usr/bin/env bash
# Purpose: regenerate checked-in jsii Go bindings for the CDK construct package.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."
# shellcheck source=lib/cdk-runtime-deps.sh
source "scripts/lib/cdk-runtime-deps.sh"

if ! command -v npm >/dev/null 2>&1; then
  echo "update-cdk-generated: FAIL (npm not found)" >&2
  exit 1
fi
if ! command -v npx >/dev/null 2>&1; then
  echo "update-cdk-generated: FAIL (npx not found)" >&2
  exit 1
fi
if ! command -v gofmt >/dev/null 2>&1; then
  echo "update-cdk-generated: FAIL (gofmt not found)" >&2
  exit 1
fi
if ! command -v go >/dev/null 2>&1; then
  echo "update-cdk-generated: FAIL (go not found)" >&2
  exit 1
fi
if ! command -v python3 >/dev/null 2>&1; then
  echo "update-cdk-generated: FAIL (python3 not found)" >&2
  exit 1
fi
if ! command -v rsync >/dev/null 2>&1; then
  echo "update-cdk-generated: FAIL (rsync not found)" >&2
  exit 1
fi
if [[ ! -d "cdk" ]]; then
  echo "update-cdk-generated: FAIL (missing cdk/)" >&2
  exit 1
fi
if [[ ! -d "cdk-go/apptheorycdk" ]]; then
  echo "update-cdk-generated: FAIL (missing cdk-go/apptheorycdk/)" >&2
  exit 1
fi
for handwritten_test in bindings_test.go generated_sync_test.go naming_synth_test.go protected_public_api_composition_test.go protected_public_api_contract_test.go protected_public_api_synth_test.go secret_rotation_synth_test.go; do
  if [[ ! -f "cdk-go/apptheorycdk/${handwritten_test}" ]]; then
    echo "update-cdk-generated: FAIL (missing handwritten cdk-go/apptheorycdk/${handwritten_test})" >&2
    exit 1
  fi
done

tmp_dir="$(mktemp -d)"
cleanup() {
  rm -rf "${tmp_dir}"
}
trap cleanup EXIT

# Keep the checked-in jsii tarball's bytes when jsii-pacmak regenerates the
# same content with a different deflate stream. npm gzips the reproducible tar
# with the host zlib, so Linux and macOS produce different bytes for identical
# content; the comparison below is content-based and the committed bytes stay
# canonical on every host.
mkdir -p "${tmp_dir}/jsii-reference"
if [[ -d "cdk-go/apptheorycdk/jsii" ]]; then
  find "cdk-go/apptheorycdk/jsii" -maxdepth 1 -type f -name '*.tgz' -exec cp {} "${tmp_dir}/jsii-reference/" \;
fi

ensure_cdk_runtime_deps_installed || exit $?
(cd cdk && npm run build >/dev/null)
(cd cdk && npx jsii-pacmak -t go --code-only -o "${tmp_dir}" --force-subdirectory false --force >/dev/null)

if [[ ! -d "${tmp_dir}/apptheorycdk" ]]; then
  echo "update-cdk-generated: FAIL (jsii-pacmak did not generate apptheorycdk/)" >&2
  exit 1
fi
if [[ ! -f "${tmp_dir}/apptheorycdk/go.mod" ]]; then
  echo "update-cdk-generated: FAIL (jsii-pacmak did not generate apptheorycdk/go.mod)" >&2
  exit 1
fi

generated_root="${tmp_dir}/apptheorycdk"
generated_module="$(awk '/^module[[:space:]]+/{print $2; exit}' "${generated_root}/go.mod")"
cdk_version="$(
  python3 - <<'PY'
import json
from pathlib import Path

data = json.loads(Path("cdk/package.json").read_text(encoding="utf-8"))
print(data.get("version", ""))
PY
)"
if [[ ! "${cdk_version}" =~ ^([0-9]+)\.[0-9]+\.[0-9]+(-rc(\.[0-9]+)?)?$ ]]; then
  echo "update-cdk-generated: FAIL (unsupported cdk/package.json version '${cdk_version}')" >&2
  exit 1
fi
cdk_major="${BASH_REMATCH[1]}"

legacy_module="github.com/theory-cloud/apptheory/cdk-go"
generated_module_base="${legacy_module}/apptheorycdk"
destination="cdk-go/apptheorycdk"

root_module="$(awk '/^module[[:space:]]+/{print $2; exit}' go.mod || true)"
if [[ "${root_module}" =~ ^github\.com/theory-cloud/apptheory/v([2-9][0-9]*)$ ]]; then
  go_module_major="${BASH_REMATCH[1]}"
elif [[ "${root_module}" == "github.com/theory-cloud/apptheory" ]]; then
  go_module_major=1
else
  echo "update-cdk-generated: FAIL (unsupported root Go module '${root_module}')" >&2
  exit 1
fi

if (( cdk_major == go_module_major )); then
  go_module_state="released-major"
elif (( cdk_major + 1 == go_module_major && cdk_major >= 2 )); then
  # Release Please owns the CDK package version. While staging prepares the
  # next semantic Go import path, normalize jsii's current-major output to the
  # already-migrated root module major.
  go_module_state="staged-next-major"
  python3 - "${generated_root}" "${generated_module_base}/v${cdk_major}" \
    "${generated_module_base}/v${go_module_major}" <<'PY'
import sys
from pathlib import Path

root = Path(sys.argv[1])
old = sys.argv[2].encode()
new = sys.argv[3].encode()
for path in root.rglob("*"):
    if not path.is_file() or (path.suffix != ".go" and path.name not in {"go.mod", "go.sum", "README.md"}):
        continue
    data = path.read_bytes()
    updated = data.replace(old, new)
    if updated != data:
        path.write_bytes(updated)
PY
  generated_module="$(awk '/^module[[:space:]]+/{print $2; exit}' "${generated_root}/go.mod")"
else
  echo \
    "update-cdk-generated: FAIL (CDK major ${cdk_major} is incompatible with Go module major ${go_module_major})" \
    >&2
  exit 1
fi

for handwritten_test in bindings_test.go generated_sync_test.go naming_synth_test.go protected_public_api_composition_test.go protected_public_api_contract_test.go protected_public_api_synth_test.go secret_rotation_synth_test.go; do
  cp "${destination}/${handwritten_test}" "${tmp_dir}/${handwritten_test}"
done

if [[ "${generated_module}" == "${generated_module_base}" ]]; then
  if (( cdk_major != 1 )); then
    echo "update-cdk-generated: FAIL (CDK ${cdk_version} generated unsuffixed module '${generated_module}')" >&2
    exit 1
  fi
  if [[ ! -f "cdk-go/go.mod" ]]; then
    echo "update-cdk-generated: FAIL (legacy jsii output requires cdk-go/go.mod)" >&2
    exit 1
  fi
  if [[ -f "${destination}/go.mod" ]]; then
    echo "update-cdk-generated: FAIL (legacy jsii output must not coexist with ${destination}/go.mod)" >&2
    exit 1
  fi

  rsync -a --delete \
    --exclude go.mod \
    --exclude go.sum \
    --exclude bindings_test.go \
    --exclude generated_sync_test.go \
    --exclude naming_synth_test.go \
    --exclude protected_public_api_composition_test.go \
    --exclude protected_public_api_contract_test.go \
    --exclude protected_public_api_synth_test.go \
    --exclude secret_rotation_synth_test.go \
    "${generated_root}/" \
    "${destination}/"
  module_root="cdk-go"
elif [[ "${generated_module}" =~ ^github\.com/theory-cloud/apptheory/cdk-go/apptheorycdk/v([2-9][0-9]*)$ ]]; then
  generated_major="${BASH_REMATCH[1]}"
  if (( generated_major != go_module_major )); then
    echo \
      "update-cdk-generated: FAIL (Go module major ${go_module_major} generated CDK module major ${generated_major})" \
      >&2
    exit 1
  fi
  expected_module="${generated_module_base}/v${generated_major}"
  if [[ "${generated_module}" != "${expected_module}" ]]; then
    echo "update-cdk-generated: FAIL (generated module '${generated_module}' != '${expected_module}')" >&2
    exit 1
  fi

  rsync -a --delete \
    --exclude bindings_test.go \
    --exclude generated_sync_test.go \
    --exclude naming_synth_test.go \
    --exclude protected_public_api_composition_test.go \
    --exclude protected_public_api_contract_test.go \
    --exclude protected_public_api_synth_test.go \
    --exclude secret_rotation_synth_test.go \
    "${generated_root}/" \
    "${destination}/"
  rm -f cdk-go/go.mod cdk-go/go.sum
  module_root="${destination}"
else
  echo "update-cdk-generated: FAIL (unsupported jsii Go module '${generated_module}')" >&2
  exit 1
fi

for handwritten_test in bindings_test.go generated_sync_test.go naming_synth_test.go protected_public_api_composition_test.go protected_public_api_contract_test.go protected_public_api_synth_test.go secret_rotation_synth_test.go; do
  if ! cmp -s "${tmp_dir}/${handwritten_test}" "${destination}/${handwritten_test}"; then
    echo "update-cdk-generated: FAIL (regeneration changed handwritten ${destination}/${handwritten_test})" >&2
    exit 1
  fi
done

python3 scripts/lib/canonicalize-jsii-tarballs.py "${destination}/jsii" "${tmp_dir}/jsii-reference"

find "${destination}" -type f -name '*.go' -print0 | xargs -0 gofmt -w

# jsii-pacmak emits the consumer floor (`go 1.26.0`) and nothing else, so without
# this the generated module would be the one module in this repository selecting
# a different toolchain from the root module. Pin it here rather than by hand: a
# hand edit to a generated file is drift by definition and the drift check
# refuses it. The pin is read from the root module's own `toolchain` line, so the
# Go pin is still declared in exactly one place.
toolchain_pin="$(awk '/^toolchain[[:space:]]+/{print $2; exit}' go.mod)"
if [[ -z "${toolchain_pin}" ]]; then
  echo "update-cdk-generated: FAIL (the root go.mod declares no toolchain pin to carry into ${module_root}/go.mod)" >&2
  exit 1
fi
python3 - "${module_root}/go.mod" "${toolchain_pin}" <<'PY'
import sys
from pathlib import Path

path = Path(sys.argv[1])
directive = "toolchain " + sys.argv[2]
lines = path.read_text(encoding="utf-8").split(chr(10))
if any(line.strip() == directive for line in lines):
    raise SystemExit(0)
index = next((i for i, line in enumerate(lines) if line.startswith("go ")), None)
if index is None:
    raise SystemExit("update-cdk-generated: FAIL (%s declares no go directive)" % (path,))
lines[index + 1:index + 1] = ["", directive]
path.write_text(chr(10).join(lines), encoding="utf-8")
PY

(cd "${module_root}" && go mod tidy >/dev/null)

echo "update-cdk-generated: PASS (${generated_module}; ${go_module_state})"
