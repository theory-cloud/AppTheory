# Proportionate release validation

AppTheory keeps the same required checks, signing rules and release discipline,
but executes expensive proof once per real input set and per tested environment
instead of once per event. The operator authorized this execution-policy change
on 2026-11-12 and corrected it again in rework round 2 after rejecting a model
that still re-ran the same environment on every release leg. The correction
changes **where, how often, and under which environment label** proof runs. It
does not remove a check, lower a threshold, weaken a gate, alter branch
protection or accept a self-declared result.

This document is the human half of the policy. `scripts/evidence/validation-gates.json`
is the machine half; `scripts/evidence/check-policy.py`, `cmd/ci-guard`, and
`scripts/verify-runtime-floor-claims.sh` keep them aligned with the workflows and
the release-please configuration.

## Trust model

- An implementer runs the approved command set once on the final inputs, under
  the governed toolchain of a tracked proof profile, and commits sanitized
  evidence records. Independent reviewers inspect the source, the recorded
  results, trace/log digests and references, and run targeted probes. They do
  not re-run the full harness.
- CI is an **evidence verifier**, not the environment under test for portable
  source, packaging and journey claims. It verifies that the recorded proof
  applies to the exact candidate inputs and to the tracked profile. It never
  treats a record as an authenticated verdict and never executes a command named
  by a record.
- Gates are verified once, on the pull request into `staging`, because `staging`
  is what gets released and deployed. No gate-class job runs on a push to
  `staging`, `premain` or `main`, and none runs at deploy. `premain` and `main`
  only ever receive PRs from `staging` (or a generated release-please branch),
  so the tree merged there is the tree that was verified.
- The accepted provenance is ordinary cooperating implementer and reviewer
  provenance. There is no signing of test execution, no remote attestation and
  no persistent proof service.
- A fork pull request never executes a gate. It cannot carry a record produced
  here, so it fails closed with "produce evidence locally", and the pull-request
  lane keeps read-only credentials. External contributions arrive through a
  pre-arranged branch negotiated with CODEOWNERS; a codeowner carries the change
  into `staging` with locally produced evidence.
- Paired approval of the candidate remains the Factory review gate.

## Proof profiles: one claim, one environment, one proof

A **proof profile** is a tracked declaration of a supported environment: the Go
repository pin, the Node major, the Python major.minor, and the producing
OS/arch. The collector probes the real versions it runs under and refuses to
record a profile the live host does not satisfy.
Verification compares the recorded environment with the tracked profile
declaration, never with the verifier runner.

A platform-bound gate may also declare tracked `fallbackProfiles`: explicit
alternate producers of the same claim. `default` (darwin/arm64) is the approved
producing host for the local journey and build proofs; `deterministic-builds`
additionally supports `linux-x64` so a Linux producer records its own truthfully
labeled proof. A fallback is never a caller wildcard: it is a
declared profile of that gate, the record names the environment that really ran,
and a host that satisfies neither profile refuses to execute.

| Profile | Go | Node | Python | Producing host | Used by |
| --- | --- | --- | --- | --- | --- |
| `default` | `go1.27.5` | 24 | 3.14 | darwin/arm64 (approved producing host) | every product gate, packaging and journey proof |
| `floor-node22` | `go1.27.5` | 22 | 3.12 | linux/x64 (intended CI floor) | `ts`, `cdk-go-drift` |
| `floor-py3.12` | `go1.27.5` | 24 | 3.12 | linux/x64 | `py` |
| `floor-node22-py3.12` | `go1.27.5` | 22 | 3.12 | linux/x64 | `contract-tests` |
| `floor-node22-py3.14` | `go1.27.5` | 22 | 3.14 | linux/x64 | `contract-tests` |
| `floor-node24-py3.12` | `go1.27.5` | 24 | 3.12 | linux/x64 | `contract-tests` |
| `node26-py3.15` | `go1.27.5` | 26 | 3.15 | linux/x64 (intended CI floor) | `ts`, `py`, `contract-tests`, `cdk-go-drift`, `consumer-install` |
| `linux-x64` | `go1.27.5` | 24 | 3.14 | linux/x64 (CI fallback producer) | `deterministic-builds` |

A record is bound to exactly one profile (`gov-infra/evidence/proportionate/<gate>/<profile>.json`)
and stores the raw probed environment it ran in. A profile proves a claim once
for a given input set; every later release event for the same inputs reuses it,
so an expensive command is executed once per profile per input set, zero repeats.
A changed runtime floor or a changed input invalidates only that profile. Node 24
never proves Node 22: a floor profile must be produced under that floor.

### The four claim kinds, kept distinct

1. **Portable source/functional proof** (`go`, `unit`, `ts`, `py`,
   `contract-tests`, `cdk-go-drift`, `rubric`, `security-refresh`). It binds only
   the toolchains its commands use. The record discloses the host it ran on, but
   the claim is about the source and the toolchain version, so a macOS-produced
   record verifies on GitHub Ubuntu and no second full harness is needed merely
   to change the label to Linux.
2. **Local journey proof** (`examples-local`) and **build reproducibility**
   (`deterministic-builds`). These claims are platform-bound: the profile must
   match the declared OS/arch. CI verifies the claim for the producing host its
   record names and says so; it does not claim Linux execution from a macOS
   proof. `deterministic-builds` declares `linux-x64` as a producing profile, so
   a Linux CI runner that executes the real build labels the record Linux
   instead of borrowing the macOS label. `examples-local` has no supported Linux
   producer yet: its CI job either reuses a committed macOS-arm64 record or runs
   the harness without producing a record, and that remains an honest gap.
