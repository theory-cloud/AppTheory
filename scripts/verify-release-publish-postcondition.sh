#!/usr/bin/env bash
# Purpose: verify published release tags/assets satisfy immutable release postconditions.
#
# The prepublish leg is where a failed publication used to be unrecoverable. A
# rerun of the publisher finds release-please no-oping (the release exists), and
# this gate treated every no-op as a failed publish, so it failed before the
# publisher's own recovery step could run. The gate now names the state of the
# expected tag through scripts/classify-release-state.sh and acts on it:
#
#   published  the release is public: the no-op is a publication if nothing
#              user-facing followed the tag (unchanged rule)
#   draft      a stranded draft: the prepublish leg passes so the recover step
#              runs, and the complete leg then requires the published state
#   nothing    no release at the recorded merge: a workflow_dispatch naming the
#              tag may create it, a push still fails closed (unchanged rule)
#   elsewhere  the tag or release belongs to another commit: fail closed, naming
#              both commits
#
# No state weakens a gate: the complete leg requires the published state whether
# release-please created the release or the recovery did.
#
# Two trees. This script is materialized from the workflow definition's tree,
# because a release it verifies may predate it; every fact it judges is a fact
# about the release tree - the commit the run acts on - so it works there. The
# release tree is the workspace, never this script's own path; the state machine
# it consults travels with it from the definition tree.
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
release_tree="${RELEASE_TREE:-${GITHUB_WORKSPACE:-$(pwd -P)}}"

args=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --release-tree)
      release_tree="${2:-}"
      shift 2
      ;;
    *)
      args+=("$1")
      shift
      ;;
  esac
done
if [[ ! -d "${release_tree}" ]]; then
  echo "release-publish-postcondition: FAIL (the release tree ${release_tree} is not a directory; pass --release-tree or set GITHUB_WORKSPACE)" >&2
  exit 1
fi
cd "$(cd "${release_tree}" && pwd -P)"
set -- "${args[@]}"

# The recorded release merge for the state machine is the commit this run acts
# on: a push's own commit, or the commit a recovery dispatch names and the job
# checks out (RELEASE_COMMIT). A dispatch at a later head must classify the
# commit it names, not the head of the ref it runs at, or every tag at the named
# merge would look like a tag "elsewhere".
recovery_event_name="${GITHUB_EVENT_NAME:-push}"
expected_commit="${RELEASE_COMMIT:-${GITHUB_SHA:-}}"

classify_release_state() {
  local commit="${expected_commit}"

  if [[ -z "${commit}" ]]; then
    commit="$(git rev-parse HEAD)"
  fi

  "${script_dir}/classify-release-state.sh" \
    --tag "${expected_tag}" \
    --expected-commit "${commit}" \
    --event-name "${recovery_event_name}" \
    --repo "${GITHUB_REPOSITORY:-}"
}

releasable_subject_re='^(feat|fix|perf)(\([^)]+\))?(!)?: '

is_rc_tag() {
  [[ "${1:-}" =~ ^v?[0-9]+\.[0-9]+\.[0-9]+-rc(\.[0-9]+)?$ ]]
}

is_stable_tag() {
  [[ "${1:-}" =~ ^v?[0-9]+\.[0-9]+\.[0-9]+$ ]]
}

fetch_base_branch_and_tags() {
  local base_branch="$1"

  if git remote get-url origin >/dev/null 2>&1; then
    git fetch --force --tags origin "+refs/heads/${base_branch}:refs/remotes/origin/${base_branch}" >/dev/null 2>&1
  fi
}

resolve_base_ref() {
  local base_branch="$1"

  if git rev-parse --verify --quiet "origin/${base_branch}^{commit}" >/dev/null; then
    printf 'origin/%s\n' "${base_branch}"
    return 0
  fi

  if git rev-parse --verify --quiet "${base_branch}^{commit}" >/dev/null; then
    printf '%s\n' "${base_branch}"
    return 0
  fi

  return 1
}

