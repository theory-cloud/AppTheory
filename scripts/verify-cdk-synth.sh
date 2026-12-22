#!/usr/bin/env bash
# Purpose: synthesize CDK examples and compare deterministic template hashes.
#
# 28 entries over 27 example directories: `examples/cdk/hello-world` is synthesized
# in three language contexts (go, ts, py). Entries that share an example directory
# form one *group*: they install that example's dependencies once and then run one
# after another, because they write the same paths inside the app (CDK stages assets
# beside the app it synthesizes). Groups are independent of each other and run
# through a bounded pool of `--jobs` workers, so this proof costs what its longest
# group costs instead of the sum of all 28 entries.
#
# Installing once per example is the point: synthesizing in three contexts used to
# mean three `npm ci` runs for hello-world, and removing the dependency tree after
# each entry (`rm -rf node_modules`) meant every later row of the harness had to
# install the same example again. Nothing here removes a dependency tree: the tree
# this script runs in keeps the installs until the caller removes the tree.
#
# The proof is unchanged:
#
#   * the 28 pinned SHA-256 template hashes, compared under the epoch the pins were
#     made under (`SOURCE_DATE_EPOCH`, else the checkout's HEAD commit time);
#   * the 14 focused assertions for the stacks whose template must still show the
#     resource the example exists to demonstrate;
#   * the sanitized environment: `CDK_DEFAULT_ACCOUNT`, `CDK_DEFAULT_REGION` and
#     `CDK_CONTEXT_JSON` are unset, so an operator's values never reach a template;
#   * one line per entry, reported in this script's own order whatever order the
#     groups finish in, then `cdk-synth: PASS` (exit 0) or `cdk-synth: FAIL`
#     (exit 1), and exit 2 (BLOCKED) for a missing tool or a bad argument.
#
# This script works on the tree it was started in and writes that tree's dependency
# trees (`cdk/node_modules`, `ts/node_modules`, each example's `node_modules`). A
# caller that must leave a checkout untouched runs it on a copy, which is what
# scripts/verify-cdk-synth-location-independent.sh and the examples harness's
# `cdk-synth-all` row both do; the copy comes from scripts/lib/copy-synth-tree.sh and
# the caller passes SOURCE_DATE_EPOCH, because a copy carries no `.git` and its
# commit time would otherwise be lost.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."
# shellcheck source=lib/cdk-runtime-deps.sh
source "scripts/lib/cdk-runtime-deps.sh"
# shellcheck source=lib/ts-runtime-deps.sh
source "scripts/lib/ts-runtime-deps.sh"

self="${BASH_SOURCE[0]}"
jobs=4
group_dir=""
results=""

usage_fail() {
  echo "cdk-synth: ${1}" >&2
  exit 2
}

while [[ "$#" -gt 0 ]]; do
  case "$1" in
    --jobs)
      [[ "$#" -ge 2 ]] || usage_fail "FAIL (--jobs needs a value)"
      jobs="$2"
      shift 2
      ;;
    --jobs=*)
      jobs="${1#--jobs=}"
      shift
      ;;
    --group)
      [[ "$#" -ge 2 ]] || usage_fail "FAIL (--group needs a value)"
      group_dir="$2"
      shift 2
      ;;
    --results)
      [[ "$#" -ge 2 ]] || usage_fail "FAIL (--results needs a value)"
      results="$2"
      shift 2
      ;;
    *)
      usage_fail "FAIL (unknown argument $1)"
      ;;
  esac
done

case "${jobs}" in
  '' | *[!0-9]*) usage_fail "FAIL (--jobs needs a positive integer, got '${jobs}')" ;;
esac
if [[ "${jobs}" -lt 1 ]]; then
  usage_fail "FAIL (--jobs needs at least 1, got ${jobs})"
fi

epoch="${SOURCE_DATE_EPOCH:-}"
if [[ -z "${epoch}" ]]; then
  if command -v git >/dev/null 2>&1 && git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    epoch="$(git show -s --format=%ct HEAD)"
  else
    # A tree with no history has no commit time; 0 is the documented epoch, and a
    # caller that pins SOURCE_DATE_EPOCH never reaches this branch.
    epoch="0"
  fi
