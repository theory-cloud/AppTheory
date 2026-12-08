# G4 Representative Migration — Rate-limited HTTP Service (Go)

This example represents a common Lift-era pattern:

- a DynamoDB-backed rate limiter (historically via `pay-theory/limited`)
- applied as middleware to an HTTP handler

The goal is to demonstrate an **end-to-end migration** of rate limiting to AppTheory’s TableTheory-backed port:

- `github.com/theory-cloud/apptheory/v7/pkg/limited`
- `github.com/theory-cloud/apptheory/v7/pkg/limited/middleware`

## Files

- `before/main.go` — legacy shape (ignored by default build)
- `main.go` — migrated shape (compiles in this repo)

## Migration steps (what changed)

1. Rewrite imports from `pay-theory/limited` → AppTheory:
   - Dry-run: `./scripts/migrate-from-lift-go.sh -root examples/migration/rate-limited-http/before`
   - Apply: `./scripts/migrate-from-lift-go.sh -root examples/migration/rate-limited-http/before -apply`
2. Replace DynamORM DB initialization with TableTheory:
   - `github.com/pay-theory/dynamorm/...` → `github.com/theory-cloud/tabletheory`
3. Ensure the rate limit table name is configured once (recommended via env):
   - `APPTHEORY_RATE_LIMIT_TABLE_NAME=rate-limits` (default is `rate-limits`)

## What this example's limiter actually keys on

Two different middlewares live in AppTheory, and this example uses the second one.
The distinction matters before anyone copies the code:

| Mounted here | Type | Default limiter identity |
| --- | --- | --- |
| yes — `limitedmw.Middleware(limitedmw.Options{Limiter: limiter})` in `main.go` | `pkg/limited/middleware` (standalone `net/http`) | the **direct client address**. Credential-derived identity is opt-in (`Options.AllowCredentialIdentity`, default `false`), and `X-Forwarded-For` / `X-Real-IP` are ignored unless `Options.TrustedProxyCIDRs` names the proxies. |
| no | `runtime.RateLimitMiddleware` (AppTheory's app middleware) | `x-api-key`, then `Authorization: Bearer ...` — both fingerprinted as `api_key:hmac-sha256:<hex>` / `bearer:hmac-sha256:<hex>` — then `AuthIdentity`, then `TenantID`, then the constant `anonymous`. |

So this example does **not** rate-limit per API key, and it does not claim to.
Two consequences a migration has to plan for:

- Behind API Gateway or any other gateway, every caller arrives from the same
  address, which is one bucket. Set `AllowCredentialIdentity: true`,
  `TrustedProxyCIDRs`, or an explicit `ExtractIdentifier` before the limit is
  per-caller.
- Anonymous callers are not isolated by the AppTheory middleware's `anonymous`
  fallback either. Neither middleware authorizes the route: mount both, and
  authorize first.

When you do switch to credential-derived keys, expect a one-time bucket reset —
raw credentials are no longer stored in rate-limit keys or Dynamo rows, and
dashboards or operational tooling that inspected raw identifier values need
updating. See `docs/migration/v1-security.md`.

For the broader v1.0 fail-closed migration checklist, see `docs/migration/v1-security.md`.

## Running (optional)

This is a minimal demo server; it requires AWS credentials unless you point TableTheory at DynamoDB Local.

Example (DynamoDB Local):

```bash
export AWS_REGION=us-east-1
export APPTHEORY_RATE_LIMIT_TABLE_NAME=rate-limits
export DDB_ENDPOINT=http://localhost:8000

go run ./examples/migration/rate-limited-http
```

Then request:

```bash
curl -i http://localhost:8080/hello
```

The server listens on `:8080` unless `LISTEN_ADDR` names another address. The
local example harness (`make examples-local`) sets `LISTEN_ADDR` to its own
leased port, provisions the `rate-limits` table from the `pkg/limited` model,
and asserts the allowed-request and 429 refusal behavior against the real
server.
