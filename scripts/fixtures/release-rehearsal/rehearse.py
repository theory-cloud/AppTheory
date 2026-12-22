#!/usr/bin/env python3
"""Rehearse the release lane's own steps against a stubbed GitHub.

Why this exists
---------------
Every release of this repository broke, and each repair was verified by reading
the workflow. Reading is not running: the publisher's steps meet GitHub for the
first time in production, on a merge nobody can re-run cheaply. Run 49552765086
is the proof - six steps invoked definition scripts with no GH_TOKEN, `gh`
refused, the publication failed closed, and every control was green because no
control executed the step that failed.

So this program does the only thing that could have caught it: it takes the
lane's steps out of the workflow file **byte for byte**, gives each step exactly
the environment the workflow declares for it, and runs them against a stubbed
GitHub. A step that is missing GH_TOKEN in the file is missing it here too, and
`gh` answers with the same message it answers in production.

What the cases cover
--------------------
A lane has one publication path and two ways to reach it, and the second is the
one that strands releases:

  ``release-push-search-cold``
        Attempt 1 of run 49819372796, exactly: the push that merges a release pull
        request, the release already a draft at this push's own commit, and the
        search index cold - which is what the stub answers for
        ``gh pr list --label``, while its REST pulls list holds the merged pull
        request. The lane must bind the draft to ``github.sha`` with no lookup at
        all, publish, and (asserted from the stub's own records) never consult the
        search index. The base refused this state by looking the pull request up by
        its title; that refusal is the incident, not the control.

  ``live-recovery-moved-head``
        The live state this lane exists to recover: a merged release pull request
        labelled ``autorelease: tagged``, no release and no tag, and a
        ``workflow_dispatch`` run whose commit is **not** the release pull
        request's merge commit. The recovery step finds the pull request through
        the REST pulls list by that label and the ``VERSION`` its merge commit
        records, resets the label, Release Please re-creates the release bound to
        that merge commit, and the lane must fill it - which it can only do by
        taking the release commit from the release instead of from ``github.sha``.

  ``recovery-reads-every-page-of-the-merged-list``
        The same state with the only matching pull request past page 1 of the closed
        list. The REST list is paginated and the stub answers the page the lane asks
        for under the page size it asks for, so a lane that read one page and called
        it the list is distinguishable here: it misses the pull request and refuses
        by name naming an unrelated one - "no release to recover" when the release
        was on page 2. The case also asserts, from the stub's own record of the pages
        it was asked for, that the lane walked exactly the pages it says it walked:
        the count is what a refusal states, and a count lost in a subshell printed
        "across 0 page(s)" (THE-3899).

  ``pulls-list-page-body-is-not-json``
        The same page-2 state with page 2 answered by a body that is not the JSON
        array the pulls list answers - an intermediary's HTML error page, which `gh
        api` prints and exits 0 on. A lane that swallowed the parse failure counted 0,
        read it as the end of the list and refused naming an unrelated pull request;
        the lane must refuse by name saying the page could not be read, with no label
        touched.

  ``two-merged-release-pull-requests-claim-one-version``
        Two merged release pull requests, both labelled ``autorelease: tagged``,
        both recording the version the manifest names. Which one this release
        belongs to is not a fact, and the label reset is what decides which merge
        commit gets tagged, so the recovery refuses by name naming both instead of
        resetting whichever the list answered first.

The negative twins pin each fact that makes those two safe - each refused by name:

  ``draft-push-target-is-not-this-runs-commit``
                                         a draft bound to an earlier commit on the
                                         same branch that records the same version,
                                         on the push that created the release: the
                                         push path's fact is equality with the
                                         run's commit, so reachability alone is not
                                         enough.
  ``draft-target-not-on-the-branch``      a draft bound to a commit the
                                         release-please branch never produced.
  ``draft-dispatch-target-off-the-branch``
                                         the same, on a recovery dispatch.
  ``draft-dispatch-target-is-a-post-release-commit``
                                         a recovery dispatch whose draft is bound
                                         to a commit on the branch that records the
                                         same version but that no merged release
                                         pull request produced: reachability alone
                                         passes it, so the recorded merge is the
                                         fact that refuses it. A tag there would
                                         land on a tree carrying changes merged
                                         after the release, never approved for this
                                         version.
  ``draft-target-records-another-version`` a draft whose target is on the branch
                                         but whose tree records a different
                                         VERSION.
  ``label-reset-candidate-records-another-version``
                                         a merged release pull request whose merge
                                         commit records another version is refused
                                         *before* the label is touched.

And the push that creates no release, which is the state before any of the three
above: Release Please created nothing, so the lane is handed no ``tag_name`` and
must account for the version its own manifest records. It publishes nothing.

  ``stable-promotion-push-before-release-pr``
        Run 49639519102. The push that merges `premain` into `main` before the
        release pull request merges: ``VERSION`` carries the candidate `premain`
        published (``7.10.0-rc.1``), whose release pull request is on `premain`,
        while the stable manifest records the released ``7.9.0``. The lane must
        verify ``v7.9.0`` at its own recorded merge and publish nothing -
        naming the candidate from ``VERSION`` is the failure this case records.

  ``promotion-dispatch-missing-manifest-release-recovers``
        The same state with the manifest's release genuinely missing, recovered by
        a dispatch: the recovery resets the label, Release Please re-creates it at
        that merge commit, and the lane fills and publishes it.

  ``promotion-push-missing-manifest-release-is-refused``
        The same state on a push. The re-created release targets a merge commit
        that is not this push's commit, and the push path's fact is equality - so
        the lane refuses by name and publishes nothing. The documented recovery for
        that state is the dispatch above; a case that pretended otherwise would be
        teaching the lane to publish a release the push did not create.

  ``promotion-push-draft-still-publishes``
        The same push with the manifest's release left as a draft: it is filled,
        proved and published at its own commit.

  ``stable-manifest-records-a-candidate``
        A stable manifest that records a candidate is refused by name: the
        manifest names the release, and this lane does not release candidates.

  ``prerelease-promotion-push-candidate-open``
        The prerelease lane on the promotion push that follows a stable release:
        its manifest records the version `main` just released, Release Please
        creates no candidate, and the push has opened the candidate's release
        pull request - the lane names that state (``action=none``) and passes
        over.

A case names the lane it models (``channel``), and the stable-lane cases rewrite
the run tree - ``VERSION`` and the stable manifest - because a promotion push
carries the other branch's tree. ``expect_no_publish`` asserts what such a push
did *not* do: nothing created, uploaded, published or dispatched, the named
release unchanged at its own recorded merge, and the other lane's version never
named for an action.

Release Please's re-creation is emulated rather than run (it is an action, not a
``run:`` block): when the recovery has reset the label and no release exists, the
draft is created at that pull request's ``mergeCommit`` - which is what
release-please does (``buildRelease`` sets the release's ``sha`` to the merged
pull request's merge commit, ``createRelease`` posts it as ``target_commitish``).

What is "a publish step"
------------------------
Any step whose ``run:`` block talks to GitHub, drives the publication, or decides
which scripts act on the release: it names ``gh``, one of the publish-path
scripts, or the materialization of this run's lane tree. That is a property of the
step, not a list of names, so this keeps working when a step is renamed - and it
selects the old lane's steps too, which is what lets the same program fail on the
commit that shipped the bug and pass on the commit that fixes it.

Excluded by construction: the asset build. It is not a publish step, it needs the
full toolchain, and it is covered by the deterministic-builds gate. Its *guard* -
proof that the tree about to be published is the release tree standing on the
release commit - is ``scripts/verify-release-tree.sh``, it runs in seconds, and it
is rehearsed here; the lane puts the build in its own job so the publish job is
exactly the publish path.

What is "a toolchain"
---------------------
Run 49601923592 is the same class of blind spot as the token, on another axis: the
publish job created both module tags at the right commit and then failed the
probe five times with ``go: go.mod requires go >= 1.27 (running go 1.26.11;
GOTOOLCHAIN=local)``, because the job never installed the pinned Go. The stub
answered at whatever version it liked, so the rehearsal could not see it.

A job's toolchain is therefore resolved the way the runner resolves it: the
``go-version`` of the last ``actions/setup-go`` step before a step, or the hosted
runner's default (``1.26.11``) when the job never installed one. ``stub-go`` is
handed that version and enforces the module's floor before it resolves anything,
so a job that runs ``go`` without installing it fails here with the message the
live run produced.

Two trees
----------
The steps run the way the runner runs them: each job gets its own workspace and
its own ``github.workspace``. ``release-please`` stands on this run's tree (scripts
and the manifest); ``build-assets`` and ``publish`` stand on the release tree (the
commit the release is bound to). ``RELEASE_DEFINITION_DIR`` is materialized by the
lane's own step, exactly as in production, and read back from ``GITHUB_ENV``.
"""

from __future__ import annotations

import argparse
import json
import os
import pathlib
import re
import shutil
import subprocess
import sys
import tempfile

# A step is part of the publish path when its command reaches release state, or
# decides which code does.
PUBLISH_STEP_PATTERNS = (
    r"\bgh\b",
    r"publish-draft-release-assets\.sh",
    r"publish-release-assets\.sh",
    r"verify-release-draft-target\.sh",
    r"verify-published-release-tag\.sh",
    r"verify-release-publish-postcondition\.sh",
    r"recover-release-publish\.sh",
    r"publish-go-module-tags\.sh",
    r"verify-go-module-tags\.sh",
    r"verify-release-tree\.sh",
    # The materialization step decides which scripts act on the release, so a
    # rehearsal that skipped it would run whatever happened to be on the path.
    r"release-lane-",
)

STUB_SUBSTITUTIONS = {
    "secrets.GITHUB_TOKEN": "fixture-token",
    "github.token": "fixture-token",
}

