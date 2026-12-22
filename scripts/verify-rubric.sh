#!/usr/bin/env bash
# Purpose: run the full local rubric gate used by make rubric and CI.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

# The CI rubric is the GovTheory verifier. It owns the deterministic
# gov-infra evidence report and includes the release gate through SEC-4's
# deterministic build check. Keep this wrapper thin so `make rubric`, CI,
# and local validation cannot drift into separate meanings of "rubric".
bash ./scripts/verify-fixture-count.sh
bash ./scripts/verify-fixture-schema.sh
bash ./scripts/verify-invocation-scope.sh
bash ./scripts/verify-cdk-readme-inventory.sh
bash ./scripts/verify-cdk-go-drift.sh
bash ./scripts/verify-api-docs.sh
# The reference-curriculum invariants are shared with FaceTheory and TableTheory:
# no unauthorized mutation route, no unconditionally mounted test seam, no
# middleware-skipping route, no hardcoded "authorized" guard. Run the gate's
# negative controls first, so a gate that stops failing closed fails here.
bash ./scripts/verify-examples-lint.sh --self-test
bash ./scripts/verify-examples-lint.sh
# A documentation snippet is a promise that the code works, and prose review
# cannot hold it: the language blocks in the verified guides are spliced into
# real harnesses and executed. Run the gate's self-test first so a snippet gate
# that stops failing closed on a broken block fails here instead.
bash ./scripts/verify-doc-snippets.sh --self-test
bash ./scripts/verify-doc-snippets.sh
bash ./gov-infra/verifiers/test-gov-rubric-timestamp.sh
bash ./gov-infra/verifiers/test-gov-retry.sh
# The CI-wiring and install-hygiene guards parse the workflow as YAML and the
# install surfaces as tokenized shell; run their red/green self-tests here so a
# guard that stops failing closed on the reproduced bypasses fails the rubric.
bash ./scripts/test-verify-ci-trigger-parity.sh
bash ./scripts/test-verify-npm-install-hygiene.sh
# The visible-finding checkers decide whether a dependency-audit finding is
# visible to CI. Run their offline fixture tables (lockfile graph drift,
# malformed scanner reports, planted node paths) so a checker that stops
# failing closed fails the rubric.
bash ./scripts/test-check-visible-findings.sh
# The proportionate-validation policy binds the evidence schema to the release
# automation, and the evidence self-test exercises the fail-closed controls.
bash ./scripts/test-validation-evidence.sh
# The collector's own residual controls: a jsii pack is input, not truth (tar
# budgets are charged from member headers before inflation, and a packed member
# that disagrees with the tracked tree is refused by name); a gate that exits 2
# is BLOCKED rather than FAIL; and a consumed gate's profile identity is pinned
# from its own record, not from this run's selection.
python3 ./scripts/evidence/test_validation_evidence_residuals.py
# The consumer-install gate must prove its own Python environment: an interpreter
# that cannot bootstrap pip used to fail inside the bundling proof, where a manual
# repair stood in for a prerequisite. Run its controls here so a gate that stops
# failing closed on that host shape fails the rubric (THE-3794).
bash ./scripts/test-verify-consumer-install.sh
# The CI fallback must persist what it actually executed: the wrapper execution
# tests cover record capture, taint/failure retention, truthful fallback
# profiles and the produced-record upload contract.
bash ./scripts/test-evidence-execution-capture.sh
# The composed CDK packaging step must build each package exactly once per
# rubric invocation; its nested-call and force-mode controls run here.
bash ./scripts/test-verify-cdk-packaging.sh
# Every recursive delete in this repository proves its target is a strict
# descendant of an owned root before it runs. The gate re-homes the cases it
# executes and keeps a sentinel outside every intended deletion root, so a guard
# that stops failing closed on $HOME, the filesystem root, the working directory,
# the checkout, a symlink or an unowned override fails here (Factory docs/162).
bash ./scripts/test-cleanup-safety.sh
# Every repository CDK invocation synthesizes into an assembly directory the run
# owns and removes, so no run leaves an aws-cdk-lib `$TMPDIR/cdk.outXXXXXX`
# temporary assembly behind (Factory docs/173 item 29, THE-3929). The control
# covers the deploy scripts' invocations, the helper's create/remove/refusal
# behaviour and the CDK test suite's own census.
bash ./scripts/test-cdk-owned-assembly.sh
python3 ./scripts/evidence/check-policy.py
bash ./scripts/verify-ci-evidence-wiring.sh
# The release-lane guard proves the generated release pull request's required
# contexts come from the code-owner review of that pull request: the trigger,
# the payload reads, the producers' ready hand-off, and that no workflow runs on
# a clock or reintroduces a release-please token fallback. Its self-test mutates
# copies of the real workflows, so a guard that stops failing closed fails here.
bash ./scripts/verify-release-pr-check-lane.sh --self-test
# Release artifact completeness (CDK constructs/synth/packs, runtime floors,
# template pairing) runs once here, not inside both deterministic build passes.
# The GovTheory verifier's deterministic-build passes own the two CDK package
# builds, so declare that coverage instead of packaging a third time.
APPTHEORY_RUBRIC_CDK_PACKAGING_COVERED=true bash ./scripts/verify-release-gates.sh
# The release-train provenance self-test and the deterministic release-cycle
# regression are not repeated here: the required "Release/security gates" job
# runs both on every staging pull request (scripts/verify-ci-rubric-enforced.sh
# pins that wiring), so a second run would only re-execute a check the merge
# already requires.
# The lab candidate builder is the fail-closed entry point for "build AppTheory at a
# pinned commit" (docs/development/planning/apptheory/mcp-auth-facade/CANDIDATE_BUILD_INTERFACE.md).
# Run its offline self-test so a builder that stops refusing live, environment input, a dirty
# tree, a wrong tree or a tampered surface hash fails the rubric instead of the lab proof.
bash ./scripts/lab/candidate-build-self-test.sh
bash ./gov-infra/verifiers/gov-verify-rubric.sh

echo "rubric: PASS"
