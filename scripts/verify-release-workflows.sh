#!/usr/bin/env bash
# Purpose: verify GitHub release workflows preserve the immutable release contract.
#
# Env:
#   RELEASE_WORKFLOWS_ROOT     Verify this absolute path instead of this
#                              checkout. It is the seam the control
#                              `scripts/test-verify-release-workflows.sh` uses, so
#                              the assertion below is proven to refuse a lane that
#                              reintroduces the defect - by running this same
#                              program against a tree whose lane carries it.
#   RELEASE_WORKFLOWS_SKIP_SUBTESTS=1
#                              Skip the delegated self-tests. They are the same in
#                              every tree and much slower than the assertions, and
#                              the control asserts the assertions.
set -euo pipefail

script_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
root="${RELEASE_WORKFLOWS_ROOT:-${script_root}}"
case "${root}" in
  /*) ;;
  *)
    echo "release-workflows: FAIL (RELEASE_WORKFLOWS_ROOT must be an absolute path, got [${root}])" >&2
    exit 2
    ;;
esac
if [[ ! -d "${root}" ]]; then
  echo "release-workflows: FAIL (RELEASE_WORKFLOWS_ROOT is not a directory: ${root})" >&2
  exit 2
fi
cd "${root}"

python3 - <<'PY'
import json
import os
import subprocess
import re
from pathlib import Path


def read_text(path) -> str:
    return Path(path).read_text(encoding="utf-8")


def require_contains(path: str, needle: str, description: str) -> None:
    text = read_text(path)
    if needle not in text:
        raise SystemExit(f"release-workflows: FAIL ({description}; missing {needle!r} in {path})")


def require_not_contains(path: str, needle: str, description: str) -> None:
    text = read_text(path)
    if needle in text:
        raise SystemExit(f"release-workflows: FAIL ({description}; unexpected {needle!r} in {path})")


def require_order(path: str, first: str, second: str, description: str) -> None:
    text = read_text(path)
    first_index = text.find(first)
    second_index = text.find(second)
    if first_index == -1:
        raise SystemExit(f"release-workflows: FAIL ({description}; missing {first!r} in {path})")
    if second_index == -1:
        raise SystemExit(f"release-workflows: FAIL ({description}; missing {second!r} in {path})")
    if first_index >= second_index:
        raise SystemExit(
            f"release-workflows: FAIL ({description}; {first!r} must appear before {second!r} in {path})"
        )


def require_order_after(path: str, anchor: str, first: str, second: str, description: str) -> None:
    text = read_text(path)
    anchor_index = text.find(anchor)
    if anchor_index == -1:
        raise SystemExit(f"release-workflows: FAIL ({description}; missing anchor {anchor!r} in {path})")
    first_index = text.find(first, anchor_index)
    second_index = text.find(second, first_index if first_index != -1 else anchor_index)
    if first_index == -1:
        raise SystemExit(f"release-workflows: FAIL ({description}; missing {first!r} after {anchor!r} in {path})")
    if second_index == -1:
        raise SystemExit(f"release-workflows: FAIL ({description}; missing {second!r} after {first!r} in {path})")
    if first_index >= second_index:
        raise SystemExit(
            f"release-workflows: FAIL ({description}; {first!r} must appear before {second!r} after {anchor!r} in {path})"
        )


def require_step_contains(path: str, step_name: str, needle: str, description: str) -> None:
    text = read_text(path)
    marker = f"      - name: {step_name}\n"
    start_index = text.find(marker)
    if start_index == -1:
        raise SystemExit(f"release-workflows: FAIL ({description}; missing step {step_name!r} in {path})")
    next_step_index = text.find("\n      - ", start_index + len(marker))
    block = text[start_index : next_step_index if next_step_index != -1 else len(text)]
    if needle not in block:
        raise SystemExit(
            f"release-workflows: FAIL ({description}; missing {needle!r} in {step_name!r} step in {path})"
        )


def require_job_contains(path: str, job_name: str, needle: str, description: str) -> None:
    text = read_text(path)
    match = re.search(
        rf"(?ms)^  {re.escape(job_name)}:\n(?P<block>.*?)(?=^  [A-Za-z0-9_-]+:\n|\Z)",
        text,
    )
    if not match:
        raise SystemExit(f"release-workflows: FAIL ({description}; missing job {job_name!r} in {path})")
    if needle not in match.group("block"):
        raise SystemExit(
            f"release-workflows: FAIL ({description}; missing {needle!r} in {job_name!r} job in {path})"
        )


def require_job_not_contains(path: str, job_name: str, needle: str, description: str) -> None:
    text = read_text(path)
    match = re.search(
        rf"(?ms)^  {re.escape(job_name)}:\n(?P<block>.*?)(?=^  [A-Za-z0-9_-]+:\n|\Z)",
        text,
    )
    if not match:
        raise SystemExit(f"release-workflows: FAIL ({description}; missing job {job_name!r} in {path})")
    if needle in match.group("block"):
        raise SystemExit(
            f"release-workflows: FAIL ({description}; unexpected {needle!r} in {job_name!r} job in {path})"
        )


def step_block(text: str, step_name: str) -> str:
    """The body of one workflow step, bounded by the next step or the next job."""
    marker = f"      - name: {step_name}\n"
    start_index = text.find(marker)
    if start_index == -1:
        raise SystemExit(f"release-workflows: FAIL (missing step {step_name!r})")
    body_start = start_index + len(marker)
    candidates = []
    next_step = text.find("\n      - ", body_start)
    if next_step != -1:
        candidates.append(next_step)
    next_job = re.search(r"\n  [A-Za-z0-9_-]+:\n", text[body_start:])
    if next_job:
        candidates.append(body_start + next_job.start())
    end_index = min(candidates) if candidates else len(text)
    return text[start_index:end_index]


# --- the lane verifies itself before it verifies anything else ---------------
#
# The incident this lane replaces (run 49552765086) was not a wrong decision: it
# was six steps that ran a script reading GitHub release state and never got a
# token, so each one failed closed with nothing to fail on. That is a property of
# a step, not of a step *name*, so this verifier resolves each step's command to
# the scripts it runs and asserts the property from the script's own contents:
#
#   * a lane step that runs a first-level script whose body reaches GitHub must
#     declare GH_TOKEN in its own env block - whatever the script is called, so a
#     new release-state script cannot slip in under a name this verifier never
#     heard of (the round that shipped a needle list could be walked past by
#     `scripts/release-state-helper-unlisted.sh`);
#   * every `scripts/...` a lane step runs must be on the list below, and an
#     unlisted one fails **by name**, so a new script in the publish path is a
#     deliberate act with a token decision attached.
#
# The line the property must not be softened along is stated here rather than in
# a comment on the workflow: a publisher that cannot read release state must not
# publish.
RELEASE_LANES = (
    (".github/workflows/prerelease.yml", "prerelease"),
    (".github/workflows/release.yml", "stable"),
)

# Every script a release lane may run, and so every script whose contents this
# verifier reads. A script outside this list fails by name when a lane step runs
# it: the list is the lane's code surface, not a suggestion.
LANE_SCRIPTS = (
    "scripts/build-release-assets.sh",
    "scripts/evidence/verify-gate.sh",
    "scripts/release/release-pull-request.sh",
    "scripts/release/release-tree.sh",
    "scripts/publish-draft-release-assets.sh",
    "scripts/publish-go-module-tags.sh",
    "scripts/read-version.sh",
    "scripts/release/gh-retry.sh",
    "scripts/release/release-pull-request.sh",
    "scripts/release/release-tree.sh",
    "scripts/verify-branch-release-supply-chain.sh",
    "scripts/verify-branch-version-sync.sh",
    "scripts/verify-go-module-tags.sh",
    "scripts/verify-published-release-tag.sh",
    "scripts/verify-release-draft-target.sh",
    "scripts/verify-release-publish-postcondition.sh",
    "scripts/verify-release-tree.sh",
    "scripts/verify-release-workflows.sh",
)

# The delegated controls: this verifier runs other controls' self-tests. They are
# the same in every tree, so a run that asserts *these* assertions - the mutant
# control - can skip them and still be a run of this program.
SKIP_SUBTESTS = os.environ.get("RELEASE_WORKFLOWS_SKIP_SUBTESTS") == "1"


def delegate(argv) -> None:
    if SKIP_SUBTESTS:
        return
    subprocess.run(argv, check=True)


# What reaching GitHub looks like inside a script, whatever the script is named.
# `gh ` is the CLI as a command; `gh_bin` is how the lane's scripts carry it (so
# `"${gh_bin}" release view` is caught); `GH_BIN` is the same fact from the other
# side.
GITHUB_STATE_PATTERNS = (
    re.compile(r"(^|[^A-Za-z0-9_-])gh([^A-Za-z0-9_-]|$)"),
    re.compile(r"\bgh_bin\b"),
    re.compile(r"\bGH_BIN\b"),
)

# A matcher that stopped matching would verify nothing and say PASS, so each lane
# must find at least this many token-carrying release steps.
MIN_TOKEN_STEPS_PER_LANE = 6

# A repo-relative script path, wherever it is written: the lane says both
# `scripts/x.sh` (this run's tree) and `${RELEASE_DEFINITION_DIR}/scripts/x.sh`
# (the materialized lane tree), and both are the same script.
LANE_SCRIPT_PATH = re.compile(r"scripts/[A-Za-z0-9_./-]+\.sh")


def scripts_a_step_runs(step_block: str) -> list:
    """The scripts a step's `run:` block names, in declaration order, unique.

    Both spellings the lane uses are resolved: the run tree's own `scripts/x.sh`
    and the materialized lane tree's `${RELEASE_DEFINITION_DIR}/scripts/x.sh`.
    """
    body = step_run_body(step_block)
    if not body:
        return []
    ordered = []
    for match in LANE_SCRIPT_PATH.finditer(body):
        candidate = match.group(0)
        if candidate not in ordered:
            ordered.append(candidate)
    return ordered


def reaches_github(path: str) -> bool:
    body = read_text(path)
    return any(pattern.search(body) for pattern in GITHUB_STATE_PATTERNS)


def job_blocks(text: str) -> dict:
    """Every declared job, keyed by name, in declaration order.

    A job key is a two-space name whose body starts at four spaces; the four-space
    requirement is what keeps a job's own `outputs:` key from looking like a job.
    """
    jobs_match = re.search(r"(?m)^jobs:\n(?P<body>.*)\Z", text, re.S)
    if not jobs_match:
        raise SystemExit("release-workflows: FAIL (a release lane must declare jobs)")
    body = jobs_match.group("body")
    starts = [
        (match.group(1), match.start())
        for match in re.finditer(r"(?m)^  ([A-Za-z0-9_-]+):[ \t]*\n(?=    \S)", body)
    ]
    blocks = {}
    for index, (name, start) in enumerate(starts):
        end = starts[index + 1][1] if index + 1 < len(starts) else len(body)
        blocks[name] = body[start:end]
    return blocks


def workflow_steps(text: str) -> list:
    """Every step of every job, as (name, block), in declaration order."""
    starts = [match.start() for match in re.finditer(r"(?m)^      - ", text)]
    job_offsets = [
        match.start()
        for match in re.finditer(r"(?m)^  [A-Za-z0-9_-]+:[ \t]*\n(?=    \S)", text)
    ]
    steps = []
    for index, start in enumerate(starts):
        boundaries = [len(text)]
        if index + 1 < len(starts):
            boundaries.append(starts[index + 1])
        later_jobs = [offset for offset in job_offsets if offset > start]
        if later_jobs:
            boundaries.append(later_jobs[0])
        block = text[start : min(boundaries)]
        named = re.search(r"(?m)^      - name: (.+?)[ \t]*$", block)
        if named:
            name = named.group(1)
        else:
            used = re.search(r"(?m)^        uses: (\S+)", block)
            name = used.group(1) if used else "<the unnamed step>"
        steps.append((name, block))
    return steps


def step_run_body(block: str) -> str:
    """A step's `run:` block and everything after it, or "" when it has none."""
    match = re.search(r"(?m)^        run:[ \t]", block)
    if not match:
        return ""
    return block[match.start() :]


token_steps_by_lane = {}
missing_scripts = []
for workflow, channel in RELEASE_LANES:
    token_steps = []
    for step_name, step in workflow_steps(read_text(workflow)):
        body = step_run_body(step)
        if not body:
            continue
        resolved = scripts_a_step_runs(step)
        for script in resolved:
            if script not in LANE_SCRIPTS and script not in missing_scripts:
                missing_scripts.append(script)
        reads_state = any(reaches_github(script) for script in resolved if Path(script).is_file())
        # A run block that calls gh itself, or that pipes through the CLI by name,
        # reaches GitHub without a script in between.
        if not reads_state and any(pattern.search(body) for pattern in GITHUB_STATE_PATTERNS):
            reads_state = True
        if not reads_state:
            continue
        token_steps.append(step_name)
        if re.search(r"(?m)^[ \t]*GH_TOKEN:", step) is None:
            raise SystemExit(
                f"release-workflows: FAIL (the step {step_name} in {workflow} runs "
                f"{', '.join(resolved) or 'a command'} that reads GitHub state, and the step declares no "
                "GH_TOKEN; a release step that cannot read release state fails closed at a release)"
            )
    token_steps_by_lane[channel] = token_steps

if missing_scripts:
    raise SystemExit(
        "release-workflows: FAIL (a lane step runs "
        + ", ".join(sorted(missing_scripts))
        + ", which is not on this verifier's list of lane scripts; add it to LANE_SCRIPTS so the step's "
        "token and its contents are asserted, instead of letting a script this verifier has never read "
        "reach a release)"
    )

for channel, token_steps in token_steps_by_lane.items():
    if len(token_steps) < MIN_TOKEN_STEPS_PER_LANE:
        raise SystemExit(
            f"release-workflows: FAIL (the {channel} lane must carry GH_TOKEN on at least "
            f"{MIN_TOKEN_STEPS_PER_LANE} release steps that read GitHub state, and {len(token_steps)} were found; a "
            "matcher that stopped matching verifies nothing, so it fails this verifier instead of passing silently)"
        )

# --- every job that can reach `go` declares the pinned toolchain --------------
#
# The token property above is stated per step, because a token is a property of
# what a step runs. A toolchain is not: it is installed once for a job and is in
# effect for every step after it, so this property is stated per job.
#
# Run 49601923592 is why it is stated at all. The publish job created both module
# tags at the release commit and then failed the probe five times with the same
# answer:
#
#   go: go.mod requires go >= 1.27 (running go 1.26.11; GOTOOLCHAIN=local)
#
# `actions/setup-go` with the pinned version was declared in the release-please
# and build-assets jobs and not in `publish`, which runs
# `scripts/verify-go-module-tags.sh` - a probe that sets GOTOOLCHAIN=local and
# calls `go mod download`, and so ran at the hosted runner's default Go. The
# rehearsal could not catch it either: it stubs `go`.
#
#   * the pinned version is read from `go.mod`'s own `toolchain` line, so a
#     module floor that moves without the runner moving fails here, on the pull
#     request, instead of at a release;
#   * a job that can reach `go` - directly in a `run:` block, or through a script
#     it runs that calls `go`, resolved by path and read by contents, following
#     the files those scripts source - must declare `actions/setup-go` with that
#     exact version in a step **before** the first step that can reach it. A job
#     that runs `go` without it fails this verifier **by name**.
#
# The matcher is an invocation, not a parser: anything that reads as a `go`
# command counts, so the cost of a false positive is one setup step in a job that
# merely mentions one, and the failure it prevents is a release that cannot
# resolve its own tags.
GO_INVOCATION = re.compile(
    r"(?<![A-Za-z0-9_.-])go[ \t]+(?:mod|build|test|list|version|env|install|run|work|toolchain|vet|generate)\b"
)
SOURCE_LINE = re.compile(r"(?m)^[ \t]*(?:source|\.)[ \t]+(\"[^\"]+\"|'[^']+'|[^\s;|&]+)")
SETUP_GO_ACTION = "actions/setup-go@"

# The lane's scripts live under scripts/; scanning there keeps the closure walk
# off generated trees and third-party packages.
REPO_SCRIPTS = tuple(sorted(str(path) for path in Path("scripts").rglob("*.sh")))


def pinned_go_version() -> str:
    """The toolchain `go.mod` itself declares, which is what the runner must install."""
    text = read_text("go.mod")
    toolchain = re.search(r"(?m)^toolchain go([0-9][0-9A-Za-z.]*)[ \t]*$", text)
    if toolchain:
        return toolchain.group(1)
    floor = re.search(r"(?m)^go ([0-9][0-9.]*)[ \t]*$", text)
    if floor:
        return floor.group(1)
    raise SystemExit(
        "release-workflows: FAIL (go.mod declares neither a `toolchain` nor a `go` version, so the pinned "
        "runner toolchain cannot be derived and no job's toolchain can be asserted)"
    )


def resolve_sourced_script(target: str, owner: str) -> str:
    """The repo-relative script a `source` line names.

    The lane writes the path through a variable - `${script_dir}/release/x.sh`,
    `${script_tree}/scripts/y.sh` - so the variable is dropped and the remaining
    tail is matched against the repository's own scripts. A target that resolves
    to nothing, or to more than one file, fails closed: a verifier that silently
    stopped reading a script would say PASS about code it never read.
    """
    tail = re.sub(r"\$\{[^}]*\}/?", "", target.strip("\"'"))
    if not tail:
        raise SystemExit(
            f"release-workflows: FAIL ({owner} sources {target!r}, whose path carries no file name; the "
            "verifier cannot read the script and will not assume it reaches nothing)"
        )
    matches = [path for path in REPO_SCRIPTS if path == tail or path.endswith("/" + tail)]
    if len(matches) != 1:
        raise SystemExit(
            f"release-workflows: FAIL ({owner} sources {target!r}, which resolves to {matches or 'no file'} "
            "under scripts/; the verifier reads every script a lane step can reach and will not guess)"
        )
    return matches[0]


SCRIPT_CLOSURES = {}


def script_closure(path: str) -> tuple:
    """The script and every script it sources, transitively."""
    if path in SCRIPT_CLOSURES:
        return SCRIPT_CLOSURES[path]
    seen = []
    pending = [path]
    while pending:
        current = pending.pop(0)
        if current in seen:
            continue
        seen.append(current)
        for target in SOURCE_LINE.findall(read_text(current)):
            resolved = resolve_sourced_script(target, current)
            if resolved not in seen:
                pending.append(resolved)
    SCRIPT_CLOSURES[path] = tuple(seen)
    return SCRIPT_CLOSURES[path]


def setup_go_version(step: str) -> str:
    """The go-version one step's actions/setup-go declares, or "" when it declares none."""
    if SETUP_GO_ACTION not in step:
        return ""
    match = re.search(r"(?m)^[ \t]*go-version:[ \t]*[\"']?([0-9][0-9A-Za-z.]*)", step)
    return match.group(1) if match else ""


PINNED_GO = pinned_go_version()
toolchain_jobs = {}
for workflow, channel in RELEASE_LANES:
    for job, job_body in job_blocks(read_text(workflow)).items():
        steps = workflow_steps(job_body)
        reaching = -1
        reaching_step = ""
        reaching_evidence = ""
        for index, (step_name, step) in enumerate(steps):
            reason = ""
            run_body = step_run_body(step)
            if run_body and GO_INVOCATION.search(run_body):
                reason = "its own run block calls go"
            else:
                for script in scripts_a_step_runs(step):
                    if not Path(script).is_file():
                        continue
                    if any(GO_INVOCATION.search(read_text(member)) for member in script_closure(script)):
                        reason = f"it runs {script}, which calls go"
                        break
            if reason:
                reaching = index
                reaching_step = step_name
                reaching_evidence = reason
                break
        if reaching < 0:
            continue
        declared = [
            version
            for _, step in steps[:reaching]
            if SETUP_GO_ACTION in step
            for version in (setup_go_version(step),)
            if version
        ]
        if PINNED_GO not in declared:
            raise SystemExit(
                f"release-workflows: FAIL (the {channel} lane's {job} job runs go - {reaching_evidence}, at "
                f"the step {reaching_step!r} - and no step before it declares actions/setup-go with "
                f"go-version \"{PINNED_GO}\" (the setup-go versions declared before that step: "
                f"{', '.join(declared) if declared else 'none'}); the hosted runner's default Go is older "
                "than go.mod's floor, which is how run 49601923592 created the module tags and then failed "
                "the probe five times)"
            )
        toolchain_jobs.setdefault(channel, []).append((job, reaching_step))

# --- the lane's shape: three jobs, one publication path ----------------------
#
# Release Please creates the release, one job builds its bytes, one job fills the
# draft and proves it. Every other job a publisher lane used to carry existed to
# guess which of those had already happened.
EXPECTED_RELEASE_JOBS = {
    ".github/workflows/prerelease.yml": ["build-assets", "publish", "release-please"],
    ".github/workflows/release.yml": [
        "build-assets",
        "pages-dispatch",
        "publish",
        "release-please",
    ],
}

for workflow, channel in RELEASE_LANES:
    declared_jobs = sorted(job_blocks(read_text(workflow)))
    if declared_jobs != EXPECTED_RELEASE_JOBS[workflow]:
        raise SystemExit(
            f"release-workflows: FAIL (the {channel} lane must declare exactly "
            f"{EXPECTED_RELEASE_JOBS[workflow]} - Release Please creates the release, build-assets builds its "
            f"bytes, publish fills the draft - and declares {declared_jobs}; another job is a second publication "
            "path)"
        )
    require_job_contains(
        workflow,
        "publish",
        "needs: [release-please, build-assets]",
        f"the {channel} publish job must run after both the release decision and the asset build",
    )
    for gated_job in ("build-assets", "publish"):
        require_job_contains(
            workflow,
            gated_job,
            "if: needs.release-please.outputs.action == 'publish'",
            f"the {channel} {gated_job} job must run only when the named action is publish, which is what keeps a "
            "generation push from building or uploading anything",
        )
    for needle in (
        "scripts/publish-draft-release-assets.sh",
        "scripts/verify-published-release-tag.sh",
    ):
        require_job_contains(
            workflow,
            "publish",
            needle,
            f"the {channel} publish job must fill the draft and prove the published tag with {needle}",
        )
    require_order(
        workflow,
        "Release Please (",
        "Verify the release exists for the manifest's version",
        f"the {channel} lane must let Release Please create the release before it judges whether one exists",
    )
    require_order(
        workflow,
        "Verify the release exists for the manifest's version",
        "Name the release and the action",
        f"the {channel} lane must prove the manifest's version exists before it names an action for it",
    )
    # The released tree's reviewed records, verified on every path (THE-3780 rows
    # 04 and 68): a publisher must not create a tag or an asset for a tree whose
    # records are absent or stale. The records are a fact about the commit being
    # published, so the verification runs where that commit is checked out - the
    # publish job, against the release tree - and before the tag can exist.
    require_job_contains(
        workflow,
        "publish",
        "Verify the release commit's recorded evidence",
        f"the {channel} release commit's records must be verified on the tree that publishes, before the tag exists",
    )
    require_job_contains(
        workflow,
        "publish",
        '--root "${GITHUB_WORKSPACE}"',
        f"the {channel} publish job must verify the records of the release tree it is standing on, not of the commit the run stands at",
    )

# --- the release's commit is the release's, and the lane proves it -----------
#
# One proof, on every event the lane runs on: the release's own `targetCommitish`
# is a commit on this branch's history whose tree records the release's version.
# Two incidents define this shape, and the lane must hold both at once:
#
#   * `v7.10.0-rc` was stranded by an identity the lane asserted too broadly - that
#     the release's commit was the commit the run stood at. It is not: Release
#     Please binds a release to the commit it versioned, and run 51210004417
#     created draft `v7.12.0-rc` on the merge commit of #1460 while the run stood
#     at a later head of the branch. So the run's own commit is never named as the
#     release's commit by a caller, and the release commit is a job output the
#     build and publish jobs act on;
#   * attempt 1 of run 49819372796 was refused by *going looking* for the release
#     pull request - by its title through `gh pr list --label`, and then by its
#     release-please label through every page of the closed pull request list. A
#     pull request label is bookkeeping, not a fact about the release (operator
#     ruling, 2026-12-23: "this process has too many checks that are making
#     everything brittle and unreliable"), so the lane reads neither: the proof is
#     the release object and the checkout, and it is the same proof on both sides
#     of the publish gate.
for workflow, channel in RELEASE_LANES:
    require_contains(
        workflow,
        "release_commit: ${{ steps.name_release.outputs.release_commit }}",
        f"the {channel} lane must carry the release commit as a job output, derived from the release itself",
    )
    require_step_contains(
        workflow,
        "Name the release and the action",
        'scripts/verify-release-draft-target.sh "${tag}" "${RELEASE_BASE}"',
        f"the {channel} lane must prove the draft is this release's - on its branch, recording its version - before it decides to publish",
    )
    for job in ("build-assets", "publish"):
        require_job_contains(
            workflow,
            job,
            "ref: ${{ needs.release-please.outputs.release_commit }}",
            f"the {channel} {job} job must check out the release commit, which on a recovery is not this run's commit",
        )
        require_job_contains(
            workflow,
            job,
            'RELEASE_DEFINITION_DIR',
            f"the {channel} {job} job must materialize this run's lane scripts, because the release hold may predate them",
        )
    require_step_contains(
        workflow,
        "Materialize this run's lane scripts",
        'git -C "${lane_dir}" checkout --quiet --detach "${DEFINITION_SHA}"',
        f"the {channel} lane's scripts must come from `github.sha`, never from a caller-named commit",
    )
    require_job_contains(
        workflow,
        "publish",
        'if [[ "${proven}" != "${head_commit}" ]]',
        f"the {channel} publish job must prove the release is bound to the tree it stands on; the assertion is "
        "about the property and not about a step name, so a lane that renames the step is still verified",
    )
    require_step_contains(
        workflow,
        "Publish the draft's assets",
        'RELEASE_COMMIT: ${{ needs.release-please.outputs.release_commit }}',
        f"the {channel} publish step must fill the draft at the release commit, which the draft itself names",
    )
    require_step_contains(
        workflow,
        "Create and verify the Go module tags",
        'RELEASE_TREE: ${{ github.workspace }}',
        f"the {channel} module tags must be created in the release tree, whose origin is this repository",
    )
    require_not_contains(
        workflow,
        'RELEASE_COMMIT: ${{ github.sha }}',
        f"the {channel} lane must not treat the run's commit as the release's commit; on a dispatch it is a different commit, and that identity is what made a recovery impossible",
    )
    require_not_contains(
        workflow,
        'scripts/verify-release-draft-target.sh "${tag}" "${GITHUB_SHA}"',
        f"the {channel} lane must not compare the draft's target with the run's commit",
    )

# --- the lane verifies facts, and never a title ------------------------------
#
# Operator ruling, 2026-12-16: "why do we even have rules about titles for this,
# all it does is cause unecessary failures"; "all content going into premain and
# main requires code owner approval and that never occurs unless I want the change
# released". The code owner's approval of the promotion or release pull request is
# the release intent, so the lane verifies commits, trees, tags, draft targets,
# assets and recorded evidence - and never a pull request's title, a label's text,
# a version's shape or a release-please version override footer.
#
# This is the durable form of the census the removal was proved with: attempt 1 of
# run 49819372796 was refused because `gh pr list --label` answered from an
# eventually consistent search index, and the string that made that lookup "safe"
# was a title literal. Reintroducing any of these needles is drift back to matching
# strings, and it fails here by name instead of at a release.
TITLE_RULE_NEEDLES = (
    "EXPECTED_TITLE",
    "RC-shaped",
    "rc-shaped",
    "advertises an RC",
    ".title ==",
    "in:title",
    '--label "autorelease',
    "Release-As:",
)
TITLE_RULE_FILES = (
    ".github/workflows/release.yml",
    ".github/workflows/prerelease.yml",
    ".github/workflows/ci.yml",
    "scripts/release/release-pull-request.sh",
    "scripts/verify-release-draft-target.sh",
    "scripts/verify-release-pr-postcondition.sh",
    "scripts/verify-release-train-promotion.sh",
    "scripts/verify-published-release-tag.sh",
)
for title_rule_file in TITLE_RULE_FILES:
    for title_rule_needle in TITLE_RULE_NEEDLES:
        require_not_contains(
            title_rule_file,
            title_rule_needle,
            "the release lane verifies facts, never a title: a code owner's approval of the release or "
            "promotion pull request is the release intent (operator ruling, 2026-12-16), so a rule that "
            "refuses on a title, a label's text, a version's shape or a version override footer is drift "
            "back to matching strings",
        )

# --- no step names a release from `VERSION` outside the publish gate --------
#
# The push that merges `premain` into `main` is premain's tree: its `VERSION`
# records the candidate premain published (`7.10.0-rc.1`) while the stable
# manifest still records the release `main` last published (`7.9.0`). A step that
# names a release from `VERSION` therefore names a release this lane cannot
# publish - it asks `scripts/verify-published-release-tag.sh` to bind a premain
# release to a `main` release merge that does not exist - and run 49639519102
# failed exactly there:
#
#   release-published-tag: FAIL (no merged 'fix(main): release 7.10.0-rc.1'
#   pull request on main; a release is the merge of its release pull request,
#   and without that merge there is no release commit to bind)
#
# So the tag a lane acts on is Release Please's own `tag_name`, or the version the
# channel's release-please manifest records - and `VERSION` may only be read where
# the publish gate already holds: inside a job gated on the release decision
# (`needs.release-please.outputs.action == 'publish'`), or inside a step gated on
# `release_created == 'true'`. The build reads the release tree's `VERSION` to
# build it, which is the tree the release names; a step that decides *which*
# release to act on may not.
#
# The assertion is a property of what a step runs and of the gate above it, not a
# list of step names - `scripts/test-verify-release-workflows.sh` proves it by
# reintroducing the fallback three ways and requiring each to be refused by name.
VERSION_READING_PATTERNS = (
    ("scripts/read-version.sh", re.compile(r"read-version\.sh")),
    ("cat VERSION", re.compile(r"cat[ \t]+\"?\$?\{?VERSION\}?\"")),
    ("a VERSION redirect", re.compile(r"<[ \t]*VERSION\b")),
)
PUBLISH_ACTION_GATE = "needs.release-please.outputs.action == 'publish'"
RELEASE_CREATED_GATE = "release_created == 'true'"


def job_if_blocks(text: str) -> dict:
    """Each job's own `if:`, keyed by job name."""
    gates = {}
    for name, block in job_blocks(text).items():
        match = re.search(r"(?m)^    if: (.+?)[ \t]*$", block)
        if match:
            gates[name] = match.group(1)
    return gates


def steps_by_job(text: str) -> list:
    """Every step as (job, name, block), in declaration order."""
    job_starts = [
        (match.start(), match.group(1))
        for match in re.finditer(r"(?m)^  ([A-Za-z0-9_-]+):[ \t]*$", text)
    ]
    ordered = []
    for name, block in workflow_steps(text):
        start = text.find(block)
        owner = ""
        for job_start, job_name in job_starts:
            if job_start < start:
                owner = job_name
        ordered.append((owner, name, block))
    return ordered


for workflow, channel in RELEASE_LANES:
    lane_text = read_text(workflow)
    lane_gates = job_if_blocks(lane_text)
    naming_step = step_block(lane_text, "Name the release and the action")
    # The step that decides which release to act on reads this channel's manifest
    # and Release Please's own outputs, and never the tree's `VERSION`.
    for needle in (
        "TAG_NAME: ${{ steps.release.outputs.tag_name }}",
        "RELEASE_CREATED: ${{ steps.release.outputs.release_created }}",
        "RELEASE_MANIFEST: ",
        'MANIFEST="${RELEASE_MANIFEST}" python3 -I -',
        'tag="${TAG_NAME}"',
    ):
        if needle not in naming_step:
            raise SystemExit(
                f"release-workflows: FAIL (the {channel} lane's release-naming step must take the tag from "
                f"Release Please's `tag_name` and, when it created nothing, from the channel manifest; missing "
                f"{needle!r} in {workflow}. Naming the tag from `VERSION` is how run 49639519102 failed)"
            )
    for description, pattern in VERSION_READING_PATTERNS:
        if pattern.search(step_run_body(naming_step)):
            raise SystemExit(
                f"release-workflows: FAIL (the {channel} lane's step 'Name the release and the action' in "
                f"{workflow} reads VERSION through {description}). On a promotion push VERSION records the "
                "candidate the other lane publishes, so a tag named from it cannot be published here; the tag "
                "must be Release Please's `tag_name` or the channel manifest's version)"
            )
    for job, step_name, block in steps_by_job(lane_text):
        body = step_run_body(block)
        if not body:
            continue
        matched = next(
            (description for description, pattern in VERSION_READING_PATTERNS if pattern.search(body)), ""
        )
        if not matched:
            continue
        job_gate = lane_gates.get(job, "")
        step_gate = ""
        step_if = re.search(r"(?m)^[ \t]+if: (.+?)[ \t]*$", block)
        if step_if:
            step_gate = step_if.group(1)
        gated = PUBLISH_ACTION_GATE in job_gate or RELEASE_CREATED_GATE in step_gate
        if not gated:
            raise SystemExit(
                f"release-workflows: FAIL (the {channel} lane's step {step_name!r} in job {job!r} in {workflow} "
                f"names a release from VERSION through {matched} outside the publish gate: neither the job's if: "
                f"({job_gate or 'none'}) nor the step's if: ({step_gate or 'none'}) is the release decision. A "
                "step that names a release from VERSION acts on a version the push does not release, which is "
                "how run 49639519102 failed; name it from Release Please's tag_name or the channel manifest, "
                "inside the release_created gate)"
            )

# --- one proof, and no internal state reconstruction -------------------------
#
# Operator ruling, 2026-12-23: "this process has too many checks that are making
# everything brittle and unreliable"; "why are we proceeding without fixing the
# root cause, this only causes debt". What made this lane brittle was not a
# missing check: it was a *second* source of truth. The lane reconstructed
# release-please's own bookkeeping - walking every closed pull request page to
# find the pull request carrying one of its labels, resetting that label so the
# action would re-create a release, and comparing the draft's target with the
# commit the run stood at - and that machinery failed three releases in a row
# (runs 49819372796, 51191266686, 51210004417).
#
# The release object names its own commit, and the checkout says what that commit
# records. Those two facts are the whole proof, so the guards below forbid the
# deleted apparatus by name rather than leaving room for it to creep back:
#
#   * no label walker in the lane's git library, and no caller of one anywhere in
#     the lane;
#   * no pull request label mutation in either lane (a release lane that edits a
#     pull request's labels is deciding what Release Please will do next, which is
#     the reconstruction this lane no longer performs);
#   * no paginated walk of the closed pull request list in the lane's helpers;
#   * no event-name or release-creation branch inside the draft proof itself: one
#     rule for a push, a dispatch and a re-run, so a run that stands at a commit
#     other than the release's own cannot refuse a release that is correct.
RETIRED_LABEL_MACHINERY = (
    "scripts/release/release-pull-request.sh",
    "scripts/verify-release-draft-target.sh",
    "scripts/verify-published-release-tag.sh",
    ".github/workflows/prerelease.yml",
    ".github/workflows/release.yml",
)
RETIRED_LABEL_FUNCTIONS = (
    "release_require_recorded_merge",
    "release_merged_pull_requests",
    "release_recorded_merge_for_version",
    "release_pull_page_count",
    "RELEASE_PULLS_LISTING",
    "RELEASE_RECORDED_MERGE",
)
for lane_file in RETIRED_LABEL_MACHINERY:
    for retired_function in RETIRED_LABEL_FUNCTIONS:
        require_not_contains(
            lane_file,
            retired_function,
            "the release lane proves the release's commit from the release object and the checkout; a walk of "
            "the closed pull request list by release-please's own label is the internal state reconstruction "
            "that failed run 51191266686 with E2BIG and run 51210004417 with a refused draft, and it stays "
            "deleted (operator ruling, 2026-12-23)",
        )
    for label_mutation in ("gh pr edit", "--remove-label", "--add-label"):
        require_not_contains(
            lane_file,
            label_mutation,
            "the release lane never mutates a pull request label: resetting `autorelease: tagged` to "
            "`autorelease: pending` so Release Please re-creates a release is the reconstruction the operator "
            "removed, and a label is bookkeeping rather than a fact about the release",
        )
    require_not_contains(
        lane_file,
        "pulls?state=closed",
        "the release lane never walks the closed pull request list: its pages are megabytes of pull request "
        "JSON, they are not a fact about the release, and the walk is what failed run 51191266686",
    )

# The draft proof is one rule for every event. A branch on the event name or on
# Release Please's `release_created` is the second rule that refused draft
# `v7.12.0-rc` on run 51210004417 - the draft targeted the merge commit of #1460
# and the run stood at a later head of the branch - so the proof may not carry
# either fact.
DRAFT_PROOF = "scripts/verify-release-draft-target.sh"
for event_fact in ("GITHUB_EVENT_NAME", "RELEASE_CREATED", "release_created", "GITHUB_SHA"):
    require_not_contains(
        DRAFT_PROOF,
        event_fact,
        "the draft proof is one rule for every event: it proves the release's own target is on the branch and "
        "records the tag's version, and it never branches on the event that triggered the run or compares the "
        "target with this run's commit (run 51210004417 refused a correct draft exactly there)",
    )
# ... and it still makes the one proof the lane rests on, by name, so the rule
# cannot be quietly replaced by a weaker one.
require_contains(
    DRAFT_PROOF,
    'release_require_version_on_branch release-draft-target "${tag}" "${base}" "${release_commit}"',
    "the draft proof must prove the release's target is on the branch and records the tag's version",
)
# The published-tag verifier makes the same proof when it is handed `-`, and
# never the label walk that used to stand beside it.
require_contains(
    "scripts/verify-published-release-tag.sh",
    'release_require_version_on_branch release-published-tag "${tag}" "${base}" "${resolved}"',
    "the published release must be proven at its own commit, on its branch, recording the tag's version",
)
# The proof itself is two facts about a commit, and both are asserted by name so
# neither can be quietly dropped: the commit is on the branch's history, and its
# tree records the version the tag names. What is *not* asserted is anything about
# the pull request that produced the commit - that is the walk this lane deleted.
PROOF_LIBRARY = "scripts/release/release-pull-request.sh"
require_contains(
    PROOF_LIBRARY,
    'git merge-base --is-ancestor "${commit}" "${branch_head}"',
    "the release's commit must be proven to be a commit on its release-please branch's history; a proof that "
    "stops at \"the commit exists\" would tag a commit the branch never produced",
)
require_contains(
    PROOF_LIBRARY,
    'if [[ "${recorded}" != "${version}" ]]',
    "the release's commit must record in VERSION the version the tag names, or a tag would land on a tree "
    "Release Please never versioned for it",
)
# The git library is pure local git: it reads no release state, so it declares no
# token, names no binary and reaches no API.
for github_needle in ("GH_TOKEN", "GITHUB_TOKEN", "GH_BIN", "gh api", "gh_bin"):
    require_not_contains(
        "scripts/release/release-pull-request.sh",
        github_needle,
        "the release git library is pure local git: the facts it reads are the release's commit, that commit's "
        "VERSION and the branch's history, and a reader that needs a token to answer them is a reader that "
        "reconstructs GitHub state",
    )

# --- the retired controls are gone, not dormant ------------------------------
#
# Each of these classified release state or published around the one publisher.
# A control that classifies state only meets GitHub at a release, which is why the
# lane broke at every release; they are deleted, and a lane that still names one
# still has the path.
RETIRED_RELEASE_SCRIPTS = (
    "scripts/classify-release-phase.sh",
    "scripts/classify-release-state.sh",
    "scripts/recover-release-publish.sh",
    "scripts/diagnose-release-state.sh",
    "scripts/resolve-release-commit.sh",
    "scripts/verify-release-dispatch-inputs.sh",
    "scripts/publish-release-assets.sh",
    "scripts/publish-release-tag.sh",
)
for retired in RETIRED_RELEASE_SCRIPTS:
    if Path(retired).exists():
        raise SystemExit(
            f"release-workflows: FAIL ({retired} classifies release state or publishes around the one publisher, "
            "and the normalized lane has neither; delete it instead of leaving it for the next lane to call)"
        )

# What stays banned is the shape that wedged the lane, not the vocabulary: a caller
# naming the commit or the tag a recovery acts on, a classifier that decides which
# commits are publication-worthy, and a publication path around the one publisher.
#
# `release_commit` is not on this list, and the difference matters. A *dispatch
# input* called `release_commit` was a caller asserting a commit - which is how a
# recovery could act on the wrong one, and it is banned by `inputs.` above. The
# lane's `release_commit` is the opposite: it is *derived* from the release's own
# target and proven to be the merge commit of the merged release pull request, and
# the pins below require exactly that derivation.
RETIRED_LANE_NEEDLES = (
    "RELEASE_DEFINITION_DIR/release-definition",
    "classify-release",
    "recover-release",
    "diagnose-release",
    "inputs.tag_name",
    "inputs.release_commit",
    "inputs.commit",
)


def dispatch_block(text: str) -> str:
    """The workflow_dispatch trigger block, up to the next top-level key."""
    match = re.search(
        r"(?m)^  workflow_dispatch:[ \t]*\n(?P<block>.*?)(?=^[A-Za-z_][A-Za-z0-9_-]*:|\Z)",
        text,
        re.S,
    )
    if not match:
        raise SystemExit(
            "release-workflows: FAIL (a release lane must carry the workflow_dispatch recovery, which acts on "
            "whatever the manifest records)"
        )
    return match.group("block")


for workflow, channel in RELEASE_LANES:
    for needle in RETIRED_LANE_NEEDLES:
        require_not_contains(
            workflow,
            needle,
            f"the {channel} lane must not name a retired control: {needle!r} is a shape the normalized lane "
            "deleted, and naming it is how the second tree and the second publication path came back",
        )
    dispatch = dispatch_block(read_text(workflow))
    if "inputs:" in dispatch or "tag_name:" in dispatch:
        raise SystemExit(
            f"release-workflows: FAIL (the {channel} workflow_dispatch must declare no inputs; the dispatch is the "
            "recovery and it acts on what the manifest records, and naming a tag or a commit was how a recovery "
            "acted on the wrong one)"
        )

# --- the rehearsal is wired into every pull request --------------------------
#
# The lane runs only at a release, so without the rehearsal a defect in it meets
# GitHub for the first time in production - which happened every time. A CI job
# must execute the lane's own publish steps against a stubbed GitHub.
REHEARSAL_SCRIPT = "scripts/rehearse-release-publish.sh"
rehearsal_jobs = [
    job_name
    for job_name, block in job_blocks(read_text(".github/workflows/ci.yml")).items()
    if REHEARSAL_SCRIPT in block
]
if not rehearsal_jobs:
    raise SystemExit(
        f"release-workflows: FAIL (no job in .github/workflows/ci.yml runs {REHEARSAL_SCRIPT}; the release lane "
        "runs only at a release, so the pull request that breaks it must fail in CI instead)"
    )


PAIRING_SCRIPT = "verify-release-pairing.sh"


# Shapes that let a pairing invocation report success while still containing the exact
# invocation string the positive pins below match: swallowing the exit status, exiting
# through the usage path (`-h`/`--help` exits 0 before any pairing is checked), or
# turning the step/job into a warn-only one.
PAIRING_WEAKENING_SUBSTRINGS = (
    "|| true",
    "|| exit 0",
    "||:",
    "|| :",
    "; true",
    "&& true",
)
PAIRING_WEAKENING_FLAGS = re.compile(r"(?:^|\s)(-h|--help|--usage)(?=\s|$)")

PAIRING_STEP_NAME = "Verify apptheory-init template/release pairing"
PAIRING_WORKFLOWS = (
    ".github/workflows/ci.yml",
    ".github/workflows/prerelease-pr.yml",
    ".github/workflows/release-pr.yml",
)
PAIRING_JOBS = (
    (".github/workflows/ci.yml", "release-security-gates"),
    (".github/workflows/prerelease-pr.yml", "release-please"),
    (".github/workflows/release-pr.yml", "release-please"),
)
PAIRING_INVOKERS = PAIRING_WORKFLOWS + (
    "scripts/verify-release-branch.sh",
    "scripts/verify-release-gates.sh",
)


def require_pairing_invocations_are_unguarded(path: str, description: str) -> None:
    text = read_text(path)
    lines = [line.strip() for line in text.splitlines() if PAIRING_SCRIPT in line]
    if not lines:
        raise SystemExit(
            f"release-workflows: FAIL ({description}; {path} never invokes {PAIRING_SCRIPT})"
        )
    for line in lines:
        tail = line.split(PAIRING_SCRIPT, 1)[1]
        weakening = [shape for shape in PAIRING_WEAKENING_SUBSTRINGS if shape in tail]
        flag = PAIRING_WEAKENING_FLAGS.search(tail)
        if flag:
            weakening.append(flag.group(1))
        if weakening:
            raise SystemExit(
                f"release-workflows: FAIL ({description}; {path} weakens the pairing gate with "
                f"{', '.join(repr(shape) for shape in weakening)} in {line!r})"
            )


for invoker in PAIRING_INVOKERS:
    require_pairing_invocations_are_unguarded(
        invoker,
        "every pairing gate invocation must fail closed rather than exiting zero",
    )
for workflow in PAIRING_WORKFLOWS:
    step = step_block(read_text(workflow), PAIRING_STEP_NAME)
    if "continue-on-error" in step:
        raise SystemExit(
            f"release-workflows: FAIL (pairing gate step must not be continue-on-error in {workflow})"
        )
for workflow, job in PAIRING_JOBS:
    require_job_not_contains(
        workflow,
        job,
        "continue-on-error",
        "pairing gate jobs must not be continue-on-error, which would make a failed pairing advisory",
    )


require_order(
    ".github/workflows/prerelease.yml",
    "Verify branch version sync",
    "Release Please (Prerelease)",
    "prerelease creation must fail closed on stale branch release state before release-please can publish",
)
require_order(
    ".github/workflows/release.yml",
    "Verify branch version sync",
    "Release Please (Stable)",
    "stable release creation must fail closed on stale branch release state before release-please can publish",
)
for workflow in (".github/workflows/prerelease.yml", ".github/workflows/release.yml"):
    require_contains(
        workflow,
        "concurrency:\n  group: release-publisher-${{ github.repository }}\n  cancel-in-progress: false",
        "release publisher workflows must share one non-cancelling concurrency group",
    )

# THE-3780 rows 04 and 68: a publisher must not create a tag or an asset for a
# tree whose reviewed records are absent or stale. The registry tag is created when
# the release is published, so "before the tag exists" is "before the publication",
# and the records are verified on the tree the publication publishes.
for workflow in (".github/workflows/release.yml", ".github/workflows/prerelease.yml"):
    require_order(
        workflow,
        "Verify the release commit's recorded evidence",
        "Publish the draft's assets",
        "the released tree's recorded evidence must be verified before anything is published",
    )
    require_order(
        workflow,
        "Verify the release commit's recorded evidence",
        "Create and verify the Go module tags",
        "the released tree's recorded evidence must be verified before any tag is created",
    )
for workflow, step in (
    (".github/workflows/release.yml", "Verify the release commit's recorded evidence"),
    (".github/workflows/prerelease.yml", "Verify the release commit's recorded evidence"),
):
    for gate in ("rubric", "deterministic-builds", "security-refresh"):
        require_step_contains(
            workflow,
            step,
            f"--gate {gate} --profile default",
            f"{step} must verify the {gate} record for the released tree",
        )
        require_step_contains(
            workflow,
            step,
            f'--gate {gate} --profile default --root "${{GITHUB_WORKSPACE}}"',
            f"{step} must verify the {gate} record of the release tree, which is the tree this job stands on",
        )
    require_not_contains(
        workflow,
        "cancel-in-progress: true",
        "release publisher workflows must queue reruns and workflow_dispatch events instead of cancelling an active publisher",
    )
    require_order(
        workflow,
        "workflow_dispatch",
        "concurrency:",
        "release publisher concurrency must apply at workflow scope, including workflow_dispatch reruns",
    )
    require_order(
        workflow,
        "concurrency:",
        "permissions:",
        "release publisher concurrency must be declared before jobs so the whole publisher workflow is serialized",
    )
release_pr_concurrency = {
    ".github/workflows/prerelease-pr.yml": (
        "concurrency:\n"
        "  group: release-pr-${{ github.repository }}-release-please--branches--premain\n"
        "  cancel-in-progress: false"
    ),
    ".github/workflows/release-pr.yml": (
        "concurrency:\n"
        "  group: release-pr-${{ github.repository }}-release-please--branches--main\n"
        "  cancel-in-progress: false"
    ),
}
for workflow, snippet in release_pr_concurrency.items():
    require_contains(
        workflow,
        snippet,
        "generated release PR workflows must serialize per release PR without cancelling an active sync",
    )
    require_not_contains(
        workflow,
        "cancel-in-progress: true",
        "generated release PR workflows must queue overlapping runs instead of cancelling an active sync",
    )
    require_order(
        workflow,
        "workflow_dispatch",
        "concurrency:",
        "generated release PR concurrency must apply at workflow scope, including workflow_dispatch reruns",
    )
    require_order(
        workflow,
        "concurrency:",
        "jobs:",
        "generated release PR concurrency must be declared before jobs so PR sync is serialized",
    )
# The review trigger carries no branch filter (pull_request_review supports none),
# so each required context names the bases it reports on in its own if:. The
# draft release-please guard keeps its exact clause; it is the leading base
# predicate that keeps a staging review from reporting the context a second time.
release_please_draft_guard = (
    "if: (github.event_name == 'pull_request' || github.event.pull_request.base.ref == 'premain' || "
    "github.event.pull_request.base.ref == 'main') && "
    "(github.event_name != 'pull_request' || github.event.pull_request.draft == false || "
    "(github.event.pull_request.head.ref != 'release-please--branches--premain' && "
    "github.event.pull_request.head.ref != 'release-please--branches--main'))"
)
product_guard = "if: github.event_name == 'pull_request' && github.event.pull_request.base.ref == 'staging'"
require_job_contains(
    ".github/workflows/ci.yml",
    "version-alignment",
    release_please_draft_guard,
    "required version checks must not evaluate draft release-please heads before generated artifacts are synced",
)
for job in ("go", "ts", "py", "contract-tests", "cdk-go-drift", "consumer-install", "runtime-floor-matrix", "cdk-floor-matrix"):
    require_job_contains(
        ".github/workflows/ci.yml",
        job,
        product_guard,
        "product jobs must verify their record on the staging pull request and nowhere else",
    )
require_job_contains(
    ".github/workflows/ci.yml",
    "release-delta",
    "run: python3 scripts/evidence/validation_evidence.py run --gate release-delta --forced",
    "generated release PRs must run the narrow release delta smoke, the one recorded execution path",
)
# The smoke only earns its place on a generated release pull request if the
# event that reports there can reach it: a generated release pull request is
# created with the built-in token, so its `pull_request` events never start a
# run, and the code-owner review is the eligible event the ruleset already
# requires. Without the review branch in this `if`, the job would sit unreachable
# while the declaration and docs still claim it validates the release delta.
require_job_contains(
    ".github/workflows/ci.yml",
    "release-delta",
    "(github.event_name == 'pull_request' || github.event_name == 'pull_request_review')",
    "release delta validation must run on the code-owner review of a generated release PR, not only on a pull_request event that never starts",
)
require_job_contains(
    ".github/workflows/examples-local.yml",
    "examples-local",
    "scripts/evidence/verify-gate.sh --gate examples-local --profile default",
    "the examples harness job must verify the recorded local-harness evidence",
)
require_not_contains(
    ".github/workflows/release.yml",
    "ref: ${{ steps.release.outputs.tag_name }}",
    "stable release asset build must not assume release-please draft releases have materialized git tags",
)

for path in (
    "scripts/go-module-release-contract.sh",
    "scripts/publish-go-module-tags.sh",
    "scripts/verify-go-module-tags.sh",
):
    require_contains(
        "scripts/verify-branch-release-supply-chain.sh",
        path,
        f"release supply-chain verifier must require {path}",
    )
for forbidden in (
    "git push --force",
    "git push -f",
    "git tag -f",
    "git push --delete",
):
    require_not_contains(
        "scripts/publish-go-module-tags.sh",
        forbidden,
        "Go module tag publisher must never move or delete an existing tag",
    )
require_contains(
    "scripts/publish-go-module-tags.sh",
    "refs are immutable",
    "Go module tag publisher must fail closed on a conflicting existing ref",
)
require_contains(
    "scripts/publish-go-module-tags.sh",
    "concurrently created",
    "Go module tag publisher must safely accept a same-SHA create race",
)
require_contains(
    "scripts/verify-go-module-tags.sh",
    "GOPROXY=direct",
    "Go module postcondition must bypass stale proxy state and resolve the exact Git refs",
)
require_contains(
    "scripts/verify-go-module-tags.sh",
    'origin.get("Hash")',
    "Go module postcondition must prove the resolved commit hash",
)
require_contains(
    "scripts/verify-go-module-tags.sh",
    'origin.get("Ref")',
    "Go module postcondition must prove the root or nested tag ref",
)
require_contains(
    "scripts/verify-release-branch.sh",
    "ALLOW_UNTAGGED_DRAFT_RELEASE",
    "release branch verifier must only allow missing tag refs for explicitly verified draft releases",
)
require_order(
    "scripts/verify-release-branch.sh",
    'tag_commit="$(git rev-parse "${DRAFT_RELEASE_TARGET}^{commit}")"',
    'if [[ "${commit}" != "${tag_commit}" ]]',
    "release branch verifier must compare HEAD to the tag or draft target commit before allowing asset builds",
)
require_contains(
    "scripts/verify-release-pairing.sh",
    "union ranges are not verified",
    "template/release pairing verifier must fail closed on range syntax it cannot decide",
)
require_contains(
    "scripts/verify-release-pairing.sh",
    "release candidate packed at the wrong version",
    "template/release pairing verifier must reject a CDK tarball packed at a version other than VERSION",
)
require_contains(
    "scripts/verify-release-branch.sh",
    'scripts/verify-release-pairing.sh --tag "${expected_tag}"',
    "release branch verifier must pair apptheory-init templates with the release-candidate CDK tarball before assets are built",
)
require_contains(
    "scripts/verify-release-gates.sh",
    "bash ./scripts/verify-release-pairing.sh",
    "full release gates must pair apptheory-init templates with the release-candidate CDK tarball",
)
require_contains(
    ".github/workflows/ci.yml",
    "bash scripts/verify-release-pairing.sh",
    "CI release/security gates must run the template/release pairing verifier",
)
for release_pr_workflow in (".github/workflows/prerelease-pr.yml", ".github/workflows/release-pr.yml"):
    require_contains(
        release_pr_workflow,
        "bash scripts/verify-release-pairing.sh",
        f"{release_pr_workflow} must pair apptheory-init templates with the release-candidate CDK tarball before generated artifact sync",
    )
    require_order(
        release_pr_workflow,
        "Verify apptheory-init template/release pairing",
        "Sync generated CDK artifacts on release PR",
        f"{release_pr_workflow} must fail closed on template/release skew before syncing generated CDK artifacts",
    )

# The release-PR producers read release history (the recorded stable release, the
# premain RC baseline, the branch version sync and the generated PR
# postcondition). A shallow default checkout leaves those git reads on a
# truncated log, so both producers must check out full history.
RELEASE_PR_CHECKOUT_STEP = "Checkout"


def checkout_has_full_history(text: str, step_name: str) -> bool:
    return re.search(r"(?m)^[ \t]+fetch-depth:[ \t]*0[ \t]*$", step_block(text, step_name)) is not None


for release_pr_workflow in (".github/workflows/prerelease-pr.yml", ".github/workflows/release-pr.yml"):
    if not checkout_has_full_history(read_text(release_pr_workflow), RELEASE_PR_CHECKOUT_STEP):
        raise SystemExit(
            f"release-workflows: FAIL ({release_pr_workflow} {RELEASE_PR_CHECKOUT_STEP!r} step must set fetch-depth: 0; "
            "a shallow checkout leaves the release-history reads unverified)"
        )

# Shallow-clone self-test: a Checkout step that does not deepen the default
# fetch must fail the check, and one that sets fetch-depth: 0 must pass it.
_shallow_checkout = (
    "      - name: Checkout\n"
    "        uses: actions/checkout@1111111111111111111111111111111111111111\n"
)
_deep_checkout = _shallow_checkout + "        with:\n          fetch-depth: 0\n"
if checkout_has_full_history(_shallow_checkout, RELEASE_PR_CHECKOUT_STEP):
    raise SystemExit("release-workflows: FAIL (shallow-clone self-test: a fetch-depth-less Checkout must not pass)")
if not checkout_has_full_history(_deep_checkout, RELEASE_PR_CHECKOUT_STEP):
    raise SystemExit("release-workflows: FAIL (shallow-clone self-test: a fetch-depth: 0 Checkout must pass)")
require_contains(
    ".github/workflows/ci.yml",
    "ready_for_review",
    "CI must run when humans mark draft release PRs ready",
)
require_not_contains(
    ".github/workflows/ci.yml",
    "run_full_rubric",
    "CI dispatch must not carry a rubric execution toggle; CI verifies a recorded result",
)
# The required contexts of a generated release pull request come from the
# code-owner review of that pull request: GitHub evaluates a required status
# check only for an eligible event, and a workflow_dispatch run is not one. The
# self-dispatch lane is gone, so CI keeps no dispatch trigger at all.
require_not_contains(
    ".github/workflows/ci.yml",
    "workflow_dispatch",
    "CI must carry no dispatch trigger; a dispatched run never satisfies a required check",
)
require_contains(
    ".github/workflows/ci.yml",
    "  pull_request_review:\n    types: [submitted]\n",
    "CI must report the release contexts on the code-owner review of premain and main pull requests",
)
require_not_contains(
    ".github/workflows/ci.yml",
    "  pull_request_review:\n    types: [submitted]\n    branches:",
    "the review trigger must carry no branch filter: pull_request_review supports none, so the bases "
    "each required context reports on belong in that job's if:",
)
require_contains(
    ".github/workflows/ci.yml",
    "permissions:\n  contents: read\n  pull-requests: read",
    "the release CI lane must have read-only pull request metadata access",
)
for review_job, review_context in (
    ("release-train-promotion", "Release train promotion gate"),
    ("release-security-gates", "Release/security gates"),
    ("version-alignment", "Version alignment"),
    ("release-delta", "Release delta validation"),
):
    require_job_contains(
        ".github/workflows/ci.yml",
        review_job,
        "github.event.pull_request.",
        f"{review_context} must read the reviewed pull request rather than a dispatch input",
    )
    require_job_not_contains(
        ".github/workflows/ci.yml",
        review_job,
        "inputs.release_",
        f"{review_context} must not depend on a dispatch input the lane no longer sends",
    )
    require_job_not_contains(
        ".github/workflows/ci.yml",
        review_job,
        "resolve-release-pr-head.sh",
        f"{review_context} must not resurrect the dispatch head binding",
    )

require_contains(
    ".github/workflows/ci.yml",
    "if: github.event_name == 'pull_request' && github.event.pull_request.base.ref == 'staging'",
    "the full rubric context must verify the recorded rubric on staging PRs only",
)
require_contains(
    ".github/workflows/ci.yml",
    "name: Verify deterministic builds",
    "CI must keep the standalone deterministic-build job name stable",
)
require_contains(
    ".github/workflows/ci.yml",
    "if: github.event_name == 'pull_request' && github.event.pull_request.base.ref == 'staging'",
    "deterministic builds must run only on staging PRs",
)
require_contains(
    ".github/workflows/ci.yml",
    "Release train promotion gate",
    "CI must gate release train promotion PRs before release state can advance",
)
require_contains(
    ".github/workflows/ci.yml",
    "scripts/verify-release-train-promotion.sh",
    "CI must run the release train promotion verifier",
)
require_contains(
    ".github/workflows/ci.yml",
    "ref: refs/heads/staging",
    "release train promotion verifier must run from trusted protected release gate code",
)
# The ban on checking out the pull request head is scoped to the jobs that run
# protected verifier code: those must never execute candidate content. No job
# carries the exception any more. The execution lane that used to need the head
# checkout - it ran the candidate plan in an isolated workspace so the run could
# be attested - is removed, and evidence for a pull request is produced by the
# steward locally and verified here, never executed from the head.
for protected_job in ("release-train-promotion", "release-security-gates", "version-alignment"):
    require_job_not_contains(
        ".github/workflows/ci.yml",
        protected_job,
        "ref: ${{ github.event.pull_request.head.sha }}",
        f"{protected_job} must not execute verifier code from the untrusted PR head",
    )
require_not_contains(
    ".github/workflows/ci.yml",
    "refs/pull/${PR_NUMBER}/head:${pr_head_data_ref}",
    "release train promotion verifier must not fetch untrusted PR head content in CI",
)
require_contains(
    ".github/workflows/ci.yml",
    "GITHUB_TOKEN: ${{ github.token }}",
    "release train promotion verifier must use the read-only workflow token for compare API ancestry checks",
)
require_contains(
    ".github/workflows/ci.yml",
    "base_ref_args=(--base-ref \"refs/remotes/origin/${PR_BASE_REF}\")",
    "release train promotion verifier must use fetched protected base refs instead of PR-head checkout data",
)
require_contains(
    ".github/workflows/ci.yml",
    'release_ref_depth_args=(--unshallow)',
    "release train promotion verifier must unshallow trusted protected release branch history",
)
for branch in ("staging", "premain", "main"):
    require_contains(
        ".github/workflows/ci.yml",
        f"+refs/heads/{branch}:refs/remotes/origin/{branch}",
        f"release train promotion verifier must fetch protected {branch} history for topology checks",
    )
require_contains(
    ".github/workflows/ci.yml",
    '--head-sha "${PR_HEAD_SHA}"',
    "release train promotion verifier must pass the event head SHA without fetching PR head content",
)
require_contains(
    ".github/workflows/ci.yml",
    '--github-repository "${GITHUB_REPOSITORY}"',
    "release train promotion verifier must identify the protected repository for compare checks",
)
require_contains(
    ".github/workflows/ci.yml",
    '--github-head-repository "${PR_HEAD_REPOSITORY}"',
    "release train promotion verifier must compare fork PR heads in their source repository",
)
require_not_contains(
    ".github/workflows/ci.yml",
    "--head-ref HEAD",
    "release train promotion verifier must not trust the checkout HEAD as release PR head content",
)
require_contains(
    ".github/workflows/ci.yml",
    "persist-credentials: false",
    "release train promotion checkout must not persist credentials",
)
require_contains(
    "scripts/verify-release-train-promotion.sh",
    'ancestor_branch="premain", descendant_branch=head',
    "prerelease promotion verifier must topology-check staging to premain promotions",
)
require_contains(
    "scripts/verify-release-train-promotion.sh",
    "does not match trusted {remote}/{branch}",
    "release train promotion verifier must reject forged release branch head content",
)
require_contains(
    "scripts/verify-release-train-promotion.sh",
    "compare/{ancestor_sha}...{descendant_sha}",
    "release train promotion verifier must use GitHub compare data for untrusted PR head ancestry",
)
require_contains(
    "scripts/verify-release-train-promotion.sh",
    "refs/remotes/origin/pr/1/head",
    "release train promotion self-test must cover fetched PR head data that forges a release branch name",
)
require_contains(
    "scripts/verify-release-train-promotion.sh",
    "staging → premain → main → staging",
    "release train promotion verifier must preserve the single valid branch ordering",
)
require_contains(
    "scripts/verify-release-train-promotion.sh",
    "release-please--branches--premain",
    "release train promotion verifier must allow generated premain RC release-please PRs only on premain",
)
require_contains(
    "scripts/verify-release-train-promotion.sh",
    "release-please--branches--main",
    "release train promotion verifier must allow generated main stable release-please PRs only on main",
)
require_contains(
    "scripts/verify-release-train-promotion.sh",
    "must originate from trusted repository",
    "release train promotion verifier must reject forked generated release-please branch spoofing",
)
require_contains(
    "scripts/verify-release-train-promotion.sh",
    "event head SHA is required to verify generated release-please branch",
    "release train promotion verifier must require exact release-please head SHA provenance",
)
require_contains(
    "scripts/verify-release-train-promotion.sh",
    "does not match trusted origin/release-please--branches--premain",
    "release train promotion self-test must reject forged release-please head SHA",
)
require_contains(
    ".github/workflows/ci.yml",
    "name: Release/security gates",
    "CI must expose release/security gates as a stable non-skipped branch-protection context",
)
require_contains(
    ".github/workflows/ci.yml",
    "bash scripts/verify-release-train-promotion.sh --self-test",
    "CI release/security gates must exercise release train provenance self-tests",
)
require_contains(
    ".github/workflows/ci.yml",
    "bash scripts/verify-ci-rubric-enforced.sh",
    "CI release/security gates must verify rubric enforcement separately from the full rubric",
)
require_contains(
    ".github/workflows/ci.yml",
    "bash scripts/verify-runtime-floor-claims.sh",
    "CI release/security gates must fail closed on unsupported Python/Node floor claims",
)
require_not_contains(
    "scripts/verify-rubric.sh",
    "bash ./scripts/verify-release-train-promotion.sh --self-test",
    "the full rubric must not repeat the release train self-test the required Release/security gates job already runs",
)
require_not_contains(
    "scripts/verify-rubric.sh",
    "bash ./scripts/verify-release-cycle.sh",
    "the full rubric must not repeat the release-cycle regression the required Release/security gates job already runs",
)
for release_security_step in (
    "bash scripts/verify-release-train-promotion.sh --self-test",
    "bash scripts/verify-release-cycle.sh",
):
    require_job_contains(
        ".github/workflows/ci.yml",
        "release-security-gates",
        release_security_step,
        "the required Release/security gates job must own the release-train and release-cycle invariants once",
    )
require_contains(
    "scripts/verify-release-gates.sh",
    "bash ./scripts/verify-runtime-floor-claims.sh",
    "full release gates must fail closed on unsupported Python/Node floor claims",
)
require_contains(
    "scripts/verify-release-cycle.sh",
    "REQUIRED_COVERAGE",
    "release cycle verifier must declare required coverage cases",
)
for coverage in (
    "happy_path",
    "go_module_tags",
    "publish_recovery_race",
    "stale_release_please_pr",
    "promotion_drift",
    "back_merge_drift",
    "release_phase_authority",
):
    require_contains(
        "scripts/verify-release-cycle.sh",
        coverage,
        f"release cycle verifier must cover {coverage}",
    )
require_contains(
    ".github/workflows/ci.yml",
    "scripts/verify-branch-version-sync.sh",
    "CI must run the branch release-version sync verifier with git metadata",
)
require_order(
    ".github/workflows/prerelease-pr.yml",
    "Verify branch version sync before release PR",
    "Release Please (PR only)",
    "prerelease PR generation must fail closed before opening stale release-please PRs",
)
for workflow in (".github/workflows/prerelease-pr.yml", ".github/workflows/release-pr.yml"):
    require_contains(
        workflow,
        "scripts/run-release-please-pr.sh",
        "release PR workflows must create release-please PRs through the stale-state-tolerant wrapper",
    )
require_not_contains(
    "scripts/run-release-please-pr.sh",
    'valid release PR already exists',
    "release-please PR generation must not short-circuit before release-please can refresh stale open PRs",
)
require_order(
    "scripts/run-release-please-pr.sh",
    "draft_lock_existing_open_release_pr_before_refresh",
    "bash scripts/invoke-release-please-pr.sh",
    "release-please PR generation may draft-lock already-open PRs but must still invoke release-please",
)
require_order(
    "scripts/run-release-please-pr.sh",
    "bash scripts/invoke-release-please-pr.sh",
    'if [[ "${release_please_status}" -ne 0 ]]; then',
    "release-please PR generation must decide on the release-please status before any open release PR is consulted",
)
require_not_contains(
    "scripts/run-release-please-pr.sh",
    "--token",
    "release-please credentials must never be forwarded through npm or shell process arguments",
)
require_contains(
    "scripts/run-release-please-pr.sh",
    'gh pr ready "${pr_number}" --undo',
    "release-please PR generation must draft-lock valid open release PRs before artifact setup",
)
require_contains(
    "scripts/run-release-please-pr.sh",
    "GH_READ_MAX_ATTEMPTS=3",
    "a transient 5xx on a read-only gh read must be retried a bounded number of times, or one bad answer fails the lane before release-please runs and again after a fully successful run",
)
require_contains(
    "scripts/run-release-please-pr.sh",
    "gh_failure_is_transient() {",
    "the retry must be decided by one narrow transient predicate instead of retrying whatever failed",
)
require_contains(
    "scripts/run-release-please-pr.sh",
    '*"HTTP 4"*)',
    "a 4xx is a real answer from GitHub and must never be retried",
)
require_contains(
    "scripts/run-release-please-pr.sh",
    "--json isDraft --jq ",
    "the draft-lock reads must still come from gh pr view, now through the bounded retry",
)
require_contains(
    "scripts/run-release-please-pr.sh",
    "could not be read for its draft state",
    "an unreadable draft state must still fail the lane closed instead of being treated as draft-locked",
)
for workflow, step_name in (
    (".github/workflows/prerelease-pr.yml", "Release Please (PR only)"),
    (".github/workflows/release-pr.yml", "Release Please (PR only) (aligned)"),
):
    require_step_contains(
        workflow,
        step_name,
        "GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}",
        "release-please wrapper steps must authenticate gh CLI with the built-in token",
    )
require_order(
    ".github/workflows/prerelease.yml",
    "Verify branch version sync",
    "Verify release workflow invariants",
    "prerelease creation must fail closed on stale branch release state before release workflow checks",
)
require_order(
    ".github/workflows/prerelease.yml",
    "actions/setup-go",
    "Verify release workflow invariants",
    "prerelease workflow checks must use the pinned Go toolchain for module probe self-tests",
)
require_order(
    ".github/workflows/release.yml",
    "actions/setup-go",
    "Verify release workflow invariants",
    "stable workflow checks must use the pinned Go toolchain for module probe self-tests",
)
require_contains(
    ".github/workflows/prerelease-pr.yml",
    "scripts/verify-release-pr-postcondition.sh prerelease",
    "prerelease PR generation must fail closed when release-please no-ops",
)
require_contains(
    ".github/workflows/release-pr.yml",
    "scripts/verify-release-pr-postcondition.sh stable",
    "stable Release PR generation must fail closed when release-please no-ops",
)
require_contains(
    "scripts/verify-release-pr-postcondition.sh",
    "parse_version_value",
    "release PR postcondition verifier must parse annotated VERSION values before shape validation",
)
require_contains(
    "scripts/verify-release-pr-postcondition.sh",
    "1.12.2-rc # x-release-please-version",
    "release PR postcondition verifier self-test must cover annotated RC VERSION values",
)
require_contains(
    "docs/release-process.md",
    "watch the first generated",
    "release process runbook must keep an evidence-bounded first-RC watch for release-please extra-files changes",
)
require_contains(
    "docs/release-process.md",
    "CI is not a signing key holder",
    "release process runbook must document the no-CI-signing-secrets policy",
)
require_contains(
    "docs/release-process.md",
    "local_status=N",
    "release process runbook must distinguish local unresolved SSH verification from GitHub verified-valid evidence",
)
for forbidden in (
    "RELEASE_ARTIFACT_SYNC_" + "GPG",
    "RELEASE_ARTIFACT_SYNC_" + "GPG_" + "PRIVATE" + "_KEY",
    "RELEASE_ARTIFACT_SYNC_" + "GPG_KEY_ID",
    "RELEASE_ARTIFACT_SYNC_" + "GPG_PASSPHRASE",
):
    for path in (
        ".github/workflows/prerelease-pr.yml",
        ".github/workflows/release-pr.yml",
        "scripts/render-release-artifact-sync-plan.py",
        "scripts/sync-release-pr-generated.sh",
        "docs/release-process.md",
    ):
        require_not_contains(
            path,
            forbidden,
            "release artifact sync must not depend on CI-held signing secrets",
        )
require_not_contains(
    "scripts/sync-release-pr-generated.sh",
    "run_full_rubric",
    "generated artifact sync must not request a rubric execution",
)
require_contains(
    "scripts/sync-release-pr-generated.sh",
    'gh pr ready "${pr_number}" --undo',
    "release PR sync must force the release PR back to draft before generated artifact work",
)
require_contains(
    ".github/workflows/ci.yml",
    "pull_request_review",
    "the code-owner review of a generated release PR must be able to report its required contexts",
)
require_contains(
    "scripts/sync-release-pr-generated.sh",
    "--local-signed-sync",
    "release PR sync must retain an explicit offline local signed artifact sync fallback",
)
require_contains(
    "scripts/sync-release-pr-generated.sh",
    'artifact_sync_commit_message="fix(release): sync generated release artifacts"',
    "release PR sync must use one release-driving generated artifact sync commit message",
)
require_contains(
    "scripts/sync-release-pr-generated.sh",
    'artifact_sync_commit_body="[skip ci]"',
    "generated artifact commits must suppress redundant pull_request CI events",
)
require_contains(
    "scripts/render-release-artifact-sync-plan.py",
    '"body": args.body',
    "GitHub-created generated artifact commits must carry the automatic-event suppression marker",
)
require_contains(
    "scripts/sync-release-pr-generated.sh",
    '--body "${artifact_sync_commit_body}"',
    "release PR sync must pass the automatic-event suppression marker into the GitHub commit plan",
)
require_contains(
    "scripts/sync-release-pr-generated.sh",
    'git commit -m "${artifact_sync_commit_message}" -m "${artifact_sync_commit_body}"',
    "local signed release PR sync fallback must use normal local git commit signing configuration",
)
require_contains(
    "scripts/invoke-release-please-pr.mjs",
    '`${options.message}\\n\\n[skip ci]`',
    "release-please commits must suppress redundant pull_request CI events",
)
require_contains(
    "docs/release-process.md",
    "`pull_request_review: [submitted]`",
    "release runbook must document the code-owner review as the generated release PR's eligible event",
)
require_contains(
    "scripts/render-release-artifact-sync-plan.py",
    "createCommitOnBranch",
    "CI release PR sync must create generated artifact commits through GitHub server-side verified automation",
)
require_contains(
    "scripts/render-release-artifact-sync-plan.py",
    '"--no-renames"',
    "GitHub artifact plans must represent module-root moves as explicit additions and deletions",
)
require_contains(
    "scripts/sync-release-pr-generated.sh",
    "github-verified-api",
    "release PR sync self-test must prove CI selects the GitHub-verified API mode",
)
require_contains(
    "scripts/render-release-artifact-sync-plan.py",
    '"expectedHeadOid": args.expected_head',
    "GitHub API generated artifact sync must use optimistic expectedHeadOid concurrency",
)
require_contains(
    "scripts/sync-release-pr-generated.sh",
    "scripts/render-release-artifact-sync-plan.py",
    "release PR sync must use the shared fail-closed artifact plan renderer",
)
require_contains(
    "scripts/sync-release-pr-generated.sh",
    "gh api graphql --input",
    "CI generated artifact sync must send a GraphQL createCommitOnBranch mutation",
)
require_contains(
    "scripts/sync-release-pr-generated.sh",
    "verify_github_synced_head",
    "CI generated artifact sync must fetch and verify the GitHub-created commit before continuing",
)
require_contains(
    "scripts/sync-release-pr-generated.sh",
    "push_local_signed_release_artifact_sync",
    "release PR sync must isolate git push to the offline local signed fallback",
)
require_order_after(
    "scripts/sync-release-pr-generated.sh",
    'case "${sync_mode}" in',
    "local-signed)",
    "push_local_signed_release_artifact_sync",
    "only the local signed fallback may push a generated artifact commit",
)
require_order_after(
    "scripts/sync-release-pr-generated.sh",
    'case "${sync_mode}" in',
    "github-verified-api)",
    "commit_release_artifact_sync_via_github",
    "CI generated artifact sync must use GitHub API commit creation instead of git push",
)
require_contains(
    "scripts/sync-release-pr-generated.sh",
    'scripts/verify-release-branch-signatures.sh',
    "CI generated artifact sync must prove the new release branch commit is accepted by the signature gate",
)
require_contains(
    "scripts/sync-release-pr-generated.sh",
    '--range "${expected_head}..${new_head}"',
    "CI generated artifact sync signature proof must scan exactly the created commit range",
)
require_not_contains(
    "scripts/sync-release-pr-generated.sh",
    'git commit -S -m "fix(release): sync generated release artifacts"',
    "release PR sync must not force a bespoke CI signing path",
)
require_not_contains(
    "scripts/sync-release-pr-generated.sh",
    "gpg --import",
    "release PR sync must not import signing material",
)
require_not_contains(
    "scripts/sync-release-pr-generated.sh",
    "git config user.signingkey",
    "release PR sync must not set signing keys",
)
require_not_contains(
    "scripts/sync-release-pr-generated.sh",
    "git config gpg.program",
    "release PR sync must not replace the local signing program",
)
require_not_contains(
    "scripts/sync-release-pr-generated.sh",
    "git config commit.gpgsign true",
    "release PR sync must not mutate commit-signing configuration",
)
require_contains(
    "scripts/sync-release-pr-generated.sh",
    "git verify-commit HEAD",
    "release PR sync must verify generated artifact commit signatures before pushing",
)
require_contains(
    "scripts/sync-release-pr-generated.sh",
    "git log -1 --format=%G?",
    "release PR sync must report and gate the generated commit signature status",
)
require_contains(
    "scripts/sync-release-pr-generated.sh",
    "GitHub Actions must select createCommitOnBranch sync mode",
    "release PR sync self-test must prove CI uses GitHub-verified product automation instead of a manual stop",
)
require_contains(
    ".github/workflows/ci.yml",
    "scripts/verify-release-branch-signatures.sh",
    "release/security gates must scan branch signatures",
)
require_contains(
    "scripts/verify-release-branch-signatures.sh",
    "HISTORICAL_UNSIGNED_FIXTURE",
    "release signature gate must have a historical unsigned negative fixture",
)
require_contains(
    "scripts/verify-release-branch-signatures.sh",
    "github-verified",
    "release signature gate must distinguish GitHub-verified signatures from local signatures",
)
require_contains(
    "scripts/verify-release-branch-signatures.sh",
    "self-test:github-verified-fallback",
    "release signature gate self-test must prove GitHub verified-valid fallback without unsigned commits",
)
require_not_contains(
    "scripts/sync-release-pr-generated.sh",
    "Keep the PR ready only until the required check contexts exist",
    "release PR sync must not depend on recursive pull_request events from bot-authored PR mutations",
)
for workflow in (".github/workflows/prerelease-pr.yml", ".github/workflows/release-pr.yml"):
    require_not_contains(
        workflow,
        "  actions: write\n",
        "release PR workflow must not hold the dispatch scope its lane no longer uses",
    )
    require_not_contains(
        workflow,
        "statuses: write",
        "release PR workflow must not be able to self-attest protected release PR gate statuses",
    )
    require_order(
        workflow,
        "actions/setup-python",
        "Sync generated CDK artifacts on release PR",
        "release PR workflow must install Python before running the full release PR gate set",
    )
    require_step_contains(
        workflow,
        "Sync generated CDK artifacts on release PR",
        "GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}",
        "release PR artifact sync step must authenticate gh with the built-in token and no signing secrets",
    )
    require_order(
        workflow,
        "Draft-lock release PR before artifact setup",
        "actions/setup-go",
        "release PR workflow must draft-lock release PRs before installing artifact-generation toolchains",
    )
    require_order(
        workflow,
        "Draft-lock release PR before artifact setup",
        "Sync generated CDK artifacts on release PR",
        "release PR workflow must draft-lock release PRs before artifact sync",
    )
require_order(
    "scripts/sync-release-pr-generated.sh",
    'ensure_release_pr_is_draft "before generated artifacts are synced"',
    "scripts/update-cdk-generated.sh",
    "generated artifact sync must draft-lock the release PR before regenerating artifacts",
)
require_order_after(
    "scripts/sync-release-pr-generated.sh",
    'git switch --detach "${expected_head}"',
    "sync_stable_release_premain_manifest",
    "scripts/update-cdk-generated.sh",
    "stable premain manifest reset must happen before regenerating artifacts",
)
require_not_contains(
    "scripts/sync-release-pr-generated.sh",
    "git add -A",
    "stable release PR sync must stage the enumerated artifact paths, never a directory: `git add -A` "
    "over cdk/lib and cdk-go/apptheorycdk commits whatever the generation step left there",
)
require_contains(
    "scripts/sync-release-pr-generated.sh",
    'git add -- "${addition_paths[@]}"',
    "stable release PR sync must stage exactly the paths the artifact plan enumerates",
)
require_contains(
    "scripts/sync-release-pr-generated.sh",
    "the staged set does not equal the enumerated artifact plan",
    "stable release PR sync must fail closed when the staged set differs from the plan",
)
for generated_path in (
    ".release-please-manifest.premain.json",
    "cdk/.jsii",
    "cdk/lib",
    "cdk-go/go.mod",
    "cdk-go/go.sum",
    "cdk-go/apptheorycdk",
):
    require_contains(
        "scripts/sync-release-pr-generated.sh",
        generated_path,
        f"release PR sync must include {generated_path} in the generated artifact transaction",
    )
require_contains(
    "scripts/sync-release-pr-generated.sh",
    "bash scripts/verify-cdk-go.sh",
    "release PR sync must validate generated CDK Go bindings through the nested-module verifier",
)
require_not_contains(
    "scripts/sync-release-pr-generated.sh",
    "go test ./cdk-go/apptheorycdk",
    "release PR sync must not test the nested cdk-go package from the root Go module",
)
require_contains(
    "scripts/sync-release-pr-generated.sh",
    'synced_head="$(git rev-parse HEAD)"',
    "local signed release PR sync must capture the local signed generated-artifact head",
)
require_contains(
    "scripts/sync-release-pr-generated.sh",
    'synced_head="$(commit_release_artifact_sync_via_github "${expected_head}" "${repo}")"',
    "CI release PR sync must capture the GitHub-created generated-artifact head",
)
require_contains(
    "scripts/sync-release-pr-generated.sh",
    'synced_head="${expected_head}"',
    "release PR sync must preserve the fetched release PR head when generated artifacts are already current",
)
require_order(
    "scripts/sync-release-pr-generated.sh",
    'synced_head="$(commit_release_artifact_sync_via_github "${expected_head}" "${repo}")"',
    'verify_github_synced_head "${expected_head}" "${synced_head}" "${repo}"',
    "CI release PR sync must verify the GitHub-created generated-artifact head before waiting for it",
)
require_order(
    "scripts/sync-release-pr-generated.sh",
    'verify_github_synced_head "${expected_head}" "${synced_head}" "${repo}"',
    'wait_for_pr_head "${synced_head}"',
    "release PR sync must prove the GitHub-created commit signature before checking independent CI",
)
for producer, ready_step in (
    (".github/workflows/prerelease-pr.yml", "Mark the generated release PR ready for code-owner review"),
    (".github/workflows/release-pr.yml", "Mark the generated release PR ready for code-owner review"),
):
    require_order(
        producer,
        "Sync generated CDK artifacts on release PR",
        ready_step,
        f"{producer} must finish the generated-artifact sync before it hands the pull request to the code-owner review",
    )
    require_step_contains(
        producer,
        ready_step,
        'gh pr ready "${RELEASE_PR_NUMBER}"',
        "generated release PR producers must release the draft lock for the code-owner review",
    )
    require_step_contains(
        producer,
        ready_step,
        "restored the draft lock",
        "generated release PR producers must restore the draft lock if the head moves while marking ready",
    )
    require_not_contains(
        producer,
        "gh workflow run",
        "generated release PR producers must not dispatch the verifying workflow; only an eligible event counts",
    )
    require_not_contains(
        producer,
        "sync-release-pr-checks.sh",
        "generated release PR producers must not resurrect the removed self-dispatch lane",
    )
    require_not_contains(
        producer,
        "  actions: write\n",
        "generated release PR producers must not hold the dispatch scope they no longer use",
    )

require_not_contains(
    ".github/workflows/ci.yml",
    "scripts/resolve-release-pr-head.sh",
    "the dispatch-only head resolver must not return to the release CI lane",
)
require_contains(
    "scripts/sync-release-pr-generated.sh",
    'gh pr ready "${pr_number}" --undo',
    "release PR sync must keep the release pull request draft-locked while artifacts are generated",
)
require_contains(
    "scripts/sync-release-pr-generated.sh",
    "classify_gh_failure",
    "release PR sync must classify auth, not-found and transient gh failures distinctly",
)
require_contains(
    "scripts/sync-release-pr-generated.sh",
    "already merged at the generated-artifact head",
    "release PR sync must treat an externally merged synced PR as a benign terminal state",
)
require_not_contains(
    "scripts/sync-release-pr-generated.sh",
    "--finalize-only",
    "generated release PR recovery must not depend on a human-triggered finalize dispatch",
)

delegate(["bash", "scripts/verify-branch-version-sync.sh", "--self-test"])
delegate(["bash", "scripts/verify-release-pr-postcondition.sh", "--self-test"])
delegate(["bash", "scripts/publish-go-module-tags.sh", "--self-test"])
delegate(["bash", "scripts/verify-go-module-tags.sh", "--self-test"])
delegate(["bash", "scripts/render-release-notes.sh", "--self-test"])
delegate(["bash", "scripts/sync-release-pr-generated.sh", "--self-test"])
delegate(["bash", "scripts/verify-release-please-token-safety.sh"])
# Release PR generation walks the target branch ten commits per GraphQL page, so
# a 300-commit promotion needs ~33 pages. Pinned release-please retries only a
# 502, so one 503/504 page used to fail the whole lane and no release PR was ever
# created. The launcher's request-level retry is the only thing standing between
# a transient GitHub page failure and a dead release lane: its transport test
# proves a retried page, one shared per-page budget for both retry loops, no retry
# of a 4xx, no retry of a write, and that the retry is installed before
# @octokit/graphql captures the transport it walks history with.
delegate(["node", "scripts/test-release-please-transient-retry.mjs"])
# A failed release-please run must not borrow an older open release PR: the
# inherited fallback exited 0 whenever any draft release PR was open, so a
# terminal failure (persistent 5xx, 404/422 config error) went green without
# refreshing it. The lane test runs the real wrapper against a stub launcher and
# a fake gh and proves the failed-run rule, the unreadable pre-run listing and
# every ordinary success path (created, refreshed, already up to date, none).
delegate(["bash", "scripts/test-release-please-pr-lane.sh"])
require_contains(
    "scripts/run-release-please-pr.sh",
    'release_pr_list_state="" # found | none | error',
    "the pre-run release PR read must distinguish 'there is no open release PR' from 'the release PR list could not be read', or a transient read failure looks like an empty baseline",
)
require_contains(
    "scripts/run-release-please-pr.sh",
    "this run has no positive evidence that it completed the release PR write",
    "a failed release-please run must fail the lane: release-please pushes the release branch before it writes the pull request, so a moved head proves half a refresh and an open PR proves only that an earlier run created it",
)
require_not_contains(
    "scripts/run-release-please-pr.sh",
    "release_pr_created_or_refreshed",
    "a failed release-please run must not be credited with a release PR write it cannot prove",
)
require_contains(
    "scripts/run-release-please-pr.sh",
    "prior_pr_head=\"$(release_pr_head \"${prior_pr_number}\")\"",
    "the wrapper must capture the release PR head before release-please runs, or a refresh cannot be proven",
)
# The retry is only worth anything if it is narrow and installed on time, so pin
# the policy itself: the transient status set, the bounded budget and capped
# backoff, the write guard, and the load-order contract.
require_contains(
    "scripts/invoke-release-please-pr.mjs",
    "const TRANSIENT_STATUSES = new Set([500, 502, 503, 504]);",
    "release PR transport retry must cover the transient 5xx answers and no client error",
)
require_contains(
    "scripts/invoke-release-please-pr.mjs",
    "const TRANSPORT_MAX_ATTEMPTS = 5;",
    "release PR transport retry must stay a bounded attempt budget",
)
require_contains(
    "scripts/invoke-release-please-pr.mjs",
    "const TRANSPORT_RETRY_MAX_DELAY_MS = 4000;",
    "release PR transport retry must cap its backoff",
)
require_contains(
    "scripts/invoke-release-please-pr.mjs",
    "const GRAPHQL_WRITE = /^(mutation|subscription)\\b/;",
    "release PR transport retry must never replay a GraphQL write",
)
require_contains(
    "scripts/invoke-release-please-pr.mjs",
    "carryEndpoint(inheritedDefaults, request);",
    "release PR transport retry must classify the merged endpoint, not only the call-time arguments: Octokit endpoint methods bind method and URL with request.defaults()",
)
require_contains(
    "scripts/invoke-release-please-pr.mjs",
    "if (error.status === RELEASE_PLEASE_OWNED_STATUS && target.graphql === true) {",
    "a GraphQL 502 belongs to release-please's own six-attempt loop: retrying it in the launcher too multiplies the two budgets into thirty requests for one page",
)
require_contains(
    "scripts/invoke-release-please-pr.mjs",
    "const PAGE_WIRE_BUDGET = 6;",
    "the per-page ceiling must be one shared budget: a mixed 502/504 page restarts each loop in turn, which measured twelve requests on one cursor against a documented six",
)
require_contains(
    "scripts/invoke-release-please-pr.mjs",
    "    claimWireAttempt(pageKey);",
    "the page budget must be claimed before every wire attempt, whichever loop is retrying",
)
require_contains(
    "scripts/invoke-release-please-pr.mjs",
    "      releasePageBudget(pageKey);",
    "a successful response must refill the page budget, or a long walk with one bad page fails early",
)
require_contains(
    "scripts/invoke-release-please-pr.mjs",
    "const UNCLASSIFIED_PAGE_KEY = \"unclassified request\";",
    "a call shape nothing classifies must share one fail-closed page budget instead of running untracked",
)
require_contains(
    "scripts/invoke-release-please-pr.mjs",
    "function requestPageKey(request, document) {",
    "the page budget must be keyed to one logical page, or two concurrent reads (release-please loads the config and the manifest with Promise.all) are charged to one six and both fourth attempts are suppressed",
)
require_contains(
    "scripts/invoke-release-please-pr.mjs",
    "after-cursor ${request.cursor}",
    "a GraphQL page must be keyed to its history cursor: release-please halves num while retrying one cursor, and a mixed 502/504 page must still cost a single six",
)
require_contains(
    "scripts/invoke-release-please-pr.mjs",
    "function resolvedRoute(request) {",
    "a REST page key must name the endpoint the wire request reaches, not the shared route template: the config and manifest blob reads differ only in the path parameter",
)
require_contains(
    "scripts/invoke-release-please-pr.mjs",
    "cachedModule.exports = wrappedExports;",
    "the retry must replace the cached module exports object, the only seam @octokit's getter-only interop export leaves",
)
require_contains(
    "scripts/invoke-release-please-pr.mjs",
    "pinned release-please request transport could not be wrapped",
    "a retry that does not reach release-please's own transport must fail closed instead of silently not retrying",
)
for release_pr_workflow in (".github/workflows/prerelease-pr.yml", ".github/workflows/release-pr.yml"):
    require_contains(
        release_pr_workflow,
        "scripts/run-release-please-pr.sh",
        "the transient-retry coverage must reach both release PR lanes through the shared wrapper",
    )
require_order(
    "scripts/invoke-release-please-pr.mjs",
    "installTransientRequestRetry(releasePleasePackageRoot, releasePleaseModule)",
    "const { parser } = require(releasePleaseModule)",
    "the request retry must be installed before release-please loads: @octokit/graphql captures the transport when it loads",
)
# The staging release-eligibility predicate carries the opt-in post-release main
# back-merge exemption; its self-test proves the exemption stays narrow (a
# chore-only feature PR, a lookalike or forked head ref, and a non-main push
# merge all still fail).
delegate(["bash", "scripts/verify-release-eligibility.sh", "--self-test"])

# Release-driven generated messages: both lanes must render a fix-type release PR
# title (which pinned release-please also uses as the release-branch commit
# message), the artifact sync commit must stay release-driving, and the release
# PR postcondition must bind those exact messages. The predicates must not
# classify subjects, and promotion eligibility must evaluate only its supplied
# range rather than local tag names.
for lane_config in ("release-please-config.premain.json", "release-please-config.json"):
    require_contains(
        lane_config,
        '"pull-request-title-pattern": "fix${scope}: release${component} ${version}"',
        "release lane config must generate a release-driving fix-type release PR title and commit subject",
    )
    require_contains(
        lane_config,
        '"draft": true',
        "release lane config must keep the generated GitHub release draft until publish",
    )
for release_predicate in (
    "scripts/verify-release-eligibility.sh",
    "scripts/verify-release-pr-postcondition.sh",
    "scripts/verify-release-publish-postcondition.sh",
):
    require_not_contains(
        release_predicate,
        "filter-user-facing",
        "release predicates must not exempt commit subjects from release readiness",
    )
    require_not_contains(
        release_predicate,
        "release-automation-commits.py",
        "release predicates must not classify generated commit subjects",
    )
require_contains(
    "scripts/verify-release-pr-postcondition.sh",
    "release-generated-messages.py",
    "release PR postcondition must bind the generated title to the lane config",
)
require_contains(
    "scripts/verify-release-pr-postcondition.sh",
    "render-title",
    "release PR postcondition must render the generated title from the lane config",
)
require_contains(
    "scripts/verify-release-pr-postcondition.sh",
    "messageHeadline",
    "release PR postcondition must prove the release-branch commit subject",
)
require_contains(
    "scripts/verify-release-pr-postcondition.sh",
    '"fix(${base_branch}): "',
    "release PR postcondition must require the exact main/premain scope",
)
require_not_contains(
    "scripts/verify-release-eligibility.sh",
    "git tag --list",
    "promotion eligibility must evaluate only its supplied range, not local tag names",
)
# The release line is a committed declaration, not a remembered pin.
# Pinned release-please@17.11.2 takes the major from a `!` marker
# (`build/src/versioning-strategies/prerelease.js` `determineReleaseType`, and
# `.../default.js` for the stable lane), and this repository's markers are
# permanent history: 7.5.0-rc.1, 7.6.0 and 7.7.0 each needed a hand-added
# `Release-As:` trailer, and the lane that forgot it generated `8.0.0-rc`
# (#1364) and re-broke the CDK artifact sync. No release-please config key can
# demote that (the schema is additionalProperties: false, the pre-major flags
# only apply below 1.0.0, `always-bump-minor` preserves the prerelease and would
# re-bump the line on every RC, and an unknown `versioning` name throws in
# build/src/factories/versioning-strategy-factory.js, which the publish lanes hit
# too). The supported override is the explicit version the stable lane already
# used, so both lanes now compute it from .github/release-lane.json.
_lane_declaration = json.loads(read_text(".github/release-lane.json"))
_release_lines = _lane_declaration.get("releaseLines") or {}
for _channel, _config, _manifest in (
    (
        "premain",
        "release-please-config.premain.json",
        ".release-please-manifest.premain.json",
    ),
    ("main", "release-please-config.json", ".release-please-manifest.json"),
):
    _entry = _release_lines.get(_channel) or {}
    if _entry.get("maxBump") not in ("patch", "minor", "major"):
        raise SystemExit(
            f"release-workflows: FAIL (releaseLines.{_channel} must declare maxBump patch|minor|major; "
            "without it the generated release PR has no version contract)"
        )
    if _entry.get("config") != _config or _entry.get("manifest") != _manifest:
        raise SystemExit(
            f"release-workflows: FAIL (releaseLines.{_channel} must name {_config} and {_manifest}; "
            "the declared line must read that lane's own release-please configuration)"
        )
require_contains(
    "scripts/compute-release-line-version.sh",
    'release_lines = lane_doc.get("releaseLines") or {}',
    "the version computer must read the committed release line declaration",
)
require_contains(
    "scripts/compute-release-line-version.sh",
    'max_bump = lane.get("maxBump")',
    "the version computer must cap its bump at the declared line",
)
require_step_contains(
    ".github/workflows/prerelease-pr.yml",
    "Compute the declared prerelease line version",
    "scripts/compute-release-line-version.sh --channel premain",
    "the prerelease lane must compute its candidate from the declared release line",
)
require_order(
    ".github/workflows/prerelease-pr.yml",
    "Compute the declared prerelease line version",
    "Release Please (PR only)",
    "the prerelease lane must declare the version before release-please renders the pull request",
)
require_step_contains(
    ".github/workflows/prerelease-pr.yml",
    "Release Please (PR only)",
    '--release-as "${RELEASE_AS}"',
    "the prerelease lane must hand release-please the declared version instead of recomputing a major",
)
require_contains(
    ".github/workflows/prerelease-pr.yml",
    "RELEASE_AS: ${{ steps.line_version.outputs.version }}",
    "the prerelease lane must feed the declared version to the release-please wrapper",
)
require_step_contains(
    ".github/workflows/release-pr.yml",
    "Compute release-as (declared release line)",
    "scripts/compute-release-line-version.sh --channel main",
    "the stable lane must compute its version from the same declared release line",
)
require_order(
    ".github/workflows/release-pr.yml",
    "Compute release-as (declared release line)",
    "Release Please (PR only) (aligned)",
    "the stable lane must declare the version before release-please renders the pull request",
)
require_step_contains(
    ".github/workflows/release-pr.yml",
    "Release Please (PR only) (aligned)",
    '--release-as "${RELEASE_AS}"',
    "the stable lane must hand release-please the declared version",
)
require_not_contains(
    ".github/workflows/release-pr.yml",
    "Compute release-as (align to premain RC)",
    "the stable lane must not carry an inline version computation beside the declared release line",
)
require_not_contains(
    "scripts/compute-release-line-version.sh",
    "gh ",
    "the version computer must stay offline: local git and committed configuration only",
)
# The offline regression that proves it: a recorded prerelease history with
# released `!` markers computes 7.x, keeps the patch line for fixes, advances
# only the RC counter mid-cycle, and can only leave the line through a declared
# maxBump change.
delegate(["bash", "scripts/test-release-line-version.sh"])
delegate(["bash", "scripts/verify-release-generated-messages.sh"])
# The counts are printed because they are the claim: a step that reads release
# state without a token is the incident this verifier exists to catch, and "how
# many steps carry one, asserted over how many scripts" is the evidence that the
# assertion is not vacuous.
print(
    "release-workflows: PASS (GH_TOKEN asserted on "
    + ", ".join(f"{len(steps)} {channel} release steps" for channel, steps in token_steps_by_lane.items())
    + f"; {len(LANE_SCRIPTS)} lane scripts resolved by path and read by contents; "
    + f"go-version \"{PINNED_GO}\" declared by every job that can reach go: "
    + "; ".join(
        f"{channel} " + ", ".join(f"{job} ({step})" for job, step in jobs)
        for channel, jobs in toolchain_jobs.items()
    )
    + ")"
)
PY
