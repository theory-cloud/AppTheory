# AppTheory R3-1: reference producer and protected attestation — implementation record

Assignment `asgn_20261209_at_r3_1_reference_producer` (Linear THE-3780, framework-first
R3-1), base `staging@f727e0670ebee40511190f3b2c1b5e9e8e79035b`, branch
`apptheory/r3-1-reference-producer-20261209`.

This document records what this change implements, what it validates locally, and — with
equal weight — what it does **not** close. It is deliberately not an adjudication of the
residual-analysis rows: R3-5 owns the joins, and nothing here rewrites an earlier verdict.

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
controls, and it is part of `make rubric`. The CI lane (`ci.yml` job `attestation-lane`)
executes the tracked plan on every staging pull request and attests its own real run.

## Row status after this change

Closed in this change, with failing-first controls and an ordinary authorized-success control:

| Row | Class | Where |
| --- | --- | --- |
| 05 | F4 atomic credential files | `scripts/local/private_files.py`, `local_clients.py`, `run_examples_local.py`, `internal/localrunner/tls.go`, `codebuild_api.go`; controls in `scripts/local/test_local_clients.py` and `internal/localrunner/at_row05_private_files_test.py` |
| 09 | F6 require-form coverage | `scripts/require_identity.py`, `verify-scaffold-examples.sh`; controls in `scripts/test-require-identity.py` |
| 13 | F9 concurrency caps | `ci.yml` concurrency group, `cmd/ci-guard` concurrency policy, two mutations in `scripts/test-verify-ci-trigger-parity.sh` |

Delivered as shared primitives with the enforcement step named, not claimed:

| Row | Class | State |
| --- | --- | --- |
| 03 | unauthenticated records bypass product CI | The attestation lane now produces a bound, verifiable execution attestation for every staging pull request. Product gates still verify committed records; making the attestation a merge condition is a ruleset action (F3/F5 observation) that this assignment does not authorize. |
| 18 | unsigned evidence bypasses runtime-floor gates | Same primitive; the floor claims keep executing in the required job, so the bypass surface is unchanged until the attestation gates a merge. |

Open, not attempted in this change. Each is recorded here so the next assignment starts
from the real state rather than from a claim:

| Row | Class | What remains |
| --- | --- | --- |
| 01 | Keeper reader ExternalId | Encoded stage configuration and consumer coordination; no exploit or live trust-policy proof may be claimed. |
| 04 | release branches ship unvalidated source | An evidence/provenance step inside `release.yml` and `prerelease.yml`, pinned by `verify-release-workflows.sh`. |
| 14 | duplicate success masks a failed release check | Duplicate required-context detection in `verify-release-pr-check-lane.sh` (the concurrency cap reduces exposure only). |
| 25 / 66 / 67 | F7 branch-condition evaluation | `pull_request_review` branch filters are still parsed as strings by both guards, and `ci.yml` still carries a `branches:` filter the event does not support; the three sites must change together. |
| 26 / 84 | F8 plan-output secret scrubbing | A scrubbing/refusal path in `render-release-artifact-sync-plan.py` and the CDK plan output, with synthetic canaries. |
| 51 | release override forces a version | `compute-release-line-version.sh` emits an override for non-release-driving ranges. |
| 53 | re-recorded unit proof drops its Go dependency | `validation_evidence.py` verifies `consumed` only when present; the attribution is not required. |
| 54 | published fixes satisfy fresh-release eligibility | `verify-release-eligibility.sh` counts a tagged, already-published commit as a fresh driver by design; the pinned control must flip with the fix. |
| 63 | promotions skip full security/build gates | Promotion-time gate verification in `verify-release-train-promotion.sh` or a new pinned job. |
| 64 | global source check stages an unreachable dependency | `git add -A` over directory pathspecs in `sync-release-pr-generated.sh`. |
| 68 | stable releases skip dependency-scan freshness | The `security-refresh` `if:` excludes the generated release pull request and `release.yml` runs no scan. |

## Proof limits of this change

- **No protected-class attestation exists yet, and none can exist for this pull request.**
  Contract invariant 6 says a candidate cannot make its own verifier authoritative, so the
  lane runs here in the review-only class: `trust_class: isolated_local`,
  `verified: false`, `merge_eligible: false`, and the consumer reports
  `BLOCKED (protected-policy-pending)`. The tolerance is observed in git
  (`git cat-file -e refs/heads/staging:scripts/gov-attestation/attestation-policy.json`) and
  refuses with `bootstrap-closed` the moment the policy is merged. BLOCKED is never a pass.
- **The runner image is not digest-addressable from the workflow.** The attestation binds
  the toolchain lock set as `execution.runner.image_sha256` for the GitHub-hosted runner;
  that is a documented substitution, not an image digest.
- **Artifact-store readback is not wired.** The manifest digest is recomputed by the
  protected verifier from the produced bytes and bound to the run through the API's run
  identity, attempt, head and derived tree; an upload/download digest readback would need an
  action pin reviewed on its own terms.
- **The isolation producer removes pointers to host authority and probes their absence.** It
  is not a kernel sandbox: without a container runtime it cannot stop a command from opening
  a host path it guesses. The `fresh_ci_container` class is what turns the record into
  enforced isolation, and the local class can never be merge-eligible.
- **Nothing here observes live GitHub ruleset enforcement or Keeper trust policy.** Those are
  the F3/F5 read-only observations and remain named blockers for the closeout, not assertions
  made by this change.
- **No deployment, cloud action, customer-workload or installed-behavior claim.** The
  attestation's own `proof.does_not_prove` carries those limits in every document.

## Reproduction

```bash
bash scripts/verify-attestation.sh                 # contract, consumer, isolation, readback
bash scripts/gov-attestation/run-lane.sh --local-readback   # reviewer dry run, review-only
bash scripts/test-require-identity.py              # F6 controls
python3 scripts/local/test_local_clients.py        # F4 controls
bash scripts/test-verify-ci-trigger-parity.sh      # F9 controls and the staging job shape
```

`--local-readback` synthesizes the readback from the checkout and prints a notice: it proves
orchestration, never the run. The CI job never passes it.
