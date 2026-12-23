---
title: AppTheory cleanup-safety inventory (2026-12-07)
---

# AppTheory cleanup-safety inventory - Factory docs/162 R2

This is the repo-local inventory, classification and correction record for every
executable cleanup path in `theory-cloud/AppTheory`. It exists so Factory R5 can
verify the inventory without re-deriving it, and so nobody mistakes a textual
match, or a `mktemp` call, for an ownership proof.

**Tier.** `tier1_emulation`: source inspection of this tree, the scanner output
below, the guard's own failing-first gate and the targeted suite runs named in
each row. Nothing here is deployed-system proof, and no cloud, deployment,
promotion or live action was taken.

## The scan

Factory's scanner was run from the registered checkout and its JSONL output is
committed beside this document:

```
python3 /Users/theorycloud/AgentSpace/factory/scripts/cleanup_safety.py scan --root "$PWD"
  -> gov-infra/evidence/cleanup-safety/apptheory-cleanup-safety-scan-2026-12-07.jsonl
```

**324 rows across 107 files.** Mechanism mix from the scanner: shell 183,
node 79, python 43, go 36, git 2. The scanner is a lower bound, never a ceiling,
so the classes it does not match textually were checked separately:

| mechanism class | rows in this repo | disposition |
| --- | --- | --- |
| `git rm -f` | 0 | none; `git ls-files`/`grep` sweep over every tracked and untracked file |
| `git stash drop` / `git stash clear` | 0 | none |
| `git reset --hard`, `git clean -ffdx`, forced checkout/restore, `submodule --force` | 2, both in `scripts/publish-release-assets.sh` | corrected (see D1) |
| `find -delete`, `rmdir`, PowerShell `Remove-Item -Recurse` | 0 | none |
| Python `rmtree`/`remove`/`unlink`/`rmdir` and walk loops | 43 | 24 rows corrected (D4-D7), 19 proven owned |
| Go `RemoveAll`/`Remove` and custom loops | 36 | 16 rows corrected (D9, D10), 20 proven owned |
| Node `rm`/`rmSync`/`rimraf`/`unlink`/`rmdir` and custom loops | 79 | 13 rows corrected (D8), 66 proven owned |
| shell `rm -rf`/`rm -f` and variable-path single-file deletion | 183 | 5 rows corrected (D1-D3), 178 proven owned |
| `git` reset/clean/forced checkout | 2 | both corrected (D1) |

## Classification summary

| class | meaning | rows |
| --- | --- | --- |
| `FIX` | a defect: the target could be a caller-controlled or unproven path. Corrected in this change. | 50 |
| `MKT` | owned-safe: a `mktemp`/`mkdtemp` result created and deleted in one scope, never overridden. | 220 |
| `TST` | owned-safe: a test-fixture workspace under that test's own temp root. | 20 |
| `FIXD` | owned-safe: a literal repo-relative path, or a repo path plus a literal name. | 13 |
| `TRC` | owned-safe: a single-file delete of a path this process created (atomic-write temp, lock, log). | 11 |
| `DOC` | not executable cleanup: documentation, a comment, or a `docker` argv string. | 10 |

`MKT`/`TST`/`FIXD`/`TRC` are accepted only with the trace recorded per file
below; docs/162 does not allow a blanket "it is temporary" exemption. A
`mkdtemp` call is not evidence by itself - the *value that reaches the delete*
is - which is why three of the corrected defects were `mkdtemp`-shaped.

## The one path

Three guards, one rule each, in the languages this repo deletes from:

- `scripts/lib/cleanup-safety.sh` - `cleanup_safety_rm_rf`, `cleanup_safety_rm_f`,
  `cleanup_safety_clear_root`, `cleanup_safety_check`, `cleanup_safety_scratch`.
- `scripts/local/cleanup_safety.py` - `remove_tree`, `remove_file`,
  `make_scratch`, `owned_work_root`, `resolve_owned_target`.
- `scripts/lib/cleanup-safety.mjs` - `removeOwnedTree`, `removeOwnedFile`,
  `resolveOwnedTarget`, `ownedRoot`.