3. **Floor compatibility proof.** One profile per tested environment. The
   dedicated latest/latest job set uses `default`; each lower-floor matrix cell
   names its own profile. A cell that shares a claim with an already-proven
   profile verifies instead of re-executing.
4. **Linux release artifact construction.** The publisher builds real release
   assets on Linux once at release. It is a separately named artifact-production
   operation, not a repeat of the source rubric, contract corpus or examples
   harness, and it is never replaced by a profile record.

### Collecting a profile

On this Factory host every build, test and collection command runs through the
governed toolchain manager; ambient interpreters are not an acceptable
substitute, because the probe records what actually ran:

```bash
# Show the real versions the governed toolchain would record.
tc-toolchain exec frameworks/AppTheory -- \
  python3 scripts/evidence/validation_evidence.py probe

# Default producing-host profile (Go comes from the go.mod pin). This enumerates
# coverage; a first collection must use the prerequisite and ordering sequence
# below, not treat this single command as a guaranteed clean bootstrap.
tc-toolchain exec frameworks/AppTheory --node 24.21.0 --python 3.14.7 -- \
  scripts/evidence/collect.sh --all --profile default

# One floor profile, under the governed floor toolchain.
tc-toolchain exec frameworks/AppTheory --node 22.23.3 --python 3.12.14 -- \
  scripts/evidence/collect.sh --gate ts --profile floor-node22
# The newest supported lines, under their own governed toolchain. A record for
# this profile is never produced by a host that does not run them.
tc-toolchain exec frameworks/AppTheory --node 26.13.1 --python 3.15.2 -- \
  scripts/evidence/collect.sh --gate contract-tests --profile node26-py3.15
tc-toolchain exec frameworks/AppTheory --node 24.21.0 --python 3.12.14 -- \
  scripts/evidence/collect.sh --gate py --profile floor-py3.12
tc-toolchain exec frameworks/AppTheory --node 22.23.3 --python 3.12.14 -- \
  scripts/evidence/collect.sh --gate contract-tests --profile floor-node22-py3.12
```

`tc-toolchain` is `/Users/theorycloud/AgentSpace/factory/scripts/tc-toolchain`.
The manager must also supply the repository Go pin from `go.mod`; if its Go
selection is stale, that is a blocker to report, not a reason to collect under
an ambient Go. The same manager entry point is used for every local test run.

### First-collection prerequisites

`examples-local` runs its Python harness directly, so the pinned harness
dependencies must be installed in the interpreter that runs it:
`scripts/local/requirements-examples.txt` plus the Chromium build fetched by
`python -m playwright install chromium`. Build an isolated virtual environment
from the governed Python and put its `bin` first on `PATH` for the collection.
Do not install into the sealed toolchain store: that runtime tree is read-only
and is not a dependency target.

```bash
tc-toolchain exec frameworks/AppTheory --node 24.21.0 --python 3.14.7 -- \
  python3 -m venv /path/to/apptheory-examples-venv
/path/to/apptheory-examples-venv/bin/pip install -r scripts/local/requirements-examples.txt
/path/to/apptheory-examples-venv/bin/python -m playwright install chromium
```

Then run the collector with that environment first on `PATH`, for example:

```bash
tc-toolchain exec frameworks/AppTheory --node 24.21.0 --python 3.14.7 -- \
  bash -c 'export PATH=/path/to/apptheory-examples-venv/bin:"$PATH"; scripts/evidence/collect.sh --all --profile default'
```

Without these prerequisites the harness rows fail as named requirement errors
(for example the edge-gateway encryption row, the shared-plane botocore row and
the local-TLS Playwright rows). That is an environment failure to fix, not a
product failure to record as the product's verdict.

If a profile cannot be produced on the current host (for example the requested
Node major is not selected), collection fails closed with the exact mismatch.
Where the CI job's own host satisfies a declared profile (or a tracked fallback
of that gate), the job executes the real command once and writes the record for
the environment it actually ran in (see below), so one committed record makes
every later leg reuse it. A profile with no record is never treated as proven;
a gate whose host fits no declared profile refuses instead of inventing one.

A matching record is reused on GitHub Ubuntu because verification never consults
the runner's own Node/Python/OS for a portable claim: it checks the record
against the tracked profile. The record keeps the raw producer environment so
reviewers see the truth, and a record whose environment does not match its
declared profile is rejected.

## Incremental collection

`scripts/evidence/collect.sh` is incremental by default. It inspects the
existing gate records for the requested profile first, then schedules only
missing, failed, stale or affected work:

```bash
# Enumerate the required coverage on a committed tree; execute only what is
# missing or affected (see the first-run sequence below).
scripts/evidence/collect.sh --all --profile default

# Re-run one gate only when its declared input scope changed.
scripts/evidence/collect.sh --gate go --profile default

# Show the schedule without executing anything.
scripts/evidence/collect.sh --all --profile default --dry-run

# Explicit override: ignore applicable records and execute. Never the default.
scripts/evidence/collect.sh --all --profile default --force

# Bound parallelism lower than the tracked conservative default.
scripts/evidence/collect.sh --all --profile default --jobs 1
```

`--all` enumerates the required coverage for the selected profile. It does not
unconditionally re-execute every command. A second run over unchanged inputs
executes **zero commands**, including across interrupted sessions when completed
records remain applicable. `--force` is the only way to re-execute applicable
proof, and it is never the documented default.

Each gate records its own **declared input scope**. Product gates ignore
documentation, `gov-infra/`, workflow and tooling changes; the full rubric
includes them because its docs and governance checks read them. A changed input
inside a gate's scope invalidates that gate only. A file that matches no product
scope and no declared non-product path is an unknown input: every product gate
falls back to broad execution and the verifier refuses to reuse a record.

