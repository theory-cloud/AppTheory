---
title: Release Process
---

# AppTheory Release Process

AppTheory has one release train. The valid cycle is:

1. Merge feature and fix PRs into `staging`.
2. Promote `staging` to `premain` to create the next release candidate.
3. Promote `premain` to `main` to create the stable release.
4. Back-merge `main` into `staging` before any later staging work or promotion.

No branch may skip a leg of that cycle. `premain` only receives `staging`, `main` only receives `premain`, and the only release-branch PR into `staging` is the `main` back-merge after a stable release. Ordinary PRs targeting `staging` must contain the current `main` baseline before they are opened or merged.

## The release lane

`.github/workflows/prerelease.yml` publishes the `premain` candidate; `.github/workflows/release.yml` publishes the `main` release. They are the same shape, and the shape is the design:

1. **Release Please creates the release.** The `release-please` job runs
   `googleapis/release-please-action` over the channel's config and manifest
   (`release-please-config.premain.json` with `.release-please-manifest.premain.json`, or
   `release-please-config.json` with `.release-please-manifest.json`). Its `release_created` output is the
   only authority on whether a release happened this run, and its `tag_name` and `version` outputs are the
   only names the later jobs use. Both configs set `"draft": true`, so what Release Please creates is a draft.
2. **A separate job builds deterministically, at the release's commit.** `build-assets` checks out the commit
   the release is bound to (the `release-please` job's `release_commit`) as the release tree, proves it with
   `scripts/verify-release-tree.sh`, and runs
   `bash "$RELEASE_DEFINITION_DIR/scripts/build-release-assets.sh" --release-tree "$GITHUB_WORKSPACE"
   "$(./scripts/read-version.sh)" dist`. That script refuses a release tree that is not the hosted runner's own
   clean checkout standing on the release commit, takes `SOURCE_DATE_EPOCH` from that commit rather than the
   clock, clears only its owned `dist/` output root (through `scripts/lib/cleanup-safety.sh`), and runs that
   tree's `scripts/verify-version-alignment.sh`, `make build`, `scripts/generate-checksums.sh` and
   `scripts/render-release-notes.sh`. The bundle leaves the job as a workflow artifact; nothing is published
   from it.
3. **One small, tested script fills the draft, proves its bytes while it is still a draft, and publishes.**
   `publish` stands on the release tree, proves the released tree's recorded evidence
   (`scripts/evidence/verify-gate.sh --root "$GITHUB_WORKSPACE"`), runs
   `scripts/verify-release-draft-target.sh <tag> <base-branch>` (the three proofs, naming the release commit),
   then `scripts/publish-go-module-tags.sh` with `scripts/verify-go-module-tags.sh`,
   `scripts/publish-draft-release-assets.sh`, and `scripts/verify-published-release-tag.sh` - all at that commit.
4. **The lane rehearses itself on every pull request.** `ci.yml`'s `Release publish rehearsal` job runs the
   lane's own publish steps against a stubbed GitHub and a stubbed `go`, in the states a release strands in as well
   as the ordinary push: a merged, tagged release pull request with no release and a run commit that is not its
   merge commit; a draft at that commit with both module tags already there and no assets, which is the state run
   49601923592 left; a publish job whose `go` never saw the pinned toolchain; the promotion push that creates no
   release and carries the other lane's `VERSION`, which is the state run 49639519102 failed in; and the twins
   that prove the binding refuses everything else.
5. **The stable lane hands docs to `pages.yml`.** `pages-dispatch` dispatches the deploy at the published
   stable tag, because a release published with the default `GITHUB_TOKEN` cannot trigger another workflow by
   event.

The jobs are ordered by what they are allowed to touch:

| Job | What it runs | The only thing it may change |
| --- | --- | --- |
| `release-please` | the missing-release recovery step, branch version sync, the release supply chain, the workflow invariants, Release Please, `scripts/verify-release-publish-postcondition.sh`, and the step that proves the draft and names the release commit and the action | the label on one merged release pull request (recovery only) |
| `build-assets` | `scripts/verify-release-tree.sh`, `scripts/build-release-assets.sh --release-tree` | `dist/` inside the hosted runner, and the uploaded artifact |
| `publish` | `scripts/verify-release-draft-target.sh`, `scripts/evidence/verify-gate.sh --root`, `scripts/publish-go-module-tags.sh`, `scripts/verify-go-module-tags.sh`, `scripts/publish-draft-release-assets.sh`, `scripts/verify-published-release-tag.sh` | the draft's assets, its publication, and the two Go module tags |

`build-assets` and `publish` run only when the `release-please` job's `Name the release and the action` step
reported `action=publish`. Both workflows share one concurrency group, `release-publisher-<repository>`, with
`cancel-in-progress: false`, so a queued run waits for a publication instead of cancelling it.

### The toolchain the module probe runs on

The publish job installs the repository's pinned Go as its first step, on both lanes, before anything in it can run
`go`. That is not hygiene: `scripts/verify-go-module-tags.sh` proves resolution with `GOTOOLCHAIN=local` and
`go mod download`, and `go.mod` declares `go 1.27` with `toolchain go1.27.5`, so a probe that runs at the hosted
runner's own Go cannot resolve anything - and says so in the toolchain's own words. Run 49601923592 is the record:
the recovery reset the label, Release Please re-created `v7.10.0-rc` at `f2bedd64`, the publish job proved the
three proofs, checked `f2bedd64` out, verified its evidence, built and uploaded the assets and created both module
tags at `f2bedd64` - and then failed the probe five times with `go: go.mod requires go >= 1.27 (running go 1.26.11;
GOTOOLCHAIN=local)`, because `actions/setup-go` was declared in the two other jobs and not in `publish`. The tag was
right; the toolchain was not there, and nothing in the repository could see it, because the rehearsal stubs `go`.
`scripts/verify-release-workflows.sh` now reads each job's code surface - its own `run:` blocks and the scripts
those run, following what they source - and fails **by name** any job that can reach `go` without declaring
`actions/setup-go` with the pinned version before the step that reaches it. The pin is taken from `go.mod`'s own
`toolchain` line rather than written into the verifier, so a module floor that moves without the runner moving
fails on the pull request that moved it instead of at a release.

### The publish path

`scripts/publish-draft-release-assets.sh <tag> <dist-dir>` is the entire publish path. The order inside it is
the contract:

1. the release exists and is still a draft, and its target resolves to this run's commit - nothing is uploaded
   to a draft that belongs to another commit;
2. the built asset set is exactly the expected set - a missing asset refuses here, before anything is published;
3. each asset is uploaded with `--clobber`, replacing any bytes a previous attempt left, with a narrow transient
   retry: only `release not found` (a fresh draft can answer that for a second) or a `5xx` is repeated, up to
   four attempts with a 2 s doubling delay, and a `4xx` is never retried;
4. the draft's uploaded set is asserted in both directions - an asset this run did not build is refused as
   loudly as a missing one;
5. the draft's uploaded bytes are downloaded and compared against the build, **while the release is still a
   draft**;
6. only then is the draft published, with `gh release edit --target <commit> --draft=false`, a `--prerelease`
   flag taken from the `-rc` tag shape, and the release notes from the build;
7. the published release is downloaded and compared once more.

The asset set is pinned by count, not merely "matched at least once": two `theory-cloud-apptheory*.tgz`, two
`apptheory*.whl`, two `apptheory*.tar.gz` and one `SHA256SUMS.txt` - seven assets. Names beyond the package
prefix are not pinned because the wheel tag and the CDK sdist separator vary by toolchain version, while a count
is stable and still refuses both a missing and an extra file in every category. Changing the packaged set
therefore requires changing that list, which is the release contract doing its job.

Step 5 is the difference between a recoverable failure and an immutable one. A published GitHub Release cannot
be edited, so verifying only after `--draft=false` would publish bytes nobody compared and could never fix them.
A mismatch found at step 5 leaves nothing public: the next run re-uploads with `--clobber` and re-verifies.

### The three states

A channel is in exactly one of three situations at the version its Release Please manifest records, and each has
exactly one action.

| What GitHub holds for `v<manifest version>` | What the lane does |
| --- | --- |
| nothing | Release Please creates the release. If it did not, run the workflow again (the recovery below) |
| a draft | the publish job fills it, proves the uploaded bytes against the build, publishes, verifies the published tag, and creates the Go module tags create-only |
| a published release | the lane verifies it and changes nothing |

**The commit a release belongs to is the release's, not the run's.** Release Please binds a release to the merge
commit of the merged release pull request: `buildRelease` sets the release's `sha` to that merge commit, and
`createRelease` posts it as `target_commitish`. This repository's own history confirms it - `v7.9.0-rc` sits on
the merge of #1415, `v7.9.0` on the merge of #1417 - and it is why a `workflow_dispatch` run, which stands at the
head of the branch it was dispatched at, is not standing on the release's commit. The head moves; the release
merge does not. Everything the lane judges about a release is therefore read from the release: the draft's
`targetCommitish`, the merged release pull request's `mergeCommit`, and the version that commit's tree records in
`VERSION`. The release's commit is asserted *to be* that merge, and never to be `github.sha`.

**Nothing.** Release Please creates a release only from a push that changes the channel's manifest, which is the
merge of the generated release pull request - so "only a release merge publishes" is true without a classifier.
`scripts/verify-release-publish-postcondition.sh <prerelease|stable> <release_created> [tag_name]` runs
immediately after Release Please and is the whole postcondition: the version the channel's manifest records must
have a release, so it passes when Release Please created `v<version>`, passes when that release already exists
(drafted or published), and fails closed when the manifest records a version with no release and Release Please
created nothing. A push that did not change the manifest releases nothing and passes, because its version is
already published; that is a generation push, not a failed publication. The script deliberately does not
distinguish a draft from a published release.

If a release that must exist does not, the recovery runs. It is not a special mode: the `Recover missing current
<channel> Release Please state` step is at the top of every run, push or dispatch, and it is what makes that
work: when no release and no tag exist for the
manifest's version, it finds the merged release pull request for exactly that version - reading every page of the
closed pull requests against the branch, and refusing by name when more than one merged release pull request
records that version, because the label it resets is what decides which merge commit is tagged - and moves it from
`autorelease: tagged` back to `autorelease: pending`, which is the state Release Please creates a release from.
If that pull request already carries `autorelease: pending`, there is nothing to do. If the release or the tag
already exists, it says so and changes nothing. If no merged release pull request for that version carries
either label, it fails by name, because then there is no release to recover and the promotion has not merged a
release pull request for that version.

**A draft.** The publish job fills it, at the commit the draft names.
`scripts/verify-release-draft-target.sh <tag> <base-branch>` runs first, in the job that decides to publish and
again in the job that publishes, and proves three things before anything is built or uploaded:

- the draft's `targetCommitish` is a commit this release is bound to, by one of two facts and never by looking a
  pull request up by its title. On the push that created the release - `RELEASE_CREATED` is Release Please's own
  output for that push - the target must **be** the push's own commit, because `buildRelease` sets the release's
  `sha` to the merge commit of the release pull request that push merged. In every other state (a recovery
  dispatch, a draft a failed run left behind, a published release) the target must **be the merge commit of the
  merged release pull request** whose tree records the draft's version, read from the REST pulls list by
  release-please's label and that `VERSION` - and refused by name when two merged release pull requests record one
  version, because a release belongs to exactly one merge. Being *on* `origin/<base-branch>`'s history is not
  enough, and the difference is the whole point: a commit merged after the release is on that history and records
  the same version, so a tag there would land on a tree carrying changes merged after the release, never approved
  for that version;
- that commit's tree records the draft's version in `VERSION`;
- the tag the draft carries is `v<that version>`.

The code owner's approval of the promotion or release pull request is the release intent. No proof here reads a
pull request's title, a label's text, a version's shape or a `Release-As:` footer, and the merged release pull
request is read through GitHub's REST pulls list - never through `gh pr list --label`/`--search`, whose index is
eventually consistent (see the `v7.11.0` incident: 1m56s after the merge it answered nothing, while the REST list
already showed the pull request merged).

The commit those proofs name is the run's `release_commit`, and the jobs act on it: `build-assets` and `publish`
check that commit out as **the release tree** and stand on it, `scripts/release/release-tree.sh` proves it (standing
on the release commit, clean, a disposable runner workspace, recording the version being released) before
`scripts/build-release-assets.sh --release-tree` clears `dist/` and builds, the released tree's own records are
verified with `scripts/evidence/verify-gate.sh --root "$GITHUB_WORKSPACE"` before anything is published, and
`scripts/publish-draft-release-assets.sh` fills the draft, proves its uploaded bytes while it is still a draft,
and publishes with `gh release edit --target <that commit> --draft=false`.

The scripts are a different matter from the facts, and the lane keeps them apart. `scripts/*.sh` come from the
commit the run stands at (`github.sha`), materialized outside the release tree into
`$RUNNER_TEMP/release-lane-<run>-<attempt>-<job>` (`RELEASE_DEFINITION_DIR`), because a release a recovery fills
may predate every script the repair added - the RC at `f2bedd64` carries none of them - and a lane may not take
its own code from the tree it is recovering. On the push that merges a release pull request the run's commit and
the release's commit are the same commit, and the same steps run against the same tree.

Then `scripts/publish-go-module-tags.sh` creates the root `v<version>` tag and the nested
`cdk-go/apptheorycdk/v<version>` tag create-only at the release commit (never moving a ref), with
`RELEASE_TREE` naming the release tree so the refs are created in the checkout whose `origin` is this repository,
and `scripts/verify-go-module-tags.sh` proves both modules resolve at the exact version; then
`scripts/verify-published-release-tag.sh <tag> <release-commit> <dist-dir>` re-checks the published release, its
target commit and every asset's bytes.

**Published.** The lane verifies and changes nothing. `scripts/verify-published-release-tag.sh` judges the tag,
the target commit and, when given the build, the exact asset set and every asset's sha256;
`scripts/verify-go-module-tags.sh` proves the module resolution. A published GitHub Release is immutable, so
published-and-wrong - public, with bytes that are not this run's build - cannot be repaired from the lane.
`scripts/publish-draft-release-assets.sh` names it rather than retrying (`state=published-damaged: <tag> is
already published, so it can be neither completed nor corrected from here`), and the recovery is a new version
through the release train. `v7.9.0` is a released example: it carries five assets while its own
`SHA256SUMS.txt` records six.

The three situations are named once per run, in `release-please`'s `Name the release and the action` step, and
the naming happens in the step that acts on it: `scripts/verify-release-draft-target.sh` passing means
`action=publish` and names the release commit; a missing release (exit 10) or a published one (exit 11) means
`scripts/verify-published-release-tag.sh <tag> -` must pass, which means `action=verify` - it takes the
release's own commit and proves the same binding, so a happy published release is not reported as damaged just
because the run is standing at a later head; any other refusal fails the run by name instead of falling through
to the published check. There is no classifier script and no state vocabulary - only those two verifiers and
their answers.

#### The push that creates no release

The three states are about the version the channel's manifest records. A push can also *create* nothing, and that
is not a fourth state of that version - it is the state before any of them, and it has one action too: publish
nothing. Release Please creates a release only from a push that changes the channel's manifest, which is the merge
of the release pull request; every other push to `premain` or `main` - a feature merge, the `staging` -> `premain`
promotion, the `premain` -> `main` promotion that opens the stable release pull request - reports
`release_created=false` and hands the lane no `tag_name`.

Such a push is judged at the version its *own manifest* records, and it verifies or passes over:

| What GitHub holds for `v<manifest version>` | What the lane does |
| --- | --- |
| a draft | fills it, proves the uploaded bytes while it is still a draft, publishes, verifies - a run that created a draft and failed before publishing is completed by the next run |
| a published release bound to this lane's base | verifies it at its own recorded merge: `action=verify`, nothing built, nothing published |
| a version the other lane released - a stable version in the prerelease manifest - | names it and passes over: `action=none`. That is the promotion push that opens the next candidate |

Nothing at all cannot reach here: `scripts/verify-release-publish-postcondition.sh` has already failed the run by
name when the manifest's version has no release, which is a broken publication rather than a push with nothing to
do. And a created release with no `tag_name`, or a stable manifest that records a candidate, is refused by name
instead of being guessed at.

**The tag is never taken from `VERSION`.** On the push that merges `premain` into `main` the tree is premain's:
`VERSION` records the candidate `premain` published (`7.10.0-rc.1`) while the stable manifest still records the
last stable release (`7.9.0`). A lane that named the tag from `VERSION` therefore asked
`scripts/verify-published-release-tag.sh` to bind a `premain` release to a `main` release merge that does not
exist, and run 49639519102 failed exactly there, on the push that only opened the release pull request:

```
release-draft-target: PUBLISHED (v7.10.0-rc.1 is already published; a published GitHub Release is immutable, so
there is nothing here to fill - the lane verifies it instead)
release-published-tag: FAIL (no merged 'fix(main): release 7.10.0-rc.1' pull request on main; a release is the
merge of its release pull request, and without that merge there is no release commit to bind)
release-publish: FAIL (v7.10.0-rc.1 is neither a draft to fill nor a published release bound to the recorded
release merge for main; if no release exists, run this workflow again so Release Please creates it)
```

The same shape was waiting on the next `staging` -> `premain` promotion, whose prerelease manifest records the
version `main` had just released: that lane named `v7.10.0` from `VERSION` and asked `premain` to bind a `main`
release (`no merged 'fix(premain): release 7.10.0' pull request on premain`).

So the tag is Release Please's own `tag_name` when it created a release, and the channel's release-please manifest
version otherwise - the version `scripts/verify-release-publish-postcondition.sh` has just proved has a release.
`scripts/verify-release-workflows.sh` refuses a lane step that reads `VERSION` outside the publish gate: inside a
job gated on `action=publish` (which is where the build reads the release tree's own `VERSION`, the tree the
release names), or a step gated on `release_created == 'true'`.
`scripts/test-verify-release-workflows.sh` proves that refusal against the base and against mutants on every pull
request, and the rehearsal runs the states themselves: `stable-promotion-push-before-release-pr` with its twins
`promotion-dispatch-missing-manifest-release-recovers`, `promotion-push-missing-manifest-release-is-refused` and
`promotion-push-draft-still-publishes`, `stable-manifest-records-a-candidate`, and
`prerelease-promotion-push-candidate-open`.

### Recovering a missing release

The invocation for the stranded `v7.10.0-rc`:

```bash
gh workflow run prerelease.yml --repo theory-cloud/AppTheory --ref premain
```

The stable equivalent is `gh workflow run release.yml --repo theory-cloud/AppTheory --ref main`. Neither
dispatch takes an input: a dispatch is the recovery, and it acts on the version its own manifest records.

Two things must be true of `premain` when that run starts:

- **the prerelease manifest records `7.10.0-rc`.** `.release-please-manifest.premain.json` is read by the
  recovery step, by `scripts/verify-release-publish-postcondition.sh` and by the rehearsal to decide which
  version is due. A `premain` whose manifest records a later candidate recovers that candidate instead; a
  `premain` that records no version fails before release state is touched.
- **the workflow definition carrying the fix is on `premain`, and it must carry the release's own commit
  binding.** A dispatch runs the workflow file at the ref it names, so the repair has to be merged there first.
  A re-run is not a substitute: it reuses the workflow definition from the original run's commit and cannot
  carry a fix. A definition that asserts the release's commit is the run's commit cannot complete a recovery at
  all, and fails closed - which is what `v7.10.0-rc` did.

What the run does, in the state `v7.10.0-rc` is actually in (checked against the repository, not assumed):

| Fact | Value |
| --- | --- |
| merged release pull request | #1422, `fix(premain): release 7.10.0-rc`, labelled `autorelease: tagged` |
| its merge commit | `f2bedd64` |
| release for `v7.10.0-rc` | none (`gh release view v7.10.0-rc`, 404) |
| tag `v7.10.0-rc` | none (`refs/tags/v7.10.0-rc`, 404) |
| the dispatch run's commit | the head of `premain` when it runs - **not** `f2bedd64`, which no later run stands on |

So: the recovery step finds the merged, tagged release pull request, proves its merge commit records `7.10.0-rc`,
and moves it back to `autorelease: pending`; Release Please re-creates the release as a draft **bound to
`f2bedd64`**, the merge commit of that pull request, because that is the commit a release belongs to; the draft
proof reads that target, proves it is the merge commit of the merged release pull request whose tree records
`7.10.0-rc`, and the lane
checks `f2bedd64` out as the release tree, builds there, publishes there, and the tag lands on `f2bedd64`. The
run's own commit supplies the scripts and nothing else about the release.

That is why "run it again" works now and did not before: the release a recovery re-creates is never at the head
of the branch dispatched at, so a lane that compared the two could not fill it on any run, ever. A published
release is likewise verified at its own commit (`scripts/verify-published-release-tag.sh <tag> -`), so a second
dispatch after publication reports what is true instead of damage.

The recovery is not a mode a run has to be put into: the recovery step runs on every push as well as on every
dispatch, and it resets the label in the same state on either. What differs is what a **push** may then do with
the release Release Please re-creates. A release a recovery has re-created is bound to the merged release pull
request's merge commit, not to this push's commit, and the push path's fact is equality - so the lane refuses by
name (`must be this push's own commit`) and publishes nothing. That is the correct answer for a push: the release
it would publish is not the release it created. It is rehearsed as
`promotion-push-missing-manifest-release-is-refused`.

So the recovery is a `workflow_dispatch` (the invocation above, rehearsed as
`promotion-dispatch-missing-manifest-release-recovers`) or a re-run of the same run. Neither stands at the
release's commit, so `RELEASE_CREATED` is false for both and the not-push proof applies - the target must be the
merge commit of the merged release pull request that records this version - which is exactly the draft the label
reset makes Release Please re-create. The dispatch then fills and publishes it at that merge commit, never at the
head it stands on.

**One binding was kept, deliberately, and it is not a rule about a title.** The generated release pull request's
title is still cross-checked, but against the pattern release-please renders **from this lane's own
configuration** (`scripts/lib/release-generated-messages.py render-title` over `release-please-config.json` and
`release-please-config.premain.json`, in `scripts/verify-release-pr-postcondition.sh`), so it proves the generated
messages are the ones this repository configures - never that a title reads a particular way. A deliberate change
to `pull-request-title-pattern` must therefore touch, in the same change, the postcondition's scope literal
(`fix(<branch>): `) and the rendered-title literals pinned in `scripts/verify-release-generated-messages.sh`;
that verifier fails closed by name on the configured output otherwise.

Do not create a manual tag, do not publish a different head, and do not retag a tag that points elsewhere.

### Why there is no state machine

Earlier revisions of this lane had a phase classifier, a five-state classifier, a recovery script, a commit
resolver, a dispatch-input reconciler, a create-only tag transaction, a diagnose script and a definition/release
two-tree materialization. They are gone. None of the properties they protected went with them: each one moved to
the thing that observes it.

| Retired | What it protected | Where that property lives now |
| --- | --- | --- |
| `scripts/classify-release-phase.sh` | Only the merge of the generated release pull request could publish; every other push to `premain`/`main` was generation, and had to neither publish nor be reported as a failed publish | Release Please itself. It creates a release only from a commit that changes the channel's manifest, and `release_created` is the only gate on `build-assets` and `publish`; a generation push finds no release, creates none, and passes `scripts/verify-release-publish-postcondition.sh`, which asks whether the manifest's version has a release and nothing else. "This run publishes this commit" is asserted where it is a fact about the release, by `scripts/verify-release-draft-target.sh` reading the draft's `targetCommitish` |
| `scripts/classify-release-state.sh` | A publication never guessed what GitHub held for the expected tag, and an unreadable or ambiguous answer failed closed instead of being read as absence | The two verifiers the `Name the release and the action` step runs: `scripts/verify-release-draft-target.sh` passes only for a draft targeting this commit, `scripts/verify-published-release-tag.sh` passes only for a published release at this commit, and anything else fails by name. The vocabulary is gone; each script asks its one question of one `gh release view` and refuses when it cannot read it |
| `scripts/recover-release-publish.sh` | A stranded release could be completed without hand-running `gh` | Two write paths, both inside the job that acts: the label reset in `Recover missing current <channel> Release Please state` (nothing) and `scripts/publish-draft-release-assets.sh` (draft), which re-uploads with `--clobber`, re-verifies and publishes. A published release needs neither |
| `scripts/diagnose-release-state.sh` | A read-only account of where a failed publication stood | `gh release view <tag> --json tagName,isDraft,targetCommitish,assets` and `gh release download` show exactly the facts the lane judges, and the lane's refusals name them. `scripts/verify-published-release-tag.sh <tag> <commit> [dist-dir]` is the read-only verdict on a published release |
| `scripts/resolve-release-commit.sh` | A dispatch could not act on a commit other than the ref head without saying so | Turning that inside out: a *caller* may never name the commit, and the lane never assumes the run's commit is the release's. Release Please binds a release to the merged pull request's merge commit, so a missing-release recovery produces a release at a commit the run is not standing on - and the lane takes it from the release. `scripts/verify-release-draft-target.sh <tag> <base-branch>` proves three things before anything is built (the draft's target is that merge commit; its tree records the draft's version; the tag is `v<version>`), names the commit, and the jobs check it out, build at it and publish at it. There is still no dispatch input, no commit resolution from a caller, and no second opinion about which commit a release belongs to: the release is the only source of that fact |
| `scripts/verify-release-dispatch-inputs.sh` | `tag_name` had to equal the `VERSION` of the commit the run acts on, and to be that lane's tag shape, before any release state was read | There is no input to reconcile. The tag is `v` + the version the channel's manifest records, or Release Please's own `tag_name` output; `scripts/verify-release-publish-postcondition.sh` refuses a created release whose tag is not `v` + the manifest version, and both release verifiers refuse a release whose `tagName` is not the tag the run acts on |
| `scripts/publish-release-assets.sh` | A build and a publish from the immutable source, deterministically, with an exact asset set and a byte comparison | Split along the line that fails differently. `scripts/build-release-assets.sh` builds (hosted-runner workspace at `RELEASE_COMMIT`, clean tree, `SOURCE_DATE_EPOCH` from the commit, owned `dist/` only) in the `build-assets` job; `scripts/publish-draft-release-assets.sh` uploads, asserts the set in both directions, compares bytes as a draft and again after publication, and publishes. `scripts/test-publish-draft-release-assets.sh` controls it, and the rehearsal runs both halves |
| `scripts/publish-release-tag.sh` | A release tag was created create-only and never moved | Release Please creates the tag with the release, and publication pins it with `gh release edit --target <commit>`. The create-only ref discipline that remains is the Go module tags: `scripts/publish-go-module-tags.sh` refuses a ref that points elsewhere and keeps a same-commit ref, and `scripts/verify-go-module-tags.sh` proves both modules resolve at the exact version |
| dispatch input `release_commit` | A recovery acted on the recorded release merge rather than on whatever the ref had advanced to | The need was real; the input was the wrong answer, because it let a caller assert a commit the lane could not check. The lane now derives that commit from the release itself and proves it, so the recovery still acts on the recorded release merge - the only commit a re-created release can be at - with nothing supplied by the caller. `scripts/verify-release-workflows.sh` bans `inputs.release_commit` by name and requires the derivation |
| dispatch input `tag_name` | A recovery could not pick a tag independently of the tree it acts on | The tag is derived and never supplied: `v` + the channel's manifest version, or Release Please's `tag_name`, reconciled by `scripts/verify-release-publish-postcondition.sh` before any asset job runs |
| A second tree, as anything other than `$RUNNER_TEMP` materialization of this run's own tree | The release commit is not always the run's commit, so the lane must run its own scripts against another tree's facts | This survived, in the narrowest form that works. The scripts come from `github.sha` - materialized by the lane's own step into `$RUNNER_TEMP/release-lane-<run>-<attempt>-<job>`, never into the workspace - and every fact about the release comes from the release tree, which is the workspace. What was removed is everything that made the old split dangerous: no *listing* of required paths (a checkout of the commit cannot drift from that commit), no required-script inventory, no second publication path, and no caller-named commit. What was proved is what the build needs: `scripts/release/release-tree.sh` refuses a tree that is not the release commit, is not clean, is not a disposable runner workspace, or does not record the version being released - and `scripts/verify-release-tree.sh` runs that same guard as its own step, so the rehearsal executes it against a release tree whose commit is not the run's |

### The token rule

Every step that runs a script reading GitHub state declares `GH_TOKEN`, and
`scripts/verify-release-workflows.sh` asserts it per step. That is not style: run 49552765086 is the reason. Six
steps in that run invoked release scripts with no token, `gh` answered `gh: To use GitHub CLI in a GitHub Actions
workflow, set the GH_TOKEN environment variable` and exited 4, the publication failed closed, and every control
stayed green because no control executed the step that failed.

Two further layers hold the same line. The publish-path scripts fail by name before asking `gh` anything when no
token is set - `scripts/verify-release-draft-target.sh`, `scripts/verify-published-release-tag.sh`,
`scripts/verify-release-publish-postcondition.sh` and `scripts/publish-draft-release-assets.sh` each say so -
because a publisher that cannot read release state must not write. And
`scripts/fixtures/release-rehearsal/stub-gh` answers with that exact production message, so a step that loses its
`GH_TOKEN` fails on the pull request that removed it.

### The rehearsal

`scripts/rehearse-release-publish.sh [--tree <commit>] [--channel prerelease|stable]` runs
`scripts/fixtures/release-rehearsal/rehearse.py`. It does the one thing that could have caught run 49552765086:

- it selects a step as a publish step when its `run:` block names `gh` or one of the publish-path scripts - a
  property of the step, not a list of names, so it keeps working when a step is renamed;
- it parses the workflow file by hand rather than through a YAML round-trip and runs each `run:` block **byte for
  byte**, with exactly the `env:` the workflow declares for that step, so a step missing `GH_TOKEN` is missing it
  here too;
- it clones the tree under test into a fixture, points `origin` at a bare repository of its own, deletes the
  clone's inherited tags so a created tag must be fresh, and stubs both external dependencies: `stub-gh` (release
  state in a JSON file) and the Go module proxy, whose one probe command is answered by `stub-go`;
