#!/usr/bin/env bash
# Purpose: verify CI still runs the required rubric gate on the intended branches.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

fail() {
  echo "ci-rubric: FAIL ($1)" >&2
  exit 1
}

require_contains() {
  local path="$1"
  local needle="$2"
  local description="$3"

  grep -Fq -- "${needle}" "${path}" || fail "${description}; missing ${needle} in ${path}"
}

require_line() {
  local path="$1"
  local needle="$2"
  local description="$3"

  grep -Fxq -- "${needle}" "${path}" || fail "${description}; missing exact line ${needle} in ${path}"
}

require_line_order() {
  local path="$1"
  local first="$2"
  local second="$3"
  local description="$4"
  local first_line
  local second_line

  first_line="$(grep -Fxn -- "${first}" "${path}" | head -n1 | cut -d: -f1 || true)"
  second_line="$(grep -Fxn -- "${second}" "${path}" | head -n1 | cut -d: -f1 || true)"

  [[ -n "${first_line}" ]] || fail "${description}; missing exact line ${first} in ${path}"
  [[ -n "${second_line}" ]] || fail "${description}; missing exact line ${second} in ${path}"

  if (( first_line >= second_line )); then
    fail "${description}; ${first} must appear before ${second} in ${path}"
  fi
}

require_not_contains() {
  local path="$1"
  local needle="$2"
  local description="$3"

  if grep -Fq -- "${needle}" "${path}"; then
    fail "${description}; unexpected ${needle} in ${path}"
  fi
}

# require_matches: the same fail-closed requirement as require_contains, for an
# invocation whose exact spelling is not pinned. A release script is spelled
# with the definition tree's location in front of it and the path quoted
# (apptheory/AppTheory#1423: the publishers run their scripts from the head of
# the dispatch ref, not from the release tree), so a literal "script name, space,
# argument" needle would stop matching an invocation that is still there - and a
# check that cannot see the invocation is worse than no check. The pattern still
# requires the script name and the argument, adjacent but for the path prefix and
# the closing quote, so removing the invocation fails here as it did before.
require_matches() {
  local path="$1"
  local pattern="$2"
  local description="$3"

  grep -Eq -- "${pattern}" "${path}" ||
    fail "${description}; no line of ${path} matches /${pattern}/"
}

require_job_contains() {
  local path="$1"
  local job="$2"
  local needle="$3"
  local description="$4"

  awk -v job="  ${job}:" -v needle="${needle}" '
    $0 == job { in_job = 1; next }
    in_job && /^  [A-Za-z0-9_-]+:/ { in_job = 0 }
    in_job && index($0, needle) { found = 1 }
    END { exit found ? 0 : 1 }
  ' "${path}" || fail "${description}; missing ${needle} in ${job} job"
}

require_job_not_contains() {
  local path="$1"
  local job="$2"
  local needle="$3"
  local description="$4"

  if awk -v job="  ${job}:" -v needle="${needle}" '
    $0 == job { in_job = 1; next }
    in_job && /^  [A-Za-z0-9_-]+:/ { in_job = 0 }
    in_job && index($0, needle) { found = 1 }
    END { exit found ? 0 : 1 }
  ' "${path}"; then
    fail "${description}; unexpected ${needle} in ${job} job"
  fi
}

require_job_without_if() {
  local path="$1"
  local job="$2"
  local description="$3"

  if awk -v job="  ${job}:" '
    $0 == job { in_job = 1; next }
    in_job && /^  [A-Za-z0-9_-]+:/ { in_job = 0 }
    in_job && /^    if:/ { found = 1 }
    END { exit found ? 0 : 1 }
  ' "${path}"; then
    fail "${description}; job-level if is not allowed"
  fi
}

ci=".github/workflows/ci.yml"
# Every product job verifies its record on the pull request into staging and
# nowhere else: no push leg, no draft/release-head exception and no dispatch.
product_guard="if: github.event_name == 'pull_request' && github.event.pull_request.base.ref == 'staging'"

require_contains "${ci}" "  release-security-gates:" \
  "CI must define non-skipped release/security gates independent of the full rubric"
require_contains "${ci}" "name: Release/security gates" \
  "CI must keep the release/security gate check name stable for branch protection visibility"
require_job_without_if "${ci}" "release-security-gates" \
  "release/security gates must not be skipped by branch or dispatch conditions"
require_contains "${ci}" "bash scripts/verify-branch-release-supply-chain.sh" \
  "release/security gates must verify release supply-chain workflow wiring"
require_contains "${ci}" "bash scripts/verify-release-train-promotion.sh --self-test" \
  "release/security gates must exercise release train provenance self-tests"
require_contains "${ci}" "bash scripts/verify-ci-rubric-enforced.sh" \
  "release/security gates must verify CI rubric enforcement invariants"
