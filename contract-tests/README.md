# Contract Tests

Shared, fixture-driven contract tests that validate runtime behavior across Go/TypeScript/Python.

Fixtures live in `contract-tests/fixtures/` and are executed by per-language runners:

- Go: `go run ./contract-tests/runners/go`
- TypeScript/Node: `node contract-tests/runners/ts/run.cjs`
- Python: `python3 contract-tests/runners/py/run.py`

Some families are not served by those runners, because their contracts are not an
HTTP request:

- `fixtures/resource-naming/v0.1/` — the `theorycloud_resource_naming.v0.1`
  conformance corpus, run by `contract-tests/runners/naming` in Go, Node and
  Python.
- `conformance/` — vendored copies of Factory contracts, each read by every
  runtime's own suite: `refresh-rotation-recovery-v0.1/`
  (`runtime/mcpfacade/refresh_rotation_recovery_conformance_test.go`,
  `ts/test/mcpfacade-refresh-recovery.test.mjs`,
  `py/tests/test_mcpfacade_refresh_recovery.py`) and `dcr-redirect-rule-v0.1/`
  (`runtime/mcpfacade/dcr_redirect_rule_conformance_test.go`,
  `ts/test/mcpfacade-dcr-redirect-rule.test.mjs`,
  `py/tests/test_mcpfacade_dcr_redirect_rule.py`). Each directory's
  `PROVENANCE.md` names the source, the pinned digest and the consumers.
- `fixtures/cdk-protected-public-api/v0.1/` — the `AppTheoryProtectedPublicApi`
  CDK construct's cross-language contract. A CDK fixture is proved by
  synthesizing a template, so each surface's own suite reads it: the TypeScript
  surface (`cdk/test/protected-public-api-contract.test.cjs`) and the Go surface
  (`cdk-go/apptheorycdk/protected_public_api_contract_test.go`) in
  `./scripts/verify-contract-tests.sh`, and the Python jsii binding
  (`cdk/test-python/protected_public_api_bindings_test.py`) in
  `./scripts/verify-cdk-python-bindings.sh`, which builds the wheel.
