# Protected Public REST API Example

This example demonstrates `AppTheoryProtectedPublicApi` in front of an API
Gateway v1 REST API: the same protected public shape the HTTP example builds,
plus the one thing a REST API stage supports and an HTTP API stage does not.

Three AWS rules the 2026-12-17 M2 lab deploy found applications re-deriving are
controls the construct ships, so a forbidden shape is refused at synthesis
instead of at deploy time. A REST API gets all three:

1. The API's default endpoint is off
   (`DisableExecuteApiEndpoint: true`), so the API answers only its custom
   domain.
2. The CloudFront origin is that API custom domain — never a raw `execute-api`
   host, which answers 404 on every route once the default endpoint is off.
3. A `CLOUDFRONT`-scope web ACL from the shipped M2 baseline sits on the
   distribution, and a `REGIONAL`-scope web ACL from the same baseline is
   associated with the REST stage (`/restapis/…/stages/…`), which is a supported
   regional association target.

The reference for the construct — the three rules, the single-origin decision,
how a mixed-origin site composes in front of it and where each surface reads the
shipped baseline — is [`docs/cdk/protected-public-api.md`](../../../docs/cdk/protected-public-api.md).

## What the stack states

The stack (`lib/protected-public-api-rest-stack.ts`) supplies only the inputs
the construct asks for: the REST API and its stage, the origin domain and the
hosted zone that holds its record, the public domain name viewers use, a name
prefix and one application-specific rule appended after the baseline. Everything
in the three rules above is the construct's output.

## The Go surface

`go/` is the same example through the Go binding of the construct: a Go module
whose `SynthProtectedRestApi` builds the stack and synthesizes it, and whose test
asserts the protected shape on the synthesized template — the default endpoint
off, the API custom domain as the distribution origin, the `CLOUDFRONT`-scope
ACL, and the `REGIONAL`-scope ACL with its REST stage association.

It is a Go test module, not a Go CDK app, because the examples harness has no row
that runs a Go CDK application; the TypeScript half of the example runs in the
harness's `cdk-synth-all` row.

```bash
cd examples/cdk/protected-public-api-rest/go
go test -count=1 ./...
```

## Structure

```
protected-public-api-rest/
├── bin/
│   └── protected-public-api-rest.ts   # CDK app entry point
├── go/
│   ├── stack.go       # the same stack through the Go binding
│   └── stack_test.go
├── lib/
│   └── protected-public-api-rest-stack.ts
└── snapshots/
    └── AppTheoryProtectedPublicApiRestExample.template.sha256
```

## Synthesis

```bash
cd examples/cdk/protected-public-api-rest
npm ci --ignore-scripts
npx cdk synth
```

`scripts/verify-cdk-synth.sh` (`cdk-synth-all` in the examples harness)
synthesizes this stack, compares its template with the pinned hash, and asserts
the protected shape: the default endpoint off, the API custom domain as the
CloudFront origin, one `CLOUDFRONT`-scope ACL on the distribution, one
`REGIONAL`-scope ACL, and one `AWS::WAFv2::WebACLAssociation` whose resource ARN
names a REST API stage.

## Proof boundary

Local synthesis and the examples harness only. No deploy, no AWS call, no WAFv2
evaluation: the CloudFront edge network, the API Gateway custom domain and the
web ACL's own decisions are outside what this example proves locally.

## Deploying it yourself

`npm run deploy` deploys the API, the distribution and both web ACLs, and
`npm run destroy` removes them. Change the two domain names (`example.com` is
reserved) and hold a hosted zone you control before doing either.
