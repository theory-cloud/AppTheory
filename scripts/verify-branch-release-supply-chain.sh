#!/usr/bin/env bash
# Purpose: verify branch-level release supply-chain invariants and forbidden release actions.
set -euo pipefail

# Verifies required branch/release supply-chain artifacts exist and are wired for the expected flow:
# - `premain` -> prereleases (RCs)
# - `main` -> stable releases
#
# This is a deterministic grep-based check (not a full YAML parser).

failures=0

required_files=(
  "docs/development/planning/apptheory/supporting/apptheory-versioning-and-release-policy.md"
  ".github/workflows/ci.yml"
  ".github/workflows/prerelease.yml"
  ".github/workflows/prerelease-pr.yml"
  ".github/workflows/release.yml"
  ".github/workflows/release-pr.yml"
  "release-please-config.premain.json"
  "release-please-config.json"
  ".release-please-manifest.premain.json"
  ".release-please-manifest.json"
  "scripts/verify-branch-version-sync.sh"
  "scripts/verify-ci-rubric-enforced.sh"
  "scripts/verify-release-pr-postcondition.sh"
  "scripts/verify-release-publish-postcondition.sh"
  "scripts/verify-release-branch-signatures.sh"
  # The release lane's four steps, each a fact about one release and nothing
  # else: build the assets from the commit being released, prove the draft is that
  # release (its target is the merged release pull request's merge commit, whose
  # tree records its version), fill the draft and prove its bytes while it is
  # still a draft, then verify the published tag. There is no phase classifier, no
  # state machine and no recovery entry point naming a commit, because a control
  # that classifies release state meets GitHub for the first time at a release.
  "scripts/build-release-assets.sh"
  "scripts/publish-draft-release-assets.sh"
  "scripts/verify-release-draft-target.sh"
  "scripts/verify-published-release-tag.sh"
  # The release tree's guard, and the one reader of the release pull request and
  # the version its merge commit records. The guard is its own step because the
  # build needs a toolchain the rehearsal does not have, and a guard the rehearsal
  # cannot run meets a moved branch head for the first time at a release.
  "scripts/verify-release-tree.sh"
  "scripts/release/release-tree.sh"
  "scripts/release/release-pull-request.sh"
  "scripts/release/gh-retry.sh"
  # The publish path is small enough to test and is rehearsed on every pull
  # request, so a defect in it meets the lane on a PR instead of at a release.
  "scripts/test-publish-draft-release-assets.sh"
  "scripts/test-verify-release-draft-target.sh"
  # The naming invariant's control: the release a push acts on is Release
  # Please's own or the channel manifest's, never `VERSION`. It is a required
  # file because a lane that lost it would meet a promotion push with the
  # fallback again, on the merge nobody can re-run cheaply.
  "scripts/test-verify-release-workflows.sh"
  "scripts/rehearse-release-publish.sh"
  "scripts/go-module-release-contract.sh"
  "scripts/publish-go-module-tags.sh"
  "scripts/verify-go-module-tags.sh"
  "scripts/render-release-artifact-sync-plan.py"
  "scripts/sync-release-pr-generated.sh"
  "scripts/update-cdk-generated.sh"
  "scripts/verify-cdk-go-major-version.sh"
  "scripts/verify-cdk-go.sh"
)

for f in "${required_files[@]}"; do
  if [[ ! -f "${f}" ]]; then
    echo "branch-release: missing ${f}"
    failures=$((failures + 1))
  fi
done