# The jobs whose workspace is the release tree rather than this run's tree.
RELEASE_TREE_JOBS = ("build-assets", "publish", "pages-dispatch")

# The hosted ubuntu runner's default Go: what a job gets without actions/setup-go,
# and the version the live probe ran as when the publish job declared none.
RUNNER_DEFAULT_GO = "1.26.11"

# The cases, in the order they run. Each names the state a release is in, the
# commit the release pull request records as its merge, and what the lane must do.
CASES = (
    {
        # Attempt 1 of run 49819372796, exactly: the release exists as a draft at
        # this push's own commit, the release pull request is merged and tagged,
        # and the search index is cold - which is what the stub answers for
        # `gh pr list --label`, so the old lookup would find nothing while the
        # REST pulls list holds the merged pull request. At the base this state is
        # refused with that run's live message; here it publishes with no lookup
        # at all.
        "name": "release-push-search-cold",
        "what": "the push that merges a release pull request, with the search index cold: the draft is at this "
        "push's own commit, so the lane binds it there without looking the merged pull request up at all",
        "release_present": True,
        "draft_target": "run",
        "recorded_merge": "run",
        "recorded_merge_version": "same",
        "pr_label": "autorelease: tagged",
        "expect": "pass",
        "expect_label_reset": False,
        "expect_release_commit_differs_from_run": False,
        "expect_no_search": True,
    },
    {
        "name": "live-recovery-moved-head",
        "what": "the live state of v7.10.0-rc: merged and tagged release PR, no release, no tag, and a recovery "
        "dispatch standing at a branch head that moved past the release PR's merge commit - found through the "
        "REST pulls list by label and merge-commit VERSION, and filled at that merge commit",
        "release_present": False,
        "draft_target": None,
        "recorded_merge": "recorded",
        "recorded_merge_version": "same",
        "pr_label": "autorelease: tagged",
        "event": "workflow_dispatch",
        "expect": "pass",
        "expect_label_reset": True,
        "expect_release_commit_differs_from_run": True,
        # One page holds this list: the lane walked page 1 and no further.
        "expect_pulls_last_page": 1,
    },
    {
        "name": "recovery-reads-every-page-of-the-merged-list",
        "channel": "stable",
        # The same recovery, with the pull request past the first page of the closed
        # list: `pad_pull_requests` is the 99 unlabelled merges the REST list answered
        # before it (newest update first), and the tagged pull request on page 1 is a
        # previous release's, which is the unrelated one a one-page read names.
        "what": "the live recovery state with the only matching merged release pull request past the first page of "
        "closed pull requests against main - 99 unlabelled merges and one earlier release's tagged pull request were "
        "updated after it - so the recovery walks every page, finds it, resets the label, and the release is "
        "re-created and published at its merge commit",
        "event": "workflow_dispatch",
        "pad_pull_requests": 99,
        "recorded_merge": "recorded",
        "state": {
            "releases": [],
            "pull_requests": [
                {
                    "number": 1400,
                    "title": "fix(main): release an earlier version",
                    "state": "MERGED",
                    "base": "main",
                    "labels": ["autorelease: tagged"],
                    "mergeCommit": "other-version",
                },
                {
                    "number": 1417,
                    "title": "fix(main): release this version",
                    "state": "MERGED",
                    "base": "main",
                    "labels": ["autorelease: tagged"],
                    "mergeCommit": "recorded",
                },
            ],
        },
        "expect": "pass",
        "expect_label_reset": True,
        "expect_release_commit_differs_from_run": True,
        # The pages the stub was asked for, asserted from its own record: the
        # matching pull request is on page 2, so the read that found it walked page
        # 2 and no further, and the count the lane holds is that read's page count.
        "expect_pulls_last_page": 2,
    },
    {
        # THE-3899, second half. The list is the only thing that decides which pull
        # request a release belongs to, and a page body that is not the JSON array
        # `gh api` is expected to print must be refused by name: read as "no more
        # matches", it ends the walk early and the recovery refuses naming the
        # unrelated pull request on page 1 - a refusal about the wrong thing.
        "name": "pulls-list-page-body-is-not-json",
        "channel": "stable",
        "what": "the page-2 recovery state with page 2 answered by a body that is not the JSON array the pulls "
        "list answers (an intermediary's HTML error page, which gh api prints and exits 0 on): the lane refuses "
        "by name that the page could not be read rather than counting it as the end of the list and naming an "
        "unrelated pull request, and it touches no label",
        "event": "workflow_dispatch",
        "pad_pull_requests": 99,
        "recorded_merge": "recorded",
        "state": {
            "releases": [],
            "pull_requests": [
                {
                    "number": 1400,
                    "title": "fix(main): release an earlier version",
                    "state": "MERGED",
                    "base": "main",
                    "labels": ["autorelease: tagged"],
                    "mergeCommit": "other-version",
                },
                {
                    "number": 1417,
                    "title": "fix(main): release this version",
                    "state": "MERGED",
                    "base": "main",
                    "labels": ["autorelease: tagged"],
                    "mergeCommit": "recorded",
                },
            ],
        },
        # Handed to the stub: page 2 of the closed pull request list is answered by a
        # body an intermediary wrote, which `gh api` prints and exits 0 on.
        "pulls_non_json_page": {"page": 2, "body": "<html><head><title>502 Bad Gateway</title></head></html>"},
        "expect": "fail",
        "needle": "was answered with a body that is not the JSON array GitHub's pulls list answers",
        "expect_label_reset": False,
        # Page 2 was asked for, so the lane read past page 1 before it refused.
        "expect_pulls_last_page": 2,
    },
    {
        "name": "two-merged-release-pull-requests-claim-one-version",
        "channel": "stable",
        "what": "two merged release pull requests both carry autorelease: tagged and both record the version the "
        "manifest names: the recovery refuses by name, naming both, instead of resetting whichever the list answered "
        "first - a release belongs to exactly one merge, and a label reset is what decides which merge is tagged",
        "event": "workflow_dispatch",
        "commits": {"previous-release": {}},
        "recorded_merge": "recorded",
        "state": {
            "releases": [],
            "pull_requests": [
                {
                    "number": 1416,
                    "title": "fix(main): release this version, from a second pull request",
                    "state": "MERGED",
                    "base": "main",
                    "labels": ["autorelease: tagged"],
                    "mergeCommit": "previous-release",
                },
                {
                    "number": 1417,
                    "title": "fix(main): release this version",
                    "state": "MERGED",
                    "base": "main",
                    "labels": ["autorelease: tagged"],
                    "mergeCommit": "recorded",
                },
            ],
        },
        "expect": "fail",
        "needle": "a release belongs to exactly one merge, so the lane will not reset a label",
        "expect_label_reset": False,
        # The refusal states the pages its read walked, and this list is one page:
        # a refusal printing "across 0 page(s)" is one that lost the count in a
        # subshell and hid how much list it had actually read (THE-3899).
        "expect_pages_said": 1,
        "expect_pulls_last_page": 1,
    },
    {
        "name": "publish-without-setup-go",
        "what": "the publish path runs go, so it must run the repository's pinned toolchain: a job with no "
        "actions/setup-go meets the module probe at the hosted runner's default and is refused by the probe - the "
        "failure of run 49601923592, which this case re-runs at 12dac4c2",
        "release_present": True,
        "draft_target": "run",
        "recorded_merge": "run",
        "recorded_merge_version": "same",
        "pr_label": "autorelease: tagged",
        "expect": "pass",
        "expect_label_reset": False,
        "expect_release_commit_differs_from_run": False,
    },
    {
        "name": "live-draft-with-module-tags",
        # A stable-lane state, and only that: the draft is named by the channel
        # manifest, and the prerelease lane passes over a manifest-named release
        # whose version is not a candidate (which is what its manifest records
        # after a promotion) rather than filling it.
        "channel": "stable",
        "what": "the live state run 49601923592 left: a draft at the recorded merge with no assets and both module "
        "tags already at that commit, so the run must bind to the draft, upload, verify its bytes, publish, verify "
        "the tag - and keep the tags it finds",
        "release_present": True,
        "draft_target": "recorded",
        "recorded_merge": "recorded",
        "recorded_merge_version": "same",
        "pr_label": "autorelease: tagged",
        # A leftover draft: Release Please created nothing on this run, so the
        # manifest names the release and the draft's target is a commit on the
        # branch's history rather than this run's commit.
        "tag_name": "",
        "expect": "pass",
        "expect_label_reset": False,
        "expect_release_commit_differs_from_run": True,
        "module_tags_present": True,
    },
    {
        # The push path's fact, and the one that would pass on reachability
        # alone: the draft's target is an earlier commit on this very branch that
        # records the same version, but Release Please created this release on
        # this push, so the draft's target must be this push's own commit.
        "name": "draft-push-target-is-not-this-runs-commit",
        "what": "the push that created the release, with the draft bound to an earlier commit on the branch whose "
        "tree records the same version: the push path's fact is equality with this run's commit, so it is refused",
        "release_present": True,
        "draft_target": "recorded",
        "recorded_merge": "recorded",
        "recorded_merge_version": "same",
        "pr_label": "autorelease: tagged",
        "release_created": "true",
        "expect": "fail",
        "needle": "must be this push's own commit",
        "expect_label_reset": False,
    },
    {
        "name": "draft-target-not-on-the-branch",
        # Manifest-named, so it is a stable-lane state for the reason above.
        "channel": "stable",
        "what": "a draft bound to a commit the release-please branch never produced, in the state where the "
        "manifest names the release",
        "release_present": True,
        "draft_target": "foreign",
        "recorded_merge": "recorded",
        "recorded_merge_version": "same",
        "pr_label": "autorelease: tagged",
        "tag_name": "",
        "expect": "fail",
        "needle": "refusing to act on a commit the release-please branch never produced",
        "expect_label_reset": False,
    },
    {
        "name": "draft-dispatch-target-off-the-branch",
        "what": "a recovery dispatch whose draft is bound to a commit the release-please branch never produced: the "
        "dispatch path's fact is that the target is on the branch's history, so it is refused",
        "release_present": True,
        "draft_target": "foreign",
        "recorded_merge": "recorded",
        "recorded_merge_version": "same",
        "pr_label": "autorelease: tagged",
        "event": "workflow_dispatch",
        "expect": "fail",
        "needle": "refusing to act on a commit the release-please branch never produced",
        "expect_label_reset": False,
    },
    {
        "name": "draft-dispatch-target-is-a-post-release-commit",
        # A commit on the branch, after the release merge, whose tree records the
        # same version. Reachability and the version both hold, so only the
        # recorded merge can refuse it - and it must, because the tag would land on
        # a tree carrying changes merged after the release, never approved for this
        # version.
        "what": "a recovery dispatch whose draft is bound to a post-release commit on the branch that records this "
        "version but that no merged release pull request produced: the recorded merge is the fact, so it is refused",
        "release_present": True,
        "draft_target": "post-release",
        "recorded_merge": "recorded",
        "recorded_merge_version": "same",
        "pr_label": "autorelease: tagged",
        "event": "workflow_dispatch",
        "commits": {"post-release": {}},
        "expect": "fail",
        "needle": "is not the merge commit of a merged release pull request",
        "expect_label_reset": False,
    },
    {
        "name": "draft-target-records-another-version",
        # Manifest-named, so it is a stable-lane state for the reason above.
        "channel": "stable",
        "what": "a draft whose target is on the branch but whose tree records a different VERSION: the version the "
        "tree records is the fact, so it is refused before anything is built",
        "release_present": True,
        "draft_target": "other-version",
        "recorded_merge": "recorded",
        "recorded_merge_version": "same",
        "pr_label": "autorelease: tagged",
        "tag_name": "",
        "expect": "fail",
        "needle": "records VERSION",
        "expect_label_reset": False,
    },
    {
        "name": "stable-promotion-push-before-release-pr",
        "channel": "stable",
        "what": "the push that merges premain into main before the release pull request merges - run 49639519102. "
        "Release Please creates nothing, VERSION carries the candidate premain published (7.10.0-rc.1) whose "
        "release pull request is on premain, and the stable manifest records the released 7.9.0: the lane must "
        "verify the manifest's release at its own recorded merge and publish nothing",
        "commits": {
            "previous-release": {"VERSION": "7.9.0\n"},
            "candidate": {"VERSION": "7.10.0-rc.1\n"},
        },
        "run_tree": {
            "VERSION": "7.10.0-rc.1\n",
            ".release-please-manifest.json": '{\n  ".": "7.9.0"\n}\n',
        },
        "manifest_version": "7.9.0",
        "tag_name": "",
        "recorded_merge": "run",
        "state": {
            "releases": [
                {"tag": "v7.9.0", "draft": False, "at": "previous-release"},
                {"tag": "v7.10.0-rc.1", "draft": False, "at": "candidate"},
            ],
            "pull_requests": [
                {
                    "number": 1417,
                    "title": "fix(main): release 7.9.0",
                    "state": "MERGED",
                    "base": "main",
                    "labels": ["autorelease: tagged"],
                    "mergeCommit": "previous-release",
                },
                {
                    "number": 1426,
                    "title": "fix(premain): release 7.10.0-rc.1",
                    "state": "MERGED",
                    "base": "premain",
                    "labels": ["autorelease: tagged"],
                    "mergeCommit": "candidate",
                },
                {
                    "number": 1439,
                    "title": "fix(main): release 7.10.0",
                    "state": "OPEN",
                    "base": "main",
                    "labels": ["autorelease: pending"],
                    "mergeCommit": None,
                },
            ],
        },
        "expect": "pass",
        "expect_action": "verify",
        "expect_no_publish": True,
        "expect_published_at": "previous-release",
        "forbidden_tag": "v7.10.0-rc.1",
    },
    {
        "name": "promotion-dispatch-missing-manifest-release-recovers",
        "channel": "stable",
        "what": "the promotion state with the manifest's release genuinely missing and its merged release pull "
        "request tagged, recovered by a dispatch: the recovery resets the label, Release Please re-creates it at "
        "that merge commit, and the lane fills and publishes it - while VERSION still records the candidate",
        "commits": {"previous-release": {"VERSION": "7.9.0\n"}},
        "run_tree": {
            "VERSION": "7.10.0-rc.1\n",
            ".release-please-manifest.json": '{\n  ".": "7.9.0"\n}\n',
        },
        "manifest_version": "7.9.0",
        "tag_name": "",
        "recorded_merge": "previous-release",
        "event": "workflow_dispatch",
        "state": {
            "releases": [],
            "pull_requests": [
                {
                    "number": 1417,
                    "title": "fix(main): release 7.9.0",
                    "state": "MERGED",
                    "base": "main",
                    "labels": ["autorelease: tagged"],
                    "mergeCommit": "previous-release",
                },
                {
                    "number": 1439,
                    "title": "fix(main): release 7.10.0",
                    "state": "OPEN",
                    "base": "main",
                    "labels": ["autorelease: pending"],
                    "mergeCommit": None,
                },
            ],
        },
        "expect": "pass",
        "expect_label_reset": True,
        "expect_release_commit_differs_from_run": True,
        "forbidden_tag": "v7.10.0-rc.1",
    },
    {
        "name": "promotion-push-draft-still-publishes",
        "channel": "stable",
        "what": "the same promotion push with the manifest's release left as an unpublished draft: the lane fills "
        "it at its own commit, proves the bytes and publishes - the manifest names the release, so a draft is never "
        "mistaken for a push with nothing to do",
        "commits": {"previous-release": {"VERSION": "7.9.0\n"}},
        "run_tree": {
            "VERSION": "7.10.0-rc.1\n",
            ".release-please-manifest.json": '{\n  ".": "7.9.0"\n}\n',
        },
        "manifest_version": "7.9.0",
        "tag_name": "",
        "recorded_merge": "previous-release",
        "state": {
            "releases": [{"tag": "v7.9.0", "draft": True, "at": "previous-release"}],
            "pull_requests": [
                {
                    "number": 1417,
                    "title": "fix(main): release 7.9.0",
                    "state": "MERGED",
                    "base": "main",
                    "labels": ["autorelease: tagged"],
                    "mergeCommit": "previous-release",
                },
                {
                    "number": 1439,
                    "title": "fix(main): release 7.10.0",
                    "state": "OPEN",
                    "base": "main",
                    "labels": ["autorelease: pending"],
                    "mergeCommit": None,
                },
            ],
        },
        "expect": "pass",
        "expect_release_commit_differs_from_run": True,
        "forbidden_tag": "v7.10.0-rc.1",
    },
    {
        # The same recovery state on a *push*: the recovery resets the label and
        # Release Please re-creates the release at the merged pull request's commit,
        # which is not this push's commit - so the push path's fact refuses it, by
        # name, before anything is built. The documented recovery for that state is
        # a dispatch (`promotion-dispatch-missing-manifest-release-recovers`), which
        # is why the label reset is allowed here and nothing else is.
        "name": "promotion-push-missing-manifest-release-is-refused",
        "channel": "stable",
        "what": "the promotion push with the manifest's release missing: the recovery resets the label and Release "
        "Please re-creates the release at that merge commit, which is not this push's commit, so the lane refuses "
        "by name instead of publishing a release this push did not create",
        "commits": {"previous-release": {"VERSION": "7.9.0\n"}},
        "run_tree": {
            "VERSION": "7.10.0-rc.1\n",
            ".release-please-manifest.json": '{\n  ".": "7.9.0"\n}\n',
        },
        "manifest_version": "7.9.0",
        "tag_name": "",
        "recorded_merge": "previous-release",
        "state": {
            "releases": [],
            "pull_requests": [
                {
                    "number": 1417,
                    "title": "fix(main): release 7.9.0",
                    "state": "MERGED",
                    "base": "main",
                    "labels": ["autorelease: tagged"],
                    "mergeCommit": "previous-release",
                },
                {
                    "number": 1439,
                    "title": "fix(main): release 7.10.0",
                    "state": "OPEN",
                    "base": "main",
                    "labels": ["autorelease: pending"],
                    "mergeCommit": None,
                },
            ],
        },
        "expect": "fail",
        "needle": "must be this push's own commit",
        "expect_label_reset": True,
    },
    {
        "name": "stable-manifest-records-a-candidate",
        "channel": "stable",
        "what": "a stable manifest that records a candidate premain published: the stable lane refuses by name "
        "rather than naming a release it cannot publish, because the manifest names the release and the alignment "
        "it records is broken",
        "commits": {"candidate": {"VERSION": "7.10.0-rc.1\n"}},
        "run_tree": {
            "VERSION": "7.10.0-rc.1\n",
            ".release-please-manifest.json": '{\n  ".": "7.10.0-rc.1"\n}\n',
        },
        "manifest_version": "7.10.0-rc.1",
        "tag_name": "",
        "recorded_merge": "run",
        "state": {
            "releases": [{"tag": "v7.10.0-rc.1", "draft": False, "at": "candidate"}],
            "pull_requests": [
                {
                    "number": 1426,
                    "title": "fix(premain): release 7.10.0-rc.1",
                    "state": "MERGED",
                    "base": "premain",
                    "labels": ["autorelease: tagged"],
                    "mergeCommit": "candidate",
                }
            ],
        },
        "expect": "fail",
        "needle": "version alignment is broken and this push publishes nothing",
    },
    {
        "name": "prerelease-promotion-push-candidate-open",
        "channel": "prerelease",
        "what": "the prerelease lane on the promotion push that follows a stable release: the prerelease manifest "
        "records the version main just released, Release Please creates no candidate, and the push has opened the "
        "candidate's release pull request - the lane names that state and passes over, publishing nothing",
        "commits": {"previous-release": {"VERSION": "{manifest_version}\n"}},
        "run_tree": {
            "VERSION": "7.10.0-rc.1\n",
            ".release-please-manifest.premain.json": '{\n  ".": "7.9.0"\n}\n',
        },
        "manifest_version": "7.9.0",
        "tag_name": "",
        "recorded_merge": "previous-release",
        "state": {
            "releases": [{"tag": "v{manifest_version}", "draft": False, "at": "previous-release"}],
            "pull_requests": [
                {
                    "number": 1417,
                    "title": "fix(main): release {manifest_version}",
                    "state": "MERGED",
                    "base": "main",
                    "labels": ["autorelease: tagged"],
                    "mergeCommit": "previous-release",
                },
                {
                    "number": 1440,
                    "title": "fix(premain): release the next candidate",
                    "state": "OPEN",
                    "base": "premain",
                    "labels": ["autorelease: pending"],
                    "mergeCommit": None,
                },
            ],
        },
        "expect": "pass",
        "expect_action": "none",
        "expect_no_publish": True,
        "expect_published_at": "previous-release",
    },
    {
        "name": "label-reset-candidate-records-another-version",
        "what": "a merged release PR whose merge commit records another version: refused before the label is touched",
        "release_present": False,
        "draft_target": None,
        "recorded_merge": "other-version",
        "recorded_merge_version": "other",
        "pr_label": "autorelease: tagged",
        "expect": "fail",
        "needle": "refusing to reset the label of a PR whose merge commit would be tagged",
        "expect_label_reset": False,
    },
)

