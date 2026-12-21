// The TypeScript surface's reading of the CDK protected-public-api contract
// fixtures (contract-tests/fixtures/cdk-protected-api/v0.1): the two API kinds'
// synthesized shapes, the M2 rule baseline the construct ships, the Go-to-TS
// parity fixture, and the three shapes the construct refuses by name.
// Evidence class: local synth only — no deploy, no AWS call.
const assert = require("node:assert/strict");
const { readdirSync, readFileSync } = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const cdk = require("aws-cdk-lib");
const assertions = require("aws-cdk-lib/assertions");
const acm = require("aws-cdk-lib/aws-certificatemanager");
const lambda = require("aws-cdk-lib/aws-lambda");
const route53 = require("aws-cdk-lib/aws-route53");

const apptheory = require("../lib");

const FIXTURES = path.join(__dirname, "..", "..", "contract-tests", "fixtures", "cdk-protected-public-api", "v0.1");

function fixturesIn(kind) {
  const dir = path.join(FIXTURES, kind);
  return readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((name) => JSON.parse(readFileSync(path.join(dir, name), "utf8")));
}

function resourcesOfType(template, type) {
  return Object.values(template.Resources ?? {}).filter((resource) => resource.Type === type);
}

// An Fn::Join renders its own static parts, so a generated ARN is readable
// without evaluating the template.
function flat(value) {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(flat).join("");
  if (value && typeof value === "object") {
    if (Array.isArray(value["Fn::Join"])) return flat(value["Fn::Join"][1]);
    return Object.values(value).map(flat).join("");
  }
  return "";
}

function factsOf(template, apiKind) {
  const apiType = apiKind === "HTTP_API" ? "AWS::ApiGatewayV2::Api" : "AWS::ApiGateway::RestApi";
  const domainType = apiKind === "HTTP_API" ? "AWS::ApiGatewayV2::DomainName" : "AWS::ApiGateway::DomainName";
  const api = resourcesOfType(template, apiType);
  assert.equal(api.length, 1, `expected one ${apiType}`);
  const domain = resourcesOfType(template, domainType);
  assert.equal(domain.length, 1, `expected one ${domainType}`);
  const distribution = resourcesOfType(template, "AWS::CloudFront::Distribution");
  assert.equal(distribution.length, 1, "expected one CloudFront distribution");
  const config = distribution[0].Properties.DistributionConfig;
  const acls = resourcesOfType(template, "AWS::WAFv2::WebACL");
  const edge = acls.filter((acl) => acl.Properties.Scope === "CLOUDFRONT");
  const regional = acls.filter((acl) => acl.Properties.Scope === "REGIONAL");
  const associations = resourcesOfType(template, "AWS::WAFv2::WebACLAssociation");
  const edgeRules = edge.length === 0 ? [] : edge[0].Properties.Rules ?? [];
  const rateWindows = (acl) =>
    (acl.Properties.Rules ?? [])
      .filter((rule) => rule.Statement?.RateBasedStatement !== undefined)
      .map((rule) => rule.Statement.RateBasedStatement.EvaluationWindowSec ?? null);
  return {
    api_default_endpoint_disabled: api[0].Properties.DisableExecuteApiEndpoint === true,
    api_custom_domain_name: domain[0].Properties.DomainName,
    cloudfront_origin_domain_names: (config.Origins ?? []).map((origin) => origin.DomainName),
    distribution_aliases: config.Aliases ?? [],
    distribution_carries_web_acl: Boolean(config.WebACLId),
    web_acl_counts_by_scope: { CLOUDFRONT: edge.length, REGIONAL: regional.length },
    waf_association_count: associations.length,
    waf_association_resource_arn_contains: associations
      .map((association) => flat(association.Properties.ResourceArn))
      .map((arn) => (arn.includes("/restapis/") && arn.includes("/stages/") ? ["/restapis/", "/stages/"] : [arn]))
      .flat(),
    edge_managed_rule_group_names: edgeRules
      .map((rule) => rule.Statement?.ManagedRuleGroupStatement?.Name)
      .filter((name) => typeof name === "string"),
    rule_count_by_scope: {
      CLOUDFRONT: edge.length === 0 ? 0 : (edge[0].Properties.Rules ?? []).length,
      REGIONAL: regional.length === 0 ? 0 : (regional[0].Properties.Rules ?? []).length,
    },
    rate_evaluation_window_sec_by_scope: {
      CLOUDFRONT: edge.length === 0 ? [] : rateWindows(edge[0]),
      REGIONAL: regional.length === 0 ? [] : rateWindows(regional[0]),
    },
  };
}