require_contains "${ci}" "bash scripts/verify-release-workflows.sh" \
  "release/security gates must verify release workflow invariants"
require_contains "${ci}" "bash scripts/verify-release-cycle.sh" \
  "release/security gates must verify deterministic release-cycle fixtures"
require_contains "${ci}" "bash scripts/verify-runtime-floor-claims.sh" \
  "release/security gates must fail closed on unsupported Python/Node floor claims"
require_line "${ci}" "  cdk-go-drift:" \
  "CI must define the dedicated cdk-go generated binding drift job"
require_contains "${ci}" "name: CDK Go binding drift" \
  "CI must keep the cdk-go drift check name stable for branch protection visibility"
require_job_contains "${ci}" "cdk-go-drift" "${product_guard}" \
  "cdk-go drift must skip only generated release work and otherwise run the evidenced gate"
require_job_contains "${ci}" "cdk-go-drift" "run: bash scripts/evidence/verify-gate.sh --gate cdk-go-drift" \
  "cdk-go drift job must verify the gate or execute its approved command"
require_contains "${ci}" "  rubric:" "CI must define the full rubric job"
require_job_contains "${ci}" "rubric" "run: bash scripts/evidence/verify-gate.sh --gate rubric" \
  "full rubric job must reuse verified evidence or execute the approved rubric command"
require_contains "scripts/evidence/validation-gates.json" '"argv": ["make", "rubric"]' \
  "the tracked rubric gate must keep the approved make rubric command"
require_not_contains "${ci}" "run_full_rubric" \
  "CI must not offer a dispatch toggle that executes the rubric; CI verifies a recorded result"
require_contains "${ci}" "  builds:" "CI must define the standalone deterministic-build job"
require_contains "${ci}" "name: Verify deterministic builds" \
  "CI must keep the deterministic-build job name stable for branch protection visibility"
require_job_contains "${ci}" "builds" "run: bash scripts/evidence/verify-gate.sh --gate deterministic-builds" \
  "deterministic-build job must reuse verified evidence or execute the approved build command"
require_contains "scripts/evidence/validation-gates.json" '"argv": ["bash", "scripts/verify-builds.sh"]' \
  "the tracked deterministic-build gate must keep the approved verify-builds command"

# Verified-once policy: the gates are verified on the pull request into staging
# and nowhere else. The staging ruleset requires the rubric with
# strict_required_status_checks_policy: true, so the merged staging SHA is the
# tested SHA, and premain/main only ever receive staging content.
# scripts/verify-ci-trigger-parity.sh enforces, by parsing rather than matching
# text: no on: push trigger on ci.yml; the rubric and deterministic-build
# conditions; the release-eligibility gate as promotion-pull-request-only; the
# staging pull-request job set (every job there verifies a record or is a
# recorded fast check); the premain/main pull-request job set (recorded release
# hygiene only); no dead job gated on a trigger the workflow no longer declares;
# every workflow file in .github/workflows/ (ci.yml classified, justified
# non-gating publishers required to stay non-gating, reusable `uses:` callees
# classified in the caller's trigger context, anything else classified like
# ci.yml); and the rubric and deterministic-build jobs carrying no
# event-dependent step-level `if:` that could vacate the gate while the check
# name stays green. Matching the raw condition text was bypassable (a negated
# join, a `github.ref` disjunct, or a continuation-line clause broadened the
# rubric while a grep still passed), so no line-level condition matching is done
# here.
bash scripts/verify-ci-trigger-parity.sh
bash scripts/verify-ci-evidence-wiring.sh

require_job_not_contains "${ci}" "rubric" "produced-records" \
  "the rubric job must verify records, not upload ones it executed"
require_job_not_contains "${ci}" "rubric" "uses: actions/upload-artifact@" \
  "the rubric job must not publish a bundle of committed records as if this run produced them"
require_contains ".github/release-lane.json" '"Release delta validation"' \
  "generated release PR required checks must include the release delta smoke"
require_contains ".github/release-lane.json" '"Release train promotion gate"' \
  "the release-lane declaration must name the premain/main promotion context"
require_contains ".github/release-lane.json" '"Release/security gates"' \
  "the release-lane declaration must name the release/security context"
require_contains ".github/release-lane.json" '"Version alignment"' \
  "the release-lane declaration must name the version alignment context"
# The eligible event for a generated release pull request's required contexts is
# the code-owner review: GitHub counts a required status check only for a run
# triggered by push, pull_request, pull_request_review, pull_request_target,
# deployment or deployment_status, and a workflow_dispatch run is not one of
# them. The self-dispatch lane and its recovery sweep are gone; the review
# trigger is what must stay.
require_contains "${ci}" "  pull_request_review:" \
  "the code-owner review must be able to report the generated release PR contexts"
