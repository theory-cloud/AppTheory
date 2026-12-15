#!/usr/bin/env bash
# Purpose: create the release tag for a recorded release merge, create-only.
#
# The publisher's "nothing" state is a tag and a release that never existed (a
# failed publication whose draft and tag were removed, or a fresh merge whose
# release-please run never reached the tag). Recovering it must not invent a
# version and must not move a ref: this script creates refs/tags/<tag> at the
# recorded release merge only, and refuses anything else.
#
# Create-only is enforced twice: `git push` refuses to update an existing tag
# ref without --force (which this script never passes), and every path re-reads
# the remote ref afterwards, so a concurrent publisher can only win by writing
# the exact same commit. An existing ref at another commit is immutable history:
# the answer is a new version through the release train, never a retag.
#
# Usage:
#   scripts/publish-release-tag.sh <vX.Y.Z[-rc[.N]]> <recorded-release-merge-sha> \
#     [--release-tree <dir>]
#   scripts/publish-release-tag.sh --self-test
#
# Exit status: 0 when the tag exists at the requested commit (created now, or
# already there). 1 for a malformed tag, an unknown or partial commit, or an
# existing ref at another commit. Nothing else is printed on stdout.
# This script is materialized from the workflow definition's tree and creation is
# a fact about the release tree - the commit the run acts on, which is the object
# the tag is created at. The release tree is the workspace, never this script's
# own path.
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
release_tree="${RELEASE_TREE:-${GITHUB_WORKSPACE:-$(pwd -P)}}"
if [[ ! -d "${release_tree}" ]]; then
  echo "release-tag: FAIL (the release tree ${release_tree} is not a directory; pass --release-tree or set GITHUB_WORKSPACE)" >&2
  exit 1
fi
release_tree="$(cd "${release_tree}" && pwd -P)"

fail() {
  echo "release-tag: FAIL ($*)" >&2
  exit 1
}

remote_ref_target() {
  # Prints the commit a remote tag points at, or nothing when the ref is absent.
  # A transport failure is not absence: it fails closed so a network blip cannot
  # become permission to create a tag that already exists elsewhere.
  local output=""
  local line=""
  local sha=""
  local peeled=""

  if ! output="$(git -C "${release_tree}" ls-remote --tags "${remote}" "refs/tags/${tag}" "refs/tags/${tag}^{}" 2>&1)"; then
    fail "the remote tag ${tag} could not be read from ${remote}: $(printf '%s' "${output}" | head -n 1)"
  fi

  while IFS= read -r line; do
    [[ -z "${line}" ]] && continue
    sha="${line%%$'\t'*}"
    case "${line}" in
      *"refs/tags/${tag}^{}") peeled="${sha}" ;;
      *"refs/tags/${tag}") [[ -z "${peeled}" ]] && sha_of_ref="${sha}" ;;
    esac
  done <<<"${output}"

  if [[ -n "${peeled}" ]]; then
    printf '%s\n' "${peeled}"
    return 0
  fi
  if [[ -n "${sha_of_ref:-}" ]]; then
    printf '%s\n' "${sha_of_ref}"
  fi
}

