---
title: HTTP Runtime (P0–P2)
description: Tiered middleware, routing, normalization, and the AppTheory error envelope.
---

# HTTP Runtime (P0–P2)

The HTTP runtime is AppTheory's largest shared contract surface. It defines route matching, the middleware chain, request/response normalization, and the error envelope — and it is enforced identically in all three runtimes by the shared fixtures. The [470-vector corpus](../reference/contract-fixtures.md) includes 331 shared runtime fixtures — including SP09 MCP, SP12 OAuth, and SP13 objectstore across Go, TypeScript, and Python — plus the sixteen nested MCP route-algebra, auth-facade and limiter cancellation tables and the 116 resource-naming conformance fixtures, and seven CDK protected-public-api fixtures. <!-- apptheory-fixture-count: 470 -->

The runtime is **tiered.** You opt into a tier when you create the app:

| Runtime | Default | Override |
| --- | --- | --- |
| Go | P2 | `apptheory.New(apptheory.WithTier(apptheory.TierP0))` |
| TypeScript | P2 | `createApp({ tier: "p0" })` |
| Python | P2 | `create_app(tier="p0")` |

The tier is a contract, not a menu. You do not invent a P1.5. If you need a capability from a higher tier without the full tier, check whether it is already available as a discrete primitive at the lower tier — if not, the right answer is to use the tier that contains it.

## What each tier includes

### P0 — minimal runtime

The smallest viable AppTheory:

- Path matching (literal and `{param}` segments)
- Method dispatch
- Request/response normalization (headers lower-cased, query parsed, body decoded)
- The AppTheory error envelope
- `SourceProvenance` (see [Source Provenance](source-provenance.md)) — available even at P0
- Strict route helpers (`GetStrict`, `handleStrict`, `handle_strict`)

P0 is **the minimal tier, not a protected tier.** It is the frozen legacy pipeline and does **not** evaluate
route-level transport postures: nothing about P0 adds an iam/jwt route guard, so an application that explicitly
selects P0 must supply its own authentication (for example `oauth.RequireBearerTokenMiddleware`) or own transport
authentication itself. P0 is appropriate for tightly scoped functions that do their own auth, observability, and
shedding. The default tier (P2) and [SecureApp](secure-app.md) are the paths that evaluate the transport posture and
its defense-in-depth pairing; the [MCP facade helper](mcp-facade-helper.md) states the same caveat for the facade.

### P1 — production HTTP defaults

P0 plus:

- **Request-id propagation** — `x-request-id` echoed on the response, generated when absent, and surfaced on the runtime context (`ctx.RequestID` in Go, `ctx.requestId` in TypeScript, `ctx.request_id` in Python; the well-formed client-supplied value is separately readable as `ctx.ClientRequestID()` / `ctx.clientRequestId` / `ctx.client_request_id`). The ID's source is selectable and the client value must be well-formed; see **Request ID** below.
- **Tenant extraction** — convention-based tenant resolution from headers or the auth identity, available on the runtime context (`TenantID` / `tenantId` / `tenant_id`).
- **Auth hooks** — pluggable identity resolvers; the resolved identity is exposed on the runtime context (`AuthIdentity` / `authIdentity` / `auth_identity`) or the request fails closed.
- **CORS** — opt-in preflight handling and response header rewrites.
- **Guardrails** — request size and execution-time caps that fail closed before the handler runs.
- **Middleware ordering** — the framework-defined order. You do not insert "before request-id." If the capability needs to run earlier, the tier model needs a new slot, and adding one is a contract change.

### P2 — observability + load shedding (default)

P1 plus:

- **Observability hooks** — one request log record, one metric record, and one span-shaped record per completed HTTP
  request, including `duration_ms` and inbound trace IDs extracted from `traceparent` or `X-Amzn-Trace-Id`. See
  [Observability Hooks](observability.md) and [Logging Profiles](logging-profiles.md).
