> **Superseded.** This is the dated record of the reference producer and the protected attestation
> lane, and it is no longer a description of how this repository produces evidence. The lane it
> describes was removed in [#1397](https://github.com/theory-cloud/AppTheory/pull/1397)
> (`asgn_20261211_at_go_pins_tabletheory_7_1_0`): the operator held that a contained evidence
> producer defeats the purpose of producing evidence locally. `scripts/gov-attestation/`,
> `scripts/verify-attestation.sh` and the `attestation-lane` job no longer exist, so every path
> this document names under `scripts/gov-attestation/` is gone. What it records - what the lane
> was, what it executed and what it refused - is kept because it is the provenance of the controls
> that were removed. The current model is described in:
> [validation-evidence.md](../development/validation-evidence.md).

# AppTheory R3-1: reference producer and protected attestation — implementation record

Assignment `asgn_20261209_at_r3_1_reference_producer` (Linear THE-3780, framework-first
R3-1), branch `apptheory/r3-1-reference-producer-20261209`, pull request #1391. The
record now spans the three bounded pull requests the assignment was sequenced into:
#1391 on `staging@f727e0670ebee40511190f3b2c1b5e9e8e79035b` (the lane and the shared
primitives), #1392 on `staging@e164de649df6dc9fdeeb543741816e2853a0e9f9` (the adopted
demand and the resolved workflow identity), and #1393 on
`staging@82edaf6f711a7851f6b87c70ee1f33b6145776dc` (the canonical-plan binding).

This document records what this change implements, what it validates, and — with equal
weight — what it does **not** claim. It is not an adjudication of the residual-analysis
rows: R3-5 owns the joins, and nothing here rewrites an earlier verdict.

## What the lane is

`scripts/gov-attestation/` implements AppTheory's reference consumer of the Factory-owned
contract `contracts/gov-evidence/execution-attestation/v0.1`:

| Piece | Module | What it proves |
| --- | --- | --- |
| Isolated execution | `isolation.py`, `producer.py` | The executed bytes are the committed tree exported into a fresh workspace; the child environment is an allowlist; a host home or container socket is refused and probed; plan, toolchain lock, argv and logs are digest-bound. |
| Protected attestation | `attester.py`, `readback.py` | The actual run identity, attempt, head, event, ref, candidate tree and artifact manifest, read back from the run API and the git object graph, plus the verifier's own ancestry. |
| Fail-closed consumption | `consumer.py` | Valid, fresh, bound to this head/tree/run/attempt/manifest/verifier pin, merge-eligible only for a `pull_request` source with `refs/pull/<number>/head`. |
| Contract and policy | `attestation.py`, `attestation-policy.json`, `attestation.schema.json` | Offline schema evaluation that refuses unknown keywords, the semantic invariants, and the encoded trust policy; a drifted vendored schema fails against its pin. |

`bash scripts/verify-attestation.sh` runs the contract, consumer, isolation and readback
controls plus the lane's own decision table, and it is part of `make rubric`. The CI lane
(`ci.yml` job `attestation-lane`) executes the tracked plan on every staging pull request
and attests its own real run.

### Review-only is a class, not a red result

The lane demands a verdict from the consumer according to **where its verifier code came
from**, and what it may answer is an encoded switch. `lane.protectedDemand` is
`merge-eligible`: a protected verifier reads the protected policy and answers a
merge-eligible demand. `lane.candidateDemand` stays `review-only`, and the policy loader
refuses a policy that says otherwise, so a candidate verifier cannot demand eligibility for
itself. A candidate verifier — the pull request that changed the policy — is answered
review-only, and passes only when the document it accepted claims no authority
(`merge_eligible: false`). Asking a candidate verifier for eligibility produced a red check
for work that had actually run, which teaches everyone to ignore the lane; a green check
with nothing verified would be the opposite failure. `lane_verdict()` holds the whole table
and `run-lane.sh --self-test` pins it, including the refusal of a `BLOCKED` answer to a
review-only demand.

The bootstrap closes itself: once the protected commit carries
`scripts/gov-attestation/attestation-policy.json`, a candidate verifier is refused
outright (`protected-policy-present-but-verifier-candidate`) instead of reporting
review-only for a state in which the protected verifier was supposed to run.

### Adoption is encoded, and the identities it names are resolved

The lane's own adoption had to be finished after the bootstrap merged, and this pull
request is that bounded correction (R3-1b). Two defects were reproduced first, both pinned
to the protected path rather than to a candidate's claim:

