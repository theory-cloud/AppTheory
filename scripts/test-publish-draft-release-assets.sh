#!/usr/bin/env bash
# Purpose: control the release publisher against a stubbed GitHub.
#
# Every assertion here is a property the retired machinery used to protect, moved
# to where it can be executed. The publisher is small on purpose, but "small" is
# not "trusted": a publish path is the one part of a release that cannot be
# undone, so each refusal below is a case rather than a comment.
#
# Cases:
#   1. the draft is filled, byte-verified while still a draft, and published
#   2. no GH_TOKEN is a refusal, not a silent half-publish
#   3. an already-published release is a named dead end (published-damaged)
#   4. a draft targeting another commit is refused before an upload
#   5. tampered upload bytes are refused while the release is still a draft
#   6. a build missing one expected asset is refused before an upload
#   7. an unexpected asset on the release is refused before publication
#   8. a transient upload answer is retried and completes
#   9. a non-transient upload answer is not retried
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
repo_root="$(cd "${script_dir}/.." && pwd -P)"
publisher="${repo_root}/scripts/publish-draft-release-assets.sh"
stub_gh="${repo_root}/scripts/fixtures/release-rehearsal/stub-gh"

holder="$(mktemp -d "${TMPDIR:-/tmp}/release-publish-control.XXXXXX")"
cleanup_holder() { rm -rf "${holder}"; }
trap cleanup_holder EXIT

failures=0
report_pass() { printf 'release-publish-control: PASS (%s)\n' "$1"; }
report_fail() {
  printf 'release-publish-control: FAIL (%s)\n' "$1" >&2
  failures=$(( failures + 1 ))
}

[[ -x "${publisher}" ]] || { echo "release-publish-control: FAIL (missing ${publisher})" >&2; exit 1; }
[[ -f "${stub_gh}" ]] || { echo "release-publish-control: FAIL (missing ${stub_gh})" >&2; exit 1; }
chmod +x "${stub_gh}"

tag="v7.10.0-rc"

# --- the fixture: a git repo standing on the commit the draft targets --------
setup_case() { # <case name> -> sets CASE, TARGET, DIST, STATE
  # Case overrides are per case. Without this reset a later case inherits an
  # earlier case's published/draft shape and every assertion after it tests the
  # wrong fixture.
  CASE_DRAFT=true
  CASE_TARGET=""
  CASE="${holder}/$1"
  mkdir -p "${CASE}/repo"
  (
    cd "${CASE}/repo"
    git init -q -b main
    git config user.email fixture@example.invalid
    git config user.name fixture
    printf '7.10.0-rc\n' > VERSION
    printf 'fixture\n' > tracked.txt
    git add VERSION tracked.txt
    git commit -q -m "fixture release commit"
  )
  TARGET="$(git -C "${CASE}/repo" rev-parse HEAD)"
  DIST="${CASE}/repo/dist"
  mkdir -p "${DIST}"
  printf 'ts sdk\n' > "${DIST}/theory-cloud-apptheory-7.10.0rc0.tgz"
  printf 'cdk ts\n' > "${DIST}/theory-cloud-apptheory-cdk-7.10.0rc0.tgz"
  printf 'py sdist\n' > "${DIST}/apptheory-7.10.0rc0.tar.gz"
  printf 'cdk py sdist\n' > "${DIST}/apptheory-cdk-7.10.0rc0.tar.gz"
  printf 'py wheel\n' > "${DIST}/apptheory-7.10.0rc0-py3-none-any.whl"
  printf 'cdk py wheel\n' > "${DIST}/apptheory_cdk-7.10.0rc0-py3-none-any.whl"
  printf 'sums\n' > "${DIST}/SHA256SUMS.txt"
  STATE="${CASE}/state.json"
  write_release_state
}

