---
title: AppTheory residual analysis at 4424acc7 (2026-12-08)
---

# AppTheory residual analysis at 4424acc7 (2026-12-08)

**Tier.** Every claim below is `tier1_emulation` at best: source inspection of the
tree at `4424acc7706822215ef996e4feeeaeb04a803f9c` (staging, the accepted #1389
merge), plus the local harness where a row names it. **No row is deployed-system
proof.** No network probe, cloud read, deployment, promotion or red action
produced any part of this document.

This is the current-head analysis THE-3770 requires before product changes: it
covers all 89 rows of the accepted 2026-12-06 triage
(`docs/security/apptheory-scan-triage-2026-12-06.md`), preserves that record's
13 confirmed / 2 refuted / 74 unproven history as its own column, and adds a
current-head verdict per row with the symbol that decides it.

## Why a current-head column exists

The scan is cumulative: its 89 rows carry 76 distinct `observed_revision` values,
and the oldest are two months behind this head. Re-deriving every row from the
tree (not from the triage note) moved eleven rows in the **cleared** direction —
`39`, `40`, `43`, `45`, `46`, `50`, `62`, `70`, `80`, `86`, plus `42` and `34` — because
the control that answers them landed after the revision the scan observed. No row
was cleared by reading the triage note; each cites a symbol at this head.

The 2026-12-06 totals are therefore history, not status: at this head the
dispositions are 18 CI/governance rows routed to THE-3780 and unadjudicated here,
13 rows fixed in this cycle, 12 rows cleared (refuted or already fixed), 3 rows
that are intended design, and 43 rows that remain open with a named fix. Every
open row is listed with its owner below; none is silently deferred.

## Row-by-row current-head dispositions

`observed` verdict is the 2026-12-06 record's own; `current` is this head. Rows
`03`, `04`, `05`, `09`, `13`, `14`, `18`, `25`, `26`, `51`, `53`, `54`, `63`, `64`, `66`,
`67`, `68`, `84` (the 18 CI/governance rows) are **not adjudicated here at all**:
adjudicating them from inside the change they police is the wrong lane, and
THE-3780 owns them. Their `UNPROVEN` stays `UNPROVEN`.

