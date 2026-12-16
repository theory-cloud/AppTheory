#!/usr/bin/env bash
# Purpose: the release pull request and the release tree, as facts with one reader.
#
# The lane needs three facts about a release, and every one of them is about the
# *release's* commit - not about the commit the workflow run stands at:
#
#   * which merged pull request on the release-please branch produced it - read
#     from the REST pulls list, by the release-please label it carries and by the
#     `VERSION` its merge commit records. Never by title, and never through
#     `gh pr list --label`/`--search`: that path answers from GitHub's search
#     index, which is eventually consistent, and attempt 1 of run 49819372796 was
#     refused by a lookup that answered nothing 1m56s after the merge while the
#     REST pulls list already showed the pull request merged;
#   * its merge commit - Release Please's `buildRelease` sets the release's `sha`
#     to the merged pull request's merge commit and `createRelease` posts it as
#     `target_commitish`, so a re-created release is bound to that commit and
#     never to the head of the branch a dispatch runs at;
#   * the version that commit's tree records in `VERSION`.
#
# Run 49552765086 and the stranded `v7.10.0-rc` are the two ways this goes wrong:
# a step that reads these facts without a token cannot read them at all, and a
# step that assumes the facts match its own `github.sha` refuses every release a
# recovery re-creates at a branch head that has moved on. So the facts live here
# and are read the same way by the recovery step, the draft proof and the
# published verifier.
#
# A pull request's *title* is not one of these facts. The code owner's approval of
# a promotion or release pull request is the release intent (operator ruling,
# 2026-12-16): the lane verifies commits, trees, tags, targets, assets and
# recorded evidence, and never a title, a label's text, a version's shape or a
# release-please version override footer.
#
# Sourced, not executed: `source scripts/lib/release-pull-request.sh`.
# Env: GH_TOKEN (or GITHUB_TOKEN) for every function that reaches GitHub;
#      GITHUB_REPOSITORY for the pull request reads; GH_BIN to override the gh
#      binary (the rehearsal's stub).
#
# It lives in `scripts/release/` rather than `scripts/lib/` on purpose: the gates that
# own the build, unit, contract-test, consumer-install and examples inputs declare
# `scripts/lib/` as theirs, and a library only the release lane reads must not
# re-scope five unrelated records every time the lane changes.
#
# shellcheck shell=bash

_release_pull_request_gh_bin() {
  printf '%s' "${GH_BIN:-gh}"
}

# The version a commit's tree records in VERSION, read the way
# scripts/read-version.sh reads it from a checkout: first line, release-please
# comment stripped, whitespace removed. Reading the blob at that commit is the
# same file the release tree's own reader reads, without needing that tree.
release_version_at() { # <commit>
  local commit="${1:?missing commit}"
  local raw first value

  raw="$(git cat-file blob "${commit}:VERSION" 2>/dev/null)" || {
    echo "release-version: FAIL (${commit} is not a commit this checkout has, or its tree has no VERSION)" >&2
    return 1
  }
  first="${raw%%$'\n'*}"
  first="${first%%#*}"
  value="$(printf '%s' "${first}" | tr -d ' \t\r\n')"
  if [[ -z "${value}" ]]; then
    echo "release-version: FAIL (${commit} records an empty VERSION)" >&2
    return 1
  fi
  printf '%s' "${value}"
}

# A release's targetCommitish, resolved to a commit this checkout has. `main` and a
# SHA resolve the same way, because Release Please names its target either way.
release_target_commit() { # <target-commitish>
  local target="${1:?missing target commitish}"
  local resolved

  resolved="$(git rev-parse --verify --quiet "${target}^{commit}" 2>/dev/null || true)"
  if [[ -z "${resolved}" ]]; then
    resolved="$(git rev-parse --verify --quiet "${target}" 2>/dev/null || true)"
  fi
  printf '%s' "$(printf '%s' "${resolved}" | tr 'A-Z' 'a-z')"
}