- `internal/localrunner/cleanup_ownership.go` - `removeOwnedTree`,
  `ownedTreePath`, and `refuseUnownedRoot`, which also backs `--data-dir`
  validation and the `--scratch` deletes the runner makes.

Each one, before deleting: refuses an empty or relative value instead of
resolving it against the working directory; refuses `~`; refuses a target that is
a symlink; resolves intermediate symlinks and refuses a target that escapes the
owned root; refuses a failed delete instead of swallowing it; and proves both ends
of the pair.

* **Target.** `/`, `$HOME`, the working directory and the checkout are refused as
  targets, together with any target that contains one, and a target that is a git
  checkout.
* **Root.** `/`, `$HOME`, the working directory and the checkout are refused as
  roots, any root that is an *ancestor* of one is refused, and a root that is a
  git checkout or that carries a checkout anywhere beneath it is refused. A
  strict descendant of an owned temporary or cache root (`$HOME/.cache/<tool>`)
  is still a legitimate root, and a root that sits inside the checkout without
  being one is legitimate too - the publisher proves `dist/`, not its workspace.
* **Order.** The root is proved first, so a dangerous root is refused before the
  target is inspected. That makes the target-side checkout rule unreachable in
  practice: a root may not carry a checkout, so no target beneath it can be one.
  The rule stays as defence in depth rather than as the only proof.

The scaffold bundlers keep an inline copy of the target side of the rule because
`apptheory-init` ships dependency-free CommonJS into a consumer project; their
output is a path inside the project directory, which is the root they already
know.

## Corrected defects

| id | path | old behaviour | correction | regression |
| --- | --- | --- | --- | --- |
| D1 | `scripts/publish-release-assets.sh` | `git reset --hard HEAD` then `git clean -ffdx` in whatever checkout ran it: a registered clone lost uncommitted and untracked work | proves a hosted runner workspace (`GITHUB_ACTIONS`, `GITHUB_WORKSPACE`), refuses a tree that carries modified or untracked files, proves `dist/` as its owned root and clears its contents through `cleanup_safety_clear_root`, then detaches - the workspace itself is never an owned root | `scripts/test-cleanup-safety.sh` (publisher fixture); `scripts/verify-release-workflows.sh` forbids the destructive git verbs |
| D2 | `scripts/stage-theorycloud-apptheory-subtree.sh` | `rm -rf "${OUTPUT_DIR}"` on a flag or `THEORYCLOUD_APPTHEORY_SUBTREE_OUTPUT_DIR` value: `=$HOME` deleted the home directory | output proved under its own parent, outside `$HOME`/root/cwd/checkout, and deleted only when it still carries this script's `source-manifest.json` | `scripts/test-cleanup-safety.sh` (four staging cases) |
| D3 | `scripts/verify-cdk-synth-location-independent.sh` | `rm -rf "${scratch}"` on `APPTHEORY_CDK_SYNTH_COPY_DIR`: `=$HOME` deleted the home directory | copy root must resolve inside the gate's own `$HOME/.cache/apptheory-cdk-synth-location-independent` directory, which is proved as the owned root, then removed through the guard - the shared `$HOME/.cache` is not owned, because other tools keep their trees and checkouts there | `scripts/test-cleanup-safety.sh` (three override cases) |
| D4 | `scripts/local/local_clients.py` | `remove_scratch(path)` ran `shutil.rmtree(path, ignore_errors=True)` on a caller path | `remove_scratch(path, root)` proves the target is inside the run's `SCRATCH` root | `scripts/local/test_local_clients.py` `ScratchCleanupTests` (3 new) |
| D5 | `scripts/local/run_examples_local.py` | four scratch families were created directly in `$HOME` and removed with `ignore_errors=True` | created under `STATE_DIR` through `make_scratch`, removed through `remove_tree` | covered by D4's guard tests and the harness self-test |
| D6 | `scripts/local/verify-lambda-assets.py` | `--work-dir` was unvalidated; subtrees were removed with `ignore_errors=True`, and the root with a bare `rmdir` | root proved through `owned_work_root` before the Docker probe; deletes through `remove_tree` | `scripts/test-cleanup-safety.sh` (two work-dir cases) |
| D7 | `scripts/local/runtime_api_conformance.py` | `--workdir` was unvalidated; removed with `ignore_errors=True` twice | proved through `owned_work_root`, removed through `remove_tree`, refusal reported as the gate's own FAIL marker | `scripts/test-cleanup-safety.sh` (work-dir refusals) |
| D8 | `templates/apptheory-init/{ts,py}/cdk/bundle.cjs` | `stage()`/`copyPackage()` cleared a caller-supplied output with `rmSync(recursive)`; `node cdk/bundle.cjs . $HOME` deleted the home directory in every scaffolded project | inline proof that the output is not `$HOME`, the filesystem root, the project, the working directory, a containing path, a git checkout or a symlink | `cdk/test/scaffold-bundle.test.cjs` "both bundlers refuse ..." |
| D9 | `internal/localrunner/{runner,watch,s3_versions}.go` | `os.RemoveAll` on run scratch, watch assemblies, the layer reset and a bucket's blobs with no ownership assertion | `removeOwnedTree(r.scratchRoot \| r.scratch, ...)`; a refusal is logged, never silent | `internal/localrunner/cleanup_ownership_test.go` |
| D10 | `internal/localrunner/data_dir.go` | `--data-dir` was `MkdirAll`+`Chmod 0755` on any value, including `$HOME`, `/` or the checkout | refuses a relative, symlinked, root, home, working-directory, checkout or containing path before creating or widening anything | `TestNormalizeDataDirRefusesAPathTheRunDoesNotOwn` |

