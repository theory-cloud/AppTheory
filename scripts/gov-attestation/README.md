# Reference isolated execution and protected attestation

This directory is AppTheory's implementation of the Factory-owned evidence
contract `theorycloud_execution_attestation.v0.1`
(`contracts/gov-evidence/execution-attestation/v0.1` in the Factory repository)
and of the R3-1 shared primitives it needs: collector isolation, a protected
attestation producer, and a fail-closed consumer verifier.

The contract is the specification. `attestation.schema.json` is a **vendored,
byte-identical copy** of the contract schema; the copy's digest is pinned in
`attestation-policy.json` and asserted by `test_attestation.py`, so a schema
that drifts from the pin fails closed. Do not hand-edit the vendored schema:
re-vendor it and update the pin in the same change, or the pin refuses both.

## What runs where

| Piece | Surface | What it proves |
| --- | --- | --- |
| `isolation.py` | local/CI execution | The executed bytes are the committed tree, exported into a fresh workspace; the child environment is an allowlist; a host home or container socket is refused and its absence is probed. |
| `producer.py` | candidate pull request, no secrets | A digest-bound command plan ran, with one command/exit/log digest per gate and an artifact manifest. Its output is `isolated_local` and **never** merge-eligible. |
| `attester.py` | protected ref, readback | The actual run attempt, head, tree and artifact manifest of that run, read back from the run API, plus the verifier's own ancestry. Trust is decided by where the verifier code came from. |
| `consumer.py` | any CI gate | Fail-closed verification: valid, fresh, bound to *this* head/tree/run/attempt/manifest/verifier pin, and eligible only for a `pull_request` source with `refs/pull/<number>/head`. |
| `attestation.py` | shared | The contract: offline schema evaluation (unknown keywords fail closed), semantics, binding and age. |

`attestation-policy.json` is the encoded stage configuration. It is the only
configuration input: no environment variable selects a trust decision, and an
undeclared policy key is refused rather than ignored.

## Exit codes

`scripts/verify-attestation.sh` and every module use `0` PASS, `1` FAIL, `2`
BLOCKED. BLOCKED is not a pass: the consumer returns it only for the bootstrap
state described below, and never for a candidate that could be verified.

## The bootstrap state is narrow and self-removing

Contract invariant 6 says a candidate cannot make its own new verifier or trust
policy authoritative for itself. The first pull request that introduces this
lane is therefore reviewed **review-only**:

* the execution really runs, on the candidate's exact head and tree, with the
  isolation facts probed and recorded;
* the attester really reads the run back, and issues an attestation that says
  `verified: false`, `trust_class: isolated_local`, `merge_eligible: false`;
* the consumer reports `BLOCKED (protected-policy-pending)` **only** while the
  protected ref genuinely lacks this policy path. `consumer.py` observes that
  in git (`git cat-file -e <ref>:<path>`), not from a flag, and the same
  invocation refuses with `bootstrap-closed` the moment the path exists.

Once the lane is merged, the protected job checks out the protected ref for its
verifier code, the attester emits the protected class, and the consumer demands
merge eligibility. The tolerance disappears without a follow-up change.

## Known limits of this version

- The GitHub-hosted runner is not digest-addressable from a workflow, so
  `execution.runner.image_sha256` binds the toolchain lock set for that class.
  It is a declared substitution, not an image digest.
- The manifest digest is recomputed by the protected verifier from the produced
  bytes and bound to the run through the API's identity, attempt, head and
  derived tree. An artifact upload/download digest readback needs an action pin
  reviewed on its own terms and is not wired here.
- The producer removes every pointer to host authority and probes their
  absence. It is not a kernel sandbox: the `fresh_ci_container` class is what
  makes the record enforced isolation.
- `run-lane.sh --local-readback` exists for reviewer dry runs only. It prints a
  notice, proves orchestration rather than the run, and the CI job never uses
  it.

## What this does not prove

Nothing here proves a deployment, a customer workload, live GitHub ruleset or
required-check enforcement, Keeper trust-policy behaviour, or a red-team result.
Those are separate read-only observations. An attestation proves a bound
execution and its artifacts, not deployed behaviour.
