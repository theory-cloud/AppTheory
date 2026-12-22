/**
 * The M2 rule baseline and the three AWS rules as shipped controls.
 *
 * Each of the three rules has a *negative control* here: the forbidden shape
 * built directly with `aws-cdk-lib` L2s, which synthesizes happily. That is the
 * point of the rules — the 2026-12-17 lab deploy found three applications whose
 * wrong shapes all passed paired review and none of which a local synth could
 * see. The control therefore proves both halves: the drift is representable
 * without the construct, and the construct refuses the same intent by name.
 *
 * Evidence class: local synth. No deploy, no AWS call, no rule has fired.
 */

const assert = require("node:assert/strict");
const test = require("node:test");

const cdk = require("aws-cdk-lib");
const assertions = require("aws-cdk-lib/assertions");
const acm = require("aws-cdk-lib/aws-certificatemanager");
const apigwv2 = require("aws-cdk-lib/aws-apigatewayv2");
const cloudfront = require("aws-cdk-lib/aws-cloudfront");
const origins = require("aws-cdk-lib/aws-cloudfront-origins");
const lambda = require("aws-cdk-lib/aws-lambda");
const route53 = require("aws-cdk-lib/aws-route53");
const wafv2 = require("aws-cdk-lib/aws-wafv2");

const apptheory = require("../lib");

const ORIGIN_DOMAIN = "api-origin.example.com";
const PUBLIC_DOMAIN = "api.example.com";
const WAF_LOG_DELIVERY_SERVICE = "delivery.logs.amazonaws.com";

// Every service principal a log-delivery policy document names, in document
// order. The document is JSON text in the template, so it is parsed and read,
// never pattern-matched: a service name is the whole string or it is some other
// service.
function deliveryServices(policyDocument) {
  const text = policyDocumentText(policyDocument);
  if (text === undefined) {
    return [];
  }
  const parsed = JSON.parse(text);
  const statements = Array.isArray(parsed.Statement) ? parsed.Statement : [parsed.Statement];
  const services = [];
  for (const statement of statements ?? []) {
    const service = statement?.Principal?.Service;
    if (service === undefined) {
      continue;
    }
    for (const name of Array.isArray(service) ? service : [service]) {
      services.push(name);
    }
  }
  return services;
}

// The policy is authored with `toJsonString`, so the template carries it as an
// `Fn::Join` of literal text and tokens. Every service name a policy names is
// literal — a token would be a name this test cannot assert — so the literals are
// joined with a placeholder standing in for each token and the result is parsed.
function policyDocumentText(policyDocument) {
  if (typeof policyDocument === "string") {
    return policyDocument;
  }
  const parts = policyDocument?.["Fn::Join"]?.[1];
  if (!Array.isArray(parts)) {
    return undefined;
  }
  return parts.map((part) => (typeof part === "string" ? part : "TOKEN")).join("");
}

const ENV = { account: "111111111111", region: "us-east-1" };

function newStack() {
  const app = new cdk.App();
  return new cdk.Stack(app, "BaselineStack", { env: ENV });
}

function handlerFor(stack) {
  return new lambda.Function(stack, "AppHandler", {
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 204 });"),
    handler: "index.handler",
    runtime: lambda.Runtime.NODEJS_24_X,
  });
}

function certificates(stack) {
  return {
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
  };
}

function protectedHttp(extraProps = {}) {
  const stack = newStack();
  const zone = new route53.PublicHostedZone(stack, "Zone", { zoneName: "example.com" });
  const api = new apptheory.AppTheoryHttpApi(stack, "Api", { handler: handlerFor(stack) });
  const construct = new apptheory.AppTheoryProtectedPublicApi(stack, "Protected", {
    apiKind: apptheory.AppTheoryProtectedApiKind.HTTP_API,
    httpApi: api.api,
    httpStage: api.stage,
    originDomainName: ORIGIN_DOMAIN,
    originHostedZone: zone,
    publicDomainNames: [PUBLIC_DOMAIN],
    ...certificates(stack),
    namePrefix: "example",
    ...extraProps,
  });
  return { template: assertions.Template.fromStack(stack), json: assertions.Template.fromStack(stack).toJSON(), stack, construct };
}