| D11 | `scripts/lib/cleanup-safety.sh`, `scripts/local/cleanup_safety.py`, `scripts/lib/cleanup-safety.mjs`, `internal/localrunner/cleanup_ownership.go` | the root was compared to the protected locations by **equality only** (and, in Go, to `/`, `$HOME`, the working directory and the checkout), so an owned root that was an ancestor of `$HOME` or a foreign checkout was accepted and its descendants deleted (Factory finding `AT1384-CLN-ROOT-CLAIM`) | all four surfaces refuse a root that *is* a protected location or an *ancestor* of one, and a root that is a git checkout or carries one anywhere beneath it; the target-side rules are unchanged and the root is proved first | `scripts/test-cleanup-safety.sh` root-admission section (shell, Python, Node) and `TestOwnedRootRefusesAncestorsAndCheckouts` (Go, `--data-dir` included) |
| D12 | `scripts/lib/cdk-owned-assembly.sh` | a new owned assembly directory for the CDK CLI: the run's `-o`/`CDK_OUTDIR` target (THE-3929) | created under the run's own `$HOME/.cache/apptheory-cdk-assembly` root through `cleanup_safety_scratch`, and removed through `cleanup_safety_rm_rf`; a target that is not a strict descendant of that root is refused, and the helper runs the CLI only when it holds an owned directory | `scripts/test-cdk-owned-assembly.sh` (success, failure, refusal and CDK-test census cases) |


## Failing-first and old-source proof

The new gate `scripts/test-cleanup-safety.sh` (76 cases, wired into
`scripts/verify-rubric.sh`) re-homes `HOME`, `TMPDIR` and the XDG directories
into a per-run case directory, keeps a sentinel beside that home, and asserts
both refusals and the deletions it must perform. It never names the real home,
the real checkout or `/` as a deletion target. The case tree lives in a holder
this gate owns, because the shared temporary directory beside it belongs to other
tools and holds their checkouts; the holder is cleared through the guard after
the operator's home is restored, and the empty holder is then removed by the
fixed path `mktemp` gave this process. The publisher fixture keeps its git
directory beside its worktree so the disposable case tree carries no checkout and
stays removable under the same rule.

Old-source runs used Factory's runner, never a bare execution:

```
/opt/homebrew/bin/python3.15 /Users/theorycloud/AgentSpace/factory/scripts/run-destructive-test-safely.py \
  --repo "$PWD" --revision f1bfcd85 --case-parent /private/tmp/apptheory-r2-cases \
  --command '<case command>' --expect nonzero
```