fi
export SOURCE_DATE_EPOCH="${epoch}"

# Two examples put CDK_DEFAULT_ACCOUNT/CDK_DEFAULT_REGION into their stacks.
# Leaving an operator's values in place would fold them into the template (and
# its hash), so the gate always synthesizes environment-agnostic stacks.
unset CDK_DEFAULT_ACCOUNT CDK_DEFAULT_REGION CDK_CONTEXT_JSON

examples=(
  "examples/cdk/hello-world|AppTheoryHelloWorldGo|-c lang=go"
  "examples/cdk/hello-world|AppTheoryHelloWorldTs|-c lang=ts"
  "examples/cdk/hello-world|AppTheoryHelloWorldPy|-c lang=py"
  "examples/cdk/import-pipeline|AppTheoryImportPipelineDemo|"
  "examples/cdk/kinesis-cloudwatch-logs|AppTheoryKinesisCloudWatchLogsDemo|"
  "examples/cdk/multilang|AppTheoryMultilangDemo|"
  "examples/cdk/microvm-controller|AppTheoryMicrovmControllerDemo|-c microvmDemoBearerToken=snapshot-only-not-a-credential"
  "examples/cdk/s3-vectors-semantic-search|AppTheoryS3VectorsSemanticSearch|"
  "examples/cdk/ssr-site|AppTheorySsrSiteDemo|"
  "examples/cdk/ssr-only-provided-assets-site|AppTheorySsrOnlyProvidedAssetsSiteDemo|"
  "examples/cdk/lesser-parity|LesserParityExample|"
  "examples/cdk/lambda-packaging|AppTheoryLambdaPackagingExample|"
  "examples/cdk/codebuild-job-runner|AppTheoryCodeBuildJobRunnerExample|"
  "examples/cdk/lambda-role|LambdaRoleExample|"
  "examples/cdk/edge-gateway|EdgeGatewayExample|"
  "examples/cdk/media-cdn|MediaCdnExample|"
  "examples/cdk/path-routed-frontend|PathRoutedFrontendExample|"
  "examples/cdk/restv1-router|RestV1RouterExample|"
  "examples/cdk/sqs-queue|SqsQueueExample|"
  "examples/cdk/local-tls|AppTheoryLocalTls|"
  "examples/cdk/local-resources|local-resources|"
  "examples/cdk/local-iam|local-iam|"
  "examples/cdk/local-iam-peer|local-iam-peer|"
  "examples/cdk/local-mcp-auth-facade|AppTheoryLocalMcpAuthFacade|"
  "examples/cdk/web-function|AppTheoryWebFunctionExample|"
  "examples/cdk/web-function-python|AppTheoryWebFunctionPythonExample|"
  "examples/cdk/protected-public-api-http|AppTheoryProtectedPublicApiHttpExample|"
  "examples/cdk/protected-public-api-rest|AppTheoryProtectedPublicApiRestExample|"
)

# Stacks whose template is also checked for the resources the example exists to
# demonstrate. A pinned hash alone would accept a template that silently lost
# its feature.
asserted_stacks=(
  "AppTheoryCodeBuildJobRunnerExample"
  "LambdaRoleExample"
  "EdgeGatewayExample"
  "MediaCdnExample"
  "PathRoutedFrontendExample"
  "RestV1RouterExample"
  "LambdaPackagingExample"
  "AppTheoryImportPipelineDemo"
  "SqsQueueExample"
  "AppTheoryWebFunctionExample"
  "AppTheoryWebFunctionPythonExample"
  "AppTheoryLocalTls"
  "AppTheoryProtectedPublicApiHttpExample"
  "AppTheoryProtectedPublicApiRestExample"
)

# --- one entry, from a parsed "dir|stack|args" line ---------------------------

# entry_fields <entry>: split one entry into entry_dir, entry_stack, entry_args.
# The argument string is script-owned and may be empty.
entry_fields() {
  local entry="$1"
  local rest=""
  entry_dir="${entry%%|*}"
  rest="${entry#*|}"
  entry_stack="${rest%%|*}"
  entry_args="${rest#*|}"
}

