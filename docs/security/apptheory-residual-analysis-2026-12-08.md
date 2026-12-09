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

That last sentence describes the baseline, not the branch:
**§"Cycle close" is the authority for a row's status at this branch's head**, and
it supersedes every `open` label in the table below. Read the table as the
`4424acc7` snapshot it is, then read the closing ledger for what happened.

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

## Cycle close: the disposition of every row at the final head

The baseline table above is the `4424acc7` column and is left exactly as written.
This section is the cycle's closing ledger, and it supersedes every `open` label
in it: each row is either fixed at the branch head with a failing-first `repro_*`
row plus an authorized-success control, or it carries a measured disposition with
the observation that justifies it. No row is closed by renaming it into a
construct, example, emulator or contract default, no gate was disabled, no
threshold reduced, and no fixture was relaxed to reach a verdict. Rows `03`,
`04`, `05`, `09`, `13`, `14`, `18`, `25`, `26`, `51`, `53`, `54`, `63`, `64`,
`66`, `67`, `68`, `84` and `01` stay with THE-3780 exactly as the baseline says;
this cycle does not adjudicate them.

### Fixed, with the failing-first row and its control

Every entry was run against the pre-fix tree and failed for the stated reason
before the change landed; the control names the behaviour the fix had to keep.

| # | defect as recorded | fix | failing-first repro | authorized-success control |
| --- | --- | --- | --- | --- |
| 02 | a failed front-door secret read re-read SSM per request, ignoring the refresh floor | `ca523c6cf` | `TestRepro_AT02FailedSecretReadHonoursRefreshBound` | rejected values stay bounded: `TestRepro_AT02FailedSecretReadKeepsInvalidValuesBounded` |
| 16 | the same defect in the TypeScript facade | `ca523c6cf` | `ts/test/mcpfacade-front-door.test.mjs` failed-read case | a served secret is still read once (same file, served-path assertions) |
| 17 | the same defect in the Python facade | `ca523c6cf` | `test_repro_at02_failed_secret_read_honours_the_refresh_floor` | `test_repro_at02_invalid_secret_values_are_bounded_by_the_refresh_floor` |
| 10 | the hosted visibility manifest carried no tenant/namespace attribution | `654b2d8bb` | `cdk/test/keeper-visibility-manifest-attribution.test.cjs` — *repro row 10* | *control row 10*: the platform manifest keeps its platform attribution |
| 11 | the Python JWKS cache lock was held across the network refresh | `96c0cd365` | `test_repro_at11_a_cached_key_validates_while_an_unknown_kid_fetch_is_open`, `test_repro_at11_a_second_unknown_kid_joins_the_in_flight_fetch` | the three concurrency pins in `test_concurrency_isolation.py` still hold |
| 15 | the TAR walk inflated before it charged its budgets | `f3b67e228` | `test_a_declared_huge_unpacked_size_is_refused_before_inflation`, `test_member_count_budget_is_a_header_fact` | `test_a_legitimate_pack_projects_the_same_bytes` |
| 22 | the shared local control fronts accepted unsigned or foreign-run invocations | `961aff234` | `TestRepro_AT22UnsignedInvocationIsForbiddenAndNeverReachesTheInvoker`, `TestRepro_AT22AnotherRunsCredentialCannotInvoke` | `TestControl_AT22_TheRunsOwnStaticCredentialInvokes` |
| 27 | strict registration guidance described a partial route table inaccurately | `d79702e29` | `TestRepro_AT27RefusedRouteLeavesADocumentedPartialTable` | `TestControl_AT27CompleteRouteTableStillServes` |
| 30 | a watch reload left caches derived from the old surface deciding requests | `ecb704b75` | `TestRepro_AT30SetSurfaceInvalidatesDerivedCaches` | the same row admits a token minted for the reloaded audience, so the reload did not simply break authorization |
| 31 | a streamed viewer response was cached under the viewer-mutated headers, and a `private` origin response could be stored | `cb24c6ba0` | `TestRepro_AT31StreamedCacheUsesTheOriginFacingSnapshot` (a `private` origin response is never stored) | `TestRepro_AT31StreamedCacheStoresOriginHeaders`: a cacheable streamed object is still stored, with the origin's headers and the origin's TTL |
| 32 | the viewer country was set without first deleting a caller-supplied value | `cb24c6ba0` | `TestRepro_AT32ViewerCountryIsNeverTheViewersValue` — the no-configured-country case, where a spoofed `ZZ` never reaches the origin | the same table's `configured country wins` case: the gateway's own value still reaches the origin |
| 33 | field encryption was bounded by pattern count, not by RSA work per request | `cb24c6ba0` | `TestRepro_AT33FieldEncryptionIsBoundedPerRequest` — an eleventh matching field is refused before any further wrap, and the refusal names the ceiling | the same row encrypts exactly ten matching fields |
| 35 | the JWT verifier cache key named only the route's JWKS endpoint | `ecb704b75` | `TestRepro_AT35JWTVerifierCacheKeysTheWholeConfiguration` — a different issuer/audience set never shares a verifier | an identical configuration still reuses its verifier, which is what the cache exists for |
| 37 | the local EventBridge control bus accepted unsigned and foreign-run calls | `961aff234`, `ac23f1ffc`, `bc74bb3d2` | `TestRepro_AT37UnsignedPutEventsIsForbiddenAndDispatchesNothing`, `TestRepro_AT37AnotherRunsCredentialCannotPublish` | `TestControl_AT37_APutEventsSignedNowIsAcceptedUnderAVirtualRunClock` |
| 38 | the public SNS demo route exposed the complete notification it received | `8cedd98e0`, `2d9a58e9d` | `TestBuildApp_SNSReceiptRedactsTheNotification` (Go), the *Residual row 38* block in `examples/cdk/multilang/handlers/ts/handler.test.mjs`, `sns_redacted_fields` in the Python handler | the harness still delivers and verifies a real notification (`run_examples_local.py` receipt rows) |
| 41 | the MicroVM namespace came from the caller, not the verified principal | `dc03b3d4c` | `TestRepro_AT41CallerSuppliedNamespaceIsNotAuthoritative`, `TestRepro_AT41InvokeNamespaceIsNotAuthoritative`, `test_repro_AT41_*`, `repro_AT41 *` (TS) | `TestControl_AT41_AT49VerifiedPrincipalReachesControllerRoutes` / `test_control_AT41_AT49_*` / `control_AT41_AT49 …` |
| 48 | the remote MCP REST construct could synthesize an unauthenticated transport | `8cedd98e0` | `cdk/test/remote-mcp-transport-authorizer-posture.test.cjs` — *repro row 48* (two rows) | *control row 48*: a real authorizer still wires as before; the explicit public choice still synthesizes `NONE` |
| 49 | the legacy caller tenant still reached controller routes | `dc03b3d4c` | `TestRepro_AT49LegacyCallerTenantIsRefused`, `TestRepro_AT49LegacyCallerTenantInvokeIsRefused`, `test_repro_AT49_*`, `repro_AT49 *` (TS) | `TestControl_AT41_AT49VerifiedPrincipalReachesControllerRoutes` |
| 55 | a refused upstream OAuth callback emitted nothing observable | `7f54da931` | `TestRepro_AT55CallbackRefusalsEmitTheBoundedEvent`, `test_repro_at55_a_callback_refusal_emits_one_bounded_event`, TS `mcpfacade.test.mjs` | `TestRepro_AT55ServedCallbackEmitsNoRefusal`, `test_repro_at55_a_served_callback_emits_nothing` |
| 56 | the local TLS authorize redirect answered 303 with a caller-supplied `idp_authorize` Location | `8cedd98e0`, `a98b206dc` | `scripts/verify-cdk-example-assertions.mjs` — *Row 56* block, which evaluates the template's inline issuer code the way the Node.js runtime does | the same block asserts that a validated target still redirects |
| 57 | the KMS paths accepted disabled and pending-deletion keys | `2334133bf` | `TestRepro_AT57_DisabledAndPendingDeletionKeysAreRefused` | `TestControl_AT57_EnabledKeyStillEncryptsAndDecrypts`, `TestControl_AT57_RefusalNeverReturnsCiphertext` |
| 58 | the cached REQUEST authorizer key omitted the Authorization input | `8cedd98e0`, `a98b206dc` | `scripts/verify-cdk-example-assertions.mjs` — the REQUEST authorizer `IdentitySource` assertion | the same assertion requires every other input the authorizer reads |
| 59 | the limiter admitted on an unrecognized storage failure | `98089ecdc` | `TestRepro_AT59TheDefaultRefusesAndUnrecognizedErrorsNeverAdmit`, `test_repro_at59_the_default_fails_closed_and_only_a_throttled_failure_admits`, `contract-tests/fixtures/routing/limiter/multi-window-cancellation.v1.json` v7, TS runner | `TestRepro_AT59AThrottledTableStillAdmitsWhenOptedIn` |
| 60 | an authenticated request was logged under a caller-selected tenant | `449f39067` | `TestRepro_AT60AuthenticatedLogUsesOnlyTheVerifiedTenant` | an unauthenticated request still logs its documented fields |
| 65 | worker lanes bound a run to a slot by probe-then-bind | `7218cd71d` | `test_repro_AT65_two_runs_never_share_a_project_key`, `test_repro_AT65_a_live_foreign_claim_keeps_its_slot_when_the_ports_are_free` | `test_control_AT65_a_serial_run_reclaims_this_checkouts_own_slot`, `test_control_AT65_a_stale_claim_is_reclaimed_and_a_foreign_run_keeps_working`, `test_control_AT65_another_process_cannot_take_a_claimed_slot` |
| 69 | the SQS redrive plan key omitted stack identity | `2334133bf` | `TestRepro_AT69_RedriveTargetsAreStackScoped` | `TestControl_AT69_SingleStackRedriveStillPlans`, `TestControl_AT69_RedriveTargetInAnotherStackIsRefused` |
| 71 | `WithDeclinedGETValidationFirst` reordered every GET, not only the declined one | `a27d3c399` | `TestRepro_AT71TheOptionAffectsOnlyTheDeclinedGET` | the same row asserts every other GET ordering is untouched |
| 72 | a no-audience wiring could collapse distinct audiences | `d94b97375` | `TestRepro_AT72JWKSValidatorRequiresAnAudienceDecision`, `test_repro_at72_a_validator_requires_an_audience_decision` | an explicit audience decision still validates (`runtime/oauth/jwks_test.go`, `test_oauth_jwks.py`) |
| 73 | the shared CA path could name another run's directory | `5835bb834`, `2334133bf` | `TestRepro_AT73_TheCACommandCannotReplaceAnotherRunsCA`, `TestRepro_AT73_TLSCommandsAcceptTheRunsSharedDirectory`, `TestRepro_AT73_AuxiliaryLeafUsesTheRunsSharedCA` | `TestControl_AT73_ExplicitSharedDirectoryIsTheRunsCA`, `TestControl_AT73_DataDirWithoutASharedCAKeepsTodaysLocation` |
| 74 | custom-resource refusal matched arbitrary key substrings | `2334133bf` | `TestRepro_AT74_SubstringPropertyKeysAreNotRefused` | `TestControl_AT74_ReferencesToRefusedTypesStillRefuse`, `TestControl_AT74_TheConstructsInlineImagePropertyIsStillRefused` |
| 75 | event-time rules widened `events:PutEvents` beyond the required resource | `8cedd98e0` | `cdk/test/eventbridge-putevents-grant.test.cjs` — *repro row 75* (two rows) | *control row 75*: the schedule-only handler grants the same exact pair; an explicit opt-out synthesizes no grant |
| 76 | the documented secret read failed because the reader role held no decrypt grant (and any grant it did hold had to be exact) | `8cedd98e0`, `a98b206dc` | `scripts/verify-cdk-example-assertions.mjs` — *Row 76* block: exactly one `kms:Decrypt` on exactly this key | the same block asserts the function is the one that reads the secret |
| 77 | the 16 KB chunk boundary misclassified valid frames | `2334133bf` | `TestRepro_AT77_DelimiterStraddlingThe16KBBoundaryFrames`, `TestRepro_AT77_Exactly16KBWithoutADelimiterIsStillUndecided` | `TestControl_AT77_APlainStreamIsStillRaw`, `TestControl_AT77_ShortPreludeIsStillFramed`, `TestControl_AT77_DelimiterAfterTheFirst16KBIsStillRaw` |
| 78 | an empty Function URL stream became a 502 | `2334133bf` | `TestRepro_AT78_AnEmptyFunctionURLStreamIsNotAnError` | `TestControl_AT78_49_ADecodableStreamIsStillDelivered` |
| 79 | a sink failure was suppressed once bytes had been written | `2334133bf` | `TestRepro_AT79_ASinkFailureAfterBytesIsReported` | `TestControl_AT78_49_ASinkThatAcceptsEveryByteStillSucceeds` |
| 81 | only the first S3 destination received its `TestEvent` | `2334133bf` | `TestRepro_AT81_ALaterDestinationReceivesItsTestEvent` | `TestControl_AT81_OneDestinationsTestEventIsNotDuplicated` |
| 82 | mixed Kinesis filters dropped metadata matches on undecodable data | `2334133bf` | `TestRepro_AT82_MixedFiltersKeepMetadataMatches` | `TestControl_AT82_DecodableMixedFiltersStillMatch` |
| 83 | a negative or zero suffix range produced malformed HEAD metadata | `2334133bf` | `TestRepro_AT83_NegativeSuffixRangeIsUnsatisfiable` | `TestControl_AT83_ValidSuffixRangeStillAnswers206` |
| 85 | host bridge errors crossed the VM/host realm boundary | `cb24c6ba0` | `TestRepro_AT85BridgeErrorsCannotCrossTheRealmBoundary` | `TestRepro_AT85BridgeStillServesDocumentedOperations` |
| 87 | a REST `MOCK` integration dropped its declared response body | `2334133bf` | `TestRepro_AT87_TheTransportServesTheDeclaredMockBody` | `TestRepro_AT87_MockBodySurvivesDerivation`, `TestControl_AT87_CorsPreflightStaysBodylessAndMultipleTemplatesAreDeterministic` |