## Bounded parallel scheduler

Independent gates overlap; conflicting filesystem/build-output/Docker work
serializes through explicit tracked resource groups. A gate may declare several
groups (a command that writes the repository while running Docker holds both).

| Gate | Resource groups | Depends on | Input scope |
| --- | --- | --- | --- |
| `go` | `cpu` | — | Go modules, contract runners, examples |
| `unit` | `cpu`, `repo-write` | `go` | Go unit selection, TypeScript tests, Python tests |
| `ts` | `repo-write` | `deterministic-builds` | `ts/`, dist drift and pack scripts |
| `py` | `repo-write` | `deterministic-builds` | `py/`, Python build script |
| `contract-tests` | `cpu`, `repo-write` | — | fixtures, API snapshots, runtime surfaces |
| `cdk-go-drift` | `repo-write` | — | `cdk/`, `cdk-go/`, generation scripts |
| `consumer-install` | `cpu`, `network`, `repo-write` | — | `ts/`, `py/`, `cdk/`, `templates/`, consumer fixtures and gate script |
| `deterministic-builds` | `cpu`, `repo-write` | — | packaging inputs and scripts |
| `examples-local` | `docker`, `repo-write` | — | examples, local harness, synth proof |
| `security-refresh` | `network` | — | dependency manifests and scan script |
| `rubric` | `repo-write` | `go`, `unit`, `contract-tests`, `cdk-go-drift`, `deterministic-builds` | all source, docs and governance inputs |

The tracked default is two workers. `cpu` admits two Go-family jobs; every
filesystem/build writer shares the single `repo-write` resource group, so the
examples harness, package scripts and jsii builds never write the same outputs
concurrently. Docker and network work can overlap with CPU work. Resource
serialization is the prevention mechanism for shared outputs; input-change
detection is a separate taint check, not a substitute for it.

Completed records are written atomically as each gate finishes. An interrupted
run keeps its completed records, publishes nothing for an incomplete gate and
returns a non-zero status. A restart executes only the incomplete or changed
work. Cancellation terminates every owned process group; the collector never
returns green while a child failed or leaves an owned writer running.

When a prerequisite fails or its gate is cancelled, its dependents are marked
`blocked` and are **not executed** through any fallback in that same collection.
Independent gates that already completed keep their records, and the run returns
a truthful non-zero aggregate. The next explicit run retries only the failed or
missing work.

## Composition instead of duplicated re-execution

There is exactly one dedup mechanism: composition. A gate whose coverage another
gate already produced declares `composedFrom` and exports
`APPTHEORY_EVIDENCE_REUSE`. The leaf entry point calls
`scripts/evidence/reuse-if-recorded.sh`, which verifies the named record for the
current profile against the exact candidate inputs and never executes a recorded
command. A missing, stale, mismatched or failed record falls through to the real
command, so composition can reduce repeated work but can never fabricate a pass.

The standalone `ts` and `py` packaging gates declare
`composedFrom: deterministic-builds`: those scripts run inside both determinism
passes, so when that record applies the standalone gate verifies it instead of
packing a third and fourth time. A profile or toolchain mismatch falls through to
the real packaging command.

The release-train provenance self-test and the deterministic release-cycle
regression are owned by the required `Release/security gates` job, which runs
both on every staging pull request. `make rubric` no longer repeats them: the
merge already requires that context, so a second run would duplicate a check the
branch cannot merge without.

The CDK TypeScript pack and Python build appear in the release-gates step as
`scripts/verify-cdk-packaging.sh`. At rubric nesting the wrapper declares that
the two deterministic-build passes own those two package builds; the composed
script re-checks that the verifier still runs `verify-builds.sh` and that
`verify-builds.sh` still runs both packages, then builds nothing. A forced
collection or any direct caller builds both packages for real. The control test
counts the nested invocations.

The consumed records are written into the consuming record's `consumed` list with
their scope digests and timestamps. That is the coverage attribution: a green
rubric means either the composed record verified or the real check ran inside the
rubric. Verification of a composed record also re-verifies every consumed
dependency record for the same profile against the current inputs; deleting or
changing one makes the composed record inapplicable instead of leaving a stale
green. The two-pass deterministic build unsets the reuse environment in its inner
passes, so a nested leaf can never turn the determinism proof into a no-op.

A consumed record is identified by the identity it carries, not by the identity
of the run that consumes it. When a dependency's proof sits under a profile this
run did not select, the collector and the verifier resolve the dependency's
record from its own `profile` field (with the attributed scope digest), prefer a
`PASS` record, and check the dependency's command digests and environment under
*that* profile. The current selection is tried first, so the ordinary
same-profile case is unchanged. A record that matches nothing is still not
coverage: it is executed for real rather than consumed.

## Input identity

Inputs are enumerated from `git ls-files --cached --others --exclude-standard`,
so tracked and untracked-but-not-ignored files are both covered, and the actual
working-tree bytes and modes are hashed rather than the index. Missing inputs
fail closed. The enumerator partitions every file into exactly one projection:

- **source inputs** — everything except the evidence directory and the
  release-only set;
- **release-only inputs** — the explicit version-coupled and regenerated paths
  in the registry (`VERSION`, both manifests, `CHANGELOG.md`, package manifests
  and lockfiles, `cdk/.jsii`, `cdk/lib/**`, `cdk-go/**`, example CDK lockfiles);
  a release-only path ending in `.json` is first re-serialized canonically, so
  a release lane that rewrites the document cannot stale a record by re-spelling
  it;
- **release-notes inputs** — the explicit release-history allowlist inside the
  release-only set: the changelog and the release-please manifests, which are
  projected so that release history cannot stale product proof;
