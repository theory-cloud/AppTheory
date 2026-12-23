---
title: Protected Public API
description: The AppTheoryProtectedPublicApi construct — the one protected shape a public API behind CloudFront has, how a mixed-origin site composes in front of it, and where each language reads the shipped rule baseline.
---

# Protected Public API (`AppTheoryProtectedPublicApi`)

`AppTheoryProtectedPublicApi` is the AppTheory front for an API Gateway API that
the public reaches through CloudFront. It authors the whole shape — the API's
custom domain and its record, the distribution that dials it, the web ACL the
distribution carries — so a protected public API is assembled rather than
re-derived. The example to copy from is
`examples/cdk/protected-public-api-http/` (HTTP API) and
`examples/cdk/protected-public-api-rest/` (REST API).

## The three rules, as controls

The 2026-12-17 M2 lab deploy found three applications re-deriving the same shape
and each getting a different subset of it wrong. Each is a control, refused at
synthesis by name rather than at deploy time:

1. **WAFv2 has no regional association target for an API Gateway v2 HTTP API
   stage.** A `REST_API` gets a `REGIONAL`-scope ACL and its stage association; a
   `HTTP_API` gets neither, and no code path of the construct can produce one.
2. **A public API with its default endpoint disabled answers only its custom
   domain.** The construct sets `DisableExecuteApiEndpoint: true` on the API and
   makes the API's custom domain the CloudFront origin. A raw `execute-api` host
   is refused: it answers 404 on every route once the default endpoint is off.
3. **A CloudFront distribution takes a `CLOUDFRONT`-scope web ACL.** A regional
   ARN supplied as `props.edgeWebAclArn` is refused.

## The default-endpoint posture is the template property, proved once

`DisableExecuteApiEndpoint` is one CloudFormation property, and there are two
writes that set it:

- the **typed L1 property** (`cfnApi.disableExecuteApiEndpoint = true`), which
  `AppTheoryMcpServer` writes on the API it constructs; and
- a **raw property override** (`addPropertyOverride("DisableExecuteApiEndpoint",
  true)`), which this construct writes, because the API it protects was
  constructed — and its L1 built — before this construct ran.

Both writes reach the same template property. A proof that reads only the typed
field therefore proves a writing path rather than the posture: it refuses a
stack whose template is right and accepts one whose template is wrong (a typed
`true` undone by a later override). `AppTheoryMcpServer`'s attach-mode
`originReachability: DISABLED` proof, its owned-mode proofs and this construct's
own synthesis proof all read the property through one reader,
`cdk/lib/private/api-default-endpoint-posture.ts`, which resolves what the
emitted template will carry — CDK's own precedence, so an override wins over the
typed value and a deletion override deletes the property instead of falling back
to it. Nothing but the literal `true` satisfies any of them; a token does not.

The consequence for a consumer is the point of the construct: an application
composing `AppTheoryMcpServer` in attach mode with `AppTheoryProtectedPublicApi`
sets nothing of its own. The construct establishes the posture, the MCP server's
attach-mode proof recognises it, and a stack that re-opens the default endpoint
fails synthesis by name — the construct refuses it too, because its promise is a
property of the emitted template, not of the line that wrote it.

`cdk/test/mcp-origin-reachability.test.cjs` is the control on the TypeScript
surface, `cdk-go/apptheorycdk/protected_public_api_composition_test.go`
(`TestProtectedPublicApiComposesWithAnAttachedMcpServer`) on Go and
`cdk/test-python/protected_public_api_bindings_test.py` on Python: the
composition synthesises with no consumer setter, and the same composition with
the default endpoint reachable is still refused.

## The rate cap's evaluation window is stated, not inherited

The per-IP cap is a count per evaluation window, and the window is a property of
the **rate-based statement** — `EvaluationWindowSec` — not of the web ACL. Left
unset the statement takes the WAFv2 default, 300 seconds, which happens to be
the window `JourneyBudget().windowSeconds` publishes; the construct therefore
states it explicitly, on every rate-based statement it authors (the baseline's
`RateLimitPerIp` and any rate-based `props.ruleAdditions`), from the journey
budget itself. A reader of the template sees the window the cap was sized to, and
a change of the AWS default cannot silently re-read the budget.

The contract fixtures carry it as
`rate_evaluation_window_sec_by_scope`, read in all three surfaces.

## The shape it builds: one origin, on purpose

The distribution the construct builds has **one origin**: the API custom domain
it created (`originDomainName`), behind the default cache behavior, with a
`CLOUDFRONT`-scope web ACL from the shipped M2 baseline. That is the protected
API's own front, and it is deliberately not a general CloudFront distribution
builder.