if [[ -f ".github/workflows/ci.yml" ]]; then
  # Verified once, on the pull request into staging. Premain and main only ever
  # receive pull requests from staging or a generated release-please branch, so
  # the release branches must be pull-request bases, never push targets: a push
  # would re-run the gate on content the staging pull request already verified.
  grep -Fq "branches: [staging, premain, main]" ".github/workflows/ci.yml" || {
    echo "branch-release: ci workflow must run on pull requests into staging, premain and main"
    failures=$((failures + 1))
  }
  if grep -Eq '^  push:' ".github/workflows/ci.yml"; then
    echo "branch-release: ci workflow must not declare a gate-class push trigger"
    failures=$((failures + 1))
  fi
  grep -Fq "github.event.pull_request.base.ref == 'staging'" ".github/workflows/ci.yml" || {
    echo "branch-release: full rubric must be scoped to PRs targeting staging"
    failures=$((failures + 1))
  }
  grep -Fq "scripts/verify-release-branch-signatures.sh" ".github/workflows/ci.yml" || {
    echo "branch-release: release/security gates must scan protected and release-please branch signatures"
    failures=$((failures + 1))
  }
  grep -Fq "PR_HEAD_SHA" ".github/workflows/ci.yml" || {
    echo "branch-release: release signature gate must receive the pull request head SHA"
    failures=$((failures + 1))
  }
fi

if [[ -f ".github/workflows/prerelease.yml" ]]; then
  grep -Eq 'branches:.*premain' ".github/workflows/prerelease.yml" || {
    echo "branch-release: prerelease workflow must target premain"
    failures=$((failures + 1))
  }
  grep -Eq 'googleapis/release-please-action@[0-9a-fA-F]{40}.*\bv5\b' ".github/workflows/prerelease.yml" || {
    echo "branch-release: prerelease workflow must pin release-please v5 by commit SHA"
    failures=$((failures + 1))
  }
  grep -Eq 'contents:\s*write' ".github/workflows/prerelease.yml" || {
    echo "branch-release: prerelease workflow must request contents: write"
    failures=$((failures + 1))
  }
  grep -Eq 'config-file:\s*release-please-config\.premain\.json' ".github/workflows/prerelease.yml" || {
    echo "branch-release: prerelease workflow must reference release-please-config.premain.json"
    failures=$((failures + 1))
  }
  grep -Eq 'manifest-file:\s*\.release-please-manifest\.premain\.json' ".github/workflows/prerelease.yml" || {
    echo "branch-release: prerelease workflow must reference .release-please-manifest.premain.json"
    failures=$((failures + 1))
  }

  # Ensure prereleases attach release artifacts.
  grep -Eq 'release_created' ".github/workflows/prerelease.yml" || {
    echo "branch-release: prerelease workflow must use release-please outputs (release_created)"
    failures=$((failures + 1))
  }
  if grep -Eq 'make rubric' ".github/workflows/prerelease.yml"; then
    echo "branch-release: prerelease workflow must not run the full rubric"
    failures=$((failures + 1))
  fi
  # The postcondition is asked of this lane's own channel and manifest: a lane
  # that asked the other one would pass on a version it does not release.
  grep -Eq 'scripts/verify-release-publish-postcondition\.sh"? prerelease' ".github/workflows/prerelease.yml" || {
    echo "branch-release: prerelease workflow must verify the release postcondition for its own channel"
    failures=$((failures + 1))
  }
  grep -Eq 'scripts/publish-draft-release-assets\.sh' ".github/workflows/prerelease.yml" || {
    echo "branch-release: prerelease workflow must fill the draft release it was handed"
    failures=$((failures + 1))
  }
  grep -Eq 'scripts/generate-checksums\.sh' "scripts/build-release-assets.sh" || {
    echo "branch-release: the release asset build must generate checksums (scripts/generate-checksums.sh)"
    failures=$((failures + 1))
  }
  grep -Eq 'release upload' "scripts/publish-draft-release-assets.sh" || {
    echo "branch-release: the draft release publisher must upload release assets to the draft release"
    failures=$((failures + 1))
  }
  grep -Fq 'does not match the build' "scripts/publish-draft-release-assets.sh" || {
    echo "branch-release: the draft release publisher must verify the uploaded bytes against the build before the release becomes public"
    failures=$((failures + 1))
  }
fi