function protectedRest(extraProps = {}) {
  const stack = newStack();
  const zone = new route53.PublicHostedZone(stack, "Zone", { zoneName: "example.com" });
  const api = new apptheory.AppTheoryRestApi(stack, "Api", { handler: handlerFor(stack) });
  const construct = new apptheory.AppTheoryProtectedPublicApi(stack, "Protected", {
    apiKind: apptheory.AppTheoryProtectedApiKind.REST_API,
    restApi: api.api,
    originDomainName: ORIGIN_DOMAIN,
    originHostedZone: zone,
    publicDomainNames: [PUBLIC_DOMAIN],
    ...certificates(stack),
    namePrefix: "example",
    ...extraProps,
  });
  return { template: assertions.Template.fromStack(stack), json: assertions.Template.fromStack(stack).toJSON(), stack, construct };
}

function resourcesOfType(json, type) {
  return Object.values(json.Resources ?? {}).filter((resource) => resource.Type === type);
}

// ---------------------------------------------------------------------------
// The M2 baseline table, with its source record per rule.
// ---------------------------------------------------------------------------

test("the shipped baseline is the M2 baseline and every rule names the record it comes from", () => {
  const baseline = apptheory.APP_THEORY_PROTECTED_API_RULE_BASELINE;
  assert.deepEqual(
    baseline.map((rule) => [rule.name, rule.priority]),
    [
      ["RateLimitPerIp", 0],
      ["AWSManagedRulesAmazonIpReputationList", 1],
      ["AWSManagedRulesCommonRuleSet", 2],
      ["AWSManagedRulesKnownBadInputsRuleSet", 3],
      ["AWSManagedRulesBotControlRuleSet", 4],
    ],
  );
  assert.equal(baseline[0].rateLimitPerIp, 2000, "the M2 edge rate cap is 2000 requests per IP per five-minute window");
  assert.deepEqual(baseline[2].countedRules, ["NoUserAgent_HEADER"]);
  assert.equal(baseline[4].countedRules.length, 8, "the eight Bot Control categories the lab record names");
  assert.deepEqual(
    [...baseline[4].countedRules].sort(),
    [
      "CategoryAI",
      "CategoryHttpLibrary",
      "CategoryMiscellaneous",
      "CategoryMonitoring",
      "CategoryScrapingFramework",
      "SignalAutomatedBrowser",
      "SignalKnownBotDataCenter",
      "SignalNonBrowserUserAgent",
    ],
  );
  for (const rule of baseline) {
    assert.ok(
      typeof rule.sourceRecord === "string" && rule.sourceRecord.includes("M2"),
      `baseline rule ${rule.name} must name the M2 record it comes from`,
    );
  }
});

test("the legitimate-journey budget is the recorded one, both halves", () => {
  const budget = apptheory.APP_THEORY_PROTECTED_API_JOURNEY_BUDGET;
  assert.equal(budget.windowSeconds, 300, "a WAFv2 rate-based statement evaluates over five minutes");
  assert.equal(budget.requestsPerWindowPerIp, 2000);
  assert.equal(budget.stageThrottlingRatePerSecond, 300, "the recorded stage rate bound");
  assert.equal(budget.stageThrottlingBurst, 600, "the recorded stage burst bound");
  assert.match(budget.sourceRecord, /self-DoS/);
});

test("the ACL the construct authors carries the baseline with the managed groups' own actions applying", () => {
  const { json } = protectedHttp();
  const acls = resourcesOfType(json, "AWS::WAFv2::WebACL").filter((acl) => acl.Properties.Scope === "CLOUDFRONT");
  assert.equal(acls.length, 1);
  assert.deepEqual(acls[0].Properties.DefaultAction, { Allow: {} });
  const rules = acls[0].Properties.Rules;
  assert.equal(rules.length, 5);
  assert.deepEqual(rules[0].Statement.RateBasedStatement, {
    AggregateKeyType: "IP",
    EvaluationWindowSec: 300,
    Limit: 2000,
  });
  assert.deepEqual(rules[0].Action, { Block: {} });
  for (const rule of rules.slice(1)) {
    assert.deepEqual(rule.OverrideAction, { None: {} }, `${rule.Name} keeps its own rule-group actions`);
    assert.equal(rule.Statement.ManagedRuleGroupStatement.VendorName, "AWS");
  }
  const bot = rules[4].Statement.ManagedRuleGroupStatement.RuleActionOverrides;
  assert.equal(bot.length, 8);
  for (const override of bot) {
    assert.deepEqual(override.ActionToUse, { Count: {} }, "the automation-affecting rules count");
  }
});