failures: list[str] = []


def fail(message: str) -> None:
    failures.append(message)
    sys.stderr.write(f"release-rehearsal: FAIL ({message})\n")


def note(message: str) -> None:
    print(f"release-rehearsal: {message}")


def git(repo: pathlib.Path, *args: str, stdin: str | None = None, env: dict | None = None) -> str:
    completed = subprocess.run(
        ["git", "-C", str(repo), *args],
        input=stdin,
        capture_output=True,
        text=True,
        env=env,
        check=True,
    )
    return completed.stdout.strip()


def parse_steps(workflow_path: pathlib.Path) -> list[dict]:
    """Every step of the workflow, with its job, its env, its id and its run block.

    Parsed by hand rather than with a YAML library because the run blocks are
    what must be reproduced exactly, and a YAML round-trip would normalise them.
    """
    lines = workflow_path.read_text(encoding="utf-8").splitlines()
    steps: list[dict] = []
    current: dict | None = None
    job = ""
    index = 0
    while index < len(lines):
        line = lines[index]

        job_match = re.match(r"^  ([A-Za-z0-9_-]+):[ \t]*$", line)
        if job_match and not line.startswith("      "):
            job = job_match.group(1)
            index += 1
            continue

        match = re.match(r"^      - name: (.+)$", line)
        if match:
            if current is not None:
                steps.append(current)
            current = {
                "job": job,
                "name": match.group(1).strip(),
                "env": {},
                "run": "",
                "if": "",
                "id": "",
                "uses": "",
                "with": {},
            }
            index += 1
            continue

        # An action step is part of the job's order even when it has no name: the
        # toolchain a job installs is one of these, and a job that never installs
        # one is what the live run proved nobody notices.
        uses_match = re.match(r"^      - uses: (.+)$", line)
        if uses_match:
            if current is not None:
                steps.append(current)
            current = {
                "job": job,
                "name": f"<{uses_match.group(1).strip()}>",
                "env": {},
                "run": "",
                "if": "",
                "id": "",
                "uses": uses_match.group(1).strip(),
                "with": {},
            }
            index += 1
            continue
        if current is None:
            index += 1
            continue

        if re.match(r"^        uses: ", line):
            current["uses"] = line.split("uses:", 1)[1].strip()
            index += 1
            continue

        if re.match(r"^        with:$", line):
            index += 1
            while index < len(lines):
                with_match = re.match(r"^          ([A-Za-z0-9_.-]+): (.*)$", lines[index])
                if not with_match:
                    break
                current["with"][with_match.group(1)] = with_match.group(2).strip().strip("\"'")
                index += 1
            continue

        if re.match(r"^        if: (.+)$", line):
            current["if"] = line.split("if:", 1)[1].strip()
            index += 1
            continue

        if re.match(r"^        id: (.+)$", line):
            current["id"] = line.split("id:", 1)[1].strip()
            index += 1
            continue

        if re.match(r"^        run:", line):
            first = line.split("run:", 1)[1].strip()
            if first and first != "|":
                current["run"] = first + "\n"
                index += 1
                continue
            body = []
            index += 1
            while index < len(lines):
                body_line = lines[index]
                if body_line.strip() and not body_line.startswith("          "):
                    break
                body.append(body_line[10:] if len(body_line) >= 10 else "")
                index += 1
            while body and not body[-1].strip():
                body.pop()
            current["run"] = "\n".join(body) + "\n"
            continue

        if re.match(r"^        env:$", line):
            index += 1
            while index < len(lines):
                env_line = lines[index]
                env_match = re.match(r"^          ([A-Za-z_][A-Za-z0-9_]*): (.*)$", env_line)
                if not env_match:
                    break
                current["env"][env_match.group(1)] = env_match.group(2).strip()
                index += 1
            continue

        if re.match(r"^      - ", line) and current is not None:
            steps.append(current)
            current = None
            continue
        if re.match(r"^  [A-Za-z0-9_-]+:", line) and current is not None:
            steps.append(current)
            current = None
            continue
        index += 1

    if current is not None:
        steps.append(current)
    return steps


