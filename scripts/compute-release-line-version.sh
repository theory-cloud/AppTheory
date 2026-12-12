#!/usr/bin/env bash
# Purpose: compute the version a release lane is allowed to cut, from the
# committed release line declaration, so an RC candidate never needs a
# hand-added `Release-As:` trailer.
#
# Why this exists
# ---------------
# Pinned `release-please@17.11.2` derives a version from the conventional
# commits it walks since the recorded release. Its bump table
# (`build/src/versioning-strategies/prerelease.js` `determineReleaseType`, and
# `.../default.js` for the stable lane) has exactly one opinion about a `!`
# marker: a breaking commit takes the major. In this repository a `!` records
# breaking intent for consumers of a line the operator has already judged; the
# operator's practice is a `Release-As` pin, and 7.5.0-rc.1, 7.6.0 and 7.7.0
# each needed one because the range release-please walked still contained
# breaking-marked commits (`feat(deps)!: move TableTheory to v7.0.0`,
# `fix(cdk)!: query the emitted EMF schema ...`). An agent that forgets the pin
# re-breaks the lane: the RC PR is generated as `8.0.0-rc`, and the CDK/jsii
# artifact sync then runs against a version nobody intended.
#
# Why this is not a release-please config key
# -------------------------------------------
# 17.11.2 offers no configuration that demotes a breaking marker above 1.0:
#   * `bump-minor-pre-major` / `bump-patch-for-minor-pre-major` only apply when
#     `version.isPreMajor`, i.e. below 1.0.0 (`prerelease.js`, `default.js`).
#   * `always-bump-minor` ignores commits AND preserves `version.preRelease`
#     (`MinorVersionUpdate.bump`), so a second RC in one cycle would compute
#     `7.8.0-rc` -> `7.9.0-rc` instead of `7.8.0-rc.1`, losing the cycle's line.
#   * `versioning` names are validated by
#     `build/src/factories/versioning-strategy-factory.js`, which throws
#     `ConfigurationError: Unknown versioning strategy type` for a name it does
#     not ship. The publish lanes run `googleapis/release-please-action` over
#     the same config file, so a repository-owned strategy name would break
#     publication, not just generation.
#   * the config schema is `additionalProperties: false`, so a new declaration
#     key inside `release-please-config*.json` is rejected outright.
# The mechanism release-please does support for a version the commits do not
# justify is an explicit version: the `Release-As:` note it parses
# (`prerelease.js` `determineReleaseType`) or the CLI/config `release-as`
# override (`strategies/base.js` `buildNewVersion` returns
# `Version.parse(this.releaseAs)` before it consults any strategy). This
# repository already uses the CLI form for the stable lane
# (`scripts/run-release-please-pr.sh --release-as`). This script supplies the
# same override deterministically from committed configuration, so the version
# is declared rather than remembered.
#
# What it declares
# ----------------
# `.github/release-lane.json` `releaseLines.<channel>.maxBump` is the line
# contract; `release-please-config*.json` stays the single source for the
# prerelease type. The computed bump is the release-please bump, capped at
# `maxBump`:
#
#   breaking `!` or a BREAKING CHANGE footer  -> major   (capped: 7.x stays 7.x)
#   `feat:`                                   -> minor
#   anything else conventional                -> patch
#
# A `!` marker therefore still appears in the generated release notes; it just
# never moves the major by itself. Leaving the line (a deliberate major) is a
# committed change to `maxBump`, documented in docs/release-process.md.
#
# Cycle rule (matches `PrereleaseMinorVersionUpdate` / `PrereleaseMajorVersion-
# Update`): once the prerelease line has cut `X.Y.Z-<type>[.N]`, the cycle's
# line is already declared, so a further RC in the same cycle only advances the
# counter (`X.Y.Z-rc` -> `X.Y.Z-rc.1`). That is why 7.5.0-rc.1/.2/.3 all stayed
# on 7.5.0, and it keeps a mid-cycle `feat:` from re-declaring the line.
#
# The stable channel first promotes the prerelease RC baseline when premain is
# ahead of main (the existing release-train rule), and only then applies the
# capped commit bump.
#
# Untagged prerelease (premain only)
# ----------------------------------
# A prerelease publish can fail after its RC merge landed and before it created
# `refs/tags/v<manifest version>` (run 48895436217 did exactly that for
# 7.8.0-rc). The premain manifest then records a prerelease no tag records, and
# the lane used to deadlock there: the next RC could never be generated. The
# boundary is not guessed in that case, it is read from history and checked:
#
#   * the first-parent commit B whose manifest records the manifest version while
#     its first parent records a different version. `--first-parent` keeps a
#     merged release PR's own artifact-sync commit inside the merge commit, so the
#     boundary is never a commit that landed inside B;
#   * HEAD's committed manifest is the one in the working tree, so a hand-edited
#     manifest that no commit records has no boundary;
#   * walking further back, the first manifest version whose tag exists and is an
#     ancestor of B anchors the chain, and every untagged step below B must be an
#     unpublished prerelease on the same or a lower (major, minor, patch) line.
#     A chain of failed RC publications therefore anchors to the last published
#     tag (`7.7.0` -> `7.8.0-rc` -> `7.8.0-rc.1` anchors on `v7.7.0`), while an
#     unanchored, fabricated or backwards manifest is refused.
#
# The range is then `B..HEAD`, so the release-driving commits after the failed
# publication decide the bump (none after B fails closed) and the cycle counter
# still moves `7.8.0-rc` -> `7.8.0-rc.1`. The main channel never takes this path:
# a stable version with no tag is still refused outright.
#
# Output: the version on stdout. Diagnostics on stderr. Exit codes: 0 computed,
# 2 BLOCKED (misconfiguration, an unreadable release state, or a missing base
# tag -- computing from a guessed boundary is the drift this removes).
#
# Offline: reads only committed configuration and local git history. It never
# talks to GitHub and never runs release-please.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
channel=""
range=""