### Row 88: the sweep is by ownership key, not by substring

Row 88 is the one row whose baseline disposition carried its own caveat — "cleared
at startup; one substring sweep unproven" — and the caveat is now answered rather
than inherited. `run_down` no longer sweeps names by substring at all:
`owned_projects` enumerates the recorded lease, every claim this checkout left
behind and every legacy slot name this checkout could have used, and every name it
yields is passed through `require_owned_project`, which admits a project only when
it starts with this checkout's own key. A name that does not match belongs to
another checkout and is never addressed, so "failed startup deleted an unrelated
container" has nothing left to act on. The proofs are the teardown rows already
listed above — `test_repro_ATNI4_teardown_never_addresses_a_foreign_daemon_project`,
`…_refuses_another_checkouts_project`, `…_refuses_a_live_producer`,
`…_stops_every_owned_project_not_only_the_recorded_lease`,
`…_stops_a_project_no_lease_or_claim_names` — plus the live teardown this recovery
ran, which stopped the nine projects this checkout owned (`…-44364ba55e-s2`,
`…-c5297a9252-s2`, `-s0` … `-s6`) and left `at-pub` and `tt-ddb-arm64` running.

### Measured dispositions

Three rows do not become "fixed" by a code change, and saying otherwise would be
the rename the mandate forbids. Each carries the observation instead.