test("every rate-based statement the construct authors states the evaluation window the budget is sized to", () => {
  // The cap is a count per window and the window is a property of the
  // rate-based statement, not of the web ACL. Unset, the statement takes the
  // WAFv2 default — the same 300 s by accident rather than by contract, and an
  // AWS default change would silently re-read the budget the baseline names.
  const window = apptheory.AppTheoryProtectedPublicApi.journeyBudget().windowSeconds;
  assert.equal(window, 300, "the recorded legitimate-journey window");
  const rateStatements = (json) =>
    resourcesOfType(json, "AWS::WAFv2::WebACL").flatMap((acl) =>
      (acl.Properties.Rules ?? [])
        .filter((rule) => rule.Statement?.RateBasedStatement !== undefined)
        .map((rule) => ({ scope: acl.Properties.Scope, name: rule.Name, statement: rule.Statement.RateBasedStatement })),
    );

  const http = rateStatements(protectedHttp().json);
  assert.deepEqual(
    http.map((entry) => [entry.scope, entry.name, entry.statement.EvaluationWindowSec]),
    [["CLOUDFRONT", "RateLimitPerIp", window]],
    "the HTTP edge ACL's baseline rate rule states the window",
  );

  const rest = rateStatements(
    protectedRest({
      ruleAdditions: [{ name: "ApplicationRateCap", priority: 5, rateLimitPerIp: 5000 }],
    }).json,
  );
  assert.deepEqual(
    rest.map((entry) => [entry.scope, entry.name, entry.statement.EvaluationWindowSec]),
    [
      ["CLOUDFRONT", "RateLimitPerIp", window],
      ["CLOUDFRONT", "ApplicationRateCap", window],
      ["REGIONAL", "RateLimitPerIp", window],
      ["REGIONAL", "ApplicationRateCap", window],
    ],
    "both scopes' ACLs state the window, on the baseline and on an addition",
  );
});

test("the ACL is not authored without its decision log, and the log redacts credentials", () => {
  const { json } = protectedHttp();
  const configurations = resourcesOfType(json, "AWS::WAFv2::LoggingConfiguration");
  assert.equal(configurations.length, 1, "the edge ACL carries exactly one decision log");
  const config = configurations[0].Properties;

  const logGroups = resourcesOfType(json, "AWS::Logs::LogGroup");
  assert.equal(logGroups.length, 1);
  assert.equal(logGroups[0].Properties.LogGroupName, "aws-waf-logs-example-edge");
  assert.equal(logGroups[0].Properties.RetentionInDays, 365, "a year, as the M2 record retains it");

  const redacted = JSON.stringify(config.RedactedFields);
  for (const header of ["authorization", "proxy-authorization", "cookie", "x-api-key", "x-amz-security-token"]) {
    assert.ok(redacted.includes(`"Name":"${header}"`), `the log must redact the ${header} header`);
  }
  assert.ok(redacted.includes("UriPath"), "the log must redact the URI path");
  assert.ok(redacted.includes("QueryString"), "the log must redact the query string");
  const logGroupKey = Object.keys(json.Resources).find((key) => json.Resources[key].Type === "AWS::Logs::LogGroup");
  assert.deepEqual(config.LogDestinationConfigs, [
    { "Fn::Select": [0, { "Fn::Split": [":*", { "Fn::GetAtt": [logGroupKey, "Arn"] }] }] },
  ], "the destination is the bare log-group ARN, not a suffixed form");

  const policies = resourcesOfType(json, "AWS::Logs::ResourcePolicy");
  assert.equal(policies.length, 1, "the WAF delivery principal needs a policy on the group");
  assert.deepEqual(
    deliveryServices(policies[0].Properties.PolicyDocument),
    [WAF_LOG_DELIVERY_SERVICE],
    "the WAF log-delivery policy names the delivery principal and nothing else",
  );
});

