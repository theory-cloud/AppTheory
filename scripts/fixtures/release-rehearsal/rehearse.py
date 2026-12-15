#!/usr/bin/env python3
"""Rehearse the release lane's publish steps against a stubbed GitHub.

Why this exists
---------------
Every release of this repository broke, and each repair was verified by reading
the workflow. Reading is not running: the publisher's steps meet GitHub for the
first time in production, on a merge nobody can re-run cheaply. Run 49552765086
is the proof - six steps invoked definition scripts with no GH_TOKEN, `gh`
refused, the publication failed closed, and every control was green because no
control executed the step that failed.

So this program does the only thing that could have caught it: it takes the
publish steps out of the workflow file **byte for byte**, gives each step exactly
the environment the workflow declares for it, and runs them against a stubbed
GitHub. A step that is missing GH_TOKEN in the file is missing it here too, and
`gh` answers with the same message it answers in production.

What is "a publish step"
------------------------
Any step whose `run:` block talks to GitHub or drives the publication: it names
`gh`, or one of the publish-path scripts. That is a property of the step, not a
list of names, so this keeps working when a step is renamed - and it selects the
old lane's steps too, which is what lets the same program fail on the commit
that shipped the bug and pass on the commit that fixes it.

Excluded by construction: the asset build. It is not a publish step, it needs the
full toolchain, and it is covered by the deterministic-builds gate. The lane
puts it in its own job so the publish job is exactly the publish path.
"""

from __future__ import annotations

import argparse
import json
import os
import pathlib
import re
import shutil
import subprocess
import sys
import tempfile

# A step is part of the publish path when its command reaches release state.
PUBLISH_STEP_PATTERNS = (
    r"\bgh\b",
    r"publish-draft-release-assets\.sh",
    r"publish-release-assets\.sh",
    r"verify-release-draft-target\.sh",
    r"verify-published-release-tag\.sh",
    r"verify-release-publish-postcondition\.sh",
    r"recover-release-publish\.sh",
    r"publish-go-module-tags\.sh",
    r"verify-go-module-tags\.sh",
)

# Steps that only read the repository are publish-independent; they are still
# selected when they match a pattern above, which is the point.
STUB_SUBSTITUTIONS = {
    "secrets.GITHUB_TOKEN": "fixture-token",
    "github.token": "fixture-token",
}

failures: list[str] = []


def fail(message: str) -> None:
    failures.append(message)
    sys.stderr.write(f"release-rehearsal: FAIL ({message})\n")


def parse_steps(workflow_path: pathlib.Path) -> list[dict]:
    """Every step of the workflow, with its own env and its own run block.

    Parsed by hand rather than with a YAML library because the run blocks are
    what must be reproduced exactly, and a YAML round-trip would normalise them.
    """
    lines = workflow_path.read_text(encoding="utf-8").splitlines()
    steps: list[dict] = []
    current: dict | None = None
    index = 0
    while index < len(lines):
        line = lines[index]
        match = re.match(r"^      - name: (.+)$", line)
        if match:
            if current is not None:
                steps.append(current)
            current = {"name": match.group(1).strip(), "env": {}, "run": "", "if": ""}
            index += 1
            continue
        if current is None:
            index += 1
            continue

        if re.match(r"^        if: (.+)$", line):
            current["if"] = line.split("if:", 1)[1].strip()
            index += 1
            continue

        if re.match(r"^        run:", line):
            first = line.split("run:", 1)[1].strip()
            if first and first != "|":
                current["run"] = first + "\n"
                index += 1
                continue
            body = []
            index += 1
            while index < len(lines):
                body_line = lines[index]
                if body_line.strip() and not body_line.startswith("          "):
                    break
                body.append(body_line[10:] if len(body_line) >= 10 else "")
                index += 1
            while body and not body[-1].strip():
                body.pop()
            current["run"] = "\n".join(body) + "\n"
            continue

        if re.match(r"^        env:$", line):
            index += 1
            while index < len(lines):
                env_line = lines[index]
                env_match = re.match(r"^          ([A-Za-z_][A-Za-z0-9_]*): (.*)$", env_line)
                if not env_match:
                    break
                current["env"][env_match.group(1)] = env_match.group(2).strip()
                index += 1
            continue

        if re.match(r"^      - ", line) and current is not None:
            steps.append(current)
            current = None
            continue
        if re.match(r"^  [A-Za-z0-9_-]+:$", line) and current is not None:
            steps.append(current)
            current = None
            continue
        index += 1

    if current is not None:
        steps.append(current)
    return steps