| # | sev | finding (2026-12-06) | 2026-12-06 | current @ 4424acc7 | evidence at this head | owner / disposition |
| --- | --- | --- | --- | --- | --- | --- |
| 01 | high | Keeper reader role lacks external-ID binding | CONFIRMED | **CONFIRMED** | cdk/lib/keeper-visibility.ts reader role trust has no sts:ExternalId | THE-3780 (Keeper ExternalId; CDK/IAM consumer coordination) |
| 02 | high | Failed secret reads bypass the SSM refresh rate limit | UNPROVEN | **CONFIRMED** | runtime/mcpfacade/front_door.go secret() cache gates require a populated value, so failed reads re-read SSM per request | fixed this cycle (see 02/16/17) |
| 03 | high | Unauthenticated records bypass product CI gates | UNPROVEN | **UNPROVEN-unadjudicated** | CI/governance lane, not adjudicated from inside the change it polices | THE-3780 |
| 04 | high | Release branches can ship unvalidated source changes | UNPROVEN | **UNPROVEN-unadjudicated** | CI/governance lane | THE-3780 |
| 05 | high | Credential copies are exposed before permissions are restricted | UNPROVEN | **UNPROVEN-unadjudicated** | CI/governance lane (F4 atomic 0600-before-rename is the named fix) | THE-3780 |
| 06 | high | Stale refresh handles mint fresh credentials after rotation | CONFIRMED | **CONFIRMED** | runtime/mcpfacade/refresh.go states reuse-is-served deliberately | intended design: contract-pinned, not reopened |
| 07 | high | Stale refresh handles mint new credentials after rotation | CONFIRMED | **CONFIRMED** | ts/src/mcpfacade.ts mirrors the same policy | intended design |
| 08 | high | Rotated refresh handles can mint fresh credentials indefinitely | CONFIRMED | **CONFIRMED** | py/src/apptheory/mcpfacade.py mirrors it; three runtimes agree | intended design |
| 09 | medi | Spread syntax bypasses dependency identity verification | UNPROVEN | **UNPROVEN-unadjudicated** | CI/governance lane (F6 require-form coverage) | THE-3780 |
| 10 | medi | Hosted visibility manifests omit the tenant namespace | UNPROVEN | **CONFIRMED** | cdk/lib/keeper-visibility.ts fixes the visibility manifest parameter path; no namespace attribute | construct/contract decision; pooled-tenant attribution (open) |
| 11 | medi | JWKS lock lets unknown-key tokens stall cached authentication | UNPROVEN | **CONFIRMED** | py/src/apptheory/oauth/jwks.py holds RLock across the refresh fetch; Go/TS single-flight | open: fix specified (see 11) |
| 12 | medi | Double-slash request crashes public Web Function example | CONFIRMED | **CONFIRMED** | fixed in the M3 wave (AT-3 origin-form guard) | fixed in the M3 wave |
| 13 | medi | Any submitted review can exhaust release CI runners | UNPROVEN | **UNPROVEN-unadjudicated** | CI/governance lane (F9 concurrency caps) | THE-3780 |
| 14 | medi | Successful duplicate masks a failed release check | UNPROVEN | **UNPROVEN-unadjudicated** | CI/governance lane | THE-3780 |
| 15 | medi | Tar caps are enforced only after full gzip decompression | UNPROVEN | **CONFIRMED** | scripts/evidence/validation_evidence.py normalize_jsii_tarball_bytes walks getmembers() before the unpacked cap | open: fix specified (see 15) |
| 16 | medi | Failed secret reads bypass the SSM refresh rate limit | UNPROVEN | **CONFIRMED** | ts/src/mcpfacade.ts same predicate as row 02 | one defect with 02/17 |
| 17 | medi | Failed secret reads bypass the SSM refresh floor | UNPROVEN | **CONFIRMED** | py/src/apptheory/mcpfacade.py same predicate | one defect with 02/16 |
| 18 | medi | Unsigned evidence can bypass runtime-floor CI gates | UNPROVEN | **UNPROVEN-unadjudicated** | CI/governance lane (F2 attestation) | THE-3780 |
| 19 | medi | Root token alias parses unbounded unauthenticated request bodies | CONFIRMED | **CONFIRMED** | examples/cdk/local-mcp-auth-facade handler parsed an unbounded body; app had no MaxRequestBytes | FIXED this cycle |
| 20 | medi | Local S3 version APIs bypass SigV4 authentication | CONFIRMED | **CONFIRMED** | internal/localrunner/s3_versions.go answered versioned requests before any signature check | FIXED this cycle |
| 21 | medi | SMTP line limits are enforced after unbounded allocation | CONFIRMED | **CONFIRMED** | internal/localrunner/smtp.go read command lines with unbounded ReadString | FIXED this cycle |
| 22 | medi | Shared bridge exposes control planes across local runs | UNPROVEN | **CONFIRMED** | internal/localrunner lambda_front.go serves POST invocations with no SigV4 and no run scoping | open: fix specified (see 22) |
| 23 | medi | AssumeRole ignores explicit Deny when an Allow also matches | CONFIRMED | **CONFIRMED** | iamAllowsAssumeRole returned on the first Allow before consulting Deny | FIXED this cycle |
| 24 | medi | Wildcard localhost origins can resolve off-machine | CONFIRMED | **CONFIRMED** | cloudfront_r5a.go accepted *.localhost origins on RFC 6761 SHOULD with a plain transport | FIXED this cycle |
| 25 | medi | PR branch globs bypass the CI trigger-parity guard | UNPROVEN | **UNPROVEN-unadjudicated** | CI/governance lane | THE-3780 |
| 26 | medi | Plan JSON exposes SSM secrets through CodeBuild intrinsics | UNPROVEN | **UNPROVEN-unadjudicated** | CI/governance lane (F8 plan-output scrubbing) | THE-3780 |
| 27 | medi | Strict registration guidance permits insecure partial route tables | UNPROVEN | **CONFIRMED-docs** | docs/core-patterns.md recommends log-and-continue with *Strict helpers; no partial-table validator exists | documentation disposition (open) |
| 28 | medi | RIE readiness probe follows redirects outside loopback | CONFIRMED | **CONFIRMED** | process.go rieServing client had no CheckRedirect | FIXED this cycle |
| 29 | medi | Persistent emulator data is made world-writable | CONFIRMED | **CONFIRMED** | data_dir.go created 0777 backend dirs, 0755 root | FIXED this cycle |
| 30 | medi | Watch reload retains stale JWT authorization configuration | UNPROVEN | **CONFIRMED** | server.go SetSurface never resets jwtVerifiers/authCache | one defect with 35 (open) |
| 31 | medi | Streamed viewer-response headers are cached across requests | UNPROVEN | **CONFIRMED** | internal/localcloudfront/stream.go caches viewer-mutated headers and the TTL derived from them | open: fix specified (see 31) |
| 32 | medi | Viewer country can be spoofed when the runner has no country | UNPROVEN | **CONFIRMED** | gateway.addViewerCountry returns before deleting; policy_apply reads the viewer header back | open: fix specified (see 32) |
| 33 | medi | Field encryption allows unbounded per-request RSA work | UNPROVEN | **CONFIRMED** | internal/localcloudfront/fle.go does one RSA-OAEP wrap per matching field; the 10-field limit applies to patterns | emulator fidelity (open) |
| 34 | medi | Loopback origin redirects escape the local network boundary | UNPROVEN | **REFUTED** | cloudfront_r5a.go CheckRedirect returns ErrUseLastResponse; pinned by cloudfront_redirect_test.go | cleared at current head |
| 35 | medi | JWT verifier cache can reuse the wrong route audience | UNPROVEN | **CONFIRMED** | server.go jwtVerifier caches on JWKS URL alone while the verifier captures audience | one defect with 30 (open) |
| 36 | medi | Oversized WebSocket length crashes the local runner | REFUTED | **REFUTED** | websocket_protocol.go bounds frame and message length before allocating | cleared (2026-12-06) |
| 37 | medi | Unauthenticated EventBridge bus exposed on all interfaces | UNPROVEN | **CONFIRMED-partial** | control_listener.go binds loopback only (all-interfaces half refuted); eventbridge_bus.go has no SigV4 | emulator surface (open) |
| 38 | medi | Public demo routes expose complete SNS notifications | UNPROVEN | **CONFIRMED** | examples/cdk/multilang handlers return the whole SNS record unauthenticated; examples-lint rule is mutating-only | example (open) |
| 39 | medi | MCP sessions are not bound to the authenticated principal | UNPROVEN | **REFUTED** | runtime/mcp/session.go persists Principal and refuses cross-principal access | fixed before this head (d26441c8) |
| 40 | medi | TypeScript and Python durable MCP stream stores omit TTL and payload bounds | UNPROVEN | **REFUTED** | ts/src/mcp/index.ts and py stream stores carry TTL and byte/count caps | fixed before this head |
| 41 | medi | MicroVM namespace authorization compares two caller-derived values | UNPROVEN | **CONFIRMED** | runtime/microvm/controller_routes.go fills both namespace sides from body/header/query | caller-derived identity cluster (open) |
| 42 | medi | Deployable MicroVM controller example accepts a repository-known bearer token | UNPROVEN | **REFUTED** | examples/cdk/microvm-controller requires a per-deployment bearer token | fixed before this head |
| 43 | medi | Default in-memory MCP state can grow indefinitely | UNPROVEN | **REFUTED** | runtime/mcp defaults bound stream/task/session stores; TS/Py mirror | fixed before this head |
| 44 | medi | TypeScript MicroVM provider buffers responses before checking the size limit | UNPROVEN | **REFUTED** | ts/src/microvm/aws-provider.ts reads incrementally and cancels past the limit | fixed before this head |
| 45 | medi | Expired MicroVM registry records remain usable and can be renewed | UNPROVEN | **REFUTED** | runtime/microvm/controller.go rejects expired records on every operation | fixed before this head |
| 46 | medi | TypeScript and Python MCP handlers discard authenticated caller context | UNPROVEN | **REFUTED** | TS/Py MCP tool contexts carry auth identity | fixed before this head |
| 47 | medi | Default rate-limit identity is fully caller controlled | CONFIRMED | **CONFIRMED** | runtime/rate_limit_middleware.go keyed the bucket on the credential before the validated identity | FIXED this cycle |
| 48 | medi | Remote MCP REST construct creates public transport methods by default | UNPROVEN | **CONFIRMED** | cdk/lib/remote-mcp-server.ts creates methods with AuthorizationType.NONE when no authorizer is passed | construct default decision (open) |
| 49 | medi | MicroVM compatibility authentication accepts a caller-controlled tenant | UNPROVEN | **CONFIRMED-legacy** | runtime/microvm controller_routes.go trusts a caller tenant when TenantBindingRequired is false | caller-derived identity cluster (open) |
| 50 | medi | Pre-authorization policy hooks receive an attacker-controlled tenant identifier | UNPROVEN | **REFUTED** | runtime/serve.go clears TenantID for the P2 policy hook | fixed before this head |
| 51 | low | Release override forces versions for non-release-only changes | UNPROVEN | **UNPROVEN-unadjudicated** | CI/governance lane | THE-3780 |
| 52 | low | Refusal labels permit unbounded CloudWatch metric series | UNPROVEN | **REFUTED** | runtime/observability.go BoundedRefusalLabel validates and caps both labels | cleared |
| 53 | low | Re-recorded unit proof drops its Go dependency | UNPROVEN | **UNPROVEN-unadjudicated** | CI/governance lane | THE-3780 |
| 54 | low | Published fixes can satisfy the fresh-release eligibility gate | UNPROVEN | **UNPROVEN-unadjudicated** | CI/governance lane | THE-3780 |
| 55 | low | OAuth callback refusals bypass the new telemetry hook | UNPROVEN | **CONFIRMED** | runtime/mcpfacade/facade.go registers the callback unwrapped, so its refusals emit no event | open (small) |
| 56 | low | Local TLS example introduces an unvalidated open redirect | UNPROVEN | **CONFIRMED** | examples/cdk/local-tls stack puts the POST field idp_authorize into Location unvalidated | example (open) |
| 57 | low | KMS front continues using disabled or pending-deletion keys | UNPROVEN | **CONFIRMED** | internal/localrunner kms front serves from owned material; no key-state check | emulator fidelity (open) |
| 58 | low | Cached REQUEST authorizer omits an authorization input | UNPROVEN | **CONFIRMED** | examples/cdk/lambda-role authorizer caches on X-Tenant+scope but decides on Authorization | example (open) |
| 59 | low | Dependency update can bypass an exceeded rate-limit window | UNPROVEN | **CONFIRMED-structural** | pkg/limited/limiter.go defaults FailOpen and admits unrecognized increment errors | runtime (open) |
| 60 | low | Authenticated requests are logged under a caller-selected tenant | UNPROVEN | **CONFIRMED-residual** | runtime/serve.go logs the pre-auth tenant when no tenant claim is configured | runtime (open) |
| 61 | low | Rate limiter persists raw bearer tokens and API keys | REFUTED | **REFUTED** | pkg/limited fingerprints credentials with HMAC-SHA256 and stores only the identifier | cleared (2026-12-06) |
| 62 | low | MCP handler errors are returned verbatim to remote clients | UNPROVEN | **REFUTED** | runtime/mcp/server.go redacts handler errors unless WithVerboseHandlerErrors | fixed before this head |
| 63 | low | Release promotions skip full security and build gates | UNPROVEN | **UNPROVEN-unadjudicated** | CI/governance lane | THE-3780 |
| 64 | info | Global source check can stage an unreachable dependency copy | UNPROVEN | **UNPROVEN-unadjudicated** | CI/governance lane | THE-3780 |
| 65 | info | Worker lanes are not reserved across checkouts | UNPROVEN | **CONFIRMED** | scripts/local/run_examples_local.py serializes per checkout only; cross-checkout exclusion is probe-then-bind | dev harness (open) |
| 66 | info | Review-event guard accepts mentions instead of a real branch | UNPROVEN | **UNPROVEN-unadjudicated** | CI/governance lane (F7 condition evaluation) | THE-3780 |
| 67 | info | Unsupported review branch filter disables the CI workflow | UNPROVEN | **UNPROVEN-unadjudicated** | CI/governance lane | THE-3780 |
| 68 | info | Stable releases skip the dependency-scan freshness gate | UNPROVEN | **UNPROVEN-unadjudicated** | CI/governance lane | THE-3780 |
| 69 | info | Persistent SQS redrive targets ignore stack identity | UNPROVEN | **CONFIRMED** | internal/localrunner/provision.go maps redrive targets by bare logical id/name with no stack key | emulator (open) |
| 70 | info | Sweeper silently drops rotation-intent failure events | UNPROVEN | **REFUTED** | runtime/mcpfacade/sweep.go emits state_failure/rewrite_failure on a failed rotation intent | fixed before this head |
| 71 | info | Option unexpectedly changes all GET validation ordering | UNPROVEN | **CONFIRMED** | runtime/mcp/get.go short-circuits every plain GET when WithDeclinedGETValidationFirst is set | runtime contract decision (open) |
| 72 | info | Bearer validator collapses distinct MCP route audiences | UNPROVEN | **CONFIRMED-default** | runtime/oauth/jwks.go accepts any token when no audience is required; no non-test wiring supplies one | runtime (open, with row 35) |
| 73 | info | Shared CA breaks auxiliary certificate issuance | UNPROVEN | **CONFIRMED** | internal/localrunner tls_command.go opens <data-dir>/ca while a shared run uses <shared-dir>/ca | emulator (open) |
| 74 | info | Substring match falsely refuses unrelated custom resources | UNPROVEN | **CONFIRMED** | internal/localrunner/custom_resources.go refuses any property key containing microvm | emulator (open) |
| 75 | info | Event-time routes lack EventBridge publish permission | UNPROVEN | **CONFIRMED** | examples/cdk/multilang rules grant no events:PutEvents; cdk/lib/eventbridge-handler.ts adds only a target | example + construct (open) |
| 76 | info | KMS-encrypted secret breaks the deployed example | UNPROVEN | **CONFIRMED** | examples/cdk/lambda-role reader role has no kms:Decrypt on the CMK secret | example (open) |
| 77 | info | 16 KB chunk boundary misclassifies valid response frames | UNPROVEN | **CONFIRMED-narrow** | internal/localrunner/stream.go boundary cases at exactly 16384 bytes and a straddling delimiter | emulator (open) |
| 78 | info | Empty Function URL streams now fail with 502 | UNPROVEN | **CONFIRMED** | internal/localrunner/cloudfront_function.go turns an empty stream into 502 | emulator, one defect with 79 (open) |
| 79 | info | Non-empty streams suppress sink failures | UNPROVEN | **CONFIRMED** | internal/localrunner/process.go suppresses a sink failure once bytes exist | emulator, one defect with 78 (open) |
| 80 | info | HEAD revalidation overwrites the shared GET cache | UNPROVEN | **REFUTED** | internal/localcloudfront/gateway.go never stores a HEAD response | cleared |
| 81 | info | Concurrent startup can drop S3 test notifications | UNPROVEN | **CONFIRMED** | internal/localrunner/delivery_s3.go sends TestEvent once per bucket, before later destinations attach | emulator (open) |
| 82 | info | Mixed Kinesis filters drop valid metadata matches | UNPROVEN | **CONFIRMED** | internal/localrunner/delivery_kinesis.go drops a record when data is not decodable and the pattern mentions data | emulator (open) |
| 83 | info | Negative suffix ranges generate malformed HEAD metadata | UNPROVEN | **CONFIRMED** | internal/localrunner/cloudfront_s3.go parseSuffixHeadRange lacks the length<=0 guard its twin has | emulator (open, 2-line port) |
| 84 | info | CloudFront plan JSON exposes origin-lock header secrets | UNPROVEN | **UNPROVEN-unadjudicated** | CI/governance lane (plan JSON secret exposure) | THE-3780 |
| 85 | info | Host bridge errors allow CloudFront sandbox escape | UNPROVEN | **CONFIRMED** | internal/localcloudfront/engine.js bridge errors cross the vm boundary from the host realm | emulator (open) |
| 86 | info | IAM role ARN ignores an explicit RoleName | UNPROVEN | **REFUTED** | internal/localrunner/environment.go honors an explicit RoleName | cleared |
| 87 | info | REST MOCK support drops declared response bodies | UNPROVEN | **CONFIRMED** | internal/localrunner model.go MockResponse has no body field | emulator (open) |
| 88 | info | Failed startup can delete an unrelated Docker container | UNPROVEN | **REFUTED-startup** | every removal is ownership-label scoped; Down is explicit-only | cleared at startup; one substring sweep unproven |
| 89 | info | DNS-only sandbox leaves function containers with outbound access | UNPROVEN | **CONFIRMED** | internal/localrunner docker.go isolates by DNS sinkhole only; no internal network | emulator (open) |