- **release-derived inputs** — the explicit allowlist of artifacts the release
  lane rebuilds rather than edits: the jsii assembly and its packed npm tarball,
  projected to content so a release rename, repack or re-derived fingerprint
  cannot stale product proof while every packed byte stays bound;
- the dedicated evidence directory itself is the only evidence-content
  exclusion.

The source digest identifies ordinary proof. It is content-addressed, so the
same tree verifies across commit SHAs, branch names and evidence-only commits.
Each gate stores a scope digest computed over its declared inputs. Release-only
files inside that scope are normalized by substituting the recorded `VERSION`
literal, and the two allowlisted classes are projected to what they contribute,
so a pure version transformation stays applicable while any other edit in the
same path still invalidates the gate. A release-only `.json` document is parsed
and re-serialized canonically before the version substitution, so a release lane
that maintains it parses and rewrites it without staleing proof. A source or
documentation edit outside a product gate's scope does not invalidate that
product proof.

### Release notes are history, not input

A release appends to the changelog and moves the release-please manifest values,
and neither carries product bytes: no gate command reads the changelog, and
nothing is built, packed or published from a release-please manifest. Binding
that content is what made every `**`-scoped record go stale on a pure release
back-merge, because a newly appended section is not a version-literal
substitution. The `releaseNotes` class fixes that by narrowing those paths'
projection instead of widening normalization anywhere else:

- a changelog contributes its path and mode, never its bytes — a generated
  section, a hand edit and a reordering all project to the same line;
- a release-please manifest projects every version *value* (including a
  prerelease track or a second package that the tracked `VERSION` literal does
  not name) and keeps the structure around those values bound, so an unrelated
  edit to the manifest still fails closed.

Nothing else moved. `cdk/lib/`, `cdk-go/apptheorycdk/`, `cdk/.jsii` and the
package manifests and lockfiles keep version-literal normalization, plus the
canonical JSON projection when the file is a `.json` document: a one-byte change
in `cdk/lib/app.js` still stales every record whose scope covers it, exactly as
before. The class is a fixed allowlist in
`scripts/evidence/check-policy.py` — it has no prefixes and no patterns, the
registry must match the allowlist exactly, every entry must be a release-only
path naming one tracked file outside the product prefixes, and an entry that is
also a dependency-scan input is rejected.

What a hand edit to `CHANGELOG.md` on a staging pull request does now: it no
longer stales any record. That is deliberate and bounded. Release notes have no
runtime, packaging or publication effect; the edit is still visible in the diff
the reviewer approves; `release-delta` re-reads the generated changelog form
through `verify-release-generated-messages.sh` on the code-owner review of every
generated release pull request; and version alignment keeps reading both manifests, so a manifest
value that disagrees with `VERSION` still fails the `Version alignment` job.
The alternative — binding release history to proof — would only add a claim no
gate makes.

### Release-only JSON documents are compared after canonical projection

A release lane that maintains a JSON file as an extra-file parses the document
and writes it back, so it re-spells the file without changing it. That is not
hypothetical: release-please lists `ts/package.json` as a `json` extra-file, and
the stable v7.4.0 release commit rewrote the whole document, turning
`"AppTheory \u2014 …"` into a literal em dash. Version-literal substitution
cannot see that difference, so the 7.4.0 back-merge staled
`deterministic-builds`, `ts` (both profiles), `unit`, `examples-local` and
`rubric` for one character's spelling. The projection closes that class for
every release-only `.json` document (`ts/package.json`,
`ts/package-lock.json`, `cdk/package.json`, `cdk/package-lock.json`, the example
CDK lockfiles, and the release-please manifests):

1. the document is parsed;
2. the recorded version literal is substituted;
3. the document is re-serialized deterministically, with object key order and
   value types preserved and whitespace and escapes normalized.

Whitespace and escape spelling therefore cannot change a digest, and every
semantic difference still does: a changed description, an added, removed or
re-ordered key, a new dependency, a new script, an `exports` entry, or a changed
lockfile graph all change the digest and stale every record whose scope covers
the file. A re-ordered key list staling the record is the stricter choice: JSON
object order carries no meaning, but a reordering is a hand edit the record does
not describe, and accepting it would also accept a duplicated key in a reader
that keeps the first occurrence.

The projection is bounded and fails closed. Only release-only `.json` documents
are parsed; `cdk/.jsii` keeps its own fingerprint projection, `.toml` files keep
version-literal normalization, and no path was added to `releaseOnly`. A document
that cannot be decoded as UTF-8, cannot be parsed, repeats a key, or carries a
number outside the finite range is a hard error that names the path — never a
silent fallback to "unchanged".

`scripts/test-validation-evidence.sh` proves the class: a document re-spelled
with a literal em dash, four-space indentation and CRLF line endings keeps the
record applicable, while a non-version value change, a key addition, a key
removal, a re-ordered key list, invalid JSON and a repeated key each fail closed.

### Release-derived artifacts are bound by content, not by pack bytes

The release lane does not only rewrite version literals: `update-cdk-generated.sh`
rebuilds the CDK bindings and repacks the jsii npm tarball, so a release
*renames* `cdk-go/apptheorycdk/jsii/theory-cloud-apptheory-cdk-<version>.tgz`
and re-derives the jsii assembly `fingerprint` in `cdk/.jsii`. Both are derived
from bytes that stay bound (the CDK TypeScript sources, `cdk/lib/`, and the Go
bindings), and neither is a version literal, so version-literal normalization
alone cannot describe them. The `releaseDerived` class is the narrow fix:

