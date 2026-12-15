#!/usr/bin/env bash
# Purpose: name the state of an expected release tag on GitHub and decide the
# publisher action for that state. One authority for the publication state
# machine both release lanes and the publish postcondition consult.
#
# The publisher's job is not "create a release"; it is "reach the published
# state for this tag, or refuse". A failed publication leaves the repository in
# one of four states, and only two of them are recoverable without a new release
# cycle:
#
#   published  a non-draft release exists for the tag and its     -> verify
#              assets are exactly the release's own recorded build
#   published- a non-draft release exists for the tag but its     -> refuse
#   damaged    assets are not that build (a missing or foreign
#              asset, or no checksum sidecar)
#   draft      a draft release exists for the tag                -> recover
#              (a failed asset upload strands the release here)
#   nothing    no release exists for the tag; the tag is absent  -> create
#              or already targets the recorded release merge        (dispatch)
#                                                                   -> refuse
#                                                                      (push)
#   elsewhere  the tag exists at another commit, or the release  -> refuse
#              is pinned to another commit
#
# `verify`, `recover` and `create` are admitted (exit 0). `refuse` is a failure
# (exit 1) and always names the state, the action and the commits involved.
#
# `published-damaged` is a named dead end, not a recovery. A published GitHub
# Release is immutable (docs/release-process.md: "Published GitHub Releases are
# immutable ... the recovery is a new version moving through the normal cycle"),
# so its asset set can be neither completed nor corrected by anyone - a path
# that tried could never execute. The state therefore refuses by name and names
# the only action there is: recover forward, a new version through the train.
#
# The exactness this classifier can judge is the release's own record: a
# published release carries a `SHA256SUMS.txt` listing the artifacts its build
# produced, so the published asset set has to be exactly that manifest plus the
# sidecar. A missing artifact, an artifact the manifest never listed, or a
# release that carries no sidecar at all is `published-damaged`. Byte-level
# agreement cannot be judged from the release object alone; scripts/
# publish-release-assets.sh downloads the published assets, compares their
# sha256 with the build, and names the same state when that fails.
#
# Authority: the recorded release merge is the caller's `--expected-commit` (the
# merge commit of the generated release pull request, never a branch tip, never
# a subject). A `push` event never creates anything: a push is publication-
# authoritative only because the phase classifier already proved it stands on
# that merge, and a push that finds nothing is a failed publish, not a licence
# to invent a tag. Creation is reachable only through a `workflow_dispatch`
# that names the tag, which classify-release-phase.sh admits only at the
# recorded merge.
#
# Usage:
#   scripts/classify-release-state.sh --tag <vX.Y.Z[-rc[.N]]> --expected-commit <sha>
#     [--repo <owner/name>] [--event-name push|workflow_dispatch]
#   scripts/classify-release-state.sh --self-test
#
# Prints exactly "<state> <action>" on stdout. Diagnostics go to stderr.
#
# This script is materialized from the workflow definition's tree, and it reads
# nothing from a checkout: every fact it judges comes from the GitHub release and
# tag objects and from the release's own checksum sidecar. It is therefore never
# run from a tree it derives from its own path.
set -euo pipefail

fail() {
  echo "release-state: FAIL ($*)" >&2
  exit 1
}

# Nothing is transient here: an unreadable observation is not "no release".
# Treating a 5xx as absence would turn a GitHub outage into permission to create
# a tag or a release, so only an explicit not-found answer means absent.
read_failure_is_absent() {
  grep -Eqi 'not found|HTTP 404|No release found' <<<"$1"
}

observe_release() {
  local output=""
  local status=0

  set +e
  output="$(gh release view "${tag}" --json isDraft,isPrerelease,targetCommitish 2>&1)"
  status=$?
  set -e

  if (( status == 0 )); then
    printf '%s\n' "${output}"
    return 0
  fi

  if read_failure_is_absent "${output}"; then
    printf 'null\n'
    return 0
  fi

  fail "the release for ${tag} could not be read; refusing to classify a state this run cannot observe: $(printf '%s' "${output}" | head -n 1)"
}