now_s() {
  date +%s
}

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

# check_entry <index> <entry>: synthesize one entry into an output directory of its
# own, then apply the assertions and the pinned hash. The entry's result files are
# written under ${results}; the caller reports them in script order.
check_entry() {
  local index="$1"
  local entry="$2"
  local err="${results}/entry-${index}.err"
  local started=0 rc=0 template="" expected="" observed=""
  local tmp_out="" tmp_log=""

  entry_fields "${entry}"

  tmp_out="$(mktemp -d)"
  tmp_log="$(mktemp)"
  started="$(now_s)"
  # shellcheck disable=SC2086 # entry_args is a fixed script-owned argument string per entry.
  (cd "${entry_dir}" && npx cdk synth ${entry_args} --quiet --no-notices --no-version-reporting -o "${tmp_out}" >/dev/null 2>"${tmp_log}") || rc=1
  echo "$(($(now_s) - started))" >"${results}/entry-${index}.synth"

  if [[ "${rc}" -ne 0 ]]; then
    echo "cdk-synth: FAIL (synth failed for ${entry_dir})" >>"${err}"
    cat "${tmp_log}" >>"${err}" 2>/dev/null || true
    rm -rf "${tmp_out}"
    rm -f "${tmp_log}"
    echo FAIL >"${results}/entry-${index}.status"
    return 1
  fi
  rm -f "${tmp_log}"

  template="${tmp_out}/${entry_stack}.template.json"
  if [[ ! -f "${template}" ]]; then
    echo "cdk-synth: FAIL (missing synthesized template ${template})" >>"${err}"
    rm -rf "${tmp_out}"
    echo FAIL >"${results}/entry-${index}.status"
    return 1
  fi

  if [[ " ${asserted_stacks[*]} " == *" ${entry_stack} "* ]]; then
    if ! node scripts/verify-cdk-example-assertions.mjs "${entry_stack}" "${template}" >>"${results}/entry-${index}.out" 2>&1; then
      echo "cdk-synth: FAIL (focused assertions failed for ${entry_stack})" >>"${err}"
      rm -rf "${tmp_out}"
      echo FAIL >"${results}/entry-${index}.status"
      return 1
    fi
  fi

  expected="$(tr -d ' \t\r\n' <"${entry_dir}/snapshots/${entry_stack}.template.sha256")"
  if [[ -z "${expected}" ]]; then
    echo "cdk-synth: FAIL (empty ${entry_dir}/snapshots/${entry_stack}.template.sha256)" >>"${err}"
    rm -rf "${tmp_out}"
    echo FAIL >"${results}/entry-${index}.status"
    return 1
  fi

  observed="$(sha256_of "${template}")"
  if [[ "${observed}" != "${expected}" ]]; then
    echo "cdk-synth: FAIL (drift detected)" >>"${err}"
    echo "cdk-synth: example ${entry_dir}" >>"${err}"
    echo "cdk-synth: expected ${expected}" >>"${err}"
    echo "cdk-synth: observed ${observed}" >>"${err}"
    echo "cdk-synth: re-run 'cd ${entry_dir} && npx cdk synth' and update snapshots if intentional" >>"${err}"
    rm -rf "${tmp_out}"
    echo FAIL >"${results}/entry-${index}.status"
    return 1
  fi

  rm -rf "${tmp_out}"
  echo PASS >"${results}/entry-${index}.status"
  return 0
}