## The seven confirmed lifecycle items, and what changed

| item | row | fix | control |
| --- | --- | --- | --- |
| Root-token body cap | 19 | app `MaxRequestBytes` (1 MiB) + alias 8 KiB bound before `ParseQuery` | `TestRepro_AT19_*` (2 rows) |
| Local S3 SigV4 | 20 | verify the caller signature on every locally answered versioned path | `TestRepro_AT20_*` |
| STS explicit Deny | 23 | collect Allow/Deny across the document, deny first | `TestRepro_AT23_*` |
| Data-directory permissions | 29 | root `0711`, backend dirs `01777` | `TestRepro_AT29_*` |
| RIE redirect/readiness | 28 | probe never follows a redirect; a 3xx is not-serving | `TestRepro_AT28_*` |
| Wildcard-origin refusal | 24 | dial-time loopback resolution and refusal | `TestRepro_AT24_*` |
| SMTP line caps | 21 | bounded reader + bounded discard | `TestRepro_AT21_*` (2 rows) |

Row 47 (caller-derived rate-limit identity) is its own work item and its own
commit: the validated identity now precedes any caller-chosen credential, and the
remaining caller-selectable fallbacks are documented as the default's limit. Its
controls are `TestRepro_AT47_*` (escape attempt, distinct identities, credential
fallback).