def job_gates(workflow_path: pathlib.Path) -> dict:
    """Each job's own `if:`, which the runner evaluates before any step of it.

    A step's `if:` is not the whole gate: `build-assets` and `publish` are gated
    on the release decision as *jobs*, and a rehearsal that ran their steps
    anyway would build and publish on every push that merely verified a release -
    proving a lane nobody has. The gate is read here so the rehearsal applies it
    the way the runner does.
    """
    lines = workflow_path.read_text(encoding="utf-8").splitlines()
    gates: dict = {}
    job = ""
    for line in lines:
        match = re.match(r"^  ([A-Za-z0-9_-]+):[ \t]*$", line)
        if match:
            job = match.group(1)
            continue
        gate = re.match(r"^    if: (.+)$", line)
        if gate and job:
            gates.setdefault(job, gate.group(1).strip())
    return gates


def is_publish_step(step: dict) -> bool:
    body = step.get("run", "")
    if not body.strip():
        return False
    return any(re.search(pattern, body) for pattern in PUBLISH_STEP_PATTERNS)


def substitute(text: str, context: dict) -> str:
    """Resolve the expressions a runner resolves before the shell sees them."""

    def replace(match: re.Match[str]) -> str:
        expression = match.group(1).strip()
        if expression in STUB_SUBSTITUTIONS:
            return STUB_SUBSTITUTIONS[expression]
        if expression in context:
            return str(context[expression])
        return f"__UNRESOLVED__{expression}"

    return re.sub(r"\$\{\{\s*(.+?)\s*\}\}", replace, text)


def evaluate_if(expression: str, context: dict) -> bool:
    """Evaluate the `if:` forms the lanes use; refuse anything else."""
    if not expression:
        return True
    resolved = substitute(expression, context).strip()
    # A workflow `if:` may be bare (`steps.release.outputs.release_created ==
    # 'true'`) or wrapped in `${{ }}`. Both name the same value, so resolve the
    # bare form here; longest key first so one key cannot shadow another.
    for key in sorted(context, key=len, reverse=True):
        resolved = resolved.replace(key, str(context[key]))
    clauses = [clause.strip() for clause in resolved.split("&&")]
    result = True
    for clause in clauses:
        match = re.match(r"^(.*?)\s*==\s*'([^']*)'$", clause)
        if match:
            result = result and (match.group(1).strip() == match.group(2))
            continue
        match = re.match(r"^(.*?)\s*!=\s*'([^']*)'$", clause)
        if match:
            result = result and (match.group(1).strip() != match.group(2))
            continue
        raise SystemExit(
            f"release-rehearsal: FAIL (cannot evaluate if: {expression!r}; a condition this program "
            "cannot evaluate must fail rather than be assumed true)"
        )
    return result


def render(value, context: dict):
    """The case data with the version facts this run knows substituted in.

    A case that models a push *after* a stable release cannot carry the version
    as a literal without going stale the next time the release line moves, so it
    says `{manifest_version}` and the run fills it in - from the case's own
    declaration when it rewrites the manifest itself, and from the channel's
    manifest otherwise.
    """
    if isinstance(value, str):
        for key, replacement in context.items():
            value = value.replace("{" + key + "}", replacement)
        return value
    if isinstance(value, list):
        return [render(item, context) for item in value]
    if isinstance(value, dict):
        return {key: render(item, context) for key, item in value.items()}
    return value


def sha256(path: pathlib.Path) -> str:
    import hashlib

    return hashlib.sha256(path.read_bytes()).hexdigest()