1. `lane.protectedDemand` was `review-only`, so `attester.py` computed
   `adoption = policy.protected_lane_demand == "merge-eligible"` as false and
   `acceptance.merge_eligible` could never be true, no matter how complete the readback.
   A real protected execution showed the contradiction: four gates `PASS`, `verified:
   true`, `trust_class: protected_attestation_workflow`, and
   `merge_eligible: false` with the reason `… the encoded policy does not yet permit a
   merge-eligible verdict`. The switch is now `merge-eligible`.
2. The policy, producer and attester named `.github/workflows/ci.yml#attestation-execution`
   and `#attestation-attestor`; the workflow declares exactly one job, `attestation-lane`.
   The identity was internally consistent and externally wrong, and no control compared it
   with the workflow file. Both roles now name
   `.github/workflows/ci.yml#attestation-lane`, and `attestation.workflow_identity_errors()`
   resolves **both halves of every encoded identity** against the real file: a job the file
   does not declare is `workflow-identity-unresolvable`, a missing file is
   `workflow-identity-missing`, a malformed identity is `workflow-identity-invalid`. The
   emitted `producer.job_id` must be the job in `producer.workflow`, and a protected run
   additionally requires that job to be the one that invokes the lane.

Adoption does not loosen invariant 6. The demand is read from the **verifier** checkout, so
this pull request still answers `review-only` — its own policy change cannot set the demand
for its own run. The first merge-eligible attestation can only be produced by a later
pull request whose protected base already carries the adopted policy. Once the adopted
lane is on that ref, a run whose content policy differs from the protected one prints the
split (`lane: NOTICE (the content tree's protected demand is …; this run answers … from
the protected verifier policy)`); the run that lands the adoption is driven by the
pre-adoption lane, which has no such notice and answers `review-only` because that policy
says `review-only`.

### The plan a merge-eligible verdict names is the protected plan

`AT1392-R0-F1` reproduced first, on the merged lane: the producer executed the command
plan from the **candidate** content checkout and recorded its digest, and nothing
compared that digest with the plan the protected verifier names. Running the shipped
chain in the protected class against a one-command plan
(`python3 -c 'import sys; sys.exit(0)'`) produced `merge_eligible: true` with
`inputs.command_plan_sha256` equal to the vacuous plan's digest and the consumer
accepting it for a merge-eligible demand. If the lane becomes a required check, that is
a candidate-authored waiver of every gate it is supposed to run.

The binding is now measured in three places, all over bytes rather than declarations:

1. **The lane and the producer** resolve the canonical plan from the *verifier*
   checkout (`canonicalPlan` in the protected `attestation-policy.json`, defaulting to
   the tracked `plan/attestation-reference.json`, which is inside the verifier file set
   and therefore inside the verifier pin). A verifier that cannot resolve it refuses
   before anything executes (`command-plan-unverifiable`,
   `command-plan-policy-mismatch`); a manifest records the executed digest, the
   canonical digest and whether they agree.
2. **The protected attester** recomputes the comparison over the verifier root it was
   given, refuses a document whose plan field disagrees with the bundle
   (`command-plan-mismatch`), and issues a merge-eligible verdict only when the
   comparison holds. The reason names the two digests when it does not.
3. **The consumer** repeats the comparison under a merge-eligible demand
   (`command-plan-not-canonical`), and compares `--expect-plan` with the document when a
   caller states the digest it observed.

The classification lives once, in `attestation.run_classification()`, and both the lane
and the attester call it, so the demand the consumer is asked for and the verdict the
attester issues cannot diverge. Two consequences are deliberate:

* A substituted plan is **review-only**, not silently graded: the run still happened,
  the evidence still says what ran, and the authority is gone.
* A candidate that changes any file in the deciding verifier set is
  `verifier-divergent` and review-only **for itself** — invariant 6, applied to the file
  set rather than only to the policy. The verifier a pull request would install is never
  the verifier that authorized it.

An absent pin is not a licence to skip the comparison: the plan is resolved from the
verifier checkout by content either way, which is what lets this fix bind a protected
policy that has not been re-pinned yet. Changing the plan is a reviewed change to the
plan and the encoded pin together, and it carries authority only once it is on a
protected ref.

## Row status after this change

All nineteen enumerated rows are implemented, each with a failing-first repro and an
ordinary authorized-success control.