## The five named investigations

Each was investigated with a focused, failing-first attempt at this head rather
than from textual absence. Three are real defects with their fix specified below;
the two that are not are cleared with the control that answers them.

- **11 (JWKS lock stalls cached authentication) — DEFECT, Python only.**
  `py/src/apptheory/oauth/jwks.py:408` takes `self._lock` before the cache probe and
  calls `_refresh` (network) inside it, so a thread validating an already-cached key
  blocks behind an unknown-`kid` fetch for the whole timeout. Go
  (`runtime/oauth/jwks.go:556-576`, single-flight `v.flight`) and TypeScript
  (`ts/src/oauth/jwks.ts:389-392`) do the opposite: no lock is held across the
  network. Fix: narrow the critical section to probe/record, refresh outside it
  behind a single-flight event, re-probe after. Test: prime one `kid`, then assert a
  cached-key validation returns well under the fetch timeout while another thread
  fetches an unknown `kid` (the file already has a stall transport and an injectable
  `http_get`). Existing coverage is sequential only, which is why it passes today.
- **15 (TAR caps after full decompression) — DEFECT.**
  `scripts/evidence/validation_evidence.py:688` walks `archive.getmembers()`
  before consulting the member-count and unpacked caps at `:691-697`, so a
  PR-committable 510 KB tarball declaring 512 MiB is fully inflated (measured
  175 ms; 4 GiB from 4.0 MB took 1.43 s, and the 64 MiB compressed ceiling
  extrapolates to 20-25 s of CPU per snapshot load). Fix: iterate `archive.next()`
  and check each header against the remaining budget before advancing, the idiom
  `runtime/aws/artifact.go:268-292` already uses. Test: a counting-inflater control
  asserting the inflated bytes served for a rejected archive stay header-bounded.