require_contains "${ci}" "    types: [submitted]" \
  "the review trigger must subscribe to the approval activity"
# pull_request_review supports no branch filter, so the lane's base coverage is
# the base each required job names in its own if:, which cmd/ci-guard evaluates
# (THE-3780 rows 66 and 67). A filter written on the trigger is not modelled and
# must not come back.
require_not_contains "${ci}" "    branches: [premain, main]" \
  "the review trigger must carry no branch filter: the event does not support one, so it scopes nothing"
require_not_contains "${ci}" "    branches-ignore:" \
  "the review trigger must carry no branch filter: the event does not support one, so it scopes nothing"
require_not_contains "${ci}" "workflow_dispatch" \
  "CI must carry no dispatch trigger; a dispatched run never satisfies a required check"
require_not_contains "${ci}" "inputs.release_" \
  "CI must not keep the dispatch inputs the removed lane sent"
require_line "scripts/verify-rubric.sh" "bash ./scripts/verify-release-pr-check-lane.sh --self-test" \
  "the rubric must prove the review-lane check wiring and its self-test"
require_not_contains "${ci}" "verify-release-pr-check-lane.sh" \
  "the lane guard is locally runnable and must not re-execute inside the required release/security job"
require_not_contains "scripts/sync-release-pr-generated.sh" "--finalize-only" \
  "generated release PR recovery must not depend on a human-triggered finalize dispatch"
for producer in ".github/workflows/prerelease-pr.yml" ".github/workflows/release-pr.yml"; do
  require_not_contains "${producer}" "finalize_only" \
    "generated release PR recovery must not depend on a human-triggered dispatch input"
  require_not_contains "${producer}" "sync-release-pr-checks" \
    "the generated release PR producer must not resurrect the removed self-dispatch lane"
  require_contains "${producer}" "Mark the generated release PR ready for code-owner review" \
    "the generated release PR producer must hand its draft to the code-owner review"
done
for retired_check in \
  "Go (test + vet)" \
  "TypeScript (npm pack)" \
  "Python (build wheel + sdist)" \
  "Contract tests (fixtures)"; do
  require_not_contains ".github/release-lane.json" "${retired_check}" \
    "generated release PR required checks must not wait on product jobs that skip the release-only transformation"
done
require_not_contains ".github/release-lane.json" "Rubric evidence" \
  "generated release PR required checks must exclude the full rubric, under the name it verifies"
require_not_contains ".github/release-lane.json" "Verify deterministic builds" \
  "generated release PR required checks must exclude skipped deterministic builds"

# R-F1 staging-side readiness equivalence: the promotion lane's readiness gate
# and the staging lane's eligibility gate must be the same predicate, so a PR
# cannot be green while its promotion fails on release eligibility.
require_contains "${ci}" "  staging-release-eligibility:" \
  "CI must define the staging-lane release-eligibility job"
require_contains "${ci}" "name: Release eligibility (staging → premain)" \
  "staging release eligibility must keep a stable branch-protection check name"
require_job_contains "${ci}" "staging-release-eligibility" "bash scripts/verify-release-eligibility.sh" \
  "staging release eligibility must use the shared release-eligibility predicate"
require_job_contains "${ci}" "staging-release-eligibility" '--range "origin/premain..HEAD"' \
  "staging release eligibility must check the post-merge promotion range"
require_job_contains "${ci}" "prerelease-readiness" "bash scripts/verify-release-eligibility.sh" \
  "prerelease readiness must use the shared release-eligibility predicate"
require_job_contains "${ci}" "prerelease-readiness" '--range "origin/premain..origin/staging"' \
  "prerelease readiness must check the exact promotion range"
require_contains "scripts/verify-release-eligibility.sh" "^(feat|fix|perf)(\\([^)]+\\))?(!)?: " \
  "the shared release-eligibility predicate must require a release-eligible conventional commit"

# Post-release main back-merge exemption (the staging -> premain gate's only path
# that can pass a range without a release-driving commit, so it must stay narrow).
# The staging lane opts in with the pull-request head ref, the pull-request head
# repository, and this repository; the promotion lane must never opt in, because
# it promotes already-released content and a range with no driver there means the
# promotion would ship nothing (or the wrong thing).
require_contains "scripts/verify-release-eligibility.sh" "--allow-main-backmerge" \
  "the shared release-eligibility predicate must implement the opt-in post-release main back-merge exemption"
require_job_contains "${ci}" "staging-release-eligibility" "--allow-main-backmerge" \
  "staging release eligibility must opt in to the post-release main back-merge exemption"
require_job_contains "${ci}" "staging-release-eligibility" '--head-ref "${PR_HEAD_REF}"' \
  "staging release eligibility must feed the exemption the pull-request head ref"