- **Rate-limit / load-shed hooks** — the shared P2 contract pins the portable policy-hook outcome: a rejected request returns `app.rate_limited`, `429`, and `Retry-After` while still flowing through observability. TypeScript and Python expose policy hooks plus limiter primitives but no `RateLimitMiddleware` equivalent; Go ships two middlewares, and their defaults differ:
  - `runtime.RateLimitMiddleware(...)` (AppTheory's app middleware) resolves the limiter identity in this order: `ctx.AuthIdentity` (the identity the auth hook validated), then `x-api-key`, then `Authorization: Bearer …` (both fingerprinted as `api_key:hmac-sha256:<hex>` / `bearer:hmac-sha256:<hex>`, so no raw credential reaches the limiter), then `ctx.TenantID`, and finally the constant identifier `anonymous`. The validated identity is first on purpose: it is the one source a caller cannot choose, so a request that carries one cannot move to another bucket by adding a credential header. That last fallback is the honest limit of the default: **every caller without a credential, identity, or tenant shares one bucket**, so a public route needs an explicit `ExtractIdentifier` (or an identity hook) before the limit describes per-caller behavior.
  - `pkg/limited/middleware.Middleware(...)` (the standalone `net/http` middleware) is a different type with a different default: credential-derived identity is **opt-in** through `Options.AllowCredentialIdentity` (false by default), and `X-Forwarded-For` / `X-Real-IP` are ignored unless `Options.TrustedProxyCIDRs` names the proxies. Its default identity is therefore the direct client address — behind a gateway that is one shared bucket — and it is not keyed by API key unless you ask for it.
  - Neither middleware enforces anything you have not mounted, and neither is a substitute for authorizing the route. A credential-derived identity is also taken from the credential *before* it is validated: when `x-api-key`/`Authorization` keys the bucket, a caller that invents a new value gets a fresh bucket per request, so mount the limiter behind authentication (or key on an identity your auth hook resolved) whenever the limit has to hold against an unauthenticated caller.
- **Multi-window limiter cancellation classification** — the DynamoDB-backed multi-window limiter in all three runtimes classifies a cancelled `TransactWrite` by its **first genuine cancellation reason** (TableTheory 5.2.0 semantics; see [Upgrading](../UPGRADING.md#tabletheory-520-dependency-and-multi-window-rate-limit-error-classification)). A genuine `ConditionalCheckFailed` — the request exceeded a window budget — is a **soft denial**: `allowed=false` with a retry-after, in every runtime and under either fail-open policy. A DynamoDB throttle (`ThrottledError` / `ErrThrottled`), a transaction conflict (`TransactionConflictError` / `ErrTransactionConflict`), an unknown code, an all-`None` or empty reason list, or a cancellation whose message merely mentions `ConditionalCheckFailed` is **not** a condition failure and follows the configured fail-open policy exactly as Go always has: `failOpen: true` (the AppTheory default) admits the request, `failOpen: false` returns an `internal_error`. Set `failOpen` to `false` (Go `limited.Config.FailOpen`, TypeScript `config.failOpen`, Python `config.fail_open`) if a throttle must deny rather than admit. The shared table `contract-tests/fixtures/routing/limiter/multi-window-cancellation.v1.json` pins every class in Go, TypeScript and Python.

P2 is what production applications use unless they have a reason not to. The default is P2 because most consumers should not be assembling these pieces from scratch.

## Request ID

Every P1+ request carries a request ID on the runtime context (`ctx.RequestID` / `ctx.requestId` / `ctx.request_id`), in the `x-request-id` response header, and — on error responses — as `error.request_id` in the nested envelope. The same value flows into the P2 observability log, span, and metric records.

By default the runtime honors a client-supplied `x-request-id` header. When the header is absent, resolution falls back to the invocation request ID where the surface supplies one (the Lambda request ID on the AppSync path), and otherwise generates an ID. That order is unchanged.

A client value is used only when it is **well-formed**: after trimming leading and trailing whitespace it is 1 to 128 characters long and every character is visible ASCII (`0x21`–`0x7E`). The limit and the character set are framework constants (`apptheory.MaxClientRequestIDLength` in Go, `MAX_CLIENT_REQUEST_ID_LENGTH` in TypeScript and Python), not configuration. A malformed value — more than 128 characters, or containing a space, tab, carriage return, line feed, other control character, or a non-ASCII character — is ignored as if the header were absent, so it never becomes the request ID and never appears in the response header, the error envelope, or the logs.

Some API contracts require a request ID that a caller cannot choose or forge — a correlation ID for audit and support flows. Those applications opt into a server-issued ID:

| Runtime | Default | Server-issued |
| --- | --- | --- |
| Go | `apptheory.New()` | `apptheory.New(apptheory.WithRequestIDSource(apptheory.RequestIDSourceServer))`, or `apptheory.NewSecure(apptheory.SecureOptions{RequestIDSource: apptheory.RequestIDSourceServer})` |
| TypeScript | `createApp()` | `createApp({ requestIdSource: REQUEST_ID_SOURCE_SERVER })`, or `new SecureApp({ requestIdSource: REQUEST_ID_SOURCE_SERVER })` |
| Python | `create_app()` | `create_app(request_id_source=REQUEST_ID_SOURCE_SERVER)`, or `SecureApp(request_id_source=REQUEST_ID_SOURCE_SERVER)` |

In server-issued mode the client `x-request-id` header is never used as the request identity: resolution drops straight to the fallback request ID, then to a generated ID. The handler context, the error envelope, the response header, and the log/observability fields all carry the server-issued value.

### Reading the client value

An application that wants the caller's own value — to correlate with a client-side log, for example — reads it from the request context. The accessor returns the well-formed client value in **both** request-ID source modes, and an empty value when the header is absent or malformed. It never returns a malformed value:

| Runtime | Accessor |
| --- | --- |
| Go | `ctx.ClientRequestID()` |
| TypeScript | `ctx.clientRequestId` |
| Python | `ctx.client_request_id` |

In server-issued mode the accessor is the only place the client value appears. The framework adds no log field for it.

**Security note.** The client request ID is client-supplied and untrusted. Use it for identity and correlation only — never for authorization, access control, or audit assertions, and never as a storage key without your own validation. The shape rule bounds the value (1–128 visible-ASCII characters) so it is safe to place in a response header, a log field, and the error envelope; it does not make the value truthful. The raw `x-request-id` request header is never rewritten or scrubbed — `ctx.Request.Headers` keeps exactly what the caller sent — so read the accessor when you want the validated form.

The request-ID source option is additive. `SecureApp` accepts the same option through its closed options surface and applies no different default.

The setting applies to every surface that resolves a request ID from the request: the HTTP path and the AppSync path (which forwards `event.request.headers`), in all three runtimes. Surfaces that never read a client request ID are unchanged — WebSocket and the non-HTTP event sources derive their ID from the API Gateway request-context ID or the Lambda request ID, and their request contexts return an empty client value.

## CORS

CORS is opt-in and declarative. The same policy shape exists in all three runtimes —
`CORSConfig` in Go, `CORSConfig` in TypeScript, and `CORSConfig` in Python — with the
same four knobs:

| Knob | Meaning |
| --- | --- |
| `AllowedOrigins` / `allowedOrigins` | Exact origins, or `*`. Omitted means "any origin" without credentials, and every origin once credentials are on. |
| `AllowCredentials` / `allowCredentials` | Emits `Access-Control-Allow-Credentials: true`. |
| `AllowHeaders` / `allowHeaders` | The exact `Access-Control-Allow-Headers` value; defaults to `Content-Type, Authorization` when credentials are on. |
| `AllowMethods` / `allowMethods` | The exact `Access-Control-Allow-Methods` set the preflight answer declares. |

**The preflight answer is the declared method set, never an echo.** A CORS preflight —
`OPTIONS` carrying `Access-Control-Request-Method` — is answered `204` from the framework
before routing, and its `Access-Control-Allow-Methods` value is the stage's declared
`AllowMethods` set. The runtime does not read `Access-Control-Request-Method` to build that
value, so an out-of-set method is never admitted by the preflight: the browser refuses the
actual request because the declared set does not contain it.

**It fails closed when the stage names no method.** An omitted (`nil`/`None`/`undefined`)
`AllowMethods` and an explicit empty one behave identically: the preflight answers `204`
with **no** `Access-Control-Allow-Methods` header, which allows no method at all. Nothing
echoes the caller's request. Declare the methods you serve; there is no "allow whatever the
browser asks" mode.

**Cache safety.** Because the preflight answer no longer depends on
`Access-Control-Request-Method`, `Vary: Origin` alone is sufficient and the runtime does not
add `Access-Control-Request-Method` to `Vary`.

The deployment half of the same contract is the API Gateway declaration: `AppTheoryHttpApi`
and `AppTheoryRestApiRouter` both take `cors.allowMethods`, an exact set with a documented
default, and both refuse an explicitly empty set at synthesis time. Declare the same method
set in both halves so the gateway and the runtime cannot disagree about a preflight the
gateway does not answer itself.

## Route registration

```go
app.Get   ("/users/{id}", handler)
app.Post  ("/users",       handler)
app.Put   ("/users/{id}", handler)
app.Patch ("/users/{id}", handler)
app.Delete("/users/{id}", handler)
app.Handle("GET", "/users/{id}", handler)
```

TypeScript: `app.get`, `app.post`, `app.put`, `app.patch`, `app.delete`, `app.handle`.
Python: `app.get`, `app.post`, `app.put`, `app.patch`, `app.delete`, `app.handle` (also usable as decorators).

If two routes are equally specific, the router prefers **earlier registration order**.

### Fail-closed registration

Default fluent registration fails closed for invalid patterns, duplicate canonical method/pattern pairs, and nil,
undefined, or `None` handlers. Misconfigured applications that older v1 lines could silently ignore now fail during
startup or test setup instead of drifting into unexpected runtime 404s. Use the normal registration path in new code:

```go
app.Get("/users/{id}", handler)
app.Handle("GET", "/users/{id}", handler)
```

```ts
app.get("/users/{id}", handler);
app.handle("GET", "/users/{id}", handler);
```

```python
app.get("/users/{id}", handler)
app.handle("GET", "/users/{id}", handler)
```

The strict helpers are the supported error-returning registration API for callers that register conditionally.
Fluent registration fails closed with a startup panic/throw; the strict variants return or raise the same canonical
`AppTheoryError` instead, so the caller can log a rejected route and continue: Python strict helpers raise
`AppTheoryError`, and Go strict helpers return canonical `AppTheoryError` values.

## Response helpers

```go
apptheory.Text(200, "pong")
apptheory.JSON(200, map[string]any{"ok": true})       // may error on unmarshalable values
apptheory.MustJSON(200, map[string]any{"ok": true})   // panics on unmarshalable values
apptheory.Binary(200, body, "application/octet-stream")
apptheory.SSEResponse(/* … */)
```

TypeScript: `text`, `json`, `html`, `binary`, `sse`.
Python: `text`, `json`, `html`, `binary`, `sse`.

## The error envelope

Default HTTP error responses use a **nested envelope**:

```json
{
  "error": {
    "code": "not_found",
    "message": "User not found",
    "status_code": 404,
    "details": { "id": "u_42" },
    "request_id": "req-1"
  }
}
```

`error.status_code` is the HTTP status of the response actually sent, and the nested envelope carries it on **every**
error — framework-emitted rejections (routing `404`, `405`, `413`, `408`, `429`, `503`, panic-recovery `500`, streaming
and adapter delivery failures), handler-returned `AppTheoryError` with or without an explicit status, the legacy
`AppError` path, the RFC 6750/9728 bearer denials, the WebSocket error envelope, and the nested fallback body. A
consumer that asserts an exact nested body sees this key; a consumer that reads `error.code`/`error.message` is
unaffected.

An envelope that cannot be serialized — an `AppTheoryError` whose `details` hold a value the runtime's JSON encoder
refuses, such as a cycle in any runtime or a bigint in TypeScript, which already violates the error contract — is never
sent in a degraded form: the runtime sends the internal-error fallback with status `500`
(`{"error":{"code":"app.internal","message":"internal error","status_code":500}}` nested,
`{"code":"app.internal","message":"internal error"}` flat-legacy), so a body whose `status_code` disagrees with the sent
status is never sent. In TypeScript an `undefined`, function, or symbol property is not such a value: it keeps its
standard JSON encoding (omitted from an object, `null` in an array) and the envelope is sent normally.

To match Lift's flat shape (one-time migration aid only — not for new apps):

```go
app := apptheory.New(apptheory.WithHTTPErrorFormat(apptheory.HTTPErrorFormatFlatLegacy))
```

```ts
const app = createApp({ httpErrorFormat: HTTP_ERROR_FORMAT_FLAT_LEGACY });
```

```python
app = create_app(http_error_format=HTTP_ERROR_FORMAT_FLAT_LEGACY)
```

The default nested envelope remaps any error whose code string is `EMPTY_BODY` or `INVALID_JSON` to canonical
`app.bad_request` fields. The flat legacy HTTP format preserves those Lift-era codes/messages as a migration bridge.
The flat shape applies to **HTTP only.** AppSync and WebSocket error payloads keep their existing shapes regardless of
this setting — those surfaces have their own contracts.

## HTTP entrypoints

You almost never need these directly — use `HandleLambda` / `handleLambda` / `handle_lambda` and let the runtime dispatch. But if your Lambda is single-trigger, the dedicated entrypoints are available:

| Concern | Go | TypeScript | Python |
| --- | --- | --- | --- |
| API Gateway v2 (HTTP API) | `ServeAPIGatewayV2` | `serveAPIGatewayV2` | `serve_apigw_v2` |
| Lambda Function URL | `ServeLambdaFunctionURL` | `serveLambdaFunctionURL` | `serve_lambda_function_url` |
| API Gateway v1 (REST proxy) | `ServeAPIGatewayProxy` | `serveAPIGatewayProxy` | `serve_apigw_proxy` |
| ALB target group | `ServeALB` | `serveALB` | `serve_alb` |

## Streaming responses through buffered adapters

HTTP API v2 (payload format 2.0) and the buffered Lambda Function URL path deliver
buffered responses only — they cannot stream incrementally. The adapters therefore
drain a streaming response body (`BodyReader`/`BodyStream`/`bodyStream`/`body_stream`)
into the buffered body with a bounded budget instead of silently dropping it:

- a **terminating stream** is drained and delivered as the buffered response body
  (bounded to 4 MiB / 5 seconds; the byte budget and time budget are identical in
  all three runtimes);
- a stream that does **not terminate within the budget** (a live session listener,
  an open replay) or a stream that **errors** fails closed with HTTP 500 and the
  nested AppTheory error body:
  `{"error":{"code":"app.internal","message":"streaming response body cannot be delivered by the HTTP API v2 adapter","status_code":500}}`
  (the Function URL adapter names itself: `"...cannot be delivered by the Function URL adapter"`);
- a stream whose total length **exceeds 4 MiB** maps to HTTP 413 payload too large
  with the framework's size error body: `{"error":{"code":"app.too_large","message":"response too large","status_code":413}}`,
  matching the `MaxResponseBytes` size semantics used elsewhere in the runtime;
- a stream that closes empty only because the deadline fired fails closed as well,
  so the empty-`200` reconnect loop cannot reappear at the deadline boundary.

No adapter performs an unbounded read, and none of the budgets are configurable:
a handler that wants true incremental SSE must use a response-streaming adapter
(API Gateway REST v1, or the Lambda Function URL streaming handler), not HTTP API v2.

The **ALB target group** and **buffered API Gateway REST v1** conversions (and
the WebSocket adapter, which returns the v1 proxy shape) deliver a streaming body
through the same bounded drain as the shapes above: a terminating body becomes the
buffered response, a body over 4 MiB maps to 413, and a body that does not
terminate in time fails closed with the adapter named in the message
(`"...cannot be delivered by the ALB target group adapter"` /
`"...by the API Gateway REST v1 adapter"`). No buffered adapter drops a streaming
body.

When the time budget expires, the adapter does not walk away from the body: it
closes the reader (or the stream) so the producer can unwind and then joins the
read it gave up on for a **bounded grace window** (100 ms in all three runtimes)
before failing closed. A producer that observes the close settles well within that
window and is never left running. A body that is neither closable nor terminating
— a handler-supplied source blocked inside a call it does not leave — cannot be
interrupted by construction; the adapter stops waiting at the grace window, does
not detach that producer, and does not claim it terminated, so the Lambda function
timeout is what bounds it rather than the adapter. The wait is bounded rather than
unconditional: an unbounded join lets a single stalled stream hold the invocation
until the function timeout, which is the availability regression this bound
prevents. Every body the runtime itself produces is closable, and every wrapper
the runtime puts around a body forwards close to the body it wraps. See
[Invocation-scoped work](../development/planning/apptheory/supporting/apptheory-runtime-contract-v0.md#invocation-scoped-work-normative).

### Timeout middleware

`TimeoutMiddleware` (Go/TypeScript) and `timeout_middleware` (Python) fail a
request closed when its timeout policy expires. The handler chain runs on the
**invoking** goroutine/thread/task with a deadline-bearing context (Go), abort
signal (TypeScript), or cancellation token (Python), and the middleware reports
`app.timeout`/HTTP 408 **after the chain returns** when the deadline passed. It
starts no second execution context, so there is nothing to abandon: a handler
that observes its cancellation unwinds immediately and is never left running,
and a handler that ignores it runs until it returns. There is no grace window and
no worker to join.

The tradeoff is explicit: a handler or dependency that never observes
cancellation is bounded only by the Lambda function timeout, not by the
middleware. That is the normative no-carve-out rule — the middleware must not
return while work it started can still run, and a bounded wait that ends in
abandoning that work is not a join. See
[Invocation-scoped work](../development/planning/apptheory/supporting/apptheory-runtime-contract-v0.md#invocation-scoped-work-normative).

### The invocation-scope guard

`scripts/verify-invocation-scope.sh` is part of `make rubric`. It runs
`scripts/tools/invocation_scope` over `runtime/`, `pkg/`, `testkit/`, `cmd/`,
`ts/src/` and `py/src/`, and fails on any asynchronous launch whose join the
proof cannot show. `scripts/invocation-scope-baseline.txt` lists exactly the
sites the proof cannot discharge, each with the join that keeps it inside its
invocation. A site is absent from that file only when the proof itself discharges
it, so the baseline shrinks as the runtime makes a join visible to a parser, and
a launch the proof cannot follow — even one whose join is in the same function —
is listed there with its strict join test rather than left unreported.

Each language is read with its own parser, never with a text pattern:

- **Go** — `go/ast`. A launch is joined only when a join dominates every exit of
  the function that launched it: a `Wait()` whose `Add` runs before the launch and
  whose goroutine calls `Done`, a `defer <join>` registered before any return and
  reached on every path, a `for range` drain (or, for a close-only goroutine, a
  receive) over an unbuffered channel the goroutine closes as its last action, a
  `Stop()` or channel receive that releases an `AfterFunc`/`NewTimer`/`NewTicker`
  handle on every path, or an errgroup `Wait`. Recognized regardless of an
  aliased `time` import.
- **TypeScript** — the TypeScript compiler API, through
  `scripts/tools/invocation_scope/scan_typescript.mjs`. Each scope (the module,
  every function, every parameter initializer, every class-field initializer and
  every static block) gets a control-flow graph; a launch is joined only when an
  `await` (or `return`) of the held target, or a
  `clearTimeout`/`clearInterval`/`clearImmediate` of a timer handle, dominates
  every exit. `await Promise.all`/`allSettled` over the target joins it;
  `Promise.race`/`any` settles on the first input and joins none of the losing
  ones. A target and its join are matched on the bare expression, so a
  non-null assertion, a type assertion or parentheses around either name the same
  target (`clearTimeout(this.t!)` clears the `this.t` that armed the timer). A
  timer function bound to a variable (`const st = setTimeout; st(cb, 1)`) is
  recognized as that timer, a member assigned an async arrow (`this.run = async
  () => {...}`) is a function the file declares async, and an iterator read held
  from `<expr>.next()` is a launch until it settles. A TypeScript parse diagnostic
  fails the scan rather than being skipped.
- **Python** — the standard-library `ast` module, through
  `scripts/tools/invocation_scope/scan_python.py`, with the same per-scope
  control-flow graph. Threads are joined by `join()`, tasks and offloads by
  `await` (directly or through `gather`/`wait`), and an executor `submit` is
  joined lexically by its own `with` block. A class body and the expressions a
  `def`/`class` statement evaluates (default arguments, decorators, class bases
  and keywords) are scopes of their own; a walrus receiver names its target for
  `.start()` (`(t := Thread(...)).start()`), while a `.join()` receiver is
  credited to the value the walrus binds rather than the assignment target, so
  `(t := other).join()` does not join a thread started as `t`. A plain name is tracked inside
  the function that binds it, plus the body of the `def` whose default argument
  bound it; an attribute (`self.worker`, `mod.worker`), a container element
  (`pool["a"]`), a module global and a class attribute (also under `self.<name>`
  and `<Class>.<name>`) are tracked across the file, because the target belongs to
  the instance, the container, the module or the class rather than to the frame
  that assigned it. The join proof stays in the function that starts the work: a
  join in a sibling method does not clean a launch.

A missing `node` or Python interpreter fails the guard; it never skips a
language, and it never reports an empty (vacuously clean) result. The guard's
self-tests in `scripts/tools/invocation_scope` pin a red case for every shape a
presence- or line-based reading accepts by mistake — a one-line
`if (cond) await p`, a join after an early return, a join inside a nested
uncalled function, a `cancel()` without a wait, a conditional `Stop()`, a
destructuring or array aggregate of promises, a walrus-bound task, a target bound
in one method and started in a sibling method, a launch in a default argument, a
decorator or a class base, a launch in a parameter initializer, a timer reached
through a variable alias — and a green case for every joined form
(`try`/`finally`, both branches of an `if`/`else`, `await Promise.all`/
`allSettled`, `defer wg.Wait()`, a sibling method that starts and joins the
target its constructor stored). `main_test.go` holds the Go proofs and
`selftest.go` the two scanner batteries; the battery runs from
`scripts/verify-invocation-scope.sh` because it needs the TypeScript compiler and
a Python interpreter, neither of which the release-gates snapshot (a tracked-tree
copy with no `node_modules`) provides. `make rubric` runs that verifier;
`make test-unit` is `go test` only and does not run the scanners at all.

Deliberately conservative, and reported rather than assumed joined:

- An exception raised outside a `try` body is not modeled as an exit, mirroring
  the Go proof.
- A `try` whose handlers are not exhaustive keeps a transfer edge to the exit, so
  a join after such a `try` is reported even though a catch-all would have
  discharged it.
- A thread built inside a comprehension is reported even when a later loop starts
  and joins it, because the comprehension hides the handle the guard tracks.
- A join that crosses a scope boundary — into another method, into a callback the
  caller may never call, into a handler that only some paths reach, or into a
  returned cleanup function — is reported, and so is a join matched only through a
  chain that consumes its target (`await p.then(f)` is not read as a join of `p`).
  The join may well be real; the proof simply cannot show it, so the site stays in
  the baseline with its strict join test. That is the shape of every remaining
  baseline entry: the Go producers joined by another method or by the consumer of
  a returned value, and the two TypeScript drain sites — the budget timer armed in
  a `Promise` executor and cleared in the race's `finally`, and the in-flight read
  the drain releases only on its budget path.
- A daemon-flagged thread constructor in a default argument, a decorator or a
  class base is reported even without a `.start()`, because the expression runs
  outside every body the proof covers.
- A labeled `break`/`continue` is modeled as leaving the scope rather than as
  loop control, so a join after the labeled statement is not credited to a launch
  before it: the launch is reported. The conservative direction is deliberate, and
  a probe pins it.
- An attribute, container element, module global or class attribute is tracked
  file-wide, so a scope that rebinds the same key does not un-track it, and a
  subscript whose key the proof cannot match is recognized as a launch whenever
  the container it indexes holds one.
- `unref()` is not a join: it releases the event loop, not the callback.
- A `switch` is modeled without fallthrough, and a promise whose producer is known
  only from its type (not from syntax) is left to
  `@typescript-eslint/no-floating-promises` inside `ts/**`.

## Header canonicalization

`Request.Headers` and `Response.Headers` keys are lower-cased. Look-ups are case-insensitive at the boundary, but if you iterate the map you see the canonical (lower-case) form.

## What's not in scope

- **CSRF protection** — application concern; not in the runtime contract.
- **`Forwarded` / `X-Forwarded-For` trust** — never; see [Source Provenance](source-provenance.md).
- **Retries** — handled by the AWS trigger configuration (DLQs, redrive policies), not by the runtime.

## Next reads

- [Source Provenance](source-provenance.md) — safe HTTP client-IP access
- [Observability Hooks](observability.md) — P2 duration, trace extraction, span/log records, and EMF sink boundaries
- [Logging Profiles](logging-profiles.md) — profile-backed structured JSON log output
- [Sanitization](sanitization.md) — safe logging helpers
- [Event Workloads](event-workloads.md) — the non-HTTP side of the runtime
- [Contract Fixtures](../reference/contract-fixtures.md) — 470 vectors: 331 shared runtime fixtures, sixteen nested conformance tables, and 116 resource-naming conformance fixtures, and seven CDK protected-public-api fixtures <!-- apptheory-fixture-count: 470 -->