# run_group <example-dir>: the whole group for one example directory - one install,
# then every entry that names that directory, one after another.
run_group() {
  local dir="$1"
  local indexes=()
  local ready=()
  local index=0 i=0
  local out="" err="" install_started=0 install_seconds=0 status=0
  local tmp_log=""

  for i in "${!examples[@]}"; do
    entry_fields "${examples[$i]}"
    if [[ "${entry_dir}" == "${dir}" ]]; then
      indexes+=("$((i + 1))")
    fi
  done
  if [[ "${#indexes[@]}" -eq 0 ]]; then
    echo "cdk-synth: FAIL (no entry names ${dir})" >&2
    return 1
  fi

  # Preconditions first, so a broken entry fails without making the group pay for an
  # install no entry can use.
  for index in ${indexes[@]+"${indexes[@]}"}; do
    entry_fields "${examples[$((index - 1))]}"
    out="${results}/entry-${index}.out"
    err="${results}/entry-${index}.err"
    echo "cdk-synth: checking ${entry_dir} (${entry_stack})" >"${out}"
    : >"${err}"
    if [[ ! -d "${entry_dir}" ]]; then
      echo "cdk-synth: FAIL (missing ${entry_dir})" >>"${err}"
      echo FAIL >"${results}/entry-${index}.status"
      continue
    fi
    if [[ ! -f "${entry_dir}/package-lock.json" ]]; then
      echo "cdk-synth: FAIL (missing ${entry_dir}/package-lock.json)" >>"${err}"
      echo FAIL >"${results}/entry-${index}.status"
      continue
    fi
    if [[ ! -f "${entry_dir}/snapshots/${entry_stack}.template.sha256" ]]; then
      echo "cdk-synth: FAIL (missing ${entry_dir}/snapshots/${entry_stack}.template.sha256)" >>"${err}"
      echo FAIL >"${results}/entry-${index}.status"
      continue
    fi
    ready+=("${index}")
  done
  if [[ "${#ready[@]}" -eq 0 ]]; then
    return 1
  fi

  # One install for the group. `--ignore-scripts` keeps an example's install from
  # running arbitrary lifecycle scripts, as it always has.
  tmp_log="$(mktemp)"
  install_started="$(now_s)"
  if ! (cd "${dir}" && npm ci --ignore-scripts >/dev/null 2>"${tmp_log}"); then
    install_seconds="$(($(now_s) - install_started))"
    echo "${install_seconds}" >"${results}/entry-${ready[0]}.install"
    for index in ${ready[@]+"${ready[@]}"}; do
      echo "cdk-synth: FAIL (npm ci failed for ${dir})" >>"${results}/entry-${index}.err"
      cat "${tmp_log}" >>"${results}/entry-${index}.err" 2>/dev/null || true
      echo FAIL >"${results}/entry-${index}.status"
    done
    rm -f "${tmp_log}"
    return 1
  fi
  install_seconds="$(($(now_s) - install_started))"
  echo "${install_seconds}" >"${results}/entry-${ready[0]}.install"
  rm -f "${tmp_log}"

  for index in ${ready[@]+"${ready[@]}"}; do
    check_entry "${index}" "${examples[$((index - 1))]}" || status=1
  done
  return "${status}"
}

# A group child: one example directory, one process, so the pool in the parent is the
# only thing that decides how many run at once.
if [[ -n "${group_dir}" ]]; then
  if [[ -z "${results}" || ! -d "${results}" ]]; then
    echo "cdk-synth: FAIL (--group needs an existing --results directory)" >&2
    exit 2
  fi
  # The pool in the parent counts finished groups, so this child marks itself done on
  # every exit, including an unexpected one: a child that died silently would
  # otherwise hold its pool slot forever.
  group_marker="${results}/group-done-${group_dir//\//_}"
  trap 'echo "done" >"${group_marker}"' EXIT
  rc=0
  run_group "${group_dir}" || rc=$?
  exit "${rc}"
fi

# --- the parent: prerequisites, then the pool --------------------------------

if ! command -v node >/dev/null 2>&1; then
  echo "cdk-synth: BLOCKED (node not found)" >&2
  exit 2
fi
if ! command -v npm >/dev/null 2>&1; then
  echo "cdk-synth: BLOCKED (npm not found)" >&2
  exit 2
fi
if ! command -v sha256sum >/dev/null 2>&1 && ! command -v shasum >/dev/null 2>&1; then
  echo "cdk-synth: BLOCKED (sha256sum/shasum not found)" >&2
  exit 2
fi
if [[ ! -d "cdk" ]]; then
  echo "cdk-synth: FAIL (missing cdk/)" >&2
  exit 1
fi
if [[ ! -f "cdk/package-lock.json" ]]; then
  echo "cdk-synth: FAIL (missing cdk/package-lock.json)" >&2
  exit 1
