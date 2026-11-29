#!/usr/bin/env bash
# Purpose: prove the release PR wrapper cannot report success for a run that
# neither created nor refreshed the release PR, and still passes every
# legitimate path.
#
# scripts/run-release-please-pr.sh used to fall back to *any* open draft release
# PR when release-please exited non-zero, so a terminal failure (a persistent 5xx
# on the history walk, a 404/422 configuration error) exited 0 whenever an older
# release PR happened to be open — and the lane went green without refreshing it.
#
# This test never touches GitHub. It runs the real wrapper against a stub
# launcher and a fake `gh`, so it proves the wrapper's own decision:
#
#   * a failed run with an untouched older draft PR fails the lane, and the
#     release-please status is propagated;
#   * a failed run that created the PR, or advanced its head, passes;
#   * a successful run with an unchanged (already up to date) PR passes.

set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

failures=0
fail() {
  echo "release-please-pr-lane: FAIL ($1)" >&2
  failures=$((failures + 1))
}

root="$(mktemp -d "${TMPDIR:-/tmp}/apptheory-release-pr-lane.XXXXXX")"
cleanup() {
  rm -rf -- "${root}"
}
trap cleanup EXIT

mkdir -p "${root}/repo/scripts" "${root}/bin"

# The wrapper under test is the tracked one, copied so the fake launcher can sit
# beside it without changing the repository.
cp scripts/run-release-please-pr.sh "${root}/repo/scripts/run-release-please-pr.sh"

# Stub launcher: applies the scenario's write to the fake PR state, then exits
# with the scenario's status. It also asserts the wrapper still passes the
# environment-only interface through.
cat > "${root}/repo/scripts/invoke-release-please-pr.sh" <<'STUB_LAUNCHER'
#!/usr/bin/env bash
set -euo pipefail

[[ -n "${RELEASE_PLEASE_TOKEN:-}" ]] || { echo "stub-launcher: FAIL (missing token)" >&2; exit 64; }
[[ -n "${RELEASE_PLEASE_TARGET_BRANCH:-}" ]] || { echo "stub-launcher: FAIL (missing target branch)" >&2; exit 64; }
[[ -n "${RELEASE_PLEASE_CONFIG_FILE:-}" ]] || { echo "stub-launcher: FAIL (missing config file)" >&2; exit 64; }
[[ -n "${RELEASE_PLEASE_MANIFEST_FILE:-}" ]] || { echo "stub-launcher: FAIL (missing manifest file)" >&2; exit 64; }

python3 - "${FAKE_GH_STATE}" "${FAKE_LANE_WRITE:-none}" <<'PY'
import json
import sys

state_path, write = sys.argv[1], sys.argv[2]
with open(state_path) as handle:
    state = json.load(handle)

if write == "create":
    state["prs"].append(
        {
            "number": 900,
            "isDraft": True,
            "baseRefName": "premain",
            "headRefName": "release-please--branches--premain",
            "state": "OPEN",
            "headRefOid": "created0000000000000000000000000000000001",
            "updatedAt": "2026-11-29T15:00:00Z",
        }
    )
elif write == "refresh":
    for pull in state["prs"]:
        pull["headRefOid"] = "refreshed00000000000000000000000000000002"
        pull["updatedAt"] = "2026-11-29T15:05:00Z"
elif write == "touch":
    # Metadata only: the release branch did not move, so the PR was not refreshed.
    for pull in state["prs"]:
        pull["updatedAt"] = "2026-11-29T15:06:00Z"
elif write != "none":
    raise SystemExit(f"stub-launcher: unknown write {write!r}")

with open(state_path, "w") as handle:
    json.dump(state, handle)
PY

exit "${FAKE_LANE_EXIT:-0}"
STUB_LAUNCHER

# Fake `gh`: a single open release PR in a JSON state file. Only the commands the
# wrapper issues are implemented, and an unimplemented shape is a hard error so a
# wrapper change cannot silently pass this test.
cat > "${root}/bin/gh" <<'FAKE_GH'
#!/usr/bin/env python3
import json
import os
import sys

