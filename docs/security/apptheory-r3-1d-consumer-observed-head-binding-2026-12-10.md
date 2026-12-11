> **Superseded.** This is the dated record of the consumer's observed-head binding, the last
> change made to the lane, and it is no longer a description of how this repository produces
> evidence. The lane it describes was removed in [#1397](https://github.com/theory-
> cloud/AppTheory/pull/1397) (`asgn_20261211_at_go_pins_tabletheory_7_1_0`): the operator held
> that a contained evidence producer defeats the purpose of producing evidence locally.
> `scripts/gov-attestation/`, `scripts/verify-attestation.sh` and the `attestation-lane` job no
> longer exist, so every path this document names under `scripts/gov-attestation/` is gone. What
> it records - what the lane was, what it executed and what it refused - is kept because it is the
> provenance of the controls that were removed. The current model is described in:
> [validation-evidence.md](../development/validation-evidence.md).

# AppTheory R3-1d: consumer observed-head binding — implementation record

Assignment `asgn_20261209_at_r3_1_reference_producer` (Linear THE-3780, framework-first
R3-1). Finding **AT1394-R0-F1**, reproduced by the R0 adversary at
`1aedcb8bee6019d9196a23f654236daa90c615b1` and dispositioned here rather than deferred:

| Item | Value |
| --- | --- |
| Base | `staging@c5c7255ee4bd33b3c5e421b6b434dfa315eab95c` (#1394 merge) |
| Base tree | `7d9d94072c28f44acb8e8f53fe80944e6b3fcddc` |
| Branch | `apptheory/r3-1d-consumer-observed-head-binding-20261210` |
| Verifier pin at base | `sha256:351ee12213aa3c23faeb6aff85f1f95bf4ddf64ddfbf4e050ac7066b6899ffc9` |
| Verifier pin at this head | `sha256:8963164977f25238e1d645b49434ceef951a1ee2ae71186bec2d22e289dcb18f` |
| Canonical plan (both trees) | `sha256:6d4bc7581377f256fffe5a7abc393c382ffab6e1a6c23498b931a766c7bf8d75` |
| Maturity | source/CI verification only — no deployment, cloud, ruleset mutation or installed-behaviour claim |

## The demonstrated finding

The consumer's protected-lineage validation bound the *ref* and a caller-declared ancestor
boolean, and never bound the head the document claimed to have observed:

```python
# before: attestation.py, protected-lineage block
if lineage.get("ref") != verification.get("protected_ref"):        # bound to the policy
    errors.append("...protected_ref_readback.ref: must match protected_ref")
if lineage.get("verifier_checkout_ancestor") is not True:          # a claim, not evidence
    errors.append("...verifier_checkout_ancestor: must be true")
# observed_head_sha: never compared with anything
```

The adversary mutated only `protected_ref_readback.observed_head_sha` to a foreign 40-hex
SHA, left `verifier_checkout_ancestor: true`, and the consumer answered merge-eligible:

```text
== document validator ==
honest  errors: [] (accepted)
hostile errors: [] (ACCEPTED)
== consumer ==
consumer exit: 0
consumer says: attestation: PASS (protected attestation binds this candidate and is merge-eligible)
VERDICT: DEFECT (foreign observed head accepted)
```

Honest limits, restated because they are part of the finding: this was **not** a live trust-path
false accept. `consumer.py` is not wired as a production gate over candidate-submitted
documents, the hosted attester computes ancestry itself over the live checkouts before setting
eligibility (`attester.py::ancestry_holds` → `git merge-base --is-ancestor`), and the hosted
run bound `protected_ref_head_sha = verifier_checkout_sha = d2b57a1d`. What was defective is
*document validation*: a self-contained document could assert a lineage nobody observed.

## The correction

Two bindings, one on each side of the seam, plus the equivalent-class audit the finding asked
for.

1. **The document cannot assert an ancestry it did not observe.**
   `attestation.py` now refuses any document whose
   `protected_ref_readback.observed_head_sha` differs from its own
   `verification.verifier_checkout_sha`:

   > `observed_head_sha: must equal verifier_checkout_sha; a document cannot prove a
   > protected-ref head it did not observe`

   Equality is the only ancestry a document can prove about itself. A *distinct*
   `observed_head_sha` is not a feature to tolerate: it can only be true if the verifier ran
   from an earlier commit than the head it reports observing, and nothing inside the document
   can show that. The reference lane cannot produce that shape anyway — `run-lane.sh` passes
   one pinned protected commit as both `--verifier-checkout-sha` and
   `--protected-ref-head-sha`, so no compatibility requirement is invented or weakened here.
   The caller-declared `verifier_checkout_ancestor` boolean is still required to be true, but it
   is no longer load-bearing: it cannot be used to smuggle in a head the verifier never ran from.

2. **The trusted caller states the head it observed.**
   `attestation.ExpectedCandidate` gained `protected_head_sha`, `binding_errors()` compares the
   document's observed head with it (`protected-head-mismatch`), and the consumer gained
   `--expect-protected-head`. A merge-eligible demand without that observation is refused
   (`protected-head-required`), exactly as a merge-eligible demand without the verifier file-set
   pin already was. `run-lane.sh` passes the pinned protected commit it checked the verifier out
   at, so the lane binds the observation instead of reading the document's claim.

3. **Equivalent trust, audited and closed where present.** Every sha/ref/boolean the lineage
   path reads was re-checked:

   | Field | Bound by |
   | --- | --- |
   | `protected_ref_readback.ref` | equal to `verification.protected_ref`; encoded in `policy.protected_refs` |
   | `protected_ref_readback.observed_head_sha` | **fixed**: equal to `verifier_checkout_sha`; equal to the caller's `--expect-protected-head` |
   | `protected_ref_readback.verifier_checkout_ancestor` | required true; now implied by the equality above, so it carries no weight of its own |
   | `verification.verifier_checkout_sha` | **audited**: not the candidate's own head, equal to the observed head, equal to the caller's `--expect-verifier` |
   | `verification.protected_ref` | encoded policy + `--expect-protected-ref` |
   | `verification.verifier` | protected file-set pin (`--expect-verifier-files`) for an eligible demand |
   | `run_readback.head_sha` / `tree_sha` / `run_attempt` / `artifact_manifest_sha256` | equal to `source` / `inputs` and to the caller's expectations |

   `verifier_checkout_sha` was the immediate equivalent-class target the boot note named: it was
   only checked to differ from the candidate's head and was otherwise caller-declared. It is now
   doubly anchored — document-internally to the observed head, and externally to the protected
   commit the lane pinned. No broad refactor, no unrelated hardening.

4. **The summary names the lineage.** `attestation.summarize()` carries
   `protected_head_sha`, so the reviewer or workflow that cites a summary can compare the
   observed head with the protected ref they checked instead of trusting a document field.

## Old verifier accepts, new verifier refuses

The R3-4 control is not a claim; the repository's own suites carry both halves.

* `LegacyShapeOnlyVerifierTests` reproduces the pre-R3-1 acceptance predicate (shape and digests,
  no provenance) and asserts it accepts the new forged-lineage document while this verifier
  refuses it. `repro_AT1394_R0_F1_foreign_observed_protected_head` is in the list of mutations
  that predicate is *required* to accept.
* Against the pre-fix implementation, the new controls fail for the right reason — the mutation
  is accepted, so nothing refuses it:

  ```text
  FAIL: test_repro_every_mutation_is_refused_for_its_intended_reason
        (mutation='repro_AT1394_R0_F1_foreign_observed_protected_head')
  AssertionError: [] is not true : repro_AT1394_R0_F1_foreign_observed_protected_head:
                  mutation was accepted
  FAIL: test_repro_unsafe_documents_cannot_be_summarized_as_eligible
        (mutation='repro_AT1394_R0_F1_foreign_observed_protected_head')
  AssertionError: ContractError not raised
  FAIL: test_repro_legacy_verifier_accepts_what_this_verifier_refuses
        (mutation='repro_AT1394_R0_F1_foreign_observed_protected_head')
  AssertionError: [] is not true : ...: both verifiers accepted the document
  ```

  Against this head the same document is refused, and the honest document is still accepted:

  ```text
  hostile errors: ['$.attestation.verification.protected_ref_readback.observed_head_sha: '
                   'must equal verifier_checkout_sha; a document cannot prove a '
                   'protected-ref head it did not observe']
  consumer exit: 1
  VERDICT: REFUSED
  ```

The honest fixture itself had to be corrected: it asserted `observed_head_sha = 4…` with
`verifier_checkout_sha = 3…`, a shape the reference lane never produces. Keeping a distinct pair
in the fixture would have hidden the defect behind an incoherent "honest" document, so
`test_attestation.PROTECTED_HEAD` is now documented as the same commit as `VERIFIER`, which is
what `run-lane.sh` passes.

## Controls at this head

`bash scripts/verify-attestation.sh` runs all four suites:

| Suite | Controls | Was |
| --- | --- | --- |
| `test_attestation.py` (contract) | 41 | 40 |
| `test_consumer.py` (refusal path) | 35 | 28 |
| `test_isolation.py` (execution + producer/attester end to end) | 50 | 50 |
| `test_readback.py` (run-readback shaping) | 12 | 12 |
| **Total** | **138** | 130 |

The 130 pre-existing controls are preserved unchanged in intent; the eight new ones are:

* `repro_AT1394_R0_F1_foreign_observed_protected_head` — the adversary's hostile document, in the
  shared mutation table, so it runs under the contract controls, the
  cannot-be-summarized-as-eligible control, and the old-versus-new control.
* `test_repro_the_r0_adversary_foreign_observed_head_is_refused` — the same document through
  `consumer.py` end to end.
* `test_repro_an_observed_head_that_differs_from_the_observed_ref_head_is_refused` — a
  document-internally valid document refused because the caller observed another protected head.
* `test_repro_merge_eligibility_without_an_observed_protected_head_is_refused`.
* `test_control_the_observed_protected_head_is_accepted` — ordinary authorized success.
* `test_repro_review_only_evidence_is_bound_to_the_observed_head_when_given` — review-only is a
  class, not an exemption from the lineage binding.
* `test_control_the_summary_names_the_observed_protected_head` /
  `test_control_a_document_without_lineage_summarizes_no_observed_head`.
* `test_control_the_honest_fixture_is_dated_now_not_a_fixed_date` — the regression control for the
  demonstrated fixture-expiry issue below.

Every pre-existing refusal is untouched: candidate-cannot-verify-itself, head/tree/run/attempt/
manifest mismatches, dispatch and local evidence ineligibility, FAIL/BLOCKED ineligibility, the
canonical-plan binding, the verifier file-set pin, isolation sentinels (host home, host socket,
ambient credentials), unknown schema keywords, credential-shaped and canary-shaped content, and
the self-removing bootstrap state.

## Demonstrated new issue: the honest fixture expired

Re-collecting the rubric record at 2026-12-10T10:09Z failed, and not for a reason any control
names:

```text
FAIL: test_repro_merge_eligibility_without_an_observed_protected_head_is_refused
AssertionError: 'protected-head-required' not found in
                'attestation: FAIL (stale-attestation: created_at is older than the encoded maximum age)'
FAIL: test_repro_review_only_evidence_cannot_satisfy_merge_verification
AssertionError: 'not-merge-eligible' not found in 'attestation: FAIL (stale-attestation: ...)'
```

`base_document()` carried a hardcoded `created_at: 2026-12-09T10:00:10Z`, and the encoded
`maxAttestationAgeSeconds` is 86400. For one day the suite was green for the right reasons; on the
next it was red for a reason none of its controls is about, and the four pre-existing controls
that reach the consumer through this fixture failed with it. That is a real defect in the test
fixture, not in the verifier: the verifier refused correctly.

Fixed by dating the fixture from the moment it is built (and the two ordering mutations from the
fixture itself rather than from literal dates), with `test_control_the_honest_fixture_is_dated_now_not_a_fixed_date`
as the control that a hardcoded date cannot come back. The stale-attestation control in the
consumer suite keeps its deliberately old timestamps, and it still refuses. This fix touches no
file in the deciding verifier set, so the verifier pin is unchanged.

## This candidate is review-only for itself

The correction changes the deciding verifier file set, so contract invariant 6 applies to it:

```text
class this candidate may answer: review-only
  notice: verifier-divergent: this candidate changes the deciding verifier file set
          (sha256:89631649… != sha256:351ee122…); review-only until that verifier is
          independently reviewed and merged
class an unchanged tree answers: merge-eligible []
```

The hosted lane runs the protected `staging` copy of the lane against this pull request's head,
so this head cannot self-attest merge eligibility. Its attestation is a truthful
`merge_eligible: false` review-only document, and the merge decision stays with the paired
review of the pinned-verifier change.

## The hosted lane, as observed

The readback below is the real protected lane, not a fixture. It is cited as a dated observation of
a specific run, not as a claim about the branch's final head: every push re-runs the same lane, and
the lane script plus the rules this document describes decide what it must print.

run `48530580102` attempt `1`, event `pull_request`, `refs/pull/1395/head`, head
`ad4198fadfac8bfed1f3ae0d74120cfd32520350`, tree `540c2b5cb6fba4d5f5df76526f52650d335c1aeb`,
job `149096661720`, every step success.

```text
lane: verifier=protected pin=sha256:351ee12213aa… demand=merge-eligible
lane: content=…@ad4198fadfac8 protected=refs/heads/staging@c5c7255ee4bd
lane: NOTICE (verifier-divergent: this candidate changes the deciding verifier file set
      (sha256:8963164977f2… != sha256:351ee12213aa…); review-only until that verifier is
      independently reviewed and merged)
lane: class=review-only plan=sha256:6d4bc7581377…
producer: PASS (all plan commands exited zero)     # 4 gates, exit 0
readback: head ad4198fadfac8 tree 540c2b5cb6fb attempt 1
          manifest sha256:d04868dda7ee
          verifier_checkout_sha = protected_ref_head_sha = c5c7255ee4bd
          ref refs/pull/1395/head  protected_ref refs/heads/staging  run 48530580102
attester: merge_eligible=false, trust_class=protected_attestation_workflow, 4x PASS
attestation: PASS (review-only attestation accepted for reviewer reproduction)
lane: PASS (review-only evidence for ad4198fadfac8 from the protected verifier; merge_eligible=false)
```

Isolation sentinels from the same run: `hostHomeMounted=false` with the sentinel planted,
`hostSocketMounted=false` (`hostSocketPathsObserved` names the runner's docker sockets,
`hostSocketPathsReachable=[]`), `credentialEnvNames=[]`, `workspaceIsHostHome=false`,
`networkEgress=restricted` enforced by `seccomp-network-deny` (the host probe reads `open`, the
sandboxed probe reads `closed` before and after the run). The protected readback binds
`verifier_checkout_sha` and `protected_ref_head_sha` to the *same* commit, which is why the
equality rule this document describes is the lane's real shape and not a fixture's.

Later commits on this branch touch this record, the test fixtures that carry the controls and the
re-collected `rubric` evidence record. No file in the deciding verifier set changes, so the pin
stays `sha256:89631649…` and the classification stays review-only. The first revision of this
document quoted a pin taken before a final docstring fix; the value here is the one the protected
lane itself printed.

## Demonstrated new issue: the honest fixture expired

Re-collecting the rubric record at 2026-12-10T10:09Z failed, and not for a reason any control
names:

```text
FAIL: test_repro_merge_eligibility_without_an_observed_protected_head_is_refused
AssertionError: 'protected-head-required' not found in
                'attestation: FAIL (stale-attestation: created_at is older than the encoded maximum age)'
FAIL: test_repro_review_only_evidence_cannot_satisfy_merge_verification
AssertionError: 'not-merge-eligible' not found in 'attestation: FAIL (stale-attestation: ...)'
```

`base_document()` carried a hardcoded `created_at: 2026-12-09T10:00:10Z`, and the encoded
`maxAttestationAgeSeconds` is 86400. For one day the suite was green for the right reasons; on the
next it was red for a reason none of its controls is about, and the four pre-existing controls
that reach the consumer through this fixture failed with it. That is a real defect in the test
fixture, not in the verifier: the verifier refused correctly.

Fixed by dating the fixture from the moment it is built (and the two ordering mutations from the
fixture itself rather than from literal dates), with `test_control_the_honest_fixture_is_dated_now_not_a_fixed_date`
as the control that a hardcoded date cannot come back. The stale-attestation control in the
consumer suite keeps its deliberately old timestamps, and it still refuses. This fix touches no
file in the deciding verifier set, so the verifier pin is unchanged.

## This candidate is review-only for itself

The correction changes the deciding verifier file set, so contract invariant 6 applies to it:

```text
class this candidate may answer: review-only
  notice: verifier-divergent: this candidate changes the deciding verifier file set
          (sha256:89631649… != sha256:351ee122…); review-only until that verifier is
          independently reviewed and merged
class an unchanged tree answers: merge-eligible []
```

The hosted lane runs the protected `staging` copy of the lane against this pull request's head,
so this head cannot self-attest merge eligibility. Its attestation is a truthful
`merge_eligible: false` review-only document, and the merge decision stays with the paired
review of the pinned-verifier change.

## The hosted lane, at this branch's own head

The readback below is from the real protected lane, not a fixture: run
`48517927243` attempt `1`, event `pull_request`, `refs/pull/1395/head`, job
`149052768906`, all eight steps success.

```text
lane: verifier=protected pin=sha256:351ee12213aa… demand=merge-eligible
lane: content=…@8f75e45740ee protected=refs/heads/staging@c5c7255ee4bd
lane: NOTICE (verifier-divergent: this candidate changes the deciding verifier file set
      (sha256:8963164977f2… != sha256:351ee12213aa…); review-only until that verifier is
      independently reviewed and merged)
lane: class=review-only plan=sha256:6d4bc7581377…
producer: PASS (all plan commands exited zero)   # 4 gates, exit 0
readback: head 8f75e45740ee tree 799a3eaad4f8 attempt 1 manifest sha256:c585239c09e1
          verifier_checkout_sha = protected_ref_head_sha = c5c7255ee4bd
          ref refs/pull/1395/head  protected_ref refs/heads/staging
attester: merge_eligible=false, trust_class=protected_attestation_workflow, 4x PASS
attestation: PASS (review-only attestation accepted for reviewer reproduction)
lane: PASS (review-only evidence for 8f75e45740ee from the protected verifier; merge_eligible=false)
```

Isolation sentinels from the same run: `hostHomeMounted=false` with the sentinel planted,
`hostSocketMounted=false` (`hostSocketPathsObserved` names the runner's docker sockets,
`hostSocketPathsReachable=[]`), `credentialEnvNames=[]`, `workspaceIsHostHome=false`,
`networkEgress=restricted` enforced by `seccomp-network-deny` (the host probe reads `open`, the
sandboxed probe reads `closed` before and after the run). The protected readback binds
`verifier_checkout_sha` and `protected_ref_head_sha` to the *same* commit, which is why the
equality rule this document describes is the lane's real shape rather than a fixture's.

Commits after that head change only this record and the re-collected `rubric` evidence record:
no file in the deciding verifier set is touched, so the pin above stays
`sha256:89631649…` and the classification stays review-only. The first revision of this
document quoted a pin taken before a final docstring fix; the value here is the one the hosted
lane printed and the one this tree produces.

## What this does not claim

* No deployment, cloud configuration, customer workload or installed-behaviour result.
* No live host side effect: `/usr/bin/python3` (3.9.6) remains this host's `python3` and runs the
  attestation controls; the evidence records declare the collector interpreter that produced
  them.
* No claim that the consumer is a production merge gate. It is not a required context in the
  `theory-staging` ruleset, and making evidence a merge condition is an operator ruleset action
  (THE-3780 rows 03/18) that this phase neither performs nor requests.
* No claim about GitHub-side enforcement. `--expect-protected-head` binds what a *caller*
  observes; verifying the producer's signature and ancestry independently remains the reviewer's
  and Factory's step, not something an offline document check can supply.
* No change to the attestation schema. JSON Schema cannot express "this field equals its sibling",
  so the rule lives in the semantic layer where the rest of the lineage rules live; the encoded
  schema pin (`sha256:57ac8722…`) and the canonical plan (`sha256:6d4bc758…`) are unchanged.

## Reproduction

```bash
# composed attestation gate: contract, consumer, isolation, readback, decision table
bash scripts/verify-attestation.sh

# the adversary's hostile document, refused, and the honest document, accepted
python3 /tmp/at1394-r3-1d/repro_f1.py .

# this candidate is review-only for itself; the verifier pins differ by exactly its own change
python3 - <<'PY'
import sys; sys.path.insert(0, "scripts/gov-attestation")
from pathlib import Path
import attestation
policy = attestation.load_policy()
base = Path("/tmp/at1394-r3-1d/tree-base")
plan = attestation.canonical_plan_digest(policy, base)
print(attestation.run_classification(
    policy, verifier_trust="protected", verifier_root=base,
    content_root=Path(".").resolve(), executed_plan_sha256=plan))
PY
```