has_releasable_commits_since() {
  local baseline="$1"
  local base_ref="$2"
  local commit_subjects

  # Same user-facing predicate as the prerelease readiness gate:
  # git log --no-merges --format=%s <baseline>..<base_branch> |
  #   grep -Eq '^(feat|fix|perf)(\([^)]+\))?(!)?: '
  #
  # The baseline is the immutable published tag. Commits that landed before it
  # are published history and cannot make a no-op illegitimate. Any commit after
  # it, generated or human-authored, is a new change: its subject shape never
  # excuses it from publication, so a generated fix after the tag fails closed.
  #
  # Keep the subjects in memory instead of piping directly into grep -q so
  # pipefail cannot turn a matching early grep exit into a false negative.
  commit_subjects="$(git log --no-merges --format=%s "${baseline}..${base_ref}")"
  grep -Eq "${releasable_subject_re}" <<<"${commit_subjects}"
}

is_published_release() {
  local tag="$1"
  local release_state

  if ! command -v gh >/dev/null 2>&1; then
    return 1
  fi

  if ! release_state="$(
    gh release view "${tag}" \
      --json isDraft,isPrerelease \
      --jq 'if (.isDraft == false and .isPrerelease == false) then "published-stable" else "" end' \
      2>/dev/null
  )"; then
    return 1
  fi

  [[ "${release_state}" == "published-stable" ]]
}

github_repo_slug() {
  local remote_url
  local slug

  if [[ -n "${GITHUB_REPOSITORY:-}" ]]; then
    printf '%s\n' "${GITHUB_REPOSITORY}"
    return 0
  fi

  remote_url="$(git remote get-url origin 2>/dev/null || true)"
  case "${remote_url}" in
    git@github.com:*)
      slug="${remote_url#git@github.com:}"
      ;;
    https://github.com/*)
      slug="${remote_url#https://github.com/}"
      ;;
    http://github.com/*)
      slug="${remote_url#http://github.com/}"
      ;;
    *)
      return 1
      ;;
  esac

  slug="${slug%.git}"
  if [[ ! "${slug}" =~ ^[^/]+/[^/]+$ ]]; then
    return 1
  fi

  printf '%s\n' "${slug}"
}

release_json_is_published_prerelease() {
  local release_json="$1"

  python3 -c '
import json
import sys

try:
    data = json.loads(sys.stdin.read())
except json.JSONDecodeError:
    sys.exit(1)

sys.exit(0 if data.get("draft") is False and data.get("prerelease") is True else 1)
' <<<"${release_json}"
}

is_public_github_published_prerelease() {
  local tag="$1"
  local repo
  local release_json
  local token
  local curl_args=()

  if ! command -v curl >/dev/null 2>&1; then
    return 1
  fi

  if ! command -v python3 >/dev/null 2>&1; then
    return 1
  fi

  if ! repo="$(github_repo_slug)"; then
    return 1
  fi

  curl_args=(
    -fsSL
    -H "Accept: application/vnd.github+json"
    -H "X-GitHub-Api-Version: 2022-11-28"
  )
  token="${GH_TOKEN:-${GITHUB_TOKEN:-}}"
  if [[ -n "${token}" ]]; then
    curl_args+=(-H "Authorization: Bearer ${token}")
  fi

  if ! release_json="$(
    curl "${curl_args[@]}" "https://api.github.com/repos/${repo}/releases/tags/${tag}" 2>/dev/null
  )"; then
    return 1
  fi

  release_json_is_published_prerelease "${release_json}"
}

is_published_prerelease() {
  local tag="$1"
  local release_state

  if ! is_rc_tag "${tag}"; then
    return 1
  fi

  if command -v gh >/dev/null 2>&1; then
    if release_state="$(
      gh release view "${tag}" \
        --json isDraft,isPrerelease \
        --jq 'if (.isDraft == false and .isPrerelease == true) then "published-prerelease" else "" end' \
        2>/dev/null
    )"; then
      [[ "${release_state}" == "published-prerelease" ]]
      return $?
    fi
  fi

  is_public_github_published_prerelease "${tag}"
}

stable_already_published_noop_is_legitimate() {
  local base_ref

  if ! is_stable_tag "${expected_tag}"; then
    return 1
  fi

  if ! is_published_release "${expected_tag}"; then
    return 1
  fi

  if ! fetch_base_branch_and_tags "main"; then
    return 1
  fi

  if ! git rev-parse --verify --quiet "${expected_tag}^{commit}" >/dev/null; then
    return 1
  fi

  if ! base_ref="$(resolve_base_ref "main")"; then
    return 1
  fi

  if has_releasable_commits_since "${expected_tag}" "${base_ref}"; then
    return 1
  fi

  echo "release-publish-postcondition: PASS (already published ${expected_tag}; legitimate no-op)"
}

