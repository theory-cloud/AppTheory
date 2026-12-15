#!/usr/bin/env bash
# Purpose: verify GitHub release workflows preserve the immutable release contract.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

python3 - <<'PY'
import json
import os
import subprocess
import re
from pathlib import Path

# Every file this verifier reads goes through `read_text`, which records the path.
# The recorded set is the truth about what a definition location must carry: the
# materialization step's required-present list is pinned to it in both
# directions, so a read added here without a matching name fails this verifier,
# and a name nobody reads fails it too. The assertion at the end of the file
# checks that no read bypasses this function.
READ_PATHS = []


def read_text(path) -> str:
    name = Path(path).as_posix()
    if name not in READ_PATHS:
        READ_PATHS.append(name)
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


PAIRING_SCRIPT = "verify-release-pairing.sh"

# The one place the publisher uploads a draft asset. The function that does the
# retrying is defined above the build, so the ordering assertions below pin the
# invocation that actually runs rather than the helper's body.
DRAFT_UPLOAD_CALL_SITE = 'if ! upload_draft_asset "${asset_path}"; then'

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
    "scripts/verify-release-publish-postcondition.sh",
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
    "Verify branch version sync (release preflight)",
    "Release Please (Prerelease)",
    "prerelease creation must fail closed on stale branch release state before release-please can publish",
)
require_order(
    ".github/workflows/release.yml",
    "Verify branch version sync (stable release preflight)",
    "Release Please (Stable)",
    "stable release creation must fail closed on stale branch release state before release-please can publish",
)
require_order(
    ".github/workflows/prerelease.yml",
    "Release Please (Prerelease)",
    "Verify prerelease publish postcondition",
    "prerelease publisher must validate release-please outputs before asset publishing",
)
require_order(
    ".github/workflows/release.yml",
    "Release Please (Stable)",
    "Verify stable publish postcondition",
    "stable publisher must validate release-please outputs before asset publishing",
)
for workflow in (".github/workflows/prerelease.yml", ".github/workflows/release.yml"):
    require_contains(
        workflow,
        "concurrency:\n  group: release-publisher-${{ github.repository }}\n  cancel-in-progress: false",
        "release publisher workflows must share one non-cancelling concurrency group",
    )