| case | old source (`f1bfcd85`) | new source |
| --- | --- | --- |
| D2 staging with `THEORYCLOUD_APPTHEORY_SUBTREE_OUTPUT_DIR=$HOME/victim` | payload exit 1: the marker file was deleted; sentinels intact, no descendants, containment canary `outside-write-denied` | refuses ("is $HOME" / "cannot prove the directory is its own"); marker survives |
| D1 publisher in a dirty workspace | payload exit 1: the untracked file was deleted and the modified file reverted; sentinels intact, no descendants, containment canary `outside-write-denied` | refuses ("carries modified or untracked files"); both files survive byte-for-byte |

A third old-source run (D3, `APPTHEORY_CDK_SYNTH_COPY_DIR=$HOME/work/victim`)
was attempted twice and aborted inside Factory's runner with
`[Errno 1] Operation not permitted` before the result was recorded; the case was
preserved, both sentinel files were intact, and Factory's injection had already
reported `outside-write-denied`. This looks like the runner's liveness probe
(`os.kill(pid, 0)` on a recycled pid) rather than a payload escape, and it is
reported to Factory rather than patched here: D3's old failure is a one-line
`rm -rf "${scratch}"` on an environment override, and its new behaviour is
covered by the committed gate.

## Every row

`class` is the classification above. `FIX` rows name the correction; the other
rows name the ownership trace that makes the row safe as it stands.