usage() {
  cat >&2 <<'USAGE'
usage: scripts/compute-release-line-version.sh --channel premain|main
                                                [--root <dir>] [--range <rev-range>]

Computes the version the channel's generated release PR must use, from the
committed release line declaration (.github/release-lane.json releaseLines), the
channel's release-please config and manifest, and local git history. Prints the
version on stdout.

--root defaults to this repository. --range overrides the commit range, which
defaults to refs/tags/v<manifest version>..HEAD.
USAGE
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --channel)
      channel="${2:-}"
      shift 2
      ;;
    --range)
      range="${2:-}"
      shift 2
      ;;
    --root)
      root="${2:-}"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "release-line-version: FAIL (unknown argument $1)" >&2
      usage
      exit 2
      ;;
  esac
done

if [[ -z "${channel}" ]]; then
  usage
  exit 2
fi

if [[ ! -d "${root}" ]]; then
  echo "release-line-version: FAIL (root ${root} is not a directory)" >&2
  exit 2
fi

exec python3 - "${root}" "${channel}" "${range}" <<'PY'
import json
import os
import re
import subprocess
import sys

root, channel, range_override = sys.argv[1], sys.argv[2], sys.argv[3]

CAP_RANK = {"patch": 0, "minor": 1, "major": 2}
RANK_CAP = {rank: cap for cap, rank in CAP_RANK.items()}

VERSION_RE = re.compile(
    r"^(?P<major>\d+)\.(?P<minor>\d+)\.(?P<patch>\d+)"
    r"(?:-(?P<pre>[0-9A-Za-z.\-]+))?(?:\+[0-9A-Za-z.\-]+)?$"
)
HEADER_RE = re.compile(r"^(?P<type>[A-Za-z]+)(?:\((?P<scope>[^()]*)\))?(?P<breaking>!)?: \S")
BREAKING_FOOTER_RE = re.compile(r"^BREAKING[- ]CHANGE:\s*\S", re.MULTILINE)


