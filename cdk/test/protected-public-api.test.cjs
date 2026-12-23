const assert = require("node:assert/strict");
const test = require("node:test");

const cdk = require("aws-cdk-lib");
const assertions = require("aws-cdk-lib/assertions");
const acm = require("aws-cdk-lib/aws-certificatemanager");
const apigw = require("aws-cdk-lib/aws-apigateway");
const lambda = require("aws-cdk-lib/aws-lambda");
const route53 = require("aws-cdk-lib/aws-route53");

const apptheory = require("../lib");

const ORIGIN_DOMAIN = "api-origin.example.com";
const PUBLIC_DOMAIN = "api.example.com";

function newStack(props = {}) {
  const app = new cdk.App();
  return {
    app,
    stack: new cdk.Stack(app, "ProtectedApiStack", {
      env: { account: "111111111111", region: "us-east-1" },
      ...props,
    }),
  };
}

function handlerFor(stack) {
  return new lambda.Function(stack, "AppHandler", {
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 204 });"),
    handler: "index.handler",
    runtime: lambda.Runtime.NODEJS_24_X,
  });
}

function certificates(stack) {
  const zone = new route53.PublicHostedZone(stack, "Zone", { zoneName: "example.com" });
  return {
    zone,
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

function synthHttp(extraProps = {}, stackProps = {}) {
  const { stack } = newStack(stackProps);
  const { zone, originCertificate, viewerCertificate } = certificates(stack);
  const api = new apptheory.AppTheoryHttpApi(stack, "Api", { handler: handlerFor(stack) });
  const protectedApi = new apptheory.AppTheoryProtectedPublicApi(stack, "Protected", {
    apiKind: apptheory.AppTheoryProtectedApiKind.HTTP_API,
    httpApi: api.api,
    httpStage: api.stage,
    originDomainName: ORIGIN_DOMAIN,
    originHostedZone: zone,
    publicDomainNames: [PUBLIC_DOMAIN],
    originCertificate,
    viewerCertificate,
    namePrefix: "example",
    ...extraProps,
  });
  const template = assertions.Template.fromStack(stack);
  return { template, stack, protectedApi, json: template.toJSON() };
}

function synthRest(extraProps = {}, stackProps = {}) {
  const { stack } = newStack(stackProps);
  const { zone, originCertificate, viewerCertificate } = certificates(stack);
  const api = new apptheory.AppTheoryRestApi(stack, "Api", { handler: handlerFor(stack), apiName: "example-rest" });
  const protectedApi = new apptheory.AppTheoryProtectedPublicApi(stack, "Protected", {
    apiKind: apptheory.AppTheoryProtectedApiKind.REST_API,
    restApi: api.api,
    originDomainName: ORIGIN_DOMAIN,
    originHostedZone: zone,
    publicDomainNames: [PUBLIC_DOMAIN],
    originCertificate,
    viewerCertificate,
    namePrefix: "example",
    ...extraProps,
  });
  const template = assertions.Template.fromStack(stack);
  return { template, stack, protectedApi, json: template.toJSON() };
}

function resourcesOfType(template, type) {
  return Object.values(template.Resources ?? {}).filter((resource) => resource.Type === type);
}

function distributionConfig(template) {
  const distributions = resourcesOfType(template, "AWS::CloudFront::Distribution");
  assert.equal(distributions.length, 1, "expected exactly one CloudFront distribution");
  return distributions[0].Properties.DistributionConfig;
}

function webAclWithScope(template, scope) {
  const acls = resourcesOfType(template, "AWS::WAFv2::WebACL").filter((acl) => acl.Properties.Scope === scope);
  return acls;
}

// ---------------------------------------------------------------------------
// Scenario 1 — an HTTP API through the construct.
// ---------------------------------------------------------------------------

test("HTTP API: the default endpoint is off, the custom domain is the CloudFront origin and the ACL is CLOUDFRONT-scope with no regional association", () => {
  const { json, protectedApi } = synthHttp();

  const httpApis = resourcesOfType(json, "AWS::ApiGatewayV2::Api");
  assert.equal(httpApis.length, 1);
  assert.equal(httpApis[0].Properties.DisableExecuteApiEndpoint, true, "the default execute-api endpoint must be disabled");

  const domains = resourcesOfType(json, "AWS::ApiGatewayV2::DomainName");
  assert.equal(domains.length, 1);
  assert.equal(domains[0].Properties.DomainName, ORIGIN_DOMAIN);

  const mappings = resourcesOfType(json, "AWS::ApiGatewayV2::ApiMapping");
  assert.equal(mappings.length, 1);
  assert.deepEqual(mappings[0].Properties.Stage, "$default");

  const config = distributionConfig(json);
  assert.equal(config.Origins.length, 1);
  assert.equal(config.Origins[0].DomainName, ORIGIN_DOMAIN, "the CloudFront origin is the API custom domain");
  assert.deepEqual(config.Aliases, [PUBLIC_DOMAIN]);
  assert.ok(!JSON.stringify(config.Origins).includes("execute-api"), "no origin may be an execute-api host");
  assert.equal(config.DefaultCacheBehavior.ViewerProtocolPolicy, "redirect-to-https");

  const edgeAcls = webAclWithScope(json, "CLOUDFRONT");
  assert.equal(edgeAcls.length, 1, "exactly one CLOUDFRONT-scope ACL");
  assert.equal(edgeAcls[0].Properties.Name, "example-edge");
  assert.deepEqual(edgeAcls[0].Properties.DefaultAction, { Allow: {} });
  assert.deepEqual(
    config.WebACLId,
    { "Fn::GetAtt": [Object.keys(json.Resources).find((key) => json.Resources[key].Type === "AWS::WAFv2::WebACL" && json.Resources[key].Properties.Scope === "CLOUDFRONT"), "Arn"] },
    "the distribution carries the edge ACL",
  );

  assert.equal(resourcesOfType(json, "AWS::WAFv2::WebACLAssociation").length, 0, "no regional association on an HTTP API");
  assert.equal(webAclWithScope(json, "REGIONAL").length, 0, "no REGIONAL-scope ACL for an HTTP API");
  assert.equal(resourcesOfType(json, "AWS::ApiGateway::DomainName").length, 0, "no REST custom domain for an HTTP API");

  assert.ok(protectedApi.edgeWebAcl);
  assert.ok(protectedApi.httpApiDomain);
  assert.equal(protectedApi.restApiDomain, undefined);
  assert.equal(protectedApi.regionalWafAssociation, undefined);
  assert.equal(protectedApi.originDomainName, ORIGIN_DOMAIN);
});

// ---------------------------------------------------------------------------
// The posture is proved on the emitted template, and the construct proves it.
//
// The construct writes `DisableExecuteApiEndpoint` as a raw property override
// because the API it protects was constructed before the construct ran. Its
// promise is a property of the emitted template, so it reads the property back
// through the same reader `AppTheoryMcpServer`'s attach-mode proof uses, and a
// later override that reopens the default endpoint fails synthesis by name.
// ---------------------------------------------------------------------------

test("the construct refuses a later override that reopens the default endpoint, in both API kinds", () => {
  for (const kind of ["HTTP_API", "REST_API"]) {
    const { stack } = newStack();
    const { zone, originCertificate, viewerCertificate } = certificates(stack);
    const props = {
      originDomainName: ORIGIN_DOMAIN,
      originHostedZone: zone,
      publicDomainNames: [PUBLIC_DOMAIN],
      originCertificate,
      viewerCertificate,
      namePrefix: "example",
    };
    let apiResource;
    if (kind === "HTTP_API") {
      const api = new apptheory.AppTheoryHttpApi(stack, "Api", { handler: handlerFor(stack) });
      apiResource = api.api.node.defaultChild;
      new apptheory.AppTheoryProtectedPublicApi(stack, "Protected", {
        apiKind: apptheory.AppTheoryProtectedApiKind.HTTP_API,
        httpApi: api.api,
        httpStage: api.stage,
        ...props,
      });
    } else {
      const api = new apptheory.AppTheoryRestApi(stack, "Api", { handler: handlerFor(stack), apiName: "example-rest" });
      apiResource = api.api.node.defaultChild;
      new apptheory.AppTheoryProtectedPublicApi(stack, "Protected", {
        apiKind: apptheory.AppTheoryProtectedApiKind.REST_API,
        restApi: api.api,
        ...props,
      });
    }
    apiResource.addPropertyOverride("DisableExecuteApiEndpoint", false);

    assert.throws(
      () => assertions.Template.fromStack(stack),
      /AppTheoryProtectedPublicApi requires .* to keep DisableExecuteApiEndpoint=true/,
      kind,
    );
  }
});

test("the construct refuses a deletion override that removes the posture it established", () => {
  const { stack } = newStack();
  const { zone, originCertificate, viewerCertificate } = certificates(stack);
  const api = new apptheory.AppTheoryHttpApi(stack, "Api", { handler: handlerFor(stack) });
  new apptheory.AppTheoryProtectedPublicApi(stack, "Protected", {
    apiKind: apptheory.AppTheoryProtectedApiKind.HTTP_API,
    httpApi: api.api,
    httpStage: api.stage,
    originDomainName: ORIGIN_DOMAIN,
    originHostedZone: zone,
    publicDomainNames: [PUBLIC_DOMAIN],
    originCertificate,
    viewerCertificate,
    namePrefix: "example",
  });
  api.api.node.defaultChild.addPropertyDeletionOverride("DisableExecuteApiEndpoint");

  assert.throws(
    () => assertions.Template.fromStack(stack),
    /to keep DisableExecuteApiEndpoint=true .*is deleted by a property deletion override/,
  );
});

test("HTTP API: the origin record points the origin domain at the API Gateway custom domain", () => {
  const { json } = synthHttp();
  const records = resourcesOfType(json, "AWS::Route53::RecordSet");
  const originRecord = records.find((record) => record.Properties.Name === `${ORIGIN_DOMAIN}.`);
  assert.ok(originRecord, "the origin domain has a record onto API Gateway");
  assert.equal(originRecord.Properties.Type, "CNAME");
});

// ---------------------------------------------------------------------------
// Scenario 2 — a REST API through the construct.
// ---------------------------------------------------------------------------

test("REST API: the same shape plus a REGIONAL-scope ACL and its stage association", () => {
  const { json, protectedApi } = synthRest();

  const restApis = resourcesOfType(json, "AWS::ApiGateway::RestApi");
  assert.equal(restApis.length, 1);
  assert.equal(restApis[0].Properties.DisableExecuteApiEndpoint, true, "the default execute-api endpoint must be disabled");

  const domains = resourcesOfType(json, "AWS::ApiGateway::DomainName");
  assert.equal(domains.length, 1);
  assert.equal(domains[0].Properties.DomainName, ORIGIN_DOMAIN);
  assert.deepEqual(domains[0].Properties.EndpointConfiguration, { Types: ["REGIONAL"] });

  assert.equal(resourcesOfType(json, "AWS::ApiGateway::BasePathMapping").length, 1);

  const config = distributionConfig(json);
  assert.equal(config.Origins.length, 1);
  assert.equal(config.Origins[0].DomainName, ORIGIN_DOMAIN, "the CloudFront origin is the API custom domain");
  assert.deepEqual(config.Aliases, [PUBLIC_DOMAIN]);
  assert.ok(!JSON.stringify(config.Origins).includes("execute-api"), "no origin may be an execute-api host");

  const edgeAcls = webAclWithScope(json, "CLOUDFRONT");
  const regionalAcls = webAclWithScope(json, "REGIONAL");
  assert.equal(edgeAcls.length, 1);
  assert.equal(regionalAcls.length, 1, "a REST stage carries a REGIONAL-scope ACL");

  const associations = resourcesOfType(json, "AWS::WAFv2::WebACLAssociation");
  assert.equal(associations.length, 1, "exactly one stage association");
  const regionalKey = Object.keys(json.Resources).find(
    (key) => json.Resources[key].Type === "AWS::WAFv2::WebACL" && json.Resources[key].Properties.Scope === "REGIONAL",
  );
  assert.deepEqual(associations[0].Properties.WebACLArn, { "Fn::GetAtt": [regionalKey, "Arn"] });
  const renderedResourceArn = JSON.stringify(associations[0].Properties.ResourceArn);
  assert.ok(renderedResourceArn.includes("/restapis/"), "the association targets a REST API stage ARN");
  assert.ok(renderedResourceArn.includes("/stages/"), "the association targets a REST API stage ARN");
  assert.ok(
    !renderedResourceArn.includes("/apis/"),
    "no association may target an API Gateway v2 /apis/.../stages/... ARN",
  );

  assert.ok(protectedApi.regionalWebAcl);
  assert.ok(protectedApi.regionalWafAssociation);
  assert.ok(protectedApi.restApiDomain);
});

// ---------------------------------------------------------------------------
// Scenario 3 — forbidden shapes are refused at synthesis, by name.
// ---------------------------------------------------------------------------

test("refuses a regional ACL on an HTTP API by name (rule 1)", () => {
  assert.throws(
    () => synthHttp({ regionalWaf: true }),
    (error) => {
      assert.match(error.message, /refuses props\.regionalWaf on apiKind HTTP_API/);
      assert.match(error.message, /AWS WAFv2 has no regional association target for an API Gateway v2 HTTP API stage/);
      assert.match(error.message, /rule 1/);
      return true;
    },
  );
});

test("refuses an execute-api origin by name (rule 2)", () => {
  assert.throws(
    () => synthHttp({ originDomainName: "a1b2c3d4e5.execute-api.us-east-1.amazonaws.com" }),
    (error) => {
      assert.match(error.message, /refuses props\.originDomainName/);
      assert.match(error.message, /raw execute-api host/);
      assert.match(error.message, /rule 2/);
      return true;
    },
  );
});

test("refuses a REGIONAL-scope ACL ARN on the distribution by name (rule 3)", () => {
  assert.throws(
    () =>
      synthHttp({
        edgeWebAclArn: "arn:aws:wafv2:us-east-1:111111111111:regional/webacl/example/11111111-2222-3333-4444-555555555555",
      }),
    (error) => {
      assert.match(error.message, /refuses props\.edgeWebAclArn/);
      assert.match(error.message, /REGIONAL-scope web ACL, and a CloudFront distribution takes a CLOUDFRONT-scope one/);
      assert.match(error.message, /rule 3/);
      return true;
    },
  );
});

test("refuses a REST API that asks for no regional ACL by name", () => {
  assert.throws(
    () => synthRest({ regionalWaf: false }),
    (error) => {
      assert.match(error.message, /refuses props\.regionalWaf = false on apiKind REST_API/);
      return true;
    },
  );
});

test("refuses a missing or mismatched API, an unowned origin and an empty public list", () => {
  const { stack } = newStack();
  const { zone, originCertificate, viewerCertificate } = certificates(stack);
  const base = {
    originDomainName: ORIGIN_DOMAIN,
    originHostedZone: zone,
    publicDomainNames: [PUBLIC_DOMAIN],
    originCertificate,
    viewerCertificate,
  };

  assert.throws(
    () => new apptheory.AppTheoryProtectedPublicApi(stack, "NoKind", { ...base }),
    /requires props\.apiKind to be HTTP_API or REST_API/,
  );
  assert.throws(
    () => new apptheory.AppTheoryProtectedPublicApi(stack, "NoApi", { ...base, apiKind: apptheory.AppTheoryProtectedApiKind.HTTP_API }),
    /requires props\.httpApi for apiKind HTTP_API/,
  );
  assert.throws(
    () => new apptheory.AppTheoryProtectedPublicApi(stack, "NoRestApi", { ...base, apiKind: apptheory.AppTheoryProtectedApiKind.REST_API }),
    /requires props\.restApi for apiKind REST_API/,
  );
  assert.throws(
    () => synthHttp({ originDomainName: "edge.us-east-1.amazonaws.com" }),
    /must be a domain the consumer controls, not an AWS-owned hostname/,
  );
  assert.throws(() => synthHttp({ publicDomainNames: [] }), /requires props\.publicDomainNames/);
  assert.throws(
    () => synthHttp({ publicDomainNames: [ORIGIN_DOMAIN] }),
    /is also props\.originDomainName/,
  );
});

test("refuses a mismatched API kind's props", () => {
  const { stack } = newStack();
  const { zone, originCertificate, viewerCertificate } = certificates(stack);
  const handler = handlerFor(stack);
  const http = new apptheory.AppTheoryHttpApi(stack, "HttpApi", { handler });
  const rest = new apptheory.AppTheoryRestApi(stack, "RestApi", { handler });
  assert.throws(
    () =>
      new apptheory.AppTheoryProtectedPublicApi(stack, "Both", {
        apiKind: apptheory.AppTheoryProtectedApiKind.HTTP_API,
        httpApi: http.api,
        httpStage: http.stage,
        restApi: rest.api,
        originDomainName: ORIGIN_DOMAIN,
        originHostedZone: zone,
        publicDomainNames: [PUBLIC_DOMAIN],
        originCertificate,
        viewerCertificate,
      }),
    /one protected public API per construct/,
  );
});

// ---------------------------------------------------------------------------
// Scenario 4 — additions on top of the shared baseline, never changing it.
// ---------------------------------------------------------------------------

test("rule additions append after the baseline and leave the baseline rules byte-identical", () => {
  const baselineOnly = synthHttp().json;
  const withAdditions = synthHttp({
    ruleAdditions: [
      { name: "ApplicationBotControl", priority: 5, managedRuleGroupName: "AWSManagedRulesBotControlRuleSet", action: apptheory.AppTheoryProtectedApiRuleAction.COUNT },
      { name: "ApplicationRateCap", priority: 6, rateLimitPerIp: 5000 },
    ],
  }).json;

  const baselineRules = webAclWithScope(baselineOnly, "CLOUDFRONT")[0].Properties.Rules;
  const addedRules = webAclWithScope(withAdditions, "CLOUDFRONT")[0].Properties.Rules;
  assert.equal(baselineRules.length, 5, "the shipped baseline is five rules");
  assert.equal(addedRules.length, 7);
  assert.deepEqual(
    addedRules.slice(0, baselineRules.length),
    baselineRules,
    "the baseline rules are unchanged by an addition",
  );
  assert.equal(addedRules[5].Name, "ApplicationBotControl");
  assert.equal(addedRules[5].Priority, 5);
  assert.deepEqual(addedRules[5].OverrideAction, { Count: {} });
  assert.equal(addedRules[6].Name, "ApplicationRateCap");
  assert.equal(addedRules[6].Statement.RateBasedStatement.Limit, 5000);
});

test("refuses an addition that collides with the baseline, is unordered, or tightens the budget", () => {
  assert.throws(
    () => synthHttp({ ruleAdditions: [{ name: "AWSManagedRulesCommonRuleSet", priority: 9, managedRuleGroupName: "AWSManagedRulesKnownBadInputsRuleSet" }] }),
    /collides with a shipped baseline rule of the same name/,
  );
  assert.throws(
    () => synthHttp({ ruleAdditions: [{ name: "TooEarly", priority: 2, managedRuleGroupName: "AWSManagedRulesKnownBadInputsRuleSet" }] }),
    /is not greater than the baseline's highest priority 4/,
  );
  assert.throws(
    () => synthHttp({ ruleAdditions: [{ name: "TightCap", priority: 5, rateLimitPerIp: 50 }] }),
    /tighter than the baseline's legitimate-journey budget of 2000/,
  );
  assert.throws(
    () => synthHttp({ ruleAdditions: [{ name: "Neither", priority: 5 }] }),
    /exactly one of props\.managedRuleGroupName and props\.rateLimitPerIp is required/,
  );
  assert.throws(
    () => synthHttp({ ruleAdditions: [{ name: "Both", priority: 5, managedRuleGroupName: "AWSManagedRulesKnownBadInputsRuleSet", rateLimitPerIp: 5000 }] }),
    /exactly one of props\.managedRuleGroupName and props\.rateLimitPerIp is required/,
  );
  assert.throws(
    () => synthHttp({ ruleAdditions: [{ name: "  ", priority: 5, managedRuleGroupName: "AWSManagedRulesKnownBadInputsRuleSet" }] }),
    /without props\.name/,
  );
});

// ---------------------------------------------------------------------------
// The certificates the construct authors when the consumer supplies none.
// ---------------------------------------------------------------------------

test("creates a regional origin certificate and a us-east-1 viewer certificate when none are supplied", () => {
  const { stack } = newStack();
  const zone = new route53.PublicHostedZone(stack, "Zone", { zoneName: "example.com" });
  const api = new apptheory.AppTheoryHttpApi(stack, "Api", { handler: handlerFor(stack) });
  new apptheory.AppTheoryProtectedPublicApi(stack, "Protected", {
    apiKind: apptheory.AppTheoryProtectedApiKind.HTTP_API,
    httpApi: api.api,
    httpStage: api.stage,
    originDomainName: ORIGIN_DOMAIN,
    originHostedZone: zone,
    publicDomainNames: [PUBLIC_DOMAIN],
    namePrefix: "example",
  });
  const json = assertions.Template.fromStack(stack).toJSON();
  const certificatesAuthored = resourcesOfType(json, "AWS::CertificateManager::Certificate");
  assert.equal(certificatesAuthored.length, 2);
  const names = certificatesAuthored.map((resource) => resource.Properties.DomainName).sort();
  assert.deepEqual(names, [PUBLIC_DOMAIN, ORIGIN_DOMAIN].sort());
});

// The construct is us-east-1 only, and says so. Supplying a viewer certificate
// (or an edge web ACL ARN) does not make another region viable, so the refusal is
// the same in all three configurations, and the message says exactly that instead
// of claiming the missing certificate is what blocks the stack.
test("refuses a stack outside us-east-1, whether or not a viewer certificate is supplied", () => {
  const euWest = { env: { account: "111111111111", region: "eu-west-1" } };
  const cases = [
    { label: "no viewer certificate", props: { viewerCertificate: undefined } },
    { label: "with a viewer certificate", props: {} },
    {
      label: "with a viewer certificate and an edge web ACL ARN",
      props: {
        edgeWebAclArn:
          "arn:aws:wafv2:us-east-1:111111111111:global/webacl/existing/11111111-2222-3333-4444-555555555555",
      },
    },
  ];
  for (const { label, props } of cases) {
    assert.throws(
      () => synthHttp(props, euWest),
      (error) => {
        assert.match(error.message, /refuses a stack that synthesizes for eu-west-1 \(api-origin\.example\.com\)/, label);
        assert.match(error.message, /the construct is us-east-1 only/, label);
        assert.match(error.message, /Supplying props\.viewerCertificate or props\.edgeWebAclArn does not change that/, label);
        assert.doesNotMatch(error.message, /requires props\.viewerCertificate/, label);
        return true;
      },
    );
  }
});

// The edge web ACL ARN is parsed, not substring-matched: a value that carries a
// scope word in its name, path or account segment is refused like any other
// non-ARN, and only a real CLOUDFRONT-scope web ACL ARN in us-east-1 is accepted.
test("refuses edge web ACL values that only look like a CLOUDFRONT-scope ARN", () => {
  const lookalikes = [
    ["a scope word in the name, not an ARN", "global/webacl/global/example"],
    ["an ARN that merely embeds the scope path", "evil:global/webacl/example/0123456789abcdef"],
    ["an ARN with the scope segment in the account", "arn:aws:wafv2:us-east-1:global/webacl:0123456789abcdef"],
    ["a REGIONAL-scope ARN", "arn:aws:wafv2:us-east-1:111111111111:regional/webacl/example/0123456789abcdef"],
    ["a CLOUDFRONT-scope ARN outside us-east-1", "arn:aws:wafv2:eu-west-1:111111111111:global/webacl/example/0123456789abcdef"],
    ["a non-wafv2 service ARN", "arn:aws:cloudfront:us-east-1:111111111111:global/webacl/example/0123456789abcdef"],
    ["a trailing segment after the id", "arn:aws:wafv2:us-east-1:111111111111:global/webacl/example/0123456789abcdef/extra"],
  ];
  for (const [label, arn] of lookalikes) {
    assert.throws(
      () => synthHttp({ edgeWebAclArn: arn }),
      (error) => {
        assert.match(error.message, /refuses props\.edgeWebAclArn/, label);
        return true;
      },
      label,
    );
  }
  // And the real shape is accepted: the distribution carries the supplied ARN.
  const { json } = synthHttp({
    edgeWebAclArn: "arn:aws:wafv2:us-east-1:111111111111:global/webacl/existing/11111111-2222-3333-4444-555555555555",
  });
  assert.equal(
    distributionConfig(json).WebACLId,
    "arn:aws:wafv2:us-east-1:111111111111:global/webacl/existing/11111111-2222-3333-4444-555555555555",
  );
});

test("emits a trimmed edgeWebAclArn into WebACLId and the construct attribute while refusing whitespace-only", () => {
  const cleanArn = "arn:aws:wafv2:us-east-1:111111111111:global/webacl/existing/11111111-2222-3333-4444-555555555555";
  for (const padded of [`  ${cleanArn}  `, `\n\t${cleanArn}\r\n`]) {
    const { json, protectedApi } = synthHttp({ edgeWebAclArn: padded });
    assert.equal(distributionConfig(json).WebACLId, cleanArn);
    assert.equal(protectedApi.edgeWebAclArn, cleanArn);
  }
  assert.throws(
    () => synthHttp({ edgeWebAclArn: "   \n\t  " }),
    (error) => {
      assert.match(error.message, /refuses an empty props\.edgeWebAclArn/);
      return true;
    },
  );
});