- the tarball is projected to its **content**: member order, path, mode, mtime
  and content of every packed file, with the version literal normalized and the
  packed `package/.jsii` fingerprint projected exactly as the standalone one.
  The gzip framing is excluded because npm compresses with the host zlib, so an
  identical pack has different archive bytes on Linux and macOS — the same
  variation `scripts/lib/canonicalize-jsii-tarballs.py` exists to absorb. The
  file name is normalized with the same version literal, so a rename is a
  transformation, not a new input;
- `cdk/.jsii` projects only its top-level `fingerprint` value. jsii derives that
  value as the base64 SHA-256 of the sorted assembly with the field removed, so
  it is a hash of exactly the bytes that remain bound; every other byte —
  including the version, the types, the readme and the key order — stays bound.

Anything a projection does not describe stays raw and therefore fails closed:

- a tarball whose members are not regular files, whose paths are absolute or
  traversing, that exceeds the read caps, that is not a gzip/tar stream, or that
  fails to parse is bound by its raw archive bytes;
- a class that names zero or more than one file (a leftover tarball beside the
  new one) is refused outright, because a projection that covered zero or
  several artifacts would hide an input instead of describing one;
- a name whose variable segment is not a version does not match the class at all
  and stays an ordinary release-only input.

Reading the archive is itself budgeted, and the budget is charged from headers:
the walk streams members and charges the member-count and unpacked-byte budgets
from each member header *before* the reader crosses that member's payload. A
pack that declares a 512 MiB member is therefore refused after a kilobyte of
headers, not after inflating it, and a refused pack leaves the inflation bounded
by what its headers claimed — the same order `runtime/aws/artifact.go` uses for
the Go artifact reader.

### The pack is input, not truth

A tarball in the tree is not evidence about the tree; it is a claim about it.
Every `package/<rel>` member is compared — after the projections above — with
the tracked file at `<pack root>/<rel>`, the pack root being the directory of the
reviewed `jsii-assembly` entry. A member that disagrees with its tracked source,
or that has no tracked source at all in a pack carrying the tracked assembly,
raises `jsii-tarball-untrusted` naming the member and the path it disagreed
with. A legitimate repack, rename, version rewrite or fingerprint rewrite stays
projection-equal and is accepted; a hostile pack is refused by name. There is no
force flag. Because the pack is one global input of every record, a refused pack
refuses the whole snapshot: there is no partial acceptance, and no record is
produced from a tree whose pack cannot be trusted.

What a hand edit to either artifact does: it fails closed unless the edit is the
version literal alone, or — for `cdk/.jsii` — the fingerprint value and nothing
else. A hand edit to an existing tarball's packed bytes, to its member metadata,
to its member order, or to any other byte of `cdk/.jsii` changes the digest and
stales every record whose scope covers it. Binding the fingerprint is deliberate:
it is not product bytes, `verify-cdk-go-drift.sh` regenerates and compares the
bindings on every staging pull request, and a stale fingerprint with an unchanged
assembly cannot change a build, a package or a published artifact.

Nothing else moved: `cdk/lib/`, `cdk-go/apptheorycdk/*.go`,
`cdk-go/apptheorycdk/version`, the package manifests and the lockfiles still get
version-literal normalization (plus the canonical JSON projection for a `.json`
document), and no path was added to `nonProductPaths`.
The class is a fixed allowlist in `scripts/evidence/check-policy.py`: the
registry must match it exactly, each entry is one exact path or one anchored
pattern whose single `{{version}}` placeholder stays inside the file name, and an
entry that is not release-only, that is also release history, that is a
dependency-scan input, or that does not describe exactly one tracked file is
rejected.

`scripts/test-validation-evidence.sh` proves the class: a renamed and repacked
tarball with a moved fingerprint verifies with the committed record unchanged,
while a non-version byte inside a packed member, another `.jsii` field, a second
tarball and a missing tarball each fail closed.

`release-delta` performs the narrow regeneration and packaging smoke once per
changed generated artifact set. It runs on the code-owner review of a generated
release pull request, which is the one eligible event a generated release pull
request can produce: GitHub starts no `pull_request` run for a pull request the
built-in token creates or updates. For the same reason it sits behind an `if`
that admits both `pull_request` and `pull_request_review` for a generated head
into `premain` or `main`; a staging pull request never matches it, so its
staging behaviour is unchanged. It deliberately does not run the rubric,
contract corpus, examples harness or language test suites, and it executes on the
current event rather than reusing a record (its state is the generated artifact
set itself).

## Record schema

Records live at `gov-infra/evidence/proportionate/<gate>/<profile>.json` and are
tracked. Local logs live under `gov-infra/evidence/proportionate/local/` and stay
ignored; the record carries only their digest and a reference.

```json
{
  "schemaVersion": 1,
  "gate": "rubric",
  "kind": "source",
  "profile": "default",
  "verdict": "PASS",
  "reason": "",
  "recordedAt": "2026-11-12T18:00:00Z",
  "environment": {
    "go": "go1.27.5",
    "node": "v24.21.0",
    "python": "3.14.3",
    "platform": {"os": "darwin", "arch": "arm64"}
  },
  "scope": {
    "version": 1,
    "digest": "sha256:…",
    "fileCount": 3118,
    "paths": ["**"]
  },
  "source": {"digest": "sha256:…", "fileCount": 3118},
  "releaseOnly": {
    "digest": "sha256:…",
    "normalizedDigest": "sha256:…",
    "fileCount": 457,
    "version": "7.1.0"
  },
  "commands": [
    {
      "id": "rubric",
      "argv": ["make", "rubric"],
      "exitCode": 0,
      "startedAt": "2026-11-12T17:10:00Z",
      "finishedAt": "2026-11-12T17:55:00Z",
      "durationSeconds": 2700.0,
      "logDigest": "sha256:…",
      "logRef": "gov-infra/evidence/proportionate/local/rubric-rubric-….log",
      "logAuthority": "host-local",
      "inputsDigest": "sha256:…",
      "executed": true,
      "reused": false
    }
  ],
  "consumed": [
    {"gate": "go", "digest": "sha256:…", "recordedAt": "2026-11-12T17:10:00Z"}
  ],
  "reviews": [{"ref": "factory-review-…", "kind": "review-reference"}],
  "producer": {"tool": "scripts/evidence/validation_evidence.py", "registry": "validation-gates.json"}
}
```