state_path = os.environ["FAKE_GH_STATE"]


def load():
    with open(state_path) as handle:
        return json.load(handle)


def save(state):
    with open(state_path, "w") as handle:
        json.dump(state, handle)


def die(message):
    sys.stderr.write(f"fake-gh: FAIL ({message})\n")
    raise SystemExit(70)


argv = sys.argv[1:]
if len(argv) < 2 or argv[0] != "pr":
    die(f"unsupported command {' '.join(argv)}")

if argv[1] == "list":
    state = load()
    fields = ["number", "isDraft", "baseRefName", "headRefName", "state"]
    jq = None
    index = 2
    while index < len(argv):
        if argv[index] == "--json":
            fields = [name for name in argv[index + 1].split(",") if name]
            index += 2
        elif argv[index] == "--jq":
            jq = argv[index + 1]
            index += 2
        else:
            index += 1
    if jq not in (None, ".[0] // empty"):
        die(f"unsupported --jq {jq!r} for pr list")
    if not state["prs"]:
        raise SystemExit(0)
    first = state["prs"][0]
    print(json.dumps({name: first.get(name) for name in fields}, separators=(",", ":")))
    raise SystemExit(0)

if argv[1] == "view":
    number = int(argv[2])
    state = load()
    fields = None
    jq = None
    index = 3
    while index < len(argv):
        if argv[index] == "--json":
            fields = [name for name in argv[index + 1].split(",") if name]
            index += 2
        elif argv[index] == "--jq":
            jq = argv[index + 1]
            index += 2
        else:
            index += 1
    if not fields:
        die("pr view requires --json")
    for pull in state["prs"]:
        if pull["number"] == number:
            if pull.get("headReadable") is False and "headRefOid" in fields:
                sys.stderr.write("fake-gh: release branch head unavailable\n")
                raise SystemExit(1)
            for field in fields:
                if field not in pull:
                    die(f"unknown field {field!r}")
            if jq is not None:
                if not (jq.startswith(".") and "." not in jq[1:]):
                    die(f"unsupported --jq {jq!r} for pr view")
                value = pull[jq[1:]]
                if isinstance(value, bool):
                    print("true" if value else "false")
                else:
                    print("null" if value is None else value)
            else:
                print(json.dumps({name: pull.get(name) for name in fields}, separators=(",", ":")))
            raise SystemExit(0)
    sys.stderr.write(f"fake-gh: no pull request #{number}\n")
    raise SystemExit(1)

if argv[1] == "ready":
    number = int(argv[2])
    state = load()
    for pull in state["prs"]:
        if pull["number"] == number:
            pull["isDraft"] = "--undo" in argv
            save(state)
            raise SystemExit(0)
    die(f"no pull request #{number}")

die(f"unsupported command {' '.join(argv)}")
FAKE_GH

chmod +x "${root}/bin/gh"
chmod +x "${root}/repo/scripts/run-release-please-pr.sh"

write_state() {
  python3 - "$@" <<'PY'
import json
import sys

state_path, scenario = sys.argv[1], sys.argv[2]
pull = {
    "number": 77,
    "isDraft": True,
    "baseRefName": "premain",
    "headRefName": "release-please--branches--premain",
    "state": "OPEN",
    "headRefOid": "older000000000000000000000000000000000000",
    "updatedAt": "2026-11-29T09:00:00Z",
}
if scenario == "unreadable-head":
    pull["headReadable"] = False
state = {"prs": [] if scenario == "no-pr" else [pull]}
with open(state_path, "w") as handle:
    json.dump(state, handle)
PY
}

run_case() {
  local scenario="$1"
  local exit_code="$2"
  local write="$3"

  write_state "${root}/state.json" "${scenario}"
  RUN_OUTPUT="$(
    cd "${root}/repo" &&
      PATH="${root}/bin:${PATH}" \
        RELEASE_PLEASE_TOKEN="sentinel-release-lane-token" \
        GITHUB_REPOSITORY="theory-cloud/AppTheory" \
        FAKE_GH_STATE="${root}/state.json" \
        FAKE_LANE_EXIT="${exit_code}" \
        FAKE_LANE_WRITE="${write}" \
        bash scripts/run-release-please-pr.sh \
          --target-branch premain \
          --config-file release-please-config.premain.json \
          --manifest-file .release-please-manifest.premain.json 2>&1
  )" && RUN_STATUS=0 || RUN_STATUS=$?
}