| Row | Class | Where | Controls |
| --- | --- | --- | --- |
| 01 | Keeper reader ExternalId | `cdk/lib/keeper-visibility.ts`, encoded `cdk/keeper-reader-trust.json`, `cdk-go` regeneration, `docs/features/logging-and-visibility.md` | unencoded stage fails synthesis; unusable id fails synthesis; encoded default and caller-supplied value both reach the trust |
| 03 | unauthenticated records bypass product CI | shared primitive: the attestation lane | see the enforcement note below |
| 04 | release branches ship unvalidated source | evidence preflight in `release.yml` and `prerelease.yml` | `verify-release-workflows.sh` pins each gate invocation and its step order |
| 05 | credential copy before chmod | `scripts/local/private_files.py`, `internal/localrunner`, `codebuild_api.go` | `TestRepro_AT05_*`, `TestControl_AT05_*`, `PrivateCredentialFileTests` |
| 09 | spread require forms bypass identity | `scripts/require_identity.py` | `scripts/test-require-identity.py` (12 cases, incl. unclosed directives) |
| 13 | reviews exhaust release runners | `ci.yml` concurrency group, `cmd/ci-guard` concurrency policy | two mutations in `scripts/test-verify-ci-trigger-parity.sh` |
| 14 | duplicate success masks a failed check | `scripts/verify-release-pr-check-lane.sh` | duplicated record entry, duplicated job name, unsupported trigger filter |
| 18 | unsigned evidence bypasses runtime-floor gates | shared primitive: the attestation lane | see the enforcement note below |
| 25 | branch globs bypass trigger parity | `cmd/ci-guard/workflow.go` `requireExactBranchNames` | four pattern spellings refused, exact names still classify |
| 26 | plan JSON exposes SSM through CodeBuild intrinsics | `render-release-artifact-sync-plan.py` refuses credential material; `PlanJSON` redacts `Environment.Variables` to their names | credential canary refuses the plan and no payload is written; the plan JSON keeps the variable names and drops the value |
| 51 | release override forces a version | `scripts/compute-release-line-version.sh` | docs-only range blocks; one fix in the same cycle still advances the counter |
| 53 | re-recorded unit proof drops its Go dependency | `scripts/evidence/validation_evidence.py` requires `consumed` | deleted attribution refused; empty attribution still verifies |
| 54 | published fixes satisfy fresh-release eligibility | `scripts/verify-release-eligibility.sh` excludes tagged history | published fix no longer drives; shallow clone blocks; never-released repository still accepts a fix |
| 63 | promotions skip full security/build gates | `ci.yml` job `promotion-gates` (protected verifier, promoted content) | dropping the dependency-scan record fails the evidence-wiring guard |
| 64 | global source check stages an unreachable dependency | `scripts/sync-release-pr-generated.sh` stages the enumerated plan | stray file stays untracked; addition+deletion stages both; empty plan refused |
| 66 | review-event guard accepts mentions, not a branch | `cmd/ci-guard` per-event review base classification | mention-without-coverage refused; both release-branch reviews required for each required context |
| 67 | unsupported review filter disables CI | `cmd/ci-guard` refuses the filter; `ci.yml` scopes bases in job conditions | filter refused in the guard, the lane check and the rubric pins |
| 68 | stable releases skip dependency-scan freshness | evidence preflight in `release.yml` (and `prerelease.yml`) | the `security-refresh` step is pinned by name and by gate |
| 84 | CloudFront plan JSON exposes the origin-lock secret | `internal/localrunner/runner.go` `redactSecrets`, `internal/localcloudfront` | origin-lock canary never serialised; header names kept; caller's spec unchanged |

### Rows 03 and 18: primitive delivered, enforcement pending