- **Row 89 — measured limit, not fixed.** The sandbox DNS sinkhole is replaced by
  the run network, and the row asks for a network that denies *egress*. Measured
  on this host with Colima: `--internal` denies egress (external fetch fails) but
  also removes the default route, so `host.docker.internal` becomes unreachable
  (HTTP 000) and no ports publish, which breaks every provided-runtime row; and
  `enable_ip_masquerade=false` blocks the host gateway the same way. The run
  network is therefore routable and the egress limitation is pinned as a limit by
  `TestLimit_AT89_TheSandboxNetworkCannotDenyEgressByIsolation` with
  `TestControl_AT89_ContainersShareTheRunNetwork` as its positive control, and
  documented in `docs/reference/local-runner-configuration.md`. Closing it needs a
  container runtime that can publish ports onto an internal-only network.
- **Row 27 — documented contract, enforcement kept.** The strict-registration
  path refuses the first unknown route and leaves the routes registered before it
  serving; that partial-table behaviour is what `runtime/mcpfacade` pins, so making
  registration all-or-nothing would contradict the contract rather than fix a
  defect. `d79702e29` makes the guidance say what the code does, and
  `TestRepro_AT27RefusedRouteLeavesADocumentedPartialTable` plus
  `TestControl_AT27CompleteRouteTableStillServes` pin both halves.