function propsFromScenario(scenario) {
  const stack = new cdk.Stack(new cdk.App(), "ProtectedApiContractStack", {
    env: { account: "111111111111", region: "us-east-1" },
  });
  const zone = new route53.PublicHostedZone(stack, "Zone", { zoneName: "example.com" });
  const handler = new lambda.Function(stack, "AppHandler", {
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 204 });"),
    handler: "index.handler",
    runtime: lambda.Runtime.NODEJS_24_X,
  });
  const props = {
    apiKind:
      scenario.api_kind === "HTTP_API"
        ? apptheory.AppTheoryProtectedApiKind.HTTP_API
        : apptheory.AppTheoryProtectedApiKind.REST_API,
    originDomainName: scenario.origin_domain_name,
    originHostedZone: zone,
    publicDomainNames: scenario.public_domain_names,
    namePrefix: scenario.name_prefix,
    originCertificate: acm.Certificate.fromCertificateArn(
      stack,
      "OriginCertificate",
      "arn:aws:acm:us-east-1:111111111111:certificate/0f4b8c2e-0000-4000-8000-000000000001",
    ),
    viewerCertificate: acm.Certificate.fromCertificateArn(
      stack,
      "ViewerCertificate",
      "arn:aws:acm:us-east-1:111111111111:certificate/0f4b8c2e-0000-4000-8000-000000000002",
    ),
    ruleAdditions: (scenario.rule_additions ?? []).map((addition) => ({
      name: addition.name,
      priority: addition.priority,
      action:
        addition.action === "COUNT"
          ? apptheory.AppTheoryProtectedApiRuleAction.COUNT
          : apptheory.AppTheoryProtectedApiRuleAction.BLOCK,
      managedRuleGroupName: addition.managed_rule_group_name,
      rateLimitPerIp: addition.rate_limit_per_ip,
      countedRules: addition.counted_rules,
    })),
  };
  if (scenario.api_kind === "HTTP_API") {
    const api = new apptheory.AppTheoryHttpApi(stack, "Api", { handler });
    props.httpApi = api.api;
    props.httpStage = api.stage;
  } else {
    const api = new apptheory.AppTheoryRestApi(stack, "Api", { handler, apiName: "example-rest" });
    props.restApi = api.api;
  }
  const override = scenario.props_override ?? {};
  if (override.regional_waf !== undefined) props.regionalWaf = override.regional_waf;
  if (override.edge_web_acl_arn !== undefined) props.edgeWebAclArn = override.edge_web_acl_arn;
  return { stack, props };
}

function synth(scenario) {
  const { stack, props } = propsFromScenario(scenario);
  new apptheory.AppTheoryProtectedPublicApi(stack, "Protected", props);
  return assertions.Template.fromStack(stack).toJSON();
}

for (const fixture of fixturesIn("valid")) {
  if (fixture.fixture_id === "m2-rule-baseline") {
    test(`contract ${fixture.fixture_id}: the shipped baseline matches the fixture`, () => {
      // The fixture is JSON, so the comparison is the JSON projection of what the
      // construct returns: an absent field and an `undefined` field are the same
      // contract, and the fixture carries the absent one.
      const asJson = (value) => JSON.parse(JSON.stringify(value));
      assert.deepEqual(asJson(apptheory.AppTheoryProtectedPublicApi.baselineRules()), fixture.expected.rules);
      assert.deepEqual(asJson(apptheory.AppTheoryProtectedPublicApi.journeyBudget()), fixture.expected.journey_budget);
    });
    continue;
  }
  test(`contract ${fixture.fixture_id}: the TypeScript surface matches the fixture facts`, () => {
    const template = synth(fixture.scenario);
    const facts = factsOf(template, fixture.scenario.api_kind);
    const expected = fixture.fixture_id === "parity-go-ts" ? fixture.expected.canonical_shape : fixture.expected;
    assert.deepEqual(facts, expected);
  });
}

for (const fixture of fixturesIn("invalid")) {
  test(`contract ${fixture.fixture_id}: the TypeScript surface refuses the shape`, () => {
    let message = "";
    try {
      synth(fixture.scenario);
    } catch (error) {
      message = String(error && error.message ? error.message : error);
    }
    assert.notEqual(message, "", `expected the construct to refuse ${fixture.fixture_id}`);
    for (const expected of fixture.expected.error_contains) {
      assert.ok(
        message.includes(expected),
        `the refusal of ${fixture.fixture_id} must name ${JSON.stringify(expected)}; got: ${message}`,
      );
    }
  });
}