prerelease_already_published_noop_is_legitimate() {
  local base_ref

  if ! is_rc_tag "${expected_tag}"; then
    return 1
  fi

  if ! is_published_prerelease "${expected_tag}"; then
    return 1
  fi

  if ! fetch_base_branch_and_tags "premain"; then
    return 1
  fi

  if ! git rev-parse --verify --quiet "${expected_tag}^{commit}" >/dev/null; then
    return 1
  fi

  if ! base_ref="$(resolve_base_ref "premain")"; then
    return 1
  fi

  if has_releasable_commits_since "${expected_tag}" "${base_ref}"; then
    return 1
  fi

  echo "release-publish-postcondition: PASS (already published ${expected_tag}; legitimate no-op)"
}

require_created_tag() {
  local expected_shape="$1"
  local phase_name="${2:-${phase:-prepublish}}"

  if [[ "${release_created}" != "true" ]]; then
    local state_line=""
    local state=""
    local action=""

    # One authority names the state; this gate only decides what the state
    # means for the phase it is in.
    if ! state_line="$(classify_release_state)"; then
      echo "release-publish-postcondition: FAIL (publication state refused for ${expected_tag} at ${expected_commit:-<unknown>}; release_created=${release_created:-<empty>})" >&2
    else
      read -r state action <<<"${state_line}"
    fi

    case "${state} ${action}" in
      "published verify")
        if [[ "${expected_shape}" == "stable" ]] && stable_already_published_noop_is_legitimate; then
          return 0
        fi
        if [[ "${expected_shape}" == "RC" ]] && prerelease_already_published_noop_is_legitimate; then
          return 0
        fi
        ;;
      "draft recover")
        if [[ "${phase_name}" == "prepublish" ]]; then
          echo "release-publish-postcondition: PASS (state=draft: ${expected_tag} has a stranded draft release, so this run's recover step uploads every missing asset, verifies the exact uploaded set, publishes, and the complete leg then requires the published state)"
          return 0
        fi
        echo "release-publish-postcondition: FAIL (state=draft after the publisher ran: the recovery did not publish ${expected_tag}. Inspect with 'scripts/diagnose-release-state.sh --tag ${expected_tag}' and rerun the recover step)" >&2
        return 1
        ;;
      "nothing create")
        if [[ "${phase_name}" == "prepublish" ]]; then
          echo "release-publish-postcondition: PASS (state=nothing: ${expected_tag} has no release at the recorded release merge ${expected_commit}, so this dispatch's recover step creates the tag there create-only, then the draft, the upload and the publication)"
          return 0
        fi
        echo "release-publish-postcondition: FAIL (state=nothing after the publisher ran: the recovery did not create and publish ${expected_tag} at ${expected_commit}. Inspect with 'scripts/diagnose-release-state.sh --tag ${expected_tag}' and rerun the recover step)" >&2
        return 1
        ;;
    esac

    echo "release-publish-postcondition: FAIL (release-please no-op is a failed ${expected_shape} publish gate; release_created=${release_created:-<empty>})" >&2
    echo "release-publish-postcondition: recovery (confirm this publisher ran at the recorded merge of release-please--branches-${channel_base_branch}; if ${expected_tag} has no published release, merge the generated release PR or dispatch this publisher with tag_name=${expected_tag} at that merge; if it is published, no user-facing commit may follow it. Inspect with 'scripts/diagnose-release-state.sh --tag ${expected_tag}' and rerun the publisher run for that release-PR merge)" >&2
    return 1
  fi

  if [[ -z "${tag_name}" ]]; then
    echo "release-publish-postcondition: FAIL (${expected_shape} publish gate created a release without tag_name)" >&2
    return 1
  fi

  if [[ "${tag_name}" != "${expected_tag}" ]]; then
    echo "release-publish-postcondition: FAIL (${expected_shape} tag ${tag_name} != expected ${expected_tag})" >&2
    return 1
  fi
}