# 1. The defect: a failed run must not borrow an older, untouched release PR.
run_case "pr" 1 "none"
if [[ "${RUN_STATUS}" -eq 0 ]]; then
  fail "a failed release-please run exited 0 because an older release PR was open
${RUN_OUTPUT}"
fi
if [[ "${RUN_STATUS}" -ne 1 ]]; then
  fail "a failed release-please run must propagate its status, saw ${RUN_STATUS}
${RUN_OUTPUT}"
fi
if [[ "${RUN_OUTPUT}" != *"neither created nor refreshed"* ]]; then
  fail "a failed run with an untouched release PR must say why it failed
${RUN_OUTPUT}"
fi

# 2. The same failure with a configuration status (404/422 class) is still fatal
#    when an older release PR is open.
run_case "pr" 3 "none"
if [[ "${RUN_STATUS}" -ne 3 ]]; then
  fail "a failed release-please run must propagate status 3, saw ${RUN_STATUS}
${RUN_OUTPUT}"
fi

# 3. Metadata-only churn on the old PR is not a refresh: the release branch did
#    not move, so this run still proves nothing.
run_case "pr" 1 "touch"
if [[ "${RUN_STATUS}" -eq 0 ]]; then
  fail "an updated-at-only change was accepted as a refresh
${RUN_OUTPUT}"
fi

# 3b. When the pre-run head cannot be read, the lane fails closed rather than
#     inventing a refresh it cannot prove.
run_case "unreadable-head" 1 "refresh"
if [[ "${RUN_STATUS}" -eq 0 ]]; then
  fail "an unprovable refresh was accepted when the prior head was unreadable
${RUN_OUTPUT}"
fi

# 4. A failed run that created the release PR is a legitimate success.
run_case "no-pr" 1 "create"
if [[ "${RUN_STATUS}" -ne 0 ]]; then
  fail "a failed run that created the release PR must pass, saw ${RUN_STATUS}
${RUN_OUTPUT}"
fi
if [[ "${RUN_OUTPUT}" != *"created open draft premain release PR #900"* ]]; then
  fail "a created release PR must be reported as created
${RUN_OUTPUT}"
fi

# 5. A failed run that advanced the release branch is a legitimate refresh.
run_case "pr" 1 "refresh"
if [[ "${RUN_STATUS}" -ne 0 ]]; then
  fail "a failed run that refreshed the release PR must pass, saw ${RUN_STATUS}
${RUN_OUTPUT}"
fi
if [[ "${RUN_OUTPUT}" != *"refreshed open draft premain release PR #77"* ]]; then
  fail "a refreshed release PR must be reported as refreshed
${RUN_OUTPUT}"
fi

# 6. The legitimate "PR already up to date" path survives: a successful run with
#    an unchanged release PR passes.
run_case "pr" 0 "none"
if [[ "${RUN_STATUS}" -ne 0 ]]; then
  fail "a successful run with an up-to-date release PR must pass, saw ${RUN_STATUS}
${RUN_OUTPUT}"
fi

# 7. A failure with no release PR at all still fails, on the original path.
run_case "no-pr" 1 "none"
if [[ "${RUN_STATUS}" -eq 0 ]]; then
  fail "a failed run with no release PR exited 0
${RUN_OUTPUT}"
fi

# 8. A successful run with no release PR needed passes.
run_case "no-pr" 0 "none"
if [[ "${RUN_STATUS}" -ne 0 ]]; then
  fail "a successful run with no release PR needed must pass, saw ${RUN_STATUS}
${RUN_OUTPUT}"
fi

if [[ "${failures}" -ne 0 ]]; then
  exit 1
fi
echo "release-please-pr-lane: PASS"
