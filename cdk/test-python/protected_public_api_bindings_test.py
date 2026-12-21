"""Drive the generated CDK Python binding of AppTheoryProtectedPublicApi.

The protected public API construct is a jsii surface, so its shape and its three
AWS-rule controls are proved in TypeScript, Go and Python. This file is the
Python half: it reads the same contract fixtures the other two surfaces read
(`contract-tests/fixtures/cdk-protected-public-api/v0.1`) and is run by
`scripts/verify-cdk-python-bindings.sh` against the wheel jsii-pacmak builds
from `cdk/`.

Evidence class: local synth only. No deploy, no AWS call.
"""

from __future__ import annotations

import json
import os
import tempfile
import unittest

import aws_cdk as cdk
from aws_cdk import aws_apigatewayv2 as apigwv2
from aws_cdk import aws_certificatemanager as acm
from aws_cdk import aws_lambda as lambda_module
from aws_cdk import aws_route53 as route53

import apptheory_cdk as apptheory

FIXTURES = os.path.join(
    os.path.dirname(os.path.abspath(__file__)),
    "..",
    "..",
    "contract-tests",
    "fixtures",
    "cdk-protected-public-api",
    "v0.1",
)

ORIGIN_CERTIFICATE = "arn:aws:acm:us-east-1:111111111111:certificate/0f4b8c2e-0000-4000-8000-000000000001"
VIEWER_CERTIFICATE = "arn:aws:acm:us-east-1:111111111111:certificate/0f4b8c2e-0000-4000-8000-000000000002"


def fixtures_in(kind: str) -> list[dict]:
    directory = os.path.join(FIXTURES, kind)
    names = sorted(name for name in os.listdir(directory) if name.endswith(".json"))
    documents = []
    for name in names:
        with open(os.path.join(directory, name), encoding="utf-8") as handle:
            documents.append(json.load(handle))
    return documents


def resources_of_type(template: dict, resource_type: str) -> list[dict]:
    return [
        resource
        for resource in (template.get("Resources") or {}).values()
        if resource.get("Type") == resource_type
    ]


def _flat(value) -> str:
    if isinstance(value, str):
        return value
    if isinstance(value, list):
        return "".join(_flat(entry) for entry in value)
    if isinstance(value, dict):
        join = value.get("Fn::Join")
        if isinstance(join, list) and len(join) == 2:
            return _flat(join[1])
        return "".join(_flat(entry) for entry in value.values())
    return ""


def facts_of(template: dict, api_kind: str) -> dict:
    api_type = "AWS::ApiGatewayV2::Api" if api_kind == "HTTP_API" else "AWS::ApiGateway::RestApi"
    domain_type = (
        "AWS::ApiGatewayV2::DomainName" if api_kind == "HTTP_API" else "AWS::ApiGateway::DomainName"
    )
    apis = resources_of_type(template, api_type)
    domains = resources_of_type(template, domain_type)
    distributions = resources_of_type(template, "AWS::CloudFront::Distribution")
    acls = resources_of_type(template, "AWS::WAFv2::WebACL")
    associations = resources_of_type(template, "AWS::WAFv2::WebACLAssociation")

    config = distributions[0]["Properties"]["DistributionConfig"]
    edge = [acl for acl in acls if acl["Properties"].get("Scope") == "CLOUDFRONT"]
    regional = [acl for acl in acls if acl["Properties"].get("Scope") == "REGIONAL"]

    edge_rules = edge[0]["Properties"].get("Rules") or [] if edge else []
    regional_rules = regional[0]["Properties"].get("Rules") or [] if regional else []
    edge_groups = [
        rule["Statement"]["ManagedRuleGroupStatement"]["Name"]
        for rule in edge_rules
        if isinstance(rule.get("Statement", {}).get("ManagedRuleGroupStatement"), dict)
    ]

    arn_contains: list[str] = []
    for association in associations:
        arn = _flat(association["Properties"].get("ResourceArn"))
        if "/restapis/" in arn and "/stages/" in arn:
            arn_contains.extend(["/restapis/", "/stages/"])
        else:
            arn_contains.append(arn)

    def rate_windows(acl: dict) -> list:
        return [
            rule["Statement"]["RateBasedStatement"].get("EvaluationWindowSec")
            for rule in (acl["Properties"].get("Rules") or [])
            if isinstance(rule.get("Statement"), dict) and "RateBasedStatement" in rule["Statement"]
        ]

    return {
        "api_default_endpoint_disabled": apis[0]["Properties"].get("DisableExecuteApiEndpoint") is True,
        "api_custom_domain_name": domains[0]["Properties"]["DomainName"],
        "cloudfront_origin_domain_names": [
            origin["DomainName"] for origin in config.get("Origins", [])
        ],
        "distribution_aliases": config.get("Aliases") or [],
        "distribution_carries_web_acl": bool(config.get("WebACLId")),
        "web_acl_counts_by_scope": {"CLOUDFRONT": len(edge), "REGIONAL": len(regional)},
        "waf_association_count": len(associations),
        "waf_association_resource_arn_contains": arn_contains,
        "edge_managed_rule_group_names": edge_groups,
        "rule_count_by_scope": {"CLOUDFRONT": len(edge_rules), "REGIONAL": len(regional_rules)},
        "rate_evaluation_window_sec_by_scope": {
            "CLOUDFRONT": rate_windows(edge[0]) if edge else [],
            "REGIONAL": rate_windows(regional[0]) if regional else [],
        },
    }