- it resolves each step's toolchain the way the runner does - the `go-version` of the last `actions/setup-go`
  before that step in the same job, or the hosted runner's default (`1.26.11`) when the job installed none - and
  hands it to `stub-go`, which refuses a module whose own `go.mod` needs a newer Go, in Go's own words. A publish
  job that runs the probe without installing the pinned Go therefore fails here with the message the live run
  produced, and the rehearsal names the toolchain as the cause rather than reporting a probe that "did not
  resolve";
- it builds the seven-asset fixture set from the channel's manifest version and asserts the end state from the
  stub's own records: still-a-draft is a failure, and the carried asset names must equal the rehearsed build,
  byte for byte - so a lane that runs but publishes nothing fails.

That is why this class of defect cannot recur unremarked. The lane runs only at a release merge, so a defect in it
would otherwise meet GitHub for the first time in production; here it meets the pull request that introduced it,
and the fix lands before the release that would have been stranded by it.

The asset build is excluded by construction. It is not a publish step, it needs the full toolchain, and it is
covered by the `deterministic-builds` gate; keeping it in its own job is what makes the publish job exactly the
publish path.

`ci.yml`'s `Release publish rehearsal` job runs `scripts/test-publish-draft-release-assets.sh`,
`scripts/test-verify-release-draft-target.sh`, `scripts/test-verify-release-workflows.sh` and then the
rehearsal for both channels on every pull request. `scripts/test-verify-release-workflows.sh` is the naming
invariant's control: it runs `scripts/verify-release-workflows.sh` against the lanes as committed (which must
pass), against the lanes at `0eeaf51bbdeb156e5401977f5cef12f3be7e11c8` (which must be refused, because the
naming step there takes its tag from `VERSION`), and against mutants that reintroduce the fallback into today's
lanes - one per lane, plus the same read in a second step of the `release-please` job, so the refusal is proven
to be about the gate and not about one step's name. On a tree whose `VERSION` is not the channel's manifest
version the rehearsal program reports `SKIP` and never `PASS`: the lane runs only at its own release point, so a
channel not currently being released is not rehearsed rather than falsely passing.