# The most pages of closed pull requests a lane will read before it refuses. A
# release pull request is always among the most recently updated closed pull
# requests on its base, so this bound is far above anything real: it exists so a
# list that never ends fails by name instead of looping.
RELEASE_PULLS_MAX_PAGES="${RELEASE_PULLS_MAX_PAGES:-50}"

# How many pages the last read of the closed pull requests walked. A caller states
# it in a refusal, because "no merged release pull request records this version"
# and "the one that does is past the page I read" are different facts, and a
# refusal that cannot tell them apart is the misleading kind: it names an unrelated
# pull request as the reason a release cannot be recovered.
RELEASE_PULLS_PAGES=0

# The merged pull requests on a release-please branch, exactly as GitHub's REST
# pulls list answers them: closed pull requests against that base, newest update
# first, **every page**. One page is not the list: a matching pull request past the
# first page was missed, and the recovery then refused by name naming an unrelated
# pull request - a misleading refusal of exactly the class this lane must not
# produce. The pagination follows the list rather than trusting `per_page` to be
# answered in full, and a page shorter than the page size is the last page.
release_merged_pull_requests() { # <base-branch>
  local base="${1:?missing base branch}"
  local repository="${GITHUB_REPOSITORY:-}"
  local per_page=100 page=1 count=0 work

  if [[ -z "${repository}" ]]; then
    echo "release-pull-request: FAIL (GITHUB_REPOSITORY is not set; a merged release pull request is a fact about one repository)" >&2
    return 1
  fi

  RELEASE_PULLS_PAGES=0
  work="$(mktemp -d)"
  while (( page <= RELEASE_PULLS_MAX_PAGES )); do
    if ! "$(_release_pull_request_gh_bin)" api \
      "repos/${repository}/pulls?state=closed&base=${base}&sort=updated&direction=desc&per_page=${per_page}&page=${page}" \
      >"${work}/page-${page}.json" 2>/dev/null; then
      rm -rf "${work}"
      echo "release-pull-request: FAIL (the closed pull requests against ${base} could not be read at page ${page}; a fact this lane cannot read is never read as absence)" >&2
      return 1
    fi
    count="$(python3 -I -c 'import json, sys
data = json.load(open(sys.argv[1], encoding="utf-8"))
print(len(data) if isinstance(data, list) else 0)' "${work}/page-${page}.json" 2>/dev/null || echo 0)"
    RELEASE_PULLS_PAGES="${page}"
    if (( count < per_page )); then
      break
    fi
    page=$(( page + 1 ))
  done
  if (( page > RELEASE_PULLS_MAX_PAGES )); then
    rm -rf "${work}"
    echo "release-pull-request: FAIL (the closed pull requests against ${base} are longer than ${RELEASE_PULLS_MAX_PAGES} page(s) of ${per_page}; refusing to walk a list with no end)" >&2
    return 1
  fi

  PULLS_DIR="${work}" python3 -I - <<'PY'
import glob
import json
import os

paths = glob.glob(os.path.join(os.environ["PULLS_DIR"], "page-*.json"))
pulls = []
seen = set()
for path in sorted(paths, key=lambda p: int(p.rsplit("-", 1)[1].split(".")[0])):
    with open(path, encoding="utf-8") as handle:
        text = handle.read().strip()
    if not text:
        continue
    data = json.loads(text)
    if not isinstance(data, list):
        continue
    for pull in data:
        # One list, read page by page: a pull request updated between two reads
        # answers twice, and it is still one pull request - a caller counting
        # matches must not read it as two.
        number = pull.get("number") if isinstance(pull, dict) else None
        if number is not None:
            if number in seen:
                continue
            seen.add(number)
        pulls.append(pull)
print(json.dumps(pulls))
PY
  rm -rf "${work}"
}