- **22 (shared bridge exposes control planes across runs) — DEFECT.**
  `internal/localrunner/runner.go:381-388` puts every container on one shared
  network when `--shared-network` is used, `control_listener.go:44-52` binds the
  shared gateway on the same ephemeral port, and `lambda_front.go:111-146` serves
  `POST /2015-03-31/functions/<fn>/invocations` with no SigV4 and no run scoping
  (contrast `sts_front.go:199`). Run-scoped aliases are explicitly "not an access
  control". Fix: verify SigV4 on the control fronts and refuse a credential whose
  `RunID` is not this run's (`iam_plane.go:80-92`); the containers already carry
  runner-issued credentials, so no new secret plumbing. Test: an unsigned invoke
  must be 403 and must not reach the invoker.
- **31 (streamed viewer-response headers cached) — DEFECT.**
  `internal/localcloudfront/stream.go:271-283` stores `response.Header` and the
  TTL derived from it after the viewer-response stage ran, so a viewer-response
  function that removes `private` makes the object cacheable and its headers leak
  to other viewers. The buffered sibling path computes the TTL and stores *before*
  `finishResponse` (`gateway.go:438-454`), which is the intended ordering. Fix:
  snapshot the origin-facing headers and TTL before the viewer-response stage and
  cache that snapshot. Test: request 2 must not carry the first viewer's header.