if [[ -f ".github/workflows/release.yml" ]]; then
  grep -Eq 'branches:.*main' ".github/workflows/release.yml" || {
    echo "branch-release: release workflow must target main"
    failures=$((failures + 1))
  }
  grep -Eq 'googleapis/release-please-action@[0-9a-fA-F]{40}.*\bv5\b' ".github/workflows/release.yml" || {
    echo "branch-release: release workflow must pin release-please v5 by commit SHA"
    failures=$((failures + 1))
  }
  grep -Eq 'contents:\s*write' ".github/workflows/release.yml" || {
    echo "branch-release: release workflow must request contents: write"
    failures=$((failures + 1))
  }
  grep -Eq 'config-file:\s*release-please-config\.json' ".github/workflows/release.yml" || {
    echo "branch-release: release workflow must reference release-please-config.json"
    failures=$((failures + 1))
  }
  grep -Eq 'manifest-file:\s*\.release-please-manifest\.json' ".github/workflows/release.yml" || {
    echo "branch-release: release workflow must reference .release-please-manifest.json"
    failures=$((failures + 1))
  }

  # Ensure stable releases attach release artifacts.
  grep -Eq 'release_created' ".github/workflows/release.yml" || {
    echo "branch-release: release workflow must use release-please outputs (release_created)"
    failures=$((failures + 1))
  }
  if grep -Eq 'make rubric' ".github/workflows/release.yml"; then
    echo "branch-release: release workflow must not run the full rubric"
    failures=$((failures + 1))
  fi
  # The postcondition is asked of this lane's own channel and manifest: a lane
  # that asked the other one would pass on a version it does not release.
  grep -Eq 'scripts/verify-release-publish-postcondition\.sh"? stable' ".github/workflows/release.yml" || {
    echo "branch-release: release workflow must verify the release postcondition for its own channel"
    failures=$((failures + 1))
  }
  grep -Eq 'scripts/publish-draft-release-assets\.sh' ".github/workflows/release.yml" || {
    echo "branch-release: release workflow must fill the draft release it was handed"
    failures=$((failures + 1))
  }
  grep -Eq 'scripts/generate-checksums\.sh' "scripts/build-release-assets.sh" || {
    echo "branch-release: the release asset build must generate checksums (scripts/generate-checksums.sh)"
    failures=$((failures + 1))
  }
  grep -Eq 'release upload' "scripts/publish-draft-release-assets.sh" || {
    echo "branch-release: the draft release publisher must upload release assets to the draft release"
    failures=$((failures + 1))
  }
  grep -Fq 'does not match the build' "scripts/publish-draft-release-assets.sh" || {
    echo "branch-release: the draft release publisher must verify the uploaded bytes against the build before the release becomes public"
    failures=$((failures + 1))
  }
fi

if [[ -f ".github/workflows/prerelease-pr.yml" ]]; then
  grep -Eq 'branches:.*premain' ".github/workflows/prerelease-pr.yml" || {
    echo "branch-release: prerelease-pr workflow must target premain"
    failures=$((failures + 1))
  }
  if grep -Eq 'googleapis/release-please-action@[0-9a-fA-F]{40}.*\bv5\b' ".github/workflows/prerelease-pr.yml"; then
    grep -Eq 'config-file:\s*release-please-config\.premain\.json' ".github/workflows/prerelease-pr.yml" || {
      echo "branch-release: prerelease-pr workflow must reference release-please-config.premain.json"
      failures=$((failures + 1))
    }
    grep -Eq 'manifest-file:\s*\.release-please-manifest\.premain\.json' ".github/workflows/prerelease-pr.yml" || {
      echo "branch-release: prerelease-pr workflow must reference .release-please-manifest.premain.json"
      failures=$((failures + 1))
    }
    grep -Eq 'skip-github-release:\s*true' ".github/workflows/prerelease-pr.yml" || {
      echo "branch-release: prerelease-pr workflow must set skip-github-release: true"
      failures=$((failures + 1))
    }
    grep -Eq 'draft-pull-request:\s*true' ".github/workflows/prerelease-pr.yml" || {
      echo "branch-release: prerelease-pr workflow must create draft release PRs"
      failures=$((failures + 1))
    }
  elif grep -Eq 'release-please@[0-9]+\.[0-9]+\.[0-9]+' ".github/workflows/prerelease-pr.yml"; then
    grep -Eq -- '--config-file\s+release-please-config\.premain\.json' ".github/workflows/prerelease-pr.yml" || {
      echo "branch-release: prerelease-pr workflow must pass --config-file release-please-config.premain.json"
      failures=$((failures + 1))
    }
    grep -Eq -- '--manifest-file\s+\.release-please-manifest\.premain\.json' ".github/workflows/prerelease-pr.yml" || {
      echo "branch-release: prerelease-pr workflow must pass --manifest-file .release-please-manifest.premain.json"
      failures=$((failures + 1))
    }
    grep -Eq -- '--draft-pull-request' ".github/workflows/prerelease-pr.yml" || {
      echo "branch-release: prerelease-pr workflow must create draft release PRs"
      failures=$((failures + 1))
    }
  else
    echo "branch-release: prerelease-pr workflow must pin release-please (action SHA or CLI version)"
    failures=$((failures + 1))
  fi
  grep -Fq "scripts/sync-release-pr-generated.sh" ".github/workflows/prerelease-pr.yml" || {
    echo "branch-release: prerelease-pr workflow must sync generated cdk artifacts onto the release PR branch"
    failures=$((failures + 1))
  }
  grep -Fq "scripts/verify-release-pr-postcondition.sh prerelease" ".github/workflows/prerelease-pr.yml" || {
    echo "branch-release: prerelease-pr workflow must fail if release-please no-ops instead of opening an RC PR"
    failures=$((failures + 1))
  }