def build_fixture_dist(dist: pathlib.Path, python_version: str) -> list[str]:
    """The seven-asset release set, at the names the build produces."""
    dist.mkdir(parents=True, exist_ok=True)
    names = [
        f"theory-cloud-apptheory-{python_version}.tgz",
        f"theory-cloud-apptheory-cdk-{python_version}.tgz",
        f"apptheory-{python_version}.tar.gz",
        f"apptheory-cdk-{python_version}.tar.gz",
        f"apptheory-{python_version}-py3-none-any.whl",
        f"apptheory_cdk-{python_version}-py3-none-any.whl",
    ]
    for name in names:
        (dist / name).write_text(f"rehearsal fixture: {name}\n", encoding="utf-8")
    (dist / "RELEASE_NOTES.md").write_text("rehearsal notes\n", encoding="utf-8")
    # The checksum file is generated from the fixture assets, exactly as the
    # build script generates it, so a byte comparison downstream is meaningful.
    listing = sorted(path.name for path in dist.iterdir() if path.name not in {"SHA256SUMS.txt", "RELEASE_NOTES.md"})
    lines = [f"{sha256(dist / name)}  {name}" for name in listing]
    (dist / "SHA256SUMS.txt").write_text("\n".join(lines) + "\n", encoding="utf-8")
    return sorted(listing + ["SHA256SUMS.txt"])


def make_commit(
    repo: pathlib.Path,
    tree_commit: str,
    role: str,
    rewrites: dict[str, str] | None,
    holder: pathlib.Path,
    parent: str | None = None,
) -> str:
    """A commit with the release tree's content and its own identity.

    ``parent`` is where the commit sits on the branch, and it is what makes
    ancestry meaningful here: a release merge is a commit the release-please
    branch produced, so a later run's commit descends from it, and the lane can
    prove the release's commit is on the branch's history. The default - the tree
    under test's own parent - is the one commit that is *not* on it, which is the
    ``foreign`` commit: a commit from somewhere else, whose only property is that
    this branch never produced it.

    A release pull request's merge commit carries the content Release Please
    versioned, and its identity is not the head any later run stands at. This
    builds exactly that: the same tree, a different commit - and, when asked, a
    tree whose `VERSION` (or any other file named in ``rewrites``) records
    something else.

    ``rewrites`` is what makes a *promotion push* expressible: the push that
    merges `premain` into `main` carries premain's tree, so its `VERSION` records
    the candidate and the stable manifest still records the last released
    version, while its workflow and scripts are this repository's. Two files, one
    commit, and the state run 49639519102 failed in.
    """
    tree = git(repo, "rev-parse", f"{tree_commit}^{{tree}}")
    if parent is None:
        parent = git(repo, "rev-parse", f"{tree_commit}^")
    if rewrites:
        index_file = holder / f"index-{role}"
        if index_file.exists():
            index_file.unlink()
        env = dict(os.environ)
        env["GIT_INDEX_FILE"] = str(index_file)
        git(repo, "read-tree", tree, env=env)
        for name, content in rewrites.items():
            blob = git(repo, "hash-object", "-w", "--stdin", stdin=content)
            git(repo, "update-index", "--add", "--cacheinfo", f"100644,{blob},{name}", env=env)
        tree = git(repo, "write-tree", env=env)
        index_file.unlink()
    commit = git(
        repo,
        "-c",
        "user.name=Release Rehearsal",
        "-c",
        "user.email=release-rehearsal@example.invalid",
        "commit-tree",
        tree,
        "-p",
        parent,
        "-m",
        f"fix(rehearsal): the recorded release merge ({role})",
    )
    git(repo, "update-ref", f"refs/heads/rehearsal/{role}", commit)
    return commit


def read_env_file(path: pathlib.Path) -> dict:
    values = {}
    if not path.exists():
        return values
    for line in path.read_text(encoding="utf-8").splitlines():
        if not line.strip() or "=" not in line:
            continue
        key, value = line.split("=", 1)
        values[key.strip()] = value
    return values


def apply_release_please(state: dict, tag: str, version: str) -> bool:
    """Release Please's re-creation, as the stub applies it.

    It acts only when the recovery has left a merged release pull request labelled
    `autorelease: pending` and no release exists for the version - exactly the
    condition release-please acts on - and it binds the release to that pull
    request's merge commit, which is what `buildRelease` and `createRelease` do.
    """
    if tag in state.get("releases", {}):
        return False
    for pull in state.get("pull_requests", []):
        if "autorelease: pending" not in pull.get("labels", []):
            continue
        merge = pull.get("mergeCommit") or {}
        oid = merge.get("oid", "") if isinstance(merge, dict) else str(merge)
        if not oid:
            continue
        state.setdefault("releases", {})[tag] = {
            "tagName": tag,
            "isDraft": True,
            "isPrerelease": "-rc" in tag,
            "targetCommitish": oid,
            "url": f"https://example.invalid/{tag}",
            "assets": {},
        }
        state.setdefault("history", []).append(
            {"op": "release-please-create", "tag": tag, "target": oid, "version": version}
        )
        return True
    return False


def check_pulls_pages(case: dict, final_state: dict, output_text: str) -> bool:
    """Assert the pages the lane walked, from the stub's own record of them.

    `expect_pulls_last_page` is the highest page of the closed pull request list the
    stub was asked for: the fact that the lane followed the list rather than calling
    one page the list. `expect_pages_said` is the page count the lane printed in its
    refusal: the count travels out of the reader that walked the list, and a
    refusal that printed 0 was one whose count was lost in a subshell (THE-3899).
    """
    wanted_last = case.get("expect_pulls_last_page")
    if wanted_last:
        walked = [
            entry.get("page")
            for entry in final_state.get("lookups", [])
            if entry.get("op") in ("api-pulls", "api-pulls-non-json")
        ]
        if not walked:
            fail(
                f"[{case['name']}] the lane read no page of the closed pull request list; this case exists "
                f"because the pull request it needs is past page 1 of that list"
            )
            return False
        if max(walked) != wanted_last:
            fail(
                f"[{case['name']}] the stub was asked for pages {sorted(set(walked))} of the closed pull request "
                f"list and this case requires the last page read to be page {wanted_last}"
            )
            return False
    wanted_said = case.get("expect_pages_said")
    if wanted_said is not None and f"across {wanted_said} page(s)" not in output_text:
        fail(
            f"[{case['name']}] the refusal does not state that it read across {wanted_said} page(s) of closed "
            f"pull requests; the count is a fact about the read and a refusal that prints 0 or nothing hides "
            f"how much list the lane walked"
        )
        return False
    return True