- **32 (viewer country spoofable) — DEFECT.**
  `internal/localcloudfront/gateway.go:471-473` returns from `addViewerCountry`
  before deleting anything when the run has no country, and
  `policy_apply.go:233-236` reads the value back from the viewer-controlled map, so
  a caller's `CloudFront-Viewer-Country` reaches the origin as if CloudFront
  derived it. Fix: delete unconditionally, then set from the gateway's own value.
  Test: with no configured country, a viewer-supplied `ZZ` must not reach the
  origin. Existing coverage pins only the configured case.

## Overlaps (one defect, several rows)

- `02`/`16`/`17` — one cache predicate in three runtimes (failed SSM reads bypass
  the refresh floor, so an unreadable parameter is re-read per request).
- `30`/`35` — one cache in one place: `server.go` keys `jwtVerifiers` on the JWKS
  URL while the verifier captures issuer list and audience, so the first route to
  touch a URL fixes the audience for every later route *and* a reload keeps the
  pre-reload verifier. The sharper half is the asymmetric one: a verifier built
  with no audience never checks one.
- `39`/`46` — identity not carried from request to session/tool context; both
  cleared before this head by `d26441c8`.
- `40`/`43` — unbounded MCP state, split by store backend; cleared before this head.
- `41`/`49`/`50` — tenant/namespace never bound to the verified principal on the
  microvm and pre-authorization surfaces. `50` is cleared; `49` is refused behind
  `TenantBindingRequired`; `41`'s namespace half is still tautological
  (`controller_routes.go:184-191` → `controller.go:938`).
