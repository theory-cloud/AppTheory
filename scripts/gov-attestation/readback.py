#!/usr/bin/env python3
"""Read a workflow run back from the run API and shape it for the attester.

The readback is the only place the lane learns what actually ran. It is
deliberately narrow: the run identity and attempt, the head the run executed,
the event, the ref the event implies, and the candidate tree derived from that
head through the git object graph. A field the API does not report is derived
or refused; nothing is defaulted.

Transport is injectable so the shaping rules are testable without a network,
and the default transport reads only `GET /repos/{repo}/actions/runs/{id}` with
the workflow's own read token.
"""
from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Callable

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import isolation  # noqa: E402

# The run payload is a foreign, versioned document: it is expected to carry
# fields this lane does not use, and refusing it for that would make the lane
# break every time GitHub adds one. What is refused is a *missing or malformed
# field this lane depends on*, and any contradiction between them. Documents
# this repository owns (the attestation, the plan, the policy, the readback JSON
# this module writes) keep the stricter unknown-key rule.
REQUIRED_RUN_FIELDS = ("id", "run_attempt", "event", "head_sha")
Transport = Callable[[str, str], tuple[int, bytes]]


def http_get(url: str, token: str) -> tuple[int, bytes]:
    """The default transport: one authenticated GET, no redirects beyond the API."""
    request = urllib.request.Request(
        url,
        headers={
            "Accept": "application/vnd.github+json",
            "Authorization": f"Bearer {token}",
            "X-GitHub-Api-Version": "2022-11-28",
        },
    )
    try:
        with urllib.request.urlopen(request, timeout=30) as response:  # noqa: S310
            return response.status, response.read()
    except urllib.error.HTTPError as exc:  # pragma: no cover - exercised via injection
        return exc.code, exc.read()


def fetch_run(
    *, api_url: str, repo: str, run_id: str, token: str, transport: Transport = http_get
) -> dict[str, Any]:
    isolation.require(
        str(run_id).isdigit() and int(run_id) > 0,
        "run-id-invalid",
        "the run identity must be a positive integer string",
    )
    url = f"{api_url.rstrip('/')}/repos/{repo}/actions/runs/{run_id}"
    status, body = transport(url, token)
    isolation.require(status == 200, "readback-unavailable", f"the run API returned {status}")
    try:
        run = json.loads(body)
    except json.JSONDecodeError as exc:
        raise isolation.IsolationError("readback-invalid", f"the run API returned: {exc}") from exc
    isolation.require(isinstance(run, dict), "readback-invalid", "the run payload must be an object")
    return run


def source_ref(run: dict[str, Any]) -> str:
    """The ref the event implies, derived from the run rather than asserted."""
    event = str(run.get("event", ""))
    if event == "pull_request":
        pulls = run.get("pull_requests") or []
        isolation.require(
            isinstance(pulls, list) and pulls,
            "ref-unresolvable",
            "a pull_request run must report the pull request it executed",
        )
        number = pulls[0].get("number")
        isolation.require(
            isinstance(number, int) and number > 0,
            "ref-unresolvable",
            "the pull request number must be a positive integer",
        )
        return f"refs/pull/{number}/head"
    branch = str(run.get("head_branch") or "")
    isolation.require(branch != "", "ref-unresolvable", "the run does not name a head branch")
    return f"refs/heads/{branch}"


def derive_tree(repo: Path, head_sha: str) -> str:
    """Derive the tree from the announced head through the git object graph."""
    result = subprocess.run(
        ["git", "-C", str(repo), "rev-parse", f"{head_sha}^{{tree}}"],
        capture_output=True,
        check=False,
    )
    isolation.require(
        result.returncode == 0,
        "tree-unresolvable",
        f"the announced head {head_sha} is not present in this checkout",
    )
    return result.stdout.decode("utf-8").strip()


def build_readback(
    *,
    run: dict[str, Any],
    tree_sha: str,
    manifest_sha256: str,
    protected_ref: str,
    protected_ref_head_sha: str,
    verifier_checkout_sha: str,
    run_id: str,
) -> dict[str, Any]:
    missing = [field for field in REQUIRED_RUN_FIELDS if field not in run]
    isolation.require(
        not missing, "readback-incomplete", f"the run payload is missing {missing}"
    )
    isolation.require(
        str(run.get("id")) == str(run_id),
        "run-mismatch",
        "the API returned another run than the one requested",
    )
    attempt = run.get("run_attempt")
    isolation.require(
        isinstance(attempt, int) and attempt >= 1,
        "attempt-invalid",
        "the run attempt must be a positive integer",
    )
    head_sha = str(run.get("head_sha") or "")
    isolation.require(
        re.fullmatch(r"[a-f0-9]{40}", head_sha) is not None,
        "head-unresolvable",
        "the run does not report a full head SHA",
    )
    pulls = run.get("pull_requests") or []
    for pull in pulls:
        isolation.require(
            isinstance(pull, dict) and isinstance(pull.get("number"), int),
            "readback-invalid",
            "each pull request entry must be an object naming its number",
        )
    return {
        "repo": "theory-cloud/AppTheory",
        "run_id": str(run["id"]),
        "run_attempt": attempt,
        "event_name": str(run.get("event", "")),
        "ref": source_ref(run),
        "head_sha": head_sha,
        "tree_sha": tree_sha,
        "artifact_manifest_sha256": manifest_sha256,
        "verifier_checkout_sha": verifier_checkout_sha,
        "protected_ref": protected_ref,
        "protected_ref_head_sha": protected_ref_head_sha,
        "artifacts": [],
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Read a workflow run back from the run API.")
    parser.add_argument("--repo", required=True, help="owner/name of the repository")
    parser.add_argument("--run-id", required=True)
    parser.add_argument("--out", required=True, help="where to write the readback JSON")
    parser.add_argument(
        "--api-url",
        default="https://api.github.com",
        help="the API base URL; the workflow passes GITHUB_API_URL",
    )
    parser.add_argument("--token-env", default="GITHUB_TOKEN")
    parser.add_argument("--checkout", required=True, help="checkout used to derive the tree")
    parser.add_argument("--manifest-sha256", required=True)
    parser.add_argument("--protected-ref", required=True)
    parser.add_argument("--protected-ref-head-sha", required=True)
    parser.add_argument("--verifier-checkout-sha", required=True)
    args = parser.parse_args(argv)
    token = __import__("os").environ.get(args.token_env, "")
    try:
        isolation.require(token != "", "readback-unauthenticated", "no run token is present")
        run = fetch_run(
            api_url=args.api_url, repo=args.repo, run_id=args.run_id, token=token
        )
        readback = build_readback(
            run=run,
            tree_sha=derive_tree(Path(args.checkout).resolve(), str(run.get("head_sha", ""))),
            manifest_sha256=args.manifest_sha256,
            protected_ref=args.protected_ref,
            protected_ref_head_sha=args.protected_ref_head_sha,
            verifier_checkout_sha=args.verifier_checkout_sha,
            run_id=args.run_id,
        )
    except isolation.IsolationError as exc:
        print(f"readback: FAIL ({exc})", file=sys.stderr)
        return 1
    Path(args.out).write_text(json.dumps(readback, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    print("readback: " + json.dumps(readback, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