test("the delivery principal is read from the policy document, not matched inside it", () => {
  // The policy document is JSON in the template, so the principal is read out of
  // it and compared as a whole service name. A pattern that asked whether the
  // service name appears somewhere in the document would accept a lookalike, and
  // so would a policy naming both the principal and something else.
  const document = (service) =>
    JSON.stringify({
      Version: "2012-10-17",
      Statement: [{ Effect: "Allow", Principal: { Service: service } }],
    });
  assert.deepEqual(deliveryServices(document(WAF_LOG_DELIVERY_SERVICE)), [WAF_LOG_DELIVERY_SERVICE]);
  for (const lookalike of [
    `${WAF_LOG_DELIVERY_SERVICE}.evil.tld`,
    `evil.tld/?${WAF_LOG_DELIVERY_SERVICE}`,
    `evil-${WAF_LOG_DELIVERY_SERVICE}`,
  ]) {
    assert.deepEqual(
      deliveryServices(document(lookalike)),
      [lookalike],
      `${lookalike} must read as itself, never as the delivery principal`,
    );
    assert.notDeepEqual(deliveryServices(document(lookalike)), [WAF_LOG_DELIVERY_SERVICE]);
  }
  assert.deepEqual(
    deliveryServices(
      JSON.stringify({
        Statement: [
          { Principal: { Service: "other.amazonaws.com" } },
          { Principal: { Service: WAF_LOG_DELIVERY_SERVICE } },
        ],
      }),
    ),
    ["other.amazonaws.com", WAF_LOG_DELIVERY_SERVICE],
    "every service the policy names is read, so a second principal is never hidden",
  );
});

test("a REST API gets the same baseline in both scopes, each with its own decision log", () => {
  const { json } = protectedRest();
  const edgeRules = resourcesOfType(json, "AWS::WAFv2::WebACL").find((acl) => acl.Properties.Scope === "CLOUDFRONT").Properties.Rules;
  const regionalRules = resourcesOfType(json, "AWS::WAFv2::WebACL").find((acl) => acl.Properties.Scope === "REGIONAL").Properties.Rules;
  assert.deepEqual(
    regionalRules.map((rule) => rule.Name),
    edgeRules.map((rule) => rule.Name),
    "one baseline, two scopes",
  );
  assert.equal(resourcesOfType(json, "AWS::WAFv2::LoggingConfiguration").length, 2);
  const groupNames = resourcesOfType(json, "AWS::Logs::LogGroup").map((group) => group.Properties.LogGroupName).sort();
  assert.deepEqual(groupNames, ["aws-waf-logs-example-edge", "aws-waf-logs-example-regional"]);
});

// ---------------------------------------------------------------------------
// Rule 1 — negative control: the HTTP-API stage association synthesizes in raw
// CDK, and the construct refuses the same intent.
// ---------------------------------------------------------------------------

test("rule 1 fails first on the forbidden shape: raw CDK synthesizes an API Gateway v2 HTTP stage association", () => {
  const stack = newStack();
  const httpApi = new apigwv2.HttpApi(stack, "RawHttpApi");
  const acl = new wafv2.CfnWebACL(stack, "RawRegionalAcl", {
    scope: "REGIONAL",
    defaultAction: { allow: {} },
    visibilityConfig: { cloudWatchMetricsEnabled: true, metricName: "raw", sampledRequestsEnabled: true },
    rules: [],
  });
  // The shape the lab deploy refused: a regional association on an API Gateway
  // v2 HTTP API stage. CDK writes it, and CloudFormation rejects it at deploy.
  new wafv2.CfnWebACLAssociation(stack, "RawAssociation", {
    resourceArn: cdk.Stack.of(stack).formatArn({
      service: "apigateway",
      account: "",
      resource: "/apis",
      resourceName: `${httpApi.apiId}/stages/$default`,
      arnFormat: cdk.ArnFormat.SLASH_RESOURCE_NAME,
    }),
    webAclArn: acl.attrArn,
  });
  const json = assertions.Template.fromStack(stack).toJSON();
  const association = resourcesOfType(json, "AWS::WAFv2::WebACLAssociation")[0];
  assert.ok(
    JSON.stringify(association.Properties.ResourceArn).includes("/apis/"),
    "the forbidden shape is representable in a local synth, which is why the rule needs a control",
  );

  assert.throws(() => protectedHttp({ regionalWaf: true }), /rule 1/);
});

// ---------------------------------------------------------------------------
// Rule 2 — negative control: an execute-api origin synthesizes in raw CDK.
// ---------------------------------------------------------------------------

test("rule 2 fails first on the forbidden shape: raw CDK synthesizes an execute-api CloudFront origin", () => {
  const stack = newStack();
  const rawDistribution = new cloudfront.Distribution(stack, "RawDistribution", {
    defaultBehavior: {
      origin: new origins.HttpOrigin("a1b2c3d4e5.execute-api.us-east-1.amazonaws.com", {
        protocolPolicy: cloudfront.OriginProtocolPolicy.HTTPS_ONLY,
      }),
      viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
    },
  });
  const json = assertions.Template.fromStack(stack).toJSON();
  const config = resourcesOfType(json, "AWS::CloudFront::Distribution")[0].Properties.DistributionConfig;
  assert.equal(
    config.Origins[0].DomainName,
    "a1b2c3d4e5.execute-api.us-east-1.amazonaws.com",
    "the raw execute-api origin synthesizes without complaint: the 404 only appears at the first deploy",
  );
  assert.ok(rawDistribution);

  assert.throws(
    () => protectedHttp({ originDomainName: "a1b2c3d4e5.execute-api.us-east-1.amazonaws.com" }),
    /rule 2/,
  );
});