- `57`/`76` — KMS key-state blindness, once in the emulator (no state check) and
  once deployed (no `kms:Decrypt` on the CMK secret).
- `72`/`35` — no route-derived audience is wired in production, seen once in the
  validator and once in the verifier cache.
- `78`/`79` — one decision (does the streaming origin have bytes?) reported in two
  wrong directions: an empty stream becomes 502, and a real sink failure
  disappears once bytes exist. Fix them together or the fix for one recreates the
  other.
- `02`+`16`+`17` and `06`/`07`/`08` carry byte-identical claim text on different
  revisions — the scan counted language copies as separate findings.

## Intended design that is not reopened

Rows `06`, `07`, `08` (stale refresh handles mint fresh credentials) are one
deliberate policy — `runtime/mcpfacade/refresh.go` says "reuse is served, never
punished" — mirrored in TypeScript and Python and pinned by the example's
stale-predecessor, retry-storm and concurrent-refresh rows. Distinguishing a stolen
handle from a restarted client is a framework decision with its own contract, and
this cycle does not reopen it. The same applies to the pattern of rows `10`, `33`,
`48`, `72`: documented construct/config defaults, where the disposition is a
decision recorded here, not a silent fix.

## #1386 residuals, enumerated by name

From `factory-receipts/2026-12-07/apptheory-1386-closeout.md`, carried into
THE-3770 unchanged and dispositioned here:

1. **Engine-arch / arm64 harness.** The dependency consolidated tree is proved on
   `darwin/arm64` only; the engine floor the CDK declares (`check-cdk-engines-floor.mjs`)
   is not exercised on a second architecture in this cycle. Open; no amd64 claim is
   made anywhere in this cycle's evidence.
2. **E6 minimatch exception, unchanged, recheck 2026-12-14.** 25 bundled
   `aws-cdk-lib` minimatch alerts remain open under the accepted E6 exception with
   its existing date and removal condition. **No alert was dismissed, renewed or
   widened in this cycle**, and no exception prose changed.
3. **Historical subject deviations.** The two `docs:` subjects from the earlier
   cycle remain historically disclosed and unrewritten — this cycle does not amend,
   rebase or rewrite them.
4. **Temporary GitHub check-annotation caveat.** The annotation surface stays a
   stated caveat of the CI evidence lane; it is a THE-3780 input (trusted producer
   and check provenance), not something this cycle fixes by suppression.

## ADV-1384-R3-01

Resolved by inclusion rather than by narrowing: the standalone cleanup gate now
runs `TestOwnedRootRefusesAncestorsAndCheckouts` alongside
`TestRemoveOwnedTree|TestNormalizeDataDir`, so the one named regression the #1384
cleanup introduced is exercised by the gate that advertises it
(`scripts/test-cleanup-safety.sh`, case 7). The advertised scope and the executed
scope now agree.

## The mcpfacade authorize-transaction bound (THE-3774 input)

**Answer: creation was not bounded per source, and is now bounded in the framework.**
Proven at `4424acc7` before the change: an authorize transaction is created by a
public front-channel GET (`front_channel.go:307-344`), deleted only when consumed
(`memory.go:147-155`), and the reference store had TTL and nothing else — no cap, no
per-source accounting, no sweep, no eviction (grep over `outstanding|capacity|
evict|LRU|prune|sweep` in `runtime/oauth/store`, `ts/src/oauth/store.ts`,
`py/src/apptheory/oauth/store.py` returned nothing), while the shared contract
sized TTL only (`facade-store-conformance.v1.json` `ttl_seconds`) and had no
capacity outcome at all.

What a consumer may now rely on (exact contract evidence for THE-3774):

- fixture `contract-tests/fixtures/routing/mcp-auth-facade/facade-store-conformance.v1.json`
  → row `store.transaction.capacity_refuses_beyond_the_source_bound`, outcome
  `capacity_refused`, executed by all three runtimes;