write_release_state() { # uses TARGET; optional DRAFT/PUBLISHED via CASE_STATE
  local draft="${CASE_DRAFT:-true}"
  local target="${CASE_TARGET:-${TARGET}}"
  RELEASE_STATE="${STATE}" DRAFT="${draft}" TARGET="${target}" TAG="${tag}" python3 - <<'PY'
import json
import os

state = {
    "releases": {
        os.environ["TAG"]: {
            "tagName": os.environ["TAG"],
            "isDraft": os.environ["DRAFT"] == "true",
            "isPrerelease": True,
            "targetCommitish": os.environ["TARGET"],
            "url": "https://example.invalid/releases/1",
            "assets": {},
        }
    }
}
open(os.environ["RELEASE_STATE"], "w", encoding="utf-8").write(json.dumps(state, indent=2))
PY
}

run_publisher() { # extra env as args: KEY=VALUE...
  local -a envs=(
    "PATH=${CASE}/bin:${PATH}"
    "STUB_GH_STATE=${STATE}"
    "GH_BIN=${CASE}/bin/gh"
    "GH_TOKEN=fixture-token"
    "GITHUB_REPOSITORY=theory-cloud/AppTheory"
    "RELEASE_COMMIT=${TARGET}"
  )
  local pair
  for pair in "$@"; do envs+=( "${pair}" ); done
  ( cd "${CASE}/repo" && env "${envs[@]}" bash "${publisher}" "${tag}" dist )
}

install_stub() {
  mkdir -p "${CASE}/bin"
  cp "${stub_gh}" "${CASE}/bin/gh"
  chmod +x "${CASE}/bin/gh"
}

published_state() { # prints true/false
  STATE="${STATE}" TAG="${tag}" python3 - <<'PY'
import json
import os

state = json.load(open(os.environ["STATE"], encoding="utf-8"))
print("true" if state["releases"][os.environ["TAG"]]["isDraft"] is False else "false")
PY
}

# --- 1. the draft is filled, byte-verified, and published -------------------
setup_case happy
install_stub
if output="$(run_publisher 2>&1)"; then
  if [[ "${output}" == *"draft carries exactly this run's build, byte for byte"* ]] &&
    [[ "${output}" == *"is published with exactly this run's 7-asset build"* ]] &&
    [[ "$(published_state)" == "true" ]]; then
    report_pass "the draft is filled, byte-verified while still a draft, and published"
  else
    report_fail "the happy path published but did not prove bytes before publication: ${output}"
  fi
else
  report_fail "the happy path failed: ${output}"
fi

# --- 2. no token is a refusal ----------------------------------------------
setup_case no-token
install_stub
if output="$(run_publisher GH_TOKEN= GITHUB_TOKEN= 2>&1)"; then
  report_fail "a publish with no GH_TOKEN succeeded"
elif [[ "${output}" == *"no GH_TOKEN"* ]] && [[ "$(published_state)" == "false" ]]; then
  report_pass "a publish with no GH_TOKEN is refused and publishes nothing"
else
  report_fail "a publish with no GH_TOKEN failed for another reason: ${output}"
fi

# --- 3. already published is a named dead end ------------------------------
setup_case published
CASE_DRAFT=false
install_stub
write_release_state
if output="$(run_publisher 2>&1)"; then
  report_fail "a publish to an already-published release succeeded"
elif [[ "${output}" == *"state=published-damaged"* ]] && [[ "${output}" == *"recover forward"* ]]; then
  report_pass "an already-published release is refused as published-damaged, naming the recovery"
else
  report_fail "an already-published release was refused for another reason: ${output}"
fi

# --- 4. a draft targeting another commit ------------------------------------
setup_case wrong-target
CASE_TARGET="0123456789abcdef0123456789abcdef01234567"
install_stub
if git -C "${holder}/wrong-target/repo" cat-file -e "${CASE_TARGET}^{commit}" 2>/dev/null; then
  report_fail "fixture error: the wrong-target commit exists"
