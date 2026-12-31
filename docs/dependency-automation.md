---
title: Dependency Automation for Release-Pinned Installs
---

# Dependency Automation for Release-Pinned Installs

AppTheory and the rest of the Theory Cloud framework stack distribute TypeScript and Python packages as immutable
GitHub Release assets, not through npm or PyPI publication. Consumers that pin release tarballs and wheels need a
release-aware dependency bot; otherwise direct URLs stay invisible until a human edits them.

Use Renovate's `github-releases` datasource with regex managers. Dependabot can still help with ordinary registry
packages in your application, but it does not provide an equivalent custom manager for AppTheory's tarball/wheel URLs.

## Renovate config

Put this in `renovate.json` (or merge the same fields into your existing Renovate config):

```json
{
  "$schema": "https://docs.renovatebot.com/renovate-schema.json",
  "customManagers": [
    {
      "customType": "regex",
      "description": "AppTheory GitHub Release asset URLs and Go module tags",
      "managerFilePatterns": [
        "/(^|/)(package\\.json|package-lock\\.json|requirements\\.txt|pyproject\\.toml|go\\.mod)$/"
      ],
      "matchStrings": [
        "github\\.com/theory-cloud/AppTheory/releases/download/v(?<currentValue>\\d+\\.\\d+\\.\\d+(?:-rc(?:\\.\\d+)?)?)",
        "github\\.com/theory-cloud/apptheory/v7\\s+v(?<currentValue>\\d+\\.\\d+\\.\\d+(?:-rc(?:\\.\\d+)?)?)",
        "theory-cloud-apptheory(?:-cdk)?-(?<currentValue>\\d+\\.\\d+\\.\\d+)\\.tgz",
        "apptheory(?:_cdk)?-(?<currentValue>\\d+\\.\\d+\\.\\d+)-py3-none-any\\.whl"
      ],
      "depNameTemplate": "theory-cloud/AppTheory",
      "datasourceTemplate": "github-releases",
      "versioningTemplate": "semver"
    },
    {
      "customType": "regex",
      "description": "TableTheory GitHub Release asset URLs and Go module tags",
      "managerFilePatterns": [
        "/(^|/)(package\\.json|package-lock\\.json|requirements\\.txt|pyproject\\.toml|go\\.mod)$/"
      ],
      "matchStrings": [
        "github\\.com/theory-cloud/TableTheory/releases/download/v(?<currentValue>\\d+\\.\\d+\\.\\d+(?:-rc\\.\\d+)?)",
        "github\\.com/theory-cloud/tabletheory\\s+v(?<currentValue>\\d+\\.\\d+\\.\\d+(?:-rc\\.\\d+)?)",
        "theory-cloud-tabletheory(?:-ts)?-(?<currentValue>\\d+\\.\\d+\\.\\d+)\\.tgz",
        "tabletheory_py-(?<currentValue>\\d+\\.\\d+\\.\\d+)-py3-none-any\\.whl"
      ],
      "depNameTemplate": "theory-cloud/TableTheory",
      "datasourceTemplate": "github-releases",
      "versioningTemplate": "semver"
    }
  ],
  "packageRules": [
    {
      "description": "Review AppTheory and TableTheory release pins together",
      "matchPackageNames": ["theory-cloud/AppTheory", "theory-cloud/TableTheory"],
      "groupName": "Theory Cloud framework release pins"
    }
  ]
}
```

This config intentionally matches both direct release assets and Go module requirements:

```text
github.com/theory-cloud/apptheory/v7 v7.0.0
https://github.com/theory-cloud/AppTheory/releases/download/v7.0.0/theory-cloud-apptheory-7.0.0.tgz
https://github.com/theory-cloud/AppTheory/releases/download/v7.0.0/theory-cloud-apptheory-cdk-7.0.0.tgz
https://github.com/theory-cloud/AppTheory/releases/download/v7.0.0/apptheory-7.0.0-py3-none-any.whl
https://github.com/theory-cloud/AppTheory/releases/download/v7.0.0/apptheory_cdk-7.0.0-py3-none-any.whl
```

Each release asset URL carries the version twice — once in the `download/v<version>` tag path and once in the file name.
A regex manager updates one occurrence per `matchString`, so the config above matches both: the tag-relative strings
and the release-version file-name strings (`*-<version>.tgz`, `*-<version>-py3-none-any.whl`). Without the file-name
strings, a bump rewrites only the tag path, leaves the file name pinned to the old version, and produces an asset URL
that 404s — the install path fails closed rather than silently pinning a stale asset. Pre-release lines normalize the
Python wheel file name pre-release suffix differently (`-rc` becomes `rc0`), so treat a pre-release bump as needing a
manual check of the file name.

When Renovate opens a bump PR, keep AppTheory's runtime package, CDK package, and generated lockfiles in the same PR.
If your app also consumes TableTheory directly, review that bump in the same change so TableTheory data-layer pins and
AppTheory runtime/CDK pins do not drift independently.

## Checksum discipline

Renovate can move URLs, but it cannot prove that your downloaded release assets still match `SHA256SUMS.txt`. Keep the
checksum verification step from the install docs in your CI or bootstrap script:

```bash
VERSION=7.0.0
TAG="v${VERSION}"
PYTHON_VERSION="${VERSION/-rc/rc0}"
gh release download "${TAG}" --repo theory-cloud/AppTheory --pattern "SHA256SUMS.txt" --clobber
grep -E " (theory-cloud-apptheory-${VERSION}\\.tgz|apptheory-${PYTHON_VERSION}-py3-none-any\\.whl)$" SHA256SUMS.txt | sha256sum -c -
```

For npm lockfiles, run `npm install` after Renovate updates the release URL so `package-lock.json` records the new
integrity. For Python, keep the wheel URL in `requirements.txt` or `pyproject.toml` and verify the downloaded release
asset before installing it in production bootstrap.

The TypeScript package's `.npmrc` sets npm's `allow-remote` policy to `root`. This is the narrow permission required for
the integrity-pinned TableTheory GitHub Release tarball: transitive dependencies remain unable to introduce remote URL
fetches.

## Dependabot notes

Dependabot remains useful for ordinary registry dependencies such as `aws-cdk-lib`, `constructs`, or application-only
npm packages. It is not the single path for AppTheory because AppTheory intentionally does not publish npm or PyPI
registry packages. Do not replace the GitHub Release pins with registry coordinates to make Dependabot work; use
Renovate for the release-pinned framework assets and Dependabot only for the dependencies that already come from a
registry.

## Maintainer override notes

AppTheory only carries package-manager `overrides` while a current audit, compatibility, or deterministic-build gate
requires them. In SP17, the TypeScript runtime package removed stale transitive overrides after the regenerated lockfile
passed `npm audit` with zero vulnerabilities. The removal rationale was:

- `@typescript-eslint/typescript-estree` → `minimatch`: upstream now resolves to `minimatch@10.2.5`, so the local
  pin was no longer carrying a security fix.
- `@eslint/eslintrc` / `eslint` → `ajv`: ESLint selects its compatible `ajv@6.14.0`; AppTheory does not override
  lint-tool internals without an active advisory.
