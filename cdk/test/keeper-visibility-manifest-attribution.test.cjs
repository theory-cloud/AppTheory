// Residual row 10: the hosted visibility manifest carried no tenant/namespace
// attribution.
//
// AppTheoryKeeperVisibility publishes one SSM manifest per deployment. The
// parameter path is the contract's fixed `/theorycloud/visibility/{app}/{stage}/manifest`,
// so the *content* is the only place a pooled reader can tell which tenant's
// sources it was handed: a manifest with no `namespace` attributes nothing, and
// two pooled tenants with the same app/stage produce indistinguishable
// documents. The attribution is threaded through the owning surface — the
// manifest type and `AppTheoryResourceNaming.visibilityManifest`, which already
// receives the naming context values — never through a second source of truth.
//
// The positive control is the platform context: its manifest keeps the
// attribute the reserved platform namespace carries, so the fix adds
// attribution to the hosted deployment without changing the platform one.
const assert = require("node:assert/strict");
const test = require("node:test");

const cdk = require("aws-cdk-lib");
const assertions = require("aws-cdk-lib/assertions");
const lambda = require("aws-cdk-lib/aws-lambda");

const apptheory = require("../lib");

function resourcesOfType(template, type) {
  return Object.values(template.Resources ?? {}).filter((resource) => resource.Type === type);
}

function platformContext(stack, overrides = {}) {
  return new apptheory.AppTheoryNamingContext(stack, "Naming", {
    app: "autheory",
    stage: "lab",
    account: "998115851393",
    region: "us-east-1",
    loggingProfile: apptheory.AppTheoryLoggingProfile.STANDARD,
    ...overrides,
  });
}

function hostedContext(stack, overrides = {}) {
  return new apptheory.AppTheoryNamingContext(stack, "Naming", {
    namespace: "acme",
    hosted: true,
    app: "storefront",
    stage: "lab",
    account: "998115851393",
    region: "us-east-1",
    loggingProfile: apptheory.AppTheoryLoggingProfile.STANDARD,
    ...overrides,
  });
}

function synthVisibility(contextFor, rules) {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "Stack", { env: { account: "998115851393", region: "us-east-1" } });
  const context = contextFor(stack);
  new apptheory.AppTheoryFunction(stack, "Runtime", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({});"),
    namingContext: context,
    logicalName: "api",
  });
  const visibility = new apptheory.AppTheoryKeeperVisibility(stack, "Visibility", {
    namingContext: context,
    readerPrincipalArn: "arn:aws:iam::191637461429:role/cloud-keeper-lab-runtime",
    rules,
  });
  const template = assertions.Template.fromStack(stack).toJSON();
  const parameters = resourcesOfType(template, "AWS::SSM::Parameter");
  assert.equal(parameters.length, 1, "expected the manifest parameter");
  return {
    context,
    visibility,
    template,
    manifest: JSON.parse(parameters[0].Properties.Value),
    parameterName: parameters[0].Properties.Name,
  };
}

const RULES = { include: ["logs/runtime/*"], exclude: [] };

test("repro row 10: the hosted manifest attributes its entries to the tenant namespace", () => {
  const { manifest, template } = synthVisibility(hostedContext, RULES);

  // The finding: the manifest named no tenant, so a pooled reader could not
  // tell whose sources it was handed.
  assert.equal(
    manifest.namespace,
    "acme",
    `the hosted manifest must attribute its entries to the tenant namespace, got ${JSON.stringify(manifest)}`,
  );
  assert.equal(manifest.app, "storefront", "the manifest must name the app instance inside the tenant");
  assert.equal(manifest.stage, "lab", "the manifest must name the stage inside the tenant");

  // The attribution is the same tenant the reader role's policy grants: the
  // manifest and the policy come from one source of truth, so a reader that can
  // read the manifest is reading its own tenant's log prefix.
  const role = resourcesOfType(template, "AWS::IAM::Role").find((candidate) =>
    String(candidate.Properties?.RoleName ?? "").includes("keeper-reader"),
  );
  assert.ok(role, "expected the keeper reader role");
  const policy = JSON.stringify(role);
  assert.match(policy, /theorycloud_acme_storefront_lab_/, "the reader policy must scope to the tenant prefix");
  assert.equal(
    JSON.stringify(role).includes("theorycloud_storefront_lab_"),
    false,
    "the reader policy must not carry the unattributed platform prefix for a hosted tenant",
  );

  // The rule content is unchanged: attribution is added, the decision surface is
  // not widened.
  assert.equal(manifest.rule_version.length, 12);
  assert.deepEqual(manifest.matched_now, ["logs/runtime/api"]);
  assert.equal("not_matched_now" in manifest, false);
});

test("control row 10: the platform manifest keeps its platform attribution", () => {
  const { manifest, visibility } = synthVisibility(platformContext, RULES);
  const preview = visibility.preview();

  assert.equal(manifest.namespace, "theorycloud", "a platform deployment keeps the reserved namespace");
  assert.equal(manifest.app, "autheory");
  assert.equal(manifest.stage, "lab");
  assert.equal(manifest.rule_version, preview.ruleVersion);
  assert.deepEqual(manifest.matched_now, preview.matchedNow);
  assert.deepEqual(manifest.future.include, ["logs/runtime/*"]);
});