- **Row 15's second half — a pack is input, not truth.** The TAR budgets are now
  charged from member headers before inflation, and the same change refuses a
  committed pack whose members disagree with the tracked tree by name, so a
  pull-request-committable pack can no longer project unverified content
  (`test_a_replaced_pack_is_refused_by_name`,
  `test_a_pack_smuggling_an_untracked_member_is_refused_by_name`,
  `test_the_committed_pack_validates_against_its_own_tree`).

### Newly discovered this cycle, and closed with it

| issue | fix | repro |
| --- | --- | --- |
| `EXIT_BLOCKED` was recorded as `FAIL`, so the registry's distinction was unobservable | `f3b67e228` | `test_a_blocked_gate_records_blocked_and_exits_two` (+ fail/pass/both-directions rows) |
| a PR-committable `jsii-tarball` projection was trusted input | `f3b67e228` | `test_a_pack_smuggling_an_untracked_member_is_refused_by_name`, hostile-member fixture rows |
| a consumed gate's profile was resolved from the current selection, not its own record | `f3b67e228` | `test_a_dependency_proof_under_its_own_profile_is_honored`, `test_a_matching_selection_still_plans_as_expected` |
| `--down` stopped only the slot the current lease named, and the harness could bind a slot by probe-then-bind | `7218cd71d`, `5015a7bf` | `test_repro_ATNI4_teardown_stops_every_owned_project_not_only_the_recorded_lease`, `…_refuses_a_live_producer`, `…_refuses_another_checkouts_project`, `test_repro_AT65_*`, and — for the project a killed run leaves with no lease and no claim — `test_repro_ATNI4_teardown_stops_a_project_no_lease_or_claim_names` with `…_never_addresses_a_foreign_daemon_project` as its refusal control |
| the gate had no Docker-architecture preflight, so a wrong-arch host produced ~85 unrelated row failures | `f3b67e228` | `test_an_amd64_daemon_is_refused_once_before_any_example_runs`, `test_the_refusal_reaches_preflight_before_docker_work`, `test_the_probe_is_read_only_and_never_mutates_the_docker_context` |
| the local Lambda control front served only `POST /2015-03-31/functions/<fn>/invocations`, so the documented read half of the same resource was a 405 and every CDK provider-framework custom resource timed out in `waitUntilFunctionActiveV2` (measured: 7 `local-resources` rows at 84-326 s each, `observedResponses: {"405: …": 10}`, run exit 1) | recovery commit `fix(localrunner): serve the control front's documented read half` | `TestRepro_ATNI6_AnUnsignedConfigurationReadIsForbidden`, `TestRepro_ATNI6_AnotherRunsCredentialCannotReadConfiguration`, `TestRepro_ATNI6_TheProviderReadinessWaiterSeesAnActiveFunction` — all four fail with the pre-fix dispatcher (`405 … want 403`/`want 200`) — with `TestControl_ATNI6_AnUnknownFunctionIsStillNotFound` and `TestControl_ATNI6_TheInvocationHalfStillAnswers` (which also pins the method refusal naming both shapes) as the controls; `w3m1_validation_forms_test.go` and `resource_types_test.go` updated in the same change because they pinned the old 405 |
| the shared SigV4 verifier single-escaped the canonical URI, so no request whose path segment was URI-encoded could authenticate: every ARN-named `Invoke` and every `GetFunction`/`GetFunctionConfiguration` was a `403 InvalidSignatureException` (measured on the live row: `WARN @smithy/util-waiter … 403 status code encountered during waiter polling`, then a timeout) | same recovery commit (`sigV4CanonicalURI` now applies SigV4's documented path escaping; S3 keeps its own verifier and its own rule) | `TestRepro_ATNI6_TheProviderReadinessWaiterSeesAnActiveFunction` carries the ARN shape the SDK actually sends (`arn%3A…`), and it fails pre-fix with `403 … does not match the credential`; computed-signature proof: only the double-escaped canonical URI reproduces the signed value (`raw-%3A` and `decoded-colon` do not); `TestControl_ATNI6_TheInvocationHalfStillAnswers` and the row-22/37/57 suites keep every plain-name path verifying unchanged |
| the committed `jsii-tarball` recorded one of its members with mode `0600`, so the pack could only ever be reproduced by the working tree that generated it: `verify-cdk-go-drift.sh` reported `cdk-go bindings are stale` on a checkout that had changed nothing | `1fefb384f` (regenerated with `./scripts/update-cdk-generated.sh` from a tree whose modes are the index's) | the pack's own members are now an input again (the `f3b67e228` comparison runs on every record), and the regeneration was checked three ways before it was committed — `diff -r` over both extractions empty, `tar -tzf` member lists identical, `tar -tvzf` differing only in that one member's mode (`-rw-------` → `-rw-r--r--`), which is the whole 6-byte size change; `scripts/verify-cdk-go-drift.sh` then passed at that head |
| a facade row's seam credential was passed as two argv elements (`--admin-token`, value), and `secrets.token_urlsafe` includes `-` in its alphabet, so a credential that began with one was read by argparse as an option: the row failed with `argument --admin-token: expected one argument` and exit 2 before it reached the app (measured: `stale-predecessor.py` FAIL at `[105/111]`, `counts: 155 passed, 1 failed`) | `fix(local): pass a facade row's seam credential as one argv element` (`--admin-token=<value>`; `replay_lib.build_parser` exposed so the value can be read back) | `test_repro_ATNI7_a_dash_leading_credential_is_read_as_a_value`, and its failing-first half `test_repro_ATNI7_the_two_element_form_is_what_fails` (the old two-element argv is parsed and must raise `SystemExit(2)`); controls: `test_control_ATNI7_an_ordinary_credential_is_unchanged`, `test_control_ATNI7_every_facade_row_reads_its_credential` (all eight rows); in situ, `run_examples_local.py --only mcp-facade-stale-predecessor` passed in 40.6 s |

### Host toolchain conditions observed while closing this cycle

These are properties of the session host, not of the tree, and none of them is a
row. They are recorded because each one produces a *misleading* gate verdict if
it is not named, and CI (a clean runner) is the authoritative environment.

- **`python3` on `PATH` is 3.9.6** (macOS system Python). `make test`'s
  `verify-version-alignment.sh` needs `tomllib` (3.11+) and `mapfile` (bash 4+),
  so it fails on this host for reasons that have nothing to do with the tree. The
  repository's own pinned runtime is `gov-infra/.tools/py-runtime/bin/python3`
  (3.14.7, no ambient `apptheory`); every gate recorded here was re-run with that
  interpreter first on `PATH` and GNU bash 5.
- **The 3.9.6 interpreter writes `__pycache__/nested/…` entries into the trees it
  imports from** (macOS relocates the byte-code cache under
  `~/Library/Caches/com.apple.python/…`). Those entries are importable
  namespace-package directories, so they poison two unrelated gates: the
  `examples-local` byte-code allow-list rows fail, and `pip install --editable py`
  fails with `package directory 'src/apptheory/nested' does not exist`. One
  earlier gate record in this cycle failed for exactly this reason
  (`unit`, exit 1, 19:42Z); it was re-collected clean and the residue is not
  tracked.
- **`apptheory` is importable from a repo-local tool venv**
  (`gov-infra/.tools/py`, a stale editable 7.4.0 pointing at `py/src`). While
  `python3` resolves into that venv, the four `examples-local` rows that assert
  "no ambient AppTheory install" fail their own precondition. They are correct to
  fail: the proof they carry is that the documented launch command serves without
  an install, and an interpreter that already imports AppTheory cannot carry it.
  The gate passes with the pinned runtime, which is what was recorded.
- **The active Docker context is an `x86_64` Colima profile**, so the new
  architecture preflight refuses in one actionable line instead of producing ~85
  unrelated row failures. An `aarch64` daemon is reachable on the same host at
  `~/.colima/default/docker.sock`; it was selected per process with `DOCKER_HOST`
  for the harness run below and **no Docker context was created, switched or
  removed by this cycle.**

## Non-claims

- No deployment, promotion, release, live read, cloud mutation, red probe or
  customer proof occurred in producing this document or this cycle.
- No alert was dismissed, no exception widened, no gate disabled or threshold
  reduced, and no record was hand-edited.
- Rows `03`, `04`, `05`, `09`, `13`, `14`, `18`, `25`, `26`, `51`, `53`, `54`,
  `63`, `64`, `66`, `67`, `68`, `84` (and `01`, the Keeper ExternalId row) stay
  with THE-3780: this cycle does not adjudicate them, exactly as the baseline
  says. Every other row that the baseline called open is closed in §"Cycle
  close" by a landed fix with a failing-first repro and a positive control, or by
  a measured disposition that names what would close it.