The reason is that a second origin list would be a second way to configure
CloudFront: every origin kind, path pattern, cache policy, method set and
response headers policy the construct accepted would be CloudFront
configuration AppTheory re-validates, re-documents and keeps honest in the local
runner's property inventory — a parallel path for a surface CDK already owns,
and one that adds no protected-shape guarantee. What the construct encodes is
the three rules above; those bind the *API's* entry point, and they bind it
whether or not another distribution stands in front of a site.

## How a mixed-origin site composes

An application whose public site is mixed-origin — an SSR Lambda origin, a
static assets bucket, and API paths — keeps its own site distribution (that is
the site-delivery layer's job, and for SSR/SSG/ISR it is FaceTheory's) and uses
the construct for the API's entry point. The composition is by the one name the
construct owns:

- **The API's entry point is the construct's distribution.** The API answers only
  its custom domain (`props.originDomainName`, read back as
  `originDomainName`), with `DisableExecuteApiEndpoint: true`, behind the
  distribution that carries the `CLOUDFRONT`-scope ACL. Nothing outside the
  construct re-declares that domain, its certificate, its mapping or its record.
- **The site distribution's API behaviors target that same name.** A cache
  behavior on the site distribution whose origin is the construct's
  `originDomainName` reaches the API through the protected edge — the deployed
  posture, where CloudFront dials the API's custom domain rather than a regional
  `execute-api` name (API Gateway resolves the mapping by `Host`, and CloudFront
  validates the certificate against the name it dials).
- **The site distribution carries its own `CLOUDFRONT`-scope ACL** from the same
  shipped baseline (`AppTheoryProtectedPublicApi.baselineRules()`), and its own
  alias certificate. Rule 3 applies to it exactly as it applies to the
  construct's distribution: a distribution that carries a regional ARN is
  wrong on either edge. The two edges' rule sets are additive, and the API's own
  edge is the one no client can bypass: the API custom domain answers the
  internet through the construct's distribution and its ACL.
- **One API, one protected front.** Two construct instances for one API would
  author two custom domains for the same API and two ACLs for the same edge;
  a site that needs a second public name adds a behavior to the site
  distribution, not a second construct.

`cdk/test/protected-public-api-composition.test.cjs` and
`cdk-go/apptheorycdk/protected_public_api_composition_test.go` are the controls:
each synthesizes a site distribution whose API behavior targets the construct's
`originDomainName` and asserts the composed template — the API's default endpoint
off, one API custom domain, the API origin never an `execute-api` host, a
`CLOUDFRONT`-scope ACL on both distributions, and no `REGIONAL`-scope ACL and no
web ACL association on an HTTP API.

## Reading the shipped baseline in each language

The baseline is a specification, not a knob: additions append after it through
`props.ruleAdditions` (priority 5 and above — the shipped rules occupy 0 to 4),
and nothing renames, re-prioritises, replaces or removes it. A consumer that
sizes its own cap reads the figures from the construct rather than restating
them:

| Surface | Baseline | Legitimate-journey budget |
| --- | --- | --- |
| TypeScript | `AppTheoryProtectedPublicApi.baselineRules()` | `AppTheoryProtectedPublicApi.journeyBudget()` |
| Go (jsii binding) | `apptheorycdk.AppTheoryProtectedPublicApi_BaselineRules()` | `apptheorycdk.AppTheoryProtectedPublicApi_JourneyBudget()` |
| Python (jsii binding) | `AppTheoryProtectedPublicApi.baseline_rules()` | `AppTheoryProtectedPublicApi.journey_budget()` |

jsii spells a TypeScript static as a **package-level function** in Go, so there
is no `BaselineRules()` method on the Go struct: the Go spelling is the
underscore form above. Both statics return fresh copies, so editing what they
return changes nothing the construct ships.

`cdk-go/apptheorycdk/protected_public_api_synth_test.go`
(`TestProtectedPublicApiBaselineIsReadableFromGo`) reads the five baseline rules
and the budget from Go — the per-IP cap, its 300-second window and the stage
throttling figures the M2 record pairs with it — and
`examples/cdk/protected-public-api-http/go/stack_test.go` reads the same cap
where a consumer's own rule addition is chosen.

## Running it in a local lane

The local runner serves a distribution that carries a web ACL. WAF is not
emulated: every request passes, and the lane says so in its plan
(`not emulated: distribution: WebACLId …`), in `session describe`
(`security.webAcl`, `emulated: false`) and in the run evidence — see
[the local runner's CloudFront distributions](/examples/local-runner/#cloudfront-distributions).
So the protected origin path is a real request path in a lane, and a passing
request there is never read as a WAF decision.