run_go_module_verifier() {
  scripts/verify-go-module-tags.sh "$1" "$2"
}

verify_go_module_postcondition() {
  local release_tag
  local major
  local source_commit

  if [[ "${phase}" != "complete" ]]; then
    return 0
  fi

  release_tag="${tag_name:-${expected_tag}}"
  if [[ ! "${release_tag}" =~ ^v([0-9]+)\.[0-9]+\.[0-9]+(-rc(\.[0-9]+)?)?$ ]]; then
    echo \
      "release-publish-postcondition: FAIL (cannot derive Go module contract from ${release_tag})" \
      >&2
    return 1
  fi
  major="${BASH_REMATCH[1]}"
  if (( major < 2 )); then
    echo \
      "release-publish-postcondition: SKIP (${release_tag} predates the v2 Go module tag contract)"
    return 0
  fi

  fetch_base_branch_and_tags "${channel_base_branch}" || {
    echo \
      "release-publish-postcondition: FAIL (could not fetch ${channel_base_branch} and module tags)" \
      >&2
    return 1
  }
  source_commit="$(git rev-parse --verify "${release_tag}^{commit}" 2>/dev/null || true)"
  if [[ ! "${source_commit}" =~ ^[0-9a-f]{40}$ ]]; then
    echo \
      "release-publish-postcondition: FAIL (${release_tag} is not a local immutable commit tag)" \
      >&2
    return 1
  fi

  run_go_module_verifier "${release_tag}" "${source_commit}" || return 1
  echo \
    "release-publish-postcondition: PASS (${release_tag} root + nested Go modules resolve at ${source_commit})"
}

verify_release_pairing_postcondition() {
  local release_tag="$1"

  if [[ "${phase}" != "complete" ]]; then
    return 0
  fi

  # Pair every release this run published - the one release-please created and
  # the one the recovery published - because the release that exists is then the
  # release this run published. Only an already-published release this run merely
  # verified is skipped: re-pairing a release from an earlier cycle against the
  # current tree would report skew in a release nobody changed (the
  # known-unfixable v4.2.4 asset), and that window is covered by
  # scripts/verify-release-branch.sh on the next publish.
  if [[ "${release_created}" != "true" ]] && [[ "${recovery_action:-}" != "recover" ]] &&
    [[ "${recovery_action:-}" != "create" ]]; then
    return 0
  fi

  # Post-publish leg: download the immutable asset the apptheory-init templates point
  # at and prove it pairs with their CDK pins. This closes the skew a pre-pack check
  # cannot see - assets built from a tree other than the one whose templates shipped.
  bash scripts/verify-release-pairing.sh --published --tag "${release_tag}" || return 1
  echo \
    "release-publish-postcondition: PASS (${release_tag} apptheory-init templates pair with the published CDK asset)"
}

commit_self_test_change() {
  local subject="$1"
  local path="$2"
  local content="$3"

  printf '%s\n' "${content}" >"${path}"
  git add "${path}"
  git \
    -c user.name="AppTheory Release Self Test" \
    -c user.email="apptheory-release-self-test@example.invalid" \
    commit -q -m "${subject}"
}