## Branch responsibilities

| Branch | Role | Allowed incoming changes |
| --- | --- | --- |
| `staging` | Integration branch for all normal work. | Feature/fix PRs that contain current `main`; `main` back-merges after stable releases; `premain` release-candidate back-merges between RCs of one cycle. |
| `premain` | Prerelease branch. | Human `staging` promotion PRs and generated `release-please--branches--premain` RC PRs only. |
| `main` | Stable release branch. | Human `premain` promotion PRs and generated `release-please--branches--main` stable PRs only. |

Release automation is driven by Conventional Commits. `feat:` and `fix:` entries ship; `docs:`, `test:`, `chore:`, and `refactor:` do not trigger a release by themselves. Generated release automation is never `chore:`-typed: both lane configs set `pull-request-title-pattern` to `fix${scope}: release${component} ${version}`, release-please uses that rendered title as the release-branch commit subject, and the artifact sync commit is `fix(release): sync generated release artifacts`. The release predicates do not classify generated commit subjects. Promotion eligibility compares commit subjects with release-please's own conventional-commit rule over exactly the range the caller supplies: it does not consult local tag names, so a tagged commit inside an explicitly supplied promotion range is not silently removed by that verifier. The release-PR no-op predicate measures from the recorded manifest tag; the publish lane has no no-op predicate, because the only question it asks is whether the version the manifest records has a release. A human fix whose subject resembles a generated one is never exempted. A `Release-As:` footer on a prohibited subject is not an eligibility bypass. Version state must remain aligned across `VERSION`, TypeScript and CDK package manifests and lockfiles, Python metadata, and the active Release Please manifest for the release lane. Stable releases align both Release Please manifests to the stable version; prerelease branches keep `.release-please-manifest.json` on the last stable version while `.release-please-manifest.premain.json` tracks the RC version.