# THE-3780 rows 04 and 68: a publisher must not create a tag or an asset for a
# tree whose reviewed records are absent or stale. The stable lane keeps its own
# step name so the guard can pin it before release-please runs at all.
require_order(
    ".github/workflows/release.yml",
    "Verify the release commit's recorded evidence (stable release preflight)",
    "Release Please (Stable)",
    "a stable release must verify the released tree's recorded evidence before release-please can tag it",
)
require_order(
    ".github/workflows/prerelease.yml",
    "Verify the release commit's recorded evidence (release preflight)",
    "Release Please (Prerelease)",
    "a prerelease must verify the released tree's recorded evidence before release-please can tag it",
)
for workflow, step in (
    (".github/workflows/release.yml", "Verify the release commit's recorded evidence (stable release preflight)"),
    (".github/workflows/prerelease.yml", "Verify the release commit's recorded evidence (release preflight)"),
):
    for gate in ("rubric", "deterministic-builds", "security-refresh"):
        require_step_contains(
            workflow,
            step,
            f"--gate {gate} --profile default",
            f"{step} must verify the {gate} record for the released tree",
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
# The publisher used to carry an unclassified "existing-tag upload" dispatch path
# on the stable lane and none on the prerelease lane. A recovery that publishes
# without the phase decision and without the evidence preflight is the gate hole
# this state machine closes, so both shapes are forbidden on both lanes.
for workflow in (".github/workflows/prerelease.yml", ".github/workflows/release.yml"):
    require_not_contains(
        workflow,
        "assets-only",
        "a dispatch must be classified by commit provenance like a push; there is no unclassified asset-upload phase",
    )
    require_job_not_contains(
        workflow,
        "release-please",
        "github.ref ==",
        "the publisher job's steps must not be conditioned on a branch ref; the phase decision admits a push and a "
        "recovery dispatch at the same recorded merge, so the preflight runs on every publishing path",
    )
    require_not_contains(
        workflow,
        "inputs.tag_name != ''",
        "a tag_name input must never select a publication path that skips the phase decision and the preflight",
    )
    require_not_contains(
        workflow,
        "Upload assets for existing tag release",
        "existing-tag uploads must go through the state machine and the evidence preflight, not a bespoke step",
    )
require_not_contains(
    ".github/workflows/release.yml",
    "ref: ${{ steps.release.outputs.tag_name }}",
    "stable release asset build must not assume release-please draft releases have materialized git tags",
)
for workflow in (".github/workflows/prerelease.yml", ".github/workflows/release.yml"):
    require_contains(
        workflow,
        '"${RELEASE_DEFINITION_DIR}/scripts/publish-release-assets.sh" "${TAG_NAME}"',
        "release workflows must publish assets through the shared draft-release-safe path",
    )
    require_not_contains(
        workflow,
        "make rubric",
        "release publisher workflows must use release hygiene and publish postconditions instead of the full rubric",
    )
for workflow, channel in (
    (".github/workflows/prerelease.yml", "prerelease"),
    (".github/workflows/release.yml", "stable"),
):
    require_contains(
        workflow,
        "scripts/classify-release-phase.sh",
        "release publishers must classify generation versus publication from commit provenance",
    )
    require_contains(
        workflow,
        f"--channel {channel}",
        "release publishers must classify their own channel, not a caller-supplied one",
    )
    require_job_contains(
        workflow,
        "release-phase",
        "scripts/classify-release-phase.sh",
        "the release phase job must own the generation/publication decision",
    )
    require_job_contains(
        workflow,
        "release-please",
        "needs: release-phase",
        "the publisher job must consume the phase decision",
    )
    require_job_contains(
        workflow,
        "release-please",
        "needs.release-phase.outputs.phase",
        "the publisher job must run only in the publish phase",
    )
    require_order(
        workflow,
        "release-phase:",
        "release-please:",
        "the phase decision must be declared before the publisher job",
    )
    require_order(
        workflow,
        "Classify release phase",
        "verify-release-publish-postcondition.sh",
        "the publisher must keep the publish postcondition after phase classification",
    )
    require_contains(
        workflow,
        "the generation lane owns it and nothing is published",
        "a generation-phase push must record that nothing is published",
    )
for needle, description in (
    ("merged_at", "phase authority must require a merged pull request"),
    ('merge_commit_sha', "phase authority must bind the recorded merge commit"),
    ('head_ref.get("repo")', "phase authority must require the trusted head repository"),
    ("ambiguous provenance", "phase authority must fail closed on ambiguous provenance"),
    ("publication is not due", "generation phase must be distinguishable from a failed publish"),
):
    require_contains("scripts/classify-release-phase.sh", needle, description)
require_contains(
    ".github/workflows/prerelease.yml",
    "needs.release-phase.outputs.phase == 'publish'",
    "the prerelease publisher must run only in the publish phase",
)
require_contains(
    ".github/workflows/release.yml",
    "needs.release-phase.outputs.phase == 'publish'",
    "the stable publisher must run only in the publish phase, exactly like the prerelease publisher",
)
require_contains(
    "scripts/verify-release-publish-postcondition.sh",
    "release-publish-postcondition: recovery",
    "a genuine publish no-op must name a usable recovery action",
)
require_contains(
    ".github/workflows/prerelease.yml",
    '"${RELEASE_DEFINITION_DIR}/scripts/verify-release-publish-postcondition.sh" prerelease',
    "prerelease publisher must fail closed when a generated RC release PR merge does not create an RC release",
)
require_contains(
    ".github/workflows/release.yml",
    '"${RELEASE_DEFINITION_DIR}/scripts/verify-release-publish-postcondition.sh" stable',
    "stable publisher must fail closed when a generated stable release PR merge does not create a stable release",
)
require_contains(
    ".github/workflows/prerelease.yml",
    "Recover or verify existing prerelease",
    "prerelease reruns must recover drafts and verify already-published immutable releases",
)
require_contains(
    ".github/workflows/release.yml",
    "Recover or verify existing stable release",
    "stable reruns must recover drafts and verify already-published immutable releases",
)

# --- the publisher's recovery state machine ------------------------------
#
# A failed publication leaves the expected tag in one of four states, and both
# lanes must act on the same one. scripts/classify-release-state.sh is the only
# authority; the publish postcondition consults it to decide whether the job
# continues, and the recover step consults it to decide what to do. Neither a
# workflow nor a second classifier may restate the decision.
for needle, description in (
    ("published verify", "the state machine must admit a published release as a legitimate no-op"),
    ("draft recover", "the state machine must admit a stranded draft release for recovery"),
    ("nothing create", "the state machine must admit creation, and only through a dispatch naming the tag"),
    ("nothing refuse", "a push that finds no release and no tag must still fail closed"),
    ("elsewhere refuse", "a tag or a release at another commit must be refused by name"),
):
    require_contains("scripts/classify-release-state.sh", needle, description)
require_contains(
    "scripts/classify-release-state.sh",
    "--expected-commit",
    "every classification must be bound to the recorded release merge commit, never a branch tip",
)
require_not_contains(
    "scripts/classify-release-state.sh",
    "git push",
    "the state machine observes and decides; it never writes a ref",
)
require_contains(
    "scripts/verify-release-publish-postcondition.sh",
    '"${script_dir}/classify-release-state.sh"',
    "the publish postcondition must act on the named state instead of failing every release-please no-op",
)
require_contains(
    "scripts/verify-release-publish-postcondition.sh",
    "the recovery did not publish",
    "the complete leg must require the published state, so a recovery that does nothing cannot pass the closure gate",
)
require_contains(
    "scripts/recover-release-publish.sh",
    '"${script_dir}/classify-release-state.sh"',
    "the recover step must act on the same state authority as the postcondition",
)
require_contains(
    "scripts/recover-release-publish.sh",
    '"${script_dir}/publish-release-tag.sh"',
    "the nothing state must create the tag through the create-only tag transaction",
)
require_contains(
    "scripts/publish-release-tag.sh",
    '"${target}:refs/tags/${tag}"',
    "the tag creator must push the exact recorded commit onto the tag ref",
)
for forbidden in ("push --force", "push -f", "update-ref -d", "tag -d", "release delete"):
    require_not_contains(
        "scripts/publish-release-tag.sh",
        forbidden,
        "the tag creator must never move, force or delete a ref",
    )
# The upload retry: bounded, decided by a narrow transient predicate, and unable
# to publish a partial set afterwards.
require_contains(
    "scripts/publish-release-assets.sh",
    "upload_max_attempts=3",
    "the upload retry must stay bounded so a publisher job never approaches the job timeout",
)
require_contains(
    "scripts/publish-release-assets.sh",
    "release not found|HTTP 5[0-9][0-9]",
    "the upload retry must repeat only a transient answer: release-not-found and 5xx, never a 4xx",
)
require_contains(
    "scripts/publish-release-assets.sh",
    DRAFT_UPLOAD_CALL_SITE,
    "the only draft upload path must be the bounded-retry helper",
)
require_contains(
    "scripts/publish-release-assets.sh",
    "assert_draft_uploaded_asset_set",
    "a retried upload must verify the exact uploaded set before the release becomes public",
)
# Both lanes: the same dispatch recovery, the same recover condition, the same
# preflight before anything publishes.
for workflow, channel, recover_step in (
    (
        ".github/workflows/prerelease.yml",
        "prerelease",
        "Recover or verify existing prerelease",
    ),
    (
        ".github/workflows/release.yml",
        "stable",
        "Recover or verify existing stable release",
    ),
):
    require_contains(
        workflow,
        "workflow_dispatch:\n    inputs:",
        f"the {channel} publisher must carry the dispatch recovery, not only the stable lane",
    )
    require_contains(
        workflow,
        "tag_name:",
        f"the {channel} dispatch must let the recovery name the expected release tag",
    )
    require_step_contains(
        workflow,
        "Classify release phase",
        "--event-name",
        f"the {channel} dispatch must be classified by commit provenance exactly like a push",
    )
    classify_block = step_block(read_text(workflow), "Classify release phase")
    if "if:" in classify_block:
        raise SystemExit(
            f"release-workflows: FAIL (the {channel} phase decision must not be conditional; a dispatch that "
            "skips classification is an unclassified publication path)"
        )
    require_step_contains(
        workflow,
        recover_step,
        f'"${{RELEASE_DEFINITION_DIR}}/scripts/recover-release-publish.sh" {channel}',
        f"the {channel} recover step must act on the shared state machine",
    )
    require_step_contains(
        workflow,
        recover_step,
        "release_created != 'true'",
        f"the {channel} recover step must run whenever release-please did not create the release, which is exactly "
        "the state a failed publication leaves",
    )
    recover_block = step_block(read_text(workflow), recover_step)
    if "github.ref ==" in recover_block:
        raise SystemExit(
            f"release-workflows: FAIL (the {channel} recover step must not be conditioned on a branch ref; a "
            "recovery dispatch is admitted by the phase decision at the recorded release merge)"
        )
    require_order(
        workflow,
        "Verify the release commit's recorded evidence",
        f'"${{RELEASE_DEFINITION_DIR}}/scripts/recover-release-publish.sh" {channel}',
        f"the {channel} recovery must run after the same evidence preflight the push path runs, so no path "
        "publishes a tree whose records are stale",
    )
    require_order(
        workflow,
        "Verify the release commit's recorded evidence",
        '"${RELEASE_DEFINITION_DIR}/scripts/publish-release-assets.sh" "${TAG_NAME}"',
        f"no {channel} publishing path may run before the evidence preflight",
    )
require_contains(
    ".github/workflows/release.yml",
    "TAG_NAME: ${{ inputs.tag_name || steps.release.outputs.tag_name }}",
    "the stable recovery must act on the tag the dispatch names, defaulting to the tag release-please reported",
)
require_contains(
    ".github/workflows/prerelease.yml",
    "TAG_NAME: ${{ inputs.tag_name || steps.release.outputs.tag_name }}",
    "the prerelease recovery must act on the tag the dispatch names, defaulting to the tag release-please reported",
)

# --- the dispatch names the recorded release merge it recovers ------------
#
# A dispatch runs the workflow definition at a branch or tag ref, so the commit
# it stands on is that ref's head - and the head moves. After a promotion it is
# the promotion merge, which the phase classifier answers honestly as generation
# phase, so the stranded release cannot be recovered at all; a re-run cannot
# help because it reuses the workflow definition from the original run's commit.
# Both lanes therefore accept the recorded release merge as `release_commit`,
# resolve it before anything reads release state, check it out, and classify
# *that* commit. The proof does not weaken: it is still GitHub's
# commit-to-pull-request provenance, applied to the named commit.
for workflow, channel, evidence_step, checkout_step, agree_step in (
    (
        ".github/workflows/prerelease.yml",
        "prerelease",
        "Verify the release commit's recorded evidence (release preflight)",
        "Verify the checkout is the release commit (release preflight)",
        "Verify the dispatch inputs agree (release preflight)",
    ),
    (
        ".github/workflows/release.yml",
        "stable",
        "Verify the release commit's recorded evidence (stable release preflight)",
        "Verify the checkout is the release commit (stable release preflight)",
        "Verify the dispatch inputs agree (stable release preflight)",
    ),
):
    require_contains(
        workflow,
        "      release_commit:\n",
        f"the {channel} dispatch must be able to name the recorded release merge it recovers; the ref's head "
        "moves past that commit and a dispatch at a moved head publishes nothing",
    )
    require_job_contains(
        workflow,
        "release-phase",
        "commit: ${{ steps.resolve.outputs.commit }}",
        f"the {channel} phase job must hand the resolved release commit to the publisher",
    )
    require_step_contains(
        workflow,
        "Resolve the release commit (release phase)",
        '--release-commit "${RELEASE_COMMIT_INPUT}"',
        f"the {channel} dispatch input must reach the resolver",
    )
    require_step_contains(
        workflow,
        "Resolve the release commit (release phase)",
        '--head "${GITHUB_SHA}"',
        f"the {channel} resolver must fall back to the run head when the dispatch names no commit",
    )
    require_step_contains(
        workflow,
        "Resolve the release commit (release phase)",
        "--event-name",
        f"the {channel} resolver must know whether this run is a push or a recovery dispatch",
    )
    require_step_contains(
        workflow,
        "Resolve the release commit (release phase)",
        f"--channel {channel}",
        f"the {channel} resolver must resolve for its own lane",
    )
    resolve_block = step_block(read_text(workflow), "Resolve the release commit (release phase)")
    if "if:" in resolve_block:
        raise SystemExit(
            f"release-workflows: FAIL (the {channel} release commit must be resolved unconditionally; a "
            "conditional resolution is an unclassified publication path)"
        )
    require_step_contains(
        workflow,
        "Classify release phase",
        '--head "${RELEASE_COMMIT}"',
        f"the {channel} phase decision must classify the commit the run acts on, not the dispatch ref's head",
    )
    classify_block = step_block(read_text(workflow), "Classify release phase")
    if "GITHUB_SHA" in classify_block:
        raise SystemExit(
            f"release-workflows: FAIL (the {channel} phase decision still classifies GITHUB_SHA; after a "
            "promotion that is the promotion merge, so a recovery naming the recorded release merge would be "
            "answered as generation phase and publish nothing)"
        )
    require_order(
        workflow,
        "Resolve the release commit (release phase)",
        "Classify release phase",
        f"the {channel} run must settle the commit it acts on before classifying it",
    )
    # The phase job stands on the definition tree - the tree its scripts come
    # from - and never checks the release commit out: the phase decision is
    # GitHub's provenance for the named commit and reads no checkout. The single
    # checkout of the release commit is the publisher's, below.
    require_not_contains(
        workflow,
        "ref: ${{ steps.resolve.outputs.commit }}",
        f"the {channel} phase job must not check the release commit out; it stands on the definition tree, whose "
        "scripts it runs, and classifies the named commit from provenance",
    )
    require_step_contains(
        workflow,
        "Fetch the named release commit (release phase)",
        '"${RELEASE_COMMIT_INPUT}"',
        f"the {channel} phase job must fetch a named commit it does not already carry, without checking it out",
    )
    require_contains(
        workflow,
        "ref: ${{ needs.release-phase.outputs.commit }}",
        f"the {channel} publisher must publish the tree the phase job proved, so the checkout is that commit",
    )
    require_step_contains(
        workflow,
        checkout_step,
        "git rev-parse HEAD",
        f"the {channel} publisher must prove its checkout is the resolved release commit",
    )
    require_step_contains(
        workflow,
        checkout_step,
        '"${RELEASE_COMMIT}"',
        f"the {channel} checkout proof must name the resolved commit",
    )
    require_order(
        workflow,
        checkout_step,
        evidence_step,
        f"the {channel} evidence preflight must read the named commit's records, before any publish step",
    )
    require_step_contains(
        workflow,
        agree_step,
        f'"${{RELEASE_DEFINITION_DIR}}/scripts/verify-release-dispatch-inputs.sh"',
        f"the {channel} publisher must reconcile tag_name with the checked-out tree's VERSION",
    )
    require_step_contains(
        workflow,
        agree_step,
        f"--channel {channel}",
        f"the {channel} agreement must be read for its own lane",
    )
    require_order(
        workflow,
        agree_step,
        evidence_step,
        f"the {channel} inputs must agree before the evidence preflight and before release-please runs",
    )
    require_order(
        workflow,
        agree_step,
        "Release Please (",
        f"the {channel} inputs must agree before release-please can create anything",
    )
    require_step_contains(
        workflow,
        evidence_step,
        "verify-gate.sh --gate rubric",
        f"the {channel} named commit's records must be verified before it publishes, on every path",
    )
# --- the two trees ---------------------------------------------------------
#
# A publication runs on two trees when the dispatch names a commit the dispatch
# ref has moved past, and on one tree - the same commit - when it does not. The
# definition tree (`github.sha`) supplies every release *script*, because the
# release a recovery acts on may predate them (the stranded RC at f2bedd64 has
# none of the publisher's current scripts, so a run that took its own code from
# that tree could not recover it). The release tree - the commit the run acts on,
# checked out as the workspace - supplies every *fact* about the release.
# The phase job's own scripts run on the definition tree by construction - its
# checkout is the ref head and it never checks the release commit out - so they
# are invoked relative to that workspace, with no directory prefix.
PHASE_SCRIPTS = (
    "resolve-release-commit.sh",
    "classify-release-phase.sh",
)
# Everything the publisher invokes is materialized from the definition tree.
DEFINITION_SCRIPTS = (
    "verify-release-dispatch-inputs.sh",
    "verify-release-publish-postcondition.sh",
    "classify-release-state.sh",
    "recover-release-publish.sh",
    "publish-release-assets.sh",
    "publish-release-tag.sh",
    "diagnose-release-state.sh",
    "verify-release-workflows.sh",
)
RELEASE_TREE_SCRIPTS = (
    "scripts/evidence/verify-gate.sh",
    "scripts/verify-branch-version-sync.sh",
    "scripts/verify-branch-release-supply-chain.sh",
    "scripts/read-version.sh",
)


def strip_comments(text: str) -> str:
    return "\n".join(line for line in text.splitlines() if not line.lstrip().startswith("#"))


def require_every_invocation_from_the_definition_tree(path: str, channel: str) -> None:
    text = strip_comments(read_text(path))
    for name in PHASE_SCRIPTS:
        needle = f"scripts/{name}"
        start = 0
        while True:
            index = text.find(needle, start)
            if index == -1:
                break
            prefix = text[:index]
            if prefix.endswith("/"):
                raise SystemExit(
                    f"release-workflows: FAIL (the {channel} lane invokes {needle} through a path prefix; the phase "
                    "job's scripts run on the definition tree it stands on, and the phase job must not check the "
                    "release commit out)"
                )
            start = index + 1
    for name in DEFINITION_SCRIPTS:
        needle = f"scripts/{name}"
        start = 0
        while True:
            index = text.find(needle, start)
            if index == -1:
                break
            if not text[:index].endswith('"${RELEASE_DEFINITION_DIR}/'):
                raise SystemExit(
                    f"release-workflows: FAIL (the {channel} lane invokes {needle} from somewhere other than the "
                    "definition tree; a release script must come from the ref the run is at, never from the tree "
                    "it recovers)"
                )
            start = index + 1
    for needle in RELEASE_TREE_SCRIPTS:
        if needle not in text:
            raise SystemExit(
                f"release-workflows: FAIL (the {channel} lane never reads a release fact in the workspace: {needle} "
                "is missing)"
            )
        if f"${{RELEASE_DEFINITION_DIR}}/{needle}" in text:
            raise SystemExit(
                f"release-workflows: FAIL (the {channel} lane reads {needle} from the definition tree; a fact about "
                "the release comes from the release tree)"
            )


# `scripts/` and `.github/workflows/` are carried whole by the checkout, so a read
# inside them is covered without a name. Every other read is a path the
# materialization step has to name, and these two sets are compared above in both
# directions.
WHOLE_DIRECTORIES = ("scripts/", ".github/workflows/")


def verbatim_definition_location_reads() -> list:
    return sorted(
        path for path in READ_PATHS
        if not any(path == directory[:-1] or path.startswith(directory) for directory in WHOLE_DIRECTORIES)
    )


declared_paths_by_channel = {}


def declared_required_paths(materialize_block: str) -> list:
    """The paths the materialization step's required-present check names."""
    marker = "for required_path in "
    start = materialize_block.find(marker)
    if start == -1:
        raise SystemExit(
            "release-workflows: FAIL (the materialization must name the paths the definition verifier reads "
            "outside scripts/ and .github/workflows/, so a definition location that lacks one refuses by name)"
        )
    end = materialize_block.find("; do", start)
    if end == -1:
        raise SystemExit(
            "release-workflows: FAIL (the materialization's required-present check is not a `for required_path "
            "in ...; do` loop)"
        )
    body = materialize_block[start + len(marker):end].replace("\\\n", " ")
    return body.split()


for workflow, channel, materialize_step in (
    (
        ".github/workflows/prerelease.yml",
        "prerelease",
        "Materialize the definition tree's release scripts (release preflight)",
    ),
    (
        ".github/workflows/release.yml",
        "stable",
        "Materialize the definition tree's release scripts (stable release preflight)",
    ),
):
    require_every_invocation_from_the_definition_tree(workflow, channel)
    # The materialization precedes the first release script, or that script would
    # run from the release tree again.
    require_order(
        workflow,
        materialize_step,
        '"${RELEASE_DEFINITION_DIR}/scripts/',
        f"the {channel} lane must materialize the definition tree before the first release script runs",
    )
    # ... and before release-please, which is what can create a release.
    require_order(
        workflow,
        materialize_step,
        "Release Please (",
        f"the {channel} lane must materialize the definition tree before release-please can create anything",
    )
    materialize_block = step_block(read_text(workflow), materialize_step)
    # There is no separate path for the one-tree case: the same step, in the same
    # order, from the same commit - `github.sha` is the release commit then.
    if "if:" in materialize_block:
        raise SystemExit(
            f"release-workflows: FAIL (the {channel} materialization must be unconditional; a conditional "
            "definition tree is a second path for the case where both trees are one commit)"
        )
    if "DEFINITION_SHA: ${{ github.sha }}" not in materialize_block:
        raise SystemExit(
            f"release-workflows: FAIL (the {channel} materialization must take its scripts from github.sha, the "
            "head of the ref the run is at)"
        )
    for needle in (
        'git clone --quiet --no-checkout "${GITHUB_WORKSPACE}" "${definition_dir}"',
        'git -C "${definition_dir}" checkout --quiet --detach "${DEFINITION_SHA}"',
        'materialized="$(git -C "${definition_dir}" rev-parse HEAD)"',
        'git rev-parse "${DEFINITION_SHA}^{tree}"',
        "status --porcelain --untracked-files=all",
        '"${GITHUB_WORKSPACE}"/*',
        "RUNNER_TEMP",
        "Scripts from",
        "Release from",
    ):
        if needle not in materialize_block:
            raise SystemExit(
                f"release-workflows: FAIL (the {channel} materialization must check the definition tree out "
                f"into a directory outside the workspace and prove it is that commit, and name both trees; "
                f"missing {needle!r})"
            )
    # The definition location is the definition tree, whole. An enumerated set of
    # paths is a second fact that has to be kept in step with what this verifier
    # reads, and the round that shipped one drifted: the materialization carried
    # `scripts` and `.github/workflows`, this verifier also reads the page and the
    # lane declaration, and every publisher run died at `Verify release workflow
    # invariants` on a path the listing did not name. Nothing is enumerated now.
    if "git archive" in materialize_block:
        raise SystemExit(
            f"release-workflows: FAIL (the {channel} materialization must not enumerate paths; an extracted "
            "subset cannot be kept in step with what the definition verifier reads, and it carries no objects "
            "for the verifier's controls to build their fixture trees from)"
        )
    declared_paths = declared_required_paths(materialize_block)
    if len(set(declared_paths)) != len(declared_paths):
        raise SystemExit(
            f"release-workflows: FAIL (the {channel} materialization's required-present list names a path twice; "
            f"got {declared_paths!r})"
        )
    # Compared against this verifier's own read set at the end of the file, where
    # that set is complete.
    declared_paths_by_channel[channel] = declared_paths
    if "for required_script in " not in materialize_block:
        raise SystemExit(
            f"release-workflows: FAIL (the {channel} materialization must check that the definition-location "
            "scripts it runs are present, before the first one runs)"
        )
    # The release tree stays the workspace root: the publisher checks out that
    # commit and never places a second checkout inside the workspace, which the
    # publisher's immutable-source guard would refuse.
    if "\n          path:" in read_text(workflow):
        raise SystemExit(
            f"release-workflows: FAIL (the {channel} publisher must not place a second checkout inside the "
            "release workspace; the definition tree's scripts live outside it)"
        )

require_contains(
    "scripts/resolve-release-commit.sh",
    'commit="${release_commit:-${head}}"',
    "a dispatch naming no commit must fall back to the run head, exactly as before the input existed",
)
require_contains(
    "scripts/resolve-release-commit.sh",
    "a push names no release commit",
    "a push publishes the commit it pushes; it must never be told to act on another commit",
)
require_contains(
    "scripts/resolve-release-commit.sh",
    "is not a full 40-character commit SHA",
    "an abbreviated or malformed release_commit must be refused by name, never expanded or guessed",
)
require_contains(
    "scripts/resolve-release-commit.sh",
    "is not a commit in this repository",
    "a release_commit this repository does not have must be refused before any state is read",
)
require_contains(
    "scripts/resolve-release-commit.sh",
    "unsupported event",
    "the resolver must only act on a push and on a versioned pull request event",
)
require_not_contains(
    "scripts/resolve-release-commit.sh",
    "gh api",
    "the resolver stays offline: trusting the commit is the phase classifier's proof, not the resolver's",
)
require_contains(
    "scripts/recover-release-publish.sh",
    'expected_commit="${RELEASE_COMMIT:-${GITHUB_SHA:-}}"',
    "the recover step must act on the commit the run resolved, not on the dispatch ref's head",
)
require_contains(
    "scripts/recover-release-publish.sh",
    'git -C "${release_tree}" rev-parse HEAD',
    "the recover step must refuse to publish from a checkout that is not the recorded release merge",
)
require_contains(
    "scripts/recover-release-publish.sh",
    "is not the recorded release merge",
    "a checkout that is not the named merge must be refused by name",
)
require_contains(
    "scripts/verify-release-publish-postcondition.sh",
    'expected_commit="${RELEASE_COMMIT:-${GITHUB_SHA:-}}"',
    "the publish postcondition must classify the same commit the recovery acts on, or a tag at the named "
    "merge would look like a tag elsewhere",
)
# The two inputs must agree, and the agreement is read on the tree that will
# publish: tag_name has to be the VERSION the named commit records. That check
# lives in its own script because it has to run after the checkout and before
# release-please, and because the version reader is a declared input of the
# build gates whose records are produced per environment - the reader is not
# modified to serve it.
for needle, description in (
    ("must agree", "tag_name and release_commit must agree, or the publisher would publish a build that commit never produced"),
    ("read-version.sh", "the agreement must be read with the one version reader, at the tree that will publish"),
    ("prerelease lane publishes RC tags", "the prerelease lane must only act on its own tag shape"),
    ("stable lane publishes stable tags", "the stable lane must only act on its own tag shape"),
):
    require_contains("scripts/verify-release-dispatch-inputs.sh", needle, description)
require_not_contains(
    "scripts/read-version.sh",
    "--at",
    "the version reader stays a plain tree reader: it is a declared input of the build gates, whose records "
    "are produced per environment, so it is not grown to read another commit",
)
for workflow, channel, closure_step in (
    (".github/workflows/prerelease.yml", "prerelease", "Verify prerelease publication closure"),
    (".github/workflows/release.yml", "stable", "Verify stable publication closure"),
):
    require_not_contains(
        workflow,
        "--json isDraft",
        "release reruns must verify already-published releases instead of skipping non-drafts",
    )
    require_contains(
        workflow,
        f'"${{RELEASE_DEFINITION_DIR}}/scripts/verify-release-publish-postcondition.sh" {channel} "${{RELEASE_CREATED}}" "${{TAG_NAME}}" prepublish',
        "release workflows must validate Release Please output before the publisher mutates tag state",
    )
    require_contains(
        workflow,
        f'"${{RELEASE_DEFINITION_DIR}}/scripts/verify-release-publish-postcondition.sh" {channel} "${{RELEASE_CREATED}}" "${{TAG_NAME}}" complete',
        "release workflows must prove Go module publication closure after the publisher",
    )
    require_order(
        workflow,
        "prepublish",
        closure_step,
        "release workflows must run the prepublish gate before the complete publication postcondition",
    )
    require_order(
        workflow,
        '"${RELEASE_DEFINITION_DIR}/scripts/publish-release-assets.sh" "${TAG_NAME}"',
        closure_step,
        "release workflows must finish the serialized publisher before the complete postcondition",
    )
for workflow in (".github/workflows/prerelease.yml", ".github/workflows/release.yml"):
    require_contains(
        workflow,
        '"${RELEASE_DEFINITION_DIR}/scripts/diagnose-release-state.sh" --tag',
        "failed release publisher jobs must print read-only release diagnostics",
    )
require_contains(
    ".github/workflows/release.yml",
    "- name: Diagnose failed release state (read-only)\n        if: failure()",
    "stable diagnostics must run for main, tag, and workflow_dispatch publisher failures",
)
require_contains(
    "scripts/diagnose-release-state.sh",
    "release-diagnostics: branch=",
    "release diagnostics must print the current branch and head",
)
require_contains(
    "scripts/diagnose-release-state.sh",
    "release-diagnostics: tag=",
    "release diagnostics must print the active tag state",
)
require_contains(
    "scripts/diagnose-release-state.sh",
    "go-module-tag=",
    "release diagnostics must report nested Go module tag state",
)
require_contains(
    "scripts/diagnose-release-state.sh",
    "cut a new version",
    "release diagnostics must refuse repair by moving a conflicting immutable module tag",
)
require_contains(
    "scripts/diagnose-release-state.sh",
    "release-diagnostics: release=",
    "release diagnostics must print GitHub Release state",
)
require_contains(
    "scripts/diagnose-release-state.sh",
    "release-diagnostics: manifests:",
    "release diagnostics must print manifest state",
)
require_contains(
    "scripts/diagnose-release-state.sh",
    "release-diagnostics: safe-next-action=",
    "release diagnostics must print the safe next action",
)
for forbidden in (
    "gh release upload",
    "gh release edit",
    "gh release create",
    "gh release delete",
    "gh release delete-asset",
):
    require_not_contains(
        "scripts/diagnose-release-state.sh",
        forbidden,
        "release diagnostics must not mutate GitHub Releases",
    )
require_contains(
    "scripts/publish-release-assets.sh",
    'git fetch "${remote}" "${main_branch}" "${premain_branch}" --tags --force',
    "release asset publisher must fetch branch and tag refs before provenance checks",
)
require_order(
    "scripts/publish-release-assets.sh",
    'scripts/verify-release-branch.sh "${tag}"',
    "scripts/verify-version-alignment.sh",
    "release asset publisher must verify the resolved source before version/package checks",
)
require_order(
    "scripts/publish-release-assets.sh",
    "scripts/verify-version-alignment.sh",
    "make build",
    "release asset publisher must verify version alignment before building release assets",
)
require_not_contains(
    "scripts/publish-release-assets.sh",
    "make rubric",
    "release asset publisher must not run the full rubric",
)
# The publisher builds the immutable source in a hosted runner's disposable
# workspace. It must never reset or clean a checkout, because a checkout that
# survives the job is operator state (Factory docs/162): a registered clone would
# lose uncommitted and untracked work to `git reset --hard` or `git clean`, which
# is the incident class this guard exists to keep out.
require_contains(
    "scripts/publish-release-assets.sh",
    "assert_disposable_build_workspace",
    "release asset publisher must prove its workspace is disposable before building",
)
for destructive in (
    "git reset --hard",
    "git clean",
    "git checkout --force",
    "git checkout -f",
    "git restore --worktree",
    "git stash drop",
    "git stash clear",
    "submodule --force",
):
    require_not_contains(
        "scripts/publish-release-assets.sh",
        destructive,
        "release asset publisher must never rewrite the checkout it builds in",
    )
require_contains(
    "scripts/publish-release-assets.sh",
    "cleanup_safety_clear_root",
    "release asset publisher must clear build output through the owned-root guard",
)
# The workspace is a checkout, and an owned root is never one (Factory docs/162,
# AT1384-CLN-ROOT-CLAIM): the only thing the publisher may clear is dist/.
require_not_contains(
    "scripts/publish-release-assets.sh",
    'cleanup_safety_rm_rf "${build_root}"',
    "release asset publisher must never name its workspace as an owned root",
)
require_order(
    "scripts/publish-release-assets.sh",
    "make build",
    "scripts/generate-checksums.sh",
    "release asset publisher must build dist artifacts before generating checksums",
)
# The upload itself lives in the retrying helper, which is defined above the
# build; what must be ordered is the call site, so this pins the invocation that
# actually publishes and not the function body.
require_order(
    "scripts/publish-release-assets.sh",
    "scripts/generate-checksums.sh",
    "upload_draft_asset \"${asset_path}\"",
    "release asset publisher must checksum artifacts before upload",
)
require_contains(
    "scripts/publish-release-assets.sh",
    DRAFT_UPLOAD_CALL_SITE,
    "the only draft upload path must be the bounded-retry helper",
)
require_order_after(
    "scripts/publish-release-assets.sh",
    "scripts/generate-checksums.sh",
    "collect_release_assets asset_paths",
    "publish_and_verify_go_modules",
    "release asset publisher must finish deterministic source builds before creating module tags",
)
require_order(
    "scripts/publish-release-assets.sh",
    "scripts/publish-go-module-tags.sh",
    "scripts/verify-go-module-tags.sh",
    "release asset publisher must create immutable module tags before exact resolution",
)
require_order_after(
    "scripts/publish-release-assets.sh",
    "collect_release_assets asset_paths",
    "publish_and_verify_go_modules",
    DRAFT_UPLOAD_CALL_SITE,
    "release asset publisher must prove Go modules before uploading draft assets",
)
require_order_after(
    "scripts/publish-release-assets.sh",
    "collect_release_assets asset_paths",
    "publish_and_verify_go_modules",
    'gh release edit "${tag}" --target "${source_commit}" --draft=false',
    "release asset publisher must prove Go modules before publication becomes visible",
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
    "scripts/publish-release-assets.sh",
    '--clobber',
    "release asset publisher must replace any existing draft assets during recovery",
)
require_not_contains(
    "scripts/publish-release-assets.sh",
    "is already published; immutable releases prevent adding assets/notes",
    "release asset publisher reruns must verify published immutable assets instead of failing before integrity checks",
)
require_contains(
    "scripts/publish-release-assets.sh",
    "verify_published_release_assets",
    "release asset publisher must verify immutable assets when a rerun finds the release already published",
)
require_contains(
    "scripts/publish-release-assets.sh",
    "published release is missing immutable asset",
    "release asset publisher must fail closed when a published release is missing an expected asset",
)
require_contains(
    "scripts/publish-release-assets.sh",
    "does not match the build",
    "release asset publisher must fail closed when a published release asset checksum differs from the source build",
)
require_contains(
    "scripts/publish-release-assets.sh",
    "already published with matching immutable assets",
    "release asset publisher must skip safely when rerun after successful publication",
)
require_not_contains(
    "scripts/publish-release-assets.sh",
    "release-assets: skip existing",
    "release asset publisher must not trust existing draft assets by filename",
)
require_order(
    "scripts/publish-release-assets.sh",
    "scripts/generate-checksums.sh",
    "collect_release_assets asset_paths",
    "release asset publisher must enumerate source-built assets after checksums are generated",
)
require_order_after(
    "scripts/publish-release-assets.sh",
    "collect_release_assets asset_paths",
    "verify_published_release_assets",
    DRAFT_UPLOAD_CALL_SITE,
    "release asset publisher must verify-and-skip published releases before any clobbering draft upload",
)
require_order_after(
    "scripts/publish-release-assets.sh",
    DRAFT_UPLOAD_CALL_SITE,
    "verify_published_release_assets",
    "failed to upload draft asset",
    "release asset publisher must re-check immutable publication races before failing an upload rerun",
)
require_order(
    "scripts/publish-release-assets.sh",
    DRAFT_UPLOAD_CALL_SITE,
    'gh release edit "${tag}" --target "${source_commit}" --draft=false',
    "release asset publisher must upload assets before publishing the immutable release",
)
require_order_after(
    "scripts/publish-release-assets.sh",
    'gh release edit "${tag}" --target "${source_commit}" --draft=false',
    'git fetch "${remote}" tag "${tag}" --force',
    'scripts/verify-release-branch.sh "${tag}"',
    "release asset publisher must verify the materialized tag after publishing",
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
    "scripts/verify-release-publish-postcondition.sh",
    "bash scripts/verify-release-pairing.sh --published",
    "publish postcondition verifier must pair the published release CDK asset with the shipped templates",
)
require_order(
    "scripts/verify-release-publish-postcondition.sh",
    'if [[ "${phase}" != "complete" ]]',
    "bash scripts/verify-release-pairing.sh --published",
    "publish postcondition verifier must only pair against the published asset once publication completes",
)
# The pairing check runs for every release this run published - the one
# release-please created and the one the recovery published - and is skipped only
# for an already-published release the run merely verified.
require_contains(
    "scripts/verify-release-publish-postcondition.sh",
    'if [[ "${release_created}" != "true" ]] && [[ "${recovery_action:-}" != "recover" ]]',
    "the publication closure must pair a release the recovery published, not only one release-please created",
)
require_contains(
    "scripts/verify-release-publish-postcondition.sh",
    '[[ "${recovery_action:-}" != "create" ]]',
    "the publication closure must pair a release the recovery created from nothing",
)
require_not_contains(
    "scripts/verify-release-publish-postcondition.sh",
    'if [[ "${release_created}" != "true" ]]; then\n    return 0\n  fi\n\n  # Post-publish leg',
    "the closure must not skip the pairing check on the whole recovery path",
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
    'pr_title_args=(--pr-title "${PR_TITLE}")',
    "release train promotion verifier must pass PR titles when trusted verifier code supports title checks",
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
    "scripts/verify-release-train-promotion.sh",
    "main release gate rejects RC-shaped PR titles/versions",
    "main release promotion gate must reject RC-shaped main PR titles/versions",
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
    "Verify branch version sync (release preflight)",
    "Verify release workflow invariants (release preflight)",
    "prerelease creation must fail closed on stale branch release state before release workflow checks",
)
require_order(
    ".github/workflows/prerelease.yml",
    "actions/setup-go",
    "Verify release workflow invariants (release preflight)",
    "prerelease workflow checks must use the pinned Go toolchain for module probe self-tests",
)
require_order(
    ".github/workflows/release.yml",
    "actions/setup-go",
    "Verify release workflow invariants (stable release preflight)",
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

subprocess.run(["bash", "scripts/verify-branch-version-sync.sh", "--self-test"], check=True)
subprocess.run(["bash", "scripts/classify-release-phase.sh", "--self-test"], check=True)
# The publication state machine, the create-only tag transaction and the recover
# path each prove themselves offline, and the two controls below prove the retry
# and the reachability against the real scripts with a stub gh.
subprocess.run(["bash", "scripts/classify-release-state.sh", "--self-test"], check=True)
subprocess.run(["bash", "scripts/publish-release-tag.sh", "--self-test"], check=True)
subprocess.run(["bash", "scripts/recover-release-publish.sh", "--self-test"], check=True)
subprocess.run(["bash", "scripts/resolve-release-commit.sh", "--self-test"], check=True)
subprocess.run(["bash", "scripts/verify-release-dispatch-inputs.sh", "--self-test"], check=True)
subprocess.run(["bash", "scripts/test-release-publish-assets-retry.sh"], check=True)
# A control invokes release scripts directly, and those scripts default
# `--release-tree` to `$GITHUB_WORKSPACE` - which the runner sets and a
# developer's machine does not. A control that left it in place read this
# checkout's VERSION on CI and its fixture's locally: the reachability control
# passed here and failed in the Release/security gates at 3d104463e. Each control
# must pin the environment it runs in, and this asserts it rather than trusting it.
for control in (
    "scripts/test-release-recovery-reachability.sh",
    "scripts/test-release-dispatch-names-the-merge.sh",
    "scripts/test-release-publish-guards.sh",
    "scripts/test-release-definition-location.sh",
):
    require_contains(
        control,
        "unset GITHUB_WORKSPACE RELEASE_TREE RELEASE_RECOVERY_ACTION",
        f"{control} must not inherit the runner's release tree: a control reads its own fixture",
    )
# This verifier is the subject of the definition-location control, which replays
# the `Verify release workflow invariants` step - that is, this script - from a
# materialized definition location. The replay runs one level down: the replayed
# run is what is being tested, and the run the gate starts is the test. The
# control must say so when it is skipped, and the invocation below must remove
# the variable, so no environment can skip the control in the gate.
require_contains(
    "scripts/test-release-definition-location.sh",
    'if [[ "${RELEASE_WORKFLOW_REPLAY_DEPTH:-0}" != "0" ]]; then',
    "the definition-location control must stop the replay from replaying itself",
)
require_contains(
    "scripts/test-release-definition-location.sh",
    "this run is the replayed invariants step itself",
    "a skipped replay must say why it was skipped, not pass silently",
)
require_contains(
    "scripts/test-release-definition-location.sh",
    'if grep -q \'git archive\' "${materialize_block}"; then',
    "the definition-location control must refuse a materialization that enumerates paths",
)
subprocess.run(["bash", "scripts/test-release-recovery-reachability.sh"], check=True)
# The recovery a dispatch can only reach by naming the recorded release merge:
# the state after a promotion, where the dispatch ref's head is a later commit.
subprocess.run(["bash", "scripts/test-release-dispatch-names-the-merge.sh"], check=True)
# The four publication guards the round-0 head did not have: the source guard,
# `published-damaged`, the draft's bytes before publication, and the pairing
# check on the recovery path.
subprocess.run(["bash", "scripts/test-release-publish-guards.sh"], check=True)
# The definition location itself, replayed: the materialization step and the
# `Verify release workflow invariants` step are read out of each lane and
# executed, and every release script the publisher takes from that location runs
# from a materialized one. The round before this one materialized the location but
# never ran a step from it, so the step's FileNotFoundError on
# `docs/release-process.md` reached every publisher run before it reached a
# control.
definition_location_control = ["bash", "scripts/test-release-definition-location.sh"]
if not os.environ.get("RELEASE_WORKFLOW_REPLAY_DEPTH"):
    # The run the gate starts must not be skippable from the environment, so its
    # copy of that variable is removed. A replayed run - this verifier executed as
    # the invariants step of a definition location - passes its depth down
    # instead, or the control would replay itself forever.
    definition_location_control = ["env", "-u", "RELEASE_WORKFLOW_REPLAY_DEPTH"] + definition_location_control
subprocess.run(definition_location_control, check=True)
subprocess.run(["bash", "scripts/verify-release-pr-postcondition.sh", "--self-test"], check=True)
subprocess.run(["bash", "scripts/verify-release-publish-postcondition.sh", "--self-test"], check=True)
subprocess.run(["bash", "scripts/publish-go-module-tags.sh", "--self-test"], check=True)
subprocess.run(["bash", "scripts/verify-go-module-tags.sh", "--self-test"], check=True)
subprocess.run(["bash", "scripts/render-release-notes.sh", "--self-test"], check=True)
subprocess.run(["bash", "scripts/diagnose-release-state.sh", "--self-test"], check=True)
subprocess.run(["bash", "scripts/sync-release-pr-generated.sh", "--self-test"], check=True)
subprocess.run(["bash", "scripts/verify-release-please-token-safety.sh"], check=True)
# Release PR generation walks the target branch ten commits per GraphQL page, so
# a 300-commit promotion needs ~33 pages. Pinned release-please retries only a
# 502, so one 503/504 page used to fail the whole lane and no release PR was ever
# created. The launcher's request-level retry is the only thing standing between
# a transient GitHub page failure and a dead release lane: its transport test
# proves a retried page, one shared per-page budget for both retry loops, no retry
# of a 4xx, no retry of a write, and that the retry is installed before
# @octokit/graphql captures the transport it walks history with.
subprocess.run(["node", "scripts/test-release-please-transient-retry.mjs"], check=True)
# A failed release-please run must not borrow an older open release PR: the
# inherited fallback exited 0 whenever any draft release PR was open, so a
# terminal failure (persistent 5xx, 404/422 config error) went green without
# refreshing it. The lane test runs the real wrapper against a stub launcher and
# a fake gh and proves the failed-run rule, the unreadable pre-run listing and
# every ordinary success path (created, refreshed, already up to date, none).
subprocess.run(["bash", "scripts/test-release-please-pr-lane.sh"], check=True)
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
subprocess.run(["bash", "scripts/verify-release-eligibility.sh", "--self-test"], check=True)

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
subprocess.run(["bash", "scripts/test-release-line-version.sh"], check=True)
subprocess.run(["bash", "scripts/verify-release-generated-messages.sh"], check=True)

# --- the definition location carries every path this verifier reads -----------
# The materialization step's required-present list and this verifier's read set
# are one fact, asserted in both directions. The round this repair follows is what
# an unasserted pair costs: the step named `scripts` and `.github/workflows`, this
# verifier read the page and the lane declaration as well, and every publisher run
# - a push and a dispatch alike - died at `Verify release workflow invariants` with
# FileNotFoundError before the evidence preflight, while CI stayed green because CI
# runs this verifier from the full tree.
mismatched = {}
for channel, declared in declared_paths_by_channel.items():
    read_set = verbatim_definition_location_reads()
    if set(declared) != set(read_set):
        mismatched[channel] = {
            "reads with no entry": sorted(set(read_set) - set(declared)),
            "entries nobody reads": sorted(set(declared) - set(read_set)),
        }
if not declared_paths_by_channel:
    raise SystemExit("release-workflows: FAIL (no lane's materialization was checked)")
if mismatched:
    raise SystemExit(
        "release-workflows: FAIL (the materialization's required-present list and this verifier's read set "
        "must name the same paths, in both directions: a read added here needs a name in each lane's "
        f"materialization step, and a name nothing reads is dead weight; {mismatched})"
    )

# A read of a path the definition commit does not track would work in a full
# checkout and fail in the definition location - the shape of the block this
# assertion exists to prevent. This verifier runs from whichever tree it stands
# on: the full tree in CI, the definition location in a publisher run, and both
# are the definition commit.
read_paths = list(READ_PATHS)
listed = subprocess.run(
    ["git", "ls-files", "-z", "--"] + read_paths,
    capture_output=True,
    text=True,
)
if listed.returncode != 0:
    raise SystemExit(
        "release-workflows: FAIL (this verifier must run inside the definition commit; git ls-files failed: "
        f"{listed.stderr.strip()})"
    )
tracked = {path for path in listed.stdout.split("\0") if path}
untracked_reads = sorted(set(read_paths) - tracked)
if untracked_reads:
    raise SystemExit(
        f"release-workflows: FAIL (this verifier reads {untracked_reads}, which the definition commit does not "
        "track; a definition location is a checkout of that commit, so such a read succeeds in the full tree and "
        "fails in the publisher)"
    )

print("release-workflows: PASS")
PY
# No read may bypass the recorder, or the set the pin above compares is
# incomplete. The file's only `.read_text` call is the recorder's own body, and
# the pattern below is written so it does not match its own source line.
if [[ "$(grep -c '[.]read_text(' "${BASH_SOURCE[0]}")" != "1" ]]; then
  echo "release-workflows: FAIL (a read bypasses read_text, so this verifier's read set is incomplete; every read must go through it)" >&2
  exit 1
fi