fi

if [[ -f ".github/workflows/release-pr.yml" ]]; then
  grep -Eq 'branches:.*main' ".github/workflows/release-pr.yml" || {
    echo "branch-release: release-pr workflow must target main"
    failures=$((failures + 1))
  }
  if grep -Eq 'googleapis/release-please-action@[0-9a-fA-F]{40}.*\bv5\b' ".github/workflows/release-pr.yml"; then
    grep -Eq 'config-file:\s*release-please-config\.json' ".github/workflows/release-pr.yml" || {
      echo "branch-release: release-pr workflow must reference release-please-config.json"
      failures=$((failures + 1))
    }
    grep -Eq 'manifest-file:\s*\.release-please-manifest\.json' ".github/workflows/release-pr.yml" || {
      echo "branch-release: release-pr workflow must reference .release-please-manifest.json"
      failures=$((failures + 1))
    }
    grep -Eq 'skip-github-release:\s*true' ".github/workflows/release-pr.yml" || {
      echo "branch-release: release-pr workflow must set skip-github-release: true"
      failures=$((failures + 1))
    }
  elif grep -Eq 'release-please@[0-9]+\.[0-9]+\.[0-9]+' ".github/workflows/release-pr.yml"; then
    # `release-please-action` does not currently apply `release-as` in manifest mode,
    # so we allow using the pinned CLI for stable Release PR generation.
    grep -Eq -- '--config-file\s+release-please-config\.json' ".github/workflows/release-pr.yml" || {
      echo "branch-release: release-pr workflow must pass --config-file release-please-config.json"
      failures=$((failures + 1))
    }
    grep -Eq -- '--manifest-file\s+\.release-please-manifest\.json' ".github/workflows/release-pr.yml" || {
      echo "branch-release: release-pr workflow must pass --manifest-file .release-please-manifest.json"
      failures=$((failures + 1))
    }
    grep -Eq -- '--draft-pull-request' ".github/workflows/release-pr.yml" || {
      echo "branch-release: release-pr workflow must create draft release PRs"
      failures=$((failures + 1))
    }
  else
    echo "branch-release: release-pr workflow must pin release-please (action SHA or CLI version)"
    failures=$((failures + 1))
  fi

  # Ensure stable releases can promote the RC baseline on premain (e.g., 0.5.0-rc.1 -> 0.5.0),
  # so the stable line never lags behind the prerelease line on promotion. The
  # promotion is computed once, by the declared release line, which reads the
  # lane declaration (including the premain manifest) and the lane's own
  # release-please config; the workflow only hands its result to release-please.
  # An inline second computation is what the line declaration removed.
  grep -Fq "release-as:" ".github/workflows/release-pr.yml" || {
    echo "branch-release: release-pr workflow must set release-as to promote the premain RC baseline"
    failures=$((failures + 1))
  }
  grep -Fq "steps.version.outputs.release_as" ".github/workflows/release-pr.yml" || {
    echo "branch-release: release-pr workflow must pass release-as from computed premain RC baseline"
    failures=$((failures + 1))
  }
  grep -Fq 'scripts/compute-release-line-version.sh --channel main' ".github/workflows/release-pr.yml" || {
    echo "branch-release: release-pr workflow must compute its version from the declared release line"
    failures=$((failures + 1))
  }
  grep -Fq 'promote_prerelease_baseline' "scripts/compute-release-line-version.sh" || {
    echo "branch-release: the declared release line must promote the premain RC baseline"
    failures=$((failures + 1))
  }
  grep -Fq '.release-please-manifest.premain.json' ".github/release-lane.json" || {
    echo "branch-release: the declared release line must read .release-please-manifest.premain.json to align versions"
    failures=$((failures + 1))
  }
  grep -Fq "Check recorded stable release" ".github/workflows/release-pr.yml" || {
    echo "branch-release: release-pr workflow must check the recorded stable release before opening the next release PR"
    failures=$((failures + 1))
  }
  grep -Fq "git/ref/tags" ".github/workflows/release-pr.yml" || {
    echo "branch-release: release-pr workflow must inspect the current stable tag before opening the next release PR"
    failures=$((failures + 1))
  }
  grep -Fq "next stable version stays on the patch line" ".github/workflows/release-pr.yml" || {
    echo "branch-release: release-pr workflow must keep missing-tag recovery on the patch line"
    failures=$((failures + 1))
  }
  grep -Fq "scripts/sync-release-pr-generated.sh" ".github/workflows/release-pr.yml" || {
    echo "branch-release: release-pr workflow must sync generated cdk artifacts onto the release PR branch"
    failures=$((failures + 1))
  }
  grep -Fq "scripts/verify-release-pr-postcondition.sh stable" ".github/workflows/release-pr.yml" || {
    echo "branch-release: release-pr workflow must fail if release-please no-ops instead of opening a stable PR"
    failures=$((failures + 1))
  }
  grep -Fq "sync_stable_release_premain_manifest" "scripts/sync-release-pr-generated.sh" || {
    echo "branch-release: stable release PR sync must reset .release-please-manifest.premain.json"
    failures=$((failures + 1))
  }