A dependency scan adds `dependency.digest` and `scan.scannedAt` plus
`scan.maxAgeSeconds`. The tracked default is 86 400 seconds. Future timestamps,
invalid timestamps and scans older than the bound are rejected, and a stale scan
refreshes only the dependency scan.

Commands, exit codes, timestamps, log digests, per-command `inputsDigest` values,
the profile and the environment are validated strictly. Records with unknown
keys, unapproved commands, an unsupported profile, non-zero exits, malformed
digests or a `FAIL` verdict are never reused. The collector retains a failed
record honestly and exits non-zero.

`commands[].logAuthority` states how far the log digest reaches, because a
digest is only checkable when the content it names travels with the commit:

- `durable` — the commit carries the log. Verification requires the content to
  be present at `logRef` and carried by the commit, and recomputes the digest;
  a missing, uncommitted or contradicting log fails the record.
- `host-local` — the capture stays on the producing host. The capture directory
  is git-ignored on purpose (a run's log is tens of megabytes and every
  re-collection adds another), so the digest is provenance for the run that
  produced it and explicitly not a checkable claim. Verification still requires
  `logRef` to name a capture this collector could have written under
  `localLogDirectory`, still refuses present content that contradicts the digest,
  and prints in CI that its consumers cannot check the value.

A record with no `logAuthority`, an authority this verifier does not implement,
or a `durable` claim without committed content fails closed. Recording the
authority instead of inferring it is the whole point: an inferred reach is how an
unverifiable digest keeps looking checkable.

### A gate that could not run is BLOCKED, not FAIL

A gate that exits 0 records `PASS`; a gate that exits 2 records `BLOCKED` with
the gate's own reason; every other exit records `FAIL`. Exit 2 is the shape a
gate takes when a prerequisite is absent (no Docker daemon, no governed
toolchain) — the product was not exercised, so calling that a product failure
would misattribute the cause. The run's exit code follows the worst outcome, so
a block beside a failure is still a failure and nothing is softened by the
distinction. `BLOCKED` is a legitimate record *shape* and an illegitimate
*proof*: the verifier accepts it and refuses to consume it, exactly as it
refuses a `FAIL`, and prints the recorded reason so the missing prerequisite is
the visible finding rather than a row that silently reads red.

Records written before the scope-binding change lack `scope` and
`commands[].inputsDigest`. They are historical provenance, not reusable proof:
the verifier reports them as unsupported and the collector recollects the
affected gate. It does not edit an old record into a new pass.

## Workflow

```bash
# Enumerate every approved gate on a committed, clean tree (later incremental
# runs; the first-run sequence is above).
scripts/evidence/collect.sh --all --profile default

# Or only the gates affected by a follow-up source fix.
scripts/evidence/collect.sh --gate go --gate ts --profile default

# Verify without executing anything named by the record.
scripts/evidence/verify.sh --gate rubric --profile default

# The CI entry point: verify the record or fail with the local collection
# command. It has no execution path.
scripts/evidence/verify-gate.sh --gate rubric --profile default

# Add reviewer references after review without invalidating input identity.
python3 scripts/evidence/validation_evidence.py finalize --gate rubric --profile default --review-ref factory-review-1234
```

Review references are recorded after the reviewers can see the candidate, so
finalization never demands future review IDs. Adding references or any other
evidence-only file does not change the scope digest. Signing applies to the
evidence-only commit like any other commit.

Collection requires the source to be committed first and a clean worktree
outside the dedicated evidence directory. The first collection writes
machine-produced records as uncommitted files, and the rubric's
`candidate-build` self-test requires an empty `git status`. A single `--all` run
that includes `rubric` is therefore not a guaranteed clean bootstrap. Use the
practical first-run sequence:

1. Collect the non-rubric gates for the profile by repeating `--gate` for
   `go`, `unit`, `ts`, `py`, `contract-tests`, `cdk-go-drift`,
   `consumer-install`, `deterministic-builds`, `examples-local` and
   `security-refresh`.
2. Make the normal signed evidence commit with those records.
3. Collect only `rubric` on the now-clean tree:
   `scripts/evidence/collect.sh --gate rubric --profile default`.
4. Commit the rubric record the same way.

Later incremental runs reuse every committed record and execute zero commands
when the inputs are unchanged; `--all --profile <id>` then enumerates the
coverage and reports only genuinely missing, failed, stale or affected work. A
source fix after review invalidates only the affected gates and profiles;
recollect those, or run `--all --profile <id>` on the committed tree and let the
scheduler decide.

## The CI verifies the record and never executes a gate

`scripts/evidence/verify-gate.sh` is the CI entry point, and verification is the
only thing it does. It verifies the requested tracked profile, then the gate's
declared `fallbackProfiles`, then a `composedFrom` record whose scope covers the
same command set. When nothing applies it prints the exact
`scripts/evidence/collect.sh --gate <gate> --profile <profile>` command and exits
non-zero with "produce evidence locally". There is no execute fallback, no
force switch and no fork exception.