def is_publish_step(step: dict) -> bool:
    body = step.get("run", "")
    if not body.strip():
        return False
    return any(re.search(pattern, body) for pattern in PUBLISH_STEP_PATTERNS)


def substitute(text: str, context: dict) -> str:
    """Resolve the expressions a runner resolves before the shell sees them."""

    def replace(match: re.Match[str]) -> str:
        expression = match.group(1).strip()
        if expression in STUB_SUBSTITUTIONS:
            return STUB_SUBSTITUTIONS[expression]
        if expression in context:
            return str(context[expression])
        return f"__UNRESOLVED__{expression}"

    return re.sub(r"\$\{\{\s*(.+?)\s*\}\}", replace, text)


def evaluate_if(expression: str, context: dict) -> bool:
    """Evaluate the `if:` forms the lanes use; refuse anything else."""
    if not expression:
        return True
    resolved = substitute(expression, context).strip()
    # A workflow `if:` may be bare (`steps.release.outputs.release_created ==
    # 'true'`) or wrapped in `${{ }}`. Both name the same value, so resolve the
    # bare form here; longest key first so one key cannot shadow another.
    for key in sorted(context, key=len, reverse=True):
        resolved = resolved.replace(key, str(context[key]))
    clauses = [clause.strip() for clause in resolved.split("&&")]
    result = True
    for clause in clauses:
        match = re.match(r"^(.*?)\s*==\s*'([^']*)'$", clause)
        if match:
            result = result and (match.group(1).strip() == match.group(2))
            continue
        match = re.match(r"^(.*?)\s*!=\s*'([^']*)'$", clause)
        if match:
            result = result and (match.group(1).strip() != match.group(2))
            continue
        raise SystemExit(
            f"release-rehearsal: FAIL (cannot evaluate if: {expression!r}; a condition this program "
            "cannot evaluate must fail rather than be assumed true)"
        )
    return result


def sha256(path: pathlib.Path) -> str:
    import hashlib

    return hashlib.sha256(path.read_bytes()).hexdigest()


def build_fixture_dist(dist: pathlib.Path, python_version: str, version: str) -> list[str]:
    """The seven-asset release set, at the names the build produces."""
    dist.mkdir(parents=True, exist_ok=True)
    names = [
        f"theory-cloud-apptheory-{version}.tgz",
        f"theory-cloud-apptheory-cdk-{version}.tgz",
        f"apptheory-{python_version}.tar.gz",
        f"apptheory-cdk-{python_version}.tar.gz",
        f"apptheory-{python_version}-py3-none-any.whl",
        f"apptheory_cdk-{python_version}-py3-none-any.whl",
    ]
    for name in names:
        (dist / name).write_text(f"rehearsal fixture: {name}\n", encoding="utf-8")
    (dist / "RELEASE_NOTES.md").write_text("rehearsal notes\n", encoding="utf-8")
    # The checksum file is generated from the fixture assets, exactly as the
    # build script generates it, so a byte comparison downstream is meaningful.
    listing = sorted(path.name for path in dist.iterdir() if path.name not in {"SHA256SUMS.txt", "RELEASE_NOTES.md"})
    lines = [f"{sha256(dist / name)}  {name}" for name in listing]
    (dist / "SHA256SUMS.txt").write_text("\n".join(lines) + "\n", encoding="utf-8")
    return sorted(listing + ["SHA256SUMS.txt"])