test("control row 10: the manifest type and naming surface carry one attribution", () => {
  // The owning surface: visibilityManifest already receives the naming context
  // values, so the attribution is read from them rather than passed twice.
  const values = {
    namespace: "acme",
    hosted: true,
    app: "storefront",
    stage: "lab",
    account: "998115851393",
    region: "us-east-1",
  };
  const manifest = apptheory.AppTheoryResourceNaming.visibilityManifest(values, RULES, ["logs/runtime/api"]);
  assert.equal(manifest.namespace, "acme");
  assert.equal(manifest.app, "storefront");
  assert.equal(manifest.stage, "lab");

  const rendered = JSON.parse(apptheory.AppTheoryResourceNaming.manifestJson(manifest));
  assert.deepEqual(rendered, {
    namespace: "acme",
    app: "storefront",
    stage: "lab",
    rule_version: manifest.ruleVersion,
    matched_now: ["logs/runtime/api"],
    future: { include: ["logs/runtime/*"], exclude: [] },
  });

  // The platform default is the reserved namespace, not an empty attribution.
  const platform = apptheory.AppTheoryResourceNaming.visibilityManifest(
    { app: "autheory", stage: "lab", account: "998115851393", region: "us-east-1" },
    RULES,
    [],
  );
  assert.equal(platform.namespace, "theorycloud");
});

// ---- THE-3780 row 01: the reader trust requires the encoded external id ----

function readerTrustStatement(template) {
  const roles = resourcesOfType(template, "AWS::IAM::Role");
  const reader = roles.find(
    (role) => typeof role.Properties?.RoleName === "string" && role.Properties.RoleName.endsWith("-keeper-reader"),
  );
  assert.ok(reader, "expected the keeper reader role");
  const document = JSON.parse(JSON.stringify(reader.Properties.AssumeRolePolicyDocument));
  return { reader, statement: document.Statement[0] };
}

test("repro row 01: a stage with no encoded external id fails synthesis", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "Stack", { env: { account: "998115851393", region: "us-east-1" } });
  const context = hostingContextForUnknownStage(stack);
  assert.throws(
    () =>
      new apptheory.AppTheoryKeeperVisibility(stack, "Visibility", {
        namingContext: context,
        readerPrincipalArn: "arn:aws:iam::191637461429:role/cloud-keeper-lab-runtime",
        rules: { include: ["logs/runtime/*"], exclude: [] },
      }),
    /no encoded reader external id for stage "canary"/,
    "a trust with no external id must not synthesize: an account principal restricted only by aws:PrincipalArn admits any role in that account",
  );
});

test("repro row 01: an unusable external id fails synthesis", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "Stack", { env: { account: "998115851393", region: "us-east-1" } });
  const context = platformContext(stack);
  assert.throws(
    () =>
      new apptheory.AppTheoryKeeperVisibility(stack, "Visibility", {
        namingContext: context,
        readerPrincipalArn: "arn:aws:iam::191637461429:role/cloud-keeper-lab-runtime",
        readerExternalId: "bad value with spaces",
        rules: { include: ["logs/runtime/*"], exclude: [] },
      }),
    /must be 2-122 characters/,
  );
});

test("control row 01: the encoded stage value is the trust's default", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "Stack", { env: { account: "998115851393", region: "us-east-1" } });
  const context = platformContext(stack);
  new apptheory.AppTheoryKeeperVisibility(stack, "Visibility", {
    namingContext: context,
    readerPrincipalArn: "arn:aws:iam::191637461429:role/cloud-keeper-lab-runtime",
    rules: { include: ["logs/runtime/*"], exclude: [] },
  });
  const template = assertions.Template.fromStack(stack).toJSON();
  const { statement } = readerTrustStatement(template);
  assert.deepEqual(statement.Condition, {
    ArnEquals: { "aws:PrincipalArn": "arn:aws:iam::191637461429:role/cloud-keeper-lab-runtime" },
    StringEquals: { "sts:ExternalId": "apptheory-keeper-reader-lab-v1" },
  });
});

test("control row 01: a caller-supplied external id replaces the encoded one", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "Stack", { env: { account: "998115851393", region: "us-east-1" } });
  const context = platformContext(stack);
  new apptheory.AppTheoryKeeperVisibility(stack, "Visibility", {
    namingContext: context,
    readerPrincipalArn: "arn:aws:iam::191637461429:role/cloud-keeper-lab-runtime",
    readerExternalId: "coordination-value-2026-12-09",
    rules: { include: ["logs/runtime/*"], exclude: [] },
  });
  const template = assertions.Template.fromStack(stack).toJSON();
  const { statement } = readerTrustStatement(template);
  assert.equal(statement.Condition.StringEquals["sts:ExternalId"], "coordination-value-2026-12-09");
});

function hostingContextForUnknownStage(stack) {
  return new apptheory.AppTheoryNamingContext(stack, "Naming", {
    app: "autheory",
    stage: "canary",
    account: "998115851393",
    region: "us-east-1",
    loggingProfile: apptheory.AppTheoryLoggingProfile.STANDARD,
  });
}
