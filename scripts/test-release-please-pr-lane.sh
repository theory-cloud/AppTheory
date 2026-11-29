#!/usr/bin/env bash
# Purpose: prove the release PR wrapper cannot report success for a run that
# neither completed its release PR write nor proved it created the PR, and still
# passes every legitimate path.
#
# scripts/run-release-please-pr.sh has failed this twice.
#
#   1. It fell back to *any* open draft release PR when release-please exited
#      non-zero, so a terminal failure (a persistent 5xx on the history walk, a
#      404/422 configuration error) exited 0 whenever an older release PR
#      happened to be open — the lane went green without refreshing it.
#   2. The first repair kept two seams open. The pre-run `gh pr list` read
#      swallowed its own failure (`|| true`), so "the list could not be read"
#      became "there is no release PR", and a failed run claimed it had created a
#      draft that was already open. It also credited a moved release branch head
#      as a completed refresh, but release-please pushes the branch before it
#      rewrites the PR title and body, so a run that dies in between leaves the
#      release PR stale behind a green lane.
#
# The rule now: a non-zero release-please exit fails the lane, always. The wrapper
# has no positive evidence that a failed run completed the PR write — the title
# and body are rewritten last — so it does not credit one. A re-run is the
# recovery. A successful run passes and reports what it achieved: created,
# refreshed, already up to date, or no release PR needed.
#
# This test never touches GitHub. It runs the real wrapper against a stub
# launcher and a fake `gh`, so it proves the wrapper's own decision.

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
#
# The writes model what the pinned release-please actually does, in order:
# `branch` pushes the release branch (the head moves) and then fails before
# rewriting the pull request, so `updatedAt` and the metadata stay untouched;
# `refresh` is the same push with the pull request write completed.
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
elif write == "branch":
    # The branch push landed; the pull request write did not.
    for pull in state["prs"]:
        pull["headRefOid"] = "pushed000000000000000000000000000000000003"
elif write == "refresh":
    for pull in state["prs"]:
        pull["headRefOid"] = "refreshed00000000000000000000000000000002"
        pull["updatedAt"] = "2026-11-29T15:05:00Z"
elif write == "touch":
    # Metadata only: the release branch did not move.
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
# wrapper change cannot silently pass this test. `listFailures` fails that many
# `pr list` calls, which is how a transient read failure is modelled.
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
    if state.get("listFailures", 0) > 0:
        state["listFailures"] = state["listFailures"] - 1
        save(state)
        sys.stderr.write("fake-gh: HTTP 502: Bad Gateway (https://api.github.com/graphql)\n")
        raise SystemExit(1)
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
state = {"prs": [] if scenario.startswith("no-pr") else [pull], "listFailures": 0}
if scenario == "unreadable-head":
    pull["headReadable"] = False
if scenario == "unlistable-pre-run":
    state["listFailures"] = 1
if scenario == "unlistable-pre-run-no-pr":
    state["prs"] = []
    state["listFailures"] = 1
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

# --- A failed run fails the lane -------------------------------------------------

# 1. The original defect: a failed run must not borrow an older, untouched
#    release PR.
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

# 4. SAN-ATRP504-02 case b. release-please pushes the release branch and *then*
#    rewrites the pull request, so a run that dies in between leaves the head
#    moved and the title/body stale. A moved head is half a refresh, and half a
#    refresh is not evidence that this run completed the PR write: the lane must
#    fail instead of crediting it.
run_case "pr" 1 "branch"
if [[ "${RUN_STATUS}" -eq 0 ]]; then
  fail "a run that pushed the release branch but never wrote the pull request was credited as a refresh
${RUN_OUTPUT}"
fi
if [[ "${RUN_STATUS}" -ne 1 ]]; then
  fail "a branch-push-only failure must propagate its status, saw ${RUN_STATUS}
${RUN_OUTPUT}"
fi

# 5. A failed run that created the release PR is not a success either: the rule
#    does not depend on what the wrapper can see afterwards.
run_case "no-pr" 1 "create"
if [[ "${RUN_STATUS}" -eq 0 ]]; then
  fail "a failed run that created the release PR exited 0; a failed run is never credited
${RUN_OUTPUT}"
fi
if [[ "${RUN_OUTPUT}" == *"created open draft premain release PR #900"* ]]; then
  fail "a failed run claimed it created the release PR
${RUN_OUTPUT}"
fi

# 6. The same for a moved head with a completed pull request write.
run_case "pr" 1 "refresh"
if [[ "${RUN_STATUS}" -eq 0 ]]; then
  fail "a failed run that refreshed the release PR exited 0; the wrapper cannot prove the write landed
${RUN_OUTPUT}"
fi

# 7. SAN-ATRP504-02 case a. The pre-run `gh pr list` read can fail on its own. It
#    must not look like "no release PR": a failed run below an unreadable
#    baseline used to claim it created the draft that was already open.
run_case "unlistable-pre-run" 1 "none"
if [[ "${RUN_STATUS}" -eq 0 ]]; then
  fail "a failed run under an unreadable pre-run listing exited 0 and claimed creation