def attach_mode_mcp_server(stack, handler, api):
    """An AppTheoryMcpServer in attach mode with the direct-origin posture.

    Nothing here disables the API's default endpoint: that is the protected
    public API construct's to establish, and the MCP server's attach-mode proof
    reads the emitted template property, so it recognises the construct's write.
    """
    return apptheory.AppTheoryMcpServer(
        stack,
        "McpServer",
        handler=handler,
        api=api,
        origin_reachability=apptheory.AppTheoryMcpOriginReachability.DISABLED,
        transport_posture=apptheory.AppTheoryMcpTransportPosture.RUNTIME_BEARER,
        runtime_posture=apptheory.AppTheoryMcpRuntimePostureOptions(require_bearer_token=True),
        denial_signal=apptheory.AppTheoryMcpDenialSignalOptions(),
        owning_api_defense=apptheory.AppTheoryMcpOwningApiDefenseOptions(
            access_logging=True,
            throttling=apptheory.AppTheoryMcpOwningApiThrottlingOptions(rate_limit=50, burst_limit=100),
        ),
        session_state=apptheory.AppTheoryMcpSessionStateOptions(enabled=False),
    )


def synth(scenario: dict, outdir: str) -> dict:
    app = cdk.App(outdir=outdir)
    stack = cdk.Stack(
        app, "Stack", env=cdk.Environment(account="111111111111", region="us-east-1")
    )
    zone = route53.PublicHostedZone(stack, "Zone", zone_name="example.com")
    handler = lambda_module.Function(
        stack,
        "Handler",
        runtime=lambda_module.Runtime.NODEJS_24_X,
        handler="index.handler",
        code=lambda_module.Code.from_inline("exports.handler = async () => ({ statusCode: 204 });"),
    )
    props = {
        "origin_domain_name": scenario["origin_domain_name"],
        "origin_hosted_zone": zone,
        "public_domain_names": scenario["public_domain_names"],
        "name_prefix": scenario["name_prefix"],
        "origin_certificate": acm.Certificate.from_certificate_arn(
            stack, "OriginCertificate", ORIGIN_CERTIFICATE
        ),
        "viewer_certificate": acm.Certificate.from_certificate_arn(
            stack, "ViewerCertificate", VIEWER_CERTIFICATE
        ),
    }
    override = scenario.get("props_override") or {}
    if "regional_waf" in override:
        props["regional_waf"] = override["regional_waf"]
    if "edge_web_acl_arn" in override:
        props["edge_web_acl_arn"] = override["edge_web_acl_arn"]
    additions = scenario.get("rule_additions") or []
    if additions:
        props["rule_additions"] = [
            apptheory.AppTheoryProtectedApiRuleAddition(
                name=addition["name"],
                priority=addition["priority"],
                action=(
                    apptheory.AppTheoryProtectedApiRuleAction.COUNT
                    if addition.get("action") == "COUNT"
                    else apptheory.AppTheoryProtectedApiRuleAction.BLOCK
                ),
                managed_rule_group_name=addition.get("managed_rule_group_name"),
                rate_limit_per_ip=addition.get("rate_limit_per_ip"),
                counted_rules=addition.get("counted_rules"),
            )
            for addition in additions
        ]
    if scenario["api_kind"] == "HTTP_API":
        api = apptheory.AppTheoryHttpApi(stack, "Api", handler=handler)
        props["api_kind"] = apptheory.AppTheoryProtectedApiKind.HTTP_API
        props["http_api"] = api.api
        props["http_stage"] = api.stage
    else:
        api = apptheory.AppTheoryRestApi(stack, "Api", handler=handler, api_name="example-rest")
        props["api_kind"] = apptheory.AppTheoryProtectedApiKind.REST_API
        props["rest_api"] = api.api

    apptheory.AppTheoryProtectedPublicApi(stack, "Protected", **props)
    app.synth()
    with open(os.path.join(outdir, "Stack.template.json"), encoding="utf-8") as handle:
        return json.load(handle)