self_test_stable_already_published_noop() {
  local tmp
  local output

  tmp="$(mktemp -d)"
  (
    cd "${tmp}"
    git init -q
    git checkout -q -b main
    commit_self_test_change "chore: seed stable baseline" "self-test.txt" "baseline"
    # The generated stable release and artifact-sync commits are inside the
    # published tag: they are already-published history.
    commit_self_test_change "fix(release): sync generated release artifacts" "self-test.txt" "generated-sync-in-tag"
    commit_self_test_change "fix(main): release 1.0.0" "self-test.txt" "generated-release-in-tag"
    git update-ref refs/tags/v1.0.0 HEAD

    expected_tag="v1.0.0"
    release_created="false"
    tag_name=""

    is_published_release() {
      [[ "${1:-}" == "v1.0.0" ]]
    }
    classify_release_state() {
      echo "published verify"
    }

    commit_self_test_change "docs: internal release note" "self-test.txt" "docs"
    if ! output="$(require_created_tag "stable" 2>&1)"; then
      printf '%s\n' "${output}" >&2
      echo "release-publish-postcondition: FAIL (self-test stable already-published no-op was rejected)" >&2
      return 1
    fi
    grep -Fq "already published v1.0.0; legitimate no-op" <<<"${output}" || {
      printf '%s\n' "${output}" >&2
      echo "release-publish-postcondition: FAIL (self-test stable no-op did not report already-published tolerance)" >&2
      return 1
    }
    echo "release-publish-postcondition: PASS (self-test stable already-published tag with only published history passed)"

    # A generated fix-typed commit created after the immutable tag is a new
    # post-tag change: it must fail closed, not pass as an already-published no-op.
    commit_self_test_change "fix(release): sync generated release artifacts" "self-test.txt" "generated-sync-after"
    if output="$(require_created_tag "stable" 2>&1)"; then
      printf '%s\n' "${output}" >&2
      echo "release-publish-postcondition: FAIL (self-test stable generated artifact sync after the tag was accepted as an already-published no-op)" >&2
      return 1
    fi
    grep -Fq "release-publish-postcondition: FAIL (release-please no-op is a failed stable publish gate; release_created=false)" <<<"${output}" || {
      printf '%s\n' "${output}" >&2
      echo "release-publish-postcondition: FAIL (self-test stable generated artifact sync after the tag did not fail closed)" >&2
      return 1
    }
    echo "release-publish-postcondition: PASS (self-test stable generated artifact sync after the tag failed closed)"

    commit_self_test_change "fix(main): release 1.0.1" "self-test.txt" "generated-release-after"
    if output="$(require_created_tag "stable" 2>&1)"; then
      printf '%s\n' "${output}" >&2
      echo "release-publish-postcondition: FAIL (self-test stable generated release commit after the tag was accepted as an already-published no-op)" >&2
      return 1
    fi
    grep -Fq "release-publish-postcondition: FAIL (release-please no-op is a failed stable publish gate; release_created=false)" <<<"${output}" || {
      printf '%s\n' "${output}" >&2
      echo "release-publish-postcondition: FAIL (self-test stable generated release commit after the tag did not fail closed)" >&2
      return 1
    }
    echo "release-publish-postcondition: PASS (self-test stable generated release commit after the tag failed closed)"

    commit_self_test_change "fix(parser): release v2 of caching" "self-test.txt" "lookalike"
    if output="$(require_created_tag "stable" 2>&1)"; then
      printf '%s\n' "${output}" >&2
      echo "release-publish-postcondition: FAIL (self-test stable lookalike fix was accepted as an already-published no-op)" >&2
      return 1
    fi
    echo "release-publish-postcondition: PASS (self-test stable lookalike fix after the tag failed closed)"

    commit_self_test_change "perf: self-test releasable change" "self-test.txt" "perf"
    if output="$(require_created_tag "stable" 2>&1)"; then
      printf '%s\n' "${output}" >&2
      echo "release-publish-postcondition: FAIL (self-test stable genuine miss was accepted)" >&2
      return 1
    fi
    grep -Fq "release-publish-postcondition: FAIL (release-please no-op is a failed stable publish gate; release_created=false)" <<<"${output}" || {
      printf '%s\n' "${output}" >&2
      echo "release-publish-postcondition: FAIL (self-test stable genuine miss did not preserve the fail-closed message)" >&2
      return 1
    }
    echo "release-publish-postcondition: PASS (self-test stable already-published tag with a user-facing commit failed closed)"
  )
  rm -rf "${tmp}"
}