fi

for module_artifact in "cdk-go/go.mod" "cdk-go/go.sum" "cdk-go/apptheorycdk"; do
  grep -Fq "${module_artifact}" "scripts/sync-release-pr-generated.sh" || {
    echo "branch-release: generated artifact sync must include ${module_artifact}"
    failures=$((failures + 1))
  }
  grep -Fq "${module_artifact}" "scripts/render-release-artifact-sync-plan.py" || {
    echo "branch-release: GitHub artifact plan must include ${module_artifact}"
    failures=$((failures + 1))
  }
done

for module_script in \
  "scripts/publish-go-module-tags.sh" \
  "scripts/verify-go-module-tags.sh"
do
  for workflow in ".github/workflows/prerelease.yml" ".github/workflows/release.yml"; do
    grep -Fq "${module_script}" "${workflow}" || {
      echo "branch-release: release lane must invoke ${module_script}"
      failures=$((failures + 1))
    }
  done
done

grep -Fq "cdk-go/apptheorycdk/" "scripts/go-module-release-contract.sh" || {
  echo "branch-release: Go module release contract must derive the nested CDK tag prefix"
  failures=$((failures + 1))
}
grep -Fq "GOPROXY=direct" "scripts/verify-go-module-tags.sh" || {
  echo "branch-release: Go module postcondition must use exact direct VCS resolution"
  failures=$((failures + 1))
}
if grep -Eq 'git (push --force|push -f|tag -f|push --delete)' "scripts/publish-go-module-tags.sh"; then
  echo "branch-release: Go module tag publisher must never move or delete refs"
  failures=$((failures + 1))
