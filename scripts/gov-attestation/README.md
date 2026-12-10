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
| `isolation.py` | local/CI execution | The executed bytes are the committed tree, exported into a fresh workspace; the child environment is an allowlist; a host home or container socket is refused and its absence is probed; network egress is measured, enforced and read back. |
| `producer.py` | candidate pull request, no secrets | A digest-bound command plan ran, with one command/exit/log digest per gate and an artifact manifest. Its output is `isolated_local` and **never** merge-eligible. |
| `attester.py` | protected ref, readback | The actual run attempt, head, tree and artifact manifest of that run, read back from the run API, plus the verifier's own ancestry. Trust is decided by where the verifier code came from. |
| `consumer.py` | any CI gate | Fail-closed verification: valid, fresh, bound to *this* head/tree/run/attempt/manifest/verifier pin, and eligible only for a `pull_request` source with `refs/pull/<number>/head`. |
| `attestation.py` | shared | The contract: offline schema evaluation (unknown keywords fail closed), semantics, binding and age. |

`attestation-policy.json` is the encoded stage configuration. It is the only
configuration input: no environment variable selects a trust decision, an
undeclared policy key is refused rather than ignored, and the egress probe
targets and mechanisms are encoded there rather than in code.

## Network egress is measured, enforced and read back

`networkEgress` used to be written in code, so a plan command could open a live
TCP connection and the run still reported `PASS` beside `restricted`
(AT1391-R0-F1). It is now a property the collector has to establish:

1. **Measure.** A probe program (the same bytes, run as a child) attempts a TCP
   connection to every encoded probe target from the context that is about to
   execute the plan. It first proves it can create a socket at all, so a broken
   probe can never read as an isolated lane, and it records the loopback control
   and every target's error class.
2. **Enforce.** If the host has egress, the collector tries the encoded
   mechanisms in order and *qualifies* each one by re-running the same probe
   inside it:
   `unshare --user --map-root-user --net`, `unshare --net`, a seccomp filter the
   child installs before `exec` (denying `connect`, `sendto`, `sendmsg` and
   `sendmmsg`; the one that works on a GitHub-hosted runner, where unprivileged
   user namespaces are restricted), and macOS `sandbox-exec` deny-network. Only
   a mechanism that measures closed is used, it is applied to every plan command,
   and the property is measured again after the last command.
3. **Refuse.** If the host has egress and no encoded mechanism removed it, the
   producer raises `egress-not-restricted` and produces no record and no
   attestation. There is no substitution mode in which unrestricted egress is
   reported as restricted, because the contract schema admits only `none` and
   `restricted` for an attested execution: the honest alternative to enforcement
   is refusal, not a relabel.

The measured facts travel with the run: `execution.json` carries the host probe,
the enforced probe, the post-run probe and the mechanisms tried, and each record
names the mechanism its command actually executed under. Because the manifest is
digest-bound into the attestation, the probe evidence is bound to the run too.

## A log digest declares how far it reaches

Every command's capture is written into the bundle as
`logs/<gate>-<profile>.log` and recorded as a `sha256`. That digest is only
honest if it is tied to the content that travels with it, so the producer
recomputes each one from the bundle's own bytes and refuses the run with
`log-binding-missing` or `log-binding-mismatch` when a record names a log the
bundle does not carry, or carries content that contradicts it.

The bundle is a run-scoped directory: it lives for the duration of the job and
is not published. Each record therefore declares `logAuthority:
"run-ephemeral"` rather than letting the digest read as something a reviewer can
check after the run. The declaration is the point — an unrecomputable digest
labelled honestly is provenance, and the same digest presented without a label is
a claim nobody can discharge.

## Exit codes

`scripts/verify-attestation.sh` and every module use `0` PASS, `1` FAIL, `2`
BLOCKED. BLOCKED is not a pass: the consumer returns it only for the bootstrap
state described below, and never for a candidate that could be verified.

## The bootstrap state is narrow and self-removing

Contract invariant 6 says a candidate cannot make its own new verifier or trust
policy authoritative for itself. The first pull request that introduced this
lane was therefore reviewed **review-only**:

* the execution really runs, on the candidate's exact head and tree, with the
  isolation facts probed and recorded;