self_test_prerelease_already_published_noop() {
  local tmp
  local output

  tmp="$(mktemp -d)"
  (
    cd "${tmp}"
    git init -q
    git checkout -q -b premain
    commit_self_test_change "chore: seed RC baseline" "self-test.txt" "baseline"
    # The generated RC release and artifact-sync commits are inside the published
    # prerelease tag.
    commit_self_test_change "fix(release): sync generated release artifacts" "self-test.txt" "generated-sync-in-tag"
    commit_self_test_change "fix(premain): release 1.0.0-rc" "self-test.txt" "generated-release-in-tag"
    git update-ref refs/tags/v1.0.0-rc HEAD

    expected_tag="v1.0.0-rc"
    release_created="false"
    tag_name=""

    is_published_prerelease() {
      [[ "${1:-}" == "v1.0.0-rc" ]]
    }
    classify_release_state() {
      echo "published verify"
    }

    commit_self_test_change "docs: internal RC note" "self-test.txt" "docs"
    if ! output="$(require_created_tag "RC" 2>&1)"; then
      printf '%s\n' "${output}" >&2
      echo "release-publish-postcondition: FAIL (self-test prerelease already-published no-op was rejected)" >&2
      return 1
    fi
    grep -Fq "already published v1.0.0-rc; legitimate no-op" <<<"${output}" || {
      printf '%s\n' "${output}" >&2
      echo "release-publish-postcondition: FAIL (self-test prerelease no-op did not report already-published tolerance)" >&2
      return 1
    }
    echo "release-publish-postcondition: PASS (self-test prerelease already-published tag with only published history passed)"

    # Any post-tag commit, generated or human-authored, is a new change: it must
    # fail closed rather than pass as an already-published no-op.
    commit_self_test_change "fix(release): sync generated release artifacts" "self-test.txt" "generated-sync-after"
    if output="$(require_created_tag "RC" 2>&1)"; then
      printf '%s\n' "${output}" >&2
      echo "release-publish-postcondition: FAIL (self-test prerelease generated artifact sync after the tag was accepted as an already-published no-op)" >&2
      return 1
    fi
    grep -Fq "release-publish-postcondition: FAIL (release-please no-op is a failed RC publish gate; release_created=false)" <<<"${output}" || {
      printf '%s\n' "${output}" >&2
      echo "release-publish-postcondition: FAIL (self-test prerelease generated artifact sync after the tag did not fail closed)" >&2
      return 1
    }
    echo "release-publish-postcondition: PASS (self-test prerelease generated artifact sync after the tag failed closed)"

    commit_self_test_change "fix(premain): release 1.0.1-rc" "self-test.txt" "generated-release-after"
    if output="$(require_created_tag "RC" 2>&1)"; then
      printf '%s\n' "${output}" >&2
      echo "release-publish-postcondition: FAIL (self-test prerelease generated release commit after the tag was accepted as an already-published no-op)" >&2
      return 1
    fi
    grep -Fq "release-publish-postcondition: FAIL (release-please no-op is a failed RC publish gate; release_created=false)" <<<"${output}" || {
      printf '%s\n' "${output}" >&2
      echo "release-publish-postcondition: FAIL (self-test prerelease generated release commit after the tag did not fail closed)" >&2
      return 1
    }
    echo "release-publish-postcondition: PASS (self-test prerelease generated release commit after the tag failed closed)"

    commit_self_test_change "fix(premain): release 2FA hardening" "self-test.txt" "lookalike"
    if output="$(require_created_tag "RC" 2>&1)"; then
      printf '%s\n' "${output}" >&2
      echo "release-publish-postcondition: FAIL (self-test prerelease lookalike fix was accepted as an already-published no-op)" >&2
      return 1
    fi
    echo "release-publish-postcondition: PASS (self-test prerelease lookalike fix after the tag failed closed)"

    commit_self_test_change "fix: self-test releasable change" "self-test.txt" "fix"
    if output="$(require_created_tag "RC" 2>&1)"; then
      printf '%s\n' "${output}" >&2
      echo "release-publish-postcondition: FAIL (self-test prerelease genuine miss was accepted)" >&2
      return 1
    fi
    grep -Fq "release-publish-postcondition: FAIL (release-please no-op is a failed RC publish gate; release_created=false)" <<<"${output}" || {
      printf '%s\n' "${output}" >&2
      echo "release-publish-postcondition: FAIL (self-test prerelease genuine miss did not preserve the fail-closed message)" >&2
      return 1
    }
    echo "release-publish-postcondition: PASS (self-test prerelease already-published tag with a user-facing commit failed closed)"
  )
  rm -rf "${tmp}"
}