Upgrade policy is maintained separately from the generated changelog. When a minor line changes runtime behavior, deployment defaults, dependency floors, generated-artifact expectations, or deprecation posture, update `UPGRADING.md` in the same change or release-prep PR. The changelog lists commits; `UPGRADING.md` lists consumer action and per-line compatibility notes.

### Release line versioning

A release line declares its own version; a candidate is never remembered. `.github/release-lane.json` holds the
declaration both generation lanes read:

```json
"releaseLines": {
  "premain": {
    "config": "release-please-config.premain.json",
    "manifest": ".release-please-manifest.premain.json",
    "maxBump": "minor"
  },
  "main": {
    "config": "release-please-config.json",
    "manifest": ".release-please-manifest.json",
    "maxBump": "minor"
  }
}
```

`scripts/compute-release-line-version.sh` turns that declaration plus local history into the version the lane
cuts, and both generated release PR producers hand it to pinned `release-please@17.11.2` as `--release-as`. The
generated pull request, its notes and every version file are still rendered by release-please; only the version
number is declared instead of recomputed.

The computed bump is release-please's own bump, capped at the declared `maxBump`:

| Commits since the recorded release | release-please bump | premain candidate with `maxBump: minor` |
| --- | --- | --- |
| a `!` marker or `BREAKING CHANGE:` footer | major | next minor (`7.7.0` → `7.8.0-rc`) |
| `feat:` | minor | next minor (`7.7.0` → `7.8.0-rc`) |
| anything else conventional | patch | next patch (`7.7.0` → `7.7.1-rc`) |

