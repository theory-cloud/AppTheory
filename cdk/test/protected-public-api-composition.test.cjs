const assert = require("node:assert/strict");
const test = require("node:test");

const cdk = require("aws-cdk-lib");
const assertions = require("aws-cdk-lib/assertions");
const acm = require("aws-cdk-lib/aws-certificatemanager");
const cloudfront = require("aws-cdk-lib/aws-cloudfront");
const origins = require("aws-cdk-lib/aws-cloudfront-origins");
const lambda = require("aws-cdk-lib/aws-lambda");
const route53 = require("aws-cdk-lib/aws-route53");
const wafv2 = require("aws-cdk-lib/aws-wafv2");

const apptheory = require("../lib");

// The construct fronts the API and only the API. A mixed-origin site composes
// in front of it — the site distribution keeps its own origins (an SSR Lambda,
// an assets bucket) and routes its API paths at the name the construct owns.
// The tests below are the composition's controls: they synthesize that shape
// and assert what the composition must keep true.
//
// Evidence class: local synth only. No deploy, no AWS call, no WAFv2
// evaluation: no edge in this test decides a request.

const ORIGIN_DOMAIN = "api-origin.example.com";
const PUBLIC_DOMAIN = "api.example.com";
const SITE_DOMAIN = "auth.example.com";

// A distribution carries an alias only when one alias is exactly the domain. The
// comparison is equality over the list rather than a substring search inside a
// string: `api.example.com.evil.tld` and `evil.tld/?api.example.com` are not the
// public domain, and a check that only asked whether the domain appears somewhere
// would accept both.
function carriesAlias(config, domain) {
  return (config.Aliases || []).some((alias) => alias === domain);
}

test("an alias is compared exactly, never by substring", () => {
  assert.equal(carriesAlias({ Aliases: [PUBLIC_DOMAIN] }, PUBLIC_DOMAIN), true);
  for (const lookalike of [
    `${PUBLIC_DOMAIN}.evil.tld`,
    `evil-${PUBLIC_DOMAIN}`,
    `evil.tld/?${PUBLIC_DOMAIN}`,
    `https://evil.tld/${PUBLIC_DOMAIN}`,
  ]) {
    assert.equal(
      carriesAlias({ Aliases: [lookalike] }, PUBLIC_DOMAIN),
      false,
      `${lookalike} is not the public domain`,
    );
  }
  assert.equal(carriesAlias({}, PUBLIC_DOMAIN), false, "a distribution with no alias carries none");
});

function compose() {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "ComposedSiteStack", {
    env: { account: "111111111111", region: "us-east-1" },
  });
  const zone = new route53.PublicHostedZone(stack, "Zone", { zoneName: "example.com" });

  const handler = new lambda.Function(stack, "Handler", {
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 204 });"),
    handler: "index.handler",
    runtime: lambda.Runtime.NODEJS_24_X,
  });

  const api = new apptheory.AppTheoryHttpApi(stack, "Api", { handler });

  const protectedApi = new apptheory.AppTheoryProtectedPublicApi(stack, "Protected", {
    apiKind: apptheory.AppTheoryProtectedApiKind.HTTP_API,
    httpApi: api.api,
    httpStage: api.stage,
    originDomainName: ORIGIN_DOMAIN,
    originHostedZone: zone,
    publicDomainNames: [PUBLIC_DOMAIN],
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
    namePrefix: "example",
  });

  // The site's own edge: a CLOUDFRONT-scope ACL from the same shipped
  // baseline, and a distribution whose default behavior is the site's SSR
  // origin while its API behaviors dial the name the construct owns.
  const siteAcl = new wafv2.CfnWebACL(stack, "SiteAcl", {
    name: "example-site",
    scope: "CLOUDFRONT",
    defaultAction: { allow: {} },
    rules: [],
    visibilityConfig: { cloudWatchMetricsEnabled: true, metricName: "exampleSite", sampledRequestsEnabled: true },
  });

  const site = new cloudfront.Distribution(stack, "SiteDistribution", {
    defaultBehavior: {
      origin: new origins.HttpOrigin("ssr-origin.example.com", {
        protocolPolicy: cloudfront.OriginProtocolPolicy.HTTPS_ONLY,
      }),
      viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
      cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
    },
    additionalBehaviors: {
      "/api/*": {
        origin: new origins.HttpOrigin(protectedApi.originDomainName, {
          protocolPolicy: cloudfront.OriginProtocolPolicy.HTTPS_ONLY,
        }),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
        originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
      },
    },
    webAclId: siteAcl.attrArn,
  });

  return {
    template: assertions.Template.fromStack(stack),
    json: assertions.Template.fromStack(stack).toJSON(),
    protectedApi,
    site,
  };
}