observe_tag_commit() {
  local output=""
  local status=0
  local object_type=""
  local object_sha=""

  set +e
  output="$(gh api "repos/${repo}/git/ref/tags/${tag}" --jq '"\(.object.type) \(.object.sha)"' 2>&1)"
  status=$?
  set -e

  if (( status != 0 )); then
    if read_failure_is_absent "${output}"; then
      printf 'null\n'
      return 0
    fi
    fail "the tag ref for ${tag} could not be read; refusing to classify a state this run cannot observe: $(printf '%s' "${output}" | head -n 1)"
  fi

  read -r object_type object_sha <<<"${output}"

  case "${object_type}" in
    commit)
      printf '%s\n' "${object_sha}"
      ;;
    tag)
      # An annotated tag points at a tag object; the release target is the
      # commit it peels to.
      if ! output="$(gh api "repos/${repo}/git/tags/${object_sha}" --jq '.object.sha' 2>&1)"; then
        fail "the annotated tag ${tag} (tag object ${object_sha}) could not be peeled: $(printf '%s' "${output}" | head -n 1)"
      fi
      printf '%s\n' "${output}"
      ;;
    "")
      printf 'null\n'
      ;;
    *)
      fail "the tag ${tag} resolves to a ${object_type}; only a commit tag can carry a release"
      ;;
  esac
}

# A release's targetCommitish is authoritative only when it names a commit. A
# branch or tag name is not a recorded merge, so it is resolved here and then
# judged like any other commit: a draft pinned to a branch whose tip is not the
# recorded release merge would otherwise be recovered by building the branch
# tip, which is not the release this run acts on.
observe_release_target() {
  local release="$1"
  local target=""
  local resolved=""
  local status=0

  target="$(
    printf '%s' "${release}" | python3 -c '
import json
import sys

release = json.loads(sys.stdin.read())
if release is None:
    print("")
else:
    print((release.get("targetCommitish") or "").strip())
'
  )"

  if [[ -z "${target}" ]]; then
    printf '\n'
    return 0
  fi

  if [[ "${target}" =~ ^[0-9a-fA-F]{40}$ ]]; then
    printf '%s\n' "$(printf '%s' "${target}" | tr 'A-Z' 'a-z')"
    return 0
  fi

  set +e
  resolved="$(gh api "repos/${repo}/commits/${target}" --jq '.sha' 2>&1)"
  status=$?
  set -e

  if (( status != 0 )); then
    fail "the release for ${tag} is pinned to ${target}, which could not be resolved to a commit; refusing to classify a state this run cannot observe: $(printf '%s' "${resolved}" | head -n 1)"
  fi

  if [[ ! "${resolved}" =~ ^[0-9a-fA-F]{40}$ ]]; then
    fail "the release for ${tag} is pinned to ${target}, which resolved to [${resolved}] instead of a commit"
  fi

  printf '%s\n' "$(printf '%s' "${resolved}" | tr 'A-Z' 'a-z')"
}

observe_release_asset_names() {
  local output=""

  if ! output="$(gh release view "${tag}" --json assets --jq '.assets[].name' 2>&1)"; then
    fail "the asset list of ${tag} could not be read; refusing to classify a state this run cannot observe: $(printf '%s' "${output}" | head -n 1)"
  fi

  printf '%s\n' "${output}"
}

# The published release's own record of its build: SHA256SUMS.txt lists every
# artifact the publisher's build produced for this tag, and the publisher uploads
# exactly those. Comparing the uploaded asset names with that manifest is how
# this classifier judges exactness without re-deriving the packaging layout.
observe_manifest_names() {
  local download_dir=""
  local output=""

  download_dir="$(mktemp -d)"
  set +e
  output="$(gh release download "${tag}" --pattern SHA256SUMS.txt --dir "${download_dir}" 2>&1)"
  local status=$?
  set -e

  if (( status != 0 )); then
    rm -rf "${download_dir}"
    if read_failure_is_absent "${output}"; then
      printf 'missing\n'
      return 0
    fi
    fail "the checksum sidecar of ${tag} could not be read; refusing to classify a state this run cannot observe: $(printf '%s' "${output}" | head -n 1)"
  fi

  if [[ ! -f "${download_dir}/SHA256SUMS.txt" ]]; then
    rm -rf "${download_dir}"
    printf 'missing\n'
    return 0
  fi

  # `sha256sum` output: "<hash>  <name>". Only the names matter here.
  awk '{ $1 = ""; sub(/^[[:space:]]+/, ""); if (length($0) > 0) print }' \
    "${download_dir}/SHA256SUMS.txt"
  rm -rf "${download_dir}"
}