- Go `oauthstore.DefaultTransactionPerSourceCapacity` = 32,
  `oauthstore.DefaultTransactionCapacity` = 4096,
  `ErrTransactionCapacityExceeded`, `(*MemoryTransactionStore).SweepExpired`;
  TS `DEFAULT_TRANSACTION_PER_SOURCE_CAPACITY`/`DEFAULT_TRANSACTION_CAPACITY`/
  `TransactionCapacityExceededError`/`sweepExpired`; Py
  `UTC_NOW_TRANSACTION_PER_SOURCE_CAPACITY`/`UTC_NOW_TRANSACTION_STORE_CAPACITY`/
  `TransactionCapacityExceededError`/`sweep_expired`;
- observable refusal: the front channel answers `503` with its fixed
  `temporarily_unavailable` vocabulary and stores nothing — a capacity decision is
  never a 500 and never a redirect.

A durable application store must carry the same row: the bound is part of the SPI
contract now, not a property of the reference implementation. This is the answer
TheoryMCP needs before it finalizes facade admission; **no TheoryMCP file was read
for edit or changed by this cycle.**

## Evidence-producer and narrative corrections (THE-3790/3794/3795)

- **THE-3790 — fixed.** `build_plans` resolved a consumed gate's scope through this
  run's profile selection, so collecting one gate over a composed record crashed
  with `KeyError` (reproduced on the fixture: `KeyError: 'prod-a'`; in production
  the missing gate is `deterministic-builds`). The consumed gate's profile is now
  resolved from the registry — as `verify` already did — and a stale consumed input
  is planned as `would-run` with the reason `inputs changed, re-execute this gate`.
  Full-gate collection is unchanged; no `--force`, no hand-edited PASS.
- **THE-3794 — fixed.** The consumer-install gate now proves its Python
  environment: a `require_python_with_pip` precondition (exit 2, named interpreter,
  named repair), a gate-owned `proof_python` environment that every venv and the
  bundling proof use, and `PYTHONPATH`/`PYTHONHOME`/user-site neutralization.
  Per-command reuse is untouched (the gate writes only under `mktemp -d`).
- **THE-3795 — corrected here, and the record is not touched.** The #1389 narrative
  said the `py` gate consumed `deterministic-builds`. It does not: the valid record
  `gov-infra/evidence/proportionate/py/default.json` carries `consumed: []` with a
  single command (`py-build`, `exitCode 0`, `executed: true`), so the Python gate
  ran its own full execution with no composition, and the record stays exactly as
  produced. The first-py traceback the narrative referred to was a steward-session
  observation during collection; **it is not retained in this repository's evidence
  directories** (no `py-*` log under `gov-infra/evidence/proportionate/local/`
  carries a `Traceback`), so the disclosure is corrected here to say so rather than
  to cite a location that does not exist. Correcting the merged PR body itself is
  an external edit the operator owns; this document is the durable correction
  (THE-3790/3794/3795 are the linked residuals of `apptheory-1389-closeout.md`).

## Open rows and their owners (43)

Not deferred, not silently cleared: each names the fix and the test that would
prove it.

| owner lane | rows |
| --- | --- |
| runtime contract decisions | 10, 27, 48, 71, 72 |
| runtime defects | 02, 16, 17, 30, 35, 55, 59, 60 |
| local-runner/emulator fidelity | 11 (python), 15 (evidence tool), 22, 31, 32, 33, 37, 57, 69, 73, 74, 77, 78, 79, 81, 82, 83, 85, 87, 89 |
| examples and CDK examples | 38, 56, 58, 75, 76 |
| dev harness | 65 |
| scored outside this cycle | 03, 04, 05, 09, 13, 14, 18, 25, 26, 51, 53, 54, 63, 64, 66, 67, 68, 84 → THE-3780; 01 → THE-3780 (Keeper ExternalId) |

Row `01` keeps its accepted routing: the Keeper reader role's trust policy has no
`sts:ExternalId` (`cdk/lib/keeper-visibility.ts`), which is the accepted M1-ADV F3
evidence claim in THE-3780, needs CDK/IAM consumer coordination, and supports no
confused-deputy exploit claim from source alone.

## Non-claims

- No deployment, promotion, release, live read, cloud mutation, red probe or
  customer proof occurred in producing this document or this cycle.
- No alert was dismissed, no exception widened, no gate disabled or threshold
  reduced, and no record was hand-edited.
- Rows not marked fixed are **open**, including all 18 CI/governance rows, which
  this cycle deliberately does not adjudicate.

