# AppTheory Versioning + Release Policy (GitHub Releases Only)

Goal: match TableTheory’s distribution model while shipping Go/TypeScript/Python from one monorepo.

Status: frozen for milestone `M11` (`SR-RELEASE` R0).

## Principles

- **Git tags are the version:** the repo tag `vX.Y.Z` is the shared version for Go/TS/Py.
- **GitHub Releases are the source of truth:** assets attached to a release are how TS/Py are installed.
- **No registry publishing:** do not publish to npm or PyPI; avoid dangerous tokens.
- **Version alignment is enforced:** CI fails if Go/TS/Py disagree on version.
- **Prefer deterministic builds:** pinned tools where possible; reproducible artifacts; checksums for release assets.

## Branch model

- `staging` is the integration branch (all day-to-day work lands here first).
- `premain` is the prerelease branch (RCs like `vX.Y.Z-rc.N`).
- `main` is the stable release branch (stable tags like `vX.Y.Z`).

Release flow (TableTheory pattern):

- **staging → premain**: merge a PR from `staging` into `premain` to start the prerelease pipeline.
  - The `Prerelease PR (premain)` workflow opens/updates a **release-please PR** (branch `release-please--branches--premain`).
  - If no generated RC PR is open after that workflow, the lane fails; Release Please no-op is not a successful skip.
  - **Merging the release-please PR** is what cuts the RC tag + GitHub prerelease.
- **premain → main**: merge a PR from `premain` into `main` to promote an RC line to stable.
  - The `Release PR (main)` workflow aligns stable releases to the premain RC baseline (via `release-as`), then opens the stable
    release-please PR.
  - If no generated stable PR is open after that workflow, the lane fails; Release Please no-op is not a successful skip.
  - **Merging the stable release-please PR** cuts the stable tag + GitHub release.
- The release-pr workflows ignore pushes whose head commit is the merged `release-please--branches--*` branch, so cutting a
  release does not immediately open the next release PR again.
- **post-release sync**: open a human PR from `main` into `staging` so the next cycle starts from the latest stable baseline.
  There is no CI direct-push sync/backmerge automation.

Important: release automation is driven by **Conventional Commits**. Commits typed as `fix:` / `feat:` are treated as user-facing
and will advance the release line; `chore:` commits may be ignored by release-please. If a change must ship, prefer `fix(<scope>): ...`
or `feat(<scope>): ...` (this matches TableTheory’s release flow expectations).

Note: milestone-style commit prefixes like `M1:` / `M2:` / ... are **not** treated as user-facing by release-please. If milestone work
must ship in the next RC/release, use conventional commits such as `feat(M1): ...` / `fix(M1): ...` (or add a single `feat(<scope>): ...`
"release marker" commit that summarizes what should ship).

## Troubleshooting

- If a prerelease/release PR was merged but no new `vX.Y.Z-rc...` (or `vX.Y.Z`) tag exists, check the corresponding GitHub Actions run:
  `Prerelease (premain)` or `Release (main)`.
- The release workflows may recover failed *draft* release assets, but they do not create manual tags or mutate published releases.
  After fixing the underlying build/gate, re-run the workflow or merge the next generated Release Please PR.

## Branch/version invariants (enforced)

AppTheory follows the TableTheory invariant set so prereleases cannot get “stuck” on an old semver track:

- `premain` must stay aligned to the latest stable version on `main`:
  - `.release-please-manifest.json` on `premain` must match `main`.
  - The prerelease track in `.release-please-manifest.premain.json` must not be behind `main`’s stable semver base.

These are enforced by release hygiene and the staging rubric via:

- `bash scripts/verify-branch-release-supply-chain.sh`
- `bash scripts/verify-branch-version-sync.sh`
- `bash scripts/verify-ci-rubric-enforced.sh`
- `bash scripts/verify-release-workflows.sh`

## Version scheme

- Stable releases: `vX.Y.Z`
- Pre-releases: `vX.Y.Z-rc.N` (recommended)

Public stable release line:

- AppTheory is on the v1 stable release line; `main` cuts immutable stable releases such as `v1.14.0`.
- The corresponding prerelease line starts on `premain` as `vX.Y.Z-rc.1` for the next release candidate train.

Breaking changes:

- A `!` marker is breaking intent, not a version decision. The release line is declared in
  `.github/release-lane.json` (`releaseLines.<premain|main>.maxBump`), and the generated release candidates are
  computed from it by `scripts/compute-release-line-version.sh`, so a marker never moves the major by itself and
  no `Release-As:` footer is required to hold the 7.x line.
- If the contract changes, the contract fixtures must change in the same release.
- A deliberate major is a declared change to `maxBump` on both lanes, documented with its consumer action; see
  the "Release line versioning" section of `docs/release-process.md`.

## Release assets (required)

Each GitHub Release must attach:

- TypeScript runtime tarball (`npm pack` output from `ts/`)
- TypeScript CDK tarball (`npm pack` output from `cdk/`)
- Python runtime wheel + sdist (built from `py/`)
- Python CDK wheel + sdist (built from `cdk/` via jsii/pacmak)
- Checksums (at least SHA-256) for each attached asset (see `dist/SHA256SUMS.txt`)

## Install guidance (from release assets)

TypeScript:

- Runtime:
  - Download `theory-cloud-apptheory-<version>.tgz` from the GitHub Release.
  - Install via file path: `npm i ./theory-cloud-apptheory-<version>.tgz`
- CDK (jsii constructs):
  - Download `theory-cloud-apptheory-cdk-<version>.tgz` from the GitHub Release.
  - Install via file path: `npm i ./theory-cloud-apptheory-cdk-<version>.tgz`

Python:

- Runtime:
  - Download the wheel from the GitHub Release.
  - Install via file path: `pip install ./apptheory-<version>-py3-none-any.whl`
- CDK (jsii constructs):
  - Download the wheel from the GitHub Release.
  - Install via file path: `pip install ./apptheory_cdk-<version>-py3-none-any.whl`

Go:

- Install by tag: `go get github.com/theory-cloud/apptheory@v1.14.0` (or the exact stable/RC tag being evaluated).
- CDK Go bindings live under `github.com/theory-cloud/apptheory/cdk-go/apptheorycdk`.

## CI/CD rules (no dangerous tokens)

- No npm publish tokens or PyPI tokens.
- Use `GITHUB_TOKEN` with minimal permissions required to create releases and attach assets.
- Default to “fail closed” when a verifier cannot run due to missing pinned tooling.

## Reproducing release artifacts (local)

To reproduce release assets from a tag:

- Checkout the tag: `git checkout vX.Y.Z` (or `vX.Y.Z-rc.N`).
- Fetch `origin/main`, `origin/premain`, and tags, then run `scripts/verify-release-branch.sh vX.Y.Z`.
- Run `scripts/verify-version-alignment.sh` and `make build` to build the TS tarballs and Python wheel/sdists.
- Run `scripts/generate-checksums.sh` to produce `dist/SHA256SUMS.txt`.

Artifacts are written to `dist/`.