self_test() {
  local tmp failures=0
  tmp="$(mktemp -d)"
  trap 'rm -rf "${tmp}"' RETURN

  expected="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
  other="bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
  repo="theory-cloud/AppTheory"
  tag="v7.10.0-rc"

  mkdir -p "${tmp}/bin"

  # A stub gh answering the reads this classifier makes, driven by STUB_RELEASE /
  # STUB_TAG / STUB_BRANCH_COMMIT / STUB_ASSETS / STUB_MANIFEST so each state is a
  # fixture instead of a network call.
  cat >"${tmp}/bin/gh" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
case "${1:-} ${2:-}" in
  "release view")
    if [[ "$*" == *"--json assets"* ]]; then
      case "${STUB_RELEASE}" in
        absent) echo "release not found" >&2; exit 1 ;;
        *) printf '%s\n' "${STUB_ASSETS}" ;;
      esac
      exit 0
    fi
    case "${STUB_RELEASE}" in
      absent) echo "release not found" >&2; exit 1 ;;
      error) echo "gh: Server Error (HTTP 502)" >&2; exit 1 ;;
      *) printf '%s\n' "${STUB_RELEASE}" ;;
    esac
    ;;
  "release download")
    download_dir=""
    while [[ $# -gt 0 ]]; do
      if [[ "$1" == "--dir" ]]; then
        download_dir="${2:-}"
        shift
      fi
      shift
    done
    case "${STUB_MANIFEST}" in
      absent) echo "release not found" >&2; exit 1 ;;
      error) echo "gh: Server Error (HTTP 502)" >&2; exit 1 ;;
      *) printf '%s\n' "${STUB_MANIFEST}" >"${download_dir}/SHA256SUMS.txt" ;;
    esac
    ;;
  api\ repos/*)
    case "$*" in
      *"git/ref/tags/"*)
        case "${STUB_TAG}" in
          absent) echo "gh: Not Found (HTTP 404)" >&2; exit 1 ;;
          error) echo "gh: Server Error (HTTP 502)" >&2; exit 1 ;;
          *) printf 'commit %s\n' "${STUB_TAG}" ;;
        esac
        ;;
      *"git/tags/"*)
        printf '%s\n' "${STUB_TAG}"
        ;;
      *"commits/"*)
        case "${STUB_BRANCH_COMMIT}" in
          error) echo "gh: Server Error (HTTP 502)" >&2; exit 1 ;;
          absent) echo "gh: Not Found (HTTP 404)" >&2; exit 1 ;;
          *) printf '%s\n' "${STUB_BRANCH_COMMIT}" ;;
        esac
        ;;
      *)
        echo "stub gh: unexpected api call: $*" >&2
        exit 1
        ;;
    esac
    ;;
  *)
    echo "stub gh: unexpected call: $*" >&2
    exit 1
    ;;
esac
STUB
  chmod +x "${tmp}/bin/gh"

  expect() {
    local label="$1" expected_status="$2" expected_line="$3" expected_stderr="$4"
    shift 4
    local out err status
    set +e
    out="$(PATH="${tmp}/bin:${PATH}" "$@" 2>"${tmp}/stderr")"
    status=$?
    set -e
    err="$(cat "${tmp}/stderr")"
    if [[ "${status}" != "${expected_status}" ]]; then
      echo "release-state: self-test FAIL (${label}; expected exit ${expected_status}, got ${status})" >&2
      printf '%s\n' "${out}" "${err}" >&2
      failures=$((failures + 1))
      return
    fi
    if [[ "${out}" != "${expected_line}" ]]; then
      printf 'release-state: self-test FAIL (%s; stdout [%s] != [%s])\n' "${label}" "${out}" "${expected_line}" >&2
      printf '%s\n' "${err}" >&2
      failures=$((failures + 1))
      return
    fi
    if [[ -n "${expected_stderr}" && "${err}" != *"${expected_stderr}"* ]]; then
      printf 'release-state: self-test FAIL (%s; stderr missing [%s])\n' "${label}" "${expected_stderr}" >&2
      printf '%s\n' "${out}" "${err}" >&2
      failures=$((failures + 1))
      return
    fi
    echo "release-state: self-test ${label} PASS"
  }

  classify() {
    bash scripts/classify-release-state.sh \
      --tag "${tag}" --expected-commit "${expected}" --repo "${repo}" "$@"
  }

  published_release='{"isDraft":false,"isPrerelease":true,"targetCommitish":"'${expected}'"}'
  draft_release='{"isDraft":true,"isPrerelease":false,"targetCommitish":"'${expected}'"}'
  draft_elsewhere='{"isDraft":true,"isPrerelease":false,"targetCommitish":"'${other}'"}'
  draft_branch='{"isDraft":true,"isPrerelease":false,"targetCommitish":"premain"}'

  # The build a published release records in its own SHA256SUMS.txt: this is the
  # only exactness record the release object carries.
  build_wheel="apptheory-7.10.0rc0-py3-none-any.whl"
  build_tgz="theory-cloud-apptheory-7.10.0-rc.tgz"
  published_assets="${build_wheel}"$'\n'"${build_tgz}"$'\n'"SHA256SUMS.txt"
  published_manifest="1111111111111111111111111111111111111111111111111111111111111111  ${build_wheel}"$'\n'"2222222222222222222222222222222222222222222222222222222222222222  ${build_tgz}"

  # The stub answers are exported so the command substitution inside expect()
  # inherits them; `env VAR=... classify` cannot call a shell function.
  set_stub() {
    STUB_RELEASE="$1"
    STUB_TAG="$2"
    STUB_ASSETS="${3:-${published_assets}}"
    STUB_MANIFEST="${4:-${published_manifest}}"
    STUB_BRANCH_COMMIT="${5:-}"
    export STUB_RELEASE STUB_TAG STUB_ASSETS STUB_MANIFEST STUB_BRANCH_COMMIT
  }

  # 1. A published release is a legitimate no-op, on both events - when it
  #    carries exactly the build its own checksum sidecar records.
  set_stub "${published_release}" "${expected}"
  expect "published-release" 0 "published verify" "state=published action=verify" \
    classify --event-name push
  expect "published-release-dispatch" 0 "published verify" "state=published action=verify" \
    classify --event-name workflow_dispatch

  # 1b. A published release whose asset set is not that build is a named dead
  #     end, not a recovery: nothing can complete or correct an immutable
  #     release, so the state refuses and names the only action there is.
  set_stub "${published_release}" "${expected}" "${build_wheel}"$'\n'"SHA256SUMS.txt"
  expect "published-missing-an-asset-is-damaged" 1 "published-damaged refuse" \
    "state=published-damaged action=refuse" \
    classify --event-name workflow_dispatch
  expect "published-missing-an-asset-names-it" 1 "published-damaged refuse" "${build_tgz}" \
    classify --event-name workflow_dispatch
  expect "published-missing-an-asset-names-the-action" 1 "published-damaged refuse" \
    "recover forward by cutting a new version through the release train" \
    classify --event-name workflow_dispatch

  set_stub "${published_release}" "${expected}" \
    "${published_assets}"$'\n'"apptheory-7.8.0-py3-none-any.whl"
  expect "published-foreign-asset-is-damaged" 1 "published-damaged refuse" \
    "not in the recorded build" \
    classify --event-name workflow_dispatch

  set_stub "${published_release}" "${expected}" "${published_assets}" absent
  expect "published-without-a-sidecar-is-damaged" 1 "published-damaged refuse" \
    "carries no SHA256SUMS.txt" \
    classify --event-name workflow_dispatch

  set_stub "${published_release}" "${expected}" "${published_assets}" error
  expect "published-unreadable-sidecar-fails-closed" 1 "" "could not be read" \
    classify --event-name workflow_dispatch

  # 2. A draft release is recoverable: the failed-upload state.
  set_stub "${draft_release}" "${expected}"
  expect "draft-release" 0 "draft recover" "state=draft action=recover" \
    classify --event-name push
  expect "draft-release-dispatch" 0 "draft recover" "state=draft action=recover" \
    classify --event-name workflow_dispatch
  # A draft's assets are this run's to rebuild, so a draft is classified without
  # reading them at all.
  set_stub "${draft_release}" "${expected}" absent absent
  expect "draft-does-not-read-assets" 0 "draft recover" "state=draft action=recover" \
    classify --event-name push

  # 3. Nothing at a recorded merge: creation only through a dispatch naming the
  #    tag, and a push keeps failing closed exactly as it does today.
  set_stub absent absent
  expect "nothing-dispatch-names-the-tag" 0 "nothing create" "state=nothing action=create" \
    classify --event-name workflow_dispatch
  expect "nothing-push-stays-refused" 1 "nothing refuse" "state=nothing action=refuse" \
    classify --event-name push
  expect "nothing-push-names-the-recovery" 1 "nothing refuse" "workflow_dispatch naming" \
    classify --event-name push
  # A tag already at the recorded merge with no release is still "nothing
  # published": the draft has to be created, never the tag.
  set_stub absent "${expected}"
  expect "nothing-tag-already-at-merge" 0 "nothing create" "state=nothing action=create" \
    classify --event-name workflow_dispatch

  # 4. A tag at another commit is not this release: refuse and name both commits.
  set_stub absent "${other}"
  expect "tag-at-another-commit" 1 "elsewhere refuse" "state=elsewhere action=refuse" \
    classify --event-name push
  expect "tag-at-another-commit-names-both" 1 "elsewhere refuse" "${other}" \
    classify --event-name workflow_dispatch
  expect "tag-at-another-commit-names-the-merge" 1 "elsewhere refuse" "${expected}" \
    classify --event-name workflow_dispatch
  # A release pinned to another commit is 'elsewhere' even when the tag moved out
  # of the way: the publisher would otherwise publish a different commit's bytes.
  set_stub "${draft_elsewhere}" absent
  expect "release-pinned-elsewhere" 1 "elsewhere refuse" "state=elsewhere action=refuse" \
    classify --event-name workflow_dispatch

  # 4b. A target that names a branch is resolved before it is judged. A branch
  #     whose tip is not the recorded merge is not this release, whatever version
  #     the tip carries: recovering it would build and publish the tip.
  set_stub "${draft_branch}" absent "" "" "${other}"
  expect "draft-pinned-to-a-branch-elsewhere" 1 "elsewhere refuse" "state=elsewhere action=refuse" \
    classify --event-name workflow_dispatch
  expect "draft-pinned-to-a-branch-names-the-tip" 1 "elsewhere refuse" "${other}" \
    classify --event-name workflow_dispatch
  expect "draft-pinned-to-a-branch-names-the-merge" 1 "elsewhere refuse" "${expected}" \
    classify --event-name workflow_dispatch
  # The positive: a branch that does point at the recorded merge is this release.
  set_stub "${draft_branch}" absent "" "" "${expected}"
  expect "draft-pinned-to-the-recorded-merge-recovers" 0 "draft recover" \
    "state=draft action=recover" \
    classify --event-name workflow_dispatch
  # An unresolvable or unreadable target is unobservable, never "no target".
  set_stub "${draft_branch}" absent "" "" absent
  expect "unresolvable-target-fails-closed" 1 "" "could not be resolved" \
    classify --event-name workflow_dispatch
  set_stub "${draft_branch}" absent "" "" error
  expect "unreadable-target-fails-closed" 1 "" "could not be resolved" \
    classify --event-name workflow_dispatch

  # 5. Unobservable or malformed input fails closed instead of guessing.
  set_stub error "${expected}"
  expect "unreadable-release" 1 "" "could not be read" \
    classify --event-name push
  set_stub absent error
  expect "unreadable-tag" 1 "" "could not be read" \
    classify --event-name push
  set_stub absent absent
  expect "malformed-tag" 1 "" "is not a release tag" \
    bash scripts/classify-release-state.sh --tag "nonsense" --expected-commit "${expected}" \
      --repo "${repo}" --event-name push
  expect "unrecorded-expected-commit" 1 "" "recorded release merge" \
    bash scripts/classify-release-state.sh --tag "${tag}" --expected-commit "" \
      --repo "${repo}" --event-name push
  expect "unsupported-event" 1 "" "unsupported event" \
    classify --event-name pull_request

  if (( failures > 0 )); then
    echo "release-state: self-test FAIL (${failures} case(s))" >&2
    return 1
  fi
  echo "release-state: self-test PASS"
  return 0
}

if [[ "${1:-}" == "--self-test" ]]; then
  self_test
  exit $?
fi

tag=""
expected_commit="${GITHUB_SHA:-}"
repo="${GITHUB_REPOSITORY:-}"
event_name="${GITHUB_EVENT_NAME:-push}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --tag)
      tag="${2:-}"
      shift 2
      ;;
    --expected-commit)
      expected_commit="${2:-}"
      shift 2
      ;;
    --repo)
      repo="${2:-}"
      shift 2
      ;;
    --event-name)
      event_name="${2:-}"
      shift 2
      ;;
    --help | -h)
      sed -n '3,40p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      fail "unknown argument: $1"
      ;;
  esac
done

if [[ ! "${tag}" =~ ^v[0-9]+\.[0-9]+\.[0-9]+(-rc(\.[0-9]+)?)?$ ]]; then
  fail "${tag:-<empty>} is not a release tag (vX.Y.Z or vX.Y.Z-rc[.N]); refusing to classify release state for it"
fi

case "${event_name}" in
  push | workflow_dispatch) ;;
  *)
    fail "unsupported event ${event_name}; release state only applies to push and workflow_dispatch"
    ;;
esac

if [[ -z "${repo}" ]]; then
  repo="$(gh repo view --json nameWithOwner --jq '.nameWithOwner' 2>/dev/null || true)"
fi
if [[ -z "${repo}" ]]; then
  fail "repository is unknown; pass --repo or set GITHUB_REPOSITORY"
fi

if [[ ! "${expected_commit}" =~ ^[0-9a-fA-F]{40}$ ]]; then
  fail "the recorded release merge commit is unknown (${expected_commit:-<empty>}); pass --expected-commit or set GITHUB_SHA. Publication state is never classified against a branch tip"
fi
expected_commit="$(printf '%s' "${expected_commit}" | tr 'A-Z' 'a-z')"

if ! command -v gh >/dev/null 2>&1; then
  fail "gh is required to read the release and tag state"
fi

release_json="$(observe_release)"
tag_commit="$(observe_tag_commit)"
target_commit="$(observe_release_target "${release_json}")"
asset_names=""
manifest_names=""

if [[ "${tag_commit}" != "null" ]]; then
  tag_commit="$(printf '%s' "${tag_commit}" | tr 'A-Z' 'a-z')"
fi

# The published state's exactness is judged against the release's own record, so
# those two reads happen only when there is a published release to judge. A
# draft's asset set is the publisher's to rebuild, and nothing is read for it.
if [[ "${release_json}" != "null" ]] &&
  [[ "$(printf '%s' "${release_json}" | python3 -c 'import json,sys; print("published" if json.load(sys.stdin).get("isDraft") is False else "draft")')" == "published" ]]; then
  asset_names="$(observe_release_asset_names)"
  manifest_names="$(observe_manifest_names)"
fi

# The refusal line is captured even when the state is refused: the caller reads
# the state to explain itself, and the exit status is what fails closed.
set +e
state_line="$(
  python3 -c '
import json
import sys

release_arg, tag_commit, expected, event_name, tag, target_commit, asset_names, manifest_names = sys.argv[1:9]

release = json.loads(release_arg)
if release is not None and not isinstance(release, dict):
    raise SystemExit("release-state: FAIL (the release read did not return an object)")

tag_commit = None if tag_commit == "null" else tag_commit.lower()
expected = expected.lower()


def elsewhere(detail):
    print("elsewhere refuse")
    print(
        "release-state: FAIL (state=elsewhere action=refuse; " + detail + "). "
        "The publisher never moves a ref and never publishes another commit: "
        "cut a new version through the release train instead.",
        file=sys.stderr,
    )
    return 1


# A tag at another commit is not this release.
if tag_commit is not None and tag_commit != expected:
    raise SystemExit(
        elsewhere(
            f"tag {tag} is at {tag_commit} but the recorded release merge is {expected}"
        )
    )

draft = None
if release is not None:
    draft = release.get("isDraft")
    # A branch- or tag-named target is resolved to its commit before this
    # matcher runs; a target that names any commit other than the recorded
    # release merge is not this release, whatever the tag ref says.
    target = (target_commit or "").strip()
    if target and target != tag_commit and target != expected:
        raise SystemExit(
            elsewhere(
                f"the release for {tag} is pinned to {target} but the recorded release merge is {expected}"
            )
        )

if release is None:
    if event_name == "workflow_dispatch":
        print("nothing create")
        print(
            f"release-state: state=nothing action=create ({tag} has no release; a dispatch naming it at the "
            f"recorded release merge {expected} creates the tag there, create-only, then the draft)",
            file=sys.stderr,
        )
        raise SystemExit(0)
    print("nothing refuse")
    print(
        f"release-state: FAIL (state=nothing action=refuse; {tag} has no release and no published tag, so this "
        f"push has nothing to recover. Publication of {tag} at the recorded release merge {expected} is reachable "
        f"only through a workflow_dispatch naming the tag at that merge, which creates the tag there, create-only, "
        f"and never moves a ref)",
        file=sys.stderr,
    )
    raise SystemExit(1)

if draft is True:
    print("draft recover")
    print(
        f"release-state: state=draft action=recover ({tag} has a draft release; the publisher uploads every "
        f"missing asset with --clobber, verifies the uploaded bytes against the build of this run, publishes, and "
        f"verifies the closure)",
        file=sys.stderr,
    )
    raise SystemExit(0)

# Published: the checksum sidecar of the release records the build it was
# published with, and the publisher uploads exactly that build. An asset set that
# is not that manifest plus the sidecar is not a build anyone can complete: a
# published GitHub Release is immutable, so the state refuses and names the only
# action there is.
manifest = manifest_names.split("\n") if manifest_names != "missing" else None
assets = [name for name in asset_names.split("\n") if name]

if manifest is None:
    print("published-damaged refuse")
    print(
        f"release-state: FAIL (state=published-damaged action=refuse; {tag} is published at the recorded release "
        f"merge {expected} but carries no SHA256SUMS.txt, so the build it published cannot be identified. A "
        f"published GitHub Release is immutable, so this cannot be repaired: recover forward by cutting a new "
        f"version through the release train ({tag} stays as it is)",
        file=sys.stderr,
    )
    raise SystemExit(1)

expected_assets = sorted(manifest + ["SHA256SUMS.txt"])
if sorted(assets) != expected_assets:
    missing = sorted(set(expected_assets) - set(assets))
    unexpected = sorted(set(assets) - set(expected_assets))
    detail = []
    if missing:
        detail.append("missing " + ", ".join(missing))
    if unexpected:
        detail.append("not in the recorded build " + ", ".join(unexpected))
    detail_text = "; ".join(detail)
    print("published-damaged refuse")
    print(
        f"release-state: FAIL (state=published-damaged action=refuse; {tag} is published at the recorded release "
        f"merge {expected} but its asset set is not the build its own SHA256SUMS.txt records "
        f"({detail_text})). A published GitHub Release is immutable, so its assets can be neither "
        f"completed nor corrected by anyone: recover forward by cutting a new version through the release train",
        file=sys.stderr,
    )
    raise SystemExit(1)

print("published verify")
print(
    f"release-state: state=published action=verify ({tag} already has a non-draft release carrying exactly the "
    f"build its own SHA256SUMS.txt records; the publisher verifies those immutable bytes and moves nothing)",
    file=sys.stderr,
)
raise SystemExit(0)
' "${release_json}" "${tag_commit}" "${expected_commit}" "${event_name}" "${tag}" \
    "${target_commit}" "${asset_names}" "${manifest_names}"
)"
machine_status=$?
set -e

printf '%s\n' "${state_line}"
if (( machine_status != 0 )); then
  exit 1
fi
state="${state_line%% *}"
action="${state_line##* }"

if [[ "${action}" == "refuse" ]]; then
  exit 1
fi
if [[ "${state} ${action}" != "${state_line}" ]]; then
  fail "the state machine returned an unparseable line [${state_line}]"
fi

exit 0