def blocked(message):
    print(f"release-line-version: FAIL ({message})", file=sys.stderr)
    sys.exit(2)


def load_json(path, label):
    try:
        with open(path, encoding="utf-8") as handle:
            return json.load(handle)
    except FileNotFoundError:
        blocked(f"missing {label} at {path}")
    except json.JSONDecodeError as exc:
        blocked(f"{label} at {path} is not JSON ({exc})")
    return None


def parse_version(value, label):
    match = VERSION_RE.match(value.strip())
    if match is None:
        blocked(f"{label} {value!r} is not a semver version")
    return (
        int(match.group("major")),
        int(match.group("minor")),
        int(match.group("patch")),
        match.group("pre"),
    )


def git(*args):
    return subprocess.run(
        ["git", "-C", root, *args],
        check=False,
        capture_output=True,
        text=True,
    )


lane_doc = load_json(os.path.join(root, ".github", "release-lane.json"), "release lane declaration")
release_lines = lane_doc.get("releaseLines") or {}
if channel not in release_lines:
    blocked(
        f"channel {channel!r} is not declared under releaseLines in "
        ".github/release-lane.json; the lane has no declared version line"
    )

lane = release_lines[channel]
max_bump = lane.get("maxBump")
if max_bump not in CAP_RANK:
    blocked(
        f"releaseLines.{channel}.maxBump {max_bump!r} is not one of "
        f"{sorted(CAP_RANK)}; the lane cannot compute a version"
    )

config = load_json(os.path.join(root, lane["config"]), f"{channel} release-please config")
manifest = load_json(os.path.join(root, lane["manifest"]), f"{channel} release-please manifest")
base = str((manifest or {}).get(".", "")).strip()
if not base:
    blocked(f"{lane['manifest']} records no '.' version for channel {channel}")

base_major, base_minor, base_patch, base_pre = parse_version(base, f"{channel} manifest version")

prerelease = config.get("prerelease") is True
prerelease_type = str(config.get("prerelease-type") or "").strip()
if prerelease and not prerelease_type:
    blocked(
        f"{lane['config']} sets prerelease without prerelease-type; the generated "
        "version would have no prerelease identifier"
    )

version = ""


def promote_prerelease_baseline():
    """Stable lane: the prerelease RC baseline decides the version when it leads."""
    premain_lane = release_lines.get("premain") or {}
    premain_manifest = premain_lane.get("manifest")
    if not premain_manifest:
        return None
    document = load_json(
        os.path.join(root, premain_manifest), "premain release-please manifest"
    )
    premain_base = str((document or {}).get(".", "")).strip()
    if not premain_base:
        return None
    major, minor, patch, _ = parse_version(premain_base, "premain manifest version")
    if (major, minor, patch) > (base_major, base_minor, base_patch):
        return f"{major}.{minor}.{patch}", premain_base
    return None


manifest_rel = str(lane["manifest"]).removeprefix("./")


def refuse_unpublished_base(detail=""):
    """The one refusal every unproven prerelease boundary ends in."""
    message = (
        f"no v{base} tag records the released {channel} version {base}; the "
        "lane refuses to compute a bump from a guessed history boundary "
        "(pass --range to name one explicitly)"
    )
    if detail:
        message = f"{message}; {detail}"
    blocked(message)


def committed_manifest_version(rev):
    """The manifest version a commit records, or None when it records none."""
    shown = git("show", f"{rev}:{manifest_rel}")
    if shown.returncode != 0:
        return None
    try:
        document = json.loads(shown.stdout)
    except json.JSONDecodeError:
        return None
    return str((document or {}).get(".", "")).strip() or None


def tag_records(version):
    return (
        git("rev-parse", "--verify", "--quiet", f"refs/tags/v{version}").returncode
        == 0
    )