The local record builder behind that command (`validation_evidence.py run`, and
`collect.sh` above it) uses the same record builder, schema, atomic write and
verifier as collection:

- it validates the live probe against the requested tracked profile before
  running anything, and refuses with the exact mismatch when the host cannot
  truthfully produce it; a gate may declare tracked fallback profiles (for
  example `linux-x64` for `deterministic-builds`), and the record is labeled
  with the profile that really ran;
- it snapshots the declared inputs before and after the run, and marks the
  record FAIL ("relevant inputs changed during the run") when they differ;
- a failed command writes a retained FAIL record and returns nonzero; a
  cancelled run writes no record and returns a signal exit; a successful run
  re-checks that its own record verifies on those exact inputs and profile
  before claiming PASS;
- a forced run (`run --forced`) sets `EVIDENCE_FORCE_EXECUTE=true` for the leaf
  commands, so it cannot consume another gate's nested proof and then claim
  composition; the generated release delta smoke is the one CI step that runs
  this way;
- an unclassified input (neither release-only, nor in any gate scope, nor a
  declared non-product path) is refused instead of being recorded as a reusable
  PASS.

A second identical run therefore verifies the record and executes zero
commands. Records are never written by the verifier and never edited into a new
result, and CI never produces a record to upload: the record is committed by the
steward in a records-only commit, and CI only reads it.

## Applicability summary in CI

Every evidence-aware job prints one unambiguous line and a job-summary entry:

- `gate <id> (profile <id>): evidence-verified (no command executed in this run)`; or
- `gate <id> (profile <id>; requested <id>): evidence-verified (tracked fallback profile; no command executed in this run)`; or
- `gate <id> (profile <id>): evidence-verified (composed from <gate>; no command executed in this run)`; or
- `gate <id> (profile <id>): no applicable evidence record (<reason>)` followed by
  `produce evidence locally: run 'scripts/evidence/collect.sh --gate <gate> --profile <profile>' ...`.

The staging required evidence contexts are named for the evidence they verify:
`Rubric evidence` and `Examples harness evidence`. A green
state means the recorded proof was verified for the candidate inputs and the
tracked profile, not that the command was executed in that run. When no committed
record applies, the job is red and names the local collection command; a red job
is the missing-proof signal, never a silent pass.

The PR lane runs workflow code from the candidate. That is acceptable because
all PR-lane permissions are read-only, the verifier never executes record
contents, and paired review inspects the workflow and evidence diff. Privileged
release operations run only from protected branches.

## Execution matrix

| Leg | Event | Old behavior | New behavior |
| --- | --- | --- | --- |
| `pr-staging` | pull request → staging | every job executes on the merge ref | every product job verifies the committed record for its tracked profile; nothing executes, and a missing or stale record fails with the local collection command |
| `push-staging` | merge push → staging | every job re-executes on the merged tree | publish side effects only (pages); no gate-class job runs on the merge |
| `pr-staging-premain` | staging → premain promotion PR | CI product set plus promotion readiness/eligibility | release hygiene only: promotion gate, version alignment, release/security gates and dependency-scan freshness; no product job runs |
| `push-premain` | promotion merge push → premain | CI product set re-executes, then release-please generates the RC PR | release-please generation and publish only; no gate re-verification |
| `release-pr-premain` | generated RC release PR | a dispatched CI run re-executes the product suite on generated artifacts | generated release PR under code-owner review: release-delta smoke once over generated artifacts, plus release/security gates and version alignment; no product job runs |
| `release-merge-premain` | RC merge/publish on premain | CI product set re-executes, then the publisher builds assets again | publish only; the publisher builds real Linux assets once and no gate re-verifies |
| `pr-premain-main` | premain → main promotion PR | CI product set plus promotion readiness/eligibility | release hygiene only: promotion gate, version alignment and release/security gates; no product job runs |
| `push-main` | promotion merge push → main | CI product set re-executes, then release-please generates the stable PR | release-please generation and publish only; no gate re-verification |
| `release-pr-main` | generated stable release PR | a dispatched CI run re-executes the product suite on generated artifacts | generated release PR under code-owner review: release-delta smoke once over generated artifacts, plus release/security gates and version alignment; no product job runs |
| `release-merge-main` | stable merge/publish on main | CI product set re-executes, then the publisher builds assets again | publish only; no gate re-verifies |
| `backmerge-main-staging` | main → staging back-merge PR | full rubric, builds, examples and matrix re-execute | the committed staging records verify the back-merge pull request unchanged for every gate except `security-refresh`: a pure release back-merge changes release-only paths, release history and the two release-derived jsii artifacts only, each projected to what it contributes, and release-only JSON documents are compared after canonical projection; `security-refresh` is always recollected on a back-merge, because its dependency digest binds the raw bytes of its security inputs and a scan record also expires after 24 hours; a product delta still stales its scope and needs the affected gates recollected |

A pure release back-merge is therefore a records-refresh of exactly one gate.
The 7.4.0 back-merge proved why the others now verify: the release delta was 76
files, all release-only, and the only scope-visible byte pair was
release-please's re-spelling of one JSON string. With canonical projection the
records for `deterministic-builds`, `ts` (both profiles), `rubric`, `unit` and
`examples-local` — and for `go`, `py` and `contract-tests`, which never staled —
recompute to the same digest on the pre-back-merge tree and on the merge tree.
`security-refresh` is the sole exception and can never be release-neutral: its
`dependency.digest` binds the **raw** bytes of every declared security input
(`go.mod`/`go.sum`, the package manifests and lockfiles, the requirement files,
the example CDK lockfiles), all of which a release rewrites, and its `scan`
block is refused once `scannedAt` is older than the tracked 24-hour
`maxAgeSeconds`. A back-merge therefore always recollects `security-refresh`,
and that recollected record is the only one the steward produces. The gate
itself is not relaxed: the digest, the scan and the freshness window keep
failing closed for a stale or widened record.

