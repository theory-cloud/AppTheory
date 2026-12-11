> **Superseded.** This is the dated record of the protected verification closeout of that lane,
> and it is no longer a description of how this repository produces evidence. The lane it
> describes was removed in [#1397](https://github.com/theory-cloud/AppTheory/pull/1397)
> (`asgn_20261211_at_go_pins_tabletheory_7_1_0`): the operator held that a contained evidence
> producer defeats the purpose of producing evidence locally. `scripts/gov-attestation/`,
> `scripts/verify-attestation.sh` and the `attestation-lane` job no longer exist, so every path
> this document names under `scripts/gov-attestation/` is gone. What it records - what the lane
> was, what it executed and what it refused - is kept because it is the provenance of the controls
> that were removed. The current model is described in:
> [validation-evidence.md](../development/validation-evidence.md).

# AppTheory R3-1c: protected verification closeout — implementation record

Assignment `asgn_20261209_at_r3_1_reference_producer` (Linear THE-3780, framework-first
R3-1). This is the final verification pull request of the finite evidence-trust
migration, branched from the clean `staging` merge of #1393:

| Item | Value |
| --- | --- |
| Base | `staging@d2b57a1d5d170cf25dc0297095ce19f7db6799e5` |
| Base tree | `5ef1493ce62a71f7332a3b18e1be69ae091e961c` |
| Branch | `apptheory/r3-1c-protected-verification-20261209` |
| Merge lineage | #1391 `e164de649` (lane), #1392 `82edaf6f711a` (adoption, identities), #1393 `d2b57a1d5d170` → merge `d2b57a1d5d170` |
| Maturity | source/CI verification only — no deployment, cloud, ruleset mutation or installed-behaviour claim |

This document **re-verifies** the nineteen enumerated rows and the R1/canonical-plan
controls at the accepted head, joins each row to the control that decides it, records what
was and was not executed on this host, and states the limits that survive the merge. It adds
no product behaviour: the pull request that carries it changes no file under
`scripts/gov-attestation/` and no file under `.github/`, so the protected verifier — not the
candidate — is what decides its verdict.

## The forbidden change is measured, not declared

The phase constraint is *no pinned path*. The verification is not an assertion in prose:

```bash
# No tracked change under the verifier file set, the workflow tree, or the schema/policy.
git diff --name-only origin/staging...HEAD -- scripts/gov-attestation .github ; echo "exit=$?"

# No pinned input differs from the protected commit.
git diff --stat origin/staging...HEAD -- scripts/gov-attestation/attestation-policy.json \
  scripts/gov-attestation/attestation.schema.json scripts/gov-attestation/plan/attestation-reference.json
```

Empty output from the first command, and the verifier file-set digest of this head equal to
the protected one, is the whole claim. The verifier pin of the protected ref at this base is

```
sha256:351ee12213aa3c23faeb6aff85f1f95bf4ddf64ddfbf4e050ac7066b6899ffc9
```

and `scripts/gov-attestation/run-lane.sh` records `class=merge-eligible` only after it has
measured that the candidate's deciding file set (the ten files in `attestation.VERIFIER_FILES`)
is byte-for-byte the verifier's own — `attestation.run_classification()` →
`verifier_divergence()`. A candidate that changes one byte of that set is
`verifier-divergent` and review-only for itself, which is why this phase's "no pinned path"
constraint and the lane's own rule are the same rule rather than two claims.

## What a green lane now means at this head

The encoded policy on the protected ref (`scripts/gov-attestation/attestation-policy.json`)
carries:

* `lane.protectedDemand: merge-eligible` — the protected verifier answers a merge-eligible
  demand, and the policy loader refuses a policy that says otherwise for a candidate;
* `canonicalPlan` — `plan/attestation-reference.json`, `sha256:6d4bc7581377f256fffe5a7ab
  c393c382ffab6e1a6c23498b931a766c7bf8d75`, inside the verifier file set;
* `protectedVerifierWorkflow` and `producerWorkflow` — `.github/workflows/ci.yml#attestation-lane`,
  resolved against the real workflow file rather than compared with each other.

So a staging pull request whose verifier file set is unchanged gets an attestation that says
`verification.verified: true`, `trust_class: protected_attestation_workflow`, a verifier pin
measured over the protected checkout, a canonical-plan binding that names the executed plan,
and `acceptance.merge_eligible: true` — subject to the source being a `pull_request` event at
`refs/pull/<n>/head`, the runner class being `fresh_ci_container`, credentials `none`, every
gate record `PASS`, and the readback agreeing on run, attempt, head, tree and manifest.

**A document cannot contain the run that attests its own commit.** The exact
run/attempt/event/head/tree/manifest/verifier-ancestry readback for this pull request's head
is therefore recorded in the pull request body, from the run API, after the checks finish —
not frozen into this file, where it would necessarily describe a different commit. What this
file can state is the *shape* the readback must satisfy, and it does: the seven bindings the
consumer refuses independently (`head-mismatch`, `tree-mismatch`, `run-mismatch`,
`attempt-mismatch`, `manifest-mismatch`, `verifier-pin-mismatch`, `protected-ref-mismatch`),
each with its own exit-1 refusal.

## Nineteen rows, re-verified at this head

Every row was re-run here, not quoted from an earlier closeout. The command column is what
was executed; the observed column is what it decided. Shell scripts are invoked with
GNU bash 5 on `PATH` (macOS `/bin/bash` is 3.2 and lacks `mapfile` and `${var,,}`; with
3.2 the release/evidence scripts fail on the *shell*, not on their subject — recorded
here because a red result from the wrong shell is as misleading as a green one from the
wrong tree).

| Row | Finding | Control that decides it | Command re-run at this head | Observed |
| --- | --- | --- | --- | --- |
| 01 | Keeper reader role lacks `sts:ExternalId` | `cdk/lib/keeper-visibility.ts` requires the encoded `apptheory_keeper_reader_trust.v1` stage configuration; an unencoded stage or an id outside the encoded pattern fails synthesis | `cd cdk && node --test test/keeper-visibility-manifest-attribution.test.cjs test/naming.test.cjs` | PASS, 112 tests; the encoded lab value and a caller-supplied value both reach the trust policy, `bad value with spaces` fails synthesis |
| 03 | Unauthenticated records bypass product CI | shared primitive: the attestation lane produces a bound, protected, merge-eligible attestation for every staging pull request; the consumer refuses a forged or unpinned document | `python3 scripts/gov-attestation/test_consumer.py` | PASS, 28 controls; forged self-attested document refused, merge eligibility without a verifier pin refused |
| 04 | Release branches ship unvalidated source | evidence preflight in `release.yml` and `prerelease.yml`; `verify-release-workflows.sh` pins each gate invocation and its order | `bash scripts/verify-release-workflows.sh` | PASS (includes the 22-case release-eligibility self-test and branch-version-sync controls) |
| 05 | Credential copy exposed before `chmod` | `scripts/local/private_files.py` writes 0600 before the rename; `internal/localrunner` uses the same rule | `go test ./internal/localrunner/ -run AT05 -v` and `python3 scripts/local/test_local_clients.py` | PASS: `TestControl_AT05_private_file_is_created_at_0600_from_the_first_byte`, `TestRepro_AT05_a_private_write_never_follows_a_destination_symlink`, `TestControl_AT05_rewriting_an_existing_key_keeps_it_private`, plus the local-client credential-file control |
| 09 | Spread `require` forms bypass dependency identity | `scripts/require_identity.py` parses every directive form Go accepts and refuses what it cannot interpret | `python3 scripts/test-require-identity.py` | PASS: five `REQUIRE_FORMS` (single-line, block, `// indirect`, comment on the opener, aligned with trailing comment) plus refusal controls |
| 13 | Submitted reviews exhaust release runners | `ci.yml` top-level `concurrency` group + `cancel-in-progress`, pinned by mutation | `bash scripts/test-verify-ci-trigger-parity.sh` | PASS: `drop_concurrency` → `must declare a top-level concurrency group`; `drop_concurrency_cancel` refused |
| 14 | Duplicate success masks a failed release check | `scripts/verify-release-pr-check-lane.sh` detects duplicate contexts and duplicate job names | `bash scripts/verify-release-pr-check-lane.sh --self-test` | PASS (release-lane hostile controls: duplicated record entry, duplicated job name, unsupported trigger filter) |
| 18 | Unsigned evidence bypasses runtime-floor gates | shared primitive: the attestation lane; gate records are verified against the tracked profile, never re-executed | `bash scripts/verify-runtime-floor-claims.sh` and `bash scripts/test-validation-evidence.sh` | PASS both: floor claims resolve to tracked profiles; the evidence self-test exercises unsigned/absent/tainted records |
| 25 | Branch globs bypass trigger parity | `cmd/ci-guard` `requireExactBranchNames` | `go test ./cmd/ci-guard/ -run 'TestGuardRejectsBranchPatternInAFilter\|TestGuardAcceptsExactBranchNames\|TestGuardRejectsUnmodeledTriggerFilters' -v` | PASS: pattern refused, exact names accepted, unmodelled filters refused |
| 26 | Plan JSON exposes SSM through CodeBuild intrinsics | `render-release-artifact-sync-plan.py` refuses credential material; `PlanJSON` redacts `Environment.Variables` to names | `go test ./internal/localrunner/ -run TestPlanJSONNeverPublishesASecretBearingValue -v` and `bash scripts/sync-release-pr-generated.sh --self-test` | PASS: `{{resolve:ssm:/theorycloud/canary/origin-lock}}` never reaches the document, `ORIGIN_LOCK` name kept, caller's spec unchanged |
| 51 | Release override forces non-release versions | `scripts/compute-release-line-version.sh` | `bash scripts/test-release-line-version.sh` | PASS: a docs-only range blocks the override; one `fix:` in the same cycle still advances the counter |
| 53 | Re-recorded unit proof drops the Go dependency | `validation_evidence.py` requires a composed record's `consumed` attribution | `python3 scripts/evidence/test_validation_evidence_residuals.py` | PASS: deleted attribution refused, empty attribution still verifies |
| 54 | Published fixes satisfy fresh-release eligibility | `scripts/verify-release-eligibility.sh` excludes tagged history | `bash scripts/verify-release-eligibility.sh --self-test` | PASS, 22 cases: published fix no longer drives; shallow clone blocked; never-released repository still accepts a fix |
| 63 | Promotions skip full security/build gates | `ci.yml` job `promotion-gates` (protected verifier, promoted content) | `go test ./cmd/ci-guard/ -run TestEvidenceWiring -v` and `bash scripts/verify-ci-rubric-enforced.sh` | PASS: `TestEvidenceWiringPassesOnCompleteWiring`, `TestEvidenceWiringFailsClosed`; rubric-enforced guard pins the promotion job |
| 64 | Global source check stages an unreachable dependency | `scripts/sync-release-pr-generated.sh` stages the enumerated plan | `bash scripts/sync-release-pr-generated.sh --self-test` | PASS: stray file stays untracked, addition+deletion stages both, empty plan refused |
| 66 | Review-event guard accepts mentions, not a branch | `cmd/ci-guard` per-event review base classification | `go test ./cmd/ci-guard/ -run 'Review' -v` | PASS: `TestGuardRejectsAReviewMentionThatIsNotAReviewBase`, `TestGuardRejectsAMissingReviewTrigger`, `TestGuardRejectsUnmodeledReviewActivity`, `TestGuardRejectsReviewBranchFilter` |
| 67 | Unsupported review filter disables CI | `cmd/ci-guard` refuses the filter; `ci.yml` scopes bases in job conditions | `go test ./cmd/ci-guard/ -run TestGuardRejectsReviewBranchFilter -v` and `bash scripts/verify-release-pr-check-lane.sh --self-test` | PASS: the filter is refused in the guard and in the lane check |
| 68 | Stable releases skip dependency-scan freshness | evidence preflight in `release.yml`; the `security-refresh` step is pinned by name and gate | `bash scripts/verify-release-workflows.sh` and `bash scripts/verify-security-refresh.sh` | PASS: gate pinned by name; scanner refresh PASS (govulncheck `v1.8.0`, one unauditable package disclosed: `tabletheory-py` is not on PyPI) |
| 84 | CloudFront plan JSON exposes the origin-lock secret | `internal/localrunner` `redactSecrets` | `go test ./internal/localrunner/ -run TestPlanJSONNeverPublishesASecretBearingValue -v` | PASS: the synthetic origin-lock canary is never serialised, `x-origin-lock` name kept, caller's spec unchanged |

Rows 03 and 18 remain **primitive delivered, enforcement pending** in exactly the way the
R3-1 record states: the lane produces the binding, and making a merge-eligible attestation a
*required context* is an operator ruleset action that this assignment neither performs nor
claims. The observed staging ruleset required contexts are `Rubric (full gate set)`,
`Examples (local harness)`, `Version alignment` and `Release/security gates`; `Attestation
lane` is not among them.

## The controls behind the rows: ordinary success and hostile refusal

`bash scripts/verify-attestation.sh` is the composed gate, and at this head it reports

```
attestation: plan attestation-consumer,attestation-contract,execution-isolation,run-readback
attestation: canonical plan sha256:6d4bc7581377f256fffe5a7abc393c382ffab6e1a6c23498b931a766c7bf8d75
attestation: workflow identity .github/workflows/ci.yml#attestation-lane (demand merge-eligible protected / review-only candidate)
attestation: PASS (contract, consumer and isolation controls; protected demand adopted, candidate demand review-only)
```

with **130 controls**: contract 40, consumer 28, isolation 50, readback 12, plus the lane's
own decision table (`run-lane.sh --self-test`). The controls the assignment names explicitly,
and where they live:

| Required control | Control | Observed |
| --- | --- | --- |
| old verifier accepts forged/unsafe, new refuses | `test_attestation.py` `LegacyShapeOnlyVerifierTests.test_repro_legacy_verifier_accepts_what_this_verifier_refuses` + `..._control_the_legacy_verifier_accepts_the_honest_document` | PASS: the legacy shape-only verifier accepts the forged set; this verifier refuses each for its own code, and still accepts the honest document |
| head/tree/attempt/manifest/verifier-pin/protected-ref mismatches fail closed | `test_consumer.py` `test_repro_each_binding_mismatch_is_refused_with_its_own_code` | PASS: seven labelled refusals, each exit 1 and each naming its own binding |
| FAIL/BLOCKED never merge-eligible | `run-lane.sh` `lane_verdict()` table; `test_isolation.py` failing-plan control | PASS: `*:2` → lane FAIL ("BLOCKED is never a pass"); a failing plan command records FAIL and a non-zero exit |
| an ordinary valid execution still succeeds | `test_isolation.py` `test_control_the_isolated_execution_produces_a_valid_review_only_attestation`, `test_control_the_adopted_protected_attester_issues_a_merge_eligible_attestation` | PASS: review-only for the candidate class, merge-eligible for the protected class |
| host home / socket / credential sentinels absent | `test_isolation.py` `MountIsolationTests`, `EnvironmentIsolationTests`, `test_repro_the_recorded_isolation_facts_report_no_host_home_or_socket` | PASS: host-home mount refused and probed absent, container socket refused, planted credential sentinel never reaches the child |
| atomic credential modes | row 05 controls above | PASS (0600 from the first byte, no symlink follow, rewrite stays private) |
| require-form coverage | row 09 controls above | PASS (five forms + refusal) |
| plan-output canary scrubbing | rows 26 and 84 controls above | PASS (two synthetic canaries, names retained) |
| concurrency caps | row 13 mutations above | PASS (missing group, missing cancellation) |
| protected attestation is not self-issued | `test_isolation.py` `test_repro_local_runner_evidence_can_never_be_merge_eligible`, `..._candidate_verifier_code_can_only_produce_review_only_evidence`, `..._dispatch_evidence_cannot_be_merge_eligible`, `..._a_verifier_pin_mismatch_refuses_the_protected_attestation` | PASS: local, candidate and dispatch evidence are all ineligible; a pin mismatch refuses |
| isolated execution is measured, not labelled | `test_isolation.py` `NetworkEgressTests`: `test_repro_unrestricted_egress_is_refused_not_labelled`, `..._a_mechanism_that_does_not_remove_egress_is_not_enforcement`, `test_control_a_measured_mechanism_is_enforced_and_recorded` | PASS: a host with egress and no working encoded mechanism produces `egress-not-restricted` and no record |
| split-root: the verifier decides from its own root | `test_consumer.py` `test_repro_a_pull_request_checkout_observes_the_pinned_protected_commit`, `test_control_the_pinned_commit_closes_the_bootstrap_once_it_carries_policy`, `test_repro_an_unresolvable_pinned_commit_still_fails_closed`, and `run-lane.sh` `protected_lane_bound()` + the per-file `verifier-content-mismatch` binding | PASS: the candidate's tree cannot be the verifier, a pinned protected commit closes the bootstrap, an unresolvable pin fails closed |
| release lane | `verify-release-pr-check-lane.sh --self-test` (row 14) | PASS |
| canonical plan (AT1392-R0-F1) | `test_attestation.py` `CanonicalPlanBindingTests` (`test_repro_a_substituted_plan_is_classified_review_only`, `..._a_candidate_that_changes_the_verifier_is_review_only`, `..._an_unverifiable_canonical_plan_refuses_to_classify`, `..._a_pin_that_contradicts_the_file_is_refused`, `..._a_plan_outside_the_verifier_file_set_is_refused`), `test_consumer.py` `--expect-plan`/`command-plan-not-canonical`, `test_isolation.py` `test_repro_a_substituted_plan_is_never_merge_eligible` + `..._without_the_binding_the_substituted_plan_would_be_eligible` | PASS: the same substitution that was accepted before the binding is now review-only, and the pre-binding path is reproduced as the control that fails |

### One real lane invocation, on this host, refusing itself

The lane was executed against this checkout in the protected class
(`--protected-dir . --verifier-mode protected`). It bound the verifier, resolved the
workflow identity, classified the run, and then refused to name its own head as the verifier:

```
lane: protected workflow .github/workflows/ci.yml#attestation-lane
lane: verifier=protected pin=sha256:351ee12213aa3c23faeb6aff85f1f95bf4ddf64ddfbf4e050ac7066b6899ffc9 demand=merge-eligible
lane: content=…/AppTheory@d2b57a1d5d170cf25dc0297095ce19f7db6799e5 protected=refs/heads/staging@d2b57a1d5d170cf25dc0297095ce19f7db6799e5
lane: class=merge-eligible plan=sha256:6d4bc7581377f256fffe5a7abc393c382ffab6e1a6c23498b931a766c7bf8d75
producer: FAIL (verifier-self: the producer cannot name its own head as the verifier checkout; pass --verifier-checkout with the protected-ref commit it was invoked from)
lane: FAIL (execution-plan-failed: see the producer output above)
```

That is the correct shape for a host run: the *classification* is merge-eligible (the
verifier file set is the protected one and the executed plan is canonical), while the
*attestation* is refused because this process is the candidate. A merge-eligible attestation
therefore requires two roots, which only the hosted lane has (`verifier` checked out at
`refs/heads/staging`, `content` at the pull-request head). This is also why no local
merge-eligible attestation is produced or claimed here: producing one would require a second
checkout of this repository, which this phase forbids.

## Gate records and evidence joins

CI verifies records; it never re-executes a gate. The records that carry this phase's
product evidence were verified against this tree (`python3 scripts/evidence/validation_evidence.py
verify --gate <id>` returns 0 for each), and the joins are:

| Gate | Record | Scope digest | Recorded |
| --- | --- | --- | --- |
| `rubric` | `gov-infra/evidence/proportionate/rubric/default.json` | re-collected in this pull request (see the evidence commit) | this head |
| `go` | `.../go/default.json` | `sha256:d5280d3760c9…` | 2026-12-09T16:52:09Z |
| `unit` | `.../unit/default.json` | `sha256:ce4b34d5867e…` | 2026-12-09T16:53:10Z |
| `ts` | `.../ts/default.json` (+ `floor-node22`, `node26-py3.15`) | `sha256:ae8e6679e720…` | 2026-12-09T15:29:43Z |
| `py` | `.../py/default.json` (+ `floor-py3.12`, `node26-py3.15`) | `sha256:d445215e3cd8…` | 2026-12-09T15:30:16Z |
| `contract-tests` | `.../contract-tests/default.json` (+ four floor profiles) | `sha256:4246692092c0…` | 2026-12-09T01:50:00Z |
| `cdk-go-drift` | `.../cdk-go-drift/default.json` (+ two profiles) | `sha256:f656854a5bfe…` | 2026-12-09T16:53:33Z |
| `consumer-install` | `.../consumer-install/default.json` (+ `node26-py3.15`) | `sha256:068280034ce6…` | 2026-12-09T16:11:33Z |
| `examples-local` | `.../examples-local/default.json` | `sha256:3dd6356d3244…` | 2026-12-09T20:01:33Z |
| `security-refresh` | `.../security-refresh/default.json` | `sha256:3b9c13239056…` | 2026-12-09T15:32:47Z |
| `deterministic-builds` | `.../deterministic-builds/default.json` | `sha256:87da110bab4a…` | 2026-12-09T16:10:38Z |

Only `rubric` declares scope `**`, so it is the only record a documentation change stales;
it was genuinely re-collected on this tree rather than carried over, and the record commit
names the log and scope digest it produced. Every other record above is genuinely
re-verified, not re-dated: the collector refuses a dirty tree, and a record whose scope
digest disagrees with the tree fails with `gate scope inputs changed`.

## What this phase does not claim

- **The lane authorizes; it does not gate.** A review-only document exits 0 after a real
  execution — the classification carries the refusal, not the exit code. Requiring a
  merge-eligible attestation as a *merge condition* is an operator ruleset action (rows
  03/18), unchanged by this pull request.
- **No ruleset, Keeper trust-policy or live-enforcement observation is made here.** Those
  are read-only operator observations; the ruleset's required-context set was read read-only
  and is quoted above as the reason rows 03/18 stay enforcement-pending.
- **The binding compares plans, not the programs they run.** The plan's commands execute
  candidate-tree code by design; a candidate that changes the deciding verifier set is
  `verifier-divergent` and review-only for itself, and the paired review covers gate code.
- **The runner image is not digest-addressable from a workflow**;
  `execution.runner.image_sha256` binds the toolchain lock set — a documented substitution.
- **Artifact-store readback is not wired**: the manifest digest is recomputed from the
  produced bytes and bound through the run API's identity, attempt, head and derived tree.
- **Isolation is enforced by the runner class, not a kernel sandbox.** The producer removes
  every pointer to host authority and probes their absence; egress is measured, enforced and
  read back, and a host where no encoded mechanism removes egress refuses rather than
  relabelling.
- **Host-shell note, disclosed rather than hidden.** On macOS `/bin/bash` (3.2) the release
  and evidence scripts fail on `mapfile`/`${var,,}`; every red result observed under that
  shell was the shell's, and each was re-run under bash 5.3.20 where it passed. Release
  automation runs bash 5 in CI, so this is a host artefact, not a gate state.
- **Host-tooling note, same class.** `gov-verify-rubric.sh` snapshots the tree with
  `tar --ignore-failed-read`, which GNU tar accepts and BSD tar (macOS `/usr/bin/tar`)
  refuses, so SEC-3 reports BLOCKED on a host whose `tar` is bsdtar; the repository's own
  `verify-builds.sh` already selects GNU tar "when present because CI requires" the flag.
  CI runs GNU tar, so this too is a host artefact.
- **Go coverage is sensitive to the local test cache, and the gate was not touched.** A
  cache populated by narrower `go test -run …` invocations made the collector's coverage
  command report `89.9% < 90%` on this tree; `go clean -testcache` and the same command on
  the same tree reported `90.0%` and PASS. The threshold stays `90`, no package was excluded
  and no exclusion was added — the disclosure is the point, because a 0.1% margin quoted
  without its cache state is exactly the kind of number this migration exists to stop
  accepting.
- **A stale GitHub `in_progress:success` label is a reporting artefact, not a claim.** Where
  a check run's job-level conclusion and every job step are complete while the published
  check-run state still reads `in_progress`, the completed parent run and steps are the
  evidence; the stale label is named, never rounded into a count.
- **The pre-existing unresolved-ref logging defect is not fixed here and is not claimed
  fixed.** `git rev-parse` echoes an unresolvable argument, so the lane's
  "protected ref not observable" notice does not fire for a garbage ref name; the run then
  refuses on the mismatch. It fails closed, no false accept was demonstrated, and it stays a
  disclosed `THE-3780` defect rather than cosmetic work folded into this phase.

## Reproduction

```bash
# composed attestation gate (130 controls + lane decision table)
bash scripts/verify-attestation.sh
bash scripts/gov-attestation/run-lane.sh --self-test

# no pinned path changed by this candidate
git diff --name-only origin/staging...HEAD -- scripts/gov-attestation .github

# the nineteen rows, one command each (see the table above)
bash scripts/verify-release-workflows.sh
bash scripts/verify-release-eligibility.sh --self-test
bash scripts/verify-release-pr-check-lane.sh --self-test
bash scripts/verify-ci-rubric-enforced.sh
bash scripts/verify-runtime-floor-claims.sh
bash scripts/verify-security-refresh.sh
bash scripts/test-validation-evidence.sh
python3 scripts/evidence/test_validation_evidence_residuals.py
python3 scripts/test-require-identity.py
bash scripts/test-release-line-version.sh
bash scripts/sync-release-pr-generated.sh --self-test
bash scripts/test-verify-ci-trigger-parity.sh
python3 scripts/local/test_local_clients.py
go test ./cmd/ci-guard/ ./internal/localrunner/ ./internal/localcloudfront/
(cd cdk && npm test)

# repo-standard and evidence state
make test && make lint && make rubric
python3 scripts/evidence/validation_evidence.py verify --gate <gate-id>
```