def tag_anchors(version, rev):
    return (
        git("merge-base", "--is-ancestor", f"refs/tags/v{version}", rev).returncode == 0
    )


def untagged_prerelease_boundary():
    """Return the boundary commit of an untagged prerelease manifest version.

    Every condition below is a refusal when it does not hold: the lane reads the
    boundary its first-parent history proves, and fails closed otherwise.
    """
    committed_head = committed_manifest_version("HEAD")
    if committed_head is None:
        refuse_unpublished_base(f"HEAD does not carry a readable {manifest_rel}")
    if committed_head != base:
        refuse_unpublished_base(
            f"the working tree records {base} in {manifest_rel} but HEAD records "
            f"{committed_head}, so no commit records {base}"
        )

    # First-parent change points of the manifest, newest first. `--first-parent`
    # keeps a merged release PR's own artifact-sync commit inside the merge that
    # recorded the manifest change, so the boundary is the merge and never a
    # commit that landed inside it.
    chain = []
    history = git("log", "--first-parent", "--format=%H", "--", manifest_rel)
    if history.returncode != 0:
        refuse_unpublished_base(f"could not read the first-parent history of {manifest_rel}")
    for rev in history.stdout.split():
        version_at = committed_manifest_version(rev)
        if version_at is None or (chain and chain[-1][1] == version_at):
            continue
        chain.append((rev, version_at))

    boundary = None
    for index, (rev, version_at) in enumerate(chain):
        if version_at != base:
            continue
        parent_rev = git("rev-parse", "--verify", "--quiet", f"{rev}^1")
        previous = (
            committed_manifest_version(parent_rev.stdout.strip())
            if parent_rev.returncode == 0
            else None
        )
        if previous != base:
            boundary = (index, rev, previous)
            break
    if boundary is None:
        refuse_unpublished_base(
            f"no first-parent commit of HEAD records {base} in {manifest_rel} over a "
            "different version"
        )

    index, boundary_rev, previous_version = boundary
    if previous_version is None:
        refuse_unpublished_base(
            f"{boundary_rev} records {base} with no first parent in {manifest_rel}, "
            "so the version it replaced cannot be named"
        )
    boundary_subject = git("log", "-1", "--format=%s", boundary_rev).stdout.strip()

    # Walk back from the boundary: the first version whose tag exists and is an
    # ancestor of the boundary anchors the chain. Every untagged step in between
    # must be an unpublished prerelease on the same or a lower line.
    steps = [(f"{boundary_rev}^1", previous_version)]
    for rev, version_at in chain[index + 1 :]:
        if version_at != steps[-1][1]:
            steps.append((rev, version_at))

    anchored = None
    anchored_rev = ""
    newest_line = (base_major, base_minor, base_patch)
    for rev, version_at in steps:
        major, minor, patch, pre = parse_version(
            version_at, f"{manifest_rel} version at {rev}"
        )
        if tag_records(version_at):
            if not tag_anchors(version_at, boundary_rev):
                refuse_unpublished_base(
                    f"refs/tags/v{version_at} exists but is not an ancestor of "
                    f"{boundary_rev}, so it cannot anchor the {base} boundary"
                )
            if (major, minor, patch) > (base_major, base_minor, base_patch):
                refuse_unpublished_base(
                    f"the published v{version_at} below {boundary_rev} is ahead of "
                    f"{base}, so the manifest moved backwards"
                )
            anchored = version_at
            anchored_rev = git(
                "rev-parse", "--verify", f"refs/tags/v{version_at}^{{commit}}"
            ).stdout.strip()
            break
        if not pre:
            refuse_unpublished_base(
                f"the first-parent history below {boundary_rev} reaches "
                f"{version_at}, which no v{version_at} tag records"
            )
        if (major, minor, patch) > newest_line:
            refuse_unpublished_base(
                f"the untagged prerelease {version_at} below {boundary_rev} is ahead "
                f"of the {base} line, so the publication order is not monotonic"
            )
        newest_line = (major, minor, patch)
    if anchored is None:
        refuse_unpublished_base(
            f"no published tag anchors the {base} boundary below {boundary_rev}; the "
            "first-parent history never reaches a version a tag records"
        )

    print(
        f"release-line: {channel} records the unpublished prerelease {base} with no "
        f"v{base} tag; boundary is first-parent commit {boundary_rev} "
        f"({boundary_subject}) recording it over {previous_version}, anchored on the "
        f"published tag v{anchored} at {anchored_rev}",
        file=sys.stderr,
    )
    return boundary_rev