# The merged pull requests on this branch that carry one release-please label,
# with the merge commit each records and the version that commit's tree records:
# one tab-separated `number  merge_commit  version` line per pull request. A pull
# request whose merge commit this checkout does not have is printed with an empty
# version, so its caller can refuse it rather than skip it silently.
#
# The label is release-please's own bookkeeping (`pending` is "Release Please will
# act on it", `tagged` is "a release already exists for it, or existed and was
# lost"), and the version is the fact that ties the pull request to this release.
release_merged_pull_requests_with_label() { # <base-branch> <label>
  local base="${1:?missing base branch}"
  local label="${2:?missing label}"
  local listing numbers number merge recorded

  listing="$(release_merged_pull_requests "${base}")" || return 1
  [[ -n "${listing}" ]] || return 0

  numbers="$(
    PULLS="${listing}" LABEL="${label}" python3 -I - <<'PY'
import json
import os

pulls = json.loads(os.environ["PULLS"] or "[]")
label = os.environ["LABEL"]
for pull in pulls:
    if not isinstance(pull, dict) or not pull.get("merged_at"):
        continue
    names = {item.get("name") for item in pull.get("labels") or [] if isinstance(item, dict)}
    if label not in names:
        continue
    print(f"{pull.get('number')}\t{pull.get('merge_commit_sha') or ''}")
PY
  )" || return 1

  while IFS=$'\t' read -r number merge; do
    [[ -n "${number}" && -n "${merge}" ]] || continue
    recorded="$(release_version_at "${merge}" 2>/dev/null || true)"
    printf '%s\t%s\t%s\n' "${number}" "${merge}" "${recorded}"
  done <<<"${numbers}"
}

# The merged release pull request that produced a release: the one merged pull
# request on the release-please branch that carries one of release-please's own
# labels and whose merge commit's tree records the release's version. Prints one
# `number<TAB>merge_commit` line.
#
# Both labels are read, because a recovery moves a merged release pull request from
# `tagged` back to `pending` and Release Please then re-creates the release at that
# merge - so a release a recovery produced is bound to a merge whose label is
# `pending` now.
#
# A release belongs to exactly one merge. Two merged release pull requests that
# record one version are not a fact to choose between, so they are refused by name
# rather than resolved by list order.
release_recorded_merge_for_version() { # <prefix> <base-branch> <version>
  local prefix="${1:?missing prefix}"
  local base="${2:?missing base branch}"
  local version="${3:?missing version}"
  local label listing number merge recorded matches="" named="" count=0 pages=0

  for label in "autorelease: tagged" "autorelease: pending"; do
    listing="$(release_merged_pull_requests_with_label "${base}" "${label}")" || return 1
    pages=$(( pages + RELEASE_PULLS_PAGES ))
    while IFS=$'\t' read -r number merge recorded; do
      [[ -n "${number}" ]] || continue
      [[ "${recorded}" == "${version}" ]] || continue
      # A pull request carries one label, but the two reads are two reads: a
      # relabelled pull request would otherwise be counted twice and read as
      # ambiguity.
      if [[ "${matches}" == *"${number}"$'\t'"${merge}"$'\n'* ]]; then
        continue
      fi
      matches+="${number}"$'\t'"${merge}"$'\n'
    done <<<"${listing}"
  done
  RELEASE_PULLS_PAGES="${pages}"

  while IFS=$'\t' read -r number merge; do
    [[ -n "${number}" ]] || continue
    count=$(( count + 1 ))
    named="${named:+${named} and }PR #${number} at ${merge}"
  done <<<"${matches}"

  if (( count == 0 )); then
    echo "${prefix}: FAIL (no merged release pull request on ${base} carries release-please's label while its merge commit records VERSION ${version}, across ${pages} page(s) of closed pull requests against ${base} read - so this version is left by a pull request the read did not reach only if the list is longer than that; a release is the merge of its release pull request, and no page held one)" >&2
    return 1
  fi
  if (( count > 1 )); then
    echo "${prefix}: FAIL (${count} merged release pull requests record VERSION ${version} on ${base} - ${named} - across ${pages} page(s) of closed pull requests read; a release belongs to exactly one merge, so the lane will not pick one)" >&2
    return 1
  fi
  printf '%s\n' "${matches%%$'\n'*}"
}