def make_state(state_path: pathlib.Path, tag: str, target: str) -> None:
    state = {
        "releases": {
            tag: {
                "tagName": tag,
                "isDraft": True,
                "isPrerelease": "-rc" in tag,
                "targetCommitish": target,
                "url": f"https://example.invalid/{tag}",
                "assets": {},
            }
        }
    }
    state_path.write_text(json.dumps(state, indent=2), encoding="utf-8")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--tree", default="HEAD", help="the commit whose lane to rehearse (default HEAD)")
    parser.add_argument("--channel", default="prerelease", choices=["prerelease", "stable"])
    parser.add_argument("--workflow", default="", help="workflow path inside the tree (default per channel)")
    parser.add_argument("--keep", action="store_true", help="keep the fixture directory")
    args = parser.parse_args()

    # .../scripts/fixtures/release-rehearsal/rehearse.py -> the repository root
    repo_root = pathlib.Path(__file__).resolve().parents[3]
    workflow_rel = args.workflow or (
        ".github/workflows/prerelease.yml" if args.channel == "prerelease" else ".github/workflows/release.yml"
    )

    resolved = subprocess.run(
        ["git", "-C", str(repo_root), "rev-parse", f"{args.tree}^{{commit}}"],
        capture_output=True,
        text=True,
    )
    if resolved.returncode != 0:
        fail(f"{args.tree} is not a commit in this repository")
        return 1
    tree_commit = resolved.stdout.strip()

    holder = pathlib.Path(tempfile.mkdtemp(prefix="release-rehearsal."))
    try:
        # A checkout of the tree under test: its workflow, its scripts, its
        # version. Nothing is taken from the working tree, so rehearsing an old
        # commit rehearses that commit's lane rather than today's.
        fixture = holder / "tree"
        subprocess.run(
            ["git", "clone", "--quiet", "--no-hardlinks", "--shared", str(repo_root), str(fixture)],
            check=True,
        )
        subprocess.run(["git", "-C", str(fixture), "checkout", "--quiet", "--detach", tree_commit], check=True)

        workflow_path = fixture / workflow_rel
        if not workflow_path.is_file():
            fail(f"{workflow_rel} is not in {tree_commit}")
            return 1

        # The release's version is the one the CHANNEL's release-please manifest
        # records - not VERSION, and not a tag literal. That is the fact the lane
        # itself acts on (the recovery step and the postcondition both read it), so
        # a rehearsal that used anything else would not be rehearsing this lane.
        manifest_name = (
            ".release-please-manifest.premain.json"
            if args.channel == "prerelease"
            else ".release-please-manifest.json"
        )
        manifest_path = fixture / manifest_name
        if not manifest_path.is_file():
            fail(f"{manifest_name} is not in {tree_commit}")
            return 1
        version = str(json.loads(manifest_path.read_text(encoding="utf-8")).get(".", "")).strip()
        if not version:
            fail(f"{manifest_name} records no version at {tree_commit}")
            return 1
        tag = f"v{version}"

        # A lane can only run where its own release point is: the Go-module tag
        # step reads VERSION from the commit, so on a tree carrying an in-flight
        # RC the stable lane would be asked to tag a version the tree does not
        # claim - which the lane correctly refuses, in production as here. That is
        # a property of which point of the train this tree sits at, not a defect in
        # the lane, so it is reported as a skip and never as a pass.
        tree_version = subprocess.run(
            ["bash", str(fixture / "scripts/read-version.sh")], capture_output=True, text=True
        ).stdout.strip()
        if tree_version != version:
            print(
                f"release-rehearsal: SKIP ({args.channel} lane not rehearsed: {manifest_name} records "
                f"{version} but this tree records VERSION {tree_version}; the lane runs only at its own "
                "release point, and CI rehearses the channel this tree is currently in)"
            )
            return 0
        # The Python build normalises a bare `-rc` to `-rc.0` (see
        # scripts/verify-cdk-python-build.sh); the published rc wheels prove it.
        python_version = re.sub(r"-rc$", "-rc.0", version).replace("-rc.", "rc").replace("-", "")

        dist = fixture / "dist"
        dist_names = build_fixture_dist(dist, python_version, python_version)

        state_path = holder / "gh-state.json"
        make_state(state_path, tag, tree_commit)

        # A sandboxed origin. The lane's module-tag step PUSHES refs to `origin`,
        # so an origin that pointed at the real repository would create real tags
        # from a pull request. The fixture gets its own bare remote and nothing
        # else: the rehearsal can then exercise tag creation honestly and cannot
        # reach the host's repository.
        origin = holder / "origin.git"
        subprocess.run(["git", "init", "--quiet", "--bare", str(origin)], check=True)
        subprocess.run(["git", "-C", str(fixture), "remote", "set-url", "origin", str(origin)], check=True)
        for ref in ("refs/heads/main", "refs/heads/premain"):
            subprocess.run(
                ["git", "-C", str(fixture), "push", "--quiet", "--force", "origin", f"{tree_commit}:{ref}"],
                check=False,
            )
        subprocess.run(
            ["git", "-C", str(fixture), "fetch", "--quiet", "--tags", "origin"], check=False
        )

        # The clone carries the repository's real tags, including the tag this
        # rehearsal is about to create. A tag the lane creates must be fresh here,
        # or the create-only check correctly refuses it as a moved ref. The
        # fixture's tags are its own: they are removed before the lane runs.
        existing_tags = subprocess.run(
            ["git", "-C", str(fixture), "tag", "-l"], capture_output=True, text=True
        ).stdout.split()
        if existing_tags:
            subprocess.run(
                ["git", "-C", str(fixture), "tag", "-d", *existing_tags],
                capture_output=True,
                check=False,
            )

        stub_dir = holder / "bin"
        stub_dir.mkdir()
        stub = stub_dir / "gh"
        shutil.copy2(repo_root / "scripts/fixtures/release-rehearsal/stub-gh", stub)
        stub.chmod(0o755)
        stub_go = stub_dir / "go"
        shutil.copy2(repo_root / "scripts/fixtures/release-rehearsal/stub-go", stub_go)
        stub_go.chmod(0o755)

        context = {
            "steps.release.outputs.tag_name": tag,
            "steps.release.outputs.release_created": "false",
            # The retired two-tree lanes name the commit they act on; supply it so
            # an old lane reaches the step that failed rather than dying on an
            # unresolved expression that means nothing outside that design.
            "needs.release-phase.outputs.commit": tree_commit,
            "steps.release.outputs.version": version,
            "needs.release-please.outputs.tag_name": tag,
            "needs.release-please.outputs.tag": tag,
            "steps.name_release.outputs.tag": tag,
            "steps.name_release.outputs.action": "publish",
            "needs.release-please.outputs.release_created": "true",
            "needs.release-please.outputs.version": version,
            "inputs.tag_name || steps.release.outputs.tag_name": tag,
            "inputs.tag_name": "",
            "github.repository": "theory-cloud/AppTheory",
            "github.sha": tree_commit,
            "github.ref": f"refs/heads/{'premain' if args.channel == 'prerelease' else 'main'}",
            "github.event_name": "push",
        }

        steps = [step for step in parse_steps(workflow_path) if is_publish_step(step)]
        if not steps:
            fail(f"no publish step found in {workflow_rel} at {tree_commit}; the rehearsal would prove nothing")
            return 1

        # The lane must actually publish through the small script: a rehearsal
        # that ran only postconditions would pass while nothing filled the
        # draft.
        publishes = [
            step
            for step in steps
            if re.search(r"publish-draft-release-assets\.sh|publish-release-assets\.sh|publish-go-module-tags\.sh", step.get("run", ""))
        ]
        if not publishes:
            fail(f"{workflow_rel} at {tree_commit} has no step that publishes; nothing would be filled")

        print(f"release-rehearsal: {len(steps)} publish step(s) from {workflow_rel} at {tree_commit}")

        runner_env = {
            "PATH": f"{stub_dir}:{os.environ.get('PATH', '')}",
            "HOME": str(holder / "home"),
            "GITHUB_ACTIONS": "true",
            "GITHUB_WORKSPACE": str(fixture),
            "GITHUB_REPOSITORY": "theory-cloud/AppTheory",
            "GITHUB_SHA": tree_commit,
            "GITHUB_REF": context["github.ref"],
            "GITHUB_EVENT_NAME": "push",
            "GITHUB_RUN_ID": "1000",
            "GITHUB_RUN_ATTEMPT": "1",
            "RUNNER_TEMP": str(holder / "runner-temp"),
            "STUB_GH_STATE": str(state_path),
            "GH_BIN": str(stub),
            # The module-tag step proves resolution through the Go proxy, which a
            # pull request cannot reach. The stub answers the one command that step
            # issues, with the commit this run pushed into the sandboxed origin.
            "STUB_GO_COMMIT": tree_commit,
            "GO_MODULE_PROBE_ATTEMPTS": "1",
            "GO_MODULE_PROBE_DELAY_SECONDS": "0",
            "RELEASE_COMMIT": tree_commit,
            "VERSION": version,
            "SOURCE_DATE_EPOCH": "1700000000",
            "TZ": "UTC",
        }
        (holder / "home").mkdir()
        (holder / "runner-temp").mkdir()
        summary = holder / "summary.md"
        env_file = holder / "env"
        output_file = holder / "output"
        summary.write_text("", encoding="utf-8")
        env_file.write_text("", encoding="utf-8")
        output_file.write_text("", encoding="utf-8")
        runner_env["GITHUB_STEP_SUMMARY"] = str(summary)
        runner_env["GITHUB_ENV"] = str(env_file)
        runner_env["GITHUB_OUTPUT"] = str(output_file)
        runner_env["RELEASE_DEFINITION_DIR"] = str(fixture)

        ran = 0
        for step in steps:
            if not evaluate_if(step.get("if", ""), context):
                print(f"release-rehearsal: skip {step['name']!r} (its if: is false)")
                continue

            step_env = dict(runner_env)
            for key, value in step.get("env", {}).items():
                step_env[key] = substitute(value, context)

            script = substitute(step["run"], context)
            if "__UNRESOLVED__" in script:
                fail(f"step {step['name']!r} uses an expression the rehearsal cannot resolve: {script}")
                continue

            print(f"release-rehearsal: run  {step['name']!r}")
            completed = subprocess.run(
                ["bash", "--noprofile", "--norc", "-eo", "pipefail", "-c", script],
                cwd=str(fixture),
                env=step_env,
                capture_output=True,
                text=True,
            )
            ran += 1
            if completed.returncode != 0:
                combined = "\n".join(
                    part for part in (completed.stdout, completed.stderr) if part
                ).strip()
                tail = "\n".join(combined.splitlines()[-12:]) if combined else "<no output>"
                # Name the cause when it is the one that broke every release: a
                # step that runs a script reading GitHub state without a token.
                if "set the GH_TOKEN environment variable" in combined:
                    fail(
                        f"step {step['name']!r} failed (exit {completed.returncode}) because it runs a "
                        "script that reads release state with no GH_TOKEN; the workflow must declare "
                        f"GH_TOKEN for this step.\n{tail}"
                    )
                else:
                    fail(f"step {step['name']!r} failed (exit {completed.returncode}):\n{tail}")
                break

        if failures:
            return 1

        # The end state, read from the stub's own records rather than assumed.
        final = json.loads(state_path.read_text(encoding="utf-8"))["releases"][tag]
        if final.get("isDraft") is not False:
            fail(f"the rehearsal ran {ran} step(s) but {tag} is still a draft; the lane did not publish")
            return 1
        carried = sorted(final.get("assets", {}).keys())
        if carried != dist_names:
            fail(f"the published release carries {carried}, not the rehearsed build {dist_names}")
            return 1

        print(f"release-rehearsal: PASS ({tag} published from {ran} of {len(steps)} publish step(s), "
              f"{len(carried)} assets, byte for byte)")
        return 0
    finally:
        if args.keep:
            print(f"release-rehearsal: fixture kept at {holder}")
        else:
            shutil.rmtree(holder, ignore_errors=True)


if __name__ == "__main__":
    raise SystemExit(main())