if channel == "main":
    promoted = promote_prerelease_baseline()
    if promoted is not None:
        version, premain_base = promoted
        print(
            f"release-line: {channel} promotes the prerelease RC baseline "
            f"{premain_base} over main {base} (no commit bump)",
            file=sys.stderr,
        )

if not version:
    tag = f"v{base}"
    if range_override:
        commit_range = range_override
    else:
        has_tag = git("rev-parse", "--verify", "--quiet", f"refs/tags/{tag}")
        if has_tag.returncode == 0:
            commit_range = f"refs/tags/{tag}..HEAD"
        elif channel == "premain" and base_pre:
            commit_range = f"{untagged_prerelease_boundary()}..HEAD"
        else:
            refuse_unpublished_base()

    log = git("log", "--no-merges", "--format=%s%x1f%b%x1e", commit_range)
    if log.returncode != 0:
        blocked(f"could not read {commit_range} in {root}: {log.stderr.strip()}")

    breaking = 0
    features = 0
    conventional = 0
    # release-please ships feat/fix/perf and their breaking variants, and nothing
    # else. A range whose only conventional commits are docs/test/chore/refactor
    # builds no release pull request, so an override computed from it forces a
    # version the range never asked for (THE-3780 row 51).
    releasable = 0
    for entry in log.stdout.split("\x1e"):
        entry = entry.strip("\n")
        if not entry:
            continue
        header, _, body = entry.partition("\x1f")
        match = HEADER_RE.match(header.strip())
        if match is None:
            continue
        conventional += 1
        if match.group("type").lower() in ("feat", "feature", "fix", "perf"):
            releasable += 1
        if match.group("breaking") or BREAKING_FOOTER_RE.search(body):
            breaking += 1
        elif match.group("type").lower() in ("feat", "feature"):
            features += 1

    if releasable == 0:
        blocked(
            f"no release-driving commit (feat:/fix:/perf:) in {commit_range}; "
            "release-please ships nothing else, so the lane must not emit an override"
        )

    bump = "major" if breaking else "minor" if features else "patch"
    capped_rank = min(CAP_RANK[bump], CAP_RANK[max_bump])
    effective = RANK_CAP[capped_rank]

    if base_pre:
        # The cycle's line is already declared by its first RC; only the counter moves.
        counter = re.match(r"^(?P<label>.*?)(?:\.(?P<number>\d+))?$", base_pre)
        label = counter.group("label") or base_pre
        number = int(counter.group("number")) + 1 if counter.group("number") else 1
        version = f"{base_major}.{base_minor}.{base_patch}-{label}.{number}"
    else:
        if effective == "major":
            version = f"{base_major + 1}.0.0"
        elif effective == "minor":
            version = f"{base_major}.{base_minor + 1}.0"
        else:
            version = f"{base_major}.{base_minor}.{base_patch + 1}"
        if prerelease:
            version = f"{version}-{prerelease_type}"

    print(
        f"release-line: {channel} base={base} range={commit_range} "
        f"conventional={conventional} releasable={releasable} breaking={breaking} features={features} "
        f"bump={bump} cap={max_bump} -> {version}",
        file=sys.stderr,
    )
    if conventional == 0:
        print(
            "release-line: note (no conventional commit in the range; pinned "
            "release-please builds no pull request, so this candidate is not cut)",
            file=sys.stderr,
        )

print(version)
PY