* the attester really reads the run back, and issues an attestation that says
  `verified: false`, `trust_class: isolated_local`, `merge_eligible: false`;
* the consumer reports `BLOCKED (protected-policy-pending)` **only** while the
  protected ref genuinely lacks this policy path. `consumer.py` observes that
  in git (`git cat-file -e <ref>:<path>`), not from a flag, and the same
  invocation refuses with `bootstrap-closed` the moment the path exists.

That lane is merged, so the protected job checks out the protected ref for its
verifier code and the attester emits the protected class. The verdict it issues
is an **encoded switch**, not a property of where it happened to run:

* `lane.protectedDemand` is `merge-eligible`: a protected verifier reads the
  protected policy and answers a merge-eligible demand. Eligibility still
  requires every condition — a `pull_request` source at `refs/pull/<n>/head`, the
  protected runner class, credentials `none`, every record `PASS`, the readback
  bound to the exact head/tree/attempt/manifest, the verifier's own ancestry in
  the protected ref, and a verifier checkout that is not the candidate;
* `lane.candidateDemand` stays `review-only`, and the policy loader refuses a
  policy that says otherwise: a candidate-driven lane can never demand
  eligibility for itself.

The demand is read from the **verifier** checkout, so a pull request that adds
or changes this policy is decided by the policy already on the protected ref and
cannot make its own attestation merge-eligible. Once the adopted lane is on that
ref, a run whose content policy differs from the protected one names the split in
its log; the pull request that lands the adoption is driven by the pre-adoption
lane, which answers `review-only` because that policy says so.

## Workflow identities are resolved, not declared

`producerWorkflow` and `protectedVerifierWorkflow` are
`<workflow path>#<job id>`, and both halves are resolved against the real
workflow file rather than compared with each other: the job must be declared
under that file's `jobs:` block, the emitted `producer.job_id` must be the job in
`producer.workflow`, and in a protected run the job must be the one that invokes
this lane. A policy that names a job nothing runs is refused with
`workflow-identity-unresolvable`, a missing workflow file with
`workflow-identity-missing`, and a malformed identity with
`workflow-identity-invalid`. The verifier itself is named by content
(`apptheory-attestation-lane@protected:sha256:…`), so the name is bound to the
file set that decided the verdict, not to a commit or job name.

## Known limits of this version

- The GitHub-hosted runner is not digest-addressable from a workflow, so
  `execution.runner.image_sha256` binds the toolchain lock set for that class.
  It is a declared substitution, not an image digest.
- The manifest digest is recomputed by the protected verifier from the produced
  bytes and bound to the run through the API's identity, attempt, head and
  derived tree. An artifact upload/download digest readback needs an action pin
  reviewed on its own terms and is not wired here.
- The producer removes every pointer to host authority and probes their
  absence. Its filesystem isolation is not a kernel sandbox: the
  `fresh_ci_container` class is what makes that part enforced. Network egress is
  different, and stronger: it is measured rather than claimed, the plan runs
  inside the measured mechanism, and a host where no encoded mechanism removes
  egress produces a refusal instead of a record (`egress-not-restricted`).
- The seccomp mechanism restricts egress, not the filesystem: a command keeps
  the file access its workspace gives it. Its filter is deny-by-syscall, so a
  command can still create a socket and simply cannot reach anything through it;
  an architecture whose syscall numbers are not encoded is killed rather than
  allowed, which surfaces as an unqualified mechanism and therefore a refusal.
- The encoded probe targets are three public HTTPS endpoints. A host that
  blocks exactly those addresses while allowing other egress would be measured
  as closed; the per-target error classes are recorded so a reviewer can see
  what was observed, and the mechanism path does not depend on that inference
  because it compares the host probe with the in-mechanism probe.
- `run-lane.sh --local-readback` exists for reviewer dry runs only. It prints a
  notice, proves orchestration rather than the run, and the CI job never uses
  it.

## What this does not prove

Nothing here proves a deployment, a customer workload, live GitHub ruleset or
required-check enforcement, Keeper trust-policy behaviour, or a red-team result.
Those are separate read-only observations. An attestation proves a bound
execution and its artifacts, not deployed behaviour.