class ProtectedPublicApiBindingTests(unittest.TestCase):
    def test_valid_fixtures_synthesize_the_shape(self) -> None:
        for fixture in fixtures_in("valid"):
            if fixture["fixture_id"] == "m2-rule-baseline":
                continue
            with self.subTest(fixture=fixture["fixture_id"]):
                outdir = tempfile.mkdtemp()
                template = synth(fixture["scenario"], outdir)
                facts = facts_of(template, fixture["scenario"]["api_kind"])
                expected = fixture["expected"]
                if fixture["fixture_id"] == "parity-go-ts":
                    expected = expected["canonical_shape"]
                self.assertEqual(facts, expected)

    def test_shipped_baseline_matches_the_fixture(self) -> None:
        fixture = next(
            item for item in fixtures_in("valid") if item["fixture_id"] == "m2-rule-baseline"
        )
        budget = apptheory.AppTheoryProtectedPublicApi.journey_budget()
        as_json = json.loads(
            json.dumps(
                {
                    "rules": [
                        {
                            key: value
                            for key, value in {
                                "name": rule.name,
                                "priority": rule.priority,
                                "managedRuleGroupName": rule.managed_rule_group_name,
                                "rateLimitPerIp": rule.rate_limit_per_ip,
                                "countedRules": rule.counted_rules,
                                "sourceRecord": rule.source_record,
                            }.items()
                            if value is not None
                        }
                        for rule in apptheory.AppTheoryProtectedPublicApi.baseline_rules()
                    ],
                    "journey_budget": {
                        key: value
                        for key, value in {
                            "windowSeconds": budget.window_seconds,
                            "requestsPerWindowPerIp": budget.requests_per_window_per_ip,
                            "stageThrottlingRatePerSecond": budget.stage_throttling_rate_per_second,
                            "stageThrottlingBurst": budget.stage_throttling_burst,
                            "sourceRecord": budget.source_record,
                        }.items()
                        if value is not None
                    },
                }
            )
        )
        self.assertEqual(as_json["rules"], fixture["expected"]["rules"])
        self.assertEqual(as_json["journey_budget"], fixture["expected"]["journey_budget"])

    def test_invalid_fixtures_are_refused_by_name(self) -> None:
        for fixture in fixtures_in("invalid"):
            with self.subTest(fixture=fixture["fixture_id"]):
                outdir = tempfile.mkdtemp()
                with self.assertRaises(Exception) as raised:
                    synth(fixture["scenario"], outdir)
                message = str(raised.exception)
                for fragment in fixture["expected"]["error_contains"]:
                    self.assertIn(fragment, message)

    def test_the_attach_mode_proof_composes_with_the_construct_with_no_consumer_setter(self) -> None:
        outdir = tempfile.mkdtemp()
        app = cdk.App(outdir=outdir)
        stack = cdk.Stack(
            app, "Stack", env=cdk.Environment(account="111111111111", region="us-east-1")
        )
        zone = route53.PublicHostedZone(stack, "Zone", zone_name="example.com")
        handler = lambda_module.Function(
            stack,
            "Handler",
            runtime=lambda_module.Runtime.NODEJS_24_X,
            handler="index.handler",
            code=lambda_module.Code.from_inline("exports.handler = async () => ({ statusCode: 204 });"),
        )
        api = apptheory.AppTheoryHttpApi(stack, "Api", handler=handler)
        attach_mode_mcp_server(stack, handler, api.api)
        apptheory.AppTheoryProtectedPublicApi(
            stack,
            "Protected",
            api_kind=apptheory.AppTheoryProtectedApiKind.HTTP_API,
            http_api=api.api,
            http_stage=api.stage,
            origin_domain_name="api-origin.example.com",
            origin_hosted_zone=zone,
            public_domain_names=["api.example.com"],
            origin_certificate=acm.Certificate.from_certificate_arn(stack, "OriginCertificate", ORIGIN_CERTIFICATE),
            viewer_certificate=acm.Certificate.from_certificate_arn(stack, "ViewerCertificate", VIEWER_CERTIFICATE),
            name_prefix="example",
        )
        app.synth()

        with open(os.path.join(outdir, "Stack.template.json"), encoding="utf-8") as handle:
            template = json.load(handle)
        apis = resources_of_type(template, "AWS::ApiGatewayV2::Api")
        self.assertEqual(len(apis), 1)
        self.assertIs(
            apis[0]["Properties"].get("DisableExecuteApiEndpoint"),
            True,
            "the construct establishes the posture and the attach-mode proof accepts it",
        )

    def test_the_attach_mode_proof_refuses_a_reachable_default_endpoint(self) -> None:
        outdir = tempfile.mkdtemp()
        app = cdk.App(outdir=outdir)
        stack = cdk.Stack(
            app, "Stack", env=cdk.Environment(account="111111111111", region="us-east-1")
        )
        handler = lambda_module.Function(
            stack,
            "Handler",
            runtime=lambda_module.Runtime.NODEJS_24_X,
            handler="index.handler",
            code=lambda_module.Code.from_inline("exports.handler = async () => ({ statusCode: 204 });"),
        )
        # A raw API Gateway v2 HTTP API: its default endpoint stays reachable.
        api = apigwv2.HttpApi(stack, "Api")
        attach_mode_mcp_server(stack, handler, api)
        with self.assertRaises(Exception) as raised:
            app.synth()
        self.assertIn(
            "requires the attached AWS::ApiGatewayV2::Api to set DisableExecuteApiEndpoint=true",
            str(raised.exception),
        )


if __name__ == "__main__":
    unittest.main(verbosity=2)
