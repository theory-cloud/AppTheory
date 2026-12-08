---
title: Testing
---

# AppTheory Testing Guide

AppTheory relies on layered deterministic verification: fast unit tests, package-focused checks, contract fixtures,
snapshot checks, docs contract checks, and full rubric validation.

## Test strategy

Use the smallest gate that proves the change, then escalate to the full rubric before merge:

- fast local loop: `make test-unit`
- package-focused checks: `./scripts/verify-ts-tests.sh`, `./scripts/verify-python-tests.sh`, `cd ts && npm run check`, `cd cdk && npm test`
- cross-language parity: `./scripts/verify-contract-tests.sh`
- public API drift: `./scripts/update-api-snapshots.sh`, `./scripts/verify-api-snapshots.sh`
- reference-curriculum invariants: `make examples-lint` (`./scripts/verify-examples-lint.sh`)
- docs contract: `./scripts/verify-docs-standard.sh`
- full repo gate: `make rubric`
- optional live SSR smoke: `./scripts/verify-ssr-site-smoke.sh`

## Fast local loop

```bash
make test-unit
```

This runs `go test ./...` from the repo root and is the fastest default check.

## Package-focused checks

```bash
./scripts/verify-ts-tests.sh
./scripts/verify-python-tests.sh
cd ts && npm run check
cd cdk && npm test
```

Use these when you need quicker feedback inside one language/package before running the cross-language gates.

## Cross-language and release verification

Run these from the repo root when behavior changes span runtimes or documentation claims:

```bash
./scripts/verify-ts-tests.sh
./scripts/verify-python-tests.sh
./scripts/verify-contract-tests.sh
./scripts/verify-api-snapshots.sh
./scripts/verify-docs-standard.sh
make rubric
```

`make rubric` includes the language-specific unit-test verifiers above, shared contract fixtures, snapshot verification,
docs contract checks, and release-build validation.

For the FaceTheory-first SSR deployment path, you can also run a manual deploy-grade smoke check:

```bash
./scripts/verify-ssr-site-smoke.sh
```

That verifier deploys `examples/cdk/ssr-site`, checks CloudFront root reachability, asset delivery, and the direct
Function URL auth model, including writable `POST` coverage, then destroys the stack. It also keeps the previous
Host-header 403 regression covered by exercising the CloudFront-to-Function URL path end to end. It requires AWS
credentials and is intentionally separate from both the deterministic local rubric and the zero-config release
workflow.

If exported APIs changed, refresh snapshots first and then re-run snapshot verification:

```bash
./scripts/update-api-snapshots.sh
./scripts/verify-api-snapshots.sh
```

## Feature-specific deterministic harnesses

Use the repo testkits to prove feature behavior without deploying infrastructure:

- AppSync resolvers:
  - Go: `testkit.AppSyncEvent(...)`, `env.InvokeAppSync(...)`
  - TypeScript: `buildAppSyncEvent(...)`, `env.invokeAppSync(...)`
  - Python: `build_appsync_event(...)`, `env.invoke_appsync(...)`
- MCP servers:
  - high-level client: `testkit/mcp` `NewClient(...).Initialize/ListTools/CallTool/ListResources/ReadResource/ListPrompts/GetPrompt`
  - streaming helpers: `Client.RawStream(...)`, `Client.ResumeStream(...)`, `Stream.Response()`, `Stream.Cancel()`,
    `Stream.Next()`, `Stream.ReadAll()`
  - low-level JSON-RPC builders: `InitializeRequest`, `ListToolsRequest`, `CallToolRequest`, `ListResourcesRequest`,
    `ReadResourceRequest`, `ListPromptsRequest`, `GetPromptRequest`
  - OAuth harness: `testkit/oauth` `NewClaudePublicClient(nil).Authorize(...)`

## Reference-curriculum invariants (`examples-lint`)

The examples are teaching artifacts, and they are also the code deployments copy.
`make examples-lint` (`./scripts/verify-examples-lint.sh`, implementation in
`scripts/examples_lint.py`) enforces four invariants over every example source
file in Go, TypeScript and Python. The same four are enforced in FaceTheory and
TableTheory, so a pattern that passes here is not a pattern those gates reject:

| Rule id | The invariant |
| --- | --- |
| `unauthenticated-route` | A route that accepts `POST`, `PUT`, `PATCH`, `DELETE` or `ANY` is authorized: the registration carries a guard, the source compares a credential, or the route carries a reviewed exemption. |
| `ungated-test-seam` | A route whose first path segment names a test seam (`_state`, `_test`, `_debug`, `_seed`, `_fixture`, `_fixtures`, `_control`, `_reset`, `_probe`, `_harness`) is mounted conditionally: the source reads a seam/test/admin flag before the route exists. |
| `middleware-skipping-route` | A route does not opt out of the middleware chain (`skipMiddleware`, `withoutMiddleware`, `unauthenticated: true`, …) to get around authorization, rate limiting or the error envelope. |
| `hardcoded-authorized-guard` | A guard does not report `"authorized"` as a constant while the file verifies no credential. |

An exemption is a reviewed comment, never a silent pass:

```text
examples-lint: allow <rule-id> <reason>
examples-lint: allow-file <rule-id> <reason>
```

The reason has to say something (`annotation-too-short` fails at fewer than 24
characters), the rule has to exist (`unknown-rule`), and the exemption has to
excuse a real finding (`stale-annotation`) — an exemption that outlives its cause
is worse than none. `allow-file` exists for a file whose every route is
deliberately anonymous, such as a routing demonstration stack; it is not a way to
avoid describing one route.

The gate is static: it proves the shape of the code, not its runtime behaviour.
The behavioural proof for a given example is that example's own `node --test` or
`go test` journey, executed inside its `make examples-local` row. The gate's
negative controls live in `scripts/fixtures/examples-lint/fail/` (one per rule
plus the three annotation-integrity findings) and its positive controls in
`scripts/fixtures/examples-lint/pass/`; `bash scripts/verify-examples-lint.sh
--self-test` runs them, and `make rubric` runs the self-test before the tree.

## Evidence to capture

- commands run
- pass or fail outcomes
- snapshot updates, generated outputs, or logs that explain the change
- explicit gaps when a check was not run

## CORRECT vs INCORRECT test posture

CORRECT:

- tie docs examples to runnable repo commands
- treat snapshot changes as public API changes
- update fixtures or tests before weakening a gate
- keep a copied example's posture visible: an anonymous mutation route or a test seam carries its exemption and its reason

INCORRECT:

- claiming parity without running `./scripts/verify-contract-tests.sh`
- claiming AppSync parity without running the TypeScript and Python unit suites or `make rubric`
- updating API docs without refreshing `api-snapshots/*` when exports changed
- publishing docs changes that fail `./scripts/verify-docs-standard.sh`
- mounting a `/_state`-style test seam unconditionally, or behind a header whose value nothing compares

## Governance bundle

```bash
bash gov-infra/verifiers/gov-verify-rubric.sh
```

Evidence is written to `gov-infra/evidence/`.