Both rows are about a record that is accepted without an authenticated execution bound to
the candidate. The lane produces that binding for every staging pull request, and its
verifier is now protected with the adoption encoded (`lane.protectedDemand:
merge-eligible`), so a green lane at a later pull request is a merge-eligible attestation
rather than a review-only one. What the lane still cannot do from inside a pull request is
make itself a **merge condition**: the staging ruleset's required checks are `Rubric (full
gate set)`, `Examples (local harness)`, `Version alignment` and `Release/security gates`,
and neither the individual evidence-aware jobs nor `Attestation lane` is among them.

The trust-policy file reached the protected branch when the lane merged, which is what makes
the verifier protected; encoding the adopted demand is this change. Turning the attestation
into a required context is an operator ruleset action that this assignment does not perform
and does not claim.

## Proof limits of this change

- **The verdict for the pull request that changes the binding is decided by the verifier on
  the protected ref, not by the code it changes.** Invariant 6 runs in both directions: the
  lane that grades this change is the one already merged, so the class it reports for this
  head is the class the *base* rules produce. The binding this change adds therefore reaches
  every later pull request before it reaches this one, and a hosted run is the only place
  its verdict can be observed. What the controls below prove is that the new code refuses
  the substitution; they do not claim the base code already did.
- **A plan change is a reviewed policy change, and it is not self-adopting.** The canonical
  plan and its pin live in the verifier file set, so changing the plan means changing a file
  the verifier pin covers. Until that lands on a protected ref, a pull request carrying it
  is graded against the plan already there, which is the same two-phase shape as R3-1a.
  There is no waiver, no flag and no operator-set environment variable that bypasses it.
- **The lane authorizes; it does not yet gate.** A review-only document exits 0 after a real
  execution, so `merge_eligible: false` is the refusal and the exit code is not. Making the
  attestation a merge *condition* means requiring a merge-eligible attestation from the
  ruleset, which is the operator action THE-3780 rows 03/18 still name.
- **The binding compares plans, not the programs they run.** The plan's commands still
  execute code from the candidate tree. A candidate that changes the deciding verifier file
  set is `verifier-divergent` and review-only for itself, but a candidate is free to change
  the *gate implementations* the plan invokes only insofar as the gates themselves are code
  under review — that is what attesting a candidate means, and the paired review is what
  covers it.
- **The runner image is not digest-addressable from the workflow.** The attestation binds
  the toolchain lock set as `execution.runner.image_sha256` for the GitHub-hosted runner;
  that is a documented substitution, not an image digest.
- **Artifact-store readback is not wired.** The manifest digest is recomputed by the
  protected verifier from the produced bytes and bound to the run through the API's run
  identity, attempt, head and derived tree.
- **The isolation producer removes pointers to host authority and probes their absence.** It
  is not a kernel sandbox: without a container runtime it cannot stop a command from opening
  a host path it guesses. The `fresh_ci_container` class is what turns the record into
  enforced isolation, and the local class can never be merge-eligible.
- **A staging pull request review re-reports `Release/security gates`.** The review trigger
  now carries no branch filter (the event supports none), so each job names the bases it
  reports on. `Release/security gates` is deliberately unconditional —
  `verify-ci-rubric-enforced.sh` forbids a job-level `if:` on it, because a condition is how
  a required always-executing gate gets vacated — so a code-owner review of a staging pull
  request runs it a second time on the same head. The run is deterministic over that head,
  which is what keeps the two reports equal, and row 14's duplicate-context detection now
  covers the declaration side of the same class. It remains a duplicate execution surface,
  recorded here rather than claimed away.
- **Nothing here observes live GitHub ruleset enforcement or Keeper trust policy.** Those are
  the F3/F5 read-only observations and remain named blockers for the closeout, not assertions
  made by this change. The Keeper `sts:ExternalId` value is coordinated through the encoded
  stage configuration and the documented consumer contract; no live trust-policy read was
  performed, because an AWS read is outside this assignment's authority.
- **No deployment, cloud action, customer-workload or installed-behavior claim.** The
  attestation's own `proof.does_not_prove` carries those limits in every document.

## Reproduction

```bash
bash scripts/verify-attestation.sh                 # contract, consumer, isolation, readback, lane table
bash scripts/gov-attestation/run-lane.sh --self-test
bash scripts/gov-attestation/run-lane.sh --local-readback   # reviewer dry run, review-only
go test ./cmd/ci-guard/                            # rows 25/63/66/67
bash scripts/test-verify-ci-trigger-parity.sh      # rows 13/25/66/67
bash scripts/verify-release-pr-check-lane.sh --self-test   # row 14
bash scripts/test-release-line-version.sh          # row 51
bash scripts/verify-release-eligibility.sh --self-test     # row 54
bash scripts/sync-release-pr-generated.sh --self-test      # rows 26/64/84 (plan side)
go test ./internal/localrunner/                    # rows 26/84
cd cdk && npm test                                 # row 01
```

`--local-readback` synthesizes the readback from the checkout and prints a notice: it proves
orchestration, never the run. The CI job never passes it.