| path | rows | class | ownership proof, or the correction |
| --- | --- | --- | --- |
| `CONTRIBUTING.md` | 1 | DOC | the row is `docker run --rm` in a command sample; no delete runs. |
| `cdk/test/scaffold-bundle.test.cjs` | 32 | MKT | each workspace is `fs.mkdtempSync(os.tmpdir())` for that test and removed in its `finally`. |
| `cdk/test/scaffold-template-exec.test.cjs` | 5 | MKT | `mkdtempSync` tool/meta roots per case, removed in `finally`. |
| `cmd/lift-migrate/main.go` | 2 | TRC | `os.CreateTemp(filepath.Dir(path))` result, removed by name in a deferred cleanup of the same call. |
| `examples/cdk/_shared/python-package-asset.mjs` | 2 | FIXD | `stageDir` is `<exampleDir>/.cdk-asset-stage/<literal name>`; the example tree owns it. |
| `examples/cdk/hello-world/handlers/ts/staged-asset.test.mjs` | 2 | MKT | `mkdtempSync` stage directory removed in the test's own scope. |
| `examples/cdk/hello-world/lib/hello-world-stack.ts` | 2 | FIXD | the CDK asset-bundling `outputDir` (`cdk.out/asset.<hash>`, created by CDK) and `<example>/.cdk-asset-stage/ts`. |
| `examples/cdk/lambda-role/lib/lambda-role-stack.ts` | 2 | FIXD | `<example>/.cdk-asset-stage/<literal>` inside the example tree. |
| `examples/cdk/multilang/handlers/ts/handler.test.mjs` | 2 | MKT | `mkdtempSync` stage directory removed in the test's own scope. |
| `examples/cdk/multilang/lib/multilang-stack.ts` | 3 | FIXD | `<example>/.cdk-asset-stage/<literal>` and the CDK bundling `outputDir`. |
| `examples/cdk/s3-vectors-semantic-search/lib/semantic-search-stack.ts` | 2 | FIXD | the CDK bundling `outputDir` CDK created for this asset. |
| `gov-infra/verifiers/gov-verify-rubric.sh` | 16 | MKT | `mktemp`/`mktemp -d` results, plus the verifier's own `gov-infra/.tools/*` trees. |
| `gov-infra/verifiers/test-gov-retry.sh` | 1 | MKT | `work_dir=$(mktemp -d)` removed by its own `trap`. |
| `gov-infra/verifiers/test-gov-rubric-timestamp.sh` | 1 | MKT | `tmpdir=$(mktemp -d)` removed by its own `trap`. |
| `internal/localrunner/codebuild_fake_test.go` | 2 | DOC | the rows are `docker rm -f` argv strings in a fake-command table. |
| `internal/localrunner/dev_loop_test.go` | 1 | TST | `MkdirTemp` for the test, removed by its own `t.Cleanup`. |
| `internal/localrunner/fronts_coverage_test.go` | 1 | TST | `os.Remove` of a file the test wrote inside its own scratch. |
| `internal/localrunner/iam_plane.go` | 3 | TRC | `os.Remove` of the plane's key/state files inside the run scratch or `--shared-dir`. |
| `internal/localrunner/kms_front.go` | 1 | TRC | `os.Remove(tempName)` of the atomic-write temp file beside its destination. |
| `internal/localrunner/packaging_test.go` | 1 | TST | `RemoveAll(assetDir)` under the test's own temp root. |
| `internal/localrunner/process_test.go` | 3 | DOC | `docker rm`/`run --rm` argv strings in a fake-command table. |
| `internal/localrunner/runner.go` | 4 | FIX | `--scratch` is caller-controlled: run scratch, layer reset and both scratch cleanups now go through `removeOwnedTree(scratchRoot, ...)`. |
| `internal/localrunner/runner_test.go` | 3 | DOC | `docker rm -f` argv strings in a fake-command table. |
| `internal/localrunner/s3_front.go` | 1 | TRC | `os.Remove(tempName)` of the atomic-write temp file beside its destination. |
| `internal/localrunner/s3_versions.go` | 7 | FIX | the bucket delete now runs through `removeOwnedTree(<dataDir>/s3versions, ...)`; the single-file removes stay traced to their atomic-write temp. |
| `internal/localrunner/s3_versions_branches_test.go` | 1 | TST | `os.Remove` of a blob the test created under its own data dir. |
| `internal/localrunner/stream_transport_test.go` | 1 | DOC | `docker rm -f` prefix matching in a fake-command table. |
| `internal/localrunner/tls.go` | 3 | TRC | `os.Remove` of the CA lock and the atomic-write temp inside the run scratch. |
| `internal/localrunner/tls_shared_test.go` | 1 | TST | `os.Remove` of CA files the test created under its own temp root. |
| `internal/localrunner/tls_test.go` | 2 | TST | `os.Remove` of CA files the test created under its own temp root. |
| `internal/localrunner/w3m1_validation_intrinsics_test.go` | 1 | TST | `os.Remove` of a CA key the test created under its own temp root. |
| `internal/localrunner/watch.go` | 5 | FIX | watch assembly trees now go through `removeOwnedTree(r.scratch, ...)`. |
| `scripts/check-cdk-engines-floor.mjs` | 1 | MKT | the self-test's `mkdtempSync` probe root, removed in `finally`. |
| `scripts/classify-release-phase.sh` | 1 | MKT | `tmp=$(mktemp -d)` removed by its own `trap`. |
| `scripts/evidence/reuse-if-recorded.sh` | 1 | MKT | `stderr_file=$(mktemp)` removed by its own `trap`. |
| `scripts/evidence/validation_evidence.py` | 1 | TRC | `consume_log_path.unlink()` of the consumed log this run parsed, under the evidence state dir. |
| `scripts/evidence/verify-gate.sh` | 5 | MKT | three `mktemp` stderr files removed in the same function. |
| `scripts/fixtures/consumer-install/cdk/bundling.cjs` | 1 | MKT | `mkdtempSync` work dir removed at the end of the fixture. |
| `scripts/fixtures/consumer-install/cdk/consumer.cjs` | 1 | MKT | `mkdtempSync` outdir removed at the end of the fixture. |
| `scripts/fmt-check.sh` | 1 | MKT | `tmp=$(mktemp)` removed by its own `trap`. |
| `scripts/invoke-release-please-pr.sh` | 1 | MKT | `mktemp -d "${RUNNER_TEMP}/..."` package root, removed once. |
| `scripts/lab/candidate-build-self-test.sh` | 8 | MKT | `tmp=$(mktemp -d)` case root; every other path is `${tmp}/...`. |
| `scripts/lab/candidate-build.sh` | 3 | MKT | `scratch=$(mktemp -d)` removed by its own `trap`; the `--out` deletes are `${out}/${literal artifact}`. |
| `scripts/lib/cdk-runtime-deps.sh` | 2 | MKT | `tmp_root=$(mktemp -d)` created and removed inside one helper. |
| `scripts/local/local_clients.py` | 1 | FIX | `remove_scratch` took a caller path with `ignore_errors=True`; it now proves the target is inside `SCRATCH`. |
| `scripts/local/run_examples_local.py` | 17 | FIX | four scratch families were made directly in `$HOME` and removed with `ignore_errors=True`; they are now created under `STATE_DIR` and removed through `remove_tree`. |
| `scripts/local/runtime_api_conformance.py` | 3 | FIX | `--workdir` is caller-controlled and was removed with `ignore_errors=True`; it is now proved through `owned_work_root` and removed through `remove_tree`. |
| `scripts/local/test_examples_local.py` | 11 | TST | every root is `tempfile.mkdtemp` for that test, removed by `addCleanup`. |
| `scripts/local/verify-lambda-assets.py` | 3 | FIX | `--work-dir` is caller-controlled and its subtrees were removed with `ignore_errors=True`; the root is now proved and the deletes are guarded. |
| `scripts/publish-go-module-tags.sh` | 2 | MKT | `temporary=$(mktemp -d)` removed in the same function. |
| `scripts/publish-release-assets.sh` | 4 | FIX | `git reset --hard HEAD` and `git clean -ffdx` destroyed whatever checkout ran them; the publisher now proves a disposable CI workspace, refuses surviving work, and clears only the owned `dist/` through the guard. |
| `scripts/render-release-notes.sh` | 2 | MKT | `temporary=$(mktemp -d)` removed in the same function. |
| `scripts/run-release-please-pr.sh` | 1 | MKT | `detail_file=$(mktemp "${TMPDIR}/...")` removed in the same block. |
| `scripts/stage-theorycloud-apptheory-subtree.sh` | 1 | FIX | `rm -rf "${OUTPUT_DIR}"` ran on a flag or environment value; the output is now proved under its own parent and deleted only with this script's provenance manifest. |
| `scripts/sync-release-pr-generated.sh` | 9 | MKT | `fixture_dir=$(mktemp -d)` and the `mktemp` payload/summary/response files, removed in the same blocks. |
| `scripts/test-evidence-execution-capture.sh` | 1 | MKT | `tmp=$(mktemp -d "${TMPDIR}/...")` removed by its own `trap`. |
| `scripts/test-release-line-version.sh` | 1 | MKT | `scratch=$(mktemp -d "${TMPDIR}/...")`, removed once. |
| `scripts/test-release-please-pr-lane.sh` | 1 | MKT | `root=$(mktemp -d "${TMPDIR}/...")`, removed once. |
| `scripts/test-release-please-transient-retry.mjs` | 2 | MKT | `staged.root` is a `mkdtempSync` case root; `reportPath` is a file inside it. |
| `scripts/test-validation-evidence.sh` | 18 | MKT | `tmp=$(mktemp -d "${TMPDIR}/...")` case root; every other path is `${tmp}/...`. |
| `scripts/test-verify-cdk-packaging.sh` | 1 | MKT | `tmp=$(mktemp -d "${TMPDIR}/...")` removed by its own `trap`. |
| `scripts/test-verify-ci-trigger-parity.sh` | 2 | MKT | `workdir=$(mktemp -d)` case root; `root=${workdir}/repo`. |
| `scripts/test-verify-npm-install-hygiene.sh` | 4 | MKT | `workdir=$(mktemp -d)` case root; `root=${workdir}/repo`. |
| `scripts/tools/invocation_scope/selftest.go` | 1 | TST | `RemoveAll(dir)` of the selftest's own `MkdirTemp` fixture. |
| `scripts/trigger-theorycloud-publish.sh` | 2 | MKT | `response_file=$(mktemp)` removed by its own `trap` and in-block. |
| `scripts/update-cdk-generated.sh` | 2 | MKT | `tmp_dir=$(mktemp -d)` removed in the same function; the `cdk-go` deletes are literal repo paths. |
| `scripts/verify-api-snapshots.sh` | 1 | MKT | `tmp_dir=$(mktemp -d)` removed by its own `trap`. |
| `scripts/verify-branch-version-sync.sh` | 1 | MKT | `tmp_dir=$(mktemp -d)` removed in the same function. |
| `scripts/verify-builds.sh` | 2 | MKT | `tmp_dir=$(mktemp -d)` plus two `mktemp` files, removed in the same scope. |
| `scripts/verify-cdk-audit.sh` | 1 | MKT | two `mktemp` files removed in the same function. |
| `scripts/verify-cdk-constructs.sh` | 1 | MKT | `tmp_log=$(mktemp)` removed by its own `cleanup`. |
| `scripts/verify-cdk-deprecation-warnings.sh` | 1 | MKT | `tmp_log=$(mktemp)` removed by its own `cleanup`. |
| `scripts/verify-cdk-go-major-version.sh` | 1 | MKT | `tmp_dir=$(mktemp -d)` removed in the same function. |
| `scripts/verify-cdk-python-bindings.sh` | 1 | MKT | `tmp_dir=$(mktemp -d)` removed in the same function. |
| `scripts/verify-cdk-python-build.sh` | 7 | MKT | `tmp_dir=$(mktemp -d)`/`tmp_log=$(mktemp)` removed in the same function; the `dist/` deletes are literal repo paths. |
| `scripts/verify-cdk-synth-location-independent.sh` | 2 | FIX | `rm -rf "${scratch}"` ran on an environment override; the copy root is now required to sit inside `$HOME/.cache` and is removed through the guard. |
| `scripts/verify-cdk-synth.sh` | 3 | MKT | `tmp_out=$(mktemp -d)`/`tmp_log=$(mktemp)` removed in the same function; `${example_dir}/node_modules` is a literal example path. |
| `scripts/verify-cdk-ts-pack.sh` | 2 | MKT | `tmp_dir=$(mktemp -d)` removed by its own `trap`. |
| `scripts/verify-consumer-install.sh` | 5 | MKT | `work_dir=$(mktemp -d)` case root; `package_dir=${work_dir}/<literal>`. |
| `scripts/verify-doc-snippets.sh` | 1 | MKT | `tmp_root=$(mktemp -d)` removed by its own `trap`. |
| `scripts/verify-go-module-tags.sh` | 5 | MKT | `temporary=$(mktemp -d)` removed in each function that creates it. |
| `scripts/verify-microvm-conformance-harness.sh` | 1 | MKT | `tmpdir=$(mktemp -d)` removed by its own `trap`. |
| `scripts/verify-python-build.sh` | 5 | MKT | `tmp_dir=$(mktemp -d)` removed by its own `trap`; the `dist/` deletes are literal repo paths. |
| `scripts/verify-python-tests.sh` | 1 | MKT | `tmp_log=$(mktemp)` removed in the same function. |
| `scripts/verify-release-branch-signatures.sh` | 10 | MKT | eleven `mktemp` files, each removed in the function that creates it. |
| `scripts/verify-release-cycle.sh` | 1 | MKT | the state file is written under a `mktemp` root and unlinked in `finally`. |
| `scripts/verify-release-eligibility.sh` | 1 | MKT | `self_test_tmp=$(mktemp -d)` removed by its own `trap`. |
| `scripts/verify-release-generated-messages.sh` | 1 | MKT | `tmp=$(mktemp -d "${TMPDIR}/...")` removed by its own `trap`. |
| `scripts/verify-release-pairing.sh` | 1 | MKT | `work_root=$(mktemp -d "${TMPDIR}/...")`, removed once. |
| `scripts/verify-release-please-token-safety.sh` | 1 | MKT | `test_root=$(mktemp -d "${TMPDIR}/...")`, removed once. |
| `scripts/verify-release-pr-check-lane.sh` | 6 | MKT | `scratch=$(mktemp -d "${TMPDIR}/...")` removed by its own `trap`; fixtures are `${scratch}/...`. |
| `scripts/verify-release-pr-postcondition.sh` | 1 | MKT | `tmp=$(mktemp -d)` removed in the same function. |
| `scripts/verify-release-publish-postcondition.sh` | 3 | MKT | three `mktemp -d` roots, each removed in its own function. |
| `scripts/verify-scaffold-examples.sh` | 2 | MKT | `work_root=$(mktemp -d "${repo_root}/.codex/tmp/...")`; the `py/build` and `egg-info` deletes are literal repo paths. |
| `scripts/verify-security-refresh.sh` | 1 | MKT | `work_dir=$(mktemp -d)` removed in the same function. |
| `scripts/verify-ssr-only-provided-assets-site-smoke.sh` | 1 | MKT | three `mktemp` capture files removed in the same scope. |
| `scripts/verify-ssr-only-provided-assets-synth.sh` | 2 | MKT | `tmp_out=$(mktemp -d)`/`tmp_log=$(mktemp)`; `${example_dir}/node_modules` is a literal example path. |
| `scripts/verify-ssr-site-smoke.sh` | 1 | MKT | three `mktemp` capture files removed in the same scope. |
| `scripts/verify-theorycloud-apptheory-publish-config.sh` | 1 | MKT | `TMP_DIR=$(mktemp -d)` removed by its own `trap`. |
| `scripts/verify-theorycloud-apptheory-subtree.sh` | 1 | MKT | `TMP_DIR=$(mktemp -d)` removed by its own `trap`; the staging runs use `${TMP_DIR}/...` outputs. |
| `scripts/verify-ts-dist-drift.sh` | 7 | MKT | `mktemp` roots and the `ts/dist/.apptheory-...` probe file, removed in the same scope. |
| `scripts/verify-ts-lint.sh` | 2 | MKT | `tmp_dir=$(mktemp -d)`/`tmp_log=$(mktemp)` removed in the same function. |
| `scripts/verify-ts-pack.sh` | 4 | MKT | `tmp_dir=$(mktemp -d)` removed by its own `trap`; `${tmp_ts_dir}/...` is under it. |
| `scripts/verify-ts-tests.sh` | 2 | MKT | `tmp_dir=$(mktemp -d)`/`tmp_log=$(mktemp)` removed in the same function. |
| `scripts/verify-version-alignment.sh` | 2 | FIXD | the embedded python unlinks `cdk-go/go.mod` and the legacy module path, both literal repo paths. |
| `templates/apptheory-init/py/cdk/bundle.cjs` | 1 | FIX | `stage()` cleared a caller-supplied output with `rmSync(recursive)`; it now proves the output is not home, root, the project, the working directory, a containing path, a checkout or a symlink. |
| `templates/apptheory-init/ts/cdk/bundle.cjs` | 2 | FIX | `stage()` and `copyPackage()` cleared caller-derived paths with `rmSync(recursive)`; both now go through the same proof. |

## Limits of this evidence

- Local host proof only. No deployment, cloud call, promotion or live probe was
  made, and nothing here claims deployed behaviour.
- Docker is unavailable on this host, so the Docker-backed `examples-local` rows
  were not executed. D5 changes only where those scratch directories are created
  (still under `$HOME`, now under the harness state root) and how they are
  removed; the CI `examples-local` lane is the proof for the rows themselves.
- `scripts/verify-release-workflows.sh` and `scripts/verify-branch-version-sync.sh`
  need bash 4+ (`mapfile`); this host ships bash 3.2, so the added D1 assertions
  were confirmed to run (no FAIL emitted) but the whole script completes only on
  the Linux CI runner.
- The guards refuse a target that is `$HOME`, so a process can never delete its
  own home through them, and a case directory that *contains* the current `$HOME`
  is refused too. That is deliberate; test harnesses restore the operator's home
  before removing their case.
- `API snapshots`, contract fixtures and other runtimes are untouched because no
  contract-visible behaviour changed: every correction is host-local tooling
  (scripts, scaffold bundler, the Go local runner's own scratch handling).