${RUN_OUTPUT}"
fi
if [[ "${RUN_STATUS}" -ne 1 ]]; then
  fail "a failed run under an unreadable pre-run listing must propagate status 1, saw ${RUN_STATUS}
${RUN_OUTPUT}"
fi
if [[ "${RUN_OUTPUT}" != *"could not be read"* ]]; then
  fail "the lane must say that the pre-run release PR listing was unreadable
${RUN_OUTPUT}"
fi
if [[ "${RUN_OUTPUT}" == *"created open draft premain release PR"* ]]; then
  fail "an unreadable pre-run listing was reported as a created release PR
${RUN_OUTPUT}"
fi

# 8. The same read failure with no release PR open at all is still fatal.
run_case "unlistable-pre-run-no-pr" 2 "none"
if [[ "${RUN_STATUS}" -ne 2 ]]; then
  fail "a failed run under an unreadable pre-run listing and no open PR must propagate status 2, saw ${RUN_STATUS}
${RUN_OUTPUT}"
fi

# 9. A failed run with no release PR at all still fails, on the original path.
run_case "no-pr" 1 "none"
if [[ "${RUN_STATUS}" -eq 0 ]]; then
  fail "a failed run with no release PR exited 0
${RUN_OUTPUT}"
fi

# 10. An unreadable release branch head does not rescue a failed run either.
run_case "unreadable-head" 1 "refresh"
if [[ "${RUN_STATUS}" -eq 0 ]]; then
  fail "a failed run passed while the release branch head was unreadable
${RUN_OUTPUT}"
fi

# --- A successful run passes and reports what it achieved ------------------------

# 11. A successful run with no release PR needed passes.
run_case "no-pr" 0 "none"
if [[ "${RUN_STATUS}" -ne 0 ]]; then
  fail "a successful run with no release PR needed must pass, saw ${RUN_STATUS}
${RUN_OUTPUT}"
fi
if [[ "${RUN_OUTPUT}" != *"no release PR needed for premain"* ]]; then
  fail "a completed run with no release PR must say so
${RUN_OUTPUT}"
fi

# 12. A successful run with an unchanged (already up to date) release PR passes.
run_case "pr" 0 "none"
if [[ "${RUN_STATUS}" -ne 0 ]]; then
  fail "a successful run with an up-to-date release PR must pass, saw ${RUN_STATUS}
${RUN_OUTPUT}"
fi
if [[ "${RUN_OUTPUT}" != *"already up to date"* ]]; then
  fail "an up-to-date release PR must be reported as up to date
${RUN_OUTPUT}"
fi

# 13. A successful run that created the release PR passes and says so.
run_case "no-pr" 0 "create"
if [[ "${RUN_STATUS}" -ne 0 ]]; then
  fail "a successful run that created the release PR must pass, saw ${RUN_STATUS}
${RUN_OUTPUT}"
fi
if [[ "${RUN_OUTPUT}" != *"created open draft premain release PR #900"* ]]; then
  fail "a created release PR must be reported as created
${RUN_OUTPUT}"
fi

# 14. A successful run that refreshed the release PR passes and says so.
run_case "pr" 0 "refresh"
if [[ "${RUN_STATUS}" -ne 0 ]]; then
  fail "a successful run that refreshed the release PR must pass, saw ${RUN_STATUS}
${RUN_OUTPUT}"
fi
if [[ "${RUN_OUTPUT}" != *"refreshed open draft premain release PR #77"* ]]; then
  fail "a refreshed release PR must be reported as refreshed
${RUN_OUTPUT}"
fi

# 15. A successful run whose release branch head cannot be read still passes —
#     release-please completed — but it makes no created/refreshed claim.
run_case "unreadable-head" 0 "none"
if [[ "${RUN_STATUS}" -ne 0 ]]; then
  fail "a successful run must pass even when the release branch head is unreadable, saw ${RUN_STATUS}
${RUN_OUTPUT}"
fi
if [[ "${RUN_OUTPUT}" == *"refreshed open draft premain release PR"* || "${RUN_OUTPUT}" == *"created open draft premain release PR"* ]]; then
  fail "a successful run claimed a created/refreshed release PR it could not prove
${RUN_OUTPUT}"
fi

# 16. A successful run above an unreadable pre-run listing passes, and claims
#     nothing about creating or refreshing the PR.
run_case "unlistable-pre-run" 0 "none"
if [[ "${RUN_STATUS}" -ne 0 ]]; then
  fail "a successful run must pass even when the pre-run listing failed, saw ${RUN_STATUS}
${RUN_OUTPUT}"
fi
if [[ "${RUN_OUTPUT}" == *"created open draft premain release PR"* ]]; then
  fail "an unreadable pre-run listing was reported as a created release PR
${RUN_OUTPUT}"
fi

if [[ "${failures}" -ne 0 ]]; then
  exit 1
fi
echo "release-please-pr-lane: PASS"