self_test() {
  local tmp failures=0 remote work source_commit other_commit output status observed

  tmp="$(mktemp -d)"
  trap 'rm -rf "${tmp}"' RETURN
  remote="${tmp}/remote.git"
  work="${tmp}/work"

  git init -q --bare "${remote}"
  git init -q "${work}"
  mkdir -p "${work}/scripts"

  # The self-test runs a copy of this exact file inside the fixture repository -
  # the code under test is byte-identical to the code the publisher runs - and
  # names the fixture as its release tree, never the runner's workspace.
  cp "${script_dir}/publish-release-tag.sh" "${work}/scripts/publish-release-tag.sh"

  (
    cd "${work}"
    git checkout -q -b premain
    printf '%s\n' "7.10.0-rc" >VERSION
    git add VERSION
    git -c user.name="AppTheory Release Tag Self Test" \
      -c user.email="apptheory-release-tag-self-test@example.invalid" \
      commit -q -m "chore: seed the release merge"
    source_commit="$(git rev-parse HEAD)"
    printf '%s\n' "other" >other.txt
    git add other.txt
    git -c user.name="AppTheory Release Tag Self Test" \
      -c user.email="apptheory-release-tag-self-test@example.invalid" \
      commit -q -m "chore: seed another commit"
    other_commit="$(git rev-parse HEAD)"
    git remote add origin "${remote}"
    git push -q origin HEAD:refs/heads/premain

    remote="origin"

    # 1. An absent tag is created at exactly the requested commit, and the
    #    remote ends up with that one new tag and nothing else.
    publish_tag() {
      env -u GITHUB_WORKSPACE -u RELEASE_TREE \
        bash scripts/publish-release-tag.sh "$@" --release-tree "${work}"
    }

    output="$(GIT_REMOTE="${remote}" publish_tag "v7.10.0-rc" "${source_commit}")"
    grep -Fq "CREATE (v7.10.0-rc -> ${source_commit})" <<<"${output}" || {
      printf '%s\n' "${output}" >&2
      echo "release-tag: self-test FAIL (an absent tag was not created at the recorded merge)" >&2
      exit 1
    }
    [[ "$(git --git-dir="${tmp}/remote.git" rev-parse refs/tags/v7.10.0-rc)" == "${source_commit}" ]] || {
      echo "release-tag: self-test FAIL (the created tag does not point at the recorded merge)" >&2
      exit 1
    }
    [[ "$(git --git-dir="${tmp}/remote.git" for-each-ref --format='%(refname)' refs/tags | wc -l | tr -d ' ')" == "1" ]] || {
      echo "release-tag: self-test FAIL (creating the tag wrote another ref)" >&2
      exit 1
    }
    echo "release-tag: self-test PASS (an absent tag is created at the recorded merge, and only that ref)"

    # 2. The same request is idempotent and moves nothing.
    output="$(GIT_REMOTE="${remote}" publish_tag "v7.10.0-rc" "${source_commit}")"
    grep -Fq "KEEP (v7.10.0-rc already targets ${source_commit})" <<<"${output}" || {
      printf '%s\n' "${output}" >&2
      echo "release-tag: self-test FAIL (an existing same-commit tag was not kept)" >&2
      exit 1
    }
    echo "release-tag: self-test PASS (a same-commit tag is kept, never rewritten)"

    # 3. An existing tag at another commit is refused and stays where it is.
    set +e
    output="$(GIT_REMOTE="${remote}" publish_tag "v7.10.0-rc" "${other_commit}" 2>&1)"
    status=$?
    set -e
    [[ "${status}" == "1" ]] || {
      printf '%s\n' "${output}" >&2
      echo "release-tag: self-test FAIL (an existing tag at another commit was accepted, exit ${status})" >&2
      exit 1
    }
    grep -Fq "refs are immutable" <<<"${output}" || {
      printf '%s\n' "${output}" >&2
      echo "release-tag: self-test FAIL (the conflicting tag did not name the immutable-ref refusal)" >&2
      exit 1
    }
    [[ "$(git --git-dir="${tmp}/remote.git" rev-parse refs/tags/v7.10.0-rc)" == "${source_commit}" ]] || {
      echo "release-tag: self-test FAIL (a refused publish moved the existing tag)" >&2
      exit 1
    }
    echo "release-tag: self-test PASS (an existing tag at another commit is refused and never moved)"

    # 4. A malformed tag or an unusable commit creates nothing.
    for bad in "nonsense" "v7.10" "7.10.0-rc" "v7.10.0-rc/evil"; do
      set +e
      output="$(GIT_REMOTE="${remote}" publish_tag "${bad}" "${source_commit}" 2>&1)"
      status=$?
      set -e
      [[ "${status}" == "1" ]] || {
        printf '%s\n' "${output}" >&2
        echo "release-tag: self-test FAIL (malformed tag ${bad} was accepted)" >&2
        exit 1
      }
    done
    set +e
    output="$(GIT_REMOTE="${remote}" publish_tag "v7.11.0-rc" "${source_commit:0:12}" 2>&1)"
    status=$?
    set -e
    [[ "${status}" == "1" ]] || {
      printf '%s\n' "${output}" >&2
      echo "release-tag: self-test FAIL (a partial commit was accepted as a tag target)" >&2
      exit 1
    }
    grep -Fq "full 40-character commit" <<<"${output}" || {
      printf '%s\n' "${output}" >&2
      echo "release-tag: self-test FAIL (a partial commit did not name the full-commit requirement)" >&2
      exit 1
    }
    [[ "$(git --git-dir="${tmp}/remote.git" for-each-ref --format='%(refname)' refs/tags | wc -l | tr -d ' ')" == "1" ]] || {
      echo "release-tag: self-test FAIL (a refused publish created a ref)" >&2
      exit 1
    }
    echo "release-tag: self-test PASS (a malformed tag or an unusable commit creates nothing)"

    # 5. A commit that this checkout cannot resolve creates nothing: the
    #    publisher never tags a commit it cannot prove.
    set +e
    output="$(GIT_REMOTE="${remote}" publish_tag "v7.11.0-rc" "0000000000000000000000000000000000000000" 2>&1)"
    status=$?
    set -e
    [[ "${status}" == "1" ]] || {
      printf '%s\n' "${output}" >&2
      echo "release-tag: self-test FAIL (an unresolvable commit was accepted)" >&2
      exit 1
    }
    echo "release-tag: self-test PASS (an unresolvable commit creates nothing)"
  ) || failures=$((failures + 1))

  if (( failures > 0 )); then
    echo "release-tag: self-test FAIL (${failures} case(s))" >&2
    return 1
  fi
  echo "release-tag: self-test PASS"
  return 0
}

