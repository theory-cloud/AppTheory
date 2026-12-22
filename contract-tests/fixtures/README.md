# Contract test fixtures

Fixtures are shared, machine-readable test vectors used to prevent cross-language runtime drift.

File layout is organized by behavior domain. The historical tier/milestone label remains inside each fixture's
`tier` metadata and fixture `id`; directory names are not the contract identifier.

- `contract-tests/fixtures/http-core/` — P0 runtime core: request/response normalization, source provenance, Lambda URL/ALB adapters, baseline routing, and the mounted MCP auth facade under a greedy route key
- `contract-tests/fixtures/http-core-v2-streaming/` — P0 buffered HTTP API v2 / Function URL adapter streaming contract: terminating streams drain into the buffered body; live or over-budget streams fail closed with the documented 500 error shape
- `contract-tests/fixtures/binding/` — P0 typed-handler body/query/path/header binding and binding-error envelopes
- `contract-tests/fixtures/validation/` — P0 declarative validation rules and canonical 422 field-error envelopes
- `contract-tests/fixtures/errors/` — P0 canonical framework error envelopes, panic recovery, 404/405, and Lift flat-legacy JSON parse compatibility
- `contract-tests/fixtures/routing/` — P0 fail-closed route registration setup errors plus the nested shared MCP route-algebra and MCP auth-facade tables (`mcp-route-algebra/` and `mcp-auth-facade/`) consumed directly by the Go, TypeScript, and Python loader suites and the CDK-TS tests
- `contract-tests/fixtures/openapi/` — P0 descriptive OpenAPI generation with byte-pinned canonical JSON output
- `contract-tests/fixtures/middleware-guardrails/` — P1 request-id, tenant, auth, CORS (the preflight answer is the stage's declared `allow_methods` set, never an echo of `access-control-request-method`), guardrails, and legacy flat-error behavior
- `contract-tests/fixtures/secure-app-p0/` — SecureApp P0 posture-gate ordering without importing portable stages
- `contract-tests/fixtures/secure-app-p1/` — SecureApp uniform, non-oracular P1 preflight behavior
- `contract-tests/fixtures/secure-app-p2/` — SecureApp principal, scope, AppSync, WebSocket, introspection, OpenAPI, and denial-challenge-header parity. Resolver denials may carry bounded response headers (for example `WWW-Authenticate`) through `AppTheoryError.Headers`; plain denials stay byte-identical without challenge headers.
- `contract-tests/fixtures/appsync-observability-policies/` — P2 AppSync, logging profiles, rate-limit, and load-shed behavior
- `contract-tests/fixtures/observability/` — P2 request duration, CloudWatch EMF, and trace-context propagation behavior
- `contract-tests/fixtures/event-sources/` — M1 SQS, EventBridge, DynamoDB Streams, Kinesis, SNS, and non-HTTP middleware behavior
- `contract-tests/fixtures/websockets/` — M2 API Gateway WebSockets and management client fakes
- `contract-tests/fixtures/api-gateway-rest-sse/` — M3 API Gateway REST v1, Remote MCP path normalization, and SSE
- `contract-tests/fixtures/middleware-timeout-sse/` — M12 middleware ctx bag, timeout, naming, and SSE streaming extensions
- `contract-tests/fixtures/edge-streaming-html/` — M14 streaming, catch-all routing, HTML/cache/CloudFront helpers, and Step Functions helpers
- `contract-tests/fixtures/microvm-foundation/` — M15 Lambda MicroVM validation-only lifecycle/controller/session vocabulary
- `contract-tests/fixtures/microvm-operations/` — M16 real Lambda MicroVM operation, route, invoke, provider-state, tenant, and token-safety contracts
- `contract-tests/fixtures/mcp/` — SP09 MCP protocol, registry, session, Streamable HTTP, resumable SSE, and task-store contracts
- `contract-tests/fixtures/oauth/` — SP12 OAuth protected-resource metadata, bearer validation, dynamic client registration, and PKCE contracts
- `contract-tests/fixtures/objectstore/` — SP13 bounded object-store Put, capped Get, Delete, deterministic fake behavior, and forbidden operation errors
- `contract-tests/fixtures/vectorstore/` — SP14 semantic vector-store, Bedrock Titan embedding, metadata filter, and deterministic fake behavior
- `contract-tests/fixtures/cdk-protected-public-api/v0.1/` — the `AppTheoryProtectedPublicApi` CDK construct: the HTTP and REST shapes its three AWS rules require, the M2 rule baseline it ships, the Go-to-TypeScript parity fixture, and the three shapes it refuses by name (read by `cdk/test/protected-public-api-contract.test.cjs`, `cdk-go/apptheorycdk/protected_public_api_contract_test.go`, and `cdk/test-python/protected_public_api_bindings_test.py` — see that directory's README for the fact definitions)

The current corpus contains 470 machine-readable contract vectors plus the internal schema file. <!-- apptheory-fixture-count: 470 -->
Of those, 329 are single-envelope behavior fixtures executed by the Go, TypeScript, and Python runners, and 116 are
`resource-naming/v0.1/` conformance fixtures executed by the per-language resource-naming runners. The sixteen
nested tables under `routing/` — `limiter/multi-window-cancellation.v1.json`, `mcp-route-algebra/expectations.json`, `mcp-route-algebra/facade-route-inventory.json`,
`mcp-auth-facade/facade-transport-posture.v1.json`, `mcp-auth-facade/facade-route-model.v1.json`,
`mcp-auth-facade/jwks-validator.v1.json`, `mcp-auth-facade/discovery-bootstrap.v1.json`,
`mcp-auth-facade/route-challenge.v1.json`, `mcp-auth-facade/facade-provider-conformance.v1.json`,
`mcp-auth-facade/facade-store-conformance.v1.json`, `mcp-auth-facade/facade-conformance.v1.json`,
`mcp-auth-facade/facade-middleware-order.v1.json`, `mcp-auth-facade/facade-journey.v1.json`,
`mcp-auth-facade/facade-threat-controls.v1.json`, `mcp-auth-facade/facade-family-capability.v1.json`, and
`mcp-auth-facade/facade-origin-validation.v1.json` — are deliberate
exceptions: the generic harness assumes all three runtime legs participate and only discovers one directory level,
while these versioned contracts ship as loader tests. Go and CDK tests load the four route/facade tables directly, and
the Go, TypeScript, and Python suites each load the three M2 acceptance tables, the two M3a provider/store
conformance tables, the M3c-1a facade conformance, the M3c-2 facade journey and threat-controls tables, and the
security-M1 middleware-order table, so route and facade literals each exist exactly once.
The generic schema gate validates one level deep, so the nested tables are validated by their loaders.

## Schema gate

`fixture.schema.json` is the internal meta-contract for fixture files. The gate validates every checked-in fixture
with `./scripts/verify-fixture-schema.sh`, then runs an in-memory negative self-test to prove a malformed fixture
(missing required envelope fields) is rejected. The schema is strict for the shared fixture envelope and section keys,
while provider/runtime payload objects remain open so behavior-specific contracts can stay in their fixtures.

## Per-runtime expectations

A fixture whose correct response differs by runtime declares `expect_by_runtime` instead of `expect`. The block must
name all three runtimes — `go`, `ts`, and `py` — and each entry has the same shape as `expect`. Every runner selects
its own entry and fails closed when its runtime is missing; there is no fallback to a shared `expect`, because a
shared expectation would misstate at least one runtime.

The declined stream-less `GET /mcp` ordering uses this mechanism: Go answers 405 before session validation by default
while TypeScript and Python validate first, and the Go validation-first opt-in selects the second order. The fixtures
name each runtime's expected sequence explicitly rather than pretending the runtimes agree.


## Common shape

- `id` (string): stable identifier (use `p0.*`, `p1.*`, `p2.*`, `m1.*`, `m2.*`, `m3.*`, `m12.*`, `m14.*`, `m15.*`, `m16.*`, `mcp.*`, `oauth.*`, `objectstore.*`, or `vectorstore.*` prefixes).
- `tier` (string): `p0` / `p1` / `p2` / `m1` / `m2` / `m3` / `m12` / `m14` / `m15` / `m16` / `mcp` / `oauth` / `objectstore` / `vectorstore`.
- `name` (string): short human-friendly name.
- `setup.routes` (array): route table for the fixture runner.
  - `method` (string): HTTP method (e.g. `GET`).
  - `path` (string): route pattern (supports `{param}` segments).
  - `handler` (string or null): built-in handler name provided by each language runner. Routing registration fixtures may set this to `null` to pin nil/undefined/None handler fail-closed behavior at setup time.
- `setup.middlewares` (array, optional): built-in middleware chain names applied in registration order.
  - Timeout fixtures may use cooperative handlers that must observe middleware cancellation before committing
    post-timeout side effects.
- `setup.cors` (object, optional): portable CORS configuration. When `allow_credentials` is `true`, fixtures require explicit `allowed_origins`; omitted allowlists must not reflect origins or emit credentialed CORS headers.
- `setup.limits` (object, optional): guardrails configuration.
  - `max_request_bytes` (number): reject requests over this size with `app.too_large`. When `input.request.is_base64`
    is `true`, this limit applies to the decoded request body bytes.
  - `max_response_bytes` (number): reject responses over this size with `app.too_large`. For streamed responses
    (`expect.response.chunks`), the already-committed status/headers remain intact and the stream terminates with
    `expect.response.stream_error_code = "app.too_large"` once the next streamed chunk would exceed the limit.
- `input.request` (object): request presented to the runtime under test.
  - `headers` keys are canonicalized to lowercase but otherwise treated as ordinary header names, including
    prototype-like keys such as `constructor` and `__proto__`.
- `input.context` (object, optional): synthetic invocation context (portable subset).
- `setup.routes[].auth_required` (boolean, optional): whether the route requires auth.
- `setup.secure_app` (object, optional): closed SecureApp construction, posture-bearing cross-surface routes, and secure
  OpenAPI input. Secure route records carry `surface`, posture, normalized scopes, and AppSync/WebSocket metadata.
- `input.secure_steps` / `expect.secure_steps` (arrays, optional): ordered HTTP, AppSync, WebSocket, route-snapshot,
  construction, and OpenAPI assertions. Steps carry resolver principals/errors, AppSync identity resolution, and
  trusted WebSocket connection-store mutations; expected steps pin 401/403/500 distinctions, fixed-stage side
  effects, principal copies, route surfaces, and canonical secure OpenAPI JSON. A step's `resolver_error` may carry
  optional `status_code` and `headers`; the runners construct the portable error with them so expected steps can pin
  challenge headers (for example `WWW-Authenticate`) on the rendered 401/403.

The Go runner necessarily simulates the `unknown_option` and `invalid_websocket_factory` construction rejections:
Go's closed `SecureOptions` struct makes unknown fields and non-callable factory values compile-time-inexpressible,
while the TypeScript and Python runners pass those dynamic invalid values to the real constructors. The simulation
preserves the shared expected error without implying that `NewSecure` runtime-validates Go values that cannot compile.

- `expect.response` (object): expected canonical response.
  - `chunks` (array, optional): expected streamed response chunks (when using the streaming test harness).
  - `stream_error_code` (string, optional): expected error code when an error occurs after streaming begins.
- `expect.output_json` (any, optional): expected output value for non-HTTP fixtures (for example: `m1`).
  - OpenAPI fixtures use a string value containing the exact canonical JSON bytes emitted by the generator.
  - For AppSync fixtures, portable AppTheory/AppError payloads retain their intended messages, while non-portable
    exceptions must surface the generic `internal error` message.
- `expect.error` (object, optional): expected thrown error (for example: fail-closed `m1` routing).
  - `message` (string): error message to match.
- `expect.logs` (array, optional): expected structured log records (P2 portable envelope).
- `expect.profile_logs` (array, optional): expected structured JSON log objects emitted by a configured
  AppTheory logging profile.
- `expect.profile_validation_errors` (array, optional): expected fail-closed validation errors for an invalid
  AppTheory logging profile config.
- `expect.logging_profile_catalog` (object, optional): expected built-in logging profile catalog.
- `expect.metrics` (array, optional): expected metric emissions (portable subset).
- `expect.spans` (array, optional): expected trace span emissions (portable subset).

## SP09 MCP fixtures

MCP fixtures pin the cross-runtime MCP contract for protocol `2025-11-25`. Go, TypeScript, and Python all execute the
`tier: "mcp"` fixtures; a future runtime skip would have to be explicit in runner output and would not count as
parity proof.

`setup.mcp` builds a deterministic runner-owned MCP server:

- `server.name` / `server.version`: expected `serverInfo` values in `initialize`.
- `id_sequence`: deterministic server IDs for sessions and task IDs.
- `stream_id_sequence`: deterministic stream IDs for resumable SSE stores.
- `tools`: registered tools. `handler` is a runner-owned deterministic handler such as `echo_text`, `fail_error`,
  `stream_progress`, or `task_echo`; `task_support` may be `forbidden`, `optional`, or `required`.
- `resources`: static resources with exact `resources/list` metadata and `resources/read` contents.
- `resource_templates`: `resources/templates/list` metadata.
- `prompts`: registered prompt templates; `handler` renders deterministic `prompts/get` messages.
- `session_store.seed`: deterministic pre-seeded sessions for expiration/rejection checks.
- `task_runtime`: opt-in deterministic task store settings for task lifecycle fixtures.

`input.mcp.steps` is an ordered exchange against one mounted `/mcp` AppTheory route. Each step carries the canonical
HTTP request shape (`method`, `path`, `headers`, `body`, `is_base64`) and optional `read_body` for SSE readers. Expected
steps live in `expect.mcp.steps` and compare status, canonical headers, cookies, body JSON, or parsed `sse_frames`.
The fixtures intentionally exercise HTTP framing (POST/GET/DELETE), JSON-RPC envelopes, session headers, and replay
semantics through the runtime handler instead of calling private Go helpers directly.


## SP13 objectstore fixtures

Objectstore fixtures pin AppTheory's deliberately narrow object-store contract. They run only against deterministic local fakes and never call AWS, live S3 buckets, credentials, presigning, listing, or multipart APIs. The supported path is exactly Put, bounded Get with a required positive byte cap, and Delete.

`setup.objectstore.backend` is `fake`. `input.objectstore.steps` drives ordered operations:

- `parse_ref`: strict `s3://bucket/key` parsing with no query, fragment, whitespace, or missing key fallback.
- `put`: writes bytes to a concrete object reference and returns a deterministic versioned reference from the fake. Put refuses a caller-supplied version.
- `get`: reads one object with `max_bytes`; zero/negative limits fail closed and oversized objects return `objectstore.object_too_large`.
- `delete`: removes one object reference.
- `list`, `presign`, and `multipart`: forbidden operations that must return `objectstore.unsupported_operation`; they are not alternate supported capabilities.

Expected objectstore results live in `expect.output_json` so every runtime compares the same canonical step outputs and fake call log.


## SP14 vectorstore fixtures

Vectorstore fixtures pin AppTheory's narrow semantic recall contract. They run only against deterministic fakes and fake
Bedrock runtimes; they never call AWS, live S3 vector buckets, Bedrock credentials, or product-specific chunking code. The
supported path is explicit vector Put/Get/Delete/Query, Bedrock Titan embedding request shaping, and semantic indexing over
already-chunked text.

`setup.vectorstore.backend` is `fake`. `input.vectorstore.steps` drives ordered operations:

- `put`: writes one batch of keyed float vectors with metadata and required-metadata validation.
- `query`: runs deterministic squared-distance matching with exact metadata filters and a bounded `top_k`.
- `get` and `delete`: exercise keyed read/delete without adding listing or raw SDK escape hatches.
- `semantic_put` and `semantic_query`: compose an explicit embedder with a vector store over caller-provided chunks.
- `titan_embed`: verifies the Bedrock Titan Text Embeddings V2 request body and dimension validation against a fake
  runtime.

Expected vectorstore results live in `expect.output_json` so every runtime compares the same canonical step outputs, fake
call log, and embedder call log.

## SP12 OAuth fixtures

OAuth fixtures pin the local, deterministic security surface used by MCP protected resources. They do not contact live
OAuth providers, create real clients, or require secrets. `setup.oauth` declares the protected resource, authorization
server issuers, supported/required scopes, fixed bearer-token records, a fixed clock, deterministic ID sequence, and the
DCR policy. `input.oauth.steps` drives HTTP-shaped requests through runner-owned OAuth routes backed by each runtime's
OAuth primitives; `expect.oauth.steps` compares canonical HTTP responses and non-secret-bearing AppTheory error
envelopes.

The protected-resource and bearer fixtures pin RFC 9728 metadata at
`/.well-known/oauth-protected-resource/<resource-path>`, the `WWW-Authenticate` discovery challenge, expiry/audience/scope
failures, and the accepted-token context shape. Missing and expired bearer tokens are challenge cases (`401` with
`WWW-Authenticate`); invalid-audience and insufficient-scope tokens are authorization failures (`403 app.forbidden`)
without a challenge. The DCR/PKCE fixtures pin RFC 7591 public-client registration constraints,
S256 code challenge verification, authorization-code exchange, and canonical failure envelopes.

## MCP auth facade mount (`setup.mcp_facade`)

`setup.mcp_facade` mounts the runtimes' own MCP OAuth facade (`registerMcpFacade` / `register_mcp_facade`) on the
fixture application, so a fixture observes the facade's real responses — exact document bytes, challenge headers, and
error envelopes — rather than a runner-owned stand-in. Every field is optional and falls back to the pinned vector in
`routing/mcp-route-algebra/expectations.json`:

- `issuer`, `jwks_uri`, `public_base_url`, `resource_metadata_url`: the facade's advertised URLs.
- `scopes`: the scope set applied to every endpoint kind.
- `bearer`: selects the `runtime-bearer` transport posture over deterministic in-memory token records.
  - `accepted_tokens`: known tokens; a bare string is a token with no scopes, and the object form carries the token's
    own `scopes`.
  - `required_scopes`: the route scope set a token must carry. A credential-free or unknown token is the `401` case
    (RFC 9728 `resource_metadata` challenge); a known token missing a required scope is the `403
    insufficient_scope` case (RFC 6750 `error`/`scope`/`resource_metadata` challenge).
- `origin_reachability`: the declared direct-origin posture (`disabled`, `locked`, or `fronted`). `fronted` requires
  `front_door_verification` with exactly one of two mutually exclusive forms: `secret_value` (`header_name`,
  `secret_value`), or the parameter form (`header_name`, `secret_parameter_name`) naming the well-known SSM parameter
  that holds the value. Either way the runtime refuses every derived route — transport and OAuth facade — with `403
  app.forbidden` when the declared header is absent or wrong, registration fails closed when `fronted` is declared
  without a form, and a malformed parameter name fails registration. The `mcp-facade-front-door-*` fixtures pin that
  fail-closed behavior, including an OAuth facade document path and the unconfigured registration error.
  - The parameter form reads the value once per execution environment through `front_door_parameter_reads`: one entry
    per read, in order, with the last entry repeating, and `null` for an unreadable parameter. That is the injected
    parameter source, so the corpus covers a correct value, a wrong value, an unreadable parameter and a rotation
    without an AWS call. The `front-door-parameter-*` fixtures pin those cases plus the invalid-name, both-forms and
    neither-form registration errors.
- `input.warmup_request`: an optional request served first on the same application instance and not compared. The
  runner then waits past the runtimes' documented one-second front-door secret refresh floor before serving
  `input.request`, so the rotation fixture models a value that rotated between two invocations.

The mounted facade serves the client-facing route algebra, so a fixture asserts its real responses through
`input.aws_event` with a greedy `ANY /{proxy+}` (or `ANY /`) route key. The `http-core` `mcp-facade-greedy-*`
fixtures pin the RFC 9728 protected-resource metadata document, both RFC 8414 discovery routes (canonical and
suffix), and the MCP transport route's `401` and `403` bearer challenges.


## HTTP source provenance fixtures

HTTP source provenance fixtures pin the portable, provider-derived source metadata exposed to handlers and middleware
in every HTTP tier, including P0. The structured public API name is `SourceProvenance` and the convenience accessor
name is `SourceIP` (both with language-idiomatic casing); `RequestSource` is not used for this capability. The
runner-only handler `source_provenance` returns both the convenience source IP accessor and the structured provenance
object:

```json
{
  "source_ip": "198.51.100.77",
  "source_provenance": {
    "source_ip": "198.51.100.77",
    "provider": "apigw-v2",
    "source": "provider_request_context",
    "valid": true
  }
}
```

The contract is provider-derived only. Runtimes must not parse, trust, or expose `Forwarded`, `X-Forwarded-For`,
or any other forwarded-chain header through this provenance API. Those headers remain ordinary request headers for
product-local policy code.

Valid provider sources are:

- API Gateway HTTP API v2: `requestContext.http.sourceIp`, with `provider = "apigw-v2"`.
- Lambda Function URL: `requestContext.http.sourceIp`, with `provider = "lambda-url"`.
- API Gateway REST API v1: `requestContext.identity.sourceIp`, with `provider = "apigw-v1"`.

A valid provider source uses `source = "provider_request_context"` and `valid = true`. Direct/synthetic requests and
missing or malformed provider source values return an empty source IP with `provider = "unknown"`, `source = "unknown"`,
and `valid = false`; request normalization must continue rather than failing the request. ALB source provenance is
intentionally out of scope for this contract pass.


## M1 EventBridge workload envelope fixtures

EventBridge workload fixtures pin the portable non-HTTP envelope before runtime helpers are exported. Runners must preserve the existing AppTheory dispatch path: an unmatched EventBridge event returns JSON `null`, not an alternate error path. Matching workload fixtures use these built-in runner handlers only to express the contract:

- `eventbridge_workload_envelope`: returns a normalized, safe envelope summary containing `event_id`, `source`, `detail_type`, `account`, `region`, `time`, `resources`, `request_id`, `correlation_id`, and `correlation_source`.
- `eventbridge_require_workload_envelope`: returns the same summary only when the workload envelope is valid; missing required envelope identity fails closed with `apptheory: eventbridge workload envelope invalid`.

The canonical correlation precedence is:

1. `event.metadata.correlation_id`
2. `event.headers["x-correlation-id"]` (case-insensitive header name; scalar or first non-empty list value)
3. `event.detail.correlation_id`
4. EventBridge `event.id`
5. Lambda context `awsRequestId` / fixture `input.context.aws_request_id`

`input.context.aws_request_id` is the portable fixture spelling for a Lambda invocation request ID. It may be paired with `input.context.remaining_ms` when a non-HTTP fixture needs deterministic remaining-time behavior.


## M1 scheduled workload fixtures

Scheduled workload fixtures are EventBridge fixtures with `source = "aws.events"` and `detail-type = "Scheduled Event"`. The built-in runner handler `eventbridge_scheduled_summary` pins the portable result summary shape used by later runtime helpers:

- `kind`: always `scheduled`.
- `run_id`: `detail.run_id`, then EventBridge `id`, then Lambda `awsRequestId`.
- `idempotency_key`: `detail.idempotency_key`, then `eventbridge:<event.id>`, then `lambda:<awsRequestId>`.
- `correlation_id` / `correlation_source`: the EventBridge workload precedence above.
- `remaining_ms`: the portable remaining invocation time from `input.context.remaining_ms`.
- `deadline_unix_ms`: fixed runner clock (`1970-01-01T00:00:00Z`) plus `remaining_ms`, or `0` when no remaining time is available.
- `result`: a structured object with `status`, `processed`, and `failed`; missing counts default to `0`, and missing status defaults to `ok`.


## M1 DynamoDB Streams normalization fixtures

DynamoDB stream normalization fixtures keep the runtime contract on the partial-batch response path while pinning the safe record summary a handler must be able to derive. The runner-only handlers `ddb_require_normalized_summary` and `ddb_require_normalized_summary_fail_on_remove` validate these portable fields for each record before returning the normal DynamoDB `batchItemFailures` response:

- `table_name`: parsed from `eventSourceARN`.
- `event_id`: `eventID`.
- `event_name`: `eventName`.
- `sequence_number`: `dynamodb.SequenceNumber`.
- `size_bytes`: `dynamodb.SizeBytes`.
- `stream_view_type`: `dynamodb.StreamViewType`.
- `safe_log`: a summary composed only from table/event/sequence metadata; raw `Keys`, `NewImage`, and `OldImage` values are not included.

The partial-failure fixture intentionally fails only the `REMOVE` record after summary validation, proving the existing per-record retry behavior remains intact while the normalized summary contract grows.


## M1 Kinesis CloudWatch Logs subscription fixtures

Kinesis CloudWatch Logs subscription fixtures keep the runtime contract on the existing Kinesis partial-batch response
path while pinning the portable decoder contract that later runtime work must expose. The runner-only handler
`kinesis_require_cloudwatch_logs_subscription` represents the future runtime helper and records expectations under
`expect.cloudwatch_logs_subscription.records`:

- Valid records contain gzip-compressed CloudWatch Logs subscription JSON in `kinesis.data` and must decode to
  `message_type`, `owner`, `log_group`, `log_stream`, `subscription_filters`, and ordered `log_events`.
- Malformed records use `decode_error = true`; decoding them must fail closed for that record without broadening the
  failure to neighboring valid records.
- `safe_summary` pins the safe metadata a handler may log: record/log identity and counts only. Values listed in
  `forbidden_safe_log_substrings` are raw log event messages and must not appear in the safe summary.

The runner handler is intentionally narrow: it should call the runtime decoder and compare the result to the fixture
expectations. It must not grow a runner-local alternate decoder that bypasses the runtime contract.
The runners also validate expectation hygiene before invoking the runtime path: every Kinesis input record must have
exactly one `record_id` expectation, malformed records must be explicit `decode_error` expectations, and extra expected
records fail the fixture instead of being ignored.


## M1 non-HTTP observability and safe error fixtures

Non-HTTP observability fixtures use the existing `expect.logs`, `expect.metrics`, and `expect.spans` fixture fields for event workloads. Event log records keep the HTTP fields present but empty/zero and add event dimensions for the non-HTTP trigger:

- EventBridge effects include `trigger = "eventbridge"`, `correlation_id`, `source`, and `detail_type`.
- DynamoDB Streams effects include `trigger = "dynamodb_stream"`, `correlation_id` (the stream `eventID`), `table_name`, `event_id`, and `event_name`.
- Metrics use the portable name `apptheory.event` with tags for `trigger`, correlation identity, outcome, and error code.
- Spans use trigger-specific names and attributes; raw event details, DynamoDB keys, and image values are not emitted.

The safe-panic fixture pins the posture for non-HTTP handler panics/errors: observability records carry `error_code = "app.internal"`, while the surfaced error is the safe message `apptheory: event workload failed`.

## P2 HTTP observability fixtures

P2 HTTP observability fixtures pin the portable request log, metric, span, and EMF surfaces. Trace propagation is extraction/recording only: runtimes extract an inbound trace ID from HTTP headers and attach it to AppTheory records and nested error envelopes, but they do not install an OpenTelemetry SDK, exporter, or dashboard.

Trace extraction precedence is:

1. A valid W3C `traceparent` header. The recorded trace ID is the 32-character trace-id segment.
2. A valid AWS X-Ray `X-Amzn-Trace-Id` header with a `Root=` value. The recorded trace ID is the root value (for example, `1-67891233-abcdef012345678912345678`).

Invalid or missing trace headers leave the trace ID empty; runtimes must not synthesize one in this contract pass.

## P2 logging profile fixtures

Logging profile fixtures pin the additive `apptheory.logging/v1` contract. They do not introduce a second
observability path: profile-backed logging is the configured encoder/logger behavior for the existing P2
observability surface.

The contract-owned pieces are:

- Profile schema version: `apptheory.logging/v1`.
- Built-in profile names, sorted canonically: `cloudwatch-json`, `legacy`, `local-dev`, `paytheory-alert-v1`.
- Encoding defaults and validation for JSON output.
- Strict profile config decoding: unsupported top-level or nested profile options fail closed.
- Required and recommended field validation.
- Field mapping from canonical AppTheory log event fields to profile output fields.
- Static/env enrichment and request/job context enrichment.
- Error type, error code, optional stack trace, and deterministic stack hash capture.
- Sanitization-preserving behavior: profile fixtures may include safe structured fields, but raw payload fields must
  not appear in `expect.profile_logs`. Caller-provided fields must not overwrite profile-owned fields such as
  timestamp, level, message, or static enrichment values.

`setup.logging_profile` carries the profile config under test. `setup.environment` supplies deterministic values for
`${ENV_VAR}` placeholders used by profile enrichment. `input.logging_event` is a synthetic canonical log event used by
contract runners to exercise profile encoding without depending on a real provider backend.

`expect.profile_logs` contains the exact structured JSON objects the profile must emit. For `paytheory-alert-v1`,
the fixture requires enough context for alert-decisioner and Keeper lookup: partner, stage, account family, AWS region,
service, function, request ID, trace ID, error type/code, stack hash, and normalized message.

Validation-only fixtures use `expect.profile_validation_errors` and may omit `input.request`; runtimes must fail
closed with deterministic validation messages for unsupported schema versions, profile names, encodings, config options,
field names, context sources, or stack hash algorithms.

## M15 Lambda MicroVM contract-foundation fixtures

M15 fixtures pin the additive `apptheory.lambda_microvm` / `m15.microvm/v1` contract vocabulary before runtime or CDK
implementation work. They are validation-only fixtures: passing them proves the lifecycle/controller/session vocabulary is
parseable and fail-closed, not that a deployable MicroVM surface exists.

The lifecycle fixture requires the hooks `prepare_image`, `start`, `readiness`, `stop`, `teardown`, and `failure`; the
portable states include image-preparation, start, readiness, stop, teardown, `terminated`, and `failed` states. The
controller/session fixture requires `create`, `start`, `stop`, `status`, and `session` command envelopes with `command`,
`request_id`, `tenant_id`, and `auth_context` fields, plus TableTheory-patterned durable session-record guidance.

Denial fixtures intentionally describe invalid contracts and expect the runners to reject them with deterministic error
codes for raw AWS SDK escape hatches, raw lifecycle hook bypasses, and unauthenticated controller defaults. Later MicroVM
runtime and CDK milestones must grow from these fixtures; they must not introduce raw AWS SDK escape hatches or private
lifecycle-hook bypasses.

## M16 real Lambda MicroVM operation fixtures

M16 fixtures replace the evidence-only M15 controller vocabulary with the real `apptheory.lambda_microvm` /
`m16.microvm/v1` operation contract. They are still contract fixtures, not a live AWS provider adapter: they pin the
truth later provider/controller milestones must implement.

The operation fixture requires the canonical operation names `run`, `get`, `list`, `suspend`, `resume`, `terminate`,
`auth-token`, and `shell-token`. Each operation has one authenticated, default-deny, tenant-bound HTTP route. The `list`
route also carries tenant-bound recovery semantics; fixtures reject any rule that allows one tenant/namespace to list,
recover, or fetch another binding's session.

The lifecycle fixture uses real provider-oriented hooks (`validate`, `run`, `ready`, `suspend`, `resume`, `terminate`,
and `failure`) and real states such as `running`, `suspending`, `suspended`, `resuming`, and `terminating`. Synthetic
M15 `start`/`stop` lifecycle hooks are not valid in the M16 real lifecycle contract. Provider-state mappings pin the
minimum AWS adapter vocabulary needed by later milestones.

`expect.microvm_lifecycle_adapter` fixtures prove that the runtime lifecycle adapter itself accepts the M16 real
vocabulary, not only that the standalone validator accepts it. Runners construct the adapter from the fixture lifecycle
contract, execute the real hook sequence through sanitized events, and compare the final state plus handler-observed
active states across Go, TypeScript, and Python.

`expect.microvm_execution_role` fixtures prove that the deployment-owned execution role crosses the AppTheory runtime
boundary. Runners set `APPTHEORY_MICROVM_EXECUTION_ROLE_ARN`, construct the real controller, execute `run`, and require
the provider request to carry the same safe `execution_role_arn` value. This pins CDK `executionRole` as runtime
behavior, not merely environment/`iam:PassRole` wiring.

Token fixtures allow `auth-token` and `shell-token` only as sanitized issuance metadata: `token_id`, `token_type`,
`expires_at`, and `scope`. Plaintext bearer/session token fields, raw AWS credentials, raw SDK clients, provider
secrets, lifecycle payloads, and generated secrets must never appear as records, metadata, errors, logs, or response
fields. Denial fixtures keep raw SDK escape hatches, lifecycle bypasses, unauthenticated routes, cross-tenant recovery,
and token leak fields fail-closed.



## Bytes in JSON

Because JSON cannot carry raw bytes, fixtures encode request/response bodies as:

- `body.encoding`: `utf8` or `base64`
- `body.value`: the encoded value

For convenience, expected responses may specify `body_json` (object). When present, runners compare JSON semantics
(ignoring key order) and do not require a specific JSON byte formatting.