A `!` marker stays breaking intent: the generated release notes still record it, and the fixture-level
regression still proves a contract change. It just never moves the major by itself, because the operator judges
"breaking" against real consumers and this repository's markers are permanent history — `7.5.0-rc.1`, `7.6.0`
and `7.7.0` each needed a hand-added `Release-As:` footer, and the candidate that did not carry one was generated
as `8.0.0-rc` (#1364) and re-broke the CDK artifact sync. No `Release-As:` footer is required any more, and none
should be added to a release branch to steer a version.

The declaration is not a `release-please-config*.json` key because pinned `17.11.2` has no key that demotes a
breaking marker above 1.0: its config schema is `additionalProperties: false`; `bump-minor-pre-major` and
`bump-patch-for-minor-pre-major` apply only below `1.0.0`; `always-bump-minor` ignores commits and preserves the
existing prerelease, so a second RC in one cycle would re-bump the line instead of advancing the counter; and a
repository-owned `versioning` name throws in `build/src/factories/versioning-strategy-factory.js`, which the
publish workflows load too because they run `googleapis/release-please-action` over the same config file. The
explicit version is the override that pinned release-please does support, and the stable lane already used it to
promote the RC baseline.

Cycle rule: once the prerelease line has cut `X.Y.Z-rc[.N]`, the line is declared for that cycle, so a further
candidate only advances the counter (`7.8.0-rc` → `7.8.0-rc.1`). The stable lane first promotes the prerelease RC
baseline when `premain` leads `main`, and only then applies the capped bump. Neither lane reads `VERSION` or a
manifest to decide a version; both are written by the generated release PR.

#### Cutting a deliberate major

A major is a declared decision, and the declaration is the only way to leave the line:

1. Change `releaseLines.premain.maxBump` and `releaseLines.main.maxBump` to `major` in `.github/release-lane.json`
   on `staging`, in a `feat(`-typed commit so the change itself is release-visible, and state the reason, the
   consumer-visible break and the migration path in `UPGRADING.md` in the same change.
2. Cut the major on the next promotion. While `maxBump` is `major`, a `!` marker computes the major exactly as
   pinned release-please would, which is the declared behavior for that cycle.
3. Restore `maxBump` to `minor` after the major ships, so the line goes back to never computing a major from a
   marker. Leaving `major` declared is the same standing accidental-major path this declaration removes.

A Go module major also moves the module's semantic import version and the CDK/jsii major surface, so bundle
those in the same major cycle. `scripts/verify-release-workflows.sh` verifies the declaration
exists with a supported `maxBump` for both lanes, that both lanes pass the computed version to release-please, and
runs `scripts/test-release-line-version.sh`, the offline regression over a recorded history containing released
`!` commits, on every staging pull request.

Release Please never regenerates a past release section, so a published release note is frozen at the shape it had when its tag was cut and a hand edit to it would be dropped or duplicated on the next generated release. Corrections to already-published release notes are therefore recorded in [`release-notes-corrections.md`](./release-notes-corrections.md), which names the incomplete note, the omitted or wrong entry with its commit and pull request, and the consumer action. The correcting change lands as a release-visible `fix:` or `feat:` commit so the next generated release section carries the correction; a `docs:`-typed commit alone is not rendered. Published tags and release assets are immutable, so an edit to a published GitHub Release body is an operator action, recorded as such on that page.

The full rubric runs only for PRs targeting `staging`. Generated release PRs get their required release contexts from the code-owner review of the pull request, not from a dispatch. The standalone `Verify deterministic builds` CI job also runs only for PRs targeting `staging`; a generated release PR must not require or wait for that skipped context. The `Examples harness evidence` workflow also runs only for PRs targeting `staging`: `premain` and `main` derive from `staging`, so the harness has already run on the same tree before promotion and a second run there only repeats it. `premain` and `main` run release hygiene, branch version sync, release-branch provenance, package build, and the release postcondition checks; they must not run the full rubric or deterministic-build job on release publish paths.

Generated release PRs have one eligible CI event. Release Please version commits and generated-artifact sync
commits carry `[skip ci]` in the commit body so their automation-originated `pull_request` `opened` and
`synchronize` events do not create stale or duplicate CI runs. The producer keeps the pull request draft-locked
while the artifact sync lands, verifies the generated head and its signature, and then marks the pull request
ready for the code-owner review at that exact head; if the head moves while it marks ready, it restores the draft
lock and fails. The skip marker does not bypass validation: it suppresses only automatic `push`/`pull_request`
triggers, and the review run remains required and fails closed.

GitHub evaluates a required status check only when the run that reported it was triggered by `push`,
`pull_request`, `pull_request_review`, `pull_request_target`, `deployment` or `deployment_status`. A
`workflow_dispatch` run — a run the release lane dispatches itself — reports check runs that do not appear in the
pull request's checks section and do not satisfy a required status check, which is why a generated release PR
can never be made mergeable by self-dispatch. That self-dispatch lane and its 20-minute recovery sweep were
removed for exactly this reason, and no workflow in this repository runs on a schedule. The eligible run is the
code-owner approval the `premain`/`main` ruleset already requires: `ci.yml` also runs on
`pull_request_review: [submitted]` for both release branches, so approving a promotion or generated release PR
runs the release checks against that reviewed pull request's own base, head and head SHA. The generated-content
`Release delta validation` smoke runs on that same review run for a generated release pull request, because a
`pull_request` event from the built-in token never starts; its job condition admits the `pull_request_review`
event, and a staging pull request still never matches it. A head that moves dismisses the stale approval, and the
next approval runs the checks again.

`.github/release-lane.json` is the declaration the lane and its guard share: per release branch it names the
required contexts (the same three the ruleset requires, plus the generated-content delta smoke), the workflow that
reports each one and the job that carries the context name, and the generated release branches. Every reporting
job reads the reviewed pull request from `github.event.pull_request.*`, because GitHub sets
`GITHUB_BASE_REF`/`GITHUB_HEAD_REF` only for `pull_request` and `pull_request_target` runs.
`scripts/verify-release-pr-check-lane.sh --self-test` proves that wiring and fails closed when the review trigger
narrows, a reporting job stops reading the reviewed pull request or grows a dispatch-only path, a producer stops
handing its draft to the review, or a workflow reintroduces a clock or a credential.

A generated release PR left checkless needs no human action and no clock. The producer marks the finished draft
ready, and the code-owner review supplies the required contexts on the one event GitHub counts. If the head moves
after an approval, the `premain`/`main` ruleset dismisses the stale approval and the next approval re-runs the
same checks.

Skipped full-rubric and deterministic-build contexts are not release/security proof. The `Release/security gates` CI job is unconditional and branch-protection-compatible; it verifies release supply-chain wiring, release branch signature history, Release Please provenance self-tests, CI rubric enforcement, workflow invariants, and deterministic release-cycle fixtures even when the full rubric is intentionally skipped.

### Generated release messages

Both lane configs set `pull-request-title-pattern` to `fix${scope}: release${component} ${version}`. Pinned
`release-please@17.11.2` uses that rendered title as the release PR title and as the release-branch commit
message: `build/src/manifest.js` `createOrUpdatePullRequest` and `build/src/github.js` `updatePullRequest` both
set `message = releasePullRequest.title.toString()`. The generated premain title/commit is therefore
`fix(premain): release X.Y.Z-rc` and the generated main title/commit is `fix(main): release X.Y.Z`.

`scripts/verify-release-pr-postcondition.sh` re-renders the configured title from the lane config using the
strict semver read from the release branch `VERSION`, requires the rendered title to be release-driving with the
exact `premain`/`main` lane scope, requires the open PR title to match it exactly, and requires every
release-branch commit headline to be that title or the generated artifact sync subject. It does not infer
publication or provenance from a subject's shape. A stale open release PR generated under an older policy fails
that postcondition and must be refreshed or closed instead of merged.

`scripts/verify-release-eligibility.sh` and the release-PR no-op path do not classify generated commit subjects.
Eligibility evaluates exactly the range it is given and does not consult local tag names, so a tagged commit
inside an explicitly supplied promotion range is not silently removed by that verifier. The release-PR no-op
starts from the recorded manifest tag, so generated release and sync commits inside that baseline are already
published. `scripts/verify-release-generated-messages.sh` re-checks the config binding, exact rendering and
strict semver, the stable release-as selection, the workflow `paths-ignore` trigger, and the Release Please tag
baseline.

A gate is not part of Release Please's commit parser: these predicates run after generation. A merged release PR
does not re-trigger generation because the push that merges it changes files listed in the generation workflow's
`paths-ignore`, and Release Please's next run uses the tag created at that merged release PR head as its baseline.
The generated release and sync commits are ancestors of that tag.

### Release credential boundary

Release Please credentials are environment-only secrets. They must never be placed in shell, npm, Node, or
operating-system process arguments. `scripts/run-release-please-pr.sh` is the only supported Release Please CLI
entry point. Its transport stages the pinned `release-please@17.11.2` package in an npm process from which
`RELEASE_PLEASE_TOKEN`, `GH_TOKEN`, and `GITHUB_TOKEN` have all been removed. Only after npm exits does the
launcher provide `RELEASE_PLEASE_TOKEN` to the Release Please parser in-process; ambient GitHub credentials are
removed from that process as well. The package staging step also disables lifecycle scripts and fails closed if
any GitHub credential reaches the npm boundary.

Do not replace this path with `npx`, `npm exec`, or a direct `release-please --token ...` invocation. npm can log
its command arguments, and operating-system process arguments are observable outside the invoking process. Run
`bash scripts/verify-release-please-token-safety.sh` to exercise the sentinel regression test. The release
workflow verifier runs that test automatically.

### Transient GitHub failures during release PR generation

Release Please walks the target branch ten commits per GraphQL page, so a large promotion needs tens of clean
pages (the `7.6.0` line had 321 commits on `premain` since the previous RC tag, ~33 pages). GitHub answers a
small fraction of those pages with its hard server timeout, and pinned `release-please@17.11.2` retries only
`err.status === 502` (`build/src/github.js` and `build/src/github-api.js` `graphqlRequest`), rethrowing every
other status, which fails the whole run.

`scripts/invoke-release-please-pr.mjs` therefore installs a request-level retry on the pinned package's own
`@octokit/request` transport before release-please, Octokit or `@octokit/graphql` load. The order is part of the
contract: release-please walks history through `@octokit/graphql`'s module-level client, which captures the
transport when it loads, so a later patch would retry nothing. The policy is deliberately narrow:

- Retried: `500`, `502`, `503`, `504` and a request that produced no response at all, on GraphQL read documents
  and on `GET`/`HEAD` REST requests. One bad page retries that page; the walk is not restarted. A GraphQL `502`
  stays release-please's to retry - its own loop retries that status, and only that status, six times per
  document while halving the batch size - because retrying it in both places multiplied the two budgets: a
  sustained `502` cost thirty requests for one history page.
- A REST read is classified on its merged endpoint, not on its call arguments, because Octokit endpoint methods
  bind method and URL through `octokit.request.defaults({method, url})` and the call carries only route
  parameters. For a binding shape neither the defaults nor the arguments expose, a transport error's own
  resolved request supplies the method and path (only those two fields): an unclassifiable `GET`/`HEAD` is still
  replayable, an unclassifiable write is still single-attempt.
- Never retried: any `4xx`, a GraphQL response error (a real answer, not a transport failure), and any write -
  GraphQL mutations and non-`GET` REST calls. A `5xx` that did reach GitHub still fails the lane instead of being
  applied twice.
- Bounded at **six** wire requests for one page whatever mix of statuses the page answers, counted at the one seam
  every request passes through, so the ceiling does not depend on which loop retries. A budget per loop was not a
  bound: a partial outage answers a mix, and an alternating `502`/`504` measured twelve requests on a single
  cursor. Wire counts from the transport gate, whose fake reproduces the pinned loop: a sustained `502` is six, a
  sustained `504` is five, a mixed `502`/`504` page is six.
- One budget per **logical page**, keyed for a REST read by its resolved endpoint with route placeholders filled
  (so the pinned config and manifest blob reads differ by blob SHA rather than sharing one template) and for a
  GraphQL page by its history cursor plus a digest of the document. A single process-wide counter was keyed to
  nothing: pinned release-please loads config and manifest with `Promise.all`, so one brief blob outage spent the
  shared budget on both concurrent reads and suppressed both fourth attempts. A call shape nothing classifies
  keeps one shared, fail-closed budget; a page's entry is dropped the moment that page answers; the table refuses
  to grow past 256 pages.
- A spent page budget ends the request without a GitHub status, because release-please would otherwise restart its
  own six. The line names the budget and the last answer. Each retry logs the request label, the status or network
  code and the attempt count; the credential, headers and request bodies are never logged.
- A failure line carries the GitHub status or transport code, the error class, and the sanitized `message` -
  release-please's own diagnostic, a `GraphqlResponseError`'s GitHub text, or a fail-closed setup error such as a
  missing pinned request transport. Only `message` is read, and credential- or header-shaped text in it is
  redacted.

The retry is in memory only: no release-please source file is forked or patched on disk, the credential transport
is unchanged, and both `prerelease-pr.yml` and `release-pr.yml` reach it through the same wrapper.
`node scripts/test-release-please-transient-retry.mjs` is the regression gate.

A failed release-please run fails the lane. The wrapper's inherited fallback accepted any open draft release PR,
so an earlier PR masked a terminal failure, and crediting a failed run with a PR it had created was still
unprovable: release-please pushes the release branch and then creates or rewrites the pull request, so a moved
head is half a refresh with possibly stale metadata. The rule is therefore keyed on the mode: a non-zero exit
fails the lane, with the failing status propagated and a diagnostic naming the pre-run baseline and the present
state, and a re-run recovers because release-please is idempotent. A successful run reports what it achieved: the
PR created, refreshed, already up to date, or not needed.

The pre-run read is three-way - found, none, or unreadable - because "there is no open release PR" and "the list
could not be read" are different facts; an unreadable baseline credits nothing and prints a warning naming the
read. The wrapper's own read-only `gh` calls are bounded-retried under the same narrow predicate - a `5xx` or a
transport that never answered is repeated, a `4xx` never is: the pre-run draft-state read spends at most three
attempts, 1 s doubling to a 4 s cap, and the post-run read the same. When the read genuinely cannot be answered
the lane fails closed saying so, and the draft-lock write stays single-attempt.

`bash scripts/test-release-please-pr-lane.sh` proves all of it against the real wrapper, a stub launcher, and a
fake `gh`, with no network.

Generated release PR artifact sync commits on both `release-please--branches--premain` and
`release-please--branches--main` are product release-automation commits. CI is not a signing key holder
and no workflow-held private signing key exists. The sync workflow draft-locks the release PR, regenerates
artifacts, proves the diff is limited to the generated release-artifact allowlist, and, when a commit is
needed, creates exactly one GitHub GraphQL `createCommitOnBranch` commit with
`fix(release): sync generated release artifacts` and `expectedHeadOid` set to the fetched release-branch
head. GitHub signs that commit server-side, the workflow fetches the resulting head, and the release branch
signature gate must accept it as GitHub verified-valid before the release PR is marked ready for the code-owner
review. The workflow does not `git push` a CI-created artifact commit, import signing material, set git
signing config, or use private signing secrets.

Release Please commits and generated artifact sync commits created by GitHub automation are GitHub-verified
unless local evidence proves a stronger signer. Do not describe them as Aron/canonical-key signed merely
because GitHub marks them verified. Delegate implementation commits for normal PRs remain locally signed by
the steward/operator under the repository's existing signing configuration; the GitHub-verified release
automation commits are limited to generated release PR version/artifact synchronization.

The signed-history repair boundary is the repaired branch base `c723c42c71d9220f49702db965d4deffff6183f1`. Protected branch and release-please branch security gates reject commits in the repaired branch ranges unless the commit is either locally trusted-good (`%G?=G`) or GitHub-verified with `verified=true` and `reason=valid`. GitHub Actions runners may report SSH-signed commits as `local_status=N` when they lack the local `gpg.ssh.allowedSignersFile`; that state is accepted only with GitHub verified-valid evidence, and true unsigned commits still fail closed. Immutable v1.15.x release tags are an accepted residual exception: `v1.15.0` contains two historical unsigned generated sync commits, `v1.15.1` contains four, and `v1.15.2` contains six. Those published tags, releases, notes, metadata, and assets must not be changed; recover forward through the normal `staging` → `premain` → `main` train.

Safe provenance claims are scoped: repaired branch tips from `c723c42c71d9220f49702db965d4deffff6183f1`
forward are guarded against commits that are neither locally trusted-good nor GitHub verified-valid, and
GitHub API Release Please/generated artifact sync commits may be called GitHub-verified when the verification
API reports `verified=true` and `reason=valid`. Unsafe claims are rejected: do not claim all released tag
history is signed, do not claim GitHub-verified API commits are Aron/canonical-key signed without local
evidence, and do not claim CI can sign generated sync commits by holding private signing material.

## Full cycle checklist

### 1. Integrate on `staging`

- Open the PR against `staging`.
- Verify `origin/main` is an ancestor of the PR head before opening or merging:

  ```bash
  git fetch origin main staging premain
  git merge-base --is-ancestor origin/main HEAD
  ```

- Run the normal validation for the change, at minimum `make test` and any issue-specific verifier.
- Merge only after CI is green.

### 2. Promote `staging` to `premain`

- Open a PR from `staging` into `premain`.
- Do not retarget the PR from another branch.
- CI must run the release train promotion gate and branch version sync checks.
- The prerelease Release Please workflow must create or update the release-candidate PR. A Release Please no-op is a failed RC gate; annotated `VERSION` markers such as `# x-release-please-version` are ignored only after the leading RC semver is validated.
- The promotion push itself publishes nothing: it does not change the prerelease manifest, so Release Please creates no release, `scripts/verify-release-publish-postcondition.sh` passes because the version the manifest already records has a release, and the `publish` job never runs. Only the merge of the generated RC PR changes the manifest, and that is the push that creates the `vX.Y.Z-rc.N` release.
- The generated RC PR title and release-branch commit subject must be `fix(premain): release X.Y.Z-rc`; the postcondition requires the exact lane scope and a release-driving generated message, and rejects a stale `chore`-titled PR.
- The release-candidate PR remains draft-locked while generated CDK artifacts are synchronized; it is released to the code-owner review once the sync lands, and that review run reports the required checks.
- When the release includes a change to `release-please-config*.json` `extra-files` entries, watch the first generated
  `release-please--branches--premain` RC PR deliberately. Do not claim proof from static config alone: verify the
  generated PR actually rewrites every configured JSONPath/TOML/generic file, including example
  `packages['../../../cdk'].version` lockfile entries, and that `scripts/verify-version-alignment.sh` passes on the
  generated head. Record the RC PR URL and check output in the promotion notes.
- Merge the release-candidate PR only after generated artifacts are in sync and all required checks are green.
- The prerelease publish job fills and publishes one draft, producing the immutable assets of the `vX.Y.Z-rc.N` GitHub Release.
- For v2+, the same publish job then creates the root `vX.Y.Z-rc.N` tag and the nested
  `cdk-go/apptheorycdk/vX.Y.Z-rc.N` Go module tag with `scripts/publish-go-module-tags.sh`, create-only: an
  existing ref at the same commit is kept, an existing ref at another commit fails closed, and no ref is moved.
  `scripts/verify-go-module-tags.sh` then proves both tags target the exact RC commit and both modules resolve at
  the exact version through direct VCS lookup. The module tags are created after the release is published and
  before the run's final `scripts/verify-published-release-tag.sh`.

### 2b. Cut a second release candidate in one cycle

Once the first release candidate of a cycle is published, `premain` carries the generated release-please
commits that `staging` does not (the merged `release-please--branches--premain` RC PR and its artifact-sync
commit). `premain` is therefore no longer an ancestor of `staging`, and the unchanged promotion gate refuses the
next `staging` → `premain` promotion with:

```text
release-train-promotion: FAIL (premain is not an ancestor of staging; recreate the release-train
PR from the current branch heads and do not merge around staging → premain → main → staging;
premain carries commits staging does not have (a generated release-candidate release commit is
the usual one), so open the premain → staging release-candidate back-merge PR first and then
promote staging → premain (docs/release-process.md, 'Cut a second release candidate in one
cycle'))
```

That refusal is the gate working, not a deadlock. The path for a second RC in the same cycle is the
**release-candidate back-merge**:

1. Open a pull request **from `premain` into `staging`**, titled
   `fix(release): back-merge the <version> release candidate into staging`. The release-train gate classifies a
   pull request by its branch pair alone, never by its title, so the `premain` → `staging` pair is admitted as
   `premain → staging release-candidate back-merge` whatever the pull request is called; the title above is the
   convention that makes the pull request recognizable. The gate then requires only that `premain` still
   contains the current `main` baseline, which a `premain` missing `main` is refused for with its own message
   naming this back-merge. `premain` may not be merged into `staging` any other way, and `staging` accepts no
   other release-branch head.
2. Merge it. `premain` is an ancestor of `staging` again, so the topology is back to `staging → premain → main →
   staging`. Nothing is released by this merge: no manifest changes, so Release Please creates no release.
3. Open the ordinary `staging` → `premain` promotion PR. The gate passes again, and
   `scripts/compute-release-line-version.sh --channel premain` names the next candidate of the declared cycle
   line — `X.Y.Z-rc` → `X.Y.Z-rc.1`, and a mid-cycle `feat:` does not re-declare the line.
4. Continue with step 2 as usual. The generated RC PR, the publish lane and the module tags are unchanged.

Do **not** work around this by pushing to `premain`, by re-opening the stable lane early, or by hand-editing
`.release-please-manifest.premain.json` to make the refusal go away: the refusal is a fact about ancestry, and
the back-merge is the only action that changes it.

`scripts/verify-release-train-promotion.sh --self-test` exercises this exact path on a stubbed git topology: a
generated RC1 commit on `premain`, the refusal with the message above, the admitted `premain → staging` PR, the
passing promotion after the merge, and the `7.11.1-rc.1` candidate the premain lane computes for the second RC.
### 3. Promote `premain` to `main`

- Open a PR from `premain` into `main`.
- CI must verify the promotion is `premain` → `main` and that release manifests are synchronized.
- The stable Release Please workflow must create or update the stable release PR. A Release Please no-op is a failed stable gate.
- The premain-to-main promotion push itself publishes nothing: it does not change the stable manifest, so Release Please creates no release and the `publish` job never runs. Only the merge of the generated stable PR changes the manifest, and that is the push that creates the `vX.Y.Z` release.
- The generated stable PR title and release-branch commit subject must be `fix(main): release X.Y.Z`; the postcondition requires the exact lane scope and a release-driving generated message.
- The stable release PR must reset `.release-please-manifest.premain.json` to the stable version and include generated CDK artifact sync before it becomes ready.
- Generated release-artifact sync commits are created automatically by the shared sync script as GitHub-verified
  product-automation commits. Do not add CI-held signing secrets; the workflow token creates the server-side signed
  `fix(release): sync generated release artifacts` commit through `createCommitOnBranch`, then verifies the new
  range before the PR can become ready.
- Merge the stable release PR only after required checks pass.
- The stable publish job creates immutable assets for the `vX.Y.Z` GitHub Release.
  `main` owns stable releases only; a stable release `VERSION` that is not stable semver, or a tag that names one,
  is refused as a fact about the version rather than as a rule about a title.
- For v2+, stable publication applies the same create-only two-tag transaction with
  `scripts/publish-go-module-tags.sh`: `vX.Y.Z` and `cdk-go/apptheorycdk/vX.Y.Z` must target the exact same
  stable release commit. Any conflicting existing ref fails closed; neither tag is moved, deleted, or recreated.
  `scripts/verify-go-module-tags.sh` proves the resolution, and `pages-dispatch` then dispatches `pages.yml` at
  the published tag.

### 4. Back-merge `main` to `staging`

- Open a PR from `main` into `staging` immediately after the stable release.
- Merge it before the next staging PR or promotion.
- This keeps the stable Release Please manifest and the premain Release Please state synchronized for the next cycle.
  There is no post-release CI direct-push sync or automated protected-branch backmerge.

## apptheory-init template/release pairing gate

`apptheory-init` scaffolds pin `@theory-cloud/apptheory-cdk` to the GitHub release asset for
`v` + `VERSION` and declare their own `aws-cdk-lib`/`constructs` versions. npm installs both, so the
template pins must pair with the `peerDependencies` declared by the CDK asset for that tag. When they
drift, `npm install` fails ERESOLVE in every generated project.

`scripts/verify-scaffold-examples.sh` packs `cdk/` from the working tree, so it only proves the
templates match the tree the gate runs on. It cannot see release-process skew: a tree whose `VERSION`
already names a published release with different peers, a template asset URL naming a different tag
than `VERSION` substitutes, or a release packed at a version other than the one the templates point at.

`scripts/verify-release-pairing.sh` closes that class. It packs (or downloads) the CDK artifact,
renders the templates with the real scaffolder, and fails closed unless every template names the
release asset for the tag `VERSION` substitutes and its pins intersect that artifact's declared
`peerDependencies`. Range syntax it cannot decide is a failure, never a pass.

The checker decides ranges the way npm semver does, including the desugaring npm applies to a partial
body under an operator: `>2.269` means `>=2.270.0` and `<=2.269` means `<2.270.0`, neither of which is
the `2.269.0` bound. It rejects the version syntax npm itself refuses (leading-zero components,
components above `Number.MAX_SAFE_INTEGER`) and treats a pin no version can satisfy - any range whose
ceiling falls below `0.0.0` - as empty. Shapes it declines to decide (prerelease ranges, unions, and
`x`/`*` bodies under an operator) fail closed rather than passing, which is deliberate: for a handful of
degenerate ranges npm's own `intersects` disagrees with its `minVersion`/`satisfies`, and this gate
follows the satisfiability answer, not the intersection artifact.

The gate is a blocker, not an advisory, in three places:

| Where | What it proves |
| --- | --- |
| `ci.yml` `release-security-gates` (runs on every PR, including generated release PRs) | The generated RC/stable release-please PR head - the tree that will be tagged - pairs its templates with the packed candidate |
| `prerelease-pr.yml` / `release-pr.yml`, before generated artifact sync | The branch about to generate a release PR has not drifted |
| `scripts/verify-release-branch.sh <tag>`, against a checkout that already carries the tag | The release tarball for the tag pairs with the shipped templates - the one point where the packed tree and the tag the templates substitute are the same tree |

The publish job does not run the gate again: the tree it publishes is the tree the generated release PR carried,
and `ci.yml`'s `release-security-gates` job already proved that tree pairs. `scripts/verify-release-branch.sh`
also checks the name rules a publish cannot check for itself - the tag equals `v` + `VERSION`, `HEAD` is the tag
target, and an `-rc` tag is cut from `premain` while a stable tag is cut from `main` - because the publish job
acts on a draft, before the tag it will create exists.

Run it locally with `./scripts/verify-release-pairing.sh` (default), `--self-test` (both-directions
proof), or `--published` (download and verify the published asset for the current `VERSION`). The
download is bounded by a connect timeout and a maximum transfer time so a stalled release host fails
the gate promptly, and a download failure reports the HTTP status or timeout rather than assuming the
asset is missing.

The already-published `v4.2.4` asset declares `aws-cdk-lib 2.269.0` and cannot be changed. The gate
exists so `4.2.5` and later either ship paired or fail before the release becomes public.

## Forbidden recovery actions

Do not use any of these actions to recover a release lane:

- Force-pushing `main`, `premain`, `staging`, release PR branches, or milestone branches.
- Retagging, deleting, or recreating release tags.
- Editing, deleting, or overwriting a published GitHub Release or its assets.
- Publishing AppTheory to npm, PyPI, or any registry outside GitHub Releases.
- Bypassing Release Please, generated artifact sync, version alignment, branch version sync, or the release train promotion gate.
- Merging a stale Release Please PR after `main` has advanced.
- Manually marking protected checks successful or weakening workflow permissions so a release PR can self-attest.
- Running a stable release from `staging` or a prerelease from `main`.
- Creating manual tags or GitHub Releases instead of letting the merge of the generated Release Please PR publish the expected tag. There is no manual-create exception: the lane's only writes are the draft it fills, the publication of that draft, and the two Go module tags it creates create-only at the published release's commit. Do not run `git tag`, `git push --tags`, or `gh release create` against a release tag by hand.
- Moving, deleting, force-updating, or manually repairing either the root release tag or the nested
  `cdk-go/apptheorycdk/vX.Y.Z[-rc[.N]]` Go module tag.
- Adding CI-held private signing material so workflow runners can manufacture generated release-artifact sync commits.

Published GitHub Releases are immutable. If a published release is wrong, the recovery is a new version moving through the normal cycle, not mutation of the old release.

## Safe operational recovery path

When the release lane is blocked, recover by preserving evidence and re-entering the same cycle. There are three
release states and one action each; everything else here is a precondition, not a recovery.

1. Read the state without mutating anything.

   ```bash
   bash scripts/verify-release-workflows.sh
   bash scripts/verify-ci-rubric-enforced.sh
   bash scripts/verify-release-state.sh
   bash scripts/verify-release-branch-signatures.sh --self-test
   gh release view "v$(./scripts/read-version.sh)" --json tagName,isDraft,targetCommitish,assets
   ```

   `scripts/verify-release-state.sh` is a read-only inspector over the manifests, refs and releases (used by
   `scripts/verify-release-cycle.sh` in CI); it names no action and the lane does not consult it. The
   `gh release view` line is the whole of what the lane judges: no release, a draft, or a published release.

2. Act on what that read shows.

   - **No release for the manifest's version.** Run the workflow again:
     `gh workflow run prerelease.yml --repo theory-cloud/AppTheory --ref premain` (or `release.yml --ref main`).
     The recovery step moves the merged release pull request from `autorelease: tagged` to `autorelease:
     pending`, Release Please creates the release, and the publish job fills it. If that step fails by name,
     there is no merged release pull request for that version - the promotion has not merged one - so there is
     nothing to recover and the train, not the release, needs attention.
   - **A draft.** Run the workflow again. The publish job proves the draft targets this run's commit, re-uploads
     every asset with `--clobber`, asserts the exact set, compares the bytes while the release is still a draft,
     publishes, verifies the published tag, and creates the two Go module tags create-only - keeping a tag an
     earlier run already created at that commit, and never moving one. A draft left by a partial run is completed
     by this, and no state vocabulary is needed to decide that. This is the state run 49601923592 left: a draft at
     `f2bedd64` with no assets and both module tags already there.
   - **A published release.** Nothing to do. Run the workflow again only to verify: the lane's final
     `scripts/verify-published-release-tag.sh` compares the published tag, the target commit and every asset's
     bytes, and `scripts/verify-go-module-tags.sh` proves both module tags resolve. Nothing is uploaded and
     nothing is edited.
   - **A published release with wrong bytes (published-damaged).** Refused by name, by design. A published GitHub
     Release is immutable, so its asset set can be neither completed nor corrected - not by the lane, not by
     hand. Recover forward: cut a new version through the normal train, and leave the damaged release exactly as
     it is. `v7.9.0` is a released example: it carries five assets while its own `SHA256SUMS.txt` records six.

3. Handle the blockers that are not release state.

   - Root or nested Go tag points at another commit: do not retag. Preserve the conflicting evidence and cut a
     new version through the normal train.
   - Stale Release Please PR: regenerate or sync Release Please state from the current branch baseline; do not
     merge the stale PR.
   - Generated artifact sync pending: keep the release PR draft and rerun the release PR sync workflow so it can
     create the GitHub-verified generated artifact commit and prove the signature range. Use the local signed
     fallback below only when GitHub automation is unavailable and an operator deliberately performs the offline
     recovery. Do not configure workflow-held private signing material, do not rewrite existing released commits,
     and do not bypass signing.
   - Promotion drift: recreate the promotion PR from the valid branch heads in the cycle.
   - Back-merge drift: merge `main` back into `staging` before accepting further staging work.

4. Re-run the deterministic release verifiers before retrying a merge or a publisher workflow.

   ```bash
   bash scripts/verify-release-train-promotion.sh --self-test
   bash scripts/publish-go-module-tags.sh --self-test
   bash scripts/verify-go-module-tags.sh --self-test
   bash scripts/verify-release-workflows.sh
   bash scripts/verify-ci-rubric-enforced.sh
   bash scripts/rehearse-release-publish.sh --channel prerelease
   bash scripts/rehearse-release-publish.sh --channel stable
   # Manual audits pass the exact new-commit range. Without --range the gate
   # bounds the scan by the current GitHub event's own base; with no event it
   # fails closed rather than sweeping whole ref histories.
   bash scripts/verify-release-branch-signatures.sh --range "<accepted-base>..<candidate-head>"
   make test
   ```

5. If the framework cannot express the needed recovery, add a verifier-backed release-process change first. Do not create a one-off manual path around the train.

## Emergency/offline local signed generated-artifact sync fallback

The primary path is automated: the release PR workflow creates the generated artifact sync commit as a
GitHub-verified `createCommitOnBranch` product-automation commit and then marks the pull request ready for the
code-owner review, which reports the required checks. Use
this local path only as an emergency/offline fallback for generated release PR branches that are already open and
draft-locked, for example when GitHub automation is unavailable and a human operator explicitly accepts the
offline recovery. It is the same release train; it is not a direct push to `premain` or `main`.

```bash
git fetch origin
bash scripts/sync-release-pr-generated.sh --local-signed-sync release-please--branches--premain
# or:
bash scripts/sync-release-pr-generated.sh --local-signed-sync release-please--branches--main
git log --show-signature -1
git verify-commit HEAD
```

The script starts from a clean checkout, fetches the release PR branch, regenerates only release artifact files,
stages only `.release-please-manifest.premain.json`, `cdk/.jsii`, `cdk/lib`, `cdk-go/go.mod`, `cdk-go/go.sum`, and
`cdk-go/apptheorycdk`, then runs plain `git commit -m "fix(release): sync generated release artifacts"`. It does not set
`user.signingkey`, replace the signing program, import keys, or add passphrases. If the normal local signing
configuration does not produce a locally trusted-good signature, the script fails before pushing and reports the
signature status.

After the signed sync commit is pushed, the script waits for the release PR head to match the synced commit and leaves the pull request draft-locked. The next producer run verifies the generated head and its signature, marks the pull request ready for the code-owner review, and that review run reports the required checks.