fi
# Give the stub a resolvable commit that is not this run's: the parent of HEAD
# does not exist (one commit), so the target is a real other commit in a second
# repo. Simplest honest fixture: point at a commit object we create here.
git -C "${holder}/wrong-target/repo" commit -q --allow-empty -m "another commit"
OTHER="$(git -C "${holder}/wrong-target/repo" rev-parse HEAD)"
git -C "${holder}/wrong-target/repo" reset -q --hard HEAD~1
CASE_TARGET="${OTHER}"
write_release_state
if output="$(run_publisher 2>&1)"; then
  report_fail "a publish to a draft targeting another commit succeeded"
elif [[ "${output}" == *"refusing to upload another commit's bytes"* ]]; then
  report_pass "a draft targeting another commit is refused before any upload"
else
  report_fail "a wrong-target draft was refused for another reason: ${output}"
fi

# --- 5. tampered upload bytes are refused while still a draft --------------
setup_case tampered
install_stub
if output="$(run_publisher STUB_GH_UPLOAD_CORRUPT=1 2>&1)"; then
  report_fail "a publish of tampered bytes succeeded"
elif [[ "${output}" == *"does not match the build"* ]] && [[ "${output}" == *"still a draft"* ]] &&
  [[ "$(published_state)" == "false" ]]; then
  report_pass "tampered upload bytes are refused, and the release is left as a draft"
else
  report_fail "tampered bytes were not refused as required: ${output}"
fi

# --- 6. a build missing one expected asset ---------------------------------
setup_case missing-asset
install_stub
rm -f "${DIST}/apptheory_cdk-7.10.0rc0-py3-none-any.whl"
if output="$(run_publisher 2>&1)"; then
  report_fail "a publish of an incomplete build succeeded"
elif [[ "${output}" == *"expecting 2"* ]] && [[ "${output}" == *"the release set is a contract"* ]]; then
  report_pass "a build missing one expected asset is refused before any upload"
else
  report_fail "an incomplete build was refused for another reason: ${output}"
fi

# --- 7. an unexpected asset on the release ---------------------------------
setup_case extra-asset
install_stub
if output="$(run_publisher STUB_GH_EXTRA_ASSET=unexpected-extra.tgz 2>&1)"; then
  report_fail "a publish carrying an unexpected asset succeeded"
elif [[ "${output}" == *"unexpected uploaded asset unexpected-extra.tgz"* ]] &&
  [[ "$(published_state)" == "false" ]]; then
  report_pass "an unexpected asset on the release is refused before publication"
else
  report_fail "an unexpected asset was refused for another reason: ${output}"
fi

# --- 8. a transient upload answer is retried -------------------------------
setup_case transient
install_stub
if output="$(run_publisher \
  STUB_GH_UPLOAD_FAIL_NAME=apptheory-7.10.0rc0-py3-none-any.whl \
  STUB_GH_UPLOAD_FAIL_TIMES=1 \
  STUB_GH_UPLOAD_FAIL='release not found' 2>&1)"; then
  [[ "$(published_state)" == "true" ]] &&
    report_pass "a transient 'release not found' upload answer is retried and the release still publishes"
else
  report_fail "a transient upload answer was not retried: ${output}"
fi

# --- 9. a non-transient upload answer is not retried -----------------------
setup_case non-transient
install_stub
started="$(date +%s)"
if output="$(run_publisher \
  STUB_GH_UPLOAD_FAIL_NAME=apptheory-7.10.0rc0-py3-none-any.whl \
  STUB_GH_UPLOAD_FAIL_TIMES=99 \
  STUB_GH_UPLOAD_FAIL='HTTP 422: Validation Failed' 2>&1)"; then
  report_fail "a publish that hit a non-transient refusal succeeded"
elif [[ "${output}" == *"was refused (not transient)"* ]]; then
  elapsed=$(( $(date +%s) - started ))
  if (( elapsed < 4 )); then
    report_pass "a non-transient upload answer is refused without a retry delay (${elapsed}s)"
  else
    report_fail "a non-transient upload answer took ${elapsed}s, so it was retried"
  fi
else
  report_fail "a non-transient upload answer was not reported as such: ${output}"
fi

if (( failures != 0 )); then
  echo "release-publish-control: FAIL (${failures} case(s))" >&2
  exit 1
fi
echo "release-publish-control: PASS"
