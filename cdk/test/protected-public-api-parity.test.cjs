/**
 * The Go ↔ TypeScript parity fixture for `AppTheoryProtectedPublicApi`.
 *
 * Parity is never deferred: the Go surface is not a port, and the two surfaces
 * must produce the identical shape from identical inputs. This fixture
 * synthesizes one stack from each surface — the TypeScript construct used
 * directly, and the same construct reached through the generated Go bindings and
 * the jsii kernel — with the same construct ids and the same props, and requires
 * the two templates to be identical document for document.
 *
 * A difference is a parity defect, not a snapshot to update: the fixtures are
 * the specification, so both surfaces converge on the same shape or the change
 * is wrong.
 *
 * Evidence class: local synth only. The Go side runs `go test` in
 * `cdk-go/apptheorycdk`, which needs the pinned Go toolchain and Node.
 */

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const cdk = require("aws-cdk-lib");
const assertions = require("aws-cdk-lib/assertions");
const acm = require("aws-cdk-lib/aws-certificatemanager");
const lambda = require("aws-cdk-lib/aws-lambda");
const route53 = require("aws-cdk-lib/aws-route53");

const apptheory = require("../lib");

const REPO_ROOT = path.resolve(__dirname, "..", "..");
const GO_MODULE_DIR = path.join(REPO_ROOT, "cdk-go", "apptheorycdk");

// The canonical inputs. Both surfaces build exactly these, with exactly these
// construct ids — which is what makes the two templates comparable at all.
const INPUTS = {
  stackId: "Stack",
  account: "111111111111",
  region: "us-east-1",
  zoneName: "example.com",
  handlerInline: "exports.handler = async () => ({ statusCode: 204 });",
  handlerEntry: "index.handler",
  originDomainName: "api-origin.example.com",
  publicDomainNames: ["api.example.com"],
  originCertificateArn: "arn:aws:acm:us-east-1:111111111111:certificate/0f4b8c2e-0000-4000-8000-000000000001",
  viewerCertificateArn: "arn:aws:acm:us-east-1:111111111111:certificate/0f4b8c2e-0000-4000-8000-000000000002",
  namePrefix: "example",
  ruleAdditions: [
    {
      name: "ApplicationBotControl",
      priority: 5,
      managedRuleGroupName: "AWSManagedRulesBotControlRuleSet",
      action: apptheory.AppTheoryProtectedApiRuleAction.COUNT,
    },
    { name: "ApplicationRateCap", priority: 6, rateLimitPerIp: 5000 },
  ],
};

function stableJson(value) {
  if (Array.isArray(value)) return value.map(stableJson);
  if (value && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      out[key] = stableJson(value[key]);
    }
    return out;
  }
  return value;
}

function typescriptSurfaceTemplate() {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, INPUTS.stackId, {
    env: { account: INPUTS.account, region: INPUTS.region },
  });
  const zone = new route53.PublicHostedZone(stack, "Zone", { zoneName: INPUTS.zoneName });
  const handler = new lambda.Function(stack, "Handler", {
    code: lambda.Code.fromInline(INPUTS.handlerInline),
    handler: INPUTS.handlerEntry,
    runtime: lambda.Runtime.NODEJS_24_X,
  });
  const api = new apptheory.AppTheoryHttpApi(stack, "Api", { handler });
  new apptheory.AppTheoryProtectedPublicApi(stack, "Protected", {
    apiKind: apptheory.AppTheoryProtectedApiKind.HTTP_API,
    httpApi: api.api,
    httpStage: api.stage,
    originDomainName: INPUTS.originDomainName,
    originHostedZone: zone,
    publicDomainNames: INPUTS.publicDomainNames,
    originCertificate: acm.Certificate.fromCertificateArn(stack, "OriginCertificate", INPUTS.originCertificateArn),
    viewerCertificate: acm.Certificate.fromCertificateArn(stack, "ViewerCertificate", INPUTS.viewerCertificateArn),
    namePrefix: INPUTS.namePrefix,
    ruleAdditions: INPUTS.ruleAdditions,
  });
  return assertions.Template.fromStack(stack).toJSON();
}

function goSurfaceTemplate() {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "apptheory-protected-api-parity-"));
  const outPath = path.join(scratch, "go-template.json");
  try {
    execFileSync("go", ["test", "-run", "TestProtectedPublicApiParityTemplate$", "-count=1", "./..."], {
      cwd: GO_MODULE_DIR,
      env: { ...process.env, APPTHEORY_PROTECTED_API_PARITY_OUT: outPath },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return JSON.parse(fs.readFileSync(outPath, "utf8"));
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

test("the TypeScript surface and the Go surface synthesize the identical protected public API shape", () => {
  const typescriptTemplate = typescriptSurfaceTemplate();
  const goTemplate = goSurfaceTemplate();

  const typescriptResources = Object.keys(typescriptTemplate.Resources ?? {}).sort();
  const goResources = Object.keys(goTemplate.Resources ?? {}).sort();
  assert.deepEqual(goResources, typescriptResources, "both surfaces must author the same resources");

  // The shape must actually be the protected shape, so an identical pair of
  // empty or wrong templates cannot pass as parity.
  const config = Object.values(typescriptTemplate.Resources).find(
    (resource) => resource.Type === "AWS::CloudFront::Distribution",
  ).Properties.DistributionConfig;
  assert.equal(config.Origins[0].DomainName, INPUTS.originDomainName, "the origin is the API custom domain");
  assert.deepEqual(config.Aliases, INPUTS.publicDomainNames);
  assert.ok(config.WebACLId, "the distribution carries the edge web ACL");
  const httpApis = Object.values(typescriptTemplate.Resources).filter((resource) => resource.Type === "AWS::ApiGatewayV2::Api");
  assert.equal(httpApis[0].Properties.DisableExecuteApiEndpoint, true, "the default endpoint is off");
  assert.equal(
    Object.values(typescriptTemplate.Resources).filter((resource) => resource.Type === "AWS::WAFv2::WebACLAssociation").length,
    0,
    "an HTTP API gets no regional association on either surface",
  );

  assert.equal(
    JSON.stringify(stableJson(goTemplate)),
    JSON.stringify(stableJson(typescriptTemplate)),
    "the Go surface and the TypeScript surface must produce the identical template document from the identical inputs",
  );
});

test("both surfaces carry the same M2 rule baseline and the same application additions", () => {
  const goTemplate = goSurfaceTemplate();
  const acls = Object.entries(goTemplate.Resources)
    .filter(([, resource]) => resource.Type === "AWS::WAFv2::WebACL" && resource.Properties.Scope === "CLOUDFRONT")
    .map(([, resource]) => resource);
  assert.equal(acls.length, 1);
  const rules = acls[0].Properties.Rules;
  assert.equal(rules.length, 7, "five baseline rules and the two application additions");
  assert.deepEqual(
    rules.map((rule) => rule.Name),
    [
      "RateLimitPerIp",
      "AWSManagedRulesAmazonIpReputationList",
      "AWSManagedRulesCommonRuleSet",
      "AWSManagedRulesKnownBadInputsRuleSet",
      "AWSManagedRulesBotControlRuleSet",
      "ApplicationBotControl",
      "ApplicationRateCap",
    ],
  );
  assert.equal(rules[0].Statement.RateBasedStatement.Limit, 2000);
  assert.equal(rules[6].Statement.RateBasedStatement.Limit, 5000);
  assert.deepEqual(rules[5].OverrideAction, { Count: {} }, "an addition may count");
  assert.deepEqual(rules[4].OverrideAction, { None: {} }, "a baseline managed group keeps its own actions");
});