self_test_complete_go_module_postcondition() {
  local tmp
  local source_commit
  local calls

  tmp="$(mktemp -d)"
  (
    cd "${tmp}"
    git init -q
    git checkout -q -b main
    commit_self_test_change "chore: seed v2 module postcondition" "self-test.txt" "v2"
    source_commit="$(git rev-parse HEAD)"
    git update-ref refs/tags/v2.0.0 "${source_commit}"

    expected_tag="v2.0.0"
    tag_name="v2.0.0"
    channel_base_branch="main"
    calls="${tmp}/calls.txt"

    fetch_base_branch_and_tags() {
      return 0
    }
    run_go_module_verifier() {
      printf '%s %s\n' "$1" "$2" >>"${calls}"
    }

    phase="prepublish"
    verify_go_module_postcondition
    if [[ -e "${calls}" ]]; then
      echo \
        "release-publish-postcondition: FAIL (prepublish phase ran the external Go resolver)" \
        >&2
      return 1
    fi

    phase="complete"
    verify_go_module_postcondition >/dev/null
    grep -Fxq "v2.0.0 ${source_commit}" "${calls}" || {
      echo \
        "release-publish-postcondition: FAIL (complete phase did not prove the exact Go module tag)" \
        >&2
      return 1
    }
  )
  rm -rf "${tmp}"
  echo \
    "release-publish-postcondition: PASS (self-test complete phase proves exact Go module resolution)"
}

if [[ "${1:-}" == "--self-test" ]]; then
  self_test_stable_already_published_noop
  self_test_prerelease_already_published_noop
  self_test_complete_go_module_postcondition
  exit $?
fi

channel="${1:-}"
release_created="${2:-}"
tag_name="${3:-}"
phase="${4:-prepublish}"
# The action the recovery took in this job (`recover`, `create`, `verify`, or
# empty when the recover step did not run because release-please created the
# release). It is how the closure knows whether the release that exists is the
# one this run published.
recovery_action="${RELEASE_RECOVERY_ACTION:-}"

case "${channel}" in
  prerelease)
    channel_base_branch="premain"
    ;;
  stable)
    channel_base_branch="main"
    ;;
  *)
    echo \
      "release-publish-postcondition: FAIL (usage: $0 prerelease|stable <release_created> <tag_name> prepublish|complete)" \
      >&2
    exit 1
    ;;
esac
case "${phase}" in
  prepublish|complete) ;;
  *)
    echo \
      "release-publish-postcondition: FAIL (phase must be prepublish or complete; got ${phase})" \
      >&2
    exit 1
    ;;
esac

expected_tag="v$(./scripts/read-version.sh)"

case "${channel}" in
  prerelease)
    if is_rc_tag "${expected_tag}"; then
      require_created_tag "RC" "${phase}" || exit 1
      verify_go_module_postcondition || exit 1
      verify_release_pairing_postcondition "${tag_name:-${expected_tag}}" || exit 1
      if [[ "${release_created}" != "true" ]]; then
        exit 0
      fi
      if ! is_rc_tag "${tag_name}"; then
        echo "release-publish-postcondition: FAIL (prerelease tag ${tag_name} is not RC-shaped)" >&2
        exit 1
      fi
      echo "release-publish-postcondition: PASS (RC ${tag_name})"
      exit 0
    fi

    if [[ "${release_created}" == "true" ]]; then
      echo "release-publish-postcondition: FAIL (premain must not publish stable-shaped tag ${tag_name:-<empty>})" >&2
      exit 1
    fi

    echo "release-publish-postcondition: PASS (pending RC PR generation for ${expected_tag})"
    ;;
  stable)
    if is_rc_tag "${expected_tag}"; then
      if [[ "${release_created}" == "true" ]]; then
        echo "release-publish-postcondition: FAIL (main must never create or advertise RC tag ${tag_name:-<empty>})" >&2
        exit 1
      fi
      echo "release-publish-postcondition: PASS (pending stable PR generation from RC handoff ${expected_tag})"
      exit 0
    fi

    require_created_tag "stable" "${phase}" || exit 1
    verify_go_module_postcondition || exit 1
    verify_release_pairing_postcondition "${tag_name:-${expected_tag}}" || exit 1
    if [[ "${release_created}" != "true" ]]; then
      exit 0
    fi
    if ! is_stable_tag "${tag_name}"; then
      echo "release-publish-postcondition: FAIL (stable tag ${tag_name} is not stable-shaped)" >&2
      exit 1
    fi
    echo "release-publish-postcondition: PASS (stable ${tag_name})"
    ;;
esac