if [[ "${1:-}" == "--self-test" ]]; then
  self_test
  exit $?
fi

tag="${1:-}"
target="${2:-}"
shift 2 2>/dev/null || true
while [[ $# -gt 0 ]]; do
  case "$1" in
    --release-tree)
      release_tree="${2:-}"
      shift 2
      ;;
    *)
      fail "usage: $0 <vX.Y.Z[-rc[.N]]> <recorded-release-merge-sha> [--release-tree <dir>]"
      ;;
  esac
done

if [[ -z "${tag}" || -z "${target}" ]]; then
  fail "usage: $0 <vX.Y.Z[-rc[.N]]> <recorded-release-merge-sha> [--release-tree <dir>]"
fi

if [[ ! -d "${release_tree}" ]]; then
  fail "the release tree ${release_tree} is not a directory; pass --release-tree or set GITHUB_WORKSPACE"
fi
release_tree="$(cd "${release_tree}" && pwd -P)"

if [[ ! "${tag}" =~ ^v[0-9]+\.[0-9]+\.[0-9]+(-rc(\.[0-9]+)?)?$ ]]; then
  fail "${tag} is not a release tag (vX.Y.Z or vX.Y.Z-rc[.N]); refusing to create a ref for it"
fi

if [[ ! "${target}" =~ ^[0-9a-fA-F]{40}$ ]]; then
  fail "${target} is not a full 40-character commit; a tag is only ever created at the commit the release merge recorded, never at a branch name or a short SHA"
fi
target="$(printf '%s' "${target}" | tr 'A-Z' 'a-z')"

if ! resolved="$(git -C "${release_tree}" rev-parse --verify --quiet "${target}^{commit}" 2>/dev/null)"; then
  fail "${target} is not a commit in this checkout; fetch it before creating ${tag} at it"
fi
if [[ "${resolved}" != "${target}" ]]; then
  fail "${target} resolves to ${resolved}; refusing to create ${tag} at anything but the exact commit the release merge recorded"
fi

remote="${GIT_REMOTE:-origin}"
sha_of_ref=""

existing="$(remote_ref_target)"

if [[ -n "${existing}" ]]; then
  if [[ "${existing}" != "${target}" ]]; then
    fail "${tag} already targets ${existing}; expected ${target}; refs are immutable, so this publisher refuses to move it. Cut a new version through the release train"
  fi
  echo "release-tag: KEEP (${tag} already targets ${target})"
  exit 0
fi

# No --force, ever: git refuses to update an existing tag ref, so a concurrent
# publisher can only win by writing this exact commit.
if git -C "${release_tree}" push "${remote}" "${target}:refs/tags/${tag}" >/dev/null 2>&1; then
  echo "release-tag: CREATE (${tag} -> ${target})"
else
  existing="$(remote_ref_target)"
  if [[ "${existing}" != "${target}" ]]; then
    fail "${tag} could not be created at ${target}; it now targets ${existing:-nothing}. Refusing to retry a moved or racing ref"
  fi
  echo "release-tag: KEEP (${tag} concurrently created at ${target})"
fi

observed="$(remote_ref_target)"
if [[ "${observed}" != "${target}" ]]; then
  fail "${tag} post-create target ${observed:-nothing} != ${target}"
fi

echo "release-tag: PASS (${tag} -> ${target})"