# The recorded release merge, required to BE the commit a release names. This is
# the proof for a release the lane did not create on this run (a leftover draft, a
# recovery dispatch, a published release), where reachability alone is too wide: a
# commit merged after the release also sits on the branch and also records the
# version, and a tag there would land on a tree this release never versioned.
release_require_recorded_merge() { # <prefix> <tag> <base-branch> <commit>
  local prefix="${1:?missing prefix}"
  local tag="${2:?missing tag}"
  local base="${3:?missing base branch}"
  local commit="${4:?missing commit}"
  local version match number merge

  version="${tag#v}"
  match="$(release_recorded_merge_for_version "${prefix}" "${base}" "${version}")" || return 1
  number="${match%%$'\t'*}"
  merge="${match#*$'\t'}"
  if [[ "${merge}" != "${commit}" ]]; then
    echo "${prefix}: FAIL (${tag} targets ${commit}, which is not the merge commit of a merged release pull request that records VERSION ${version} (that merge is PR #${number} at ${merge}, across ${RELEASE_PULLS_PAGES} page(s) of closed pull requests against ${base} read); a tag on any other commit would land on a tree this release never versioned)" >&2
    return 1
  fi
  printf '%s is the merge commit of merged release pull request #%s, across %s page(s) of closed pull requests against %s read' \
    "${commit}" "${number}" "${RELEASE_PULLS_PAGES}" "${base}"
}

# The facts a release's commit must satisfy once the release exists: the tree at
# that commit records the version the release names, and the commit is a commit on
# the release-please branch's history - a commit this branch produced, not one
# from elsewhere.
#
# This is the proof for a release the lane did not create on this run (a leftover
# draft, a recovery dispatch, a published release being verified), where the run's
# own commit is a different commit by construction. It prints one line of fact on
# success and names the reason on failure; `<prefix>` is the caller's message
# prefix, so the refusal arrives under the caller's name.
release_require_version_on_branch() { # <prefix> <tag> <base-branch> <commit>
  local prefix="${1:?missing prefix}"
  local tag="${2:?missing tag}"
  local base="${3:?missing base branch}"
  local commit="${4:?missing commit}"
  local version recorded branch_head

  case "${tag}" in
    v[0-9]*) ;;
    *)
      echo "${prefix}: FAIL (${tag} is not a release tag of this repository, so it names no version to bind)" >&2
      return 1
      ;;
  esac
  version="${tag#v}"

  recorded="$(release_version_at "${commit}")" || return 1
  if [[ "${recorded}" != "${version}" ]]; then
    echo "${prefix}: FAIL (${tag} names version ${version} but the tree at ${commit} records VERSION ${recorded}; a release is bound to the commit whose tree Release Please versioned)" >&2
    return 1
  fi

  if ! branch_head="$(git rev-parse --verify --quiet "refs/remotes/origin/${base}^{commit}" 2>/dev/null)"; then
    echo "${prefix}: FAIL (this checkout has no origin/${base}; the release's commit is proven to be a commit on ${base}'s history, and a branch this run cannot see cannot be searched (the lane's checkout is fetch-depth: 0 for exactly this reason))" >&2
    return 1
  fi
  if ! git merge-base --is-ancestor "${commit}" "${branch_head}" 2>/dev/null; then
    echo "${prefix}: FAIL (${tag} targets ${commit}, which is not a commit on ${base}'s history (origin/${base} is ${branch_head}); refusing to act on a commit the release-please branch never produced)" >&2
    return 1
  fi

  printf '%s is on %s (origin/%s is %s) and its tree records %s' \
    "${commit}" "${base}" "${base}" "${branch_head}" "${recorded}"
}