fi
missing_cdk_deps=()
if [[ -d "cdk/node_modules" ]]; then
  for module in constructs aws-cdk-lib; do
    if [[ ! -f "cdk/node_modules/${module}/package.json" ]]; then
      missing_cdk_deps+=("${module}")
    fi
  done
fi
if [[ "${#missing_cdk_deps[@]}" -ne 0 ]]; then
  missing_cdk_deps_list="${missing_cdk_deps[0]}"
  for module in "${missing_cdk_deps[@]:1}"; do
    missing_cdk_deps_list+=", ${module}"
  done
  missing_cdk_deps_noun="module"
  if [[ "${#missing_cdk_deps[@]}" -ne 1 ]]; then
    missing_cdk_deps_noun="modules"
  fi
  echo "cdk-synth: FAIL (CDK dependencies incomplete: missing required CDK ${missing_cdk_deps_noun}: ${missing_cdk_deps_list}; run 'cd cdk && npm ci' or remove stale cdk/node_modules/)" >&2
  exit 1
fi
ensure_cdk_runtime_deps_installed || exit $?
# The hello-world and multilang TypeScript assets vendor the runtime's
# production dependency closure from ts/node_modules, so the tree must be
# installed before they are staged.
ensure_ts_runtime_deps_installed || exit $?

results="$(mktemp -d)"
trap 'rm -rf "${results}"' EXIT

# The groups, in the order their first entry appears, so the pool starts the same
# examples in the same order on every run.
group_dirs=()
for i in "${!examples[@]}"; do
  entry_fields "${examples[$i]}"
  seen=0
  for candidate in ${group_dirs[@]+"${group_dirs[@]}"}; do
    if [[ "${candidate}" == "${entry_dir}" ]]; then
      seen=1
      break
    fi
  done
  if [[ "${seen}" -eq 0 ]]; then
    group_dirs+=("${entry_dir}")
  fi
done

launched=0
for dir in ${group_dirs[@]+"${group_dirs[@]}"}; do
  while :; do
    finished="$(find "${results}" -maxdepth 1 -name 'group-done-*' 2>/dev/null | wc -l | tr -d ' ')"
    if [[ "$((launched - finished))" -lt "${jobs}" ]]; then
      break
    fi
    sleep 0.2
  done
  bash "${self}" --group "${dir}" --results "${results}" &
  launched=$((launched + 1))
done
# Every group is in flight or done; wait for the last one before reporting anything,
# so a failing entry never leaves a group running behind a verdict.
wait || true

failed=0
for i in "${!examples[@]}"; do
  index=$((i + 1))
  if [[ -f "${results}/entry-${index}.out" ]]; then
    cat "${results}/entry-${index}.out"
  fi
  if [[ ! -f "${results}/entry-${index}.status" ]]; then
    echo "cdk-synth: FAIL (the group holding entry ${index} reported nothing)" >&2
    failed=1
    continue
  fi
  if [[ "$(cat "${results}/entry-${index}.status")" != "PASS" ]]; then
    if [[ -f "${results}/entry-${index}.err" ]]; then
      cat "${results}/entry-${index}.err" >&2
    fi
    failed=1
  fi
done

# Where the time went, on stderr so the per-entry lines above stay exactly what they
# were. Install seconds are summed across groups and synth seconds across entries:
# with more than one worker those are not wall-clock seconds.
install_seconds=0
synth_seconds=0
for file in "${results}"/entry-*.install; do
  [[ -f "${file}" ]] || continue
  install_seconds=$((install_seconds + $(cat "${file}")))
done
for file in "${results}"/entry-*.synth; do
  [[ -f "${file}" ]] || continue
  synth_seconds=$((synth_seconds + $(cat "${file}")))
done
echo "cdk-synth: phases install=${install_seconds}s synth=${synth_seconds}s jobs=${jobs} groups=${#group_dirs[@]} entries=${#examples[@]}" >&2

if [[ "${failed}" -ne 0 ]]; then
  echo "cdk-synth: FAIL"
  exit 1
fi

echo "cdk-synth: PASS"