require_job_contains "${ci}" "staging-release-eligibility" '--head-repo "${PR_HEAD_REPOSITORY}"' \
  "staging release eligibility must feed the exemption the pull-request head repository, so a fork branch named main cannot take it"
require_job_contains "${ci}" "staging-release-eligibility" '--repository "${GITHUB_REPOSITORY}"' \
  "staging release eligibility must name this repository for the exemption's trusted-repository comparison"
require_job_not_contains "${ci}" "prerelease-readiness" "--allow-main-backmerge" \
  "prerelease readiness must never take the post-release main back-merge exemption"

# The rubric job verifies a recorded rubric result, so it provisions no
# toolchain and installs no linter: verification reads the committed record and
# needs only the shell and the Python verifier the runner image already provides.
# A provisioned toolchain here would be the first step of the execution path this
# policy removes.
for unprovisioned in \
  "actions/setup-go@" \
  "actions/setup-node@" \
  "actions/setup-python@" \
  "github.com/golangci/golangci-lint/v2/cmd/golangci-lint@"; do
  require_job_not_contains "${ci}" "rubric" "${unprovisioned}" \
    "the rubric job verifies a recorded result and must not provision an execution toolchain"
done
# The release-eligibility predicate is git-only. Assert that so the staging PR
# lane and the promotion lane cannot diverge by provisioning.
for unprovisioned in \
  "actions/setup-go@" \
  "actions/setup-node@" \
  "actions/setup-python@"; do
  for eligibility_job in staging-release-eligibility prerelease-readiness; do
    if awk -v job="  ${eligibility_job}:" -v needle="${unprovisioned}" '
      $0 == job { in_job = 1; next }
      in_job && /^  [A-Za-z0-9_-]+:/ { in_job = 0 }
      in_job && index($0, needle) { found = 1 }
      END { exit found ? 0 : 1 }
    ' "${ci}"; then
      fail "release eligibility must not depend on a toolchain the other lane does not provision; ${eligibility_job} uses ${unprovisioned}"
    fi
  done
done

# Job-trigger parity (R-F1) — both promotion lanes (staging->premain and
# premain->main), generic push coverage, the staging-only rubric/builds
# conditions, the staging release-eligibility gate's push-to-staging leg, and
# `needs:`-induced effective triggers — is enforced by
# scripts/verify-ci-trigger-parity.sh above, over every workflow file in
# .github/workflows/. The enumeration that used to live here matched literal
# substrings and missed a premain->main-only job, a generic
# `github.event_name == 'push'` job, `github.event_name != 'pull_request'`, a
# promotion-only job behind a `needs:` edge or a reusable-workflow callee, and a
# push/promotion-only job in a workflow file other than ci.yml.

require_line "scripts/verify-rubric.sh" "bash ./scripts/verify-cdk-go-drift.sh" \
  "full rubric must verify cdk-go generated binding drift"
require_line_order \
  "scripts/verify-rubric.sh" \
  "bash ./scripts/verify-cdk-go-drift.sh" \
  "bash ./gov-infra/verifiers/gov-verify-rubric.sh" \
  "full rubric must fail stale generated bindings before the GovTheory verifier"

# The negative follows the build path to its new file: the retired
# scripts/publish-release-assets.sh produced bytes and published them, so this
# list named one script. The build and the publish are now two scripts, and a
# rubric or a deterministic rebuild on either of them puts a gate that costs
# minutes in front of a release.
for release_path in \
  ".github/workflows/prerelease.yml" \
  ".github/workflows/release.yml" \
  "scripts/build-release-assets.sh" \
  "scripts/publish-draft-release-assets.sh" \
  "scripts/render-release-notes.sh"; do
  require_not_contains "${release_path}" "make rubric" "full rubric must not run in release build/publish paths"
  require_not_contains "${release_path}" "Verify deterministic builds" \
    "deterministic builds must not be a release build/publish path"
  require_not_contains "${release_path}" "scripts/verify-builds.sh" \
    "release build/publish paths must not run deterministic builds"
done

require_matches ".github/workflows/prerelease.yml" \
  'scripts/verify-release-publish-postcondition\.sh"?[[:space:]]+prerelease[[:space:]]' \
  "prerelease publisher must fail closed on release-please no-op after generated RC release PR merges"
require_matches ".github/workflows/release.yml" \
  'scripts/verify-release-publish-postcondition\.sh"?[[:space:]]+stable[[:space:]]' \
  "stable publisher must fail closed on release-please no-op after generated stable release PR merges"
require_contains ".github/workflows/prerelease-pr.yml" "scripts/verify-release-pr-postcondition.sh prerelease" \
  "premain release PR generation must fail closed on release-please no-op"
require_contains ".github/workflows/release-pr.yml" "scripts/verify-release-pr-postcondition.sh stable" \
  "main release PR generation must fail closed on release-please no-op"

echo "ci-rubric: PASS"