- `@eslint/config-array` / `eslint` / `@typescript-eslint/typescript-estree` / `eslint-plugin-import-x` → `minimatch`:
  the lint stack remains audit-clean on its upstream-selected `minimatch` versions, and none of these packages are
  runtime dependencies. **Reinstated 2026-11-01** for `GHSA-g3hv-75wg-m249`: the fresh advisory affected every
  minimatch `< 11.0.1`, and the lint stack could not simply take 11 because `eslint-plugin-import-x` imported the
  removed `makeRe` export. **Simplified 2026-11-06:** `eslint-plugin-import-x` 4.18.0 accepts minimatch 11
  (`^9.0.3 || ^10.1.2 || ^11.0.1`) and no longer imports `makeRe` (upstream #570), so the dev-only 10.2.6 override
  and its exception were removed; the overrides now pin `11.0.1` for every consumer.
- `fast-xml-parser` / `fast-xml-builder`: the regenerated TypeScript lockfile no longer contains those packages, so
  keeping orphan overrides would hide dependency graph drift instead of fixing it.
- `flatted` / `js-yaml`: upstream-selected lint-tool transitive versions remain audit-clean; local pins were redundant.
- `yaml`: the TableTheory release asset now resolves `yaml@2.9.1`; AppTheory should not override TableTheory's
  transitive dependency unless a current advisory or contract gate requires it.

The repository pins AWS CDK `2.279.0`, whose public npm tarball (downloaded from the registry and integrity-checked
against the registry record on 2026-12-13) bundles the patched `minimatch@11.0.12`, `brace-expansion@5.1.4`, and
`balanced-match@4.0.4`. That meets the documented removal conditions of three former bundled-dependency exceptions, so
all three are retired - standard maintenance, not a new exception grant: `brace-expansion 5.0.9` (operator-ruled
2026-10-03), `minimatch < 11.0.1` (`GHSA-g3hv-75wg-m249`, retired 2026-11-21), and `GHSA-3924-r96c-gp9w` on the bundled
`minimatch` (E6, `cdk-bundled-minimatch-ghsa-3924`, retired 2026-12-13). The CDK npm-audit and GovTheory OSV gates
still verify the exact bundled graph, now as a positive assertion (`minimatch 11.0.12`, never below the `11.0.10`
advisory floor, and `brace-expansion 5.1.4`), and accept five reviewed, self-expiring exceptions: the `braces 3.0.3`
dev chain reached only through the `jsii-pacmak` / `jsii-rosetta` / `fast-glob` / `micromatch` toolchain
(operator-ruled 2026-10-04), the 2026-11-17 dev-only picomatch chain (E5, one record per lockfile class), and -
under the 2026-12-30 SEC-2 bundled minimatch Option A ruling - `GHSA-p9q2-3w37-w9wr` on that same bundled
`minimatch 11.0.12` path (E7, `cdk-bundled-minimatch-p9q2`, one record covering all 27 `AWS_CDK_LOCKFILES`
lockfiles, `recheck_by` 2027-01-06, removal when the pinned `aws-cdk-lib` bundles `minimatch >= 11.0.25` or no longer
bundles it at that path; the newest published `aws-cdk-lib` 2.280.1 still bundles `11.0.22`, and a bundled copy
cannot be resolved from a lockfile - a NEW exception, not a renewal of the retired E6 one, and it does not touch
`GHSA-3924-r96c-gp9w`). Two further exceptions were granted on 2026-12-31 under the operator's ruling, quoted
verbatim, "if we cannot resolve a vulnerability because of AWS bundling we make an exception", which extends the
2026-12-30 Option A ruling to the advisories AWS published afterwards on that same bundled subtree: E8
(`cdk-bundled-minimatch-69rp-x3pc`) for the exact advisory set `npm audit` reports for that bundled `minimatch 11.0.12`
- `GHSA-69rp-mmxg-f33g` (`CVE-2026-162208`), `GHSA-x3pc-7mcg-p4r2` (`CVE-2026-162209`) and E7's
`GHSA-p9q2-3w37-w9wr`, which npm aggregates into the same single entry and which stays E7's in OSV mode - and E9
(`cdk-bundled-nonrecursive-glob-match-69rp`) for `GHSA-69rp-mmxg-f33g` on the `@isaacs/nonrecursive-glob-match 1.1.0`
that the pinned `aws-cdk-lib` also bundles as a dependency of its bundled `minimatch`. Both cover the 27
`AWS_CDK_LOCKFILES` lockfiles only, both carry a lockfile-local removal probe (`minimatch >= 11.0.25`, or
`@isaacs/nonrecursive-glob-match >= 1.1.11`, or the bundled node path disappearing), both **expire 2027-01-06**, and
neither excepts a non-bundled copy - the fixed-graph anchor now pins the bundled `@isaacs` node set positively too.
E2 and E5 carry a hard `recheck_by` deadline (2027-01-12; renewed 2026-11-01 from 2026-11-02, 2026-12-07 from 2026-12-01, and
2026-12-13 from 2026-12-14 because the registry still published no patched `braces` - latest `3.0.3`, published
2024-05-21 - and no picomatch above the advisory's last affected `4.0.7`, published 2026-08-24) and a removal
condition (see `gov-infra/planning/apptheory-10of10-rubric.md` SEC-2). E6's occurrence is gone rather than excused:
`GHSA-3924-r96c-gp9w` affects `minimatch >= 11.0.6 <= 11.0.9` and is fixed in `11.0.10`, and `aws-cdk-lib` 2.279.0
now bundles `11.0.12`, so the exception, its `recheck_by`, and its lockfile-local removal probe were removed. The
bundled-graph anchor is what fails closed now, for every lockfile in `AWS_CDK_LOCKFILES` (each installs the same
pinned aws-cdk-lib): a bundled `minimatch` below `11.0.10`, an unexpected `brace-expansion`, a second `minimatch`
instance, or any node-path drift is an unexpected finding, not an exception.
The 2026-11-01 refresh moved the pin from `2.273.0` to `2.275.0`; the 2026-11-17 refresh moved it to `2.277.0`; the
2026-11-21 AT-CDK2278 change moved it to `2.278.0`; the 2026-12-13 AT-CDK2279 change moved it to `2.279.0`, whose
tarball bundles a `minimatch` above the advisory's fixed version for the first time. The stale
`aws-cdk-lib.minimatch: 10.2.4` overrides were removed from `cdk/` and the affected examples in 2026-11-21: a probe
proved npm never rewrites bundled dependency contents, so the pin was inert and only named an affected release in the
manifests. Any vulnerable bundle, AWS CDK, minimatch, brace-expansion, package-path, or finding drift fails closed.

The TypeScript lint graph carries one active `overrides` block; its only dependency-audit exception is E5 picomatch.
`ts/package.json` pins `minimatch` to the patched `11.0.25` (moved from `11.0.10` on 2026-12-30 - the fixed version for
`GHSA-p9q2-3w37-w9wr`, which covers `>= 11.0.0 < 11.0.25` - still one flat override, and still no exception) and
`eslint-plugin-import-x` declares `^9.0.9 || ^10.2.6 || ^11.0.12`; the flat override, not those ranges, is what puts every consumer
(`eslint`, `@eslint/config-array`, `@typescript-eslint/typescript-estree`, `eslint-plugin-import-x`,
`eslint-plugin-unicorn`) on the single hoisted `node_modules/minimatch` node.
The 2026-11-17 refresh moved the override from `11.0.1` to `11.0.9` because `eslint` 10.15.0 raised its own
minimatch range to `^11.0.5`. The 2026-12-07 refresh moved it to `11.0.10` - the fixed version for
`GHSA-3924-r96c-gp9w` - and collapsed the four per-parent entries into that one flat pin: npm applies a top-level
override to every resolution anyway, and identical per-parent pins make npm 11.19 place a nested copy under each
consumer instead of the single hoisted node the anchor requires. `11.0.10` stays above the advisory's `11.0.1` floor.
The 2026-12-08 devDependency refresh moved `eslint-plugin-import-x` from 4.18.1 to 4.19.0, which raised that
consumer's own minimatch range from `^11.0.1` to `^11.0.8`; `11.0.10` still sat above that floor, so the reviewed
graph, the override and the exception set were unchanged and only the recorded parent range moved.
The 2026-12-15 consolidation of the December devDependency round moved `eslint-plugin-import-x` from 4.19.0 to
4.20.1, which widened that consumer's own range again, to `^9.0.9 || ^10.2.6 || ^11.0.12`. `11.0.10` no longer
satisfies it, so what holds the graph on the reviewed patched node is the flat `overrides` entry rather than the
consumer ranges: npm applies a top-level override to every resolution, and `npm ls minimatch --all` inside `ts/`
reports one hoisted `11.0.10`, `overridden` under `eslint-plugin-import-x` and `deduped` under the other three
parents. `11.0.10` is still the fixed version for `GHSA-3924-r96c-gp9w`, so the reviewed graph, the override and the
exception set are unchanged and only the recorded parent range moved.
The 2026-12-16 take of Dependabot #1437 moved `eslint-plugin-unicorn` from 80.0.0 to 81.0.1, which made it a
`minimatch` consumer: 81.x declares `minimatch` `^11.0.8` where 80.x declared `^10.0.0`, so the reviewed parent set
grew from four consumers to five and the anchor records `81.0.1` with that range. Unicorn's floor sits *below* the
reviewed `11.0.10`, so - unlike `eslint-plugin-import-x`'s `^11.0.12` - its own range is satisfied by the pinned node
directly rather than by the flat override. `npm ls minimatch --all` inside `ts/` still reports one hoisted
`11.0.10` under all five consumers, `npm audit` reports no vulnerability, and the reviewed graph, the override and
the exception set are unchanged: this is maintenance of a reviewed graph, not a new or widened exception.
The 2026-11-06 adoption of 4.18.0 retired the dev-only exception E4: upstream #570 replaced the
`no-internal-modules` rule's `makeRe` import with `Minimatch#match`, which is what had blocked minimatch 11 under
4.17.1. The 10.2.6 override, the exception, its registry-backed removal probe, and its `recheck_by` deadline were
removed. It remains lint tooling only: every minimatch node is `dev: true`, the root package declares no minimatch
runtime dependency, `npm ls --omit=dev --all` inside `ts/` reports none, and the published package ships only
`dist`, `LICENSE`, `README.md`, and `package.json`. The checker requires the exact minimatch / brace-expansion /
runner (`@isaacs/nonrecursive-glob-match`) graph, the exact minimatch parent set, and the exact override map; any
minimatch below `11.0.1` at any node path, and any other advisory, version, path, or lockfile, fails closed. The
`ts/` brace-expansion path is likewise exception-free: the only instance (`5.0.12`) is past every recorded 5.x fix.

The TypeScript lint graph also carries the 2026-11-17 dev-only picomatch exception, E5. `GHSA-fc5q-39xc-vjpf`
(high, `CVE-2026-112366`) covers every picomatch `<= 4.0.7` with no patched release - npm's latest is `4.0.7` and the
advisory has no `fixed` event - so the `@typescript-eslint/parser -> @typescript-eslint/typescript-estree ->
tinyglobby -> picomatch` chain cannot be upgraded out of it. Operator-ruled 2026-11-17 for this exact dev-only
chain; `ts/package-lock.json` resolves a single `picomatch@4.0.7` at `node_modules/picomatch` with `dev: true`, the
root package declares no picomatch runtime dependency, and `npm ls --omit=dev --all` inside `ts/` reports none. The
checker pins the exact node, version, dev flag, chain edges, and advisory id/aliases; a stable picomatch `>= 4.0.8`
publish (registry-backed probe), a removal-condition match, or the `2026-12-14` `recheck_by` deadline fails the gate
until the exception is removed or renewed.

The TypeScript lint graph carries **no** `GHSA-3924-r96c-gp9w` exception. `GHSA-3924-r96c-gp9w` (low,
`CVE-2026-141514`) covers `minimatch >= 11.0.6 <= 11.0.9` and is fixed in `11.0.10`. Because a fixed release was
published, the occurrence was *resolvable* and the standing exception policy for unresolvable vulnerabilities never
applied to it; it was repaired by the dependency refresh itself (2026-12-07): the reviewed override now pins a single
flat `minimatch` `11.0.10`, so `ts/` resolves exactly one hoisted `11.0.10` at `node_modules/minimatch` and the finding
is gone rather than excused. The checker pins that version **exactly**, so re-pinning any affected version
(`11.0.6` - `11.0.9`) - at the reviewed node or anywhere else - fails closed as graph drift. The one flat pin replaces
the former per-parent override entries, which npm applied to every resolution anyway and which (under npm 11.19)
forced a nested minimatch copy under each consumer instead of the single hoisted node the anchor requires.

The same refresh moved the TypeScript dev graph's `cross-spawn` from the affected `7.0.6` to `7.1.2` (published,
inside `eslint`'s declared `^7.0.6` range). That closed `GHSA-ghv9-86vm-4v8m` (critical, `CVE-2026-137199`),
`GHSA-m6qr-m48x-3xhh` (high), and `GHSA-w3gc-668g-rf8f` (high), and `npm audit` inside `ts/` now reports zero
findings. No exception was recorded for any of the three: each was resolvable.

The CDK-bundled occurrence is no longer excepted either. `aws-cdk-lib` 2.279.0, pinned 2026-12-13, bundles
`minimatch 11.0.12` inside its own tarball, so the occurrence that record `cdk-bundled-minimatch-ghsa-3924` covered is
gone. The record, its `recheck_by`, and its lockfile-local removal probe were removed from
`scripts/check-visible-aws-cdk-finding.mjs`, and the CDK fixed-graph anchor now asserts the bundled `11.0.12` exactly
(never below `11.0.10`) with `brace-expansion 5.1.4`, so an affected bundle is a fail-closed finding rather than an
accepted one.

The 2026-11-06 `eslint` 10.13.0 -> 10.14.0 move (Dependabot #1222) is an in-family devDependency bump. eslint's own
`minimatch` range moved `^10.2.5` -> `^10.2.6`, which the override resolves onto the hoisted `11.0.1`, so the
minimatch node set and the brace-expansion node are unchanged, and no exception node remains. Only the anchor's
recorded `eslint` parent version and range moved with the package; no override was added, dropped, or loosened, and
`@humanfs/node` re-resolved `0.16.6` -> `0.16.8` inside eslint's own range.

## Refresh register (2026-11-01, LOCAL-M0)

The 2026-11-01 dependency refresh re-resolved every checked-in lockfile against its declared range, aligned
`aws-cdk-lib` and the `aws-cdk` CLI, and re-checked the two pinned audit tools. No `npm --before` or
`uv --exclude-newer` cutoff was required: every fresh resolution passed the repository gates. One tool upgrade is
held.

### Holds

| Held item | Kept at | Reason | Re-check condition |
| --- | --- | --- | --- |
| `osv-scanner` v2.x | `v1.9.2` | `v2.7.0` cannot replace the gate's scanner yet. On `ts/package-lock.json` (which pins the TableTheory GitHub-release tarball by sha512) it exits `127` with `vulnmatch/osvdev ... 400 Bad Request ... invalid hash` and emits `{"results":[]}`. The rubric accepts only exit `0` (clean) or `1` (findings covered by a reviewed exception marker - `ts/` now carries the E5 picomatch exception, so a status-1 scan needs its `exception-applied: ts-dev-picomatch` marker); `127` is an operational failure. On `cdk/package-lock.json` and example locks it exits `0` but returns zero packages, so it would not independently confirm the bundled graph; the lockfile-local fixed-graph anchor still fails closed on a vulnerable bundle. | Retry when v2 parses `ts/package-lock.json` without the hash error and reproduces the v1.9.2 findings on `cdk/package-lock.json` and the example locks. |

### Applied moves (ranges raised only where alignment required it)

| Surface | Change |
| --- | --- |
| `cdk/` | `aws-cdk-lib` 2.273.0 -> 2.275.0 (dev and peer), `jsii-pacmak` 1.141.0 -> 1.142.0, `jsii-rosetta` 6.0.19 -> 6.0.20. This absorbs dependabot #1202; its `aws-cdk-lib` 2.274.0 step is superseded by 2.275.0. |
| `examples/cdk/*` | `aws-cdk-lib` 2.273.0 -> 2.275.0 in all 15 manifests; `aws-cdk` CLI 2.1129.0 -> 2.1147.0 in the 14 manifests that pin it. |
| `.github/workflows/pages.yml` | `ruby/setup-ruby` v1.334.0 -> v1.335.0 at the same SHA-pinned commit (absorbs dependabot #1205). |
| `ts/` | No manifest range changed. `npm update` moved caret/transitive nodes, re-hoisted the patched minimatch, and left every exact devDependency pin in place. |
| `go.mod` / `go.sum` | No directive or module path changed. `go get -u ./...` moved the AWS SDK graph to its latest patch/minor releases. TableTheory remains `v6.1.1`. |
| `py/` | No lockfile exists: `requirements-build.txt` and `requirements-lint.txt` are exact pins, and every pin is the newest compatible release, re-checked against the PyPI JSON metadata on 2026-11-01 (build 1.6.1, setuptools 84.2.1, wheel 0.48.0, ruff 0.17.3, pyright 1.1.414). Only `ruff` moved: 0.17.2 -> 0.17.3 (published 2026-10-27), and `make lint` passes on the new pin with no lint or format drift. |
| `contract-tests/runners/` | No package-manager manifest: the Go runner builds from the root module, and the Python/TypeScript runners use the stdlib and source imports, so there is no runner lockfile to refresh. |

### Exception re-evaluation

- **E2 `braces 3.0.3`**: keep. The registry still publishes no `braces > 3.0.3` (latest 3.0.3), so the removal
  condition is unmet; `recheck_by` stays 2026-12-01.
- **E3 bundled `minimatch`**: keep. `aws-cdk-lib` 2.275.0 bundles `minimatch 10.2.6`, below the advisory's
  `11.0.1` fix; the anchor now records `2.275.0` / `10.2.6`, and `recheck_by` stays 2026-12-01.
- **E4 `minimatch 10.2.6` for `eslint-plugin-import-x`**: **retired 2026-11-06.** `eslint-plugin-import-x` 4.18.0
  declares `^9.0.3 || ^10.1.2 || ^11.0.1` and no longer imports `makeRe` (upstream #570), meeting the removal
  condition. The 10.2.6 override, the exception, and its probe were removed; `ts/package-lock.json` now resolves a
  single `minimatch 11.0.1` for every consumer.

### Synth hashes

Only the three stacks whose bundled Go assets include the refreshed module graph moved:
`AppTheoryHelloWorldGo` (`0d48e5da…` -> `b73043ab…`), `AppTheoryMicrovmControllerDemo`
(`f02a7602…` -> `8916027b…`), and `AppTheoryS3VectorsSemanticSearch` (`0f5e1203…` -> `0791b952…`). The other
eight stacks kept their hashes. `scripts/verify-cdk-synth.sh` passed from the primary checkout and from a `cp -R`
copy at a different absolute path; the copy was removed after the run.

## Refresh register (2026-11-21, AT-CDK2278)

The exact AWS CDK peer/dev pin moved from `2.277.0` to `2.278.0` in `cdk/package.json`, in all 22
`examples/cdk/*/package.json` manifests, and in the three `templates/apptheory-init/*/package.json.tmpl` files; the cdk
and example lockfiles, `cdk/.jsii`, `cdk/lib`, and the generated `cdk-go` bindings were regenerated through the
repository's own scripts. No runtime package, version literal, or compatibility range changed.

- **Physical package verification.** The public `aws-cdk-lib@2.278.0` tarball was downloaded from the npm registry and
  its SHA-512/SHA-1 matched the registry metadata exactly. Its own `package.json` declares `minimatch ^11.0.9`, and the
  extracted tarball carries exactly one `node_modules/minimatch` at **11.0.9** (with `brace-expansion 5.0.13`) and no
  10.x copy. The `2.277.0` tarball, by contrast, carries `10.2.6`.
- **E3 retired.** The retired `minimatch 10.2.6` bundled exception's removal condition was met, so the exception, its
  `recheck_by`, and its lockfile-local removal probe were removed. The bundled-graph anchor now asserts the fixed graph
  positively: `aws-cdk-lib` 2.278.0, bundled `minimatch 11.0.9` never below `11.0.1`, and `brace-expansion 5.0.13`.
  The checker's self-test proves the former E3 finding shapes no longer match any exception.
- **Stale overrides removed.** The inert `overrides.aws-cdk-lib.minimatch: 10.2.4` entries were removed from `cdk/` and
  thirteen example manifests. An isolated install probe showed npm never rewrites bundled dependency contents, so the
  pin never changed resolution; it only named an affected release in the manifests (including the published package).
- **Synth drift.** Three snapshots moved, and every changed line is an asset identity only: the `aws-cdk-lib`
  `AwsCliLayer` zip used by `BucketDeployment` (`ssr-site`, `ssr-only-provided-assets-site`) and the
  `AwsCustomResource` provider asset (`local-resources`). No CloudFormation resource, property, IAM statement, route, or
  output changed. Old/new hashes: `ssr-site` `a4d1b4d9…` -> `1c432fe2…`, `ssr-only-provided-assets-site`
  `55186ad7…` -> `fb43a448…`, `local-resources` `d918d5cc…` -> `7ea4a461…`. The other 21 example snapshots are
  unchanged. This is offline synth evidence, not deployment proof.

## Refresh register (2026-11-24, TT-6.5.3)

TableTheory moved from `6.5.2` to `6.5.3` in all three runtimes at once, because a pinned runtime that lags the others
is a parity defect rather than a staged rollout. The release is stable (`v6.5.3`, eight assets, tag
`dd65abb9faa7ebd14a19b5acdd9b98f0df6fcb4d`).

| Surface | Change |
| --- | --- |
| `go.mod` / `go.sum` | `github.com/theory-cloud/tabletheory/v6` `v6.5.2` -> `v6.5.3` via `go get` + `go mod tidy`. No other module in the graph moved: the diff is one `require` line and two `go.sum` lines. |
| `py/pyproject.toml`, `py/requirements-lint.txt` | Wheel URL `v6.5.3/tabletheory_py-6.5.3-py3-none-any.whl`, checksum `sha256:52852ade5da87749306898ae4249824f7254cd2fa3a78e8c2fa55bb77b3c42d3`. |
| `ts/package.json`, `ts/package-lock.json` | Tarball URL `v6.5.3/theory-cloud-tabletheory-ts-6.5.3.tgz`, integrity `sha512-Up6C1FwuVS5YHl4J1rp3MspC/HXF82eO97DONd4XT9powu97mApBsaPDt4OI9WRvzjsE7PuVuREOjzhL20wmJA==`, lockfile regenerated by `npm install` and re-resolved to that single node. |

- **Checksum discipline.** Both digests were computed from the downloaded release assets and cross-checked against the
  release's published `tabletheory-SHA256SUMS.txt`; npm additionally verified the tarball's `sha512` on install.
- **Synth hashes.** Six pinned templates moved — exactly the stacks whose bundled Go binary or vendored TypeScript
  runtime closure contains the TableTheory code, and therefore the ones the pins exist to move:

  | Stack | Old | New |
  | --- | --- | --- |
  | `AppTheoryHelloWorldGo` | `ad356e1a…` | `d7ce9fcc…` |
  | `AppTheoryHelloWorldTs` | `6c9f705f…` | `6d8a47c5…` |
  | `AppTheoryMultilangDemo` | `7819f6d5…` | `e1227e18…` |
  | `AppTheoryMicrovmControllerDemo` | `6d391599…` | `96c76883…` |
  | `AppTheoryS3VectorsSemanticSearch` | `8ada7b95…` | `d90998bd…` |
  | `AppTheoryLocalMcpAuthFacade` | `4daa4beb…` | `168a1297…` |

  `local-mcp-auth-facade` moves because it sets an explicit `assetHashType: CUSTOM` hash over the handler directory,
  `runtime/`, `go.mod`, and `go.sum` precisely so a dependency move surfaces in the pinned template; the other five
  move because their staged assets contain the built runtime. In every case the move is the designed behaviour rather
  than drift: synthesizing each stack at the pre-bump tree reproduced the old pin and at the bumped tree reproduced the
  new one, and each template diff is asset identity only (`Code.S3Key` and the `aws:asset:path` metadata) with no
  CloudFormation resource, property, IAM statement, route, or output changed. The other 18 example snapshots kept their
  hashes.
- **No other version literal, fixture, API snapshot, or manifest range changed.** `VERSION` stays `7.5.0-rc.2`; the move
  ships with the next AppTheory release instead of forcing one now.

This is offline synth evidence, plus the repository's own contract and rubric gates, not deployment proof.

## Refresh register (2026-11-29, TT-7.0.0)

TableTheory moved from `6.5.3` to `7.0.0` in all three runtimes at once, because a pinned runtime that lags the others
is a parity defect rather than a staged rollout. The release is stable (`v7.0.0`, eight assets, published
`2026-11-29T02:19:20Z`, tag commit `1413e7ebfe1b83b448df777a4e3abcfadb484792`).

| Surface | Change |
| --- | --- |
| `go.mod` / `go.sum` | `github.com/theory-cloud/tabletheory/v6 v6.5.3` -> `github.com/theory-cloud/tabletheory/v7 v7.0.0`. The major moved in the module path, so all 34 Go files that import TableTheory were rewritten from `/v6` to `/v7` before `go mod tidy`. The diff is one `require` line and two `go.sum` lines: no other module in the graph moved. |
| `py/pyproject.toml`, `py/requirements-lint.txt` | Wheel URL `v7.0.0/tabletheory_py-7.0.0-py3-none-any.whl`, checksum `sha256:0d96893b157755b02c53c7d98af62b506d0cc285da0c2a45cd5f9c570fa9663c`. |
| `ts/package.json`, `ts/package-lock.json` | Tarball URL `v7.0.0/theory-cloud-tabletheory-ts-7.0.0.tgz`, integrity `sha512-0gjZPfhDQ1SSA7Wvam6yucCLJos/XAGB5khyXE74bbrAW4arxSMU+Q3r5mD2FlccnBXvTe1BBhoaQG5yMLu2lw==`, lockfile regenerated by `npm install --package-lock-only` and re-resolved to that single node. |

- **Checksum discipline.** Both digests were computed from the downloaded release assets and cross-checked against the
  release's published `tabletheory-SHA256SUMS.txt`; npm additionally verified the tarball's `sha512` on install and
  `pip` resolved the wheel from that exact hash.
- **Only the root Go module pins TableTheory.** `cdk-go/apptheorycdk`, `cdk/dist/go/apptheorycdk` and
  `examples/cdk/lambda-packaging/images/go` carry no TableTheory requirement and no TableTheory line in their `go.sum`;
  `go mod tidy` in each is a no-op. The single `go.mod`/`go.sum` pair at the repository root is the whole Go-side pin.
- **Managed lifecycle timestamps.** TableTheory v7 stops inferring a managed `created_at`/`updated_at` from a
  `time.Time` field *name*; the role is now only set by the bare `created_at`/`updated_at` tag part, so a tag reading
  `attr:created_at` does **not** opt in (the `attr:` part sets the attribute name and nothing else). Reproducing v7's
  retired rule across the tree found 23 `time.Time` fields named `CreatedAt`/`UpdatedAt`; 15 of them sat on the 9
  models AppTheory actually hands to `db.Model(...)`, and all 15 gained the role tag. The other 8 are plain value or
  domain structs that are never registered — `internal/localcloudfront.KeyValueStore`, `mcp.Session`, `mcp.Task`,
  `microvm.SessionRecord`, `oauth/store.RouteRefreshFamilyState`, `oauth/store.ClientRecord` — and keep their tags
  untouched. `services.Event` and `limited.RateLimitEntry` already carried `created_at`/`updated_at` and were left
  alone. No `json` tag, attribute name, fixture or stored byte changed.
- **API snapshots.** `api-snapshots/go.txt` moved by 12 lines: the six exported structs that gained a role tag
  (`JobLock`, `JobMeta`, `JobRecord`, `JobRequest`, `SemaphoreLease`, `SessionRegistryRecord`) each show both fields
  re-tagged. No exported type identity changed. The module-path break for Go consumers is recorded in `UPGRADING.md`,
  not in the snapshot, because the snapshot renders the `tablecore` alias rather than the module path behind it.
- **Synth hashes.** Seven pinned templates moved — one more than the 6.5.3 register, because
  `AppTheoryImportPipelineDemo`'s staged asset closure now differs too:

  | Stack | Old | New |
  | --- | --- | --- |
  | `AppTheoryHelloWorldGo` | `269d2ea7…` | `5878d05d…` |
  | `AppTheoryHelloWorldTs` | `e8cb6a4d…` | `d5da9eb4…` |
  | `AppTheoryImportPipelineDemo` | `bbfb4015…` | `d51f29ed…` |
  | `AppTheoryMultilangDemo` | `15658f7e…` | `55fcf886…` |
  | `AppTheoryMicrovmControllerDemo` | `a0aa5635…` | `b1835e16…` |
  | `AppTheoryS3VectorsSemanticSearch` | `b97669ed…` | `50df0626…` |
  | `AppTheoryLocalMcpAuthFacade` | `04f0abf1…` | `42560f23…` |

  Each move was proved rather than asserted: the pre-bump tree was exported with `git archive` into a scratch
  directory outside the checkout (no worktree, no clone, no stash) and synthesized there, and it reproduced every
  previously recorded pin exactly, while the bumped tree reproduced every new one. The other 19 example snapshots kept
  their hashes. `local-mcp-auth-facade` moves by design — it sets an explicit `assetHashType: CUSTOM` hash over the
  handler directory, `runtime/`, `go.mod` and `go.sum`; `hello-world` (Go and TypeScript) does the same over the
  handler directory, `runtime/`, `go.mod` and `go.sum`, and stages the vendored TypeScript runtime closure, so the
  TableTheory tarball move shows up in its TypeScript asset too.
- **No version literal changed.** `VERSION` stays `7.5.0`. Moving the TableTheory pin does not force an AppTheory
  release or a version bump; the public-API consequence for Go consumers is recorded in `UPGRADING.md` and is the
  operator's call at promotion time.
- **Evidence.** Every gate whose scope projection contains `go.mod`, `go.sum`, `ts/`, `py/`, `examples/` or
  `api-snapshots/` was re-collected on the bumped tree, and the rubric was recorded last, alone, on the resulting clean
  tree.

## Refresh register (2026-11-30, TT-7.0.1)

TableTheory moved from `7.0.0` to `7.0.1` in all three runtimes at once, for the same reason as every register above: a
pinned runtime that lags the others is a parity defect rather than a staged rollout. The release is stable (`v7.0.1`,
eight assets, published `2026-11-30T00:03:33Z`, tag commit `19d36e749c8e24098b55c4bbdf6571924b73f919`, which is also
that repository's `main`).

| Surface | Change |
| --- | --- |
| `go.mod` / `go.sum` | `github.com/theory-cloud/tabletheory/v7` `v7.0.0` -> `v7.0.1` via `go get` + `go mod tidy`. One `require` line and two `go.sum` lines (`h1:PsV+0bf…` -> `h1:BcLkSD3u…`); the `/go.mod` hash is unchanged, so no dependency in the graph moved. |
| `py/pyproject.toml`, `py/requirements-lint.txt` | Wheel URL `v7.0.1/tabletheory_py-7.0.1-py3-none-any.whl`, checksum `sha256:bbd0d6c4f7e2b2f5d38b9566612661af26f423162b9a4fb30fa82f8302aaf2c0`. |
| `ts/package.json`, `ts/package-lock.json` | Tarball URL `v7.0.1/theory-cloud-tabletheory-ts-7.0.1.tgz`, integrity `sha512-ZsYOK5k8L9h4prLMRsznpkLPbGt3lnUj1t2V4wtMgMUPOLafHv0sx6k6z1++8fbq5OzBg2SOApNj3H4JayLJSw==`, lockfile regenerated by `npm install --package-lock-only` and re-resolved to that single node. |

- **Checksum discipline.** Both assets were downloaded from the release and verified against the release's published
  `tabletheory-SHA256SUMS.txt` (`shasum -a 256 -c`: both `OK`) before any pin was written, and both digests agree with
  what GitHub reports for the assets; the npm integrity is the `sha512` of that same verified tarball, and `npm ci`
  re-verifies it on install.
- **What 7.0.1 fixes, and why AppTheory needed no adaptation.** Three upstream fixes, none with an API consequence:
  managed `created_at`/`updated_at` are always written in UTC, so a clock that returns a local-zone instant can no
  longer put an offset in a stored timestamp; a transaction's creation-time pre-reads are one `BatchGetItem` per 100
  keys inside the execute context (Go `ctx`, TypeScript abort signal), matched by canonical key value with duplicate
  keys asked once; and the subtree-publish pins are framework-internal. `go build ./...`, `go vet ./...` and the full
  unit suite pass with no source change, and no exported name, signature, tag, attribute name or API snapshot moves.
- **No local workaround became redundant, because there was none to retire.** AppTheory never carried a normalized
  `created_at`, a UTC-pinned `RealClock`, or a hand-rolled transaction pre-read: the timestamps its seams write are the
  clock values it already held, and the read-side `.UTC()` calls in the MCP task and microVM registry projections predate
  this cycle (2026-05-14 and 2026-06-25) and convert domain values on the way out rather than compensating for a
  storage rule. The two upstream fixes therefore change what TableTheory does with the values AppTheory hands it, not
  what AppTheory computes; nothing was removed here.
- **Synth hashes.** Six of the 26 pinned templates moved — the stacks whose staged asset closure contains the
  TableTheory code:

  | Stack | Old | New |
  | --- | --- | --- |
  | `AppTheoryHelloWorldGo` | `5878d05d…` | `173a853e…` |
  | `AppTheoryHelloWorldTs` | `d5da9eb4…` | `efb242ba…` |
  | `AppTheoryMultilangDemo` | `55fcf886…` | `a18c0b62…` |
  | `AppTheoryMicrovmControllerDemo` | `b1835e16…` | `5ebee55b…` |
  | `AppTheoryS3VectorsSemanticSearch` | `50df0626…` | `339c6e3d…` |
  | `AppTheoryLocalMcpAuthFacade` | `42560f23…` | `ecf3135a…` |

  The other 20 kept their hashes, `AppTheoryHelloWorldPy` among them. Each migrated template was diffed leaf by leaf
  against its pre-bump synthesis: exactly two leaves differ per stack, `Properties/Code/S3Key` and
  `Metadata/aws:asset:path`. No CloudFormation resource, property, IAM statement, route or output changed.
- **Proof without a worktree.** The pre-bump tree (`git archive` of `72eb4fdd`, the `origin/staging` head this change
  starts from) was exported to scratch outside the checkout — no worktree, no clone, no stash — and synthesized there;
  it reproduced all six old pins exactly, while the bumped tree reproduced all six new ones.
- **No version literal changed.** `VERSION` stays `7.6.0`. A patch pin move does not force an AppTheory release or a
  version bump, and no release manifest is touched.
- **Evidence.** Every gate whose scope projection contains `go.mod`, `go.sum`, `ts/`, `py/`, `examples/` or the
  `securityInputs` list was re-collected on the bumped tree through the sanctioned lanes — the default profile on the
  pinned sibling tuple and each runtime-line profile the staging workflow verifies — and the rubric was recorded last,
  alone, on the resulting clean tree.

## Refresh register (2026-12-08, TT-7.0.2 + dependency consolidation)

Two things landed together here and are recorded separately: the TableTheory patch pin, and the standing dependabot
backlog consolidated into one reviewable change. The TableTheory move is `7.0.1` -> `7.0.2` in all three runtimes at
once, for the same reason as every register above: a pinned runtime that lags the others is a parity defect rather
than a staged rollout. The release is stable (`v7.0.2`, eight assets, published `2026-12-08T01:43:29Z`, tag commit
`7b7c30f6bbce7774dc39c522a52f46c74917c0b9`, which the lightweight tag points at directly, so tag and target agree;
`isDraft: false`, `isPrerelease: false`, `isImmutable: true`).

| Surface | Change |
| --- | --- |
| `go.mod` / `go.sum` | `github.com/theory-cloud/tabletheory/v7` `v7.0.1` -> `v7.0.2` via `go get` + `go mod tidy`. One `require` line and two `go.sum` lines (`h1:BcLkSD3u…` -> `h1:X9+Ppu3D…`). The `/go.mod` hash moved this time (`4B0/+2i…` -> `hGUbxA1J…`), because 7.0.2 raised its own AWS SDK floors — they were already satisfied by the go-root refresh below, so nothing else in the graph moved. |
| `py/pyproject.toml`, `py/requirements-lint.txt` | Wheel URL `v7.0.2/tabletheory_py-7.0.2-py3-none-any.whl`, checksum `sha256:9784338bc0d520a955d35a52b62498bb8030d8842d247adfefaa1bc083114101`. |
| `ts/package.json`, `ts/package-lock.json` | Tarball URL `v7.0.2/theory-cloud-tabletheory-ts-7.0.2.tgz`, integrity `sha512-aiWZqvRUrPHu510HdaVviG+gbh1P/5h9kQSoAwz3eohrxu520DFkpZLBoB1MWcMmSkm2Ec39uyyEvM7dVSdUQA==`, lockfile regenerated by `npm install --package-lock-only` and re-resolved to that single node. |

- **Checksum discipline, and what actually enforces it.** Both assets were downloaded from the release and verified
  against the release's published `tabletheory-SHA256SUMS.txt` (`shasum -a 256 -c`: both `OK`) before any pin was
  written, and both digests agree with what GitHub reports for the asset. Enforcement was then proved by negative
  control rather than assumed, and the two package managers attach the digest to different places. `pip` enforces
  the `#sha256=` fragment directly: `pip install` against the pinned URL with a wrong fragment refuses with
  `THESE PACKAGES DO NOT MATCH THE HASHES` and prints the true `9784338b…` (re-checked on Python 3.14.7 / pip 26.3,
  where the same URL with the correct fragment installs). `npm ci` enforces the **lockfile's `integrity` field**
  against the bytes it fetches, and reports `EINTEGRITY` with the true
  `sha512-aiWZqvRUrPHu510HdaVviG+gbh1P/5h9kQSoAwz3eohrxu520DFkpZLBoB1MWcMmSkm2Ec39uyyEvM7dVSdUQA==` when they
  disagree. The `sha512` fragment in the `package.json` dependency URL is **resolution metadata**, never an
  independent install-time check: npm compares it with the lock entry's recorded `resolved` URL to decide whether
  the resolution is still current, and when the two differ it re-resolves the dependency and re-derives the digest
  from the fetched bytes. A spec-fragment edit that leaves the lock untouched therefore still installs — not
  because the spec takes precedence, but because that path never reaches verification. This corrects the first
  revision of this register entry, which had the mechanism inverted; the correction is a prose fix only and both
  pins are unchanged. Recorded on the declared default toolchain (node `v24.21.0`, npm `11.19.0`), every row a cold
  `npm ci` against a fresh cache over an unmodified copy of `ts/package.json` + `ts/package-lock.json`, tampering
  only the `@theory-cloud/tabletheory-ts` entry with a well-formed but wrong `sha512`:

  | `package.json` fragment | lock `integrity` | lock `resolved` fragment | `npm ci` |
  | --- | --- | --- | --- |
  | true | true | true | exit 0, 191 packages |
  | true | **wrong** | true | **exit 1 `EINTEGRITY`** — wanted wrong, got true |
  | true | true | **wrong** | exit 0 — re-resolved from the spec URL |
  | true | **wrong** | **wrong** | exit 0 — re-resolved from the spec URL |
  | **wrong** | true | true | exit 0 — re-resolved from the spec URL |
  | **wrong** | **wrong** | true | exit 0 — re-resolved from the spec URL |
  | **wrong** | **wrong** | **wrong** | **exit 1 `EINTEGRITY`** — wanted wrong, got true |
  | **wrong** | **wrong** | **wrong**, plus the lock's root-dependency copy | **exit 1 `EINTEGRITY`** |

  The deciding comparison is the spec fragment against the lock's `resolved` fragment: when they agree the lock is
  authoritative and `integrity` is enforced against the fetched bytes, and when they disagree npm treats the
  dependency as changed and re-resolves it. The tarball pin is genuinely verified on install, and the **lock is the
  enforcing copy** — a tampered lock `integrity` is the edit `npm ci` actually reports.
- **What 7.0.2 changes, and why AppTheory needed no adaptation.** The release body is a bare stable promotion of
  `v7.0.2-rc`, so the change set was read from `compare/v7.0.1...v7.0.2` (58 commits). Two classes matter:
  most of it hardens TableTheory's own `multi-tenant` example and testimony; the one runtime consequence is
  **release-state transitions now require an expected version in all three runtimes** — a transition that omits it is
  refused before submission instead of writing unconditionally, and the version must resolve to the model's version
  role. That is a deliberate fail-closed behaviour change for callers that omitted the version. **AppTheory is not
  such a caller.** It never touches `TransitionAppendEvent` or any release-state transition API; the only
  `ReleaseState` strings in the tree are a DynamoDB *table name* inside event-source fixtures and the tests that read
  them (`runtime/event_workloads_test.go`, `contract-tests/fixtures/event-sources/*`). `go build ./...`,
  `go vet ./...`, the full Go suite, the TypeScript check/build/test and the Python suite pass with no source change,
  no exported name, signature, tag or attribute name moves, and no API snapshot line changes.
- **The dependency backlog that was consolidated, not stacked.** Four open dependabot PRs (#1380 go-root, #1381
  ts-runtime, #1382 cdk-constructs, #1383 github-actions) were reproduced from current staging with normal
  package-manager commands and left open. Their heads were stale, so each group was re-resolved against the registry
  as of this change rather than cherry-picked: aws-sdk-go-v2 `v1.49.0` / `sts v1.55.0` (bot: `1.48.1` / `1.53.1`),
  `@aws-sdk/*` `^3.1186.0` (bot: `^3.1179.0`), `@typescript-eslint/*` `^8.75.0` (bot: `^8.74.0`), `jsii-rosetta`
  `6.0.29` (bot: `6.0.27`), `ruby/setup-ruby` `v1.348.0` (bot: `v1.346.0`), `aws-actions/configure-aws-credentials`
  `v6.3.2` (bot: `v6.3.1`). Group membership was preserved exactly — no package joined a group, and `aws-lambda-go`,
  `zap`, `testify`, `rapid`, `ulid`, `jsii`, `aws-cdk-lib` and `constructs` were not touched. Every action pin stays an
  immutable commit SHA with the reviewed tag in the trailing comment; both targets are the tagged commits themselves,
  so no floating ref was introduced. `scripts/verify-theorycloud-publish-workflow.sh` asserts the
  configure-aws-credentials pin exactly, so it moved in the same change.
- **The go-root refresh had to land before the TableTheory pin, and that ordering is load-bearing.** 7.0.2's own
  `go.mod` requires exactly the aws-sdk-go-v2 versions the group refresh had just installed. Doing the pin first made
  `go get` drag MVS minimums into the pin commit (a 46-line `go.mod` diff for what should be a one-line pin move);
  doing the group first leaves the pin commit as one `require` line and two `go.sum` lines. Same end state, cleaner
  per-commit reviews.
- **`addressable` 2.9.2 -> 2.10.0 closes the 14 `docs/Gemfile.lock` advisories** (#214-#227, all low/medium, all
  patched at 2.10.0). Regenerated with `bundle lock --update addressable --conservative` on the CI's own runtime
  (`ruby:3.3`, Bundler `2.5.22` — the version recorded in the lock's `BUNDLED WITH`), so the diff is exactly one gem
  line. `--conservative` is load-bearing: a plain update also raised `public_suffix` `7.0.5` -> `7.1.0` although 2.10.0
  still declares `public_suffix (>= 2.0.2, < 8.0)`, so the raise was resolver drift rather than a requirement.
  Proved on the real build path with `BUNDLE_FROZEN`/`BUNDLE_DEPLOYMENT`: install succeeds, `Addressable::VERSION`
  reports `2.10.0`, and `bundle exec jekyll build` completes. `PLATFORMS` and `BUNDLED WITH` are unchanged.
- **The bundled minimatch exception (E6) is unchanged, and the blocker was re-checked live.** All 25 remaining
  `GHSA-3924-r96c-gp9w` alerts (one advisory, 25 lockfiles) are `inBundle` copies at
  `node_modules/aws-cdk-lib/node_modules/minimatch` — there is no standalone `node_modules/minimatch` node in any
  cdk or example lockfile, so no lockfile edit can reach them. `ts/package-lock.json` is the only graph that carries a
  standalone copy, and it already resolves `11.0.10` through the `overrides` block, which is why the 26th occurrence
  from the dispatch inventory no longer appears. The upstream blocker was verified live on 2026-12-08:
  `npm view aws-cdk-lib version` answers `2.278.0` (published 2026-11-20, still the newest), and its tarball still
  bundles `minimatch 11.0.9`, so no installable `aws-cdk-lib` clears the fixed `11.0.10`. E6 therefore keeps its
  `recheck_by` (2026-12-14) and its lockfile-local removal condition verbatim — not widened, not renewed, not
  dismissed. `scripts/verify-cdk-audit.sh` re-passes and prints `exception-applied: cdk-bundled-minimatch-ghsa-3924`.
- **Synth hashes.** Six of the 26 pinned templates moved — exactly the set whose staged asset closure contains the
  TableTheory code, the same six as the 7.0.1 register:

  | Stack | Old | New |
  | --- | --- | --- |
  | `AppTheoryHelloWorldGo` | `173a853e…` | `02d11124…` |
  | `AppTheoryHelloWorldTs` | `efb242ba…` | `d71cc574…` |
  | `AppTheoryMultilangDemo` | `8c3bdb9b…` | `a9bfac00…` |
  | `AppTheoryMicrovmControllerDemo` | `5ebee55b…` | `32edb672…` |
  | `AppTheoryS3VectorsSemanticSearch` | `339c6e3d…` | `f83c060e…` |
  | `AppTheoryLocalMcpAuthFacade` | `7fe26899…` | `f5996c5d…` |

  The other 20 kept their hashes, `AppTheoryHelloWorldPy` among them. The values were produced by the canonical gate
  itself (`scripts/verify-cdk-synth.sh`), not by hand, and the hash was shown to be `SOURCE_DATE_EPOCH`-independent
  (two epochs 25 hours apart synthesize byte-identical templates), so the snapshot does not silently depend on the
  commit time the gate derives from `HEAD`. Unlike the previous two registers this change did **not** diff the moved
  templates leaf by leaf against a base-tree synthesis: the archive of the base commit could not install its own
  `file:../../../cdk` dependency reliably and was abandoned rather than reported. The structural claim rests on a
  stronger fact instead — no CDK source changed at all: `npm run build` (jsii) over `cdk/` produced zero drift in
  `cdk/lib`, `cdk/.jsii`, `cdk-go/` and `cdk/dist`, so every template difference must come from the asset closure,
  which is exactly the two leaves (`Properties/Code/S3Key`, `Metadata/aws:asset:path`) the earlier registers recorded.
- **No version literal changed.** `VERSION` stays `7.7.0` and both release manifests stay `7.7.0`. A patch pin move
  does not force an AppTheory release or a version bump, and the public-API consequence of the v7 line remains the one
  already recorded in `UPGRADING.md`.
- **Evidence.** Every gate whose scope projection contains `go.mod`, `go.sum`, `ts/`, `py/`, `examples/`,
  `docs/Gemfile.lock`, `cdk/` or the `securityInputs` list was re-collected on the final tree through the sanctioned
  lanes, and the rubric was recorded last, alone, on the resulting clean tree.

## Refresh register (2026-12-13, AT-CDK2279)

The exact AWS CDK peer/dev pin moved from `2.278.0` to `2.279.0` in `cdk/package.json`, in all 24
`examples/cdk/*/package.json` manifests, and in the three `templates/apptheory-init/*/package.json.tmpl` files; the cdk
and example lockfiles, `cdk/.jsii`, and the generated `cdk-go` bindings were regenerated through the repository's own
scripts (`npm install`, `npm run build`, `scripts/update-cdk-generated.sh`). The peer stays exact. No runtime package,
version literal, or compatibility range changed.

- **Physical package verification.** The public `aws-cdk-lib@2.279.0` tarball was downloaded from the npm registry and
  its SHA-1 (`6352066c2880fe32c38b61b566a71bd9628b1ca9`) and SHA-512
  (`beYzen9rzw7GAtLypYJAC3jEGlH9jLtI0bx/dHt2EP74nZhvd3dJGSsUGSfxYRPzMo1ZngxMQKQEd/7/opUDNg==`) matched the
  registry metadata exactly. Its `bundleDependencies` names `minimatch`, its own `minimatch` range is `^11.0.12`, and
  the extracted tarball carries exactly one `node_modules/minimatch` at **11.0.12**, with `brace-expansion 5.1.4`
  and `balanced-match 4.0.4`. The same measurement was repeated on the outgoing `2.278.0` tarball (integrity
  `E5OfaAeWGpZk9TWUodhsNLLCPzM8ObydK5BewEgfOGwYt6UA+8po/+SyLLuFr4DoSjw17vMZg9eCNP6nlymNJg==`, matching the
  registry) and confirms it bundles `minimatch 11.0.9` with `brace-expansion 5.0.13`.
- **E6 retired.** The bundled-minimatch exception's removal condition - "the pinned `aws-cdk-lib` bundles
  `minimatch >= 11.0.10`" - was met, so the record, its `recheck_by`, and its lockfile-local removal probe were
  removed. The bundled-graph anchor now asserts the fixed graph positively: `aws-cdk-lib` 2.279.0, exact
  `minimatch 11.0.12`, never below GHSA-3924-r96c-gp9w's `11.0.10` floor, and `brace-expansion 5.1.4`. The checkers'
  self-tests prove both directions: a bundled `11.0.9` fails the anchor and a bundled `11.0.12` satisfies it.
- **The other two records re-proved and renewed.** The registry was read on 2026-12-13 for both: the latest published
  `braces` is still **3.0.3** (published 2024-05-21T08:59:11.390Z, full version list ends there) and the latest
  published `picomatch` is still **4.0.7** (published 2026-08-24T14:36:23.690Z, full version list ends there), so no
  patched release of either exists and both removal conditions stay unmet. E2 (`jsii-toolchain-braces`) and both E5
  records (`cdk-dev-picomatch`, `ts-dev-picomatch`) were therefore renewed under the operator's standing exception
  policy of 2026-12-07 with `recheck_by` moved from 2026-12-14 to **2027-01-12**: evidence and date changed, scope
  (advisory, package, version, node) unchanged. Neither node moved with the pin - `cdk/package-lock.json` still
  resolves exactly one dev `braces@3.0.3` and `picomatch@2.3.2`, and `ts/package-lock.json` still resolves one dev
  `picomatch@4.0.7`.
- **Audit.** `scripts/verify-cdk-audit.sh` passes with no exception applied at all (`reviewedExceptions: []`) and the
  anchor reporting 2.279.0 / 11.0.12 / 5.1.4; `npm audit` in `cdk/` reports `found 0 vulnerabilities`.
- **Synth drift.** Two templates moved and every changed line is an asset identity only: the `aws-cdk-lib`
  `AwsCliLayer` zip that `BucketDeployment` installs, which moves because `@aws-cdk/asset-awscli-v1` moved 2.2.297 ->
  2.2.298. `ssr-site` (`1c432fe2…` -> `399c8db0…`, three `AwsCliLayer` resources) and
  `ssr-only-provided-assets-site` (`fb43a448…` -> `a8439e22…`, one). Each diff is `Properties/Code/S3Key` and
  `Metadata/aws:asset:path` on those resources and nothing else; no CloudFormation resource, property, IAM statement,
  route, or output changed. The other 24 example stacks kept their hashes, `local-resources` included, so the
  `AwsCustomResource` provider asset is unchanged. This is offline synth evidence, not deployment proof.
- **Consumer consequence.** A consumer that stays on `2.278.0` is unaffected until it moves. A consumer that installs
  this package's next release satisfies the exact `aws-cdk-lib 2.279.0` peer with no `--force` and no
  `--legacy-peer-deps`.