def run_case(case: dict, args, repo_root: pathlib.Path, workflow_rel: str, tree_commit: str, version: str, tag: str) -> bool:
    """Run one case end to end. Returns True when the case behaved as declared."""
    # The version this case acts at, and its tag. It is the channel manifest's
    # version by default - what the lane itself acts on - and a case may name it,
    # because a promotion push carries a manifest and a VERSION that disagree and
    # the case has to be able to say which is which.
    case_version = case.get("manifest_version") or version
    case_tag = f"v{case_version}"
    holder = pathlib.Path(tempfile.mkdtemp(prefix=f"release-rehearsal-{case['name']}."))
    try:
        # A checkout of the tree under test: its workflow, its scripts, its
        # version. Nothing is taken from the working tree, so rehearsing an old
        # commit rehearses that commit's lane rather than today's.
        definition_tree = holder / "tree"
        subprocess.run(
            ["git", "clone", "--quiet", "--no-hardlinks", "--shared", str(repo_root), str(definition_tree)],
            check=True,
        )
        subprocess.run(
            ["git", "-C", str(definition_tree), "checkout", "--quiet", "--detach", tree_commit], check=True
        )

        # The commits this case needs, built the way a release train builds them:
        # as a chain on the release-please branch. A release merge is a commit the
        # branch produced, and a later run's commit descends from it - which is
        # what makes "the release's commit is on the branch's history" a fact here
        # exactly as it is in production. `foreign` is the one commit that is not
        # on the branch: it keeps the tree under test's own parent, so no
        # ancestor walk from the branch head can reach it.
        #
        # The chain, in train order: a previous release (`previous-release`), this
        # release's merge (`recorded`), a commit whose tree records another
        # version (`other-version`), and then the commit this run stands at. A
        # case may rewrite any role's tree, and a promotion push rewrites the run
        # commit - `VERSION` and the manifest are the ones the promotion carried,
        # and everything else is this tree's.
        case_facts = {"manifest_version": case_version}
        declared = render(case.get("commits") or {}, case_facts)
        on_branch: list[tuple[str, dict | None, bool]] = [
            # (role, its default tree, whether every case needs it)
            ("previous-release", None, False),
            ("recorded", None, True),
            # A commit after the release merge that carries the release tree's own
            # content, so its `VERSION` is this release's while no merged pull
            # request was merged there. It exists only for a case that declares it,
            # and it is what makes "on the branch, records the version, and is not
            # the recorded merge" expressible.
            ("post-release", None, False),
            ("other-version", {"VERSION": f"{version}-rehearsal-other\n"}, True),
        ]
        commits = {"foreign": make_commit(definition_tree, tree_commit, "foreign", None, holder)}
        parent = tree_commit
        for role, default_rewrites, always in on_branch:
            if role in declared:
                rewrites = declared[role]
            elif not always:
                continue
            else:
                rewrites = default_rewrites
            commits[role] = make_commit(definition_tree, tree_commit, role, rewrites, holder, parent=parent)
            parent = commits[role]
        # A role a case declares that is not on this chain is a commit from
        # elsewhere: `candidate` is premain's own release merge, published by the
        # other lane, and no `main` proof may ever find it on this branch.
        for role, rewrites in declared.items():
            if role in commits:
                continue
            commits[role] = make_commit(definition_tree, tree_commit, role, rewrites, holder)
        commits["run"] = make_commit(
            definition_tree,
            tree_commit,
            "run",
            render(case["run_tree"], case_facts) if case.get("run_tree") else None,
            holder,
            parent=parent,
        )
        release_commit = commits[case["recorded_merge"]]

        # This run's tree is the one the lane's first job stands on, so a case that
        # models a promotion push stands there too: the manifest the recovery step
        # and the postcondition read, and the `VERSION` a fallback would have read,
        # are the ones that push carried.
        if commits["run"] != tree_commit:
            subprocess.run(
                ["git", "-C", str(definition_tree), "checkout", "--quiet", "--detach", commits["run"]], check=True
            )

        # The release tree: the commit the release is bound to, checked out for the
        # jobs that stand on it. In production `actions/checkout` does this; here it
        # is a clone of the same fixture at the same commit.
        release_tree = holder / "release-tree"
        subprocess.run(
            [
                "git",
                "clone",
                "--quiet",
                "--no-hardlinks",
                "--shared",
                str(definition_tree),
                str(release_tree),
            ],
            check=True,
        )
        subprocess.run(
            ["git", "-C", str(release_tree), "checkout", "--quiet", "--detach", release_commit], check=True
        )

        workflow_path = definition_tree / workflow_rel
        if not workflow_path.is_file():
            fail(f"{workflow_rel} is not in {tree_commit}")
            return False

        state_path = holder / "gh-state.json"
        if case.get("state"):
            declared = render(case["state"], case_facts)
            state = {"releases": {}, "pull_requests": [], "history": []}
            for release in declared.get("releases", []):
                state["releases"][release["tag"]] = {
                    "tagName": release["tag"],
                    "isDraft": bool(release.get("draft")),
                    "isPrerelease": "-" in release["tag"],
                    "targetCommitish": commits[release["at"]],
                    "url": f"https://example.invalid/{release['tag']}",
                    "assets": {},
                }
            for pull in declared.get("pull_requests", []):
                merge = pull.get("mergeCommit")
                state["pull_requests"].append(
                    {
                        "number": pull["number"],
                        "title": pull["title"],
                        "state": pull["state"],
                        "baseRefName": pull["base"],
                        "labels": list(pull.get("labels", [])),
                        "mergeCommit": {"oid": commits[merge]} if merge else None,
                    }
                )
            # The closed list is sorted by update time, newest first, so a pull
            # request that lands past the first page is one that `pad_pull_requests`
            # others were updated after. These are those others - merged pull
            # requests on the lane's base carrying no release-please label, which is
            # what a closed list is mostly made of - and they come first for the same
            # reason. A case that names none is a single-page list.
            padding = int(case.get("pad_pull_requests") or 0)
            lane_base = "premain" if args.channel == "prerelease" else "main"
            state["pull_requests"][:0] = [
                {
                    "number": 9000 + index,
                    "title": f"fix(runtime): a change merged after the release ({index})",
                    "state": "MERGED",
                    "baseRefName": lane_base,
                    "labels": [],
                    "mergeCommit": None,
                }
                for index in range(padding)
            ]
        else:
            pr_number = 1422
            label = case["pr_label"]
            state = {
                "releases": {},
                "pull_requests": [
                    {
                        "number": pr_number,
                        "title": f"fix({'premain' if args.channel == 'prerelease' else 'main'}): release {case_tag[1:]}",
                        "state": "MERGED",
                        "baseRefName": "premain" if args.channel == "prerelease" else "main",
                        "labels": [label],
                        "mergeCommit": {"oid": release_commit},
                    }
                ],
                "history": [],
            }
            if case["release_present"]:
                target = commits[case["draft_target"]]
                state["releases"][case_tag] = {
                    "tagName": case_tag,
                    "isDraft": True,
                    "isPrerelease": "-rc" in case_tag,
                    "targetCommitish": target,
                    "url": f"https://example.invalid/{case_tag}",
                    "assets": {},
                }
        if case.get("pulls_non_json_page"):
            # Handed to the stub: this page of the closed pull request list is
            # answered by a body that is not the array - a 200 with an
            # intermediary's error page, which is what `gh api` prints and exits 0
            # on, so the exit code says nothing about the body.
            state["pulls_non_json_page"] = case["pulls_non_json_page"]
        state_path.write_text(json.dumps(state, indent=2), encoding="utf-8")

        # A sandboxed origin. The lane's module-tag step PUSHES refs to `origin`,
        # so an origin that pointed at the real repository would create real tags
        # from a pull request. The fixture gets its own bare remote and nothing
        # else: the rehearsal can then exercise tag creation honestly and cannot
        # reach the host's repository.
        origin = holder / "origin.git"
        subprocess.run(["git", "init", "--quiet", "--bare", str(origin)], check=True)
        for tree in (definition_tree, release_tree):
            subprocess.run(["git", "-C", str(tree), "remote", "set-url", "origin", str(origin)], check=True)
            # The branch head this run stands at: a case's `run` commit is a
            # descendant of every release merge it proves, so `origin/main` (and
            # `origin/premain`) is the commit the lane's history proofs walk from.
            for ref in ("refs/heads/main", "refs/heads/premain"):
                subprocess.run(
                    ["git", "-C", str(tree), "push", "--quiet", "--force", "origin", f"{commits['run']}:{ref}"],
                    check=False,
                )
            subprocess.run(["git", "-C", str(tree), "fetch", "--quiet", "--tags", "origin"], check=False)
            # The clone carries the repository's real tags, including the tag this
            # rehearsal is about to create. A tag the lane creates must be fresh
            # here, or the create-only check correctly refuses it as a moved ref.
            existing_tags = subprocess.run(
                ["git", "-C", str(tree), "tag", "-l"], capture_output=True, text=True
            ).stdout.split()
            if existing_tags:
                subprocess.run(["git", "-C", str(tree), "tag", "-d", *existing_tags], capture_output=True, check=False)

        # The live state after run 49601923592: the release is a draft with no
        # assets, and both Go module tags already exist at the release commit. The
        # run must keep them - creating, or worse moving, one is the failure this
        # case exists to catch - so they are placed here, before any step runs.
        module_tag_refs = (f"refs/tags/{tag}", f"refs/tags/cdk-go/apptheorycdk/{tag}")
        if case.get("module_tags_present"):
            for ref in module_tag_refs:
                subprocess.run(
                    ["git", "-C", str(release_tree), "push", "--quiet", str(origin), f"{release_commit}:{ref}"],
                    check=True,
                )

        def remote_module_tags() -> dict:
            listing = subprocess.run(
                ["git", "ls-remote", "--tags", str(origin)], capture_output=True, text=True, check=True
            ).stdout.splitlines()
            tags = {}
            for line in listing:
                if not line.strip() or line.endswith("^{}"):
                    continue
                sha, ref = line.split()
                tags[ref] = sha
            return {ref: tags[ref] for ref in module_tag_refs if ref in tags}

        remote_tags_before = remote_module_tags()

        stub_dir = holder / "bin"
        stub_dir.mkdir()
        stub = stub_dir / "gh"
        shutil.copy2(repo_root / "scripts/fixtures/release-rehearsal/stub-gh", stub)
        stub.chmod(0o755)
        stub_go = stub_dir / "go"
        shutil.copy2(repo_root / "scripts/fixtures/release-rehearsal/stub-go", stub_go)
        stub_go.chmod(0o755)

        # `tag_name` is Release Please's output and exists only when it created a
        # release: a case that models a push which created nothing hands the lane
        # the empty string GitHub hands it, which is the whole point of these
        # cases - the lane must then act on its own manifest, never on `VERSION`.
        tag_name = case.get("tag_name", case_tag)
        # Release Please reports a created release and its tag together, so a case
        # that hands the lane a tag is a case in which Release Please created the
        # release - which is the fact that decides whether this push's own commit
        # is the release's commit.
        release_created = case.get("release_created", "true" if tag_name else "false")
        event_name = case.get("event", "push")
        context = {
            "steps.release.outputs.tag_name": tag_name,
            "steps.release.outputs.release_created": release_created,
            "steps.release.outputs.version": case_version,
            "needs.release-please.outputs.tag_name": tag_name,
            "needs.release-please.outputs.tag": tag_name,
            "needs.release-please.outputs.release_created": release_created,
            "needs.release-please.outputs.version": case_version,
            "github.repository": "theory-cloud/AppTheory",
            "github.sha": commits["run"],
            "github.ref": f"refs/heads/{'premain' if args.channel == 'prerelease' else 'main'}",
            "github.event_name": event_name,
        }

        all_steps = parse_steps(workflow_path)
        gates = job_gates(workflow_path)
        steps = [step for step in all_steps if is_publish_step(step)]
        if not steps:
            fail(f"no publish step found in {workflow_rel} at {tree_commit}; the rehearsal would prove nothing")
            return False

        # The lane must actually publish through the small script: a rehearsal
        # that ran only postconditions would pass while nothing filled the draft.
        publishes = [
            step
            for step in steps
            if re.search(r"publish-draft-release-assets\.sh|publish-release-assets\.sh|publish-go-module-tags\.sh", step.get("run", ""))
        ]
        if not publishes:
            fail(f"{workflow_rel} at {tree_commit} has no step that publishes; nothing would be filled")

        note(f"[{case['name']}] {len(steps)} publish step(s) from {workflow_rel} at {tree_commit}")
        note(f"[{case['name']}] {case['what']}")

        # The toolchain each step runs as, resolved the way the runner resolves it:
        # the last actions/setup-go before the step in the same job, or the hosted
        # runner's default when the job never installed one. A job that runs `go`
        # without installing it therefore meets the stub at 1.26.11 - the version
        # the live probe ran as - instead of at the repository's pin.
        installed: dict = {}
        for step in all_steps:
            job_name = step.get("job", "")
            if "actions/setup-go@" in step.get("uses", ""):
                installed[job_name] = step.get("with", {}).get("go-version", "") or RUNNER_DEFAULT_GO
            step["toolchain"] = installed.get(job_name, RUNNER_DEFAULT_GO)
            step["setup_go"] = job_name in installed

        python_version = re.sub(r"-rc$", "-rc.0", case_version).replace("-rc.", "rc").replace("-", "")
        dist = release_tree / "dist"
        dist_names: list[str] = []
        dist_ready = False

        runner_env = {
            "PATH": f"{stub_dir}:{os.environ.get('PATH', '')}",
            "HOME": str(holder / "home"),
            "GITHUB_ACTIONS": "true",
            "GITHUB_REPOSITORY": "theory-cloud/AppTheory",
            "GITHUB_SHA": commits["run"],
            "GITHUB_REF": context["github.ref"],
            # The event the runner reports. A recovery is a `workflow_dispatch`:
            # it stands at a branch head that has moved past the release merge,
            # and that is the state `v7.10.0-rc` was stranded in.
            "GITHUB_EVENT_NAME": event_name,
            "GITHUB_RUN_ID": "1000",
            "GITHUB_RUN_ATTEMPT": "1",
            "RUNNER_TEMP": str(holder / "runner-temp"),
            "STUB_GH_STATE": str(state_path),
            "GH_BIN": str(stub),
            # The module-tag step proves resolution through the Go proxy, which a
            # pull request cannot reach. The stub answers the one command that step
            # issues, with the commit this run pushed into the sandboxed origin.
            "STUB_GO_COMMIT": release_commit,
            # The toolchain in effect (per step, below) and the release tree whose
            # go.mod is the module floor the proxy would serve.
            "STUB_GO_TOOLCHAIN": RUNNER_DEFAULT_GO,
            "STUB_GO_MODULE_TREE": str(release_tree),
            "GO_MODULE_PROBE_ATTEMPTS": "1",
            "GO_MODULE_PROBE_DELAY_SECONDS": "0",
            # The transient retry is a production behaviour, not a wait to sit
            # through: the delay is zero here and the retries still happen.
            "GH_RETRY_DELAY_SECONDS": "0",
            "TZ": "UTC",
        }
        (holder / "home").mkdir()
        (holder / "runner-temp").mkdir()
        context["github.workspace"] = str(release_tree)

        failed_step = ""
        failure_text = ""
        ran = 0
        transcript: list[tuple[str, str]] = []
        for step in steps:
            job = step.get("job", "")
            workspace = release_tree if job in RELEASE_TREE_JOBS else definition_tree
            # The asset artifact: the build job uploads it and the publish job
            # downloads it, which the runner moves between jobs. Here it is built
            # once, when the first step of a release-tree job that consumes it runs.
            if job == "publish" and not dist_ready:
                dist_names = build_fixture_dist(dist, python_version)
                dist_ready = True

            if not evaluate_if(gates.get(job, ""), context):
                note(f"[{case['name']}] skip {step['name']!r} (its job's if: is false)")
                continue
            if not evaluate_if(step.get("if", ""), context):
                note(f"[{case['name']}] skip {step['name']!r} (its if: is false)")
                continue

            step_env = dict(runner_env)
            step_env["GITHUB_WORKSPACE"] = str(workspace)
            step_env["GITHUB_JOB"] = job
            # What this job installed before this step; the stub refuses a module
            # that needs a newer Go, exactly as `go` refuses it under GOTOOLCHAIN=local.
            step_env["STUB_GO_TOOLCHAIN"] = step.get("toolchain", RUNNER_DEFAULT_GO)
            summary = holder / f"summary-{ran}"
            env_file = holder / f"env-{ran}"
            output_file = holder / f"output-{ran}"
            for path in (summary, env_file, output_file):
                path.write_text("", encoding="utf-8")
            step_env["GITHUB_STEP_SUMMARY"] = str(summary)
            step_env["GITHUB_ENV"] = str(env_file)
            step_env["GITHUB_OUTPUT"] = str(output_file)
            for key, value in step.get("env", {}).items():
                step_env[key] = substitute(value, context)

            script = substitute(step["run"], context)
            if "__UNRESOLVED__" in script:
                fail(f"step {step['name']!r} uses an expression the rehearsal cannot resolve: {script}")
                continue

            note(f"[{case['name']}] run  {step['name']!r}")
            completed = subprocess.run(
                ["bash", "--noprofile", "--norc", "-eo", "pipefail", "-c", script],
                cwd=str(workspace),
                env=step_env,
                capture_output=True,
                text=True,
            )
            ran += 1
            transcript.append(
                (
                    step["name"],
                    "\n".join(part for part in (completed.stdout, completed.stderr) if part).strip(),
                )
            )

            # The runner applies what a step wrote to GITHUB_ENV and GITHUB_OUTPUT
            # before the next step starts. So does this.
            runner_env.update(read_env_file(env_file))
            for key, value in read_env_file(output_file).items():
                context[f"steps.{step.get('id')}.outputs.{key}"] = value
                if step.get("id") in {"release", "name_release"}:
                    context[f"needs.release-please.outputs.{key}"] = value

            # Release Please is an action, not a `run:` block, so its effect is
            # applied where the runner would apply it: after the steps that precede
            # it, on the state they leave.
            current_state = json.loads(state_path.read_text(encoding="utf-8"))
            if apply_release_please(current_state, case_tag, case_version):
                state_path.write_text(json.dumps(current_state, indent=2), encoding="utf-8")
                # The action names both outputs at once, because a lane that is told
                # it created a release and handed no tag would have to guess one.
                context["steps.release.outputs.release_created"] = "true"
                context["needs.release-please.outputs.release_created"] = "true"
                context["steps.release.outputs.tag_name"] = case_tag
                context["needs.release-please.outputs.tag_name"] = case_tag
                note(f"[{case['name']}] release-please re-created {case_tag} at the recorded merge commit")

            if completed.returncode != 0:
                failed_step = step["name"]
                combined = "\n".join(part for part in (completed.stdout, completed.stderr) if part).strip()
                failure_text = combined
                tail = "\n".join(combined.splitlines()[-12:]) if combined else "<no output>"
                # Name the cause when it is the one that broke every release: a
                # step that runs a script reading GitHub state without a token.
                if "requires go >=" in combined:
                    # The live failure of run 49601923592, named as the cause rather
                    # than left as a probe that "did not resolve".
                    provenance = (
                        f"the {step.get('job')} job declares no actions/setup-go before it, so it ran at the "
                        "hosted runner's default"
                        if not step.get("setup_go")
                        else f"the {step.get('job')} job declares actions/setup-go {step.get('toolchain')}, which "
                        "is older than the module's floor"
                    )
                    fail(
                        f"[{case['name']}] step {step['name']!r} ran go as {step.get('toolchain')} and the module "
                        f"refused it: {provenance}. The probe resolves only on the repository's pinned toolchain, "
                        f"which is what the workflow must install before this job runs go.\n{tail}"
                    )
                elif "set the GH_TOKEN environment variable" in combined:
                    fail(
                        f"[{case['name']}] step {step['name']!r} failed (exit {completed.returncode}) because it runs a "
                        "script that reads release state with no GH_TOKEN; the workflow must declare "
                        f"GH_TOKEN for this step.\n{tail}"
                    )
                else:
                    note(f"[{case['name']}] step {step['name']!r} exited {completed.returncode}")
                break

        final_state = json.loads(state_path.read_text(encoding="utf-8"))
        final = final_state.get("releases", {}).get(case_tag)
        label_edits = [entry for entry in final_state.get("history", []) if entry.get("op") == "pr-edit"]
        said = "\n".join(output for _, output in transcript)

        if case["expect"] == "fail":
            if not failed_step:
                fail(
                    f"[{case['name']}] the lane published this case, and it must have refused it; "
                    f"{case['what']}"
                )
                return False
            if case["needle"] not in failure_text:
                fail(
                    f"[{case['name']}] step {failed_step!r} failed without the refusal that names the fault "
                    f"({case['needle']!r}):\n{failure_text[-800:]}"
                )
                return False
            if not check_pulls_pages(case, final_state, failure_text):
                return False
            if bool(label_edits) != case.get("expect_label_reset", False):
                fail(
                    f"[{case['name']}] the label was "
                    f"{'reset' if label_edits else 'left alone'} and this case requires it to be "
                    f"{'reset' if case['expect_label_reset'] else 'left alone'}"
                )
                return False
            # A refused case must have published nothing. The stub only records the
            # writes it makes, so the assertion is over them: a case handed a
            # published release (the promotion push's own state) is not a case that
            # published one. A label reset the case asked for is not a publication -
            # it is the recovery step doing the one thing it does before Release
            # Please re-creates a release.
            allowed_ops = {"release-please-create"}
            if case.get("expect_label_reset"):
                allowed_ops.add("pr-edit")
            if writes := [entry for entry in final_state.get("history", []) if entry.get("op") not in allowed_ops]:
                fail(f"[{case['name']}] a refused case wrote {writes}; it must publish nothing")
                return False
            note(f"[{case['name']}] PASS (refused by name at {failed_step!r}, which is what this case exists to prove)")
            return True

        if failed_step:
            fail(f"[{case['name']}] step {failed_step!r} failed:\n{failure_text[-1500:]}")
            return False

        # A push that created no release publishes nothing, and that is a property
        # of what it did *not* do. It is asserted from the stub's own records: the
        # release it named is unchanged at its own recorded commit, nothing was
        # created or written, and no other version was named for an action.
        if case.get("expect_no_publish"):
            action = case.get("expect_action", "verify")
            wanted = f"release-publish: {case_tag} -> {action}"
            if wanted not in said:
                fail(
                    f"[{case['name']}] the lane never named {case_tag} as {action}; a push that creates nothing has to "
                    f"account for the version its manifest records, by name:\n{said[-1200:]}"
                )
                return False
            forbidden = case.get("forbidden_tag")
            if forbidden and f"release-publish: {forbidden} ->" in said:
                fail(
                    f"[{case['name']}] the lane named {forbidden} for an action. On a promotion push that version is "
                    "the other lane's release, its release pull request is on the other base, and naming it is "
                    "exactly how run 49639519102 failed"
                )
                return False
            writes = [entry for entry in final_state.get("history", []) if entry.get("op") != "release-please-create"]
            if writes:
                fail(f"[{case['name']}] a push that created no release wrote {writes}; nothing here fills or publishes")
                return False
            if final is None:
                fail(f"[{case['name']}] no release {case_tag} exists, so there was nothing for this push to verify")
                return False
            if final.get("isDraft") is not False:
                fail(f"[{case['name']}] {case_tag} is a draft and this push published nothing")
                return False
            expected_target = commits[case["expect_published_at"]]
            if final.get("targetCommitish") != expected_target:
                fail(
                    f"[{case['name']}] {case_tag} sits at {final.get('targetCommitish')}, not at its own recorded "
                    f"merge {expected_target}; a push that publishes nothing moves nothing"
                )
                return False
            if final.get("assets"):
                fail(f"[{case['name']}] {case_tag} gained assets {sorted(final['assets'])}; this push publishes nothing")
                return False
            if action == "verify" and "release-published-tag: PASS" not in said:
                fail(
                    f"[{case['name']}] the lane named {case_tag} as verify without the published-tag proof's PASS; a "
                    "naming that proves nothing is not a verification"
                )
                return False
            note(
                f"[{case['name']}] PASS (named {case_tag} -> {action} and published nothing: no version was created, "
                f"uploaded, published or dispatched, and {case_tag} is unchanged at its recorded merge)"
            )
            return True

        # The end state, read from the stub's own records rather than assumed.
        if final is None:
            fail(f"[{case['name']}] the rehearsal ran {ran} step(s) but no release {case_tag} exists")
            return False
        if final.get("isDraft") is not False:
            fail(
                f"[{case['name']}] the rehearsal ran {ran} step(s) but {case_tag} is still a draft; the lane did not publish"
            )
            return False
        resolved_target = final.get("targetCommitish")
        if resolved_target != release_commit:
            fail(
                f"[{case['name']}] {case_tag} is published at {resolved_target}, not at the release's commit {release_commit}"
            )
            return False
        if case.get("expect_label_reset", False) and not label_edits:
            fail(
                f"[{case['name']}] the recovery step never reset the merged release pull request's label, so Release "
                "Please would not create the release this case models"
            )
            return False
        if not case.get("expect_label_reset", False) and label_edits:
            fail(f"[{case['name']}] the recovery step edited a label although the release already existed")
            return False
        if case.get("expect_release_commit_differs_from_run", False) and release_commit == commits["run"]:
            fail(f"[{case['name']}] the release's commit is this run's commit; this case proves nothing about a moved head")
            return False
        forbidden = case.get("forbidden_tag")
        if forbidden and f"release-publish: {forbidden} ->" in said:
            fail(
                f"[{case['name']}] the lane named {forbidden} for an action; on a promotion push that version is the "
                "other lane's release, and naming it is how run 49639519102 failed"
            )
            return False
        carried = sorted(final.get("assets", {}).keys())
        if carried != dist_names:
            fail(f"[{case['name']}] the published release carries {carried}, not the rehearsed build {dist_names}")
            return False

        kept_tags = ""
        if case.get("module_tags_present"):
            # The live state: the previous run created both module tags at the
            # release commit. Re-creating one is impossible and moving one is
            # forbidden, so the lane has to keep what it finds - and say so.
            if "go-module-tags: CREATE" in said:
                fail(
                    f"[{case['name']}] the run created a module tag although both already existed at "
                    f"{release_commit}; a tag an earlier run created at this commit must be kept, never re-created"
                )
                return False
            if said.count("go-module-tags: KEEP") < len(module_tag_refs):
                fail(
                    f"[{case['name']}] the run did not report both module tags as already at {release_commit}; this "
                    "case exists because they are there, and the lane must verify them rather than assume them"
                )
                return False
            remote_tags_after = remote_module_tags()
            if remote_tags_after != remote_tags_before:
                fail(
                    f"[{case['name']}] the sandboxed origin's module tags moved from {remote_tags_before} to "
                    f"{remote_tags_after}; the refs the live run created are immutable"
                )
                return False
            kept_tags = ", both module tags kept at the release commit"

        # The search index is the read that refused attempt 1 of run 49819372796.
        # No passing case may consult it: the lane holds the facts it needs - the
        # draft's own target, the version its tree records, and the pull requests
        # the REST pulls list answers.
        search_lookups = [entry for entry in final_state.get("lookups", []) if entry.get("op") == "pr-list"]
        if search_lookups:
            fail(
                f"[{case['name']}] the lane read the pull request search index {search_lookups}; a lookup that is "
                "eventually consistent must never decide whether a release publishes, and this rehearsal's stub "
                "answers it the way it answered at 14:27:28Z on 2026-12-16: nothing"
            )
            return False

        if not check_pulls_pages(case, final_state, said):
            return False

        note(
            f"[{case['name']}] PASS ({case_tag} published at {release_commit} from {ran} of {len(steps)} publish step(s), "
            f"{len(carried)} assets byte for byte"
            + (", label reset before Release Please re-created it" if label_edits else "")
            + kept_tags
            + ")"
        )
        return True
    finally:
        if args.keep:
            print(f"release-rehearsal: fixture kept at {holder}")
        else:
            shutil.rmtree(holder, ignore_errors=True)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--tree", default="HEAD", help="the commit whose lane to rehearse (default HEAD)")
    parser.add_argument("--channel", default="prerelease", choices=["prerelease", "stable"])
    parser.add_argument("--workflow", default="", help="workflow path inside the tree (default per channel)")
    parser.add_argument(
        "--case",
        default="all",
        help="the case to run (default all): " + ", ".join(case["name"] for case in CASES),
    )
    parser.add_argument("--list", action="store_true", help="list the cases and exit")
    parser.add_argument("--keep", action="store_true", help="keep the fixture directories")
    args = parser.parse_args()

    if args.list:
        for case in CASES:
            print(f"{case['name']} [{case.get('channel', 'both')}]: {case['what']}")
        return 0

    # A case models one lane's push or both lanes' shape. The ones that model a
    # channel's own state name it, so `--channel stable` never rehearses the
    # prerelease lane's promotion push against the stable workflow, which would
    # report a defect in the case rather than in the lane.
    eligible = [case for case in CASES if case.get("channel", "both") in ("both", args.channel)]
    if args.case != "all":
        named = [case for case in CASES if case["name"] == args.case]
        if not named:
            fail(f"{args.case} is not a case; run --list")
            return 1
        if not any(case["name"] == args.case for case in eligible):
            fail(
                f"{args.case} models the {named[0].get('channel', 'both')} lane; "
                f"run it with --channel {named[0].get('channel', 'both')}"
            )
            return 1
    selected = [case for case in eligible if args.case in ("all", case["name"])]
    if not selected:
        fail(f"{args.case} is not a case; run --list")
        return 1

    # .../scripts/fixtures/release-rehearsal/rehearse.py -> the repository root
    repo_root = pathlib.Path(__file__).resolve().parents[3]
    workflow_rel = args.workflow or (
        ".github/workflows/prerelease.yml" if args.channel == "prerelease" else ".github/workflows/release.yml"
    )

    resolved = subprocess.run(
        ["git", "-C", str(repo_root), "rev-parse", f"{args.tree}^{{commit}}"],
        capture_output=True,
        text=True,
    )
    if resolved.returncode != 0:
        fail(f"{args.tree} is not a commit in this repository")
        return 1
    tree_commit = resolved.stdout.strip()

    # The release's version is the one the CHANNEL's release-please manifest
    # records - not VERSION, and not a tag literal. That is the fact the lane
    # itself acts on (the recovery step and the postcondition both read it), so a
    # rehearsal that used anything else would not be rehearsing this lane.
    manifest_name = (
        ".release-please-manifest.premain.json" if args.channel == "prerelease" else ".release-please-manifest.json"
    )
    manifest = subprocess.run(
        ["git", "-C", str(repo_root), "show", f"{tree_commit}:{manifest_name}"],
        capture_output=True,
        text=True,
    )
    if manifest.returncode != 0:
        fail(f"{manifest_name} is not in {tree_commit}")
        return 1
    version = str(json.loads(manifest.stdout).get(".", "")).strip()
    if not version:
        fail(f"{manifest_name} records no version at {tree_commit}")
        return 1
    tag = f"v{version}"

    # A lane can only run where its own release point is: the Go-module tag step
    # reads VERSION from the commit, so on a tree carrying an in-flight RC the
    # stable lane would be asked to tag a version the tree does not claim - which
    # the lane correctly refuses, in production as here. That is a property of
    # which point of the train this tree sits at, not a defect in the lane, so it
    # is reported as a skip and never as a pass.
    tree_version = subprocess.run(
        ["git", "-C", str(repo_root), "show", f"{tree_commit}:VERSION"], capture_output=True, text=True
    ).stdout.splitlines()
    recorded = (tree_version[0].split("#")[0].strip() if tree_version else "")
    if recorded != version:
        print(
            f"release-rehearsal: SKIP ({args.channel} lane not rehearsed: {manifest_name} records "
            f"{version} but this tree records VERSION {recorded}; the lane runs only at its own "
            "release point, and CI rehearses the channel this tree is currently in)"
        )
        return 0

    for case in selected:
        if not run_case(case, args, repo_root, workflow_rel, tree_commit, version, tag):
            failures.append(case["name"])

    if failures:
        return 1

    print(
        f"release-rehearsal: PASS ({len(selected)} case(s) at {tree_commit} for the {args.channel} lane: "
        + ", ".join(case["name"] for case in selected)
        + ")"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