fi
# Both lanes prove the release end to end, and each leg is a script the lane
# names: the draft's target before anything is uploaded, and the published
# release at this run's commit after. The retired postcondition script carried
# `prepublish` and `complete` legs with a classifier in front of them; the two
# checks that actually made a publication safe are these two, and neither of
# them decides which release to act on.
for workflow in ".github/workflows/prerelease.yml" ".github/workflows/release.yml"; do
  grep -Fq "scripts/verify-release-draft-target.sh" "${workflow}" || {
    echo "branch-release: ${workflow} must prove the draft release targets this run's commit before publishing"
    failures=$((failures + 1))
  }
  grep -Fq "scripts/verify-published-release-tag.sh" "${workflow}" || {
    echo "branch-release: ${workflow} must verify the published release at this run's commit"
    failures=$((failures + 1))
  }
done

grep -Fq "scripts/render-release-artifact-sync-plan.py" "scripts/sync-release-pr-generated.sh" || {
  echo "branch-release: generated artifact sync must use the shared GitHub commit plan renderer"
  failures=$((failures + 1))
}
grep -Fq "github.com/theory-cloud/apptheory/cdk-go/apptheorycdk/v7" \
  "scripts/verify-cdk-go-major-version.sh" || {
  echo "branch-release: synthetic CDK Go verifier must pin the canonical v7 module"
  failures=$((failures + 1))
}
grep -Fq "bash ./scripts/verify-cdk-go-major-version.sh" "scripts/verify-cdk-go-drift.sh" || {
  echo "branch-release: CDK Go drift gate must exercise the synthetic next-major layout"
  failures=$((failures + 1))
}

for cfg in "release-please-config.premain.json" "release-please-config.json"; do
  if [[ ! -f "${cfg}" ]]; then
    continue
  fi

  grep -Eq '"extra-files"\s*:' "${cfg}" || {
    echo "branch-release: ${cfg}: must define extra-files for multi-language versioning"
    failures=$((failures + 1))
  }

  # Root VERSION
  grep -Eq '"path"\s*:\s*"VERSION"' "${cfg}" || {
    echo "branch-release: ${cfg}: must bump VERSION"
    failures=$((failures + 1))
  }

  # TS
  grep -Eq '"path"\s*:\s*"ts/package\.json"' "${cfg}" || {
    echo "branch-release: ${cfg}: must bump ts/package.json version"
    failures=$((failures + 1))
  }
  grep -Eq '"path"\s*:\s*"ts/package-lock\.json"' "${cfg}" || {
    echo "branch-release: ${cfg}: must bump ts/package-lock.json version"
    failures=$((failures + 1))
  }
  grep -Eq "\\$\\.packages\\[''\\]\\.version" "${cfg}" || {
    echo "branch-release: ${cfg}: must bump ts/package-lock.json packages[''].version"
    failures=$((failures + 1))
  }

  # CDK
  grep -Eq '"path"\s*:\s*"cdk/package\.json"' "${cfg}" || {
    echo "branch-release: ${cfg}: must bump cdk/package.json version"
    failures=$((failures + 1))
  }
  grep -Eq '"path"\s*:\s*"cdk/package-lock\.json"' "${cfg}" || {
    echo "branch-release: ${cfg}: must bump cdk/package-lock.json version"
    failures=$((failures + 1))
  }
  grep -Eq '"path"\s*:\s*"cdk/\.jsii"' "${cfg}" || {
    echo "branch-release: ${cfg}: must bump cdk/.jsii version"
    failures=$((failures + 1))
  }

  # Py
  grep -Eq '"path"\s*:\s*"py/pyproject\.toml"' "${cfg}" || {
    echo "branch-release: ${cfg}: must bump py/pyproject.toml version"
    failures=$((failures + 1))
  }
done

if [[ "${failures}" -ne 0 ]]; then
  echo "branch-release: FAIL (${failures} issue(s))"
  exit 1
fi

echo "branch-release: PASS"