No gate runs on a push, on a release branch, or at deploy. `ci.yml` declares a
pull-request trigger scoped to `staging`, `premain` and `main`, plus the code-owner
review (`pull_request_review: [submitted]`) of `premain` and `main` pull requests,
which is the eligible event that reports a generated release pull request's
required contexts; there is no dispatch trigger, because GitHub never counts a
dispatched run toward a required check and no workflow runs on a schedule. Every
job in it is either a staging-pull-request evidence verify, one of the recorded
fast checks (`release-train-promotion`, `release-security-gates`,
`version-alignment`), or recorded release hygiene (`release-delta`,
`security-refresh`, `prerelease-readiness`, `staging-release-eligibility`).
`cmd/ci-guard` fails closed on anything else, including a push trigger, a
schedule trigger, a job no modeled trigger can reach, or a job that starts
executing a gate command.

The staging required contexts are exactly the checks that report on every
staging pull request: `Rubric evidence`, `Examples harness evidence`,
`Version alignment` and `Release/security gates`. On `premain` and `main` the
required context is the head-branch check `Release train promotion gate`, which
keeps its accepted heads (`staging`, and the generated
`release-please--branches--premain` / `--main` heads); `Version alignment` and
`Release/security gates` also report there, and `security-refresh` fails a
promotion whose scan record is older than 24 hours. The non-required
`Release delta validation` smoke also reports there, on the code-owner review of
a generated release pull request, which its job condition admits alongside the
`pull_request` event.

The lower-floor matrix maps each cell to explicit profiles:

| Cell (Node / Python) | `ts` profile | `py` profile | `contract-tests` profile |
| --- | --- | --- | --- |
| 22 / 3.12 | `floor-node22` | `floor-py3.12` | `floor-node22-py3.12` |
| 22 / 3.14 | `floor-node22` | `default` (py 3.14) | `floor-node22-py3.14` |
| 24 / 3.12 | `default` (Node 24) | `floor-py3.12` | `floor-node24-py3.12` |
| 26 / 3.15 | `node26-py3.15` | `node26-py3.15` | `node26-py3.15` |

Each row is a distinct tested environment, and the oldest rows carry the declared
floors while the newest row carries the newest supported lines. The newest row
names its own profile in all three cells: an addition to the tested set is a
claim with its own record, never a claim an older profile stands in for.

The CDK Node 22 floor uses `floor-node22` and the newest CDK line uses
`node26-py3.15`, so neither line rests on the other's label. Every record
discloses the host that really ran it (today: darwin/arm64 under the governed
toolchain); the `linux/x64` spelling in a floor row names the CI floor the claim
stands for, and none of these gates binds the platform dimension. `ci-guard`
resolves every profile
reference (literal or matrix-driven) against the tracked declarations and the
job's explicit matrix cells, so a cell cannot name an undeclared profile or fall
back to forced execution. `verify-runtime-floor-claims.sh` keeps the floor
coverage and the workflow in agreement.

## Signature range trust

`scripts/verify-release-branch-signatures.sh` scans the new commits of the
current event, bounded by that event's own accepted base:

- pull request: the base commit (`pull_request.base.sha`) → head;
- push: the `before` commit → head;
- generated release PR under code-owner review: the accepted protected branch it
  merges into (`origin/premain` or `origin/main`) → the reviewed pull request head;
- manual audit: an explicit `--range`.

The base must be an ancestor of the head, both endpoints must resolve locally,
and a missing or zero base fails closed. No ancestor `v*` tag is treated as proof
of published history, no unrelated ref histories are scanned, and already-seen
commit SHAs are not verified twice across overlapping ranges. There is no remote
write, tag mutation or branch-protection change in this gate.

## Known limits

- Evidence proves the inputs, the tracked profile and the cooperating
  implementation, not a cryptographic attestation of execution.
- A floor profile that cannot be produced on the implementer's host stays
  unproven until its one real execution is captured under that floor; until then
  that CI job is red and names the collection command. It is not silently
  substituted with a different floor's proof.
- The provenance is a locally produced, reviewed, signed record, committed in a
  records-only commit. CI never produces a record, so there is no unattended
  auto-commit path and no CI artifact that could be mistaken for one. The
  governed local toolchain produces the default and floor records.
- `examples-local` has no supported Linux profile. Its record is produced on the
  approved macOS-arm64 producing host, and the CI job only verifies it; a
  missing or stale record is a red rerun for the steward, never a false PASS.
- The Go pin and the governed toolchain selection must agree. A manager whose Go
  selection is behind the repository pin blocks collection; it does not justify
  ambient fallback.
- The generated release transformation is bounded by the explicit release-only
  path set, version-normalized equality, the canonical JSON projection for
  release-only JSON documents, the release-notes projection, the release-derived
  projections and `release-delta` regeneration equality. A change outside that set
  is a source change and requires the affected validation. Release-notes content
  is the one input no record binds, because no gate reads it; the class that says
  so is allowlisted in the policy checker rather than inferred from a path
  pattern. The two release-derived artifacts are bound by content: the tarball's
  packed members (order, path, mode, mtime,
  bytes) and every byte of the jsii assembly except the `fingerprint` value it
  derives from the rest of the document.
- The scheduler's per-gate input scopes are conservative declarations. A new
  file outside every declared product scope is treated as unknown and forces
  broad execution; it is never silently inherited as green.
- Publish remains real-path evidence: local and PR proof does not prove GitHub
  publication, and Linux release artifact construction is its own operation.
