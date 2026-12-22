# `apptheory_cdk_protected_public_api.v0.1`

The cross-language contract of the `AppTheoryProtectedPublicApi` CDK construct:
what the construct must synthesize for an HTTP API and for a REST API, which
shapes it must refuse by name, the M2 rule baseline it ships, and the fact that
the Go and TypeScript surfaces produce the same template from the same inputs.

These are CDK synthesis fixtures, so they are consumed by the construct's own
suites rather than by the three runtime runners:

| Surface | Consumer |
| --- | --- |
| TypeScript (`cdk/lib`) | `cdk/test/protected-public-api-contract.test.cjs` |
| Go (`cdk-go/apptheorycdk`) | `cdk-go/apptheorycdk/protected_public_api_contract_test.go` |
| Python (jsii bindings) | `cdk/test-python/protected_public_api_bindings_test.py`, run by `scripts/verify-cdk-python-bindings.sh` |

A fixture is `{contract, fixture_id, scenario, expected, proof}`. The `scenario`
is the construct's inputs; `expected` is the facts the synthesized template must
carry, or the refusal it must raise. Both surfaces evaluate the same facts from
their own synthesized template, so agreement with the fixture is agreement with
each other — which is what makes `parity-go-ts` a parity fixture, and the TS suite
additionally compares the two surfaces' templates after key-sort.

## The facts, and how each one is read from a CloudFormation template

| Fact | Read as |
| --- | --- |
| `api_default_endpoint_disabled` | `DisableExecuteApiEndpoint` on the single `AWS::ApiGatewayV2::Api` (HTTP) or `AWS::ApiGateway::RestApi` (REST) |
| `api_custom_domain_name` | `DomainName` of the single `AWS::ApiGatewayV2::DomainName` (HTTP) or `AWS::ApiGateway::DomainName` (REST) |
| `cloudfront_origin_domain_names` | `DistributionConfig.Origins[].DomainName` of the single `AWS::CloudFront::Distribution`, in template order |
| `distribution_aliases` | `DistributionConfig.Aliases` |
| `distribution_carries_web_acl` | `DistributionConfig.WebACLId` is present |
| `web_acl_counts_by_scope` | count of `AWS::WAFv2::WebACL` by `Scope` |
| `waf_association_count` | count of `AWS::WAFv2::WebACLAssociation` |
| `waf_association_resource_arn_contains` | for every association, the substrings that must appear in its `ResourceArn`, with `Fn::Join` flattened to its static parts |
| `edge_managed_rule_group_names` | `Name` of every `AWS ManagedRuleGroupStatement` in the `CLOUDFRONT`-scope web ACL's `Rules`, in rule order |
| `rule_count_by_scope` | `Rules` length of the web ACL of each scope (`REGIONAL` is `0` when no such ACL exists) |
| `rate_evaluation_window_sec_by_scope` | `EvaluationWindowSec` of every rate-based statement of each scope's web ACL, in rule order (`null` when a statement states no window; `[]` when no such ACL exists) |

## The forbidden shapes

Each `invalid/` fixture names a shape the construct must refuse at synthesis and
the substrings its refusal must carry. The three AWS rules the 2026-12-17 M2 lab
deploy found applications re-deriving are not documentation here: they are
controls, and a fixture that stops being refused fails the suite.

| Fixture | Refused because |
| --- | --- |
| `regional-acl-on-http-api` | rule 1 — AWS WAFv2 has no regional association target for an API Gateway v2 HTTP API stage |
| `raw-execute-api-origin` | rule 2 — a raw `execute-api` host answers 404 on every route once the default endpoint is off |
| `regional-acl-arn-on-distribution` | rule 3 — a CloudFront distribution takes a `CLOUDFRONT`-scope web ACL |

## What these fixtures do not prove

Local synthesis only. Every fixture states it: no AWS behaviour, no deployment,
no WAFv2 evaluation and no CloudFront edge behaviour is proved here.