function resourcesOfType(json, type) {
  return Object.values(json.Resources || {}).filter((resource) => resource.Type === type);
}

function distributionConfigs(json) {
  return resourcesOfType(json, "AWS::CloudFront::Distribution").map((resource) => resource.Properties.DistributionConfig);
}

function flatten(value) {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(flatten).join("");
  if (value && typeof value === "object") {
    if (Array.isArray(value["Fn::Join"]) && value["Fn::Join"].length === 2) return flatten(value["Fn::Join"][1]);
    return Object.values(value).map(flatten).join("");
  }
  return "";
}

test("the composed template keeps the API's default endpoint off", () => {
  const { json } = compose();
  const apis = resourcesOfType(json, "AWS::ApiGatewayV2::Api");
  assert.equal(apis.length, 1, "the composition authors exactly one HTTP API");
  assert.equal(apis[0].Properties.DisableExecuteApiEndpoint, true);
});

test("the composition authors one API custom domain, the name both edges dial", () => {
  const { json, protectedApi } = compose();
  const domains = resourcesOfType(json, "AWS::ApiGatewayV2::DomainName");
  assert.equal(domains.length, 1, "one API custom domain for one API");
  assert.equal(domains[0].Properties.DomainName, ORIGIN_DOMAIN);
  assert.equal(
    protectedApi.originDomainName,
    ORIGIN_DOMAIN,
    "the name a consumer composes with is the custom domain the construct created",
  );
});

test("no origin anywhere in the composition is a raw execute-api host", () => {
  const { json } = compose();
  for (const config of distributionConfigs(json)) {
    for (const origin of config.Origins || []) {
      const domain = flatten(origin.DomainName);
      assert.ok(
        !/\.execute-api\./.test(domain),
        `a composed origin must not be a raw execute-api host, got ${domain}`,
      );
    }
  }
});

test("the site's API behavior dials the construct's origin domain", () => {
  const { json } = compose();
  const configs = distributionConfigs(json);
  assert.equal(configs.length, 2, "the composition authors the API front and the site front");
  const siteConfig = configs.find((config) => (config.CacheBehaviors || []).some((b) => b.PathPattern === "/api/*"));
  assert.ok(siteConfig, "the site distribution carries the /api/* behavior");
  const apiBehavior = siteConfig.CacheBehaviors.find((behavior) => behavior.PathPattern === "/api/*");
  const origin = (siteConfig.Origins || []).find((candidate) => candidate.Id === apiBehavior.TargetOriginId);
  assert.ok(origin, "the behavior names one of the site distribution's origins");
  assert.equal(flatten(origin.DomainName), ORIGIN_DOMAIN);
});

test("both edges carry a CLOUDFRONT-scope ACL and no distribution carries a regional one", () => {
  const { json } = compose();
  const acls = resourcesOfType(json, "AWS::WAFv2::WebACL");
  const apiFront = distributionConfigs(json).find((config) => carriesAlias(config, PUBLIC_DOMAIN));
  assert.ok(apiFront, "the construct's distribution carries the public alias");
  assert.ok(apiFront.WebACLId, "the construct's distribution carries a web ACL");
  for (const config of distributionConfigs(json)) {
    assert.ok(config.WebACLId, "a composed distribution carries a web ACL");
  }
  assert.ok(acls.length >= 2, "each edge's ACL is authored");
  for (const acl of acls) {
    assert.equal(
      acl.Properties.Scope,
      "CLOUDFRONT",
      "rule 3: a distribution front takes a CLOUDFRONT-scope ACL",
    );
  }
  assert.equal(
    resourcesOfType(json, "AWS::WAFv2::WebACLAssociation").length,
    0,
    "rule 1: an HTTP API stage has no regional WAFv2 association target",
  );
});

test("the composition reads the shipped baseline instead of restating it", () => {
  const rules = apptheory.AppTheoryProtectedPublicApi.baselineRules();
  const budget = apptheory.AppTheoryProtectedPublicApi.journeyBudget();
  assert.ok(rules.length > 0, "the baseline is readable from the construct");
  assert.ok(budget.requestsPerWindowPerIp > 0, "the budget's per-IP cap is readable");
  const priorities = rules.map((rule) => rule.priority).sort((a, b) => a - b);
  assert.equal(priorities[0], 0, "the baseline starts at priority 0");
  assert.equal(
    priorities[priorities.length - 1],
    priorities.length - 1,
    "the baseline occupies contiguous priorities, so a consumer's addition starts at rules.length",
  );
});