// ---------------------------------------------------------------------------
// Rule 3 — negative control: a REGIONAL-scope ACL on a distribution
// synthesizes in raw CDK.
// ---------------------------------------------------------------------------

test("rule 3 fails first on the forbidden shape: raw CDK synthesizes a REGIONAL-scope ACL on a distribution", () => {
  const stack = newStack();
  const regionalAcl = new wafv2.CfnWebACL(stack, "RawRegionalAcl", {
    scope: "REGIONAL",
    defaultAction: { allow: {} },
    visibilityConfig: { cloudWatchMetricsEnabled: true, metricName: "raw", sampledRequestsEnabled: true },
    rules: [],
  });
  new cloudfront.Distribution(stack, "RawDistribution", {
    defaultBehavior: {
      origin: new origins.HttpOrigin(ORIGIN_DOMAIN),
      viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
    },
    webAclId: regionalAcl.attrArn,
  });
  const json = assertions.Template.fromStack(stack).toJSON();
  const config = resourcesOfType(json, "AWS::CloudFront::Distribution")[0].Properties.DistributionConfig;
  assert.ok(
    JSON.stringify(config.WebACLId).includes("RawRegionalAcl"),
    "a REGIONAL-scope ACL ARN renders into WebACLId without complaint: WAF refuses it at deploy",
  );
  const scopes = resourcesOfType(json, "AWS::WAFv2::WebACL").map((acl) => acl.Properties.Scope);
  assert.deepEqual(scopes, ["REGIONAL"]);

  assert.throws(
    () =>
      protectedHttp({
        edgeWebAclArn: "arn:aws:wafv2:us-east-1:111111111111:regional/webacl/example/11111111-2222-3333-4444-555555555555",
      }),
    /rule 3/,
  );
});

test("a consumer may still bring its own CLOUDFRONT-scope ACL, and the construct does not author a second one", () => {
  const { json } = protectedHttp({
    edgeWebAclArn: "arn:aws:wafv2:us-east-1:111111111111:global/webacl/existing/11111111-2222-3333-4444-555555555555",
  });
  assert.equal(resourcesOfType(json, "AWS::WAFv2::WebACL").length, 0, "no second ACL is authored");
  assert.equal(resourcesOfType(json, "AWS::WAFv2::LoggingConfiguration").length, 0, "the consumer's ACL keeps its own logging");
  const config = resourcesOfType(json, "AWS::CloudFront::Distribution")[0].Properties.DistributionConfig;
  assert.equal(
    config.WebACLId,
    "arn:aws:wafv2:us-east-1:111111111111:global/webacl/existing/11111111-2222-3333-4444-555555555555",
  );
});

test("a REST API's regional association ARN never carries the API Gateway v2 /apis/ shape", () => {
  const { json } = protectedRest();
  const association = resourcesOfType(json, "AWS::WAFv2::WebACLAssociation")[0];
  const rendered = JSON.stringify(association.Properties.ResourceArn);
  assert.ok(rendered.includes("/restapis/"));
  assert.ok(!rendered.includes("/apis/"));
  assert.ok(rendered.includes("/stages/"));
});

test("the baseline and budget are readable from the class in both surfaces, as copies", () => {
  const rules = apptheory.AppTheoryProtectedPublicApi.baselineRules();
  assert.equal(rules.length, 5);
  assert.notEqual(rules, apptheory.APP_THEORY_PROTECTED_API_RULE_BASELINE, "the readable baseline is a copy");
  rules[0].name = "edited";
  assert.equal(
    apptheory.APP_THEORY_PROTECTED_API_RULE_BASELINE[0].name,
    "RateLimitPerIp",
    "editing what a consumer read must not edit the specification",
  );
  const budget = apptheory.AppTheoryProtectedPublicApi.journeyBudget();
  assert.equal(budget.requestsPerWindowPerIp, 2000);
  assert.equal(budget.stageThrottlingRatePerSecond, 300);
});
