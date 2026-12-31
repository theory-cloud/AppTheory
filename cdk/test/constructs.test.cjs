const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const cdk = require("aws-cdk-lib");
const assertions = require("aws-cdk-lib/assertions");
const acm = require("aws-cdk-lib/aws-certificatemanager");
const apigw = require("aws-cdk-lib/aws-apigateway");
const apigwv2 = require("aws-cdk-lib/aws-apigatewayv2");
const apigwv2Authorizers = require("aws-cdk-lib/aws-apigatewayv2-authorizers");
const apigwv2Integrations = require("aws-cdk-lib/aws-apigatewayv2-integrations");
const codebuild = require("aws-cdk-lib/aws-codebuild");
const cloudfront = require("aws-cdk-lib/aws-cloudfront");
const dynamodb = require("aws-cdk-lib/aws-dynamodb");
const ec2 = require("aws-cdk-lib/aws-ec2");
const events = require("aws-cdk-lib/aws-events");
const iam = require("aws-cdk-lib/aws-iam");
const kms = require("aws-cdk-lib/aws-kms");
const kinesis = require("aws-cdk-lib/aws-kinesis");
const lambda = require("aws-cdk-lib/aws-lambda");
const lambdaEventSources = require("aws-cdk-lib/aws-lambda-event-sources");
const logs = require("aws-cdk-lib/aws-logs");
const route53 = require("aws-cdk-lib/aws-route53");
const sns = require("aws-cdk-lib/aws-sns");
const sqs = require("aws-cdk-lib/aws-sqs");
const { Construct, Node } = require("constructs");

const apptheory = require("../lib");
const { restApiStreamingRouteStageVariableName } = require("../lib/private/rest-api-streaming");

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

function renderedString(value) {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(renderedString).join("");
  if (value && typeof value === "object" && Array.isArray(value["Fn::Join"])) {
    return renderedString(value["Fn::Join"][1]);
  }
  if (value && typeof value === "object") return JSON.stringify(stableJson(value));
  return String(value);
}

function snapshotPath(name) {
  return path.join(__dirname, "snapshots", `${name}.json`);
}

function expectSnapshot(name, template) {
  const filePath = snapshotPath(name);
  const actual = JSON.stringify(stableJson(template), null, 2) + "\n";
  if (!fs.existsSync(filePath)) {
    assert.fail(`missing snapshot ${filePath} (run with UPDATE_SNAPSHOTS=1)`);
  }
  const expected = fs.readFileSync(filePath, "utf-8");
  assert.equal(actual, expected);
}

function writeSnapshot(name, template) {
  const filePath = snapshotPath(name);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(stableJson(template), null, 2) + "\n");
}

function resourcesOfType(template, type) {
  return Object.values(template.Resources ?? {}).filter((resource) => resource.Type === type);
}

function findCachePolicyEntry(resources, commentNeedle) {
  return Object.entries(resources).find(
    ([, resource]) =>
      resource.Type === "AWS::CloudFront::CachePolicy" &&
      String(resource.Properties?.CachePolicyConfig?.Comment ?? "").includes(commentNeedle),
  );
}

function restApiResourcePaths(template) {
  const resources = template.Resources ?? {};
  const cache = {};

  function resolve(resourceId) {
    if (!resourceId) return null;
    if (cache[resourceId]) return cache[resourceId];

    const resource = resources[resourceId];
    if (!resource || resource.Type !== "AWS::ApiGateway::Resource") {
      return null;
    }

    const pathPart = resource.Properties?.PathPart;
    const parentId = resource.Properties?.ParentId?.Ref;
    const parentPath = resolve(parentId);
    const fullPath = parentPath ? `${parentPath}/${pathPart}` : `/${pathPart}`;
    cache[resourceId] = fullPath.replace(/\/{2,}/g, "/");
    return cache[resourceId];
  }

  for (const resourceId of Object.keys(resources)) {
    resolve(resourceId);
  }

  return cache;
}

function restApiMethodPaths(template) {
  const resourcePaths = restApiResourcePaths(template);
  const methods = [];
  for (const resource of Object.values(template.Resources ?? {})) {
    if (resource.Type !== "AWS::ApiGateway::Method") continue;
    methods.push({
      method: resource.Properties?.HttpMethod,
      path: resourcePaths[resource.Properties?.ResourceId?.Ref] ?? "/",
      integration: resource.Properties?.Integration,
    });
  }
  return methods;
}

function restApiStageVariables(template) {
  for (const resource of Object.values(template.Resources ?? {})) {
    if (resource.Type === "AWS::ApiGateway::Stage") {
      return resource.Properties?.Variables ?? {};
    }
  }
  return {};
}

function lambdaPermissionSourceArns(template) {
  const sourceArns = [];
  for (const resource of Object.values(template.Resources ?? {})) {
    if (resource.Type !== "AWS::Lambda::Permission") continue;
    sourceArns.push(JSON.stringify(stableJson(resource.Properties?.SourceArn ?? null)));
  }
  return sourceArns;
}

function lambdaPermissionCount(template) {
  return lambdaPermissionSourceArns(template).length;
}

function lambdaPermissionEntries(template) {
  const entries = [];
  for (const [id, resource] of Object.entries(template.Resources ?? {})) {
    if (resource.Type !== "AWS::Lambda::Permission") continue;
    entries.push({ id, sourceArn: resource.Properties?.SourceArn ?? null });
  }
  return entries;
}

function lambdaPermissionSourceArnResourceName(sourceArn) {
  const parts = sourceArn?.["Fn::Join"]?.[1];
  if (!Array.isArray(parts)) return undefined;
  const tail = parts[parts.length - 1];
  return typeof tail === "string" ? tail : undefined;
}

function apiScopedLambdaPermissions(template) {
  return lambdaPermissionEntries(template).filter((entry) => entry.id.includes("ApiPermissionApiScoped"));
}

function iamPolicyActions(template) {
  const actions = [];
  for (const resource of Object.values(template.Resources ?? {})) {
    if (resource.Type !== "AWS::IAM::Policy") continue;
    for (const statement of resource.Properties?.PolicyDocument?.Statement ?? []) {
      const action = statement.Action;
      if (Array.isArray(action)) {
        actions.push(...action);
      } else if (typeof action === "string") {
        actions.push(action);
      }
    }
  }
  return actions;
}

function assertNoTestInvokeStagePermissions(template) {
  const sourceArns = lambdaPermissionSourceArns(template);
  assert.ok(sourceArns.length >= 1, "Should synthesize at least one Lambda permission");
  for (const sourceArn of sourceArns) {
    assert.ok(
      !sourceArn.includes("/test-invoke-stage/"),
      `Should not include test-invoke-stage Lambda permission: ${sourceArn}`,
    );
  }
}

function assertStreamingRouteStageVariable(template, method, path) {
  const variables = restApiStageVariables(template);
  const key = restApiStreamingRouteStageVariableName(method, path);
  assert.equal(variables[key], "1", `Stage should mark ${method} ${path} as streaming`);
}

function singleRestApiResource(template) {
  const restApis = Object.values(template.Resources ?? {}).filter(
    (resource) => resource.Type === "AWS::ApiGateway::RestApi",
  );
  assert.equal(restApis.length, 1, "Should synthesize exactly one REST API resource");
  return restApis[0];
}

test("AppTheoryFunction synthesizes expected template", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  new apptheory.AppTheoryFunction(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("function", template);
  } else {
    expectSnapshot("function", template);
  }
});

test("AppTheoryFunction applies an exact stable execution role name", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  new apptheory.AppTheoryFunction(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
    roleName: "apptheory-stable-runtime",
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const roles = resourcesOfType(template, "AWS::IAM::Role");

  assert.equal(roles.length, 1, "Should synthesize exactly one execution role");
  assert.equal(roles[0].Properties?.RoleName, "apptheory-stable-runtime");
  assert.deepEqual(roles[0].Properties?.ManagedPolicyArns?.map(renderedString), [
    "arn:{\"Ref\":\"AWS::Partition\"}:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole",
  ]);
});

test("AppTheoryFunction preserves an Fn.importValue token roleName", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  new apptheory.AppTheoryFunction(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
    roleName: cdk.Fn.importValue("SharedExecutionRoleName"),
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const roles = resourcesOfType(template, "AWS::IAM::Role");

  assert.equal(roles.length, 1, "Should synthesize exactly one execution role");
  assert.deepEqual(roles[0].Properties?.RoleName, { "Fn::ImportValue": "SharedExecutionRoleName" });
});

test("AppTheoryFunction preserves a CfnParameter token roleName", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");
  const roleName = new cdk.CfnParameter(stack, "ExecutionRoleName", { type: "String" });

  new apptheory.AppTheoryFunction(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
    roleName: roleName.valueAsString,
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const roles = resourcesOfType(template, "AWS::IAM::Role");
  const parameters = Object.keys(template.Parameters ?? {});

  assert.equal(roles.length, 1, "Should synthesize exactly one execution role");
  assert.ok(parameters.includes("ExecutionRoleName"), "Should synthesize the role name parameter");
  assert.deepEqual(roles[0].Properties?.RoleName, { Ref: "ExecutionRoleName" });
});

test("AppTheoryFunction rejects an empty roleName", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  assert.throws(
    () =>
      new apptheory.AppTheoryFunction(stack, "Fn", {
        runtime: lambda.Runtime.NODEJS_24_X,
        handler: "index.handler",
        code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
        roleName: "",
      }),
    /roleName must not be empty/,
  );
});

test("AppTheoryFunction rejects a whitespace-only roleName", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  assert.throws(
    () =>
      new apptheory.AppTheoryFunction(stack, "Fn", {
        runtime: lambda.Runtime.NODEJS_24_X,
        handler: "index.handler",
        code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
        roleName: "   ",
      }),
    /roleName must not be empty/,
  );
});

test("AppTheoryFunction enforces the 64-character roleName limit", () => {
  const app = new cdk.App();
  const invalidStack = new cdk.Stack(app, "InvalidStack");

  assert.throws(
    () =>
      new apptheory.AppTheoryFunction(invalidStack, "Fn", {
        runtime: lambda.Runtime.NODEJS_24_X,
        handler: "index.handler",
        code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
        roleName: "r".repeat(65),
      }),
    /roleName must not exceed 64 characters/,
  );

  const validStack = new cdk.Stack(app, "ValidStack");
  const roleName = "r".repeat(64);
  new apptheory.AppTheoryFunction(validStack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
    roleName,
  });

  const template = assertions.Template.fromStack(validStack).toJSON();
  const roles = resourcesOfType(template, "AWS::IAM::Role");
  assert.equal(roles.length, 1, "Should synthesize exactly one execution role");
  assert.equal(roles[0].Properties?.RoleName, roleName);
});

test("AppTheoryFunction rejects characters outside the IAM roleName pattern", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  assert.throws(
    () =>
      new apptheory.AppTheoryFunction(stack, "Fn", {
        runtime: lambda.Runtime.NODEJS_24_X,
        handler: "index.handler",
        code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
        roleName: "bad name/with*chars",
      }),
    /roleName must match \[\\w\+=,\.@-\]\+/,
  );
});

test("AppTheoryFunction preserves every IAM roleName character class", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");
  const roleName = "Role_Name+Equals=Comma,Dot.At@Hyphen-09";

  new apptheory.AppTheoryFunction(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
    roleName,
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const roles = resourcesOfType(template, "AWS::IAM::Role");
  assert.equal(roles.length, 1, "Should synthesize exactly one execution role");
  assert.equal(roles[0].Properties?.RoleName, roleName);
});

test("AppTheoryFunction preserves CDK-managed VPC policies when applying roleName", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");
  const vpc = ec2.Vpc.fromVpcAttributes(stack, "Vpc", {
    vpcId: "vpc-123456",
    availabilityZones: ["us-east-1a"],
    privateSubnetIds: ["subnet-private"],
    privateSubnetRouteTableIds: ["rtb-private"],
  });

  new apptheory.AppTheoryFunction(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
    vpc,
    vpcSubnets: { subnets: vpc.privateSubnets },
    roleName: "apptheory-vpc-runtime",
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const roles = resourcesOfType(template, "AWS::IAM::Role");

  assert.equal(roles.length, 1, "Should synthesize exactly one execution role");
  assert.equal(roles[0].Properties?.RoleName, "apptheory-vpc-runtime");
  assert.deepEqual(roles[0].Properties?.ManagedPolicyArns?.map(renderedString), [
    "arn:{\"Ref\":\"AWS::Partition\"}:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole",
    "arn:{\"Ref\":\"AWS::Partition\"}:iam::aws:policy/service-role/AWSLambdaVPCAccessExecutionRole",
  ]);
});

test("AppTheoryFunction leaves the execution role unnamed by default", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  new apptheory.AppTheoryFunction(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const roles = resourcesOfType(template, "AWS::IAM::Role");

  assert.equal(roles.length, 1, "Should synthesize exactly one execution role");
  assert.equal(roles[0].Properties?.RoleName, undefined);
});

test("AppTheoryFunction fails closed when a stable role name cannot be honored", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");
  const importedRole = iam.Role.fromRoleArn(
    stack,
    "ImportedRole",
    "arn:aws:iam::123456789012:role/existing-runtime",
  );

  assert.throws(
    () =>
      new apptheory.AppTheoryFunction(stack, "Fn", {
        runtime: lambda.Runtime.NODEJS_24_X,
        handler: "index.handler",
        code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
        role: importedRole,
        roleName: "apptheory-required-runtime",
      }),
    /cannot honor props\.roleName when props\.role supplies the execution role/,
  );
});

test("AppTheoryFunction fails closed when the generated role default child is not a CfnRole", () => {
  const defaultChildDescriptor = Object.getOwnPropertyDescriptor(Node.prototype, "defaultChild");
  assert.ok(defaultChildDescriptor?.get, "constructs.Node.defaultChild getter must be available");

  Object.defineProperty(Node.prototype, "defaultChild", {
    ...defaultChildDescriptor,
    get() {
      if (this.path === "TestStack/Fn/Function/ServiceRole") {
        return {};
      }
      return defaultChildDescriptor.get.call(this);
    },
  });

  try {
    const app = new cdk.App();
    const stack = new cdk.Stack(app, "TestStack");

    assert.throws(
      () =>
        new apptheory.AppTheoryFunction(stack, "Fn", {
          runtime: lambda.Runtime.NODEJS_24_X,
          handler: "index.handler",
          code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
          roleName: "apptheory-required-runtime",
        }),
      /default child is not an AWS::IAM::Role/,
    );
  } finally {
    Object.defineProperty(Node.prototype, "defaultChild", defaultChildDescriptor);
  }
});

test("AppTheoryFunction fails closed for a token roleName when the generated role default child is not a CfnRole", () => {
  const defaultChildDescriptor = Object.getOwnPropertyDescriptor(Node.prototype, "defaultChild");
  assert.ok(defaultChildDescriptor?.get, "constructs.Node.defaultChild getter must be available");

  Object.defineProperty(Node.prototype, "defaultChild", {
    ...defaultChildDescriptor,
    get() {
      if (this.path === "TestStack/Fn/Function/ServiceRole") {
        return {};
      }
      return defaultChildDescriptor.get.call(this);
    },
  });

  try {
    const app = new cdk.App();
    const stack = new cdk.Stack(app, "TestStack");

    assert.throws(
      () =>
        new apptheory.AppTheoryFunction(stack, "Fn", {
          runtime: lambda.Runtime.NODEJS_24_X,
          handler: "index.handler",
          code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
          roleName: cdk.Fn.importValue("SharedExecutionRoleName"),
        }),
      /default child is not an AWS::IAM::Role/,
    );
  } finally {
    Object.defineProperty(Node.prototype, "defaultChild", defaultChildDescriptor);
  }
});

test("AppTheoryFunction exposes log retention, VPC, alias, provisioned concurrency, and canary deploys", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");
  const vpc = ec2.Vpc.fromVpcAttributes(stack, "Vpc", {
    vpcId: "vpc-123456",
    availabilityZones: ["us-east-1a"],
    privateSubnetIds: ["subnet-private"],
    privateSubnetRouteTableIds: ["rtb-private"],
  });
  const securityGroup = ec2.SecurityGroup.fromSecurityGroupId(stack, "SecurityGroup", "sg-123456");

  new apptheory.AppTheoryFunction(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
    logRetention: logs.RetentionDays.ONE_WEEK,
    vpc,
    vpcSubnets: { subnets: vpc.privateSubnets },
    securityGroups: [securityGroup],
    alias: {
      name: "live",
      provisionedConcurrentExecutions: 2,
      deployment: {
        trafficShiftType: apptheory.AppTheoryLambdaTrafficShiftType.CANARY,
        percentage: 15,
        interval: cdk.Duration.minutes(3),
      },
    },
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const resources = Object.values(template.Resources ?? {});
  const fn = resources.find((resource) => resource.Type === "AWS::Lambda::Function");
  const alias = resources.find((resource) => resource.Type === "AWS::Lambda::Alias");
  const deploymentConfig = resources.find((resource) => resource.Type === "AWS::CodeDeploy::DeploymentConfig");
  const deploymentGroup = resources.find((resource) => resource.Type === "AWS::CodeDeploy::DeploymentGroup");
  const logGroup = resources.find((resource) => resource.Type === "AWS::Logs::LogGroup");

  assert.ok(fn.Properties?.VpcConfig, "Function should expose first-class VPC placement");
  assert.deepEqual(alias.Properties?.ProvisionedConcurrencyConfig, { ProvisionedConcurrentExecutions: 2 });
  assert.equal(deploymentConfig.Properties?.TrafficRoutingConfig?.Type, "TimeBasedCanary");
  assert.equal(deploymentConfig.Properties?.TrafficRoutingConfig?.TimeBasedCanary?.CanaryPercentage, 15);
  assert.ok(deploymentGroup, "Should synthesize CodeDeploy deployment group");
  assert.equal(logGroup.Properties?.RetentionInDays, 7);
});

test("AppTheoryFunction binds explicit-name log groups through the Lambda L2 (deprecated logRetention path)", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  new apptheory.AppTheoryFunction(stack, "Fn", {
    functionName: "apptheory-named",
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
    logRetention: logs.RetentionDays.ONE_WEEK,
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const resources = Object.entries(template.Resources ?? {});
  const [logGroupId, logGroup] = resources.find(([, resource]) => resource.Type === "AWS::Logs::LogGroup");
  const [, fn] = resources.find(([, resource]) => resource.Type === "AWS::Lambda::Function");

  assert.equal(logGroup.Properties?.LogGroupName, "/aws/lambda/apptheory-named");
  assert.equal(logGroup.Properties?.RetentionInDays, 7);
  assert.deepEqual(fn.Properties?.LoggingConfig, { LogGroup: { Ref: logGroupId } });
});

test("AppTheoryFunction applies the requested removal policy to its named log group (deprecated logRemovalPolicy path)", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  new apptheory.AppTheoryFunction(stack, "Fn", {
    functionName: "apptheory-retained",
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
    logRemovalPolicy: cdk.RemovalPolicy.RETAIN,
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const logGroups = resourcesOfType(template, "AWS::Logs::LogGroup");

  assert.equal(logGroups.length, 1, "Should synthesize exactly one function log group");
  assert.equal(logGroups[0].Properties?.LogGroupName, "/aws/lambda/apptheory-retained");
  assert.equal(logGroups[0].DeletionPolicy, "Retain");
  assert.equal(logGroups[0].UpdateReplacePolicy, "Retain");
});

test("AppTheoryFunction leaves a caller-provided log group untouched when rejecting logRemovalPolicy", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");
  const logGroup = new logs.LogGroup(stack, "ExistingLogGroup", {
    logGroupName: "/aws/lambda/existing-handler",
    retention: logs.RetentionDays.THREE_MONTHS,
    removalPolicy: cdk.RemovalPolicy.RETAIN,
  });

  assert.throws(
    () =>
      new apptheory.AppTheoryFunction(stack, "Fn", {
        functionName: "existing-handler",
        runtime: lambda.Runtime.NODEJS_24_X,
        handler: "index.handler",
        code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
        logGroup,
        logRemovalPolicy: cdk.RemovalPolicy.DESTROY,
      }),
    /cannot honor props\.logRemovalPolicy when props\.logGroup supplies the log group/,
  );

  const template = assertions.Template.fromStack(stack).toJSON();
  const logGroups = resourcesOfType(template, "AWS::Logs::LogGroup");
  assert.equal(logGroups.length, 1, "Should preserve exactly the caller-owned log group");
  assert.equal(logGroups[0].Properties?.LogGroupName, "/aws/lambda/existing-handler");
  assert.equal(logGroups[0].Properties?.RetentionInDays, 90);
  assert.equal(logGroups[0].DeletionPolicy, "Retain");
  assert.equal(logGroups[0].UpdateReplacePolicy, "Retain");
});

test("AppTheoryFunction fails closed when its managed log group is not backed by a CfnLogGroup", () => {
  const defaultChildDescriptor = Object.getOwnPropertyDescriptor(Node.prototype, "defaultChild");
  assert.ok(defaultChildDescriptor?.get, "constructs.Node.defaultChild getter must be available");

  Object.defineProperty(Node.prototype, "defaultChild", {
    ...defaultChildDescriptor,
    get() {
      if (this.path === "TestStack/Fn/LogGroup") {
        return {};
      }
      return defaultChildDescriptor.get.call(this);
    },
  });

  try {
    const app = new cdk.App();
    const stack = new cdk.Stack(app, "TestStack");

    assert.throws(
      () =>
        new apptheory.AppTheoryFunction(stack, "Fn", {
          functionName: "apptheory-required-logs",
          runtime: lambda.Runtime.NODEJS_24_X,
          handler: "index.handler",
          code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
        }),
      /default child is not an AWS::Logs::LogGroup/,
    );
  } finally {
    Object.defineProperty(Node.prototype, "defaultChild", defaultChildDescriptor);
  }
});

test("AppTheoryFunction rejects SNAPSHOT for its managed log group (deprecated logRemovalPolicy path)", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  assert.throws(
    () =>
      new apptheory.AppTheoryFunction(stack, "Fn", {
        functionName: "apptheory-snapshot",
        runtime: lambda.Runtime.NODEJS_24_X,
        handler: "index.handler",
        code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
        logRemovalPolicy: cdk.RemovalPolicy.SNAPSHOT,
      }),
    /cannot apply RemovalPolicy\.SNAPSHOT because AWS::Logs::LogGroup does not support snapshot removal policies/,
  );
});

test("AppTheoryFunction prefers a caller-provided logGroup over the deprecated logRetention", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");
  const logGroup = new logs.LogGroup(stack, "ExistingLogGroup", {
    logGroupName: "/aws/lambda/migrated-handler",
    retention: logs.RetentionDays.THREE_MONTHS,
    removalPolicy: cdk.RemovalPolicy.RETAIN,
  });

  new apptheory.AppTheoryFunction(stack, "Fn", {
    functionName: "migrated-handler",
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
    logGroup,
    logRetention: logs.RetentionDays.ONE_WEEK,
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const logGroups = resourcesOfType(template, "AWS::Logs::LogGroup");
  const [logGroupId] = Object.entries(template.Resources ?? {}).find(
    ([, resource]) => resource.Type === "AWS::Logs::LogGroup",
  );
  const [, fn] = Object.entries(template.Resources ?? {}).find(
    ([, resource]) => resource.Type === "AWS::Lambda::Function",
  );

  assert.equal(logGroups.length, 1, "Should not synthesize a managed log group beside the caller-provided one");
  assert.equal(logGroups[0].Properties?.LogGroupName, "/aws/lambda/migrated-handler");
  assert.equal(logGroups[0].Properties?.RetentionInDays, 90, "Caller-owned retention must win over logRetention");
  assert.equal(logGroups[0].DeletionPolicy, "Retain");
  assert.deepEqual(fn.Properties?.LoggingConfig, { LogGroup: { Ref: logGroupId } });
});

test("AppTheory deprecated log props carry jsii deprecation notices pointing at logGroup", () => {
  const assembly = JSON.parse(fs.readFileSync(path.join(__dirname, "..", ".jsii"), "utf8"));

  const appProps = assembly.types["@theory-cloud/apptheory-cdk.AppTheoryAppProps"];
  const appByName = new Map(appProps.properties.map((property) => [property.name, property]));
  for (const name of ["logRetention", "logRemovalPolicy"]) {
    const docs = appByName.get(name)?.docs ?? {};
    assert.match(docs.deprecated ?? "", /logGroup/, `${name} must point callers at logGroup`);
    assert.equal(docs.stability, "deprecated", `${name} must stay deprecated, not removed`);
  }

  // jsii (JSII5015) forbids re-declaring inherited interface members, so the
  // Lambda L2 props stay inherited and the migration guidance lives on the
  // AppTheory interface itself.
  const functionProps = assembly.types["@theory-cloud/apptheory-cdk.AppTheoryFunctionProps"];
  const ownProps = functionProps.properties.map((property) => property.name).sort();
  assert.deepEqual(ownProps, ["alias", "logicalName", "namingContext", "roleName"]);
  assert.match(functionProps.docs?.remarks ?? "", /deprecated upstream[\s\S]*logGroup/);
});

test("AppTheoryFunction defaults its named log group to RETAIN", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  new apptheory.AppTheoryFunction(stack, "Fn", {
    functionName: "apptheory-retained-default",
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const logGroups = resourcesOfType(template, "AWS::Logs::LogGroup");

  assert.equal(logGroups.length, 1, "Should synthesize exactly one function log group");
  assert.equal(logGroups[0].Properties?.LogGroupName, "/aws/lambda/apptheory-retained-default");
  assert.equal(logGroups[0].DeletionPolicy, "Retain");
  assert.equal(logGroups[0].UpdateReplacePolicy, "Retain");
});

test("AppTheoryFunction defaults its anonymous log group to RETAIN", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  // Anonymous path: CloudFormation generates the function name, so the managed log group name is
  // a token, but the default removal policy must still be RETAIN.
  new apptheory.AppTheoryFunction(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const logGroups = resourcesOfType(template, "AWS::Logs::LogGroup");

  assert.equal(logGroups.length, 1, "Should synthesize exactly one managed log group");
  assert.equal(logGroups[0].DeletionPolicy, "Retain");
  assert.equal(logGroups[0].UpdateReplacePolicy, "Retain");
});

test("AppTheoryFunction honors an explicit destructive logRemovalPolicy opt-in (deprecated path)", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  new apptheory.AppTheoryFunction(stack, "Fn", {
    functionName: "apptheory-destroy-opt-in",
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
    logRemovalPolicy: cdk.RemovalPolicy.DESTROY,
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const logGroups = resourcesOfType(template, "AWS::Logs::LogGroup");

  assert.equal(logGroups.length, 1, "Should synthesize exactly one function log group");
  assert.equal(logGroups[0].Properties?.LogGroupName, "/aws/lambda/apptheory-destroy-opt-in");
  assert.equal(logGroups[0].DeletionPolicy, "Delete");
  assert.equal(logGroups[0].UpdateReplacePolicy, "Delete");
});

test("AppTheoryFunction uses caller-provided log groups for existing-stack adoption", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");
  const logGroup = logs.LogGroup.fromLogGroupName(stack, "ExistingLogGroup", "/aws/lambda/existing-handler");

  new apptheory.AppTheoryFunction(stack, "Fn", {
    functionName: "existing-handler",
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
    logGroup,
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const resources = Object.values(template.Resources ?? {});
  const fn = resources.find((resource) => resource.Type === "AWS::Lambda::Function");

  assert.equal(resources.filter((resource) => resource.Type === "AWS::Logs::LogGroup").length, 0);
  assert.deepEqual(fn.Properties?.LoggingConfig, { LogGroup: "/aws/lambda/existing-handler" });
});

test("AppTheoryHttpApi synthesizes expected template", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });

  new apptheory.AppTheoryHttpApi(stack, "HttpApi", { handler: fn, apiName: "apptheory-test" });

  const template = assertions.Template.fromStack(stack).toJSON();
  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("http-api", template);
  } else {
    expectSnapshot("http-api", template);
  }
});

test("AppTheoryHttpApi scopes one invoke permission per route by default", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });

  new apptheory.AppTheoryHttpApi(stack, "HttpApi", { handler: fn, apiName: "apptheory-test" });

  const template = assertions.Template.fromStack(stack).toJSON();
  const routes = resourcesOfType(template, "AWS::ApiGatewayV2::Route");
  assert.equal(routes.length, 2, "Should synthesize the root and proxy routes");
  assert.equal(lambdaPermissionCount(template), routes.length, "Should synthesize one route-scoped permission per route");
  assert.deepEqual(apiScopedLambdaPermissions(template), [], "Default synthesis must not grant an API-scoped permission");
  assert.deepEqual(
    lambdaPermissionEntries(template)
      .map((entry) => lambdaPermissionSourceArnResourceName(entry.sourceArn))
      .sort(),
    ["/*/*/", "/*/*/{proxy+}"],
  );
});

test("AppTheoryHttpApi can use API-scoped invoke permissions", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });

  new apptheory.AppTheoryHttpApi(stack, "HttpApi", {
    handler: fn,
    apiName: "apptheory-test",
    scopePermissionToRoute: false,
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  assert.equal(lambdaPermissionCount(template), 1, "Should synthesize one API-scoped permission for the shared Lambda");
  const [permission] = apiScopedLambdaPermissions(template);
  assert.ok(permission, "Should synthesize the CDK API-scoped permission");
  assert.equal(lambdaPermissionSourceArnResourceName(permission.sourceArn), "/*/*/*");
});

test("AppTheoryHttpApi adds semantically identified explicit routes, access-log format, and route settings", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });

  new apptheory.AppTheoryHttpApi(stack, "HttpApi", {
    handler: fn,
    apiName: "apptheory-test",
    routes: [
      {
        path: "/v1/internal/knowledge-reconcile",
        methods: ["POST"],
        authorizer: apptheory.AppTheoryHttpApiRouteAuthorizer.IAM,
      },
      { path: "/v1/public/ping", methods: ["GET", "HEAD"] },
    ],
    stage: { accessLogging: true, accessLogFormat: "{\"requestId\":\"$context.requestId\"}" },
    routeSettings: { "ANY /{proxy+}": { rateLimit: 25, burstLimit: 50 } },
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const routes = resourcesOfType(template, "AWS::ApiGatewayV2::Route");
  assert.equal(routes.length, 5, "two greedy routes plus three explicit routes");
  const authorizations = new Map(
    routes.map((route) => [route.Properties.RouteKey, route.Properties.AuthorizationType ?? "NONE"]),
  );
  assert.equal(authorizations.get("POST /v1/internal/knowledge-reconcile"), "AWS_IAM");
  assert.equal(authorizations.get("GET /v1/public/ping"), "NONE");
  assert.equal(authorizations.get("HEAD /v1/public/ping"), "NONE");
  assert.equal(authorizations.get("ANY /"), "NONE");
  assert.equal(authorizations.get("ANY /{proxy+}"), "NONE");

  const routeIds = Object.entries(template.Resources)
    .filter(([, resource]) => resource.Type === "AWS::ApiGatewayV2::Route")
    .map(([id]) => id)
    .sort();
  assert.ok(
    routeIds.some((id) => id.startsWith("HttpApiRoutePOSTV1InternalKnowledgeReconcile")),
    "an explicit route id must be semantic (method + path)",
  );
  assert.ok(
    !routeIds.some((id) => /Route\d/.test(id)),
    "explicit route ids must never be positional counters",
  );

  const [cfnStage] = resourcesOfType(template, "AWS::ApiGatewayV2::Stage");
  assert.deepEqual(cfnStage.Properties.RouteSettings, {
    "ANY /{proxy+}": { ThrottlingRateLimit: 25, ThrottlingBurstLimit: 50 },
  });
  assert.equal(cfnStage.Properties.AccessLogSettings.Format, "{\"requestId\":\"$context.requestId\"}");
  assert.deepEqual(
    resourcesOfType(template, "AWS::ApiGatewayV2::Authorizer"),
    [],
    "IAM route authorization must not synthesize an authorizer resource",
  );
});

test("AppTheoryHttpApi accepts routeSettings for an emitted explicit route key", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "HttpApiExplicitRouteSettings");
  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });

  new apptheory.AppTheoryHttpApi(stack, "HttpApi", {
    handler: fn,
    routes: [{ path: "/v1/ping", methods: ["GET", "POST"] }],
    stage: { throttlingRateLimit: 100, throttlingBurstLimit: 200 },
    routeSettings: {
      "ANY /": { rateLimit: 10 },
      "GET /v1/ping": { rateLimit: 20, burstLimit: 40 },
    },
  });

  const [cfnStage] = resourcesOfType(assertions.Template.fromStack(stack).toJSON(), "AWS::ApiGatewayV2::Stage");
  assert.deepEqual(cfnStage.Properties.RouteSettings, {
    "ANY /": { ThrottlingRateLimit: 10 },
    "GET /v1/ping": { ThrottlingRateLimit: 20, ThrottlingBurstLimit: 40 },
  });
});

function synthHttpApiGreedy(props) {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "HttpApiGreedy");
  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });
  new apptheory.AppTheoryHttpApi(stack, "HttpApi", { handler: fn, apiName: "apptheory-test", ...props });
  return assertions.Template.fromStack(stack).toJSON();
}

function httpApiRouteKeys(template) {
  return resourcesOfType(template, "AWS::ApiGatewayV2::Route")
    .map((route) => `${route.Properties.RouteKey}|${route.Properties.AuthorizationType ?? "NONE"}`)
    .sort();
}

test("AppTheoryHttpApi greedyRoutes defaults to today's two greedy routes and true is byte-identical", () => {
  const omitted = synthHttpApiGreedy({});
  const explicitTrue = synthHttpApiGreedy({ greedyRoutes: true });

  assert.deepEqual(httpApiRouteKeys(omitted), ["ANY /{proxy+}|NONE", "ANY /|NONE"]);
  assert.deepEqual(httpApiRouteKeys(explicitTrue), ["ANY /{proxy+}|NONE", "ANY /|NONE"]);
  assert.deepEqual(
    stableJson(explicitTrue),
    stableJson(omitted),
    "greedyRoutes: true must synthesize exactly as omitting the prop does",
  );
});

test("AppTheoryHttpApi greedyRoutes false emits no greedy route at all", () => {
  const template = synthHttpApiGreedy({ greedyRoutes: false });

  assert.deepEqual(
    resourcesOfType(template, "AWS::ApiGatewayV2::Route"),
    [],
    "greedyRoutes: false must emit no ANY / and no greedy proxy route",
  );
  assert.deepEqual(
    resourcesOfType(template, "AWS::ApiGatewayV2::Authorizer"),
    [],
    "greedyRoutes: false must not synthesize an authorizer",
  );
  assert.equal(
    resourcesOfType(template, "AWS::ApiGatewayV2::Api").length,
    1,
    "the API itself is still emitted",
  );
});

test("AppTheoryHttpApi greedyRoutes false keeps declared routes, their authorizers, and their route settings", () => {
  const template = synthHttpApiGreedy({
    greedyRoutes: false,
    routes: [
      { path: "/v1/internal/knowledge-reconcile", methods: ["POST"], authorizer: apptheory.AppTheoryHttpApiRouteAuthorizer.IAM },
      { path: "/v1/public/ping", methods: ["GET", "HEAD"] },
    ],
    stage: { accessLogging: true },
    routeSettings: {
      "POST /v1/internal/knowledge-reconcile": { rateLimit: 20, burstLimit: 40 },
      "GET /v1/public/ping": { rateLimit: 5 },
    },
  });

  assert.deepEqual(httpApiRouteKeys(template), [
    "GET /v1/public/ping|NONE",
    "HEAD /v1/public/ping|NONE",
    "POST /v1/internal/knowledge-reconcile|AWS_IAM",
  ]);
  assert.ok(
    !httpApiRouteKeys(template).some((key) => key.startsWith("ANY /")),
    "no greedy route may survive greedyRoutes: false",
  );
  const [cfnStage] = resourcesOfType(template, "AWS::ApiGatewayV2::Stage");
  assert.deepEqual(cfnStage.Properties.RouteSettings, {
    "GET /v1/public/ping": { ThrottlingRateLimit: 5 },
    "POST /v1/internal/knowledge-reconcile": { ThrottlingRateLimit: 20, ThrottlingBurstLimit: 40 },
  });
  assert.deepEqual(
    resourcesOfType(template, "AWS::ApiGatewayV2::Authorizer"),
    [],
    "an IAM route authorization must not synthesize an authorizer resource",
  );
});

test("AppTheoryHttpApi refuses greedy-route configuration it does not emit", () => {
  const cases = [
    {
      name: "route settings for a greedy route the mode does not emit",
      props: {
        greedyRoutes: false,
        routes: [{ path: "/v1/ping", methods: ["GET"] }],
        routeSettings: { "ANY /{proxy+}": { rateLimit: 5 } },
      },
      error: /routeSettings\["ANY \/\{proxy\+}"\] does not match any route this construct emits \(emitted: "GET \/v1\/ping"\)/,
    },
    {
      name: "route settings for the root greedy route with no routes emitted at all",
      props: { greedyRoutes: false, routeSettings: { "ANY /": { rateLimit: 5 } } },
      error: /routeSettings\["ANY \/"\] does not match any route this construct emits \(emitted: none\)/,
    },
    {
      name: "unknown route key still refused when greedyRoutes is false",
      props: {
        greedyRoutes: false,
        routes: [{ path: "/v1/ping", methods: ["GET"] }],
        routeSettings: { "POST /nope": { rateLimit: 5 } },
      },
      error: /routeSettings\["POST \/nope"\] does not match any route this construct emits/,
    },
    {
      name: "greedyRoutes that is not a boolean",
      props: { greedyRoutes: "false" },
      error: /greedyRoutes must be a boolean \(got "false"\)/,
    },
  ];
  for (const item of cases) {
    assert.throws(
      () => synthHttpApiGreedy(item.props),
      item.error,
      item.name,
    );
  }
});

function httpApiHandlerFn(stack) {
  return new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });
}

/** A real REQUEST (Lambda) authorizer reference, the shape a browser surface uses. */
function httpApiPortalSessionAuthorizer(stack) {
  const authorizerFn = new lambda.Function(stack, "AuthorizerFn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ isAuthorized: true });"),
  });
  return new apigwv2Authorizers.HttpLambdaAuthorizer("PortalSessionAuthorizer", authorizerFn, {
    authorizerName: "portal-session",
    identitySource: ["$request.header.Authorization", "$request.header.Cookie"],
    responseTypes: [apigwv2Authorizers.HttpLambdaResponseType.SIMPLE],
    resultsCacheTtl: cdk.Duration.seconds(0),
  });
}

function synthHttpApiCustomAuthorizer(build) {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "HttpApiCustomAuthorizer");
  const fn = httpApiHandlerFn(stack);
  new apptheory.AppTheoryHttpApi(stack, "HttpApi", {
    handler: fn,
    apiName: "apptheory-test",
    ...build(stack),
  });
  return assertions.Template.fromStack(stack).toJSON();
}

/**
 * The same CUSTOM-authorizer stack, synthesized end to end.
 *
 * A refusal test asserts on this callback, so construct wiring and
 * `app.synth()` both run inside it. CDK binds a route authorizer in the
 * `HttpRoute` constructor, which is where the CUSTOM bind guard fires today;
 * synthesizing as well means a test cannot pass just because the bind moved to
 * synthesis time in some future aws-cdk-lib.
 */
function synthHttpApiCustomAuthorizerEndToEnd(build) {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "HttpApiCustomAuthorizer");
  const fn = httpApiHandlerFn(stack);
  new apptheory.AppTheoryHttpApi(stack, "HttpApi", {
    handler: fn,
    apiName: "apptheory-test",
    ...build(stack),
  });
  return app.synth().getStackByName("HttpApiCustomAuthorizer").template;
}

/** API Gateway invoke permissions granted on one Lambda, judged from the template. */
function invokePermissionsFor(template, functionLogicalId) {
  return Object.values(template.Resources ?? {}).filter(
    (resource) =>
      resource.Type === "AWS::Lambda::Permission" &&
      JSON.stringify(resource.Properties?.FunctionName) ===
        JSON.stringify({ "Fn::GetAtt": [functionLogicalId, "Arn"] }),
  );
}

function httpApiAuthorizerFunction(stack, id) {
  return new lambda.Function(stack, id, {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ isAuthorized: true });"),
  });
}

test("AppTheoryHttpApi renders a CUSTOM request authorizer on an explicit route", () => {
  const template = synthHttpApiCustomAuthorizer((stack) => ({
    greedyRoutes: false,
    routes: [
      {
        path: "/v1/portal/session",
        methods: ["GET"],
        authorizer: apptheory.AppTheoryHttpApiRouteAuthorizer.CUSTOM,
        customAuthorizer: httpApiPortalSessionAuthorizer(stack),
      },
    ],
  }));

  const routes = resourcesOfType(template, "AWS::ApiGatewayV2::Route");
  assert.equal(routes.length, 1, "greedyRoutes: false plus one declared route emits one route");
  const [route] = routes;
  assert.equal(route.Properties.RouteKey, "GET /v1/portal/session");
  assert.equal(
    route.Properties.AuthorizationType,
    "CUSTOM",
    "AppTheoryHttpApiRouteAuthorizer.CUSTOM must render AuthorizationType CUSTOM",
  );

  const authorizerIds = Object.entries(template.Resources)
    .filter(([, resource]) => resource.Type === "AWS::ApiGatewayV2::Authorizer")
    .map(([logicalId]) => logicalId);
  assert.equal(authorizerIds.length, 1, "exactly one authorizer is synthesized for the CUSTOM route");
  const authorizer = template.Resources[authorizerIds[0]];
  assert.deepEqual(
    route.Properties.AuthorizerId,
    { Ref: authorizerIds[0] },
    "the route must reference the synthesized authorizer, never inline one",
  );
  assert.equal(authorizer.Properties.AuthorizerType, "REQUEST");
  assert.equal(authorizer.Properties.Name, "portal-session");
  assert.equal(authorizer.Properties.AuthorizerPayloadFormatVersion, "2.0");
  assert.equal(authorizer.Properties.EnableSimpleResponses, true);
  assert.equal(authorizer.Properties.AuthorizerResultTtlInSeconds, 0);
  assert.deepEqual(authorizer.Properties.IdentitySource, [
    "$request.header.Authorization",
    "$request.header.Cookie",
  ]);
  assert.ok(
    !httpApiRouteKeys(template).some((key) => key.startsWith("ANY /")),
    "no greedy route may survive greedyRoutes: false",
  );
});

test("AppTheoryHttpApi renders a CUSTOM authorizer imported by reference", () => {
  const template = synthHttpApiCustomAuthorizer((stack) => {
    const imported = apigwv2.HttpAuthorizer.fromHttpAuthorizerAttributes(stack, "ImportedAuthorizer", {
      authorizerId: "abc123",
      authorizerType: "CUSTOM",
    });
    return {
      greedyRoutes: false,
      routes: [
        {
          path: "/v1/portal/me",
          methods: ["GET"],
          authorizer: apptheory.AppTheoryHttpApiRouteAuthorizer.CUSTOM,
          customAuthorizer: imported,
        },
      ],
    };
  });

  const [route] = resourcesOfType(template, "AWS::ApiGatewayV2::Route");
  assert.equal(route.Properties.AuthorizationType, "CUSTOM");
  assert.equal(
    route.Properties.AuthorizerId,
    "abc123",
    "an imported authorizer reference must carry its own authorizer id",
  );
  assert.deepEqual(
    resourcesOfType(template, "AWS::ApiGatewayV2::Authorizer"),
    [],
    "an imported authorizer must not be re-synthesized inside this stack",
  );
});

test("AppTheoryHttpApi mixes CUSTOM, IAM and NONE routes with greedyRoutes false", () => {
  const template = synthHttpApiCustomAuthorizer((stack) => ({
    greedyRoutes: false,
    routes: [
      {
        path: "/v1/portal/session",
        methods: ["POST"],
        authorizer: apptheory.AppTheoryHttpApiRouteAuthorizer.CUSTOM,
        customAuthorizer: httpApiPortalSessionAuthorizer(stack),
      },
      { path: "/v1/internal/reconcile", methods: ["POST"], authorizer: apptheory.AppTheoryHttpApiRouteAuthorizer.IAM },
      { path: "/v1/public/ping", methods: ["GET"] },
    ],
  }));

  assert.deepEqual(httpApiRouteKeys(template), [
    "GET /v1/public/ping|NONE",
    "POST /v1/internal/reconcile|AWS_IAM",
    "POST /v1/portal/session|CUSTOM",
  ]);
  assert.equal(
    resourcesOfType(template, "AWS::ApiGatewayV2::Authorizer").length,
    1,
    "only the CUSTOM route owns an authorizer resource",
  );
});

test("AppTheoryHttpApi refuses a CUSTOM route posture it cannot honor", () => {
  const cases = [
    {
      name: "CUSTOM without customAuthorizer",
      build: () => ({
        greedyRoutes: false,
        routes: [
          {
            path: "/v1/portal/session",
            methods: ["GET"],
            authorizer: apptheory.AppTheoryHttpApiRouteAuthorizer.CUSTOM,
          },
        ],
      }),
      error: /routes entry "GET \/v1\/portal\/session" sets authorizer AppTheoryHttpApiRouteAuthorizer\.CUSTOM but has no customAuthorizer/,
    },
    {
      name: "customAuthorizer supplied beside NONE",
      build: (stack) => ({
        greedyRoutes: false,
        routes: [
          {
            path: "/v1/portal/session",
            methods: ["GET"],
            authorizer: apptheory.AppTheoryHttpApiRouteAuthorizer.NONE,
            customAuthorizer: httpApiPortalSessionAuthorizer(stack),
          },
        ],
      }),
      error: /routes entry "GET \/v1\/portal\/session" supplies customAuthorizer but its authorizer is AppTheoryHttpApiRouteAuthorizer\.NONE; remove customAuthorizer or set authorizer to AppTheoryHttpApiRouteAuthorizer\.CUSTOM/,
    },
    {
      name: "customAuthorizer supplied with the authorizer omitted",
      build: (stack) => ({
        greedyRoutes: false,
        routes: [
          {
            path: "/v1/portal/session",
            methods: ["GET"],
            customAuthorizer: httpApiPortalSessionAuthorizer(stack),
          },
        ],
      }),
      error: /routes entry "GET \/v1\/portal\/session" supplies customAuthorizer but its authorizer is omitted \(AppTheoryHttpApiRouteAuthorizer\.NONE\); remove customAuthorizer or set authorizer to AppTheoryHttpApiRouteAuthorizer\.CUSTOM/,
    },
    {
      name: "customAuthorizer supplied beside IAM",
      build: (stack) => ({
        greedyRoutes: false,
        routes: [
          {
            path: "/v1/portal/session",
            methods: ["GET"],
            authorizer: apptheory.AppTheoryHttpApiRouteAuthorizer.IAM,
            customAuthorizer: httpApiPortalSessionAuthorizer(stack),
          },
        ],
      }),
      error: /routes entry "GET \/v1\/portal\/session" supplies customAuthorizer but its authorizer is AppTheoryHttpApiRouteAuthorizer\.IAM; remove customAuthorizer or set authorizer to AppTheoryHttpApiRouteAuthorizer\.CUSTOM/,
    },
    {
      name: "customAuthorizer that is the authorizer Lambda function, not an IHttpRouteAuthorizer",
      build: (stack) => ({
        greedyRoutes: false,
        routes: [
          {
            path: "/v1/portal/session",
            methods: ["GET"],
            authorizer: apptheory.AppTheoryHttpApiRouteAuthorizer.CUSTOM,
            customAuthorizer: new lambda.Function(stack, "BareAuthorizerFn", {
              runtime: lambda.Runtime.NODEJS_24_X,
              handler: "index.handler",
              code: lambda.Code.fromInline("exports.handler = async () => ({ isAuthorized: true });"),
            }),
          },
        ],
      }),
      error: /routes entry "GET \/v1\/portal\/session" customAuthorizer must be an aws-apigatewayv2 IHttpRouteAuthorizer \(got a construct\)/,
    },
    {
      name: "uppercase CUSTOM authorizer spelling, even with a customAuthorizer",
      build: (stack) => ({
        greedyRoutes: false,
        routes: [
          {
            path: "/v1/portal/session",
            methods: ["GET"],
            authorizer: "CUSTOM",
            customAuthorizer: httpApiPortalSessionAuthorizer(stack),
          },
        ],
      }),
      error: /routes authorizer must be AppTheoryHttpApiRouteAuthorizer\.IAM, \.NONE or \.CUSTOM \(got "CUSTOM"\)/,
    },
    {
      name: "unknown authorizer spelling beside a customAuthorizer",
      build: (stack) => ({
        greedyRoutes: false,
        routes: [
          {
            path: "/v1/portal/session",
            methods: ["GET"],
            authorizer: "bogus",
            customAuthorizer: httpApiPortalSessionAuthorizer(stack),
          },
        ],
      }),
      error: /routes authorizer must be AppTheoryHttpApiRouteAuthorizer\.IAM, \.NONE or \.CUSTOM \(got "bogus"\)/,
    },
  ];
  for (const item of cases) {
    assert.throws(
      () => synthHttpApiCustomAuthorizer(item.build),
      item.error,
      item.name,
    );
  }
});

test("AppTheoryHttpApi refuses a CUSTOM customAuthorizer that binds as another authorization type", () => {
  const customRoute = (customAuthorizer) => () => ({
    greedyRoutes: false,
    routes: [
      {
        path: "/v1/portal/session",
        methods: ["GET"],
        authorizer: apptheory.AppTheoryHttpApiRouteAuthorizer.CUSTOM,
        customAuthorizer,
      },
    ],
  });
  const imported = (stack, id, attrs) =>
    apigwv2.HttpAuthorizer.fromHttpAuthorizerAttributes(stack, id, attrs);
  const cases = [
    {
      name: "CUSTOM with a HttpNoneAuthorizer",
      build: () => customRoute(new apigwv2.HttpNoneAuthorizer())(),
      error: /routes entry "GET \/v1\/portal\/session" sets authorizer AppTheoryHttpApiRouteAuthorizer\.CUSTOM but customAuthorizer bound as "NONE"; expected CUSTOM/,
    },
    {
      name: "CUSTOM with a HttpIamAuthorizer",
      build: () => customRoute(new apigwv2Authorizers.HttpIamAuthorizer())(),
      error: /routes entry "GET \/v1\/portal\/session" sets authorizer AppTheoryHttpApiRouteAuthorizer\.CUSTOM but customAuthorizer bound as "AWS_IAM"; expected CUSTOM/,
    },
    {
      name: "CUSTOM with an imported NONE authorizer that carries an authorizer id",
      build: (stack) =>
        customRoute(
          imported(stack, "NoneAuthorizer", { authorizerId: "abc123", authorizerType: "NONE" }),
        )(),
      error: /routes entry "GET \/v1\/portal\/session" sets authorizer AppTheoryHttpApiRouteAuthorizer\.CUSTOM but customAuthorizer bound as "NONE"; expected CUSTOM/,
    },
    {
      name: "CUSTOM with an imported JWT authorizer",
      build: (stack) =>
        customRoute(
          imported(stack, "JwtAuthorizer", { authorizerId: "jwt123", authorizerType: "JWT" }),
        )(),
      error: /routes entry "GET \/v1\/portal\/session" sets authorizer AppTheoryHttpApiRouteAuthorizer\.CUSTOM but customAuthorizer bound as "JWT"; expected CUSTOM/,
    },
    {
      // The CloudFormation-level spelling: CDK's own route bind rejects it, and
      // the guard must reject it first with the named error, not let CDK's
      // generic ValidationError be the only thing standing in the way.
      name: "CUSTOM with an imported authorizer typed as the CloudFormation REQUEST",
      build: (stack) =>
        customRoute(
          imported(stack, "RequestAuthorizer", { authorizerId: "req123", authorizerType: "REQUEST" }),
        )(),
      error: /routes entry "GET \/v1\/portal\/session" sets authorizer AppTheoryHttpApiRouteAuthorizer\.CUSTOM but customAuthorizer bound as "REQUEST"; expected CUSTOM/,
    },
  ];
  for (const item of cases) {
    assert.throws(
      () => synthHttpApiCustomAuthorizerEndToEnd(item.build),
      item.error,
      item.name,
    );
  }
});

test("AppTheoryHttpApi refuses a CUSTOM customAuthorizer that binds without an authorizer id", () => {
  const cases = [
    {
      name: "bind result with no authorizerId at all",
      config: { authorizationType: "CUSTOM" },
      error: /routes entry "GET \/v1\/portal\/session" sets authorizer AppTheoryHttpApiRouteAuthorizer\.CUSTOM but customAuthorizer bound without an authorizerId \(got undefined\); expected the id of an existing API Gateway authorizer/,
    },
    {
      name: "bind result with an empty authorizerId",
      config: { authorizationType: "CUSTOM", authorizerId: "" },
      error: /routes entry "GET \/v1\/portal\/session" sets authorizer AppTheoryHttpApiRouteAuthorizer\.CUSTOM but customAuthorizer bound without an authorizerId \(got string\)/,
    },
    {
      name: "bind result with a whitespace-only authorizerId",
      config: { authorizationType: "CUSTOM", authorizerId: "   " },
      error: /routes entry "GET \/v1\/portal\/session" sets authorizer AppTheoryHttpApiRouteAuthorizer\.CUSTOM but customAuthorizer bound without an authorizerId \(got string\)/,
    },
    {
      name: "bind result with a non-string authorizerId",
      config: { authorizationType: "CUSTOM", authorizerId: 42 },
      error: /routes entry "GET \/v1\/portal\/session" sets authorizer AppTheoryHttpApiRouteAuthorizer\.CUSTOM but customAuthorizer bound without an authorizerId \(got number\)/,
    },
  ];
  for (const item of cases) {
    const customAuthorizer = { bind: () => item.config };
    assert.throws(
      () =>
        synthHttpApiCustomAuthorizerEndToEnd(() => ({
          greedyRoutes: false,
          routes: [
            {
              path: "/v1/portal/session",
              methods: ["GET"],
              authorizer: apptheory.AppTheoryHttpApiRouteAuthorizer.CUSTOM,
              customAuthorizer,
            },
          ],
        })),
      item.error,
      item.name,
    );
  }
});

test("AppTheoryHttpApi binds a CUSTOM customAuthorizer once and forwards CDK's bind options unchanged", () => {
  const bindCalls = [];
  const customAuthorizer = {
    bind(options) {
      bindCalls.push(options);
      return { authorizationType: "CUSTOM", authorizerId: "abc123" };
    },
  };
  const template = synthHttpApiCustomAuthorizerEndToEnd(() => ({
    greedyRoutes: false,
    routes: [
      {
        path: "/v1/portal/session",
        methods: ["GET"],
        authorizer: apptheory.AppTheoryHttpApiRouteAuthorizer.CUSTOM,
        customAuthorizer,
      },
    ],
  }));

  assert.equal(bindCalls.length, 1, "the wrapped authorizer must be bound exactly once per route");
  const [options] = bindCalls;
  assert.equal(
    options.route.path,
    "/v1/portal/session",
    "the bind options object must reach the wrapped authorizer unchanged",
  );
  assert.equal(options.route.method, "GET");
  assert.equal(
    options.scope,
    options.route.httpApi,
    "the bind scope is the API construct CDK chose, passed through untouched",
  );
  assert.equal(
    options.scope.node.id,
    "Api",
    "CDK binds an HttpRoute authorizer with the httpApi construct as the scope",
  );

  const [route] = resourcesOfType(template, "AWS::ApiGatewayV2::Route");
  assert.equal(route.Properties.AuthorizationType, "CUSTOM");
  assert.equal(
    route.Properties.AuthorizerId,
    "abc123",
    "the verified bind result is what the route renders",
  );
});

test("AppTheoryHttpApi CUSTOM + HttpLambdaAuthorizer keeps its authorizer resource and one invoke permission", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "HttpApiCustomAuthorizerBinding");
  const fn = httpApiHandlerFn(stack);
  const authorizerFn = httpApiAuthorizerFunction(stack, "AuthorizerFn");
  const authorizer = new apigwv2Authorizers.HttpLambdaAuthorizer("PortalSessionAuthorizer", authorizerFn, {
    authorizerName: "portal-session",
    identitySource: ["$request.header.Authorization", "$request.header.Cookie"],
    responseTypes: [apigwv2Authorizers.HttpLambdaResponseType.SIMPLE],
    resultsCacheTtl: cdk.Duration.seconds(0),
  });
  new apptheory.AppTheoryHttpApi(stack, "HttpApi", {
    handler: fn,
    apiName: "apptheory-test",
    greedyRoutes: false,
    routes: [
      {
        path: "/v1/portal/session",
        methods: ["GET"],
        authorizer: apptheory.AppTheoryHttpApiRouteAuthorizer.CUSTOM,
        customAuthorizer: authorizer,
      },
    ],
  });
  const template = app.synth().getStackByName("HttpApiCustomAuthorizerBinding").template;

  const [route] = resourcesOfType(template, "AWS::ApiGatewayV2::Route");
  assert.equal(route.Properties.RouteKey, "GET /v1/portal/session");
  assert.equal(route.Properties.AuthorizationType, "CUSTOM");

  const authorizerLogicalIds = Object.entries(template.Resources)
    .filter(([, resource]) => resource.Type === "AWS::ApiGatewayV2::Authorizer")
    .map(([logicalId]) => logicalId);
  assert.equal(authorizerLogicalIds.length, 1, "the bind guard must not clone or re-create the authorizer");
  assert.deepEqual(
    route.Properties.AuthorizerId,
    { Ref: authorizerLogicalIds[0] },
    "the route must reference the authorizer the caller's construct created",
  );

  const rendered = template.Resources[authorizerLogicalIds[0]].Properties;
  assert.equal(rendered.AuthorizerType, "REQUEST");
  assert.equal(rendered.AuthorizerPayloadFormatVersion, "2.0");
  assert.equal(rendered.EnableSimpleResponses, true);
  assert.equal(
    rendered.AuthorizerResultTtlInSeconds,
    0,
    "resultsCacheTtl must survive the CUSTOM bind guard unaltered",
  );

  const authorizerFnLogicalId = stack.getLogicalId(authorizerFn.node.defaultChild);
  const authorizerPermissions = invokePermissionsFor(template, authorizerFnLogicalId);
  assert.equal(
    authorizerPermissions.length,
    1,
    "the authorizer Lambda gets exactly one API Gateway invoke permission, not a duplicate",
  );
  assert.equal(authorizerPermissions[0].Properties.Principal, "apigateway.amazonaws.com");
  assert.match(
    renderedString(authorizerPermissions[0].Properties.SourceArn),
    /\/authorizers\//,
    "the permission is scoped to the authorizer, not to the API",
  );

  // The baseline this must equal: the same authorizer bound straight to a raw
  // aws-apigatewayv2 route, with no AppTheory in the path.
  const baselineApp = new cdk.App();
  const baselineStack = new cdk.Stack(baselineApp, "RawHttpRouteAuthorizerBaseline");
  const baselineHandlerFn = httpApiHandlerFn(baselineStack);
  const baselineAuthorizerFn = httpApiAuthorizerFunction(baselineStack, "AuthorizerFn");
  const baselineAuthorizer = new apigwv2Authorizers.HttpLambdaAuthorizer(
    "PortalSessionAuthorizer",
    baselineAuthorizerFn,
    {
      authorizerName: "portal-session",
      identitySource: ["$request.header.Authorization", "$request.header.Cookie"],
      responseTypes: [apigwv2Authorizers.HttpLambdaResponseType.SIMPLE],
      resultsCacheTtl: cdk.Duration.seconds(0),
    },
  );
  new apigwv2.HttpRoute(baselineStack, "RawRoute", {
    httpApi: new apigwv2.HttpApi(baselineStack, "Api"),
    routeKey: apigwv2.HttpRouteKey.with("/v1/portal/session", apigwv2.HttpMethod.GET),
    integration: new apigwv2Integrations.HttpLambdaIntegration("RawIntegration", baselineHandlerFn, {
      payloadFormatVersion: apigwv2.PayloadFormatVersion.VERSION_2_0,
    }),
    authorizer: baselineAuthorizer,
  });
  const baselineTemplate = baselineApp.synth().getStackByName("RawHttpRouteAuthorizerBaseline").template;

  const baselinePermissions = invokePermissionsFor(
    baselineTemplate,
    baselineStack.getLogicalId(baselineAuthorizerFn.node.defaultChild),
  );
  assert.equal(
    baselinePermissions.length,
    1,
    "the raw CDK baseline grants exactly one authorizer invoke permission",
  );
  assert.deepEqual(
    Object.values(template.Resources).filter((resource) => resource.Type === "AWS::Lambda::Permission").length,
    Object.values(baselineTemplate.Resources).filter((resource) => resource.Type === "AWS::Lambda::Permission").length,
    "the CUSTOM bind guard must add no Lambda::Permission of its own",
  );
});

test("AppTheoryHttpApi default template stays byte-identical once CUSTOM exists", () => {
  const omitted = synthHttpApiGreedy({});
  const explicitTrue = synthHttpApiGreedy({ greedyRoutes: true });

  assert.deepEqual(httpApiRouteKeys(omitted), ["ANY /{proxy+}|NONE", "ANY /|NONE"]);
  assert.deepEqual(
    stableJson(explicitTrue),
    stableJson(omitted),
    "the new CUSTOM posture must not disturb the default greedy template",
  );
  assert.deepEqual(
    resourcesOfType(omitted, "AWS::ApiGatewayV2::Authorizer"),
    [],
    "the default template must synthesize no authorizer",
  );
});

test("AppTheoryHttpApi greedyRoutes false routes without a customAuthorizer are unchanged", () => {
  const explicitRoutes = [
    { path: "/v1/internal/knowledge-reconcile", methods: ["POST"], authorizer: apptheory.AppTheoryHttpApiRouteAuthorizer.IAM },
    { path: "/v1/public/ping", methods: ["GET"], authorizer: apptheory.AppTheoryHttpApiRouteAuthorizer.NONE },
  ];
  const template = synthHttpApiGreedy({ greedyRoutes: false, routes: explicitRoutes });
  assert.deepEqual(
    httpApiRouteKeys(template),
    ["GET /v1/public/ping|NONE", "POST /v1/internal/knowledge-reconcile|AWS_IAM"],
    "IAM and NONE still render exactly AWS_IAM and NONE",
  );
  assert.deepEqual(
    resourcesOfType(template, "AWS::ApiGatewayV2::Authorizer"),
    [],
    "IAM and NONE routes must never synthesize an authorizer",
  );

  const withGreedy = synthHttpApiGreedy({ routes: explicitRoutes });
  assert.deepEqual(
    httpApiRouteKeys(withGreedy),
    [
      "ANY /{proxy+}|NONE",
      "ANY /|NONE",
      "GET /v1/public/ping|NONE",
      "POST /v1/internal/knowledge-reconcile|AWS_IAM",
    ],
    "the default greedy template keeps its routes alongside the explicit ones",
  );
  assert.deepEqual(
    resourcesOfType(withGreedy, "AWS::ApiGatewayV2::Authorizer"),
    [],
    "the default template must still synthesize no authorizer once explicit routes are declared",
  );
});

test("AppTheoryHttpApi refuses invalid explicit-route and stage configuration", () => {
  const fnFor = (stack) => new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });

  const cases = [
    {
      name: "accessLogFormat without accessLogging",
      props: { stage: { accessLogFormat: "{}" } },
      error: /stage\.accessLogFormat requires stage\.accessLogging/,
    },
    {
      name: "explicit route without methods",
      props: { routes: [{ path: "/v1/ping", methods: [] }] },
      error: /routes entry for "\/v1\/ping" requires at least one method/,
    },
    {
      name: "explicit route with a bad method",
      props: { routes: [{ path: "/v1/ping", methods: ["FROB"] }] },
      error: /routes method must be one of/,
    },
    {
      name: "explicit route with an uppercase authorizer",
      props: { routes: [{ path: "/v1/ping", methods: ["GET"], authorizer: "IAM" }] },
      error: /routes authorizer must be AppTheoryHttpApiRouteAuthorizer\.IAM, \.NONE or \.CUSTOM/,
    },
    {
      name: "explicit route with a misspelled authorizer",
      props: { routes: [{ path: "/v1/ping", methods: ["GET"], authorizer: "iamm" }] },
      error: /routes authorizer must be AppTheoryHttpApiRouteAuthorizer\.IAM, \.NONE or \.CUSTOM/,
    },
    {
      name: "explicit route with a null authorizer",
      props: { routes: [{ path: "/v1/ping", methods: ["GET"], authorizer: null }] },
      error: /routes authorizer must be AppTheoryHttpApiRouteAuthorizer\.IAM, \.NONE or \.CUSTOM/,
    },
    {
      name: "explicit route with a numeric authorizer",
      props: { routes: [{ path: "/v1/ping", methods: ["GET"], authorizer: 1 }] },
      error: /routes authorizer must be AppTheoryHttpApiRouteAuthorizer\.IAM, \.NONE or \.CUSTOM/,
    },
    {
      name: "explicit route with an object authorizer",
      props: { routes: [{ path: "/v1/ping", methods: ["GET"], authorizer: { mode: "iam" } }] },
      error: /routes authorizer must be AppTheoryHttpApiRouteAuthorizer\.IAM, \.NONE or \.CUSTOM/,
    },
    {
      name: "explicit route with an unchecked whitespace authorizer",
      props: { routes: [{ path: "/v1/ping", methods: ["GET"], authorizer: " none " }] },
      error: /routes authorizer must be AppTheoryHttpApiRouteAuthorizer\.IAM, \.NONE or \.CUSTOM/,
    },
    {
      name: "explicit route without a leading slash",
      props: { routes: [{ path: "v1/ping", methods: ["GET"] }] },
      error: /routes path must be an absolute path/,
    },
    {
      name: "route settings without throttling",
      props: { routeSettings: { "ANY /{proxy+}": {} } },
      error: /routeSettings\["ANY \/\{proxy\+}"\] requires rateLimit or burstLimit/,
    },
    {
      name: "route settings for a route the construct does not emit",
      props: { routeSettings: { "POST /nope": { rateLimit: 5 } } },
      error: /routeSettings\["POST \/nope"\] does not match any route this construct emits/,
    },
    {
      name: "route settings for an explicit route that is not declared",
      props: { routes: [{ path: "/v1/ping", methods: ["GET"] }], routeSettings: { "POST /v1/ping": { rateLimit: 5 } } },
      error: /routeSettings\["POST \/v1\/ping"\] does not match any route this construct emits/,
    },
  ];
  for (const [index, item] of cases.entries()) {
    const app = new cdk.App();
    const stack = new cdk.Stack(app, `HttpApiInvalid${index}`);
    assert.throws(
      () => new apptheory.AppTheoryHttpApi(stack, "HttpApi", { handler: fnFor(stack), ...item.props }),
      item.error,
      item.name,
    );
  }
});

test("AppTheoryHttpApi exposes custom domain, CORS, and access logs", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });
  const cert = acm.Certificate.fromCertificateArn(
    stack,
    "Cert",
    "arn:aws:acm:us-east-1:123456789012:certificate/example",
  );

  new apptheory.AppTheoryHttpApi(stack, "HttpApi", {
    handler: fn,
    apiName: "apptheory-prod",
    cors: true,
    stage: {
      stageName: "prod",
      accessLogging: true,
      throttlingRateLimit: 100,
      throttlingBurstLimit: 200,
    },
    domain: {
      domainName: "api.example.com",
      certificate: cert,
    },
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const resources = Object.values(template.Resources ?? {});
  const api = resources.find((resource) => resource.Type === "AWS::ApiGatewayV2::Api");
  const domainName = resources.find((resource) => resource.Type === "AWS::ApiGatewayV2::DomainName");
  const apiMapping = resources.find((resource) => resource.Type === "AWS::ApiGatewayV2::ApiMapping");
  const accessLogGroup = resources.find(
    (resource) => resource.Type === "AWS::Logs::LogGroup" && resource.Properties?.RetentionInDays === 30,
  );

  assert.deepEqual(api.Properties?.CorsConfiguration?.AllowOrigins, ["*"]);
  assert.ok(domainName, "Should synthesize a custom domain");
  assert.ok(apiMapping, "Should synthesize a domain mapping");
  assert.ok(accessLogGroup, "Should synthesize finite-retention access logs");
});

test("AppTheoryHttpApi disables the default endpoint for a mutual-TLS custom domain", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });
  const cert = acm.Certificate.fromCertificateArn(
    stack,
    "Cert",
    "arn:aws:acm:us-east-1:123456789012:certificate/example",
  );

  const trustStore = s3.Bucket.fromBucketName(stack, "TrustStore", "example-truststore");

  new apptheory.AppTheoryHttpApi(stack, "HttpApi", {
    handler: fn,
    apiName: "apptheory-mtls",
    domain: {
      domainName: "api.example.com",
      certificate: cert,
      mutualTlsAuthentication: { bucket: trustStore, key: "truststore.pem" },
    },
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const api = resourcesOfType(template, "AWS::ApiGatewayV2::Api")[0];
  assert.equal(
    api.Properties?.DisableExecuteApiEndpoint,
    true,
    "an mTLS custom domain must fail closed on the default execute-api endpoint",
  );
  assert.equal(resourcesOfType(template, "AWS::ApiGatewayV2::DomainName").length, 1, "the custom domain is still created");
  assert.equal(resourcesOfType(template, "AWS::ApiGatewayV2::ApiMapping").length, 1, "the custom domain still maps the stage");
});

test("AppTheoryHttpApi keeps the default endpoint enabled without mutual TLS", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });
  const cert = acm.Certificate.fromCertificateArn(
    stack,
    "Cert",
    "arn:aws:acm:us-east-1:123456789012:certificate/example",
  );

  new apptheory.AppTheoryHttpApi(stack, "HttpApi", {
    handler: fn,
    apiName: "apptheory-domain",
    domain: {
      domainName: "api.example.com",
      certificate: cert,
    },
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const api = resourcesOfType(template, "AWS::ApiGatewayV2::Api")[0];
  assert.equal(api.Properties?.DisableExecuteApiEndpoint, undefined, "an ordinary custom domain keeps the default endpoint");
});

test("AppTheoryHttpApi rejects unsupported HTTP API WAF associations", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });

  assert.throws(
    () => new apptheory.AppTheoryHttpApi(stack, "HttpApi", { handler: fn, waf: true }),
    /HTTP APIs.*AppTheoryRestApi/,
  );
});

test("AppTheoryRestApi regional WAF uses the supported REST stage ARN shape", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });

  new apptheory.AppTheoryRestApi(stack, "RestApi", {
    handler: fn,
    apiName: "apptheory-prod",
    waf: {
      name: "apptheory-prod-waf",
      metricName: "apptheoryProdWaf",
      rateLimit: 1000,
    },
  });

  const resources = Object.values(assertions.Template.fromStack(stack).toJSON().Resources ?? {});
  const webAcl = resources.find((resource) => resource.Type === "AWS::WAFv2::WebACL");
  const webAclAssociation = resources.find((resource) => resource.Type === "AWS::WAFv2::WebACLAssociation");
  const resourceArn = renderedString(webAclAssociation.Properties?.ResourceArn);

  assert.equal(webAcl.Properties?.Scope, "REGIONAL");
  assert.ok(webAclAssociation, "Should associate regional WAF with the REST API stage");
  assert.ok(resourceArn.includes("/restapis/"), `expected REST API stage ARN, got ${resourceArn}`);
  assert.ok(!resourceArn.includes("/apis/"), `must not synthesize unsupported HTTP API stage ARN, got ${resourceArn}`);
});

test("AppTheoryRestApiRouter regional WAF can reuse an existing WebACL on the REST stage", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });

  const router = new apptheory.AppTheoryRestApiRouter(stack, "Router", {
    apiName: "apptheory-router",
    waf: { webAclArn: "arn:aws:wafv2:us-east-1:123456789012:regional/webacl/example/id" },
  });
  router.addLambdaIntegration("/{proxy+}", ["ANY"], fn);

  const resources = Object.values(assertions.Template.fromStack(stack).toJSON().Resources ?? {});
  const webAcls = resources.filter((resource) => resource.Type === "AWS::WAFv2::WebACL");
  const webAclAssociation = resources.find((resource) => resource.Type === "AWS::WAFv2::WebACLAssociation");
  const resourceArn = renderedString(webAclAssociation.Properties?.ResourceArn);

  assert.equal(webAcls.length, 0, "Should reuse the provided WebACL ARN");
  assert.equal(
    webAclAssociation.Properties?.WebACLArn,
    "arn:aws:wafv2:us-east-1:123456789012:regional/webacl/example/id",
  );
  assert.ok(resourceArn.includes("/restapis/"), `expected REST API stage ARN, got ${resourceArn}`);
  assert.ok(!resourceArn.includes("/apis/"), `must not synthesize unsupported HTTP API stage ARN, got ${resourceArn}`);
});

test("AppTheoryHttpIngestionEndpoint synthesizes expected template", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const handler = new lambda.Function(stack, "Handler", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 202, body: 'accepted' });"),
  });
  const authorizer = new lambda.Function(stack, "AuthorizerFn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ isAuthorized: true });"),
  });

  new apptheory.AppTheoryHttpIngestionEndpoint(stack, "Endpoint", {
    handler,
    authorizer,
    apiName: "apptheory-ingestion",
    endpointPath: "/evidence",
    stage: {
      stageName: "prod",
      accessLogging: true,
      throttlingRateLimit: 50,
      throttlingBurstLimit: 100,
    },
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("http-ingestion-endpoint", template);
  } else {
    expectSnapshot("http-ingestion-endpoint", template);
  }
});

test("AppTheoryHttpIngestionEndpoint scopes its invoke permission to the ingestion route by default", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const handler = new lambda.Function(stack, "Handler", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 202, body: 'accepted' });"),
  });
  const authorizer = new lambda.Function(stack, "AuthorizerFn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ isAuthorized: true });"),
  });

  new apptheory.AppTheoryHttpIngestionEndpoint(stack, "Endpoint", {
    handler,
    authorizer,
    apiName: "apptheory-ingestion",
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  assert.equal(
    lambdaPermissionCount(template),
    2,
    "Should synthesize the ingestion route permission plus the authorizer permission",
  );
  assert.deepEqual(apiScopedLambdaPermissions(template), [], "Default synthesis must not grant an API-scoped permission");
  const ingestionPermissions = lambdaPermissionEntries(template)
    .filter((entry) => entry.id.includes("IngestionHandler"));
  assert.equal(ingestionPermissions.length, 1, "Should synthesize one ingestion route permission");
  assert.equal(lambdaPermissionSourceArnResourceName(ingestionPermissions[0].sourceArn), "/*/*/ingest");
});

test("AppTheoryHttpIngestionEndpoint can use an API-scoped invoke permission", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const handler = new lambda.Function(stack, "Handler", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 202, body: 'accepted' });"),
  });
  const authorizer = new lambda.Function(stack, "AuthorizerFn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ isAuthorized: true });"),
  });

  new apptheory.AppTheoryHttpIngestionEndpoint(stack, "Endpoint", {
    handler,
    authorizer,
    apiName: "apptheory-ingestion",
    scopePermissionToRoute: false,
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  assert.equal(
    lambdaPermissionCount(template),
    2,
    "Should keep the authorizer permission while collapsing the route permission",
  );
  const [permission] = apiScopedLambdaPermissions(template);
  assert.ok(permission, "Should synthesize the CDK API-scoped permission");
  assert.equal(lambdaPermissionSourceArnResourceName(permission.sourceArn), "/*/*/*");
  assert.equal(
    lambdaPermissionEntries(template).filter((entry) => entry.id.includes("Authorizer")).length,
    1,
    "Should preserve the authorizer invoke permission",
  );
});

test("AppTheoryHttpIngestionEndpoint fails closed on invalid props", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const handler = new lambda.Function(stack, "Handler", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 202, body: 'accepted' });"),
  });
  const authorizer = new lambda.Function(stack, "AuthorizerFn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ isAuthorized: true });"),
  });

  assert.throws(
    () =>
      new apptheory.AppTheoryHttpIngestionEndpoint(stack, "MissingPath", {
        handler,
        authorizer,
        endpointPath: " ",
      }),
    /endpointPath is required/,
  );

  assert.throws(
    () =>
      new apptheory.AppTheoryHttpIngestionEndpoint(stack, "MissingHeader", {
        handler,
        authorizer,
        authorizerHeaderName: " ",
      }),
    /authorizerHeaderName is required/,
  );
});

test("AppTheoryWebSocketApi synthesizes expected template", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });

  new apptheory.AppTheoryWebSocketApi(stack, "WebSocketApi", {
    handler: fn,
    apiName: "apptheory-test",
    stageName: "dev",
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("websocket-api", template);
  } else {
    expectSnapshot("websocket-api", template);
  }
});

test("AppTheoryWebSocketApi (parity) synthesizes expected template", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });

  new apptheory.AppTheoryWebSocketApi(stack, "WebSocketApi", {
    handler: fn,
    apiName: "apptheory-test",
    stageName: "dev",
    enableConnectionTable: true,
    enableAccessLogging: true,
    accessLogRetention: logs.RetentionDays.ONE_WEEK,
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("websocket-api-parity", template);
  } else {
    expectSnapshot("websocket-api-parity", template);
  }
});

test("AppTheoryWebSocketApi (route handlers) synthesizes expected template", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const connectFn = new lambda.Function(stack, "ConnectFn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });
  const disconnectFn = new lambda.Function(stack, "DisconnectFn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });
  const defaultFn = new lambda.Function(stack, "DefaultFn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });

  new apptheory.AppTheoryWebSocketApi(stack, "WebSocketApi", {
    handler: defaultFn,
    connectHandler: connectFn,
    disconnectHandler: disconnectFn,
    defaultHandler: defaultFn,
    apiName: "apptheory-test",
    stageName: "dev",
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("websocket-api-route-handlers", template);
  } else {
    expectSnapshot("websocket-api-route-handlers", template);
  }
});

test("AppTheoryQueueProcessor synthesizes expected template", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const consumer = new lambda.Function(stack, "Consumer", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });

  new apptheory.AppTheoryQueueProcessor(stack, "Queue", { consumer });

  const template = assertions.Template.fromStack(stack).toJSON();
  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("queue-processor", template);
  } else {
    expectSnapshot("queue-processor", template);
  }
});

test("AppTheoryQueue (without DLQ) synthesizes expected template", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  new apptheory.AppTheoryQueue(stack, "Queue", {
    queueName: "apptheory-queue",
    enableDlq: false,
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("queue-only-no-dlq", template);
  } else {
    expectSnapshot("queue-only-no-dlq", template);
  }
});

test("AppTheoryQueue (with DLQ) synthesizes expected template", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  new apptheory.AppTheoryQueue(stack, "Queue", {
    queueName: "apptheory-queue",
    enableDlq: true,
    maxReceiveCount: 5,
    visibilityTimeout: cdk.Duration.seconds(60),
    dlqRetentionPeriod: cdk.Duration.days(14),
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("queue-only-with-dlq", template);
  } else {
    expectSnapshot("queue-only-with-dlq", template);
  }
});

test("AppTheoryQueue + AppTheoryQueueConsumer (full options) synthesizes expected template", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const consumer = new lambda.Function(stack, "Consumer", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });

  const queue = new apptheory.AppTheoryQueue(stack, "Queue", {
    queueName: "apptheory-queue",
    enableDlq: true,
    maxReceiveCount: 3,
    visibilityTimeout: cdk.Duration.seconds(60),
  });

  new apptheory.AppTheoryQueueConsumer(stack, "QueueConsumer", {
    queue: queue.queue,
    consumer: consumer,
    batchSize: 100,
    maxBatchingWindow: cdk.Duration.seconds(10),
    reportBatchItemFailures: true,
    maxConcurrency: 50,
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("queue-consumer-full-options", template);
  } else {
    expectSnapshot("queue-consumer-full-options", template);
  }
});

test("AppTheoryQueueProcessor (with DLQ) synthesizes expected template", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const consumer = new lambda.Function(stack, "Consumer", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });

  new apptheory.AppTheoryQueueProcessor(stack, "Queue", {
    consumer,
    queueName: "apptheory-processor-queue",
    enableDlq: true,
    maxReceiveCount: 5,
    batchSize: 50,
    maxBatchingWindow: cdk.Duration.seconds(5),
    reportBatchItemFailures: true,
    maxConcurrency: 10,
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("queue-processor-with-dlq", template);
  } else {
    expectSnapshot("queue-processor-with-dlq", template);
  }
});

test("AppTheoryQueueProcessor preserves legacy queueProps security settings", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const consumer = new lambda.Function(stack, "Consumer", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });
  const key = new kms.Key(stack, "QueueKey");

  new apptheory.AppTheoryQueueProcessor(stack, "Queue", {
    consumer,
    queueProps: {
      queueName: "secure-legacy-queue",
      visibilityTimeout: cdk.Duration.seconds(45),
      retentionPeriod: cdk.Duration.days(7),
      receiveMessageWaitTime: cdk.Duration.seconds(20),
      encryption: sqs.QueueEncryption.KMS,
      encryptionMasterKey: key,
      enforceSSL: true,
    },
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const resources = Object.values(template.Resources ?? {});
  const queue = resources.find(
    (resource) => resource.Type === "AWS::SQS::Queue" && resource.Properties?.QueueName === "secure-legacy-queue",
  );
  const queuePolicy = resources.find(
    (resource) =>
      resource.Type === "AWS::SQS::QueuePolicy" &&
      JSON.stringify(resource.Properties?.PolicyDocument ?? {}).includes("aws:SecureTransport"),
  );

  assert.ok(queue, "Should synthesize the legacy queue");
  assert.equal(queue.Properties?.MessageRetentionPeriod, 604800);
  assert.equal(queue.Properties?.VisibilityTimeout, 45);
  assert.equal(queue.Properties?.ReceiveMessageWaitTimeSeconds, 20);
  assert.ok(queue.Properties?.KmsMasterKeyId, "Should preserve legacy encryptionMasterKey");
  assert.ok(queuePolicy, "Should preserve legacy enforceSSL queue policy");
});


test("AppTheoryFunctionAlarms synthesizes expected template", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });

  new apptheory.AppTheoryFunctionAlarms(stack, "Alarms", { fn });

  const template = assertions.Template.fromStack(stack).toJSON();
  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("function-alarms", template);
  } else {
    expectSnapshot("function-alarms", template);
  }
});

test("AppTheoryRestApi synthesizes expected template", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });

  const api = new apptheory.AppTheoryRestApi(stack, "RestApi", { handler: fn, apiName: "apptheory-test" });
  api.addRoute("/sse", ["GET"], { streaming: true });

  const template = assertions.Template.fromStack(stack).toJSON();
  assertStreamingRouteStageVariable(template, "GET", "/sse");
  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("rest-api", template);
  } else {
    expectSnapshot("rest-api", template);
  }
});

test("AppTheoryRestApi can suppress test-invoke-stage permissions", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });

  const api = new apptheory.AppTheoryRestApi(stack, "RestApi", {
    handler: fn,
    apiName: "apptheory-test",
    allowTestInvoke: false,
  });
  api.addRoute("/sse", ["GET"], { streaming: true });

  const template = assertions.Template.fromStack(stack).toJSON();
  assert.equal(lambdaPermissionCount(template), 3, "Should synthesize one permission per REST method without test invoke");
  assertNoTestInvokeStagePermissions(template);
});

test("AppTheoryRestApi can use API-scoped invoke permissions", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });

  const api = new apptheory.AppTheoryRestApi(stack, "RestApi", {
    handler: fn,
    apiName: "apptheory-test",
    scopePermissionToMethod: false,
  });
  api.addRoute("/sse", ["GET"], { streaming: true });

  const template = assertions.Template.fromStack(stack).toJSON();
  assert.equal(lambdaPermissionCount(template), 1, "Should synthesize one API-scoped permission for the shared Lambda");
  assertNoTestInvokeStagePermissions(template);
});

test("AppTheoryEventBridgeHandler synthesizes expected template", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });

  new apptheory.AppTheoryEventBridgeHandler(stack, "Schedule", {
    handler: fn,
    schedule: events.Schedule.rate(cdk.Duration.minutes(5)),
    ruleName: "apptheory-test-rule",
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("eventbridge-handler", template);
  } else {
    expectSnapshot("eventbridge-handler", template);
  }
});

test("AppTheoryEventBridgeBus synthesizes expected template", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  new apptheory.AppTheoryEventBridgeBus(stack, "Bus", {
    eventBusName: "apptheory-compliance",
    description: "Compliance advisor relay bus",
    allowedAccountIds: ["111111111111", "222222222222"],
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("eventbridge-bus", template);
  } else {
    expectSnapshot("eventbridge-bus", template);
  }
});

test("AppTheoryEventBridgeBus fails closed on invalid allowlist entries", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  assert.throws(
    () =>
      new apptheory.AppTheoryEventBridgeBus(stack, "InvalidBus", {
        allowedAccountIds: ["not-an-account"],
      }),
    /12-digit AWS account IDs/,
  );

  assert.throws(
    () =>
      new apptheory.AppTheoryEventBridgeBus(stack, "DuplicateBus", {
        allowedAccountIds: ["111111111111", "111111111111"],
      }),
    /duplicate allowed account ID/,
  );
});

test("AppTheoryEventBridgeRuleTarget (schedule) synthesizes expected template", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });

  new apptheory.AppTheoryEventBridgeRuleTarget(stack, "RuleTarget", {
    handler: fn,
    schedule: events.Schedule.rate(cdk.Duration.minutes(5)),
    ruleName: "apptheory-test-rule",
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("eventbridge-rule-target-schedule", template);
  } else {
    expectSnapshot("eventbridge-rule-target-schedule", template);
  }
});

test("AppTheoryEventBridgeRuleTarget (eventPattern) synthesizes expected template", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });

  new apptheory.AppTheoryEventBridgeRuleTarget(stack, "RuleTarget", {
    handler: fn,
    eventPattern: {
      source: ["aws.s3"],
      detailType: ["Object Created"],
    },
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("eventbridge-rule-target-event-pattern", template);
  } else {
    expectSnapshot("eventbridge-rule-target-event-pattern", template);
  }
});

test("AppTheoryEventBridgeRuleTarget (eventBus + eventPattern) synthesizes expected template", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });

  const bus = new events.EventBus(stack, "Bus");

  new apptheory.AppTheoryEventBridgeRuleTarget(stack, "RuleTarget", {
    handler: fn,
    eventBus: bus,
    eventPattern: {
      source: ["com.example"],
    },
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("eventbridge-rule-target-event-bus", template);
  } else {
    expectSnapshot("eventbridge-rule-target-event-bus", template);
  }
});

test("AppTheoryEventBridgeRuleTarget (compliance beacon relay bus) synthesizes expected template", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });

  const relayBus = new apptheory.AppTheoryEventBridgeBus(stack, "RelayBus", {
    eventBusName: "compliance-advisor-relay",
    allowedAccountIds: ["111111111111"],
  });

  new apptheory.AppTheoryEventBridgeRuleTarget(stack, "RuleTarget", {
    handler: fn,
    eventBus: relayBus.eventBus,
    ruleName: "compliance-beacon-ingress",
    description: "Route compliance beacon relay events to ingestion",
    eventPattern: {
      source: ["pay-theory.compliance-beacon"],
      detailType: ["compliance.beacon.submitted"],
    },
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("eventbridge-rule-target-compliance-beacon", template);
  } else {
    expectSnapshot("eventbridge-rule-target-compliance-beacon", template);
  }
});

test("AppTheoryEventBridgeRuleTarget fails closed on invalid props", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });

  assert.throws(
    () =>
      new apptheory.AppTheoryEventBridgeRuleTarget(stack, "MissingBoth", {
        handler: fn,
      }),
    /requires exactly one of eventPattern or schedule/,
  );

  assert.throws(
    () =>
      new apptheory.AppTheoryEventBridgeRuleTarget(stack, "HasBoth", {
        handler: fn,
        schedule: events.Schedule.rate(cdk.Duration.minutes(5)),
        eventPattern: { source: ["aws.s3"] },
      }),
    /requires exactly one of eventPattern or schedule/,
  );
});

test("AppTheoryS3Ingest (bucket defaults) synthesizes expected template", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  new apptheory.AppTheoryS3Ingest(stack, "Ingest");

  const template = assertions.Template.fromStack(stack).toJSON();
  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("s3-ingest-defaults", template);
  } else {
    expectSnapshot("s3-ingest-defaults", template);
  }
});

test("AppTheoryS3Ingest (EventBridge enabled) synthesizes expected template", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  new apptheory.AppTheoryS3Ingest(stack, "Ingest", {
    enableEventBridge: true,
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("s3-ingest-eventbridge", template);
  } else {
    expectSnapshot("s3-ingest-eventbridge", template);
  }
});

test("AppTheoryS3Ingest (SQS notifications + filters) synthesizes expected template", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  new apptheory.AppTheoryS3Ingest(stack, "Ingest", {
    queueProps: {
      queueName: "import-ingest",
      enableDlq: true,
    },
    prefixes: ["incoming/"],
    suffixes: [".csv", ".json"],
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("s3-ingest-sqs-filters", template);
  } else {
    expectSnapshot("s3-ingest-sqs-filters", template);
  }
});


test("AppTheoryVectorIndex (bucket/index/env/grants) synthesizes expected template", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });

  const vectorIndex = new apptheory.AppTheoryVectorIndex(stack, "VectorIndex", {
    vectorBucketName: "apptheory-vectors",
    indexName: "semantic",
    dimension: 3,
    nonFilterableMetadataKeys: ["content", "content", "  "],
  });

  vectorIndex.bindEnvironment(fn, { includeEmbedding: true });
  vectorIndex.grantQuery(fn);
  vectorIndex.grantWriteVectors(fn);
  vectorIndex.grantBedrockInvokeModel(fn);

  assert.equal(vectorIndex.vectorBucketName, "apptheory-vectors");
  assert.equal(vectorIndex.indexName, "semantic");
  assert.equal(vectorIndex.dimension, 3);

  const template = assertions.Template.fromStack(stack).toJSON();
  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("vector-index-basic", template);
  } else {
    expectSnapshot("vector-index-basic", template);
  }
});

function bedrockInvokeModelStatements(template) {
  return resourcesOfType(template, "AWS::IAM::Policy")
    .flatMap((policy) => policy.Properties?.PolicyDocument?.Statement ?? [])
    .filter((statement) => [statement.Action].flat().includes("bedrock:InvokeModel"));
}

test("AppTheoryVectorIndex scopes the default Bedrock InvokeModel grant to the configured Titan model", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });
  const vectorIndex = new apptheory.AppTheoryVectorIndex(stack, "VectorIndex", {
    indexName: "semantic",
    dimension: 3,
  });

  vectorIndex.grantBedrockInvokeModel(fn);

  const template = assertions.Template.fromStack(stack).toJSON();
  const statements = bedrockInvokeModelStatements(template);
  assert.equal(statements.length, 1, "Should synthesize exactly one bedrock:InvokeModel statement");
  assert.ok(
    !JSON.stringify(statements[0].Resource).includes('"*"'),
    "the default grant must not scope the model to a wildcard",
  );
  const rendered = renderedString(statements[0].Resource);
  assert.match(rendered, /^arn:/, "the default grant must be a concrete ARN");
  assert.match(
    rendered,
    /foundation-model\/amazon\.titan-embed-text-v2:0$/,
    "the default grant must target the configured Titan embedding model",
  );
});

test("AppTheoryVectorIndex honors an explicit wildcard Bedrock InvokeModel opt-in", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });
  const vectorIndex = new apptheory.AppTheoryVectorIndex(stack, "VectorIndex", {
    indexName: "semantic",
    dimension: 3,
  });

  vectorIndex.grantBedrockInvokeModel(fn, "*");

  const template = assertions.Template.fromStack(stack).toJSON();
  const statements = bedrockInvokeModelStatements(template);
  assert.equal(statements.length, 1, "Should synthesize exactly one bedrock:InvokeModel statement");
  assert.equal(statements[0].Resource, "*", "an explicit wildcard must still be honored");
});

test("AppTheoryVectorIndex generated bucket names are usable by indexes", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  new apptheory.AppTheoryVectorIndex(stack, "VectorIndex", {
    indexName: "semantic",
    dimension: 3,
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const bucket = Object.values(template.Resources ?? {}).find(
    (resource) => resource.Type === "AWS::S3Vectors::VectorBucket",
  );
  const index = Object.values(template.Resources ?? {}).find(
    (resource) => resource.Type === "AWS::S3Vectors::Index",
  );
  assert.ok(bucket, "expected vector bucket resource");
  assert.ok(index, "expected vector index resource");
  const bucketName = bucket.Properties?.VectorBucketName;
  assert.equal(typeof bucketName, "string");
  assert.ok(bucketName.length >= 3 && bucketName.length <= 63, `invalid bucket name length: ${bucketName}`);
  assert.match(bucketName, /^[a-z0-9][a-z0-9-]*[a-z0-9]$/);
  assert.equal(index.Properties?.VectorBucketName, bucketName);
});

test("AppTheoryVectorIndex fails closed for invalid bucket/index props", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  assert.throws(
    () =>
      new apptheory.AppTheoryVectorIndex(stack, "MissingIndex", {
        dimension: 3,
      }),
    /requires indexName/,
  );

  assert.throws(
    () =>
      new apptheory.AppTheoryVectorIndex(stack, "BadDimension", {
        indexName: "semantic",
        dimension: 0,
      }),
    /requires positive integer dimension/,
  );

  assert.throws(
    () =>
      new apptheory.AppTheoryVectorIndex(stack, "MissingExisting", {
        createVectorBucket: false,
        indexName: "semantic",
        dimension: 3,
      }),
    /requires existingVectorBucketName/,
  );
});

test("AppTheoryVectorIndex omits encryption configuration when no key is provided", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  new apptheory.AppTheoryVectorIndex(stack, "VectorIndex", {
    indexName: "semantic",
    dimension: 3,
  });

  const template = assertions.Template.fromStack(stack);
  const buckets = template.findResources("AWS::S3Vectors::VectorBucket");
  const indexes = template.findResources("AWS::S3Vectors::Index");
  assert.equal(Object.keys(buckets).length, 1, "expected one vector bucket resource");
  assert.equal(Object.keys(indexes).length, 1, "expected one vector index resource");
  for (const resource of [...Object.values(buckets), ...Object.values(indexes)]) {
    assert.equal(
      resource.Properties?.EncryptionConfiguration,
      undefined,
      "no-key AppTheoryVectorIndex must not emit EncryptionConfiguration so the S3 Vectors service default applies without replacing deployed resources",
    );
  }
});

test("AppTheoryVectorIndex emits SSE-KMS encryption configuration when a key is provided", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");
  const key = new kms.Key(stack, "VectorKey");

  new apptheory.AppTheoryVectorIndex(stack, "VectorIndex", {
    indexName: "semantic",
    dimension: 3,
    encryptionKey: key,
  });

  const template = assertions.Template.fromStack(stack);
  const bucket = Object.values(template.findResources("AWS::S3Vectors::VectorBucket"))[0];
  const index = Object.values(template.findResources("AWS::S3Vectors::Index"))[0];
  assert.equal(bucket.Properties?.EncryptionConfiguration?.SseType, "aws:kms");
  assert.equal(index.Properties?.EncryptionConfiguration?.SseType, "aws:kms");
  assert.ok(bucket.Properties?.EncryptionConfiguration?.KmsKeyArn, "bucket must carry the KMS key ARN");
  assert.ok(index.Properties?.EncryptionConfiguration?.KmsKeyArn, "index must carry the KMS key ARN");
});

test("AppTheoryVectorIndex existing-bucket mode omits encryption configuration without a key", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  new apptheory.AppTheoryVectorIndex(stack, "VectorIndex", {
    createVectorBucket: false,
    existingVectorBucketName: "existing-vectors",
    indexName: "semantic",
    dimension: 3,
  });

  const template = assertions.Template.fromStack(stack);
  assert.equal(
    Object.keys(template.findResources("AWS::S3Vectors::VectorBucket")).length,
    0,
    "existing-bucket mode must not create a vector bucket",
  );
  const index = Object.values(template.findResources("AWS::S3Vectors::Index"))[0];
  assert.equal(index.Properties?.EncryptionConfiguration, undefined);
});

test("AppTheoryKinesisStream (on-demand) synthesizes expected template", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const stream = new apptheory.AppTheoryKinesisStream(stack, "Stream", {
    streamName: "apptheory-events",
    mode: kinesis.StreamMode.ON_DEMAND,
    retentionPeriod: cdk.Duration.hours(48),
    encryption: kinesis.StreamEncryption.MANAGED,
  });

  assert.ok(stream.stream);
  assert.ok(stream.streamArn);
  assert.ok(stream.streamName);

  const template = assertions.Template.fromStack(stack).toJSON();
  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("kinesis-stream-on-demand", template);
  } else {
    expectSnapshot("kinesis-stream-on-demand", template);
  }
});

test("AppTheoryKinesisStream (provisioned) synthesizes expected template", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  new apptheory.AppTheoryKinesisStream(stack, "Stream", {
    streamName: "apptheory-provisioned-events",
    mode: kinesis.StreamMode.PROVISIONED,
    shardCount: 2,
    retentionPeriod: cdk.Duration.days(7),
    encryption: kinesis.StreamEncryption.MANAGED,
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("kinesis-stream-provisioned", template);
  } else {
    expectSnapshot("kinesis-stream-provisioned", template);
  }
});

test("AppTheoryKinesisStream (KMS, removal policy, grants) synthesizes expected template", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const key = new kms.Key(stack, "Key");
  const reader = new iam.Role(stack, "Reader", { assumedBy: new iam.ServicePrincipal("lambda.amazonaws.com") });
  const writer = new iam.Role(stack, "Writer", { assumedBy: new iam.ServicePrincipal("lambda.amazonaws.com") });
  const readWriter = new iam.Role(stack, "ReadWriter", { assumedBy: new iam.ServicePrincipal("lambda.amazonaws.com") });

  const stream = new apptheory.AppTheoryKinesisStream(stack, "Stream", {
    streamName: "apptheory-secure-events",
    mode: kinesis.StreamMode.PROVISIONED,
    shardCount: 1,
    retentionPeriod: cdk.Duration.days(3),
    encryption: kinesis.StreamEncryption.KMS,
    encryptionKey: key,
    removalPolicy: cdk.RemovalPolicy.DESTROY,
    grantReadTo: [reader],
    grantWriteTo: [writer],
  });
  stream.grantReadWrite(readWriter);

  const template = assertions.Template.fromStack(stack).toJSON();
  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("kinesis-stream-kms-removal-policy-grants", template);
  } else {
    expectSnapshot("kinesis-stream-kms-removal-policy-grants", template);
  }
});

test("AppTheoryKinesisStream wraps imported streams without replacement resources", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack", {
    env: { account: "111111111111", region: "us-east-1" },
  });

  const role = new iam.Role(stack, "Reader", { assumedBy: new iam.ServicePrincipal("lambda.amazonaws.com") });
  const imported = kinesis.Stream.fromStreamArn(
    stack,
    "Imported",
    "arn:aws:kinesis:us-east-1:111111111111:stream/existing-events",
  );

  const wrapped = new apptheory.AppTheoryKinesisStream(stack, "Stream", {
    stream: imported,
    grantReadTo: [role],
  });

  assert.equal(wrapped.streamArn, imported.streamArn);
  assert.equal(wrapped.streamName, imported.streamName);

  const template = assertions.Template.fromStack(stack).toJSON();
  const kinesisResources = Object.values(template.Resources ?? {}).filter(
    (resource) => resource.Type === "AWS::Kinesis::Stream",
  );
  assert.equal(kinesisResources.length, 0, "Imported streams must not synthesize replacement stream resources");

  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("kinesis-stream-imported", template);
  } else {
    expectSnapshot("kinesis-stream-imported", template);
  }
});

test("AppTheoryKinesisStream fails closed on invalid props", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");
  const imported = kinesis.Stream.fromStreamArn(
    stack,
    "Imported",
    "arn:aws:kinesis:us-east-1:111111111111:stream/existing-events",
  );
  const key = new kms.Key(stack, "Key");

  assert.throws(
    () =>
      new apptheory.AppTheoryKinesisStream(stack, "ImportedWithCreateProps", {
        stream: imported,
        streamName: "replacement",
      }),
    /does not allow create-time properties/,
  );

  assert.throws(
    () =>
      new apptheory.AppTheoryKinesisStream(stack, "OnDemandWithShardCount", {
        mode: kinesis.StreamMode.ON_DEMAND,
        shardCount: 2,
      }),
    /requires mode PROVISIONED/,
  );

  assert.throws(
    () =>
      new apptheory.AppTheoryKinesisStream(stack, "InvalidShardCount", {
        mode: kinesis.StreamMode.PROVISIONED,
        shardCount: 0,
      }),
    /positive integer/,
  );

  assert.throws(
    () =>
      new apptheory.AppTheoryKinesisStream(stack, "KmsWithoutKey", {
        encryption: kinesis.StreamEncryption.KMS,
      }),
    /requires encryptionKey/,
  );

  assert.throws(
    () =>
      new apptheory.AppTheoryKinesisStream(stack, "ManagedWithKey", {
        encryption: kinesis.StreamEncryption.MANAGED,
        encryptionKey: key,
      }),
    /only supports encryptionKey/,
  );

  assert.throws(
    () =>
      new apptheory.AppTheoryKinesisStream(stack, "Unencrypted", {
        encryption: kinesis.StreamEncryption.UNENCRYPTED,
      }),
    /requires stream encryption/,
  );
});

test("AppTheoryKinesisStreamMapping synthesizes partial batch failures and read grant", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });
  const stream = new apptheory.AppTheoryKinesisStream(stack, "Stream", {
    streamName: "apptheory-events",
  });

  new apptheory.AppTheoryKinesisStreamMapping(stack, "Mapping", {
    consumer: fn,
    stream: stream.stream,
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const eventSourceMappings = Object.values(template.Resources ?? {}).filter(
    (resource) => resource.Type === "AWS::Lambda::EventSourceMapping",
  );
  assert.equal(eventSourceMappings.length, 1);
  assert.equal(eventSourceMappings[0].Properties?.StartingPosition, "LATEST");
  assert.deepEqual(eventSourceMappings[0].Properties?.FunctionResponseTypes, ["ReportBatchItemFailures"]);

  const actions = iamPolicyActions(template);
  assert.ok(actions.includes("kinesis:GetRecords"), "Mapping should grant Kinesis read access");
  assert.ok(actions.includes("kinesis:GetShardIterator"), "Mapping should grant Kinesis iterator access");
  assert.equal(actions.includes("kinesis:PutRecord"), false, "Mapping must not grant Kinesis write access");
  assert.equal(actions.includes("kinesis:PutRecords"), false, "Mapping must not grant Kinesis write access");

  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("kinesis-stream-mapping", template);
  } else {
    expectSnapshot("kinesis-stream-mapping", template);
  }
});

test("AppTheoryKinesisStreamMapping passes representative stream options", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack", {
    env: { account: "111111111111", region: "us-east-1" },
  });

  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });
  const stream = kinesis.Stream.fromStreamArn(
    stack,
    "Imported",
    "arn:aws:kinesis:us-east-1:111111111111:stream/existing-events",
  );

  new apptheory.AppTheoryKinesisStreamMapping(stack, "Mapping", {
    consumer: fn,
    stream,
    startingPosition: lambda.StartingPosition.AT_TIMESTAMP,
    startingPositionTimestamp: 1710000000,
    batchSize: 250,
    maxBatchingWindow: cdk.Duration.seconds(30),
    retryAttempts: 3,
    maxRecordAge: cdk.Duration.hours(2),
    bisectBatchOnError: true,
    parallelizationFactor: 2,
    reportBatchItemFailures: true,
    tumblingWindow: cdk.Duration.minutes(1),
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("kinesis-stream-mapping-options", template);
  } else {
    expectSnapshot("kinesis-stream-mapping-options", template);
  }
});

test("AppTheoryKinesisStreamMapping routes discarded records to an SNS on-failure destination", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack", {
    env: { account: "111111111111", region: "us-east-1" },
  });

  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });
  const stream = kinesis.Stream.fromStreamArn(
    stack,
    "Imported",
    "arn:aws:kinesis:us-east-1:111111111111:stream/existing-events",
  );
  const topic = new sns.Topic(stack, "OnFailure", { topicName: "apptheory-kinesis-on-failure" });

  new apptheory.AppTheoryKinesisStreamMapping(stack, "Mapping", {
    consumer: fn,
    stream,
    retryAttempts: 5,
    maxRecordAge: cdk.Duration.hours(6),
    bisectBatchOnError: true,
    onFailure: new lambdaEventSources.SnsDlq(topic),
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const mappings = resourcesOfType(template, "AWS::Lambda::EventSourceMapping");
  assert.equal(mappings.length, 1);
  assert.equal(mappings[0].Properties?.MaximumRetryAttempts, 5);
  assert.equal(mappings[0].Properties?.BisectBatchOnFunctionError, true);
  assert.deepEqual(mappings[0].Properties?.DestinationConfig?.OnFailure, {
    Destination: stack.resolve(topic.topicArn),
  });

  const snsActions = iamPolicyActions(template).filter((action) => action.startsWith("sns:"));
  assert.deepEqual(snsActions, ["sns:Publish"], "on-failure destination must grant exactly sns:Publish");
  const sqsActions = iamPolicyActions(template).filter((action) => action.startsWith("sqs:"));
  assert.deepEqual(sqsActions, [], "an SNS destination must not grant SQS permissions");

  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("kinesis-stream-mapping-on-failure-sns", template);
  } else {
    expectSnapshot("kinesis-stream-mapping-on-failure-sns", template);
  }
});

test("AppTheoryKinesisStreamMapping routes discarded records to an SQS on-failure destination", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack", {
    env: { account: "111111111111", region: "us-east-1" },
  });

  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });
  const stream = kinesis.Stream.fromStreamArn(
    stack,
    "Imported",
    "arn:aws:kinesis:us-east-1:111111111111:stream/existing-events",
  );
  const queue = new sqs.Queue(stack, "OnFailure", { queueName: "apptheory-kinesis-on-failure" });

  new apptheory.AppTheoryKinesisStreamMapping(stack, "Mapping", {
    consumer: fn,
    stream,
    retryAttempts: 0,
    bisectBatchOnError: true,
    onFailure: new lambdaEventSources.SqsDlq(queue),
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const mappings = resourcesOfType(template, "AWS::Lambda::EventSourceMapping");
  assert.deepEqual(mappings[0].Properties?.DestinationConfig?.OnFailure, {
    Destination: stack.resolve(queue.queueArn),
  });

  // CDK's SqsDlq binds with queue.grantSendMessages, which grants sqs:SendMessage plus the two
  // read-only metadata actions CDK always pairs with it. Nothing that consumes, purges, or deletes
  // from the destination queue is granted.
  const sqsActions = iamPolicyActions(template).filter((action) => action.startsWith("sqs:"));
  assert.deepEqual(
    sqsActions.slice().sort(),
    ["sqs:GetQueueAttributes", "sqs:GetQueueUrl", "sqs:SendMessage"],
    "on-failure destination must grant only send rights on the destination queue",
  );
});

test("AppTheoryKinesisStreamMapping accepts an on-failure destination while retries stay unbounded", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack", {
    env: { account: "111111111111", region: "us-east-1" },
  });

  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });
  const stream = kinesis.Stream.fromStreamArn(
    stack,
    "Imported",
    "arn:aws:kinesis:us-east-1:111111111111:stream/existing-events",
  );
  const queue = new sqs.Queue(stack, "OnFailure", { queueName: "apptheory-kinesis-on-failure" });

  // AWS Lambda accepts an unbounded retry policy together with an on-failure destination: the
  // destination simply receives nothing until retries are exhausted or the record ages out. The
  // construct documents that semantics rather than rejecting the combination.
  new apptheory.AppTheoryKinesisStreamMapping(stack, "Mapping", {
    consumer: fn,
    stream,
    onFailure: new lambdaEventSources.SqsDlq(queue),
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const mappings = resourcesOfType(template, "AWS::Lambda::EventSourceMapping");
  assert.equal(mappings[0].Properties?.MaximumRetryAttempts, undefined);
  assert.equal(mappings[0].Properties?.MaximumRecordAgeInSeconds, undefined);
  assert.ok(mappings[0].Properties?.DestinationConfig?.OnFailure, "destination is still configured");
});

test("AppTheoryKinesisStreamMapping rejects an on-failure destination that is not an event source DLQ", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");
  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });
  const stream = new apptheory.AppTheoryKinesisStream(stack, "Stream");

  assert.throws(
    () =>
      new apptheory.AppTheoryKinesisStreamMapping(stack, "Mapping", {
        consumer: fn,
        stream: stream.stream,
        onFailure: {},
      }),
    /AppTheoryKinesisStreamMapping requires onFailure to be a lambda\.IEventSourceDlq/,
  );
});

test("AppTheoryKinesisStreamMapping documents full-record S3 on-failure delivery", () => {
  const declarations = fs
    .readFileSync(path.join(__dirname, "..", "lib", "kinesis-stream-mapping.d.ts"), "utf-8")
    .split("\n")
    .map((line) => line.replace(/^\s*\*?\s?/, ""))
    .join(" ");

  assert.match(
    declarations,
    /An Amazon S3 destination \(`S3OnFailureDestination`\) receives the full records, including their payloads/,
    "the generated declarations must state that an S3 on-failure destination receives the full records",
  );
  assert.doesNotMatch(
    declarations,
    /receives metadata about the discarded batch, not the records themselves/,
    "the stale metadata-only claim must be gone",
  );
});

test("AppTheoryKinesisStreamMapping omits the on-failure destination by default", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");
  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });
  const stream = new apptheory.AppTheoryKinesisStream(stack, "Stream");

  new apptheory.AppTheoryKinesisStreamMapping(stack, "Mapping", { consumer: fn, stream: stream.stream });

  const template = assertions.Template.fromStack(stack).toJSON();
  const mappings = resourcesOfType(template, "AWS::Lambda::EventSourceMapping");
  assert.equal(mappings[0].Properties?.DestinationConfig, undefined);
});

test("AppTheoryKinesisStreamMapping fails closed on timestamp mismatch", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");
  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });
  const stream = new apptheory.AppTheoryKinesisStream(stack, "Stream");

  assert.throws(
    () =>
      new apptheory.AppTheoryKinesisStreamMapping(stack, "MissingTimestamp", {
        consumer: fn,
        stream: stream.stream,
        startingPosition: lambda.StartingPosition.AT_TIMESTAMP,
      }),
    /requires startingPositionTimestamp/,
  );

  assert.throws(
    () =>
      new apptheory.AppTheoryKinesisStreamMapping(stack, "UnexpectedTimestamp", {
        consumer: fn,
        stream: stream.stream,
        startingPositionTimestamp: 1710000000,
      }),
    /only supports startingPositionTimestamp/,
  );
});

test("AppTheoryCloudWatchLogsDestination (account allowlist) synthesizes narrow destination", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack", {
    env: { account: "999999999999", region: "us-east-1" },
  });
  const stream = new apptheory.AppTheoryKinesisStream(stack, "Stream", {
    streamName: "apptheory-events",
  });

  new apptheory.AppTheoryCloudWatchLogsDestination(stack, "LogsDestination", {
    stream: stream.stream,
    destinationName: "apptheory-central-logs",
    allowedSourceAccounts: ["111111111111", "222222222222"],
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const resources = Object.values(template.Resources ?? {});
  const destinations = resources.filter((resource) => resource.Type === "AWS::Logs::Destination");
  const roles = resources.filter((resource) => resource.Type === "AWS::IAM::Role");

  assert.equal(destinations.length, 1, "Should synthesize one CloudWatch Logs destination");
  assert.equal(destinations[0].Properties?.DestinationName, "apptheory-central-logs");
  assert.ok(destinations[0].Properties?.TargetArn, "Destination should target the Kinesis stream");
  assert.ok(destinations[0].Properties?.RoleArn, "Destination should use the service role");

  const destinationPolicy = renderedString(destinations[0].Properties?.DestinationPolicy);
  assert.match(destinationPolicy, /logs:PutSubscriptionFilter/);
  assert.match(destinationPolicy, /111111111111/);
  assert.match(destinationPolicy, /222222222222/);
  assert.doesNotMatch(destinationPolicy, /"Principal":"\*"/);
  assert.doesNotMatch(destinationPolicy, /kinesis:\*/);

  assert.equal(roles.length, 1, "Should synthesize one CloudWatch Logs service role");
  const assumeRole = roles[0].Properties?.AssumeRolePolicyDocument?.Statement ?? [];
  assert.equal(assumeRole.length, 1);
  assert.deepEqual(assumeRole[0].Principal, { Service: "logs.amazonaws.com" });
  assert.deepEqual(assumeRole[0].Condition?.StringLike?.["aws:SourceArn"], [
    { "Fn::Join": ["", ["arn:", { Ref: "AWS::Partition" }, ":logs:us-east-1:999999999999:*"]] },
    { "Fn::Join": ["", ["arn:", { Ref: "AWS::Partition" }, ":logs:us-east-1:111111111111:*"]] },
    { "Fn::Join": ["", ["arn:", { Ref: "AWS::Partition" }, ":logs:us-east-1:222222222222:*"]] },
  ]);

  const actions = iamPolicyActions(template);
  assert.ok(actions.includes("kinesis:PutRecord"), "Service role should be able to write records");
  assert.equal(
    actions.includes("kinesis:PutRecords"),
    false,
    "Service role should grant only the documented PutRecord operation",
  );
  assert.equal(
    actions.includes("kinesis:ListShards"),
    false,
    "Service role must not receive Kinesis read/list permissions",
  );
  assert.equal(actions.includes("kinesis:*"), false, "Service role must not receive broad Kinesis permissions");
  assert.equal(actions.includes("logs:PutSubscriptionFilter"), false, "Service role must not write destination policies");

  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("cloudwatch-logs-destination-account-allowlist", template);
  } else {
    expectSnapshot("cloudwatch-logs-destination-account-allowlist", template);
  }
});

test("AppTheoryCloudWatchLogsDestination (organization allowlist) constrains wildcard principal", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack", {
    env: { account: "999999999999", region: "us-east-1" },
  });
  const stream = new apptheory.AppTheoryKinesisStream(stack, "Stream", {
    streamName: "apptheory-org-events",
  });

  new apptheory.AppTheoryCloudWatchLogsDestination(stack, "LogsDestination", {
    stream: stream.stream,
    destinationName: "apptheory-org-logs",
    allowedOrganizationIds: ["o-abcdef1234"],
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const resources = Object.values(template.Resources ?? {});
  const destination = resources.find((resource) => resource.Type === "AWS::Logs::Destination");
  const role = resources.find((resource) => resource.Type === "AWS::IAM::Role");

  assert.ok(destination, "Should synthesize a CloudWatch Logs destination");
  const destinationPolicy = renderedString(destination.Properties?.DestinationPolicy);
  assert.match(destinationPolicy, /"Principal":"\*"/);
  assert.match(destinationPolicy, /aws:PrincipalOrgID/);
  assert.match(destinationPolicy, /o-abcdef1234/);
  assert.match(destinationPolicy, /logs:PutSubscriptionFilter/);

  assert.ok(role, "Should synthesize the CloudWatch Logs service role");
  const assumeRole = role.Properties?.AssumeRolePolicyDocument?.Statement ?? [];
  assert.equal(assumeRole.length, 2);
  assert.deepEqual(assumeRole[1].Principal, { Service: "logs.amazonaws.com" });
  assert.deepEqual(assumeRole[1].Condition, {
    StringEquals: {
      "aws:SourceOrgID": ["o-abcdef1234"],
    },
  });

  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("cloudwatch-logs-destination-organization-allowlist", template);
  } else {
    expectSnapshot("cloudwatch-logs-destination-organization-allowlist", template);
  }
});

test("AppTheoryCloudWatchLogsDestination fails closed without an allowlist", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");
  const stream = new apptheory.AppTheoryKinesisStream(stack, "Stream");

  assert.throws(
    () =>
      new apptheory.AppTheoryCloudWatchLogsDestination(stack, "MissingAllowlist", {
        stream: stream.stream,
      }),
    /requires allowedSourceAccounts and\/or allowedOrganizationIds/,
  );

  assert.throws(
    () =>
      new apptheory.AppTheoryCloudWatchLogsDestination(stack, "EmptyAllowlist", {
        stream: stream.stream,
        allowedSourceAccounts: [],
        allowedOrganizationIds: [],
      }),
    /requires allowedSourceAccounts and\/or allowedOrganizationIds/,
  );

  assert.throws(
    () =>
      new apptheory.AppTheoryCloudWatchLogsDestination(stack, "EmptyAccount", {
        stream: stream.stream,
        allowedSourceAccounts: [" "],
      }),
    /allowedSourceAccounts cannot contain empty values/,
  );

  assert.throws(
    () =>
      new apptheory.AppTheoryCloudWatchLogsDestination(stack, "InvalidOrg", {
        stream: stream.stream,
        allowedOrganizationIds: ["not-an-org"],
      }),
    /allowedOrganizationIds must contain AWS Organization IDs/,
  );
});

test("AppTheoryCloudWatchLogsSubscription (log group reference) synthesizes source filter", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack", {
    env: { account: "111111111111", region: "us-east-1" },
  });
  const logGroup = new logs.LogGroup(stack, "SourceLogGroup", {
    logGroupName: "/apptheory/source",
  });
  const deliveryRole = new iam.Role(stack, "DeliveryRole", {
    assumedBy: new iam.ServicePrincipal("logs.amazonaws.com"),
  });

  new apptheory.AppTheoryCloudWatchLogsSubscription(stack, "SourceSubscription", {
    logGroup,
    destinationArn: "arn:aws:kinesis:us-east-1:111111111111:stream/app-events",
    filterPatternText: "",
    role: deliveryRole,
    filterName: "all-source-events",
    distribution: logs.Distribution.RANDOM,
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const subscriptionEntries = Object.entries(template.Resources ?? {}).filter(
    ([, resource]) => resource.Type === "AWS::Logs::SubscriptionFilter",
  );
  const logGroupEntries = Object.entries(template.Resources ?? {}).filter(
    ([, resource]) => resource.Type === "AWS::Logs::LogGroup",
  );
  const roleEntries = Object.entries(template.Resources ?? {}).filter(
    ([, resource]) => resource.Type === "AWS::IAM::Role",
  );

  assert.equal(subscriptionEntries.length, 1, "Should synthesize one subscription filter");
  assert.equal(logGroupEntries.length, 1, "Should synthesize one source log group");
  assert.equal(roleEntries.length, 1, "Should use only the caller-provided delivery role");

  const [subscriptionId, subscription] = subscriptionEntries[0];
  const [logGroupId] = logGroupEntries[0];
  const [roleId] = roleEntries[0];

  assert.match(subscriptionId, /SourceSubscriptionSubscriptionFilter/);
  assert.deepEqual(subscription.Properties?.LogGroupName, { Ref: logGroupId });
  assert.equal(subscription.Properties?.DestinationArn, "arn:aws:kinesis:us-east-1:111111111111:stream/app-events");
  assert.equal(subscription.Properties?.FilterPattern, "");
  assert.equal(subscription.Properties?.FilterName, "all-source-events");
  assert.equal(subscription.Properties?.Distribution, "Random");
  assert.deepEqual(subscription.Properties?.RoleArn, { "Fn::GetAtt": [roleId, "Arn"] });
});

test("AppTheoryCloudWatchLogsSubscription supports caller-owned destination configs", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack", {
    env: { account: "111111111111", region: "us-east-1" },
  });
  const configs = [
    {
      id: "LambdaSubscription",
      logGroupName: "/app/lambda",
      destinationArn: "arn:aws:lambda:us-east-1:111111111111:function:logs-processor",
      filterPatternText: '{ $.level = "info" }',
    },
    {
      id: "KinesisSubscription",
      logGroupName: "/app/kinesis",
      destinationArn: "arn:aws:kinesis:us-east-1:111111111111:stream/app-events",
      filterPattern: logs.FilterPattern.allEvents(),
      roleArn: "arn:aws:iam::111111111111:role/logs-to-kinesis",
      distribution: logs.Distribution.BY_LOG_STREAM,
    },
    {
      id: "FirehoseSubscription",
      logGroupName: "/app/firehose",
      destinationArn: "arn:aws:firehose:us-east-1:111111111111:deliverystream/app-events",
      filterPatternText: "?audit",
      roleArn: "arn:aws:iam::111111111111:role/logs-to-firehose",
    },
    {
      id: "CrossAccountSubscription",
      logGroupName: "/app/cross-account",
      destinationArn: "arn:aws:logs:us-east-1:999999999999:destination:shared-app-logs",
      filterPattern: logs.FilterPattern.literal('{ $.service = "api" }'),
      filterName: "shared-api-events",
    },
  ];

  for (const config of configs) {
    const { id, ...subscriptionProps } = config;
    new apptheory.AppTheoryCloudWatchLogsSubscription(stack, id, subscriptionProps);
  }

  const template = assertions.Template.fromStack(stack).toJSON();
  const subscriptions = resourcesOfType(template, "AWS::Logs::SubscriptionFilter");
  assert.equal(subscriptions.length, configs.length, "Should synthesize one subscription per caller config");

  const byLogGroupName = new Map(
    subscriptions.map((subscription) => [subscription.Properties?.LogGroupName, subscription]),
  );
  const lambdaSubscription = byLogGroupName.get("/app/lambda");
  const kinesisSubscription = byLogGroupName.get("/app/kinesis");
  const firehoseSubscription = byLogGroupName.get("/app/firehose");
  const crossAccountSubscription = byLogGroupName.get("/app/cross-account");

  assert.equal(lambdaSubscription?.Properties?.DestinationArn, configs[0].destinationArn);
  assert.equal(lambdaSubscription?.Properties?.FilterPattern, '{ $.level = "info" }');
  assert.equal(lambdaSubscription?.Properties?.RoleArn, undefined);

  assert.equal(kinesisSubscription?.Properties?.DestinationArn, configs[1].destinationArn);
  assert.equal(kinesisSubscription?.Properties?.FilterPattern, "");
  assert.equal(kinesisSubscription?.Properties?.RoleArn, configs[1].roleArn);
  assert.equal(kinesisSubscription?.Properties?.Distribution, "ByLogStream");

  assert.equal(firehoseSubscription?.Properties?.DestinationArn, configs[2].destinationArn);
  assert.equal(firehoseSubscription?.Properties?.FilterPattern, "?audit");
  assert.equal(firehoseSubscription?.Properties?.RoleArn, configs[2].roleArn);

  assert.equal(crossAccountSubscription?.Properties?.DestinationArn, configs[3].destinationArn);
  assert.equal(crossAccountSubscription?.Properties?.FilterPattern, '{ $.service = "api" }');
  assert.equal(crossAccountSubscription?.Properties?.FilterName, "shared-api-events");
  assert.equal(crossAccountSubscription?.Properties?.RoleArn, undefined);
});

test("AppTheoryCloudWatchLogsSubscription fails closed for ambiguous props", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");
  const logGroup = new logs.LogGroup(stack, "SourceLogGroup");
  const deliveryRole = new iam.Role(stack, "DeliveryRole", {
    assumedBy: new iam.ServicePrincipal("logs.amazonaws.com"),
  });

  assert.throws(
    () =>
      new apptheory.AppTheoryCloudWatchLogsSubscription(stack, "MissingLogGroup", {
        destinationArn: "arn:aws:lambda:us-east-1:111111111111:function:logs-processor",
        filterPatternText: "",
      }),
    /requires exactly one of logGroup or logGroupName/,
  );

  assert.throws(
    () =>
      new apptheory.AppTheoryCloudWatchLogsSubscription(stack, "BothLogGroupInputs", {
        logGroup,
        logGroupName: "/app/logs",
        destinationArn: "arn:aws:lambda:us-east-1:111111111111:function:logs-processor",
        filterPatternText: "",
      }),
    /requires exactly one of logGroup or logGroupName/,
  );

  assert.throws(
    () =>
      new apptheory.AppTheoryCloudWatchLogsSubscription(stack, "MissingDestinationArn", {
        logGroupName: "/app/logs",
        filterPatternText: "",
      }),
    /requires destinationArn/,
  );

  assert.throws(
    () =>
      new apptheory.AppTheoryCloudWatchLogsSubscription(stack, "MissingFilterPattern", {
        logGroupName: "/app/logs",
        destinationArn: "arn:aws:lambda:us-east-1:111111111111:function:logs-processor",
      }),
    /requires exactly one of filterPattern or filterPatternText/,
  );

  assert.throws(
    () =>
      new apptheory.AppTheoryCloudWatchLogsSubscription(stack, "BothFilterPatternInputs", {
        logGroupName: "/app/logs",
        destinationArn: "arn:aws:lambda:us-east-1:111111111111:function:logs-processor",
        filterPattern: logs.FilterPattern.allEvents(),
        filterPatternText: "",
      }),
    /requires exactly one of filterPattern or filterPatternText/,
  );

  assert.throws(
    () =>
      new apptheory.AppTheoryCloudWatchLogsSubscription(stack, "BothRoleInputs", {
        logGroupName: "/app/logs",
        destinationArn: "arn:aws:kinesis:us-east-1:111111111111:stream/app-events",
        filterPatternText: "",
        role: deliveryRole,
        roleArn: "arn:aws:iam::111111111111:role/logs-to-kinesis",
      }),
    /accepts at most one of role or roleArn/,
  );

  assert.throws(
    () =>
      new apptheory.AppTheoryCloudWatchLogsSubscription(stack, "EmptyDestinationArn", {
        logGroupName: "/app/logs",
        destinationArn: " ",
        filterPatternText: "",
      }),
    /destinationArn cannot be empty/,
  );

  assert.throws(
    () =>
      new apptheory.AppTheoryCloudWatchLogsSubscription(stack, "EmptyFilterName", {
        logGroupName: "/app/logs",
        destinationArn: "arn:aws:lambda:us-east-1:111111111111:function:logs-processor",
        filterPatternText: "",
        filterName: " ",
      }),
    /filterName cannot be empty/,
  );
});

test("AppTheoryJobsTable synthesizes expected template", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  new apptheory.AppTheoryJobsTable(stack, "Jobs");

  const template = assertions.Template.fromStack(stack).toJSON();
  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("jobs-table", template);
  } else {
    expectSnapshot("jobs-table", template);
  }
});

test("AppTheoryCodeBuildJobRunner synthesizes expected template", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  new apptheory.AppTheoryCodeBuildJobRunner(stack, "Runner", {
    buildSpec: codebuild.BuildSpec.fromObject({
      version: "0.2",
      phases: {
        build: {
          commands: ["echo hello"],
        },
      },
    }),
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("codebuild-job-runner", template);
  } else {
    expectSnapshot("codebuild-job-runner", template);
  }
});

test("AppTheoryCodeBuildJobRunner (env vars + KMS) synthesizes expected template", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const key = new kms.Key(stack, "Key");

  new apptheory.AppTheoryCodeBuildJobRunner(stack, "Runner", {
    encryptionKey: key,
    environmentVariables: {
      HELLO: { value: "world" },
    },
    buildSpec: codebuild.BuildSpec.fromObject({
      version: "0.2",
      phases: {
        build: {
          commands: ["echo $HELLO"],
        },
      },
    }),
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("codebuild-job-runner-env-kms", template);
  } else {
    expectSnapshot("codebuild-job-runner-env-kms", template);
  }
});

test("AppTheoryCodeBuildJobRunner (additional statements) synthesizes expected template", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  new apptheory.AppTheoryCodeBuildJobRunner(stack, "Runner", {
    additionalStatements: [
      new iam.PolicyStatement({
        actions: ["s3:ListBucket"],
        resources: ["*"],
      }),
    ],
    buildSpec: codebuild.BuildSpec.fromObject({
      version: "0.2",
      phases: {
        build: {
          commands: ["echo ok"],
        },
      },
    }),
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("codebuild-job-runner-additional-statements", template);
  } else {
    expectSnapshot("codebuild-job-runner-additional-statements", template);
  }
});

test("AppTheoryCodeBuildJobRunner (state change rule) synthesizes expected template", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  new apptheory.AppTheoryCodeBuildJobRunner(stack, "Runner", {
    enableStateChangeRule: true,
    stateChangeRuleName: "build-state-changes",
    stateChangeRuleDescription: "state changes",
    buildSpec: codebuild.BuildSpec.fromObject({
      version: "0.2",
      phases: {
        build: {
          commands: ["echo ok"],
        },
      },
    }),
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("codebuild-job-runner-state-change-rule", template);
  } else {
    expectSnapshot("codebuild-job-runner-state-change-rule", template);
  }
});

test("AppTheoryDynamoDBStreamMapping synthesizes expected template", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });

  const table = new dynamodb.Table(stack, "Table", {
    billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
    partitionKey: { name: "pk", type: dynamodb.AttributeType.STRING },
    stream: dynamodb.StreamViewType.NEW_AND_OLD_IMAGES,
  });

  const originalGrantStreamRead = table.grantStreamRead.bind(table);
  let grantStreamReadCalls = 0;
  table.grantStreamRead = (...args) => {
    grantStreamReadCalls += 1;
    return originalGrantStreamRead(...args);
  };

  new apptheory.AppTheoryDynamoDBStreamMapping(stack, "Stream", { consumer: fn, table });

  const template = assertions.Template.fromStack(stack).toJSON();
  assert.equal(grantStreamReadCalls, 1, "DynamoEventSource must be the only stream-read grant path");

  const policyStatements = Object.values(template.Resources ?? {})
    .filter((resource) => resource.Type === "AWS::IAM::Policy")
    .flatMap((resource) => resource.Properties?.PolicyDocument?.Statement ?? []);
  const listStreamsStatements = policyStatements.filter(
    (statement) =>
      statement.Effect === "Allow" && statement.Action === "dynamodb:ListStreams" && statement.Resource === "*",
  );
  const streamReadStatements = policyStatements.filter((statement) => {
    const actions = Array.isArray(statement.Action) ? statement.Action : [statement.Action];
    return (
      statement.Effect === "Allow" &&
      actions.includes("dynamodb:DescribeStream") &&
      actions.includes("dynamodb:GetRecords") &&
      actions.includes("dynamodb:GetShardIterator") &&
      JSON.stringify(statement.Resource).includes("StreamArn")
    );
  });
  assert.equal(listStreamsStatements.length, 1, "consumer must retain the DynamoDB ListStreams grant");
  assert.equal(streamReadStatements.length, 1, "consumer must retain one DynamoDB stream-read grant statement");

  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("dynamodb-stream-mapping", template);
  } else {
    expectSnapshot("dynamodb-stream-mapping", template);
  }
});

test("AppTheoryDynamoDBStreamMapping (parallelization + batching window) synthesizes expected template", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });

  const table = new dynamodb.Table(stack, "Table", {
    billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
    partitionKey: { name: "pk", type: dynamodb.AttributeType.STRING },
    stream: dynamodb.StreamViewType.NEW_AND_OLD_IMAGES,
  });

  new apptheory.AppTheoryDynamoDBStreamMapping(stack, "Stream", {
    consumer: fn,
    table,
    parallelizationFactor: 2,
    maxBatchingWindow: cdk.Duration.seconds(0),
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("dynamodb-stream-mapping-options", template);
  } else {
    expectSnapshot("dynamodb-stream-mapping-options", template);
  }
});

test("AppTheoryDynamoDBStreamMapping routes discarded records to an SQS on-failure destination", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack", {
    env: { account: "111111111111", region: "us-east-1" },
  });

  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });

  const table = new dynamodb.Table(stack, "Table", {
    billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
    partitionKey: { name: "pk", type: dynamodb.AttributeType.STRING },
    stream: dynamodb.StreamViewType.NEW_AND_OLD_IMAGES,
  });

  const queue = new sqs.Queue(stack, "OnFailure", { queueName: "apptheory-dynamodb-on-failure" });

  new apptheory.AppTheoryDynamoDBStreamMapping(stack, "Stream", {
    consumer: fn,
    table,
    retryAttempts: 5,
    maxRecordAge: cdk.Duration.hours(6),
    bisectBatchOnError: true,
    onFailure: new lambdaEventSources.SqsDlq(queue),
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const mappings = resourcesOfType(template, "AWS::Lambda::EventSourceMapping");
  assert.equal(mappings.length, 1);
  assert.equal(mappings[0].Properties?.MaximumRetryAttempts, 5);
  assert.equal(mappings[0].Properties?.BisectBatchOnFunctionError, true);
  assert.deepEqual(mappings[0].Properties?.FunctionResponseTypes, ["ReportBatchItemFailures"]);
  assert.deepEqual(mappings[0].Properties?.DestinationConfig?.OnFailure, {
    Destination: stack.resolve(queue.queueArn),
  });

  // CDK's SqsDlq binds with queue.grantSendMessages, which grants sqs:SendMessage plus the two
  // read-only metadata actions CDK always pairs with it. Nothing that consumes, purges, or deletes
  // from the destination queue is granted.
  const sqsActions = iamPolicyActions(template).filter((action) => action.startsWith("sqs:"));
  assert.deepEqual(
    sqsActions.slice().sort(),
    ["sqs:GetQueueAttributes", "sqs:GetQueueUrl", "sqs:SendMessage"],
    "on-failure destination must grant only send rights on the destination queue",
  );

  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("dynamodb-stream-mapping-on-failure-sqs", template);
  } else {
    expectSnapshot("dynamodb-stream-mapping-on-failure-sqs", template);
  }
});

test("AppTheoryDynamoDBStreamMapping routes discarded records to an SNS on-failure destination", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack", {
    env: { account: "111111111111", region: "us-east-1" },
  });

  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });

  const table = new dynamodb.Table(stack, "Table", {
    billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
    partitionKey: { name: "pk", type: dynamodb.AttributeType.STRING },
    stream: dynamodb.StreamViewType.NEW_AND_OLD_IMAGES,
  });

  const topic = new sns.Topic(stack, "OnFailure", { topicName: "apptheory-dynamodb-on-failure" });

  new apptheory.AppTheoryDynamoDBStreamMapping(stack, "Stream", {
    consumer: fn,
    table,
    retryAttempts: 0,
    bisectBatchOnError: true,
    onFailure: new lambdaEventSources.SnsDlq(topic),
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const mappings = resourcesOfType(template, "AWS::Lambda::EventSourceMapping");
  assert.deepEqual(mappings[0].Properties?.DestinationConfig?.OnFailure, {
    Destination: stack.resolve(topic.topicArn),
  });

  const snsActions = iamPolicyActions(template).filter((action) => action.startsWith("sns:"));
  assert.deepEqual(snsActions, ["sns:Publish"], "on-failure destination must grant exactly sns:Publish");
  const sqsActions = iamPolicyActions(template).filter((action) => action.startsWith("sqs:"));
  assert.deepEqual(sqsActions, [], "an SNS destination must not grant SQS permissions");
});

test("AppTheoryDynamoDBStreamMapping accepts an on-failure destination while retries stay unbounded", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack", {
    env: { account: "111111111111", region: "us-east-1" },
  });

  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });

  const table = new dynamodb.Table(stack, "Table", {
    billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
    partitionKey: { name: "pk", type: dynamodb.AttributeType.STRING },
    stream: dynamodb.StreamViewType.NEW_AND_OLD_IMAGES,
  });

  const queue = new sqs.Queue(stack, "OnFailure", { queueName: "apptheory-dynamodb-on-failure" });

  // AWS Lambda accepts an unbounded retry policy together with an on-failure destination: the
  // destination simply receives nothing until retries are exhausted or the record ages out. The
  // construct documents that semantics rather than rejecting the combination.
  new apptheory.AppTheoryDynamoDBStreamMapping(stack, "Stream", {
    consumer: fn,
    table,
    onFailure: new lambdaEventSources.SqsDlq(queue),
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const mappings = resourcesOfType(template, "AWS::Lambda::EventSourceMapping");
  assert.equal(mappings[0].Properties?.MaximumRetryAttempts, undefined);
  assert.equal(mappings[0].Properties?.MaximumRecordAgeInSeconds, undefined);
  assert.ok(mappings[0].Properties?.DestinationConfig?.OnFailure, "destination is still configured");
});

test("AppTheoryDynamoDBStreamMapping rejects an on-failure destination that is not an event source DLQ", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");
  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });
  const table = new dynamodb.Table(stack, "Table", {
    billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
    partitionKey: { name: "pk", type: dynamodb.AttributeType.STRING },
    stream: dynamodb.StreamViewType.NEW_AND_OLD_IMAGES,
  });

  assert.throws(
    () =>
      new apptheory.AppTheoryDynamoDBStreamMapping(stack, "Stream", {
        consumer: fn,
        table,
        onFailure: {},
      }),
    /AppTheoryDynamoDBStreamMapping requires onFailure to be a lambda\.IEventSourceDlq/,
  );
});

test("AppTheoryDynamoDBStreamMapping omits the on-failure destination by default", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");
  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });
  const table = new dynamodb.Table(stack, "Table", {
    billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
    partitionKey: { name: "pk", type: dynamodb.AttributeType.STRING },
    stream: dynamodb.StreamViewType.NEW_AND_OLD_IMAGES,
  });

  new apptheory.AppTheoryDynamoDBStreamMapping(stack, "Stream", { consumer: fn, table });

  const template = assertions.Template.fromStack(stack).toJSON();
  const mappings = resourcesOfType(template, "AWS::Lambda::EventSourceMapping");
  assert.equal(mappings[0].Properties?.DestinationConfig, undefined);
});

test("AppTheoryEventBusTable synthesizes expected template", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  new apptheory.AppTheoryEventBusTable(stack, "Events", { tableName: "apptheory-events" });

  const template = assertions.Template.fromStack(stack).toJSON();
  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("eventbus-table", template);
  } else {
    expectSnapshot("eventbus-table", template);
  }
});

test("AppTheoryEventBusTable bind wires env vars and grants", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const ingestionFn = new lambda.Function(stack, "IngestionFn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });
  const replayFn = new lambda.Function(stack, "ReplayFn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });

  const table = new apptheory.AppTheoryEventBusTable(stack, "Events", {
    tableName: "apptheory-events",
  });

  table.bind(ingestionFn);
  table.bind(replayFn, {
    readOnly: true,
    envVarName: "COMPLIANCE_REPLAY_TABLE",
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("eventbus-table-binding", template);
  } else {
    expectSnapshot("eventbus-table-binding", template);
  }
});

test("AppTheoryDynamoTable synthesizes expected template", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });

  new apptheory.AppTheoryDynamoTable(stack, "Table", {
    tableName: "apptheory-test-table",
    partitionKeyName: "PK",
    sortKeyName: "SK",
    timeToLiveAttribute: "ttl",
    enableStream: true,
    streamViewType: dynamodb.StreamViewType.NEW_AND_OLD_IMAGES,
    globalSecondaryIndexes: [
      {
        indexName: "tenant-timestamp-index",
        partitionKeyName: "tenant_id",
        sortKeyName: "published_at",
      },
      {
        indexName: "event-id-index",
        partitionKeyName: "id",
      },
    ],
    grantReadWriteTo: [fn],
    grantStreamReadTo: [fn],
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("dynamo-table", template);
  } else {
    expectSnapshot("dynamo-table", template);
  }
});

test("AppTheoryDynamoTable (no TTL) synthesizes expected template", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  new apptheory.AppTheoryDynamoTable(stack, "Table", {
    tableName: "apptheory-test-table",
    partitionKeyName: "PK",
    sortKeyName: "SK",
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("dynamo-table-no-ttl", template);
  } else {
    expectSnapshot("dynamo-table-no-ttl", template);
  }
});

test("AppTheoryDynamoTable (deletion protection) synthesizes expected template", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  new apptheory.AppTheoryDynamoTable(stack, "Table", {
    tableName: "apptheory-test-table-protected",
    partitionKeyName: "PK",
    sortKeyName: "SK",
    deletionProtection: true,
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("dynamo-table-deletion-protection", template);
  } else {
    expectSnapshot("dynamo-table-deletion-protection", template);
  }
});

test("AppTheoryHostedZone synthesizes expected template", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  new apptheory.AppTheoryHostedZone(stack, "Zone", {
    zoneName: "example.com",
    comment: "apptheory test zone",
    enableSsmExport: true,
    enableCfnExport: true,
    tags: { Owner: "apptheory" },
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("hosted-zone", template);
  } else {
    expectSnapshot("hosted-zone", template);
  }
});

test("AppTheoryCertificate synthesizes expected template", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const zone = new route53.PublicHostedZone(stack, "Zone", { zoneName: "example.com" });
  new apptheory.AppTheoryCertificate(stack, "Cert", {
    domainName: "api.example.com",
    hostedZone: zone,
    subjectAlternativeNames: ["auth.example.com"],
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("certificate", template);
  } else {
    expectSnapshot("certificate", template);
  }
});

test("AppTheoryApiDomain synthesizes expected template", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const zone = new route53.PublicHostedZone(stack, "Zone", { zoneName: "example.com" });
  const cert = new apptheory.AppTheoryCertificate(stack, "Cert", {
    domainName: "api.example.com",
    hostedZone: zone,
  });

  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });

  const api = new apptheory.AppTheoryHttpApi(stack, "HttpApi", { handler: fn, apiName: "apptheory-test" });

  new apptheory.AppTheoryApiDomain(stack, "Domain", {
    domainName: "api.example.com",
    certificate: cert.certificate,
    httpApi: api.api,
    hostedZone: zone,
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("api-domain", template);
  } else {
    expectSnapshot("api-domain", template);
  }
});

test("AppTheoryKmsKey synthesizes expected template", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  new apptheory.AppTheoryKmsKey(stack, "Key", {
    description: "apptheory test HMAC key",
    keySpec: kms.KeySpec.HMAC_256,
    keyUsage: kms.KeyUsage.GENERATE_VERIFY_MAC,
    multiRegion: true,
    aliasName: "alias/apptheory/test-hmac",
    enableSsmParameter: true,
    ssmParameterPath: "/apptheory/test/hmac-key-arn",
    tags: { Purpose: "test" },
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("kms-key", template);
  } else {
    expectSnapshot("kms-key", template);
  }
});

test("AppTheoryEnhancedSecurity synthesizes expected template", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const vpc = ec2.Vpc.fromVpcAttributes(stack, "Vpc", {
    vpcId: "vpc-123456",
    vpcCidrBlock: "10.0.0.0/16",
    availabilityZones: ["us-east-1a"],
    privateSubnetIds: ["subnet-private"],
    privateSubnetRouteTableIds: ["rtb-private"],
  });

  new apptheory.AppTheoryEnhancedSecurity(stack, "Security", {
    vpc,
    enableWaf: true,
    enableVpcFlowLogs: true,
    environment: "dev",
    applicationName: "apptheory-test",
    vpcEndpointConfig: {
      enableKms: true,
      enableXRay: true,
      enableCloudWatchMonitoring: true,
      enableSecretsManager: false,
      enableCloudWatchLogs: false,
      privateDnsEnabled: false,
    },
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("enhanced-security", template);
  } else {
    expectSnapshot("enhanced-security", template);
  }
});

test("AppTheoryEnhancedSecurity ipWhitelist enforces default deny semantics", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const vpc = ec2.Vpc.fromVpcAttributes(stack, "Vpc", {
    vpcId: "vpc-123456",
    vpcCidrBlock: "10.0.0.0/16",
    availabilityZones: ["us-east-1a"],
    privateSubnetIds: ["subnet-private"],
    privateSubnetRouteTableIds: ["rtb-private"],
  });

  new apptheory.AppTheoryEnhancedSecurity(stack, "Security", {
    vpc,
    enableWaf: true,
    environment: "dev",
    applicationName: "apptheory-test",
    wafConfig: {
      ipWhitelist: ["203.0.113.0/24"],
      enableRateLimit: false,
      enableSQLiProtection: false,
      enableXSSProtection: false,
      enableKnownBadInputs: false,
    },
  });

  const resources = Object.values(assertions.Template.fromStack(stack).toJSON().Resources ?? {});
  const webAcl = resources.find((resource) => resource.Type === "AWS::WAFv2::WebACL");

  assert.ok(webAcl, "Should synthesize a WAF WebACL");
  assert.deepEqual(webAcl.Properties?.DefaultAction, {
    Block: {
      CustomResponse: {
        ResponseCode: 403,
        CustomResponseBodyKey: "AccessDenied",
      },
    },
  });
});

test("AppTheoryApp synthesizes expected template", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  new apptheory.AppTheoryApp(stack, "App", {
    appName: "apptheory-test",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    enableDatabase: true,
    databasePartitionKey: "ID",
    databaseSortKey: "SK",
    enableRateLimiting: true,
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("app", template);
  } else {
    expectSnapshot("app", template);
  }
});

test("AppTheoryApp scopes one invoke permission per route by default", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  new apptheory.AppTheoryApp(stack, "App", {
    appName: "apptheory-permission-scope",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const routes = resourcesOfType(template, "AWS::ApiGatewayV2::Route");
  assert.equal(routes.length, 2, "Should synthesize the root and proxy routes");
  assert.equal(lambdaPermissionCount(template), routes.length, "Should synthesize one route-scoped permission per route");
  assert.deepEqual(apiScopedLambdaPermissions(template), [], "Default synthesis must not grant an API-scoped permission");
  assert.deepEqual(
    lambdaPermissionEntries(template)
      .map((entry) => lambdaPermissionSourceArnResourceName(entry.sourceArn))
      .sort(),
    ["/*/*/", "/*/*/{proxy+}"],
  );
});

test("AppTheoryApp can use API-scoped invoke permissions", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  new apptheory.AppTheoryApp(stack, "App", {
    appName: "apptheory-permission-scope",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    scopePermissionToRoute: false,
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  assert.equal(lambdaPermissionCount(template), 1, "Should synthesize one API-scoped permission for the app Lambda");
  const [permission] = apiScopedLambdaPermissions(template);
  assert.ok(permission, "Should synthesize the CDK API-scoped permission");
  assert.equal(lambdaPermissionSourceArnResourceName(permission.sourceArn), "/*/*/*");
});

test("AppTheoryApp forwards an exact stable execution role name", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");
  const vpc = ec2.Vpc.fromVpcAttributes(stack, "Vpc", {
    vpcId: "vpc-123456",
    availabilityZones: ["us-east-1a"],
    privateSubnetIds: ["subnet-private"],
    privateSubnetRouteTableIds: ["rtb-private"],
  });

  new apptheory.AppTheoryApp(stack, "App", {
    appName: "apptheory-stable-app",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    vpc,
    vpcSubnets: { subnets: vpc.privateSubnets },
    roleName: "apptheory-stable-app-runtime",
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const roles = resourcesOfType(template, "AWS::IAM::Role");

  assert.equal(roles.length, 1, "Should synthesize exactly one app execution role");
  assert.equal(roles[0].Properties?.RoleName, "apptheory-stable-app-runtime");
  assert.deepEqual(roles[0].Properties?.ManagedPolicyArns?.map(renderedString), [
    "arn:{\"Ref\":\"AWS::Partition\"}:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole",
    "arn:{\"Ref\":\"AWS::Partition\"}:iam::aws:policy/service-role/AWSLambdaVPCAccessExecutionRole",
  ]);
});

test("AppTheoryApp forwards an Fn.importValue token execution role name", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  new apptheory.AppTheoryApp(stack, "App", {
    appName: "apptheory-token-role-app",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    roleName: cdk.Fn.importValue("SharedAppExecutionRoleName"),
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const roles = resourcesOfType(template, "AWS::IAM::Role");

  assert.equal(roles.length, 1, "Should synthesize exactly one app execution role");
  assert.deepEqual(roles[0].Properties?.RoleName, { "Fn::ImportValue": "SharedAppExecutionRoleName" });
});

test("AppTheoryApp rejects invalid execution role names", () => {
  const cases = [
    ["empty", "", /roleName must not be empty/],
    ["whitespace-only", "   ", /roleName must not be empty/],
    ["over 64 characters", "r".repeat(65), /roleName must not exceed 64 characters/],
    ["outside the IAM pattern", "bad name\/with*chars", /roleName must match \[\\w\+=,\.@-\]\+/],
  ];

  for (const [index, [name, roleName, expected]] of cases.entries()) {
    const app = new cdk.App();
    const stack = new cdk.Stack(app, "TestStack");

    assert.throws(
      () =>
        new apptheory.AppTheoryApp(stack, "App", {
          appName: `apptheory-invalid-role-${index}`,
          code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
          runtime: lambda.Runtime.NODEJS_24_X,
          handler: "index.handler",
          roleName,
        }),
      expected,
      name,
    );
  }
});

test("AppTheoryApp forwards logRemovalPolicy to its named function log group (deprecated path)", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  new apptheory.AppTheoryApp(stack, "App", {
    appName: "apptheory-retain-on-update",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    logRemovalPolicy: cdk.RemovalPolicy.RETAIN_ON_UPDATE_OR_DELETE,
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const logGroups = resourcesOfType(template, "AWS::Logs::LogGroup");

  assert.equal(logGroups.length, 1, "Should synthesize exactly one app function log group");
  const functionLogGroup = logGroups.find(
    (resource) => resource.Properties?.LogGroupName === "/aws/lambda/apptheory-retain-on-update",
  );
  assert.ok(functionLogGroup, "Should synthesize the app function's named log group");
  assert.equal(functionLogGroup.DeletionPolicy, "RetainExceptOnCreate");
  assert.equal(functionLogGroup.UpdateReplacePolicy, "Retain");
});

test("AppTheoryApp defaults its named function log group to RETAIN", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  new apptheory.AppTheoryApp(stack, "App", {
    appName: "apptheory-retained-by-default",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const functionLogGroup = resourcesOfType(template, "AWS::Logs::LogGroup").find(
    (resource) => resource.Properties?.LogGroupName === "/aws/lambda/apptheory-retained-by-default",
  );

  assert.ok(functionLogGroup, "Should synthesize the app function's named log group");
  assert.equal(functionLogGroup.DeletionPolicy, "Retain");
  assert.equal(functionLogGroup.UpdateReplacePolicy, "Retain");
});

test("AppTheoryApp honors an explicit destructive logRemovalPolicy opt-in (deprecated path)", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  new apptheory.AppTheoryApp(stack, "App", {
    appName: "apptheory-self-cleaning",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    logRemovalPolicy: cdk.RemovalPolicy.DESTROY,
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const functionLogGroup = resourcesOfType(template, "AWS::Logs::LogGroup").find(
    (resource) => resource.Properties?.LogGroupName === "/aws/lambda/apptheory-self-cleaning",
  );

  assert.ok(functionLogGroup, "Should synthesize the app function's named log group");
  assert.equal(functionLogGroup.DeletionPolicy, "Delete");
  assert.equal(functionLogGroup.UpdateReplacePolicy, "Delete");
});

test("AppTheoryApp rejects SNAPSHOT for its managed function log group (deprecated logRemovalPolicy path)", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  assert.throws(
    () =>
      new apptheory.AppTheoryApp(stack, "App", {
        appName: "apptheory-snapshot",
        code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
        runtime: lambda.Runtime.NODEJS_24_X,
        handler: "index.handler",
        logRemovalPolicy: cdk.RemovalPolicy.SNAPSHOT,
      }),
    /cannot apply RemovalPolicy\.SNAPSHOT because AWS::Logs::LogGroup does not support snapshot removal policies/,
  );
});

test("AppTheoryApp prefers a caller-provided logGroup over the deprecated logRetention", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");
  const logGroup = new logs.LogGroup(stack, "ExistingLogGroup", {
    logGroupName: "/aws/lambda/apptheory-migrated",
    retention: logs.RetentionDays.TWO_WEEKS,
    removalPolicy: cdk.RemovalPolicy.DESTROY,
  });

  new apptheory.AppTheoryApp(stack, "App", {
    appName: "apptheory-migrated",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    logGroup,
    logRetention: logs.RetentionDays.ONE_WEEK,
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const functionLogGroups = resourcesOfType(template, "AWS::Logs::LogGroup").filter(
    (resource) => resource.Properties?.LogGroupName === "/aws/lambda/apptheory-migrated",
  );

  assert.equal(functionLogGroups.length, 1, "Should reuse the caller-provided app log group");
  assert.equal(functionLogGroups[0].Properties?.RetentionInDays, 14, "Caller-owned retention must win over logRetention");
  assert.equal(functionLogGroups[0].DeletionPolicy, "Delete");
});

test("AppTheoryApp exposes production deployment surface without raw CDK escape hatches", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");
  const vpc = ec2.Vpc.fromVpcAttributes(stack, "Vpc", {
    vpcId: "vpc-123456",
    availabilityZones: ["us-east-1a"],
    privateSubnetIds: ["subnet-private"],
    privateSubnetRouteTableIds: ["rtb-private"],
  });

  new apptheory.AppTheoryApp(stack, "App", {
    appName: "apptheory-prod",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    logRetention: logs.RetentionDays.ONE_WEEK,
    vpc,
    vpcSubnets: { subnets: vpc.privateSubnets },
    cors: { allowOrigins: ["https://app.example.com"], allowCredentials: true },
    alias: {
      name: "live",
      provisionedConcurrentExecutions: 1,
      deployment: {
        trafficShiftType: apptheory.AppTheoryLambdaTrafficShiftType.LINEAR,
        percentage: 10,
        interval: cdk.Duration.minutes(1),
      },
    },
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const resources = Object.values(template.Resources ?? {});
  const resourceEntries = Object.entries(template.Resources ?? {});
  const fn = resources.find((resource) => resource.Type === "AWS::Lambda::Function");
  const [logGroupId] = resourceEntries.find(([, resource]) => resource.Type === "AWS::Logs::LogGroup");
  const alias = resources.find((resource) => resource.Type === "AWS::Lambda::Alias");
  const deploymentConfig = resources.find((resource) => resource.Type === "AWS::CodeDeploy::DeploymentConfig");
  const api = resources.find((resource) => resource.Type === "AWS::ApiGatewayV2::Api");

  assert.ok(fn.Properties?.VpcConfig, "App function should expose VPC placement");
  assert.deepEqual(fn.Properties?.LoggingConfig, { LogGroup: { Ref: logGroupId } });
  assert.equal(alias.Properties?.Name, "live");
  assert.deepEqual(alias.Properties?.ProvisionedConcurrencyConfig, { ProvisionedConcurrentExecutions: 1 });
  assert.equal(deploymentConfig.Properties?.TrafficRoutingConfig?.Type, "TimeBasedLinear");
  assert.deepEqual(api.Properties?.CorsConfiguration?.AllowOrigins, ["https://app.example.com"]);
});

test("AppTheoryApp rejects top-level WAF because it deploys HTTP API v2", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  assert.throws(
    () => new apptheory.AppTheoryApp(stack, "App", {
      appName: "apptheory-prod",
      code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
      runtime: lambda.Runtime.NODEJS_24_X,
      handler: "index.handler",
      waf: { webAclArn: "arn:aws:wafv2:us-east-1:123456789012:regional/webacl/example/id" },
    }),
    /HTTP API.*AppTheoryRestApi/,
  );
});

test("AppTheoryObservability synthesizes dashboard and alarms for AppTheory runtime metrics", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  new apptheory.AppTheoryObservability(stack, "Observability", {
    dashboardName: "apptheory-prod",
    serviceName: "orders",
    alarmDimensions: {
      service: "orders",
      method: "GET",
      route: "/orders",
      statusClass: "5xx",
      errorCode: "app.internal",
    },
    requestErrorThreshold: 2,
    requestDurationThresholdMs: 750,
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const resources = Object.values(template.Resources ?? {});
  const dashboard = resources.find((resource) => resource.Type === "AWS::CloudWatch::Dashboard");
  const alarms = resources.filter((resource) => resource.Type === "AWS::CloudWatch::Alarm");
  const dashboardBody = renderedString(dashboard.Properties?.DashboardBody);
  const alarmExpressions = alarms
    .map((alarm) => alarm.Properties?.Metrics?.find((metric) => metric.ReturnData === true)?.Expression)
    .sort();

  assert.equal(alarms.length, 2);
  for (const alarm of alarms) {
    assert.equal(alarm.Properties?.MetricName, undefined, "Default alarms must not use service-only metric dimensions");
    assert.ok(alarm.Properties?.Metrics, "Default alarms should use Metrics Insights queries");
  }
  assert.deepEqual(alarmExpressions, [
    "SELECT MAX(\"RequestDuration\") FROM SCHEMA(\"AppTheory\", \"service\", \"method\", \"route\", \"status_class\", \"error_code\") WHERE \"service\" = 'orders' AND \"method\" = 'GET' AND \"route\" = '/orders' AND \"status_class\" = '5xx' AND \"error_code\" = 'app.internal'",
    "SELECT SUM(\"RequestErrors\") FROM SCHEMA(\"AppTheory\", \"service\", \"method\", \"route\", \"status_class\", \"error_code\") WHERE \"service\" = 'orders' AND \"method\" = 'GET' AND \"route\" = '/orders' AND \"status_class\" = '5xx' AND \"error_code\" = 'app.internal'",
  ]);
  assert.ok(dashboardBody.includes("RequestCount"));
  assert.ok(dashboardBody.includes("RequestDuration"));
  assert.ok(dashboardBody.includes("RequestErrors"));
});

test("AppTheoryObservability default alarms query the emitted full EMF schema", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  new apptheory.AppTheoryObservability(stack, "Observability", {
    serviceName: "orders",
    createDashboard: false,
  });

  const resources = Object.values(assertions.Template.fromStack(stack).toJSON().Resources ?? {});
  const alarms = resources.filter((resource) => resource.Type === "AWS::CloudWatch::Alarm");
  const alarmJson = JSON.stringify(alarms);
  const alarmExpressions = alarms
    .map((alarm) => alarm.Properties?.Metrics?.find((metric) => metric.ReturnData === true)?.Expression)
    .sort();

  assert.equal(alarms.length, 2);
  assert.equal(alarmJson.includes("\"Dimensions\":[{\"Name\":\"service\",\"Value\":\"orders\"}]"), false);
  assert.deepEqual(alarmExpressions, [
    "SELECT MAX(\"RequestDuration\") FROM SCHEMA(\"AppTheory\", \"service\", \"method\", \"route\", \"status_class\", \"error_code\") WHERE \"service\" = 'orders'",
    "SELECT SUM(\"RequestErrors\") FROM SCHEMA(\"AppTheory\", \"service\", \"method\", \"route\", \"status_class\", \"error_code\") WHERE \"service\" = 'orders'",
  ]);
  assert.ok(!alarmJson.includes("SEARCH("), "CloudWatch alarms must not use SEARCH expressions");
});

test("AppTheorySsrSite synthesizes expected template", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });

  new apptheory.AppTheorySsrSite(stack, "Site", { ssrFunction: fn });
  const template = assertions.Template.fromStack(stack).toJSON();
  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("ssr-site", template);
  } else {
    expectSnapshot("ssr-site", template);
  }
});

test("AppTheorySsrSite auto-creates hosted-zone certificate only in explicit us-east-1 stacks", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack", {
    env: { account: "123456789012", region: "us-east-1" },
  });

  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });
  const zone = new route53.PublicHostedZone(stack, "Zone", { zoneName: "example.com" });

  new apptheory.AppTheorySsrSite(stack, "Site", {
    ssrFunction: fn,
    domainName: "app.example.com",
    hostedZone: zone,
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const certificates = resourcesOfType(template, "AWS::CertificateManager::Certificate");
  assert.equal(certificates.length, 1, "Should synthesize one non-deprecated ACM certificate resource");
  assert.equal(certificates[0].Properties?.DomainName, "app.example.com");
});

test("AppTheorySsrSite rejects hosted-zone certificate creation for environment-agnostic stacks", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });
  const zone = new route53.PublicHostedZone(stack, "Zone", { zoneName: "example.com" });

  assert.throws(
    () =>
      new apptheory.AppTheorySsrSite(stack, "Site", {
        ssrFunction: fn,
        domainName: "app.example.com",
        hostedZone: zone,
      }),
    /AppTheorySsrSite cannot create a hosted-zone CloudFront certificate unless the stack region is explicitly us-east-1; stack region is unresolved\. Provide props\.certificateArn/,
  );
});

test("AppTheorySsrSite (FaceTheory) synthesizes expected template", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });

  const htmlStoreBucket = new s3.Bucket(stack, "HtmlStoreBucket", {
    blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
    encryption: s3.BucketEncryption.S3_MANAGED,
    enforceSSL: true,
  });

  const isrMetadataTable = new dynamodb.Table(stack, "IsrMetadataTable", {
    billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
    partitionKey: { name: "pk", type: dynamodb.AttributeType.STRING },
    sortKey: { name: "sk", type: dynamodb.AttributeType.STRING },
    timeToLiveAttribute: "ttl",
  });

  new apptheory.AppTheorySsrSite(stack, "Site", {
    ssrFunction: fn,
    mode: apptheory.AppTheorySsrSiteMode.SSG_ISR,
    htmlStoreBucket,
    htmlStoreKeyPrefix: "isr-pages",
    isrMetadataTable,
    allowViewerTenantHeaders: true,
    ssrForwardHeaders: [" X-FaceTheory-Tenant ", "x-facetheory-tenant"],
    staticPathPatterns: ["/marketing/* ", "marketing/*"],
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("ssr-site-facetheory", template);
  } else {
    expectSnapshot("ssr-site-facetheory", template);
  }
});

test("AppTheorySsrSite signs read-only Lambda Function URL origins by default", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });

  new apptheory.AppTheorySsrSite(stack, "Site", {
    ssrFunction: fn,
    mode: apptheory.AppTheorySsrSiteMode.SSG_ISR,
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const resources = Object.values(template.Resources ?? {});
  const functionUrls = resources.filter((resource) => resource.Type === "AWS::Lambda::Url");
  const lambdaOriginAccessControls = resources.filter(
    (resource) =>
      resource.Type === "AWS::CloudFront::OriginAccessControl" &&
      resource.Properties?.OriginAccessControlConfig?.OriginAccessControlOriginType === "lambda",
  );
  const cloudfrontInvokePermissions = resources.filter(
    (resource) =>
      resource.Type === "AWS::Lambda::Permission" &&
      resource.Properties?.Principal === "cloudfront.amazonaws.com" &&
      resource.Properties?.Action === "lambda:InvokeFunctionUrl",
  );
  const cloudfrontInvokeViaUrlPermissions = resources.filter(
    (resource) =>
      resource.Type === "AWS::Lambda::Permission" &&
      resource.Properties?.Principal === "cloudfront.amazonaws.com" &&
      resource.Properties?.Action === "lambda:InvokeFunction" &&
      resource.Properties?.InvokedViaFunctionUrl === true,
  );
  const publicUrlPermissions = resources.filter(
    (resource) =>
      resource.Type === "AWS::Lambda::Permission" &&
      resource.Properties?.Principal === "*" &&
      resource.Properties?.Action === "lambda:InvokeFunctionUrl",
  );

  assert.equal(functionUrls.length, 1);
  assert.equal(functionUrls[0].Properties?.AuthType, "AWS_IAM");
  assert.equal(lambdaOriginAccessControls.length, 1);
  assert.equal(cloudfrontInvokePermissions.length, 1);
  // aws-cdk-lib >= 2.272.0 emits its own InvokedViaFunctionUrl grant from the FunctionUrlOrigin OAC
  // alongside the construct's explicit grant, so the reviewed shape is exactly two and never a public one.
  assert.equal(cloudfrontInvokeViaUrlPermissions.length, 2);
  assert.equal(publicUrlPermissions.length, 0);
});

test("AppTheorySsrSite keeps read-only SSR origins on Function URL plus lambda OAC", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });

  new apptheory.AppTheorySsrSite(stack, "Site", {
    ssrFunction: fn,
    mode: apptheory.AppTheorySsrSiteMode.SSG_ISR,
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const resources = template.Resources ?? {};
  const lambdaUrlEntry = Object.entries(resources).find(([, resource]) => resource.Type === "AWS::Lambda::Url");
  const distribution = Object.values(resources).find((resource) => resource.Type === "AWS::CloudFront::Distribution");
  const lambdaOriginAccessControl = Object.values(resources).find(
    (resource) =>
      resource.Type === "AWS::CloudFront::OriginAccessControl" &&
      resource.Properties?.OriginAccessControlConfig?.OriginAccessControlOriginType === "lambda",
  );

  assert.ok(lambdaUrlEntry, "Should synthesize a Lambda Function URL");
  assert.ok(distribution, "Should synthesize a CloudFront distribution");
  assert.ok(lambdaOriginAccessControl, "Should synthesize lambda origin access control");

  const [lambdaUrlLogicalId] = lambdaUrlEntry;
  const origins = distribution.Properties?.DistributionConfig?.Origins ?? [];
  const lambdaOrigin = origins.find((origin) => origin.CustomOriginConfig?.OriginProtocolPolicy === "https-only");

  assert.ok(lambdaOrigin, "Should keep a dedicated HTTPS Lambda URL origin");
  assert.deepEqual(lambdaOrigin.DomainName, {
    "Fn::Select": [
      2,
      {
        "Fn::Split": [
          "/",
          {
            "Fn::GetAtt": [lambdaUrlLogicalId, "FunctionUrl"],
          },
        ],
      },
    ],
  });
  assert.ok(lambdaOrigin.OriginAccessControlId, "Lambda origin should be signed via CloudFront OAC");
});

test("AppTheorySsrSite signs writable ssr-only mode by default", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });

  new apptheory.AppTheorySsrSite(stack, "Site", { ssrFunction: fn });

  const template = assertions.Template.fromStack(stack).toJSON();
  const resources = Object.values(template.Resources ?? {});
  const distribution = resources.find((resource) => resource.Type === "AWS::CloudFront::Distribution");
  const functions = resources.filter((resource) => resource.Type === "AWS::CloudFront::Function");
  const functionUrls = resources.filter((resource) => resource.Type === "AWS::Lambda::Url");
  const lambdaOriginAccessControls = resources.filter(
    (resource) =>
      resource.Type === "AWS::CloudFront::OriginAccessControl" &&
      resource.Properties?.OriginAccessControlConfig?.OriginAccessControlOriginType === "lambda",
  );
  const cloudfrontInvokePermissions = resources.filter(
    (resource) =>
      resource.Type === "AWS::Lambda::Permission" &&
      resource.Properties?.Principal === "cloudfront.amazonaws.com" &&
      resource.Properties?.Action === "lambda:InvokeFunctionUrl",
  );
  const cloudfrontInvokeViaUrlPermissions = resources.filter(
    (resource) =>
      resource.Type === "AWS::Lambda::Permission" &&
      resource.Properties?.Principal === "cloudfront.amazonaws.com" &&
      resource.Properties?.Action === "lambda:InvokeFunction" &&
      resource.Properties?.InvokedViaFunctionUrl === true,
  );
  const publicUrlPermissions = resources.filter(
    (resource) =>
      resource.Type === "AWS::Lambda::Permission" &&
      resource.Properties?.Principal === "*" &&
      resource.Properties?.Action === "lambda:InvokeFunctionUrl",
  );

  assert.ok(distribution, "Should have CloudFront distribution");
  assert.equal(functions.length, 2);
  assert.equal(functionUrls.length, 1);
  assert.equal(functionUrls[0].Properties?.AuthType, "AWS_IAM");
  assert.equal(lambdaOriginAccessControls.length, 1);
  assert.equal(cloudfrontInvokePermissions.length, 1);
  // aws-cdk-lib >= 2.272.0 emits its own InvokedViaFunctionUrl grant from the FunctionUrlOrigin OAC
  // alongside the construct's explicit grant, so the reviewed shape is exactly two and never a public one.
  assert.equal(cloudfrontInvokeViaUrlPermissions.length, 2);
  assert.equal(publicUrlPermissions.length, 0);
  assert.equal(distribution.Properties?.DistributionConfig?.OriginGroups?.Quantity ?? 0, 0);
  assert.equal(distribution.Properties?.DistributionConfig?.DefaultCacheBehavior?.FunctionAssociations?.length, 2);
  assert.equal(
    distribution.Properties?.DistributionConfig?.DefaultCacheBehavior?.CachePolicyId,
    "4135ea2d-6df8-44a3-9df3-4b5a84be39ad",
  );
  assert.deepEqual(distribution.Properties?.DistributionConfig?.DefaultCacheBehavior?.AllowedMethods, [
    "GET",
    "HEAD",
    "OPTIONS",
    "PUT",
    "PATCH",
    "POST",
    "DELETE",
  ]);
});

test("AppTheorySsrSite allows explicit public Function URL compatibility mode", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });

  new apptheory.AppTheorySsrSite(stack, "Site", {
    ssrFunction: fn,
    ssrUrlAuthType: lambda.FunctionUrlAuthType.NONE,
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const resources = Object.values(template.Resources ?? {});
  const functionUrls = resources.filter((resource) => resource.Type === "AWS::Lambda::Url");
  const lambdaOriginAccessControls = resources.filter(
    (resource) =>
      resource.Type === "AWS::CloudFront::OriginAccessControl" &&
      resource.Properties?.OriginAccessControlConfig?.OriginAccessControlOriginType === "lambda",
  );
  const publicUrlPermissions = resources.filter(
    (resource) =>
      resource.Type === "AWS::Lambda::Permission" &&
      resource.Properties?.Principal === "*" &&
      resource.Properties?.Action === "lambda:InvokeFunctionUrl",
  );

  assert.equal(functionUrls.length, 1);
  assert.equal(functionUrls[0].Properties?.AuthType, "NONE");
  assert.equal(lambdaOriginAccessControls.length, 0);
  assert.equal(publicUrlPermissions.length, 1);
});

test("AppTheorySsrSite signs direct SSR write paths by default", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });

  new apptheory.AppTheorySsrSite(stack, "Site", {
    ssrFunction: fn,
    mode: apptheory.AppTheorySsrSiteMode.SSG_ISR,
    ssrPathPatterns: ["/actions/*"],
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const resources = Object.values(template.Resources ?? {});
  const functionUrls = resources.filter((resource) => resource.Type === "AWS::Lambda::Url");
  const lambdaOriginAccessControls = resources.filter(
    (resource) =>
      resource.Type === "AWS::CloudFront::OriginAccessControl" &&
      resource.Properties?.OriginAccessControlConfig?.OriginAccessControlOriginType === "lambda",
  );
  const cloudfrontInvokePermissions = resources.filter(
    (resource) =>
      resource.Type === "AWS::Lambda::Permission" &&
      resource.Properties?.Principal === "cloudfront.amazonaws.com" &&
      resource.Properties?.Action === "lambda:InvokeFunctionUrl",
  );
  const cloudfrontInvokeViaUrlPermissions = resources.filter(
    (resource) =>
      resource.Type === "AWS::Lambda::Permission" &&
      resource.Properties?.Principal === "cloudfront.amazonaws.com" &&
      resource.Properties?.Action === "lambda:InvokeFunction" &&
      resource.Properties?.InvokedViaFunctionUrl === true,
  );
  const publicUrlPermissions = resources.filter(
    (resource) =>
      resource.Type === "AWS::Lambda::Permission" &&
      resource.Properties?.Principal === "*" &&
      resource.Properties?.Action === "lambda:InvokeFunctionUrl",
  );

  assert.equal(functionUrls.length, 1);
  assert.equal(functionUrls[0].Properties?.AuthType, "AWS_IAM");
  assert.equal(lambdaOriginAccessControls.length, 1);
  assert.equal(cloudfrontInvokePermissions.length, 1);
  // aws-cdk-lib >= 2.272.0 emits its own InvokedViaFunctionUrl grant from the FunctionUrlOrigin OAC
  // alongside the construct's explicit grant, so the reviewed shape is exactly two and never a public one.
  assert.equal(cloudfrontInvokeViaUrlPermissions.length, 2);
  assert.equal(publicUrlPermissions.length, 0);
});

test("AppTheorySsrSite composes bearer Function URL co-origins without weakening SSR OAC", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const handlerCode = lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });");
  const ssrFn = new lambda.Function(stack, "SsrFn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: handlerCode,
  });
  const controlPlaneFn = new lambda.Function(stack, "ControlPlaneFn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: handlerCode,
  });
  const trustFn = new lambda.Function(stack, "TrustFn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: handlerCode,
  });

  new apptheory.AppTheorySsrSite(stack, "Site", {
    ssrFunction: ssrFn,
    mode: apptheory.AppTheorySsrSiteMode.SSG_ISR,
    allowViewerTenantHeaders: true,
    ssrForwardHeaders: ["X-FaceTheory-Segment", "X-FaceTheory-Tenant"],
    bearerFunctionUrlOrigins: [
      {
        function: controlPlaneFn,
        pathPatterns: ["/api/*", "/auth/*", "/setup/*"],
      },
      {
        function: trustFn,
        pathPatterns: ["/.well-known/*", "/attestations/*"],
      },
    ],
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const resources = template.Resources ?? {};
  const resourceValues = Object.values(resources);
  const distribution = resourceValues.find((resource) => resource.Type === "AWS::CloudFront::Distribution");
  const requestFunction = resourceValues.find(
    (resource) =>
      resource.Type === "AWS::CloudFront::Function" &&
      String(resource.Properties?.FunctionConfig?.Comment ?? "").includes("viewer-request"),
  );
  const functionUrls = resourceValues.filter((resource) => resource.Type === "AWS::Lambda::Url");
  const bearerOriginRequestPolicyEntry = Object.entries(resources).find(
    ([logicalId, resource]) =>
      logicalId.includes("BearerFunctionUrlOriginRequestPolicy") &&
      resource.Type === "AWS::CloudFront::OriginRequestPolicy",
  );
  const bearerCachePolicyEntry = Object.entries(resources).find(
    ([logicalId, resource]) =>
      logicalId.includes("BearerFunctionUrlCachePolicy") && resource.Type === "AWS::CloudFront::CachePolicy",
  );
  const lambdaOriginAccessControls = resourceValues.filter(
    (resource) =>
      resource.Type === "AWS::CloudFront::OriginAccessControl" &&
      resource.Properties?.OriginAccessControlConfig?.OriginAccessControlOriginType === "lambda",
  );
  const publicUrlPermissions = resourceValues.filter(
    (resource) =>
      resource.Type === "AWS::Lambda::Permission" &&
      resource.Properties?.Principal === "*" &&
      resource.Properties?.Action === "lambda:InvokeFunctionUrl",
  );

  assert.ok(distribution, "Should synthesize a CloudFront distribution");
  assert.ok(requestFunction, "Should synthesize the shared SSR viewer-request function");
  assert.equal(lambdaOriginAccessControls.length, 1);
  assert.deepEqual(
    functionUrls.map((resource) => resource.Properties?.AuthType).sort(),
    ["AWS_IAM", "NONE", "NONE"],
  );
  assert.equal(publicUrlPermissions.length, 2);
  assert.ok(bearerOriginRequestPolicyEntry, "Should synthesize a bearer Function URL origin request policy");
  assert.ok(bearerCachePolicyEntry, "Should synthesize a bearer Function URL cache policy");

  const distributionConfig = distribution.Properties?.DistributionConfig ?? {};
  const origins = distributionConfig.Origins ?? [];
  const originsById = new Map(origins.map((origin) => [origin.Id, origin]));
  const cacheBehaviors = distributionConfig.CacheBehaviors ?? [];
  const bearerBehaviorPatterns = [
    "api/*",
    "api",
    "auth/*",
    "auth",
    "setup/*",
    "setup",
    ".well-known/*",
    ".well-known",
    "attestations/*",
    "attestations",
  ];
  const bearerBehaviors = bearerBehaviorPatterns.map((pattern) => {
    const behavior = cacheBehaviors.find((candidate) => candidate.PathPattern === pattern);
    assert.ok(behavior, `Should synthesize bearer Function URL behavior for ${pattern}`);
    return behavior;
  });

  for (const behavior of bearerBehaviors) {
    const targetOrigin = originsById.get(behavior.TargetOriginId);
    assert.ok(targetOrigin, `Should synthesize origin for ${behavior.PathPattern}`);
    assert.equal(targetOrigin.CustomOriginConfig?.OriginProtocolPolicy, "https-only");
    assert.equal(targetOrigin.OriginAccessControlId, undefined);
    assert.deepEqual(behavior.AllowedMethods, ["GET", "HEAD", "OPTIONS", "PUT", "PATCH", "POST", "DELETE"]);
    assert.deepEqual(behavior.CachePolicyId, { Ref: bearerCachePolicyEntry[0] });
    assert.deepEqual(behavior.OriginRequestPolicyId, { Ref: bearerOriginRequestPolicyEntry[0] });
    assert.notEqual(
      renderedString(behavior.OriginRequestPolicyId),
      "b689b0a8-53d0-40ab-baf2-68738e2966ac",
      "Bearer co-origin behavior must not use ALL_VIEWER_EXCEPT_HOST_HEADER",
    );
    assert.equal(behavior.FunctionAssociations?.length, 2);
  }

  const bearerOriginRequestPolicy = bearerOriginRequestPolicyEntry[1];
  const bearerCachePolicy = bearerCachePolicyEntry[1];
  const bearerOriginHeaders = [
    ...(bearerOriginRequestPolicy.Properties?.OriginRequestPolicyConfig?.HeadersConfig?.Headers ?? []),
  ].sort();
  const bearerCacheHeaders = [
    ...(bearerCachePolicy.Properties?.CachePolicyConfig?.ParametersInCacheKeyAndForwardedToOrigin?.HeadersConfig
      ?.Headers ?? []),
  ].sort();
  const bearerForwardedHeaders = new Set([...bearerOriginHeaders, ...bearerCacheHeaders]);

  assert.deepEqual(bearerOriginHeaders, [
    "cloudfront-forwarded-proto",
    "cloudfront-viewer-address",
    "content-type",
    "x-apptheory-original-host",
    "x-apptheory-original-uri",
    "x-facetheory-original-host",
    "x-facetheory-original-uri",
    "x-request-id",
  ]);
  assert.deepEqual(bearerCacheHeaders, [
    "accept",
    "access-control-request-headers",
    "access-control-request-method",
    "authorization",
    "origin",
    "x-facetheory-segment",
  ]);
  assert.equal(
    bearerOriginRequestPolicy.Properties?.OriginRequestPolicyConfig?.CookiesConfig?.CookieBehavior,
    "all",
  );
  assert.equal(
    bearerOriginRequestPolicy.Properties?.OriginRequestPolicyConfig?.QueryStringsConfig?.QueryStringBehavior,
    "all",
  );
  assert.equal(bearerCachePolicy.Properties?.CachePolicyConfig?.DefaultTTL, 0);
  assert.equal(bearerCachePolicy.Properties?.CachePolicyConfig?.MaxTTL, 0);
  assert.equal(bearerCachePolicy.Properties?.CachePolicyConfig?.MinTTL, 0);
  for (const blockedHeader of [
    "forwarded",
    "host",
    "x-forwarded-for",
    "x-forwarded-host",
    "x-forwarded-proto",
    "x-tenant-id",
    "x-facetheory-tenant",
  ]) {
    assert.equal(bearerForwardedHeaders.has(blockedHeader), false, `Should not forward ${blockedHeader}`);
  }
  for (const requiredHeader of [
    "authorization",
    "content-type",
    "cloudfront-forwarded-proto",
    "cloudfront-viewer-address",
    "x-apptheory-original-host",
    "x-apptheory-original-uri",
    "x-facetheory-original-host",
    "x-facetheory-original-uri",
    "x-request-id",
  ]) {
    assert.equal(bearerForwardedHeaders.has(requiredHeader), true, `Should preserve ${requiredHeader}`);
  }

  const functionCode = String(requestFunction.Properties?.FunctionCode ?? "");
  assert.ok(functionCode.includes("'/api'"));
  assert.ok(functionCode.includes("'/.well-known'"));
  assert.match(functionCode, /x-apptheory-original-host/);
  assert.match(functionCode, /x-request-id/);
});

test("AppTheorySsrSite rejects overlapping bearer Function URL co-origin paths", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const handlerCode = lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });");
  const ssrFn = new lambda.Function(stack, "SsrFn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: handlerCode,
  });
  const apiFn = new lambda.Function(stack, "ApiFn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: handlerCode,
  });

  assert.throws(
    () =>
      new apptheory.AppTheorySsrSite(stack, "Site", {
        ssrFunction: ssrFn,
        mode: apptheory.AppTheorySsrSiteMode.SSG_ISR,
        bearerFunctionUrlOrigins: [
          {
            function: apiFn,
            pathPatterns: ["/assets/*"],
          },
        ],
      }),
    /AppTheorySsrSite received overlapping path pattern "assets\/\*" for direct S3 paths and bearer Function URL co-origin 1/,
  );
});

test("AppTheorySsrSite rejects duplicate bearer Function URL co-origin paths across origins", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const handlerCode = lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });");
  const ssrFn = new lambda.Function(stack, "SsrFn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: handlerCode,
  });
  const apiFn = new lambda.Function(stack, "ApiFn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: handlerCode,
  });
  const trustFn = new lambda.Function(stack, "TrustFn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: handlerCode,
  });

  assert.throws(
    () =>
      new apptheory.AppTheorySsrSite(stack, "Site", {
        ssrFunction: ssrFn,
        mode: apptheory.AppTheorySsrSiteMode.SSG_ISR,
        bearerFunctionUrlOrigins: [
          {
            function: apiFn,
            pathPatterns: ["/api/*"],
          },
          {
            function: trustFn,
            pathPatterns: ["/api"],
          },
        ],
      }),
    /AppTheorySsrSite received overlapping path pattern "api" for bearer Function URL co-origin 1 and bearer Function URL co-origin 2/,
  );
});

test("AppTheorySsrSite defaults to FaceTheory-safe SSR origin request headers", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });

  new apptheory.AppTheorySsrSite(stack, "Site", { ssrFunction: fn });

  const template = assertions.Template.fromStack(stack).toJSON();
  const originRequestPolicies = Object.values(template.Resources ?? {}).filter(
    (resource) => resource.Type === "AWS::CloudFront::OriginRequestPolicy",
  );
  const ssrPolicy = originRequestPolicies.find(
    (resource) => resource.Properties?.OriginRequestPolicyConfig?.CookiesConfig?.CookieBehavior === "all",
  );
  const htmlPolicy = originRequestPolicies.find(
    (resource) => resource.Properties?.OriginRequestPolicyConfig?.CookiesConfig?.CookieBehavior === "none",
  );

  assert.equal(originRequestPolicies.length, 2);
  assert.ok(ssrPolicy, "Should keep an SSR origin request policy that forwards cookies");
  assert.ok(htmlPolicy, "Should synthesize a public HTML origin request policy without cookies");

  const headers = [...(ssrPolicy.Properties?.OriginRequestPolicyConfig?.HeadersConfig?.Headers ?? [])].sort();
  const htmlHeaders = [...(htmlPolicy.Properties?.OriginRequestPolicyConfig?.HeadersConfig?.Headers ?? [])].sort();

  assert.deepEqual(headers, [
    "cloudfront-forwarded-proto",
    "cloudfront-viewer-address",
    "x-apptheory-original-host",
    "x-apptheory-original-uri",
    "x-facetheory-original-host",
    "x-facetheory-original-uri",
    "x-request-id",
  ]);
  assert.deepEqual(htmlHeaders, headers, "HTML and SSR policies should share the safe edge header contract");
  assert.ok(!headers.includes("host"), "Should not forward raw host to Function URL origin");
  assert.ok(!headers.includes("x-forwarded-proto"), "Should not forward x-forwarded-proto to Function URL origin");
});

test("AppTheorySsrSite strips viewer-supplied tenant headers by default", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });

  new apptheory.AppTheorySsrSite(stack, "Site", { ssrFunction: fn });

  const resources = Object.values(assertions.Template.fromStack(stack).toJSON().Resources ?? {});
  const viewerRequestFunction = resources.find(
    (resource) =>
      resource.Type === "AWS::CloudFront::Function" &&
      String(resource.Properties?.FunctionConfig?.Comment ?? "").includes("viewer-request"),
  );

  assert.ok(viewerRequestFunction, "Should synthesize a viewer-request CloudFront Function");
  assert.match(viewerRequestFunction.Properties?.FunctionCode ?? "", /'x-tenant-id'/);
});

test("AppTheorySsrSite rejects tenant-like ssrForwardHeaders without compatibility mode", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });

  assert.throws(
    () =>
      new apptheory.AppTheorySsrSite(stack, "Site", {
        ssrFunction: fn,
        ssrForwardHeaders: ["x-facetheory-tenant"],
      }),
    /allowViewerTenantHeaders=true/,
  );
});

test("AppTheorySsrSite allows explicit tenant-header passthrough compatibility mode", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });

  new apptheory.AppTheorySsrSite(stack, "Site", {
    ssrFunction: fn,
    allowViewerTenantHeaders: true,
    ssrForwardHeaders: [" X-FaceTheory-Tenant ", "x-facetheory-tenant"],
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const originRequestPolicies = Object.values(template.Resources ?? {}).filter(
    (resource) => resource.Type === "AWS::CloudFront::OriginRequestPolicy",
  );
  const ssrPolicy = originRequestPolicies.find(
    (resource) => resource.Properties?.OriginRequestPolicyConfig?.CookiesConfig?.CookieBehavior === "all",
  );
  const viewerRequestFunction = Object.values(template.Resources ?? {}).find(
    (resource) =>
      resource.Type === "AWS::CloudFront::Function" &&
      String(resource.Properties?.FunctionConfig?.Comment ?? "").includes("viewer-request"),
  );

  const headers = [...(ssrPolicy.Properties?.OriginRequestPolicyConfig?.HeadersConfig?.Headers ?? [])].sort();

  assert.deepEqual(headers, [
    "cloudfront-forwarded-proto",
    "cloudfront-viewer-address",
    "x-apptheory-original-host",
    "x-apptheory-original-uri",
    "x-facetheory-original-host",
    "x-facetheory-original-uri",
    "x-facetheory-tenant",
    "x-request-id",
    "x-tenant-id",
  ]);
  assert.doesNotMatch(viewerRequestFunction.Properties?.FunctionCode ?? "", /'x-tenant-id'/);
});

test("AppTheorySsrSite wires first-class ISR HTML store and metadata resources", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });

  const htmlStoreBucket = new s3.Bucket(stack, "HtmlStoreBucket", {
    blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
    encryption: s3.BucketEncryption.S3_MANAGED,
    enforceSSL: true,
  });

  const isrMetadataTable = new dynamodb.Table(stack, "IsrMetadataTable", {
    billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
    partitionKey: { name: "pk", type: dynamodb.AttributeType.STRING },
    sortKey: { name: "sk", type: dynamodb.AttributeType.STRING },
    timeToLiveAttribute: "ttl",
  });

  new apptheory.AppTheorySsrSite(stack, "Site", {
    ssrFunction: fn,
    htmlStoreBucket,
    htmlStoreKeyPrefix: "isr-pages",
    isrMetadataTable,
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const lambdaFunctions = Object.values(template.Resources ?? {}).filter(
    (resource) => resource.Type === "AWS::Lambda::Function",
  );
  assert.equal(lambdaFunctions.length, 1);

  const envVars = lambdaFunctions[0].Properties?.Environment?.Variables ?? {};
  assert.equal(envVars.FACETHEORY_ISR_PREFIX, "isr-pages");
  assert.ok(envVars.FACETHEORY_ISR_BUCKET, "Should wire FACETHEORY_ISR_BUCKET");
  assert.ok(envVars.APPTHEORY_CACHE_TABLE_NAME, "Should wire APPTHEORY_CACHE_TABLE_NAME");
  assert.ok(envVars.FACETHEORY_CACHE_TABLE_NAME, "Should wire FACETHEORY_CACHE_TABLE_NAME");
  assert.ok(envVars.CACHE_TABLE_NAME, "Should wire CACHE_TABLE_NAME");
  assert.ok(envVars.CACHE_TABLE, "Should wire CACHE_TABLE");

  const iamPolicies = Object.values(template.Resources ?? {}).filter(
    (resource) => resource.Type === "AWS::IAM::Policy",
  );
  const policyJson = JSON.stringify(iamPolicies);
  assert.match(policyJson, /s3:GetObject/);
  assert.match(policyJson, /s3:PutObject/);
  assert.match(policyJson, /dynamodb:GetItem/);
  assert.match(policyJson, /dynamodb:PutItem/);
});

test("AppTheorySsrSite ssg-isr mode uses the html store as the primary HTML origin", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });

  const htmlStoreBucket = new s3.Bucket(stack, "HtmlStoreBucket", {
    blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
    encryption: s3.BucketEncryption.S3_MANAGED,
    enforceSSL: true,
  });

  new apptheory.AppTheorySsrSite(stack, "Site", {
    ssrFunction: fn,
    mode: apptheory.AppTheorySsrSiteMode.SSG_ISR,
    htmlStoreBucket,
    htmlStoreKeyPrefix: "isr-pages",
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const resources = template.Resources ?? {};
  const distribution = Object.values(resources).find((resource) => resource.Type === "AWS::CloudFront::Distribution");

  assert.ok(distribution, "Should have CloudFront distribution");

  const origins = distribution.Properties?.DistributionConfig?.Origins ?? [];
  const htmlOrigin = origins.find((origin) => origin.OriginPath === "/isr-pages");
  const originGroupMembers =
    distribution.Properties?.DistributionConfig?.OriginGroups?.Items?.[0]?.Members?.Items ?? [];

  assert.ok(htmlOrigin, "Should synthesize an HTML S3 origin with the html store origin path");
  assert.equal(originGroupMembers[0]?.OriginId, htmlOrigin?.Id);
});

test("AppTheorySsrSite ssg-isr mode creates a stable public HTML cache key", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });

  new apptheory.AppTheorySsrSite(stack, "Site", {
    ssrFunction: fn,
    mode: apptheory.AppTheorySsrSiteMode.SSG_ISR,
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const resources = template.Resources ?? {};
  const distribution = Object.values(resources).find((resource) => resource.Type === "AWS::CloudFront::Distribution");
  const cachePolicyEntry = findCachePolicyEntry(resources, "FaceTheory HTML cache policy");

  assert.ok(distribution, "Should have CloudFront distribution");
  assert.ok(cachePolicyEntry, "Should synthesize a custom HTML cache policy");

  const [cachePolicyLogicalId, cachePolicy] = cachePolicyEntry;
  const headers = [
    ...(cachePolicy.Properties?.CachePolicyConfig?.ParametersInCacheKeyAndForwardedToOrigin?.HeadersConfig?.Headers ?? []),
  ].sort();

  assert.equal(cachePolicy.Properties?.CachePolicyConfig?.ParametersInCacheKeyAndForwardedToOrigin?.CookiesConfig?.CookieBehavior, "none");
  assert.equal(cachePolicy.Properties?.CachePolicyConfig?.ParametersInCacheKeyAndForwardedToOrigin?.QueryStringsConfig?.QueryStringBehavior, "all");
  assert.deepEqual(headers, [
    "x-apptheory-original-host",
    "x-facetheory-original-host",
  ]);
  assert.deepEqual(distribution.Properties?.DistributionConfig?.DefaultCacheBehavior?.CachePolicyId, {
    Ref: cachePolicyLogicalId,
  });
});

test("AppTheorySsrSite ssg-isr mode allows explicit tenant headers into the public HTML cache key only in compatibility mode", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });

  new apptheory.AppTheorySsrSite(stack, "Site", {
    ssrFunction: fn,
    mode: apptheory.AppTheorySsrSiteMode.SSG_ISR,
    allowViewerTenantHeaders: true,
    ssrForwardHeaders: ["x-facetheory-tenant"],
  });

  const resources = assertions.Template.fromStack(stack).toJSON().Resources ?? {};
  const cachePolicyEntry = findCachePolicyEntry(resources, "FaceTheory HTML cache policy");

  assert.ok(cachePolicyEntry, "Should synthesize a custom HTML cache policy");

  const [, cachePolicy] = cachePolicyEntry;
  const headers = [
    ...(cachePolicy.Properties?.CachePolicyConfig?.ParametersInCacheKeyAndForwardedToOrigin?.HeadersConfig?.Headers ?? []),
  ].sort();

  assert.deepEqual(headers, [
    "x-apptheory-original-host",
    "x-facetheory-original-host",
    "x-facetheory-tenant",
    "x-tenant-id",
  ]);
});

test("AppTheorySsrSite ssg-isr mode synthesizes origin-group fallback and edge rewrite", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });

  new apptheory.AppTheorySsrSite(stack, "Site", {
    ssrFunction: fn,
    mode: apptheory.AppTheorySsrSiteMode.SSG_ISR,
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const resources = Object.values(template.Resources ?? {});
  const resourceEntries = Object.entries(template.Resources ?? {});
  const distribution = resources.find((resource) => resource.Type === "AWS::CloudFront::Distribution");
  const functions = resources.filter((resource) => resource.Type === "AWS::CloudFront::Function");
  const requestFunction = functions.find((resource) =>
    String(resource.Properties?.FunctionConfig?.Comment ?? "").includes("viewer-request"),
  );
  const cachePolicyEntry = findCachePolicyEntry(template.Resources ?? {}, "FaceTheory HTML cache policy");
  const htmlOriginRequestPolicyEntry = resourceEntries.find(
    ([, resource]) =>
      resource.Type === "AWS::CloudFront::OriginRequestPolicy" &&
      resource.Properties?.OriginRequestPolicyConfig?.CookiesConfig?.CookieBehavior === "none",
  );

  assert.ok(distribution, "Should have CloudFront distribution");
  assert.ok(requestFunction, "Should have SSR viewer-request function");
  assert.ok(cachePolicyEntry, "Should synthesize the shared HTML cache policy");
  assert.ok(htmlOriginRequestPolicyEntry, "Should synthesize the shared HTML origin request policy");
  assert.equal(distribution.Properties?.DistributionConfig?.OriginGroups?.Quantity, 1);
  assert.equal(distribution.Properties?.DistributionConfig?.DefaultCacheBehavior?.FunctionAssociations?.length, 2);
  assert.deepEqual(distribution.Properties?.DistributionConfig?.DefaultCacheBehavior?.AllowedMethods, [
    "GET",
    "HEAD",
    "OPTIONS",
  ]);

  const originGroupMembers =
    distribution.Properties?.DistributionConfig?.OriginGroups?.Items?.[0]?.Members?.Items ?? [];
  const fallbackStatusCodes =
    distribution.Properties?.DistributionConfig?.OriginGroups?.Items?.[0]?.FailoverCriteria?.StatusCodes?.Items ?? [];
  const cacheBehaviors = distribution.Properties?.DistributionConfig?.CacheBehaviors ?? [];
  const origins = distribution.Properties?.DistributionConfig?.Origins ?? [];
  const originsById = new Map(origins.map((origin) => [origin.Id, origin]));
  const hydrationBehavior = cacheBehaviors.find((behavior) => behavior.PathPattern === "_facetheory/data/*");
  const hydrationRootBehavior = cacheBehaviors.find((behavior) => behavior.PathPattern === "_facetheory/data");
  const ssrDataBehavior = cacheBehaviors.find((behavior) => behavior.PathPattern === "_facetheory/ssr-data/*");
  const ssrDataRootBehavior = cacheBehaviors.find((behavior) => behavior.PathPattern === "_facetheory/ssr-data");

  assert.equal(originGroupMembers.length, 2);
  assert.deepEqual(fallbackStatusCodes, [403, 404]);
  assert.ok(hydrationBehavior, "Should keep FaceTheory hydration path on direct S3 behavior");
  assert.ok(hydrationRootBehavior, "Should keep FaceTheory hydration root on direct S3 behavior");
  assert.ok(ssrDataBehavior, "Should route FaceTheory SSR data sidecar path to direct SSR behavior");
  assert.ok(ssrDataRootBehavior, "Should route FaceTheory SSR data sidecar root to direct SSR behavior");

  const hydrationOrigin = originsById.get(hydrationBehavior.TargetOriginId);
  const ssrDataOrigin = originsById.get(ssrDataBehavior.TargetOriginId);

  assert.ok(hydrationOrigin?.S3OriginConfig, "FaceTheory SSG hydration sidecars should stay on S3");
  assert.equal(ssrDataOrigin?.CustomOriginConfig?.OriginProtocolPolicy, "https-only");
  assert.ok(ssrDataOrigin?.OriginAccessControlId, "FaceTheory SSR data sidecars should keep Lambda OAC");
  assert.deepEqual(ssrDataBehavior.AllowedMethods, ["GET", "HEAD", "OPTIONS", "PUT", "PATCH", "POST", "DELETE"]);
  assert.equal(ssrDataBehavior.CachePolicyId, cloudfront.CachePolicy.CACHING_DISABLED.cachePolicyId);
  assert.ok(ssrDataBehavior.OriginRequestPolicyId, "SSR data sidecars should use the Lambda origin request policy");

  const functionCode = String(requestFunction.Properties?.FunctionCode ?? "");
  assert.match(functionCode, /x-apptheory-original-host/);
  assert.match(functionCode, /x-apptheory-original-uri/);
  assert.match(functionCode, /x-facetheory-original-host/);
  assert.match(functionCode, /x-facetheory-original-uri/);
  assert.match(functionCode, /event\.context\.requestId/);
  assert.match(functionCode, /index\.html/);
  assert.match(functionCode, /'\/_facetheory\/data'/);
  assert.match(functionCode, /'\/_facetheory\/ssr-data'/);
});

test("AppTheorySsrSite rejects direct S3 ownership of reserved SSR data sidecars", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });

  assert.throws(
    () =>
      new apptheory.AppTheorySsrSite(stack, "Site", {
        ssrFunction: fn,
        mode: apptheory.AppTheorySsrSiteMode.SSG_ISR,
        directS3PathPatterns: ["/_facetheory/ssr-data/*"],
      }),
    /AppTheorySsrSite received overlapping path pattern "_facetheory\/ssr-data\/\*" for direct S3 paths and direct SSR paths/,
  );
});

test("AppTheorySsrSite rejects broader direct S3 ownership of reserved SSR data sidecars", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });

  assert.throws(
    () =>
      new apptheory.AppTheorySsrSite(stack, "Site", {
        ssrFunction: fn,
        mode: apptheory.AppTheorySsrSiteMode.SSG_ISR,
        directS3PathPatterns: ["/_facetheory/*"],
      }),
    /AppTheorySsrSite received overlapping path patterns "_facetheory\/\*" and "_facetheory\/ssr-data\/\*" for direct S3 paths and direct SSR paths/,
  );
});

test("AppTheorySsrSite rejects broader static HTML ownership of reserved SSR data sidecars", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });

  assert.throws(
    () =>
      new apptheory.AppTheorySsrSite(stack, "Site", {
        ssrFunction: fn,
        mode: apptheory.AppTheorySsrSiteMode.SSG_ISR,
        staticPathPatterns: ["/_facetheory/*"],
      }),
    /AppTheorySsrSite received overlapping path patterns "_facetheory\/data\/\*" and "_facetheory\/\*" for direct S3 paths and static HTML paths/,
  );
});

test("AppTheorySsrSite rejects nested static HTML ownership of reserved SSR data sidecars", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });

  assert.throws(
    () =>
      new apptheory.AppTheorySsrSite(stack, "Site", {
        ssrFunction: fn,
        mode: apptheory.AppTheorySsrSiteMode.SSG_ISR,
        staticPathPatterns: ["/_facetheory/ssr-data/private/*"],
      }),
    /AppTheorySsrSite received overlapping path patterns "_facetheory\/ssr-data\/private\/\*" and "_facetheory\/ssr-data\/\*" for static HTML paths and direct SSR paths/,
  );
});

test("AppTheorySsrSite rejects question-mark wildcard shadows of reserved SSR data sidecars", () => {
  const createStack = (id) => {
    const app = new cdk.App();
    const stack = new cdk.Stack(app, id);
    const fn = new lambda.Function(stack, "Fn", {
      runtime: lambda.Runtime.NODEJS_24_X,
      handler: "index.handler",
      code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
    });

    return { fn, stack };
  };

  const directS3AnySuffix = createStack("DirectS3AnySuffixStack");
  assert.throws(
    () =>
      new apptheory.AppTheorySsrSite(directS3AnySuffix.stack, "Site", {
        ssrFunction: directS3AnySuffix.fn,
        mode: apptheory.AppTheorySsrSiteMode.SSG_ISR,
        directS3PathPatterns: ["/_facetheory/ssr-data?*"],
      }),
    /AppTheorySsrSite received overlapping path patterns "_facetheory\/ssr-data\?\*" and "_facetheory\/ssr-data\/\*" for direct S3 paths and direct SSR paths/,
  );

  const staticAnySuffix = createStack("StaticAnySuffixStack");
  assert.throws(
    () =>
      new apptheory.AppTheorySsrSite(staticAnySuffix.stack, "Site", {
        ssrFunction: staticAnySuffix.fn,
        mode: apptheory.AppTheorySsrSiteMode.SSG_ISR,
        staticPathPatterns: ["/_facetheory/ssr-data?*"],
      }),
    /AppTheorySsrSite received overlapping path patterns "_facetheory\/ssr-data\?\*" and "_facetheory\/ssr-data\/\*" for static HTML paths and direct SSR paths/,
  );

  const directS3SegmentCharacter = createStack("DirectS3SegmentCharacterStack");
  assert.throws(
    () =>
      new apptheory.AppTheorySsrSite(directS3SegmentCharacter.stack, "Site", {
        ssrFunction: directS3SegmentCharacter.fn,
        mode: apptheory.AppTheorySsrSiteMode.SSG_ISR,
        directS3PathPatterns: ["/_facetheory/ssr-dat?/*"],
      }),
    /AppTheorySsrSite received overlapping path patterns "_facetheory\/ssr-dat\?\/\*" and "_facetheory\/ssr-data\/\*" for direct S3 paths and direct SSR paths/,
  );
});

test("AppTheorySsrSite expands static HTML and direct SSR path patterns for root plus nested routes", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });

  new apptheory.AppTheorySsrSite(stack, "Site", {
    ssrFunction: fn,
    mode: apptheory.AppTheorySsrSiteMode.SSG_ISR,
    staticPathPatterns: ["/marketing/*"],
    ssrPathPatterns: ["/actions/*"],
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const resources = Object.values(template.Resources ?? {});
  const resourceEntries = Object.entries(template.Resources ?? {});
  const distribution = resources.find((resource) => resource.Type === "AWS::CloudFront::Distribution");
  const functions = resources.filter((resource) => resource.Type === "AWS::CloudFront::Function");
  const requestFunction = functions.find((resource) =>
    String(resource.Properties?.FunctionConfig?.Comment ?? "").includes("viewer-request"),
  );
  const cachePolicyEntry = findCachePolicyEntry(template.Resources ?? {}, "FaceTheory HTML cache policy");
  const htmlOriginRequestPolicyEntry = resourceEntries.find(
    ([, resource]) =>
      resource.Type === "AWS::CloudFront::OriginRequestPolicy" &&
      resource.Properties?.OriginRequestPolicyConfig?.CookiesConfig?.CookieBehavior === "none",
  );

  assert.ok(distribution, "Should have CloudFront distribution");
  assert.ok(requestFunction, "Should have SSR viewer-request function");
  assert.ok(cachePolicyEntry, "Should synthesize the shared HTML cache policy");
  assert.ok(htmlOriginRequestPolicyEntry, "Should synthesize the shared HTML origin request policy");

  const cacheBehaviors = distribution.Properties?.DistributionConfig?.CacheBehaviors ?? [];
  const marketingRootBehavior = cacheBehaviors.find((behavior) => behavior.PathPattern === "marketing");
  const marketingWildcardBehavior = cacheBehaviors.find((behavior) => behavior.PathPattern === "marketing/*");
  const actionsRootBehavior = cacheBehaviors.find((behavior) => behavior.PathPattern === "actions");
  const actionsWildcardBehavior = cacheBehaviors.find((behavior) => behavior.PathPattern === "actions/*");

  assert.ok(marketingRootBehavior, "Should synthesize exact-root S3 behavior for static HTML sections");
  assert.ok(marketingWildcardBehavior, "Should synthesize wildcard S3 behavior for static HTML sections");
  assert.ok(actionsRootBehavior, "Should synthesize exact-root Lambda behavior for direct SSR paths");
  assert.ok(actionsWildcardBehavior, "Should synthesize wildcard Lambda behavior for direct SSR paths");
  assert.deepEqual(marketingRootBehavior.AllowedMethods, ["GET", "HEAD", "OPTIONS"]);
  assert.deepEqual(marketingRootBehavior.CachePolicyId, { Ref: cachePolicyEntry[0] });
  assert.deepEqual(marketingWildcardBehavior.CachePolicyId, { Ref: cachePolicyEntry[0] });
  assert.deepEqual(marketingRootBehavior.OriginRequestPolicyId, { Ref: htmlOriginRequestPolicyEntry[0] });
  assert.deepEqual(marketingWildcardBehavior.OriginRequestPolicyId, { Ref: htmlOriginRequestPolicyEntry[0] });
  assert.deepEqual(actionsWildcardBehavior.AllowedMethods, ["GET", "HEAD", "OPTIONS", "PUT", "PATCH", "POST", "DELETE"]);
  assert.ok(actionsWildcardBehavior.OriginRequestPolicyId, "Direct SSR paths should keep the Lambda origin contract");

  const functionCode = String(requestFunction.Properties?.FunctionCode ?? "");
  assert.match(functionCode, /lambdaPassthroughPrefixes/);
  assert.match(functionCode, /\/actions/);
  assert.doesNotMatch(functionCode, /\/marketing'/);
});

test("AppTheorySsrSite defaults to FaceTheory CDN response headers and origin cache-control policies", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });

  new apptheory.AppTheorySsrSite(stack, "Site", {
    ssrFunction: fn,
    mode: apptheory.AppTheorySsrSiteMode.SSG_ISR,
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const templateResources = template.Resources ?? {};
  const resources = Object.values(templateResources);
  const distribution = resources.find((resource) => resource.Type === "AWS::CloudFront::Distribution");
  const responseHeadersPolicies = resources.filter((resource) => resource.Type === "AWS::CloudFront::ResponseHeadersPolicy");

  assert.ok(distribution, "Should have CloudFront distribution");
  assert.equal(responseHeadersPolicies.length, 1);

  const [policy] = responseHeadersPolicies;
  const responseHeadersConfig = policy.Properties?.ResponseHeadersPolicyConfig ?? {};
  const securityHeaders = responseHeadersConfig.SecurityHeadersConfig ?? {};
  const customHeaders = responseHeadersConfig.CustomHeadersConfig?.Items ?? [];

  assert.equal(securityHeaders.StrictTransportSecurity?.Preload, true);
  assert.equal(securityHeaders.ContentTypeOptions?.Override, true);
  assert.equal(securityHeaders.FrameOptions?.FrameOption, "DENY");
  assert.equal(securityHeaders.ReferrerPolicy?.ReferrerPolicy, "strict-origin-when-cross-origin");
  assert.equal(securityHeaders.XSSProtection?.Override, true);
  assert.ok(
    customHeaders.some(
      (header) =>
        header.Header === "permissions-policy" &&
        header.Value === "camera=(), microphone=(), geolocation=()",
    ),
    "Should include restrictive permissions-policy header",
  );

  const defaultBehavior = distribution.Properties?.DistributionConfig?.DefaultCacheBehavior ?? {};
  const staticBehaviors = distribution.Properties?.DistributionConfig?.CacheBehaviors ?? [];
  const htmlCachePolicyEntry = findCachePolicyEntry(templateResources, "FaceTheory HTML cache policy");
  const staticAssetsCachePolicyEntry = findCachePolicyEntry(templateResources, "AppTheory direct S3 asset/data");

  assert.ok(htmlCachePolicyEntry, "Should synthesize a dedicated HTML cache policy for the default HTML behavior");
  assert.ok(staticAssetsCachePolicyEntry, "Should synthesize a dedicated direct-S3 static asset cache policy");
  assert.deepEqual(defaultBehavior.CachePolicyId, { Ref: htmlCachePolicyEntry[0] });
  assert.ok(defaultBehavior.ResponseHeadersPolicyId, "Default behavior should use response headers policy");

  const staticCacheConfig = staticAssetsCachePolicyEntry[1].Properties?.CachePolicyConfig ?? {};
  const staticCacheKey = staticCacheConfig.ParametersInCacheKeyAndForwardedToOrigin ?? {};
  assert.equal(staticCacheConfig.MinTTL, 0);
  assert.equal(staticCacheConfig.DefaultTTL, 86400);
  assert.equal(staticCacheConfig.MaxTTL, 31536000);
  assert.equal(staticCacheKey.HeadersConfig?.HeaderBehavior, "none");
  assert.equal(staticCacheKey.CookiesConfig?.CookieBehavior, "none");
  assert.equal(staticCacheKey.QueryStringsConfig?.QueryStringBehavior, "none");
  assert.equal(staticCacheKey.EnableAcceptEncodingBrotli, true);
  assert.equal(staticCacheKey.EnableAcceptEncodingGzip, true);

  for (const behavior of staticBehaviors) {
    if (String(behavior.PathPattern ?? "").startsWith("_facetheory/ssr-data")) {
      assert.equal(behavior.CachePolicyId, cloudfront.CachePolicy.CACHING_DISABLED.cachePolicyId);
      assert.ok(behavior.OriginRequestPolicyId, "SSR data sidecars should use the Lambda origin request policy");
      continue;
    }
    assert.deepEqual(behavior.CachePolicyId, { Ref: staticAssetsCachePolicyEntry[0] });
    assert.equal(behavior.OriginRequestPolicyId, undefined, "Direct S3 behaviors should not forward viewer headers");
    assert.deepEqual(
      behavior.ResponseHeadersPolicyId,
      defaultBehavior.ResponseHeadersPolicyId,
      "Static behaviors should share the default response headers policy",
    );
  }
});

test("AppTheorySsrSite rejects disallowed SSR origin request headers", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });

  assert.throws(
    () =>
      new apptheory.AppTheorySsrSite(stack, "Site", {
        ssrFunction: fn,
        ssrForwardHeaders: ["host", " x-forwarded-proto "],
      }),
    /AppTheorySsrSite disallows ssrForwardHeaders: host, x-forwarded-proto/,
  );
});

// ============================================================================
// AppTheoryRestApiRouter tests
// ============================================================================

test("AppTheoryRestApiRouter (multi-Lambda) synthesizes expected template", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const sseFn = new lambda.Function(stack, "SseFn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'sse' });"),
  });

  const graphqlFn = new lambda.Function(stack, "GraphqlFn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'graphql' });"),
  });

  const apiFn = new lambda.Function(stack, "ApiFn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'api' });"),
  });

  const inventoryFn = new lambda.Function(stack, "InventoryFn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'inventory' });"),
  });

  const router = new apptheory.AppTheoryRestApiRouter(stack, "Router", {
    apiName: "apptheory-router-test",
  });

  // SSE streaming
  router.addLambdaIntegration("/sse", ["GET"], sseFn, { streaming: true });

  // GraphQL
  router.addLambdaIntegration("/api/graphql", ["POST"], graphqlFn);

  // Proxy catch-all
  router.addLambdaIntegration("/{proxy+}", ["ANY"], apiFn);

  // Inventory-driven path (proof of multi-Lambda scaling)
  router.addLambdaIntegration("/inventory/{id}", ["GET", "PUT", "DELETE"], inventoryFn);

  const template = assertions.Template.fromStack(stack).toJSON();
  assertStreamingRouteStageVariable(template, "GET", "/sse");
  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("rest-api-router-multi-lambda", template);
  } else {
    expectSnapshot("rest-api-router-multi-lambda", template);
  }
});

test("AppTheoryRestApiRouter omits REST compression configuration by default", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });

  const router = new apptheory.AppTheoryRestApiRouter(stack, "Router", {
    apiName: "apptheory-router-compression-default",
  });
  router.addLambdaIntegration("/{proxy+}", ["ANY"], fn);

  const template = assertions.Template.fromStack(stack).toJSON();
  const restApi = singleRestApiResource(template);
  assert.equal(
    Object.prototype.hasOwnProperty.call(restApi.Properties ?? {}, "MinimumCompressionSize"),
    false,
    "Should not synthesize a compression threshold unless configured",
  );
});

test("AppTheoryRestApiRouter maps REST compression threshold when configured", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });

  const router = new apptheory.AppTheoryRestApiRouter(stack, "Router", {
    apiName: "apptheory-router-compression-enabled",
    minimumCompressionSize: 1024,
  });
  router.addLambdaIntegration("/{proxy+}", ["ANY"], fn);

  const template = assertions.Template.fromStack(stack).toJSON();
  const restApi = singleRestApiResource(template);
  assert.equal(restApi.Properties?.MinimumCompressionSize, 1024);
});

test("AppTheoryRestApiRouter can suppress test-invoke-stage permissions", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const sseFn = new lambda.Function(stack, "SseFn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'sse' });"),
  });

  const graphqlFn = new lambda.Function(stack, "GraphqlFn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'graphql' });"),
  });

  const apiFn = new lambda.Function(stack, "ApiFn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'api' });"),
  });

  const inventoryFn = new lambda.Function(stack, "InventoryFn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'inventory' });"),
  });

  const router = new apptheory.AppTheoryRestApiRouter(stack, "Router", {
    apiName: "apptheory-router-no-test-invoke",
    allowTestInvoke: false,
  });

  router.addLambdaIntegration("/sse", ["GET"], sseFn, { streaming: true });
  router.addLambdaIntegration("/api/graphql", ["POST"], graphqlFn);
  router.addLambdaIntegration("/{proxy+}", ["ANY"], apiFn);
  router.addLambdaIntegration("/inventory/{id}", ["GET", "PUT", "DELETE"], inventoryFn);

  const template = assertions.Template.fromStack(stack).toJSON();
  assert.equal(lambdaPermissionCount(template), 6, "Should synthesize one permission per method/path pair without test invoke");
  assertNoTestInvokeStagePermissions(template);

  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("rest-api-router-multi-lambda-no-test-invoke", template);
  } else {
    expectSnapshot("rest-api-router-multi-lambda-no-test-invoke", template);
  }
});

test("AppTheoryRestApiRouter can use API-scoped invoke permissions", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const sseFn = new lambda.Function(stack, "SseFn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'sse' });"),
  });

  const graphqlFn = new lambda.Function(stack, "GraphqlFn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'graphql' });"),
  });

  const apiFn = new lambda.Function(stack, "ApiFn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'api' });"),
  });

  const inventoryFn = new lambda.Function(stack, "InventoryFn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'inventory' });"),
  });

  const router = new apptheory.AppTheoryRestApiRouter(stack, "Router", {
    apiName: "apptheory-router-api-scoped",
    scopePermissionToMethod: false,
  });

  router.addLambdaIntegration("/sse", ["GET"], sseFn, { streaming: true });
  router.addLambdaIntegration("/api/graphql", ["POST"], graphqlFn);
  router.addLambdaIntegration("/{proxy+}", ["ANY"], apiFn);
  router.addLambdaIntegration("/inventory/{id}", ["GET", "PUT", "DELETE"], inventoryFn);

  const template = assertions.Template.fromStack(stack).toJSON();
  assert.equal(lambdaPermissionCount(template), 4, "Should synthesize one API-scoped permission per Lambda");
  assertNoTestInvokeStagePermissions(template);

  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("rest-api-router-multi-lambda-api-scoped-permissions", template);
  } else {
    expectSnapshot("rest-api-router-multi-lambda-api-scoped-permissions", template);
  }
});

test("AppTheoryRestApiRouter (streaming parity) synthesizes expected template", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });

  const router = new apptheory.AppTheoryRestApiRouter(stack, "Router", {
    apiName: "apptheory-streaming-test",
  });

  // Add a streaming route
  router.addLambdaIntegration("/sse", ["GET"], fn, { streaming: true });
  router.addLambdaIntegration("/events", ["GET"], fn, { streaming: true });

  // Add a non-streaming route for comparison
  router.addLambdaIntegration("/api", ["GET", "POST"], fn);

  const template = assertions.Template.fromStack(stack).toJSON();

  // Verify the streaming routes have the correct configuration
  const methods = template.Resources;
  let streamingMethodCount = 0;

  for (const [key, resource] of Object.entries(methods)) {
    if (resource.Type === "AWS::ApiGateway::Method") {
      const integration = resource.Properties?.Integration;
      if (integration?.ResponseTransferMode === "STREAM") {
        streamingMethodCount++;
        // Verify URI contains /response-streaming-invocations
        const uri = integration.Uri;
        if (uri && uri["Fn::Join"]) {
          const uriParts = uri["Fn::Join"][1];
          const hasStreamingUri = uriParts.some(
            (p) => typeof p === "string" && p.includes("/response-streaming-invocations"),
          );
          assert.ok(hasStreamingUri, `Method ${key} should have streaming invocation URI`);
        }
        // Verify timeout is 900000ms (15 minutes)
        assert.equal(integration.TimeoutInMillis, 900000, `Method ${key} should have 15min timeout`);
      }
    }
  }

  assert.ok(streamingMethodCount >= 2, "Should have at least 2 streaming methods");
  assertStreamingRouteStageVariable(template, "GET", "/sse");
  assertStreamingRouteStageVariable(template, "GET", "/events");
  assert.equal(restApiStageVariables(template)[restApiStreamingRouteStageVariableName("GET", "/api")], undefined);

  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("rest-api-router-streaming", template);
  } else {
    expectSnapshot("rest-api-router-streaming", template);
  }
});

test("AppTheoryRestApiRouter (stage options) synthesizes expected template", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });

  const router = new apptheory.AppTheoryRestApiRouter(stack, "Router", {
    apiName: "apptheory-stage-test",
    stage: {
      stageName: "dev",
      accessLogging: true,
      accessLogRetention: logs.RetentionDays.ONE_WEEK,
      detailedMetrics: true,
      throttlingRateLimit: 100,
      throttlingBurstLimit: 200,
    },
  });

  router.addLambdaIntegration("/api/{proxy+}", ["ANY"], fn);

  const template = assertions.Template.fromStack(stack).toJSON();
  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("rest-api-router-stage", template);
  } else {
    expectSnapshot("rest-api-router-stage", template);
  }
});

test("AppTheoryRestApiRouter (domain + Route53) synthesizes expected template", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });

  const zone = new route53.PublicHostedZone(stack, "Zone", { zoneName: "example.com" });
  const cert = new apptheory.AppTheoryCertificate(stack, "Cert", {
    domainName: "api.example.com",
    hostedZone: zone,
  });

  const router = new apptheory.AppTheoryRestApiRouter(stack, "Router", {
    apiName: "apptheory-domain-test",
    domain: {
      domainName: "api.example.com",
      certificate: cert.certificate,
      hostedZone: zone,
    },
  });

  router.addLambdaIntegration("/{proxy+}", ["ANY"], fn);

  const template = assertions.Template.fromStack(stack).toJSON();
  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("rest-api-router-domain", template);
  } else {
    expectSnapshot("rest-api-router-domain", template);
  }
});

// ============================================================================
// AppTheoryPathRoutedFrontend tests
// ============================================================================

const s3 = require("aws-cdk-lib/aws-s3");

test("AppTheoryPathRoutedFrontend (basic) synthesizes expected template", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  new apptheory.AppTheoryPathRoutedFrontend(stack, "Frontend", {
    apiOriginUrl: "https://api.example.com",
    enableLogging: false,
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("path-routed-frontend-basic", template);
  } else {
    expectSnapshot("path-routed-frontend-basic", template);
  }
});

test("AppTheoryPathRoutedFrontend (api origin with path) synthesizes expected template", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  new apptheory.AppTheoryPathRoutedFrontend(stack, "Frontend", {
    apiOriginUrl: "https://api.example.com/prod",
    enableLogging: false,
  });

  const template = assertions.Template.fromStack(stack).toJSON();

  // Verify originPath is applied to the API origin
  const distributions = Object.entries(template.Resources).filter(
    ([key, resource]) => resource.Type === "AWS::CloudFront::Distribution",
  );
  assert.ok(distributions.length >= 1, "Should have CloudFront Distribution");

  const distribution = distributions[0][1];
  const origins = distribution.Properties?.DistributionConfig?.Origins ?? [];
  const apiOrigin = origins.find((o) => o.DomainName === "api.example.com");
  assert.ok(apiOrigin, "Should have API origin configured");
  assert.equal(apiOrigin.OriginPath, "/prod", "API origin should have originPath '/prod'");

  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("path-routed-frontend-api-origin-path", template);
  } else {
    expectSnapshot("path-routed-frontend-api-origin-path", template);
  }
});

test("AppTheoryPathRoutedFrontend (multi-SPA) synthesizes expected template", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const clientBucket = new s3.Bucket(stack, "ClientBucket");
  const authBucket = new s3.Bucket(stack, "AuthBucket");

  new apptheory.AppTheoryPathRoutedFrontend(stack, "Frontend", {
    apiOriginUrl: "https://api.example.com",
    spaOrigins: [
      { bucket: clientBucket, pathPattern: "/l/*" },
      { bucket: authBucket, pathPattern: "/auth/*" },
    ],
    apiBypassPaths: [{ pathPattern: "/auth/wallet/*" }],
    enableLogging: false,
  });

  const template = assertions.Template.fromStack(stack).toJSON();

  // Verify CloudFront Function is created
  const functions = Object.entries(template.Resources).filter(
    ([key, resource]) => resource.Type === "AWS::CloudFront::Function",
  );
  assert.ok(functions.length >= 1, "Should have at least 1 CloudFront Function for SPA rewrite");

  // Verify additional behaviors are configured
  const distributions = Object.entries(template.Resources).filter(
    ([key, resource]) => resource.Type === "AWS::CloudFront::Distribution",
  );
  assert.ok(distributions.length >= 1, "Should have CloudFront Distribution");

  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("path-routed-frontend-multi-spa", template);
  } else {
    expectSnapshot("path-routed-frontend-multi-spa", template);
  }
});

test("AppTheoryPathRoutedFrontend normalizes Go jsii SPA rewrite enum values", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const clientBucket = new s3.Bucket(stack, "ClientBucket");

  new apptheory.AppTheoryPathRoutedFrontend(stack, "Frontend", {
    apiOriginUrl: "https://api.example.com",
    spaOrigins: [{ bucket: clientBucket, pathPattern: "/l/*", rewriteMode: "SPA" }],
    enableLogging: false,
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const functions = Object.values(template.Resources).filter(
    (resource) => resource.Type === "AWS::CloudFront::Function",
  );
  assert.equal(functions.length, 1, "Should attach the SPA rewrite function for uppercase SPA");
  const code = String(functions[0].Properties?.FunctionCode ?? "");
  assert.match(code, /rewriteMode: 'spa'/);
  assert.doesNotMatch(code, /rewriteMode: 'SPA'/);
});

test("AppTheoryPathRoutedFrontend normalizes Go jsii NONE rewrite enum values", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const clientBucket = new s3.Bucket(stack, "ClientBucket");

  new apptheory.AppTheoryPathRoutedFrontend(stack, "Frontend", {
    apiOriginUrl: "https://api.example.com",
    spaOrigins: [{ bucket: clientBucket, pathPattern: "/l/*", rewriteMode: "NONE" }],
    enableLogging: false,
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const functions = Object.values(template.Resources).filter(
    (resource) => resource.Type === "AWS::CloudFront::Function",
  );
  assert.equal(functions.length, 0, "Should not attach a rewrite function for uppercase NONE");
});

test("AppTheoryPathRoutedFrontend (domain + Route53) synthesizes expected template", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const clientBucket = new s3.Bucket(stack, "ClientBucket");
  const zone = new route53.PublicHostedZone(stack, "Zone", { zoneName: "example.com" });
  const cert = new apptheory.AppTheoryCertificate(stack, "Cert", {
    domainName: "app.example.com",
    hostedZone: zone,
  });

  new apptheory.AppTheoryPathRoutedFrontend(stack, "Frontend", {
    apiOriginUrl: "https://api.example.com",
    spaOrigins: [{ bucket: clientBucket, pathPattern: "/l/*" }],
    domain: {
      domainName: "app.example.com",
      certificate: cert.certificate,
      hostedZone: zone,
    },
    enableLogging: false,
  });

  const template = assertions.Template.fromStack(stack).toJSON();

  // Verify Route53 A record is created
  const aRecords = Object.entries(template.Resources).filter(
    ([key, resource]) => resource.Type === "AWS::Route53::RecordSet",
  );
  assert.ok(aRecords.length >= 1, "Should have Route53 A record");

  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("path-routed-frontend-domain", template);
  } else {
    expectSnapshot("path-routed-frontend-domain", template);
  }
});

test("AppTheoryPathRoutedFrontend auto-creates hosted-zone certificate only in explicit us-east-1 stacks", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack", {
    env: { account: "123456789012", region: "us-east-1" },
  });

  const clientBucket = new s3.Bucket(stack, "ClientBucket");
  const zone = new route53.PublicHostedZone(stack, "Zone", { zoneName: "example.com" });

  new apptheory.AppTheoryPathRoutedFrontend(stack, "Frontend", {
    apiOriginUrl: "https://api.example.com",
    spaOrigins: [{ bucket: clientBucket, pathPattern: "/l/*" }],
    domain: {
      domainName: "app.example.com",
      hostedZone: zone,
    },
    enableLogging: false,
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const certificates = resourcesOfType(template, "AWS::CertificateManager::Certificate");
  assert.equal(certificates.length, 1, "Should synthesize one non-deprecated ACM certificate resource");
  assert.equal(certificates[0].Properties?.DomainName, "app.example.com");
});

test("AppTheoryPathRoutedFrontend rejects hosted-zone certificate creation for environment-agnostic stacks", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const clientBucket = new s3.Bucket(stack, "ClientBucket");
  const zone = new route53.PublicHostedZone(stack, "Zone", { zoneName: "example.com" });

  assert.throws(
    () =>
      new apptheory.AppTheoryPathRoutedFrontend(stack, "Frontend", {
        apiOriginUrl: "https://api.example.com",
        spaOrigins: [{ bucket: clientBucket, pathPattern: "/l/*" }],
        domain: {
          domainName: "app.example.com",
          hostedZone: zone,
        },
        enableLogging: false,
      }),
    /AppTheoryPathRoutedFrontend cannot create a hosted-zone CloudFront certificate unless the stack region is explicitly us-east-1; stack region is unresolved\. Provide domain\.certificate or domain\.certificateArn/,
  );
});

// ============================================================================
// AppTheoryMediaCdn tests
// ============================================================================

test("AppTheoryMediaCdn (basic) synthesizes expected template", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  new apptheory.AppTheoryMediaCdn(stack, "MediaCdn", {
    comment: "Basic media CDN",
    enableLogging: false,
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("media-cdn-basic", template);
  } else {
    expectSnapshot("media-cdn-basic", template);
  }
});

test("AppTheoryMediaCdn (existing bucket) synthesizes expected template", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const existingBucket = new s3.Bucket(stack, "ExistingBucket");

  new apptheory.AppTheoryMediaCdn(stack, "MediaCdn", {
    bucket: existingBucket,
    enableLogging: false,
    comment: "Media CDN with existing bucket",
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("media-cdn-existing-bucket", template);
  } else {
    expectSnapshot("media-cdn-existing-bucket", template);
  }
});

test("AppTheoryMediaCdn (domain + Route53) synthesizes expected template", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const zone = new route53.PublicHostedZone(stack, "Zone", { zoneName: "example.com" });
  const cert = new apptheory.AppTheoryCertificate(stack, "Cert", {
    domainName: "media.example.com",
    hostedZone: zone,
  });

  new apptheory.AppTheoryMediaCdn(stack, "MediaCdn", {
    domain: {
      domainName: "media.example.com",
      certificate: cert.certificate,
      hostedZone: zone,
    },
    enableLogging: false,
    comment: "Media CDN with custom domain",
  });

  const template = assertions.Template.fromStack(stack).toJSON();

  // Verify Route53 A record is created
  const aRecords = Object.entries(template.Resources).filter(
    ([key, resource]) => resource.Type === "AWS::Route53::RecordSet",
  );
  assert.ok(aRecords.length >= 1, "Should have Route53 A record");

  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("media-cdn-domain", template);
  } else {
    expectSnapshot("media-cdn-domain", template);
  }
});

test("AppTheoryMediaCdn auto-creates hosted-zone certificate only in explicit us-east-1 stacks", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack", {
    env: { account: "123456789012", region: "us-east-1" },
  });

  const zone = new route53.PublicHostedZone(stack, "Zone", { zoneName: "example.com" });

  new apptheory.AppTheoryMediaCdn(stack, "MediaCdn", {
    domain: {
      domainName: "media.example.com",
      hostedZone: zone,
    },
    enableLogging: false,
    comment: "Media CDN with auto-created hosted-zone certificate",
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const certificates = resourcesOfType(template, "AWS::CertificateManager::Certificate");
  assert.equal(certificates.length, 1, "Should synthesize one non-deprecated ACM certificate resource");
  assert.equal(certificates[0].Properties?.DomainName, "media.example.com");
});

test("AppTheoryMediaCdn rejects hosted-zone certificate creation for environment-agnostic stacks", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const zone = new route53.PublicHostedZone(stack, "Zone", { zoneName: "example.com" });

  assert.throws(
    () =>
      new apptheory.AppTheoryMediaCdn(stack, "MediaCdn", {
        domain: {
          domainName: "media.example.com",
          hostedZone: zone,
        },
        enableLogging: false,
      }),
    /AppTheoryMediaCdn cannot create a hosted-zone CloudFront certificate unless the stack region is explicitly us-east-1; stack region is unresolved\. Provide domain\.certificate or domain\.certificateArn/,
  );
});

test("AppTheoryMediaCdn (private media with key group) synthesizes expected template", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  // Create a public key and key group for testing
  const publicKey = new cloudfront.PublicKey(stack, "TestPublicKey", {
    encodedKey: `-----BEGIN PUBLIC KEY-----
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAudf8/iNkQgdvjEdm6xYS
JAyxd/kGTbJfQNg9YhInb7TSm0dGu0yx8yZ3fnpmH2FBYXZ+NFVW/yfM8xU3FO+e
bykZ3JCsmEbHMEqDnDqPWy1x7a/0XN1+0R/v6bPQ7EHLa6k7VlZjP+zLBbt2T2V0
O0cv9LVGFG/rpwB3g7OXI8DKMc4m50eDFyZN/1lCvF5oIGlgm4pjdD48sUBk3X9S
kSvhVXPl0JNHoGg+Gn4FPK0xQTSzv0r4EfxXPw0fU6zfFHclm0k+K6B9Lb/k0z5d
8Yn8c3JqtXu3F/EzLxVjfWQ2pRHlI9E0q9EuS7UOFD4FD0D3sLfXd8ZNpQ/hdnT1
7wIDAQAB
-----END PUBLIC KEY-----`,
    publicKeyName: "test-public-key",
  });

  const keyGroup = new cloudfront.KeyGroup(stack, "TestKeyGroup", {
    items: [publicKey],
    keyGroupName: "test-key-group",
  });

  new apptheory.AppTheoryMediaCdn(stack, "MediaCdn", {
    privateMedia: {
      keyGroup: keyGroup,
    },
    enableLogging: false,
    comment: "Private media CDN with key group",
  });

  const template = assertions.Template.fromStack(stack).toJSON();

  // Verify the distribution has trusted key groups configured
  const distributions = Object.entries(template.Resources).filter(
    ([key, resource]) => resource.Type === "AWS::CloudFront::Distribution",
  );
  assert.ok(distributions.length >= 1, "Should have CloudFront Distribution");

  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("media-cdn-private-keygroup", template);
  } else {
    expectSnapshot("media-cdn-private-keygroup", template);
  }
});

test("AppTheoryMediaCdn (private media with PEM) synthesizes expected template", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  new apptheory.AppTheoryMediaCdn(stack, "MediaCdn", {
    privateMedia: {
      publicKeyPem: `-----BEGIN PUBLIC KEY-----
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAudf8/iNkQgdvjEdm6xYS
JAyxd/kGTbJfQNg9YhInb7TSm0dGu0yx8yZ3fnpmH2FBYXZ+NFVW/yfM8xU3FO+e
bykZ3JCsmEbHMEqDnDqPWy1x7a/0XN1+0R/v6bPQ7EHLa6k7VlZjP+zLBbt2T2V0
O0cv9LVGFG/rpwB3g7OXI8DKMc4m50eDFyZN/1lCvF5oIGlgm4pjdD48sUBk3X9S
kSvhVXPl0JNHoGg+Gn4FPK0xQTSzv0r4EfxXPw0fU6zfFHclm0k+K6B9Lb/k0z5d
8Yn8c3JqtXu3F/EzLxVjfWQ2pRHlI9E0q9EuS7UOFD4FD0D3sLfXd8ZNpQ/hdnT1
7wIDAQAB
-----END PUBLIC KEY-----`,
      publicKeyName: "media-cdn-public-key",
      keyGroupName: "media-cdn-key-group",
      keyGroupComment: "Key group for private media access",
    },
    enableLogging: false,
    comment: "Private media CDN with PEM key",
  });

  const template = assertions.Template.fromStack(stack).toJSON();

  // Verify that a public key and key group were created
  const publicKeys = Object.entries(template.Resources).filter(
    ([key, resource]) => resource.Type === "AWS::CloudFront::PublicKey",
  );
  assert.ok(publicKeys.length >= 1, "Should have CloudFront PublicKey");

  const keyGroups = Object.entries(template.Resources).filter(
    ([key, resource]) => resource.Type === "AWS::CloudFront::KeyGroup",
  );
  assert.ok(keyGroups.length >= 1, "Should have CloudFront KeyGroup");

  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("media-cdn-private-pem", template);
  } else {
    expectSnapshot("media-cdn-private-pem", template);
  }
});

test("AppTheoryMediaCdn (full options) synthesizes expected template", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const zone = new route53.PublicHostedZone(stack, "Zone", { zoneName: "example.com" });
  const cert = new apptheory.AppTheoryCertificate(stack, "Cert", {
    domainName: "media.example.com",
    hostedZone: zone,
  });

  new apptheory.AppTheoryMediaCdn(stack, "MediaCdn", {
    bucketName: "my-media-bucket",
    domain: {
      domainName: "media.example.com",
      certificate: cert.certificate,
      hostedZone: zone,
    },
    enableLogging: true,
    priceClass: cloudfront.PriceClass.PRICE_CLASS_100,
    defaultRootObject: "index.html",
    comment: "Full options media CDN",
    removalPolicy: cdk.RemovalPolicy.DESTROY,
    autoDeleteObjects: true,
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("media-cdn-full-options", template);
  } else {
    expectSnapshot("media-cdn-full-options", template);
  }
});

// ============================================================================
// AppTheoryLambdaRole tests
// ============================================================================

test("AppTheoryLambdaRole (baseline) synthesizes expected template", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  new apptheory.AppTheoryLambdaRole(stack, "LambdaRole", {
    roleName: "apptheory-test-role",
    description: "Test Lambda execution role",
  });

  const template = assertions.Template.fromStack(stack).toJSON();

  // Verify: role exists with Lambda as trusted entity
  const roles = Object.entries(template.Resources).filter(
    ([key, resource]) => resource.Type === "AWS::IAM::Role",
  );
  assert.ok(roles.length >= 1, "Should have IAM Role");

  // Verify: baseline managed policy (AWSLambdaBasicExecutionRole) is attached
  const [roleKey, roleResource] = roles[0];
  const managedPolicies = roleResource.Properties?.ManagedPolicyArns || [];
  const hasBasicExecution = managedPolicies.some(
    (p) =>
      (typeof p === "string" && p.includes("AWSLambdaBasicExecutionRole")) ||
      (p["Fn::Join"] && JSON.stringify(p).includes("AWSLambdaBasicExecutionRole")),
  );
  assert.ok(hasBasicExecution, "Should have AWSLambdaBasicExecutionRole managed policy");

  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("lambda-role-baseline", template);
  } else {
    expectSnapshot("lambda-role-baseline", template);
  }
});

test("AppTheoryLambdaRole (with X-Ray) synthesizes expected template", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  new apptheory.AppTheoryLambdaRole(stack, "LambdaRole", {
    enableXRay: true,
    tags: { Environment: "test" },
  });

  const template = assertions.Template.fromStack(stack).toJSON();

  // Verify: X-Ray managed policy is attached
  const roles = Object.entries(template.Resources).filter(
    ([key, resource]) => resource.Type === "AWS::IAM::Role",
  );
  const [roleKey, roleResource] = roles[0];
  const managedPolicies = roleResource.Properties?.ManagedPolicyArns || [];
  const hasXRay = managedPolicies.some(
    (p) =>
      (typeof p === "string" && p.includes("AWSXRayDaemonWriteAccess")) ||
      (p["Fn::Join"] && JSON.stringify(p).includes("AWSXRayDaemonWriteAccess")),
  );
  assert.ok(hasXRay, "Should have AWSXRayDaemonWriteAccess managed policy");

  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("lambda-role-xray", template);
  } else {
    expectSnapshot("lambda-role-xray", template);
  }
});

test("AppTheoryLambdaRole (with KMS permissions) synthesizes expected template", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  // Create KMS keys for testing
  const envKey = new kms.Key(stack, "EnvKey", {
    description: "Environment encryption key",
  });

  const appKey = new kms.Key(stack, "AppKey", {
    description: "Application encryption key",
  });

  new apptheory.AppTheoryLambdaRole(stack, "LambdaRole", {
    roleName: "apptheory-kms-role",
    enableXRay: true,
    environmentEncryptionKeys: [envKey],
    applicationKmsKeys: [appKey],
  });

  const template = assertions.Template.fromStack(stack).toJSON();

  // Verify: KMS policies are created for both environment and application keys
  const policies = Object.entries(template.Resources).filter(
    ([key, resource]) => resource.Type === "AWS::IAM::Policy",
  );
  assert.ok(policies.length >= 1, "Should have inline policies for KMS permissions");

  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("lambda-role-kms", template);
  } else {
    expectSnapshot("lambda-role-kms", template);
  }
});

test("AppTheoryLambdaRole (with additional statements) synthesizes expected template", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const iam = require("aws-cdk-lib/aws-iam");

  new apptheory.AppTheoryLambdaRole(stack, "LambdaRole", {
    roleName: "apptheory-custom-role",
    additionalStatements: [
      new iam.PolicyStatement({
        actions: ["s3:GetObject", "s3:PutObject"],
        resources: ["arn:aws:s3:::my-bucket/*"],
      }),
      new iam.PolicyStatement({
        actions: ["dynamodb:GetItem", "dynamodb:PutItem"],
        resources: ["arn:aws:dynamodb:*:*:table/my-table"],
      }),
    ],
  });

  const template = assertions.Template.fromStack(stack).toJSON();

  // Verify: Additional inline policies are attached
  const policies = Object.entries(template.Resources).filter(
    ([key, resource]) => resource.Type === "AWS::IAM::Policy",
  );
  assert.ok(policies.length >= 1, "Should have inline policy for additional statements");

  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("lambda-role-additional-statements", template);
  } else {
    expectSnapshot("lambda-role-additional-statements", template);
  }
});

function importedMicrovmNetworkContext(stack) {
  const vpc = ec2.Vpc.fromVpcAttributes(stack, "ImportedVpc", {
    vpcId: "vpc-0123456789abcdef0",
    availabilityZones: ["us-east-1a", "us-east-1b"],
    privateSubnetIds: ["subnet-0123456789abcdef0", "subnet-0fedcba9876543210"],
  });
  return {
    vpc,
    subnets: vpc.privateSubnets,
    securityGroups: [
      ec2.SecurityGroup.fromSecurityGroupId(stack, "ConnectorSecurityGroup", "sg-0123456789abcdef0", {
        mutable: false,
      }),
    ],
  };
}

test("AppTheoryMicrovmNetworkConnector synthesizes expected template", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");
  const network = importedMicrovmNetworkContext(stack);

  const connector = new apptheory.AppTheoryMicrovmNetworkConnector(stack, "Connector", {
    ...network,
    connectorName: "apptheory_microvm_connector",
    operatorRoleName: "apptheory-microvm-network-operator",
    networkProtocol: apptheory.AppTheoryMicrovmNetworkProtocol.DUAL_STACK,
    tags: {
      Environment: "test",
      Owner: "apptheory",
    },
  });

  assert.ok(connector.networkConnectorArn, "Should expose the connector ARN token");
  assert.equal(
    connector.networkConnectorKind,
    apptheory.AppTheoryMicrovmNetworkConnectorKind.EGRESS,
    "Created connector should be typed as egress",
  );
  assert.ok(connector.networkConnectorState, "Should expose the connector state token");

  const template = assertions.Template.fromStack(stack).toJSON();
  const connectors = resourcesOfType(template, "AWS::Lambda::NetworkConnector");
  assert.equal(connectors.length, 1, "Should synthesize one Lambda network connector");
  assert.deepEqual(connectors[0].Properties.Configuration.VpcEgressConfiguration.AssociatedComputeResourceTypes, [
    "MicroVm",
  ]);
  assert.deepEqual(connectors[0].Properties.Configuration.VpcEgressConfiguration.SubnetIds, [
    "subnet-0123456789abcdef0",
    "subnet-0fedcba9876543210",
  ]);
  assert.deepEqual(connectors[0].Properties.Configuration.VpcEgressConfiguration.SecurityGroupIds, [
    "sg-0123456789abcdef0",
  ]);

  const policyActions = iamPolicyActions(template);
  assert.ok(policyActions.includes("ec2:CreateNetworkInterface"));
  assert.ok(policyActions.includes("ec2:CreateTags"));
  assert.ok(policyActions.includes("ec2:DescribeSubnets"));

  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("microvm-network-connector", template);
  } else {
    expectSnapshot("microvm-network-connector", template);
  }
});

test("AppTheoryMicrovmNetworkConnector exposes managed ingress, egress, and shell references", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack", {
    env: { account: "123456789012", region: "us-east-1" },
  });

  const allIngress = apptheory.AppTheoryMicrovmNetworkConnector.allIngress(stack, "AllIngress");
  const noIngress = apptheory.AppTheoryMicrovmNetworkConnector.awsManaged(
    stack,
    "NoIngress",
    apptheory.AppTheoryMicrovmManagedNetworkConnector.NO_INGRESS,
  );
  const httpIngress = apptheory.AppTheoryMicrovmNetworkConnector.httpIngress(stack, "HttpIngress");
  const internetEgress = apptheory.AppTheoryMicrovmNetworkConnector.internetEgress(stack, "InternetEgress");
  const shellIngress = apptheory.AppTheoryMicrovmNetworkConnector.shellIngress(stack, "ShellIngress");
  const importedIngress = apptheory.AppTheoryMicrovmNetworkConnector.fromNetworkConnectorArn(
    stack,
    "ImportedIngress",
    "arn:aws:lambda:us-east-1:123456789012:network-connector:custom-ingress",
    apptheory.AppTheoryMicrovmNetworkConnectorKind.INGRESS,
  );

  assert.ok(
    renderedString(allIngress.networkConnectorArn).includes(
      ":lambda:us-east-1:aws:network-connector:aws-network-connector:ALL_INGRESS",
    ),
  );
  assert.ok(
    renderedString(noIngress.networkConnectorArn).includes(
      ":lambda:us-east-1:aws:network-connector:aws-network-connector:NO_INGRESS",
    ),
  );
  assert.ok(
    renderedString(httpIngress.networkConnectorArn).includes(
      ":lambda:us-east-1:aws:network-connector:aws-network-connector:HTTP_INGRESS",
    ),
  );
  assert.ok(
    renderedString(internetEgress.networkConnectorArn).includes(
      ":lambda:us-east-1:aws:network-connector:aws-network-connector:INTERNET_EGRESS",
    ),
  );
  assert.ok(
    renderedString(shellIngress.networkConnectorArn).includes(
      ":lambda:us-east-1:aws:network-connector:aws-network-connector:SHELL_INGRESS",
    ),
  );
  assert.equal(allIngress.networkConnectorKind, apptheory.AppTheoryMicrovmNetworkConnectorKind.INGRESS);
  assert.equal(noIngress.networkConnectorKind, apptheory.AppTheoryMicrovmNetworkConnectorKind.INGRESS);
  assert.equal(httpIngress.networkConnectorKind, apptheory.AppTheoryMicrovmNetworkConnectorKind.INGRESS);
  assert.equal(internetEgress.networkConnectorKind, apptheory.AppTheoryMicrovmNetworkConnectorKind.EGRESS);
  assert.equal(shellIngress.networkConnectorKind, apptheory.AppTheoryMicrovmNetworkConnectorKind.SHELL_INGRESS);
  assert.equal(importedIngress.networkConnectorKind, apptheory.AppTheoryMicrovmNetworkConnectorKind.INGRESS);

  const template = assertions.Template.fromStack(stack).toJSON();
  assert.equal(
    resourcesOfType(template, "AWS::Lambda::NetworkConnector").length,
    0,
    "Managed/imported connector references should synthesize no connector resources",
  );
});

test("AppTheoryMicrovmNetworkConnector can use a caller-provided operator role", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");
  const network = importedMicrovmNetworkContext(stack);
  const operatorRole = iam.Role.fromRoleArn(
    stack,
    "ImportedOperatorRole",
    "arn:aws:iam::123456789012:role/MicrovmOperatorRole",
    { mutable: false },
  );

  new apptheory.AppTheoryMicrovmNetworkConnector(stack, "Connector", {
    ...network,
    connectorName: "provided_role_connector",
    operatorRole,
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  assert.equal(resourcesOfType(template, "AWS::IAM::Role").length, 0, "Should not create an operator role");
  assert.equal(resourcesOfType(template, "AWS::IAM::Policy").length, 0, "Should not mutate the imported role");
  const connectors = resourcesOfType(template, "AWS::Lambda::NetworkConnector");
  assert.equal(connectors.length, 1, "Should synthesize one Lambda network connector");
  assert.equal(connectors[0].Properties.OperatorRole, "arn:aws:iam::123456789012:role/MicrovmOperatorRole");
});

test("AppTheoryMicrovmNetworkConnector normalizes Go jsii protocol enum values", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");
  const network = importedMicrovmNetworkContext(stack);

  new apptheory.AppTheoryMicrovmNetworkConnector(stack, "Connector", {
    ...network,
    connectorName: "go_protocol_connector",
    networkProtocol: "DUAL_STACK",
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const connectors = resourcesOfType(template, "AWS::Lambda::NetworkConnector");
  assert.equal(connectors.length, 1, "Should synthesize one Lambda network connector");
  assert.equal(connectors[0].Properties.Configuration.VpcEgressConfiguration.NetworkProtocol, "DualStack");
});

test("AppTheoryMicrovmNetworkConnector fails closed on invalid props", () => {
  const app = new cdk.App();

  {
    const stack = new cdk.Stack(app, "MissingVpcStack");
    const network = importedMicrovmNetworkContext(stack);
    assert.throws(
      () =>
        new apptheory.AppTheoryMicrovmNetworkConnector(stack, "Connector", {
          subnets: network.subnets,
          securityGroups: network.securityGroups,
        }),
      /requires props\.vpc/,
    );
  }

  {
    const stack = new cdk.Stack(app, "MissingSubnetsStack");
    const network = importedMicrovmNetworkContext(stack);
    assert.throws(
      () =>
        new apptheory.AppTheoryMicrovmNetworkConnector(stack, "Connector", {
          vpc: network.vpc,
          subnets: [],
          securityGroups: network.securityGroups,
        }),
      /at least 1 subnets entry/,
    );
  }

  {
    const stack = new cdk.Stack(app, "MissingSecurityGroupsStack");
    const network = importedMicrovmNetworkContext(stack);
    assert.throws(
      () =>
        new apptheory.AppTheoryMicrovmNetworkConnector(stack, "Connector", {
          vpc: network.vpc,
          subnets: network.subnets,
          securityGroups: [],
        }),
      /at least 1 securityGroups entry/,
    );
  }

  {
    const stack = new cdk.Stack(app, "AmbiguousRoleStack");
    const network = importedMicrovmNetworkContext(stack);
    const operatorRole = iam.Role.fromRoleArn(
      stack,
      "ImportedOperatorRole",
      "arn:aws:iam::123456789012:role/MicrovmOperatorRole",
    );
    assert.throws(
      () =>
        new apptheory.AppTheoryMicrovmNetworkConnector(stack, "Connector", {
          ...network,
          operatorRole,
          operatorRoleName: "not-allowed",
        }),
      /operatorRoleName cannot be used with operatorRole/,
    );
  }

  {
    const stack = new cdk.Stack(app, "InvalidNameStack");
    const network = importedMicrovmNetworkContext(stack);
    assert.throws(
      () =>
        new apptheory.AppTheoryMicrovmNetworkConnector(stack, "Connector", {
          ...network,
          connectorName: "invalid name with spaces",
        }),
      /connectorName must be 1-64 characters/,
    );
  }

  {
    const stack = new cdk.Stack(app, "InvalidProtocolStack");
    const network = importedMicrovmNetworkContext(stack);
    assert.throws(
      () =>
        new apptheory.AppTheoryMicrovmNetworkConnector(stack, "Connector", {
          ...network,
          networkProtocol: "IPv6Only",
        }),
      /networkProtocol must be IPv4 or DualStack/,
    );
  }

  {
    const stack = new cdk.Stack(app, "InvalidManagedConnectorStack");
    assert.throws(
      () => apptheory.AppTheoryMicrovmNetworkConnector.awsManaged(stack, "Connector", "OPEN_WORLD"),
      /managed connector must be ALL_INGRESS/,
    );
  }

  {
    const stack = new cdk.Stack(app, "InvalidReferenceStack");
    assert.throws(
      () =>
        apptheory.AppTheoryMicrovmNetworkConnector.fromNetworkConnectorArn(
          stack,
          "Connector",
          "arn:aws:lambda:us-east-1:123456789012:network-connector:bad connector",
        ),
      /networkConnectorArn must not contain whitespace/,
    );
  }

  {
    const stack = new cdk.Stack(app, "InvalidKindStack");
    assert.throws(
      () =>
        apptheory.AppTheoryMicrovmNetworkConnector.fromNetworkConnectorArn(
          stack,
          "Connector",
          "arn:aws:lambda:us-east-1:123456789012:network-connector:custom",
          "sideways",
        ),
      /networkConnectorKind must be ingress, egress, or shell-ingress/,
    );
  }
});

function importedMicrovmConnector(stack) {
  const network = importedMicrovmNetworkContext(stack);
  const operatorRole = iam.Role.fromRoleArn(
    stack,
    "ImportedMicrovmOperatorRole",
    "arn:aws:iam::123456789012:role/MicrovmOperatorRole",
    { mutable: false },
  );
  return new apptheory.AppTheoryMicrovmNetworkConnector(stack, "Connector", {
    ...network,
    connectorName: "apptheory_microvm_connector",
    operatorRole,
  });
}

function microvmImageProps(connector, overrides = {}) {
  return {
    name: "apptheory-microvm-image",
    description: "AppTheory test MicroVM image",
    baseImageArn: "arn:aws:lambda:us-east-1:123456789012:microvm-image/base",
    baseImageVersion: "1",
    buildRoleArn: "arn:aws:iam::123456789012:role/MicrovmBuildRole",
    codeArtifact: { uri: "s3://apptheory-artifacts/microvm/app.tar" },
    egressNetworkConnectors: [connector],
    hooks: {
      port: 8080,
      microvmImageHooks: {
        ready: apptheory.AppTheoryMicrovmHookMode.ENABLED,
        readyTimeoutInSeconds: 120,
        validate: apptheory.AppTheoryMicrovmHookMode.ENABLED,
        validateTimeoutInSeconds: 300,
      },
      microvmHooks: {
        resume: apptheory.AppTheoryMicrovmHookMode.DISABLED,
        resumeTimeoutInSeconds: 5,
        run: apptheory.AppTheoryMicrovmHookMode.ENABLED,
        runTimeoutInSeconds: 30,
        suspend: apptheory.AppTheoryMicrovmHookMode.ENABLED,
        suspendTimeoutInSeconds: 10,
        terminate: apptheory.AppTheoryMicrovmHookMode.ENABLED,
        terminateTimeoutInSeconds: 15,
      },
    },
    logging: {
      cloudWatch: {
        logGroup: "/aws/lambda/microvm/apptheory",
        logStream: "image-build",
      },
    },
    resources: [{ minimumMemoryInMiB: 2048 }],
    environmentVariables: [
      { key: "APP_ENV", value: "test" },
      { key: "APPTHEORY_TIER", value: "P2" },
    ],
    tags: {
      Environment: "test",
      Owner: "apptheory",
    },
    ...overrides,
  };
}

test("AppTheoryMicrovmImage synthesizes expected template", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");
  const connector = importedMicrovmConnector(stack);

  const image = new apptheory.AppTheoryMicrovmImage(
    stack,
    "Image",
    microvmImageProps(connector, {
      logging: {
        cloudWatch: {
          logGroup: " /aws/lambda/microvm/apptheory ",
          logStream: " image-build ",
        },
      },
    }),
  );

  assert.ok(image.microvmImageName, "Should expose the image Ref token");
  assert.ok(image.microvmImageArn, "Should expose the image ARN token");
  assert.ok(image.microvmImageState, "Should expose the image state token");
  assert.ok(image.latestActiveImageVersion, "Should expose the latest active image version token");
  assert.ok(image.latestFailedImageVersion, "Should expose the latest failed image version token");
  assert.ok(image.createdAt, "Should expose the created timestamp token");
  assert.ok(image.updatedAt, "Should expose the updated timestamp token");
  assert.deepEqual(image.logging, {
    cloudWatch: {
      logGroup: "/aws/lambda/microvm/apptheory",
      logStream: "image-build",
    },
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const images = resourcesOfType(template, "AWS::Lambda::MicrovmImage");
  assert.equal(images.length, 1, "Should synthesize one Lambda MicroVM image");
  const props = images[0].Properties;
  assert.deepEqual(props.AdditionalOsCapabilities, ["ALL"]);
  assert.deepEqual(props.CpuConfigurations, [{ Architecture: "ARM_64" }]);
  assert.equal(props.CodeArtifact.Uri, "s3://apptheory-artifacts/microvm/app.tar");
  assert.equal(props.BaseImageArn, "arn:aws:lambda:us-east-1:123456789012:microvm-image/base");
  assert.equal(props.BaseImageVersion, "1");
  assert.equal(props.BuildRoleArn, "arn:aws:iam::123456789012:role/MicrovmBuildRole");
  assert.equal(props.Hooks.Port, 8080);
  assert.equal(props.Hooks.MicrovmImageHooks.Ready, "ENABLED");
  assert.equal(props.Hooks.MicrovmHooks.Run, "ENABLED");
  assert.equal(props.Logging.CloudWatch.LogGroup, "/aws/lambda/microvm/apptheory");
  assert.deepEqual(props.Resources, [{ MinimumMemoryInMiB: 2048 }]);
  assert.equal(props.EnvironmentVariables.length, 2);
  assert.ok(props.EgressNetworkConnectors[0].Ref.includes("NetworkConnector"));

  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("microvm-image", template);
  } else {
    expectSnapshot("microvm-image", template);
  }
});

test("AppTheoryMicrovmImage supports disabled logging", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");
  const connector = importedMicrovmConnector(stack);

  const image = new apptheory.AppTheoryMicrovmImage(
    stack,
    "Image",
    microvmImageProps(connector, {
      logging: { disabled: true },
      environmentVariables: undefined,
      hooks: {},
    }),
  );

  const template = assertions.Template.fromStack(stack).toJSON();
  const images = resourcesOfType(template, "AWS::Lambda::MicrovmImage");
  assert.equal(images.length, 1, "Should synthesize one Lambda MicroVM image");
  assert.deepEqual(images[0].Properties.Logging, { Disabled: true });
  assert.deepEqual(images[0].Properties.EnvironmentVariables, []);
  assert.deepEqual(image.logging, { disabled: true });
});

test("AppTheoryMicrovmImage supports endpoint-dispatched no-hook images", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");
  const connector = importedMicrovmConnector(stack);

  new apptheory.AppTheoryMicrovmImage(
    stack,
    "Image",
    microvmImageProps(connector, {
      hooks: {},
    }),
  );

  const template = assertions.Template.fromStack(stack).toJSON();
  const images = resourcesOfType(template, "AWS::Lambda::MicrovmImage");
  assert.equal(images.length, 1, "Should synthesize one Lambda MicroVM image");
  assert.deepEqual(
    images[0].Properties.Hooks,
    {},
    "Endpoint-dispatched AppTheory images must synthesize an explicit empty Hooks object",
  );
});

test("AppTheoryMicrovmImage wires always-on version pruning", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");
  const connector = importedMicrovmConnector(stack);

  new apptheory.AppTheoryMicrovmImage(stack, "Image", microvmImageProps(connector));

  const template = assertions.Template.fromStack(stack).toJSON();
  const resources = template.Resources;
  const imageEntry = Object.entries(resources).find(([, r]) => r.Type === "AWS::Lambda::MicrovmImage");
  assert.ok(imageEntry, "Should synthesize one Lambda MicroVM image");
  const imageResource = imageEntry[1];

  // Ordering is the whole point: the image depends on the prune custom resource,
  // so CloudFormation prunes BEFORE the image update creates a new version.
  assert.ok(Array.isArray(imageResource.DependsOn), "image must carry DependsOn on the prune custom resource");
  const pruneLogicalId = imageResource.DependsOn.find(
    (id) => resources[id] && resources[id].Type === "AWS::CloudFormation::CustomResource",
  );
  assert.ok(pruneLogicalId, "image DependsOn must reference the prune custom resource");

  // The prune custom resource mirrors the rendered image properties so it is
  // re-invoked exactly when the image resource would be updated.
  const pruneResource = resources[pruneLogicalId];
  assert.deepEqual(
    pruneResource.Properties.MicrovmImageProperties,
    imageResource.Properties,
    "prune custom resource must mirror the image properties",
  );

  // The prune handler is inline Node code with the image ARN and region in env.
  const handlerEntry = Object.entries(resources).find(
    ([, r]) => r.Type === "AWS::Lambda::Function" && r.Properties.Handler === "index.handler",
  );
  assert.ok(handlerEntry, "prune handler function must exist");
  const handlerResource = handlerEntry[1];
  assert.equal(handlerResource.Properties.Runtime, "nodejs24.x");
  assert.ok(handlerResource.Properties.Code.ZipFile, "prune handler code must be inline");
  const pruneEnv = handlerResource.Properties.Environment.Variables;
  assert.match(
    renderedString(pruneEnv.APPTHEORY_MICROVM_IMAGE_ARN),
    /microvm-image:apptheory-microvm-image$/,
    "handler env must carry the image ARN in the canonical colon form",
  );
  assert.ok(
    pruneEnv.APPTHEORY_MICROVM_IMAGE_REGION !== undefined,
    "handler env must carry the deployment region",
  );

  // Exactly the three microvm read/delete actions on "*": list versions, delete
  // obsolete ones, and read the parent image state the handler waits on after a
  // delete. The Lambda MicroVMs control plane authorizes the canonical
  // colon-form image ARN and rejects the slash form with HTTP 403 AccessDenied
  // regardless of IAM (live-verified); resource-level IAM scoping support
  // remains untested, so the grant stays on "*". The handler binary itself only
  // ever targets the single image ARN from its env, which is the actual
  // constraint. Still no wildcard service actions, still a single statement.
  const prunePolicies = Object.entries(resources).filter(([, r]) =>
    r.Type === "AWS::IAM::Policy" &&
    JSON.stringify(r.Properties.PolicyDocument).includes("lambda:ListMicrovmImageVersions"),
  );
  assert.equal(prunePolicies.length, 1, "exactly one prune IAM policy");
  const prunePolicyDocument = prunePolicies[0][1].Properties.PolicyDocument;
  assert.equal(prunePolicyDocument.Statement.length, 1, "prune policy must be a single statement");
  const statement = prunePolicyDocument.Statement[0];
  assert.deepEqual(
    [...statement.Action].sort(),
    ["lambda:DeleteMicrovmImageVersion", "lambda:GetMicrovmImage", "lambda:ListMicrovmImageVersions"],
  );
  assert.equal(statement.Effect, "Allow");
  assert.equal(renderedString(statement.Resource), "*");
  assert.ok(
    !statement.Action.some((action) => action.includes("*")),
    "prune policy must not contain wildcard service actions",
  );

  // The handler deletes versions and then waits for the parent image to reach a
  // terminal updatable state, so its timeout must cover the encoded 4-minute
  // settle deadline with margin. The custom resource's own ceiling is larger
  // still: the provider framework's synchronous on-event function runs with
  // CDK's 15-minute framework timeout, and the custom resource keeps
  // CloudFormation's default service timeout, so the prune Lambda is the bound.
  assert.equal(handlerResource.Properties.Timeout, 300, "prune handler timeout must cover the settle deadline");
  const frameworkFunctions = Object.entries(resources).filter(([, r]) =>
    r.Type === "AWS::Lambda::Function" && String(r.Properties.Handler || "").startsWith("framework."),
  );
  assert.ok(frameworkFunctions.length > 0, "provider framework functions must exist");
  for (const [, fn] of frameworkFunctions) {
    assert.ok(
      Number(fn.Properties.Timeout) > handlerResource.Properties.Timeout,
      "the provider framework function must outlast the prune handler it invokes",
    );
  }
  assert.equal(
    pruneResource.Properties.ServiceTimeout,
    undefined,
    "the custom resource keeps CloudFormation's default service timeout",
  );
});

test("AppTheoryMicrovmImage prune settle deadline sits strictly inside every timeout that bounds it", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");
  const connector = importedMicrovmConnector(stack);

  new apptheory.AppTheoryMicrovmImage(stack, "Image", microvmImageProps(connector));

  const template = assertions.Template.fromStack(stack).toJSON();
  const resources = template.Resources;

  const imageEntry = Object.entries(resources).find(([, r]) => r.Type === "AWS::Lambda::MicrovmImage");
  assert.ok(imageEntry, "Should synthesize one Lambda MicroVM image");
  const pruneLogicalId = (imageEntry[1].DependsOn ?? []).find(
    (id) => resources[id] && resources[id].Type === "AWS::CloudFormation::CustomResource",
  );
  assert.ok(pruneLogicalId, "image DependsOn must reference the prune custom resource");
  const pruneResource = resources[pruneLogicalId];

  const handlerEntry = Object.entries(resources).find(
    ([, r]) => r.Type === "AWS::Lambda::Function" && r.Properties.Handler === "index.handler",
  );
  assert.ok(handlerEntry, "prune handler function must exist");
  const handlerResource = handlerEntry[1];

  // The settle deadline is read out of the inline handler source this template
  // actually deploys, so editing the handler's constant moves the number this
  // ordering check compares against the timeout the same template renders. The
  // deadline is the encoded 4 minutes the handler's own message quotes.
  const deployedHandlerSource = renderedString(handlerResource.Properties.Code.ZipFile);
  const settleDeadlineMatch = /IMAGE_SETTLE_DEADLINE_MS\s*=\s*(\d+)\s*;/.exec(deployedHandlerSource);
  assert.ok(settleDeadlineMatch, "deployed prune handler must declare IMAGE_SETTLE_DEADLINE_MS");
  const settleDeadlineMs = Number(settleDeadlineMatch[1]);

  // The wait has to finish inside the Lambda that performs it; a deadline at or
  // past the function timeout turns every slow settle into a hard Lambda
  // timeout instead of the handler's own bounded, diagnosable failure.
  const handlerTimeoutMs = Number(handlerResource.Properties.Timeout) * 1000;
  assert.ok(
    settleDeadlineMs < handlerTimeoutMs,
    `settle deadline ${settleDeadlineMs}ms must be strictly less than the prune handler's Lambda timeout ${handlerTimeoutMs}ms`,
  );

  // Above the handler, the provider framework's synchronous on-event function
  // outlasts the handler it invokes, and the custom resource keeps
  // CloudFormation's default 3600s service timeout, so that default is the
  // binding outer ceiling CloudFormation enforces on UpdateMicrovmImage.
  assert.equal(
    pruneResource.Properties.ServiceTimeout,
    undefined,
    "the custom resource keeps CloudFormation's default service timeout",
  );
  const customResourceTimeoutMs = 3600 * 1000;
  assert.ok(
    handlerTimeoutMs < customResourceTimeoutMs,
    `prune handler timeout ${handlerTimeoutMs}ms must be strictly less than the custom resource service timeout ${customResourceTimeoutMs}ms`,
  );
  const frameworkFunctions = Object.entries(resources).filter(
    ([, r]) => r.Type === "AWS::Lambda::Function" && String(r.Properties.Handler || "").startsWith("framework."),
  );
  assert.ok(frameworkFunctions.length > 0, "provider framework functions must exist");
  for (const [frameworkLogicalId, fn] of frameworkFunctions) {
    const frameworkTimeoutMs = Number(fn.Properties.Timeout) * 1000;
    assert.ok(
      handlerTimeoutMs < frameworkTimeoutMs,
      `prune handler timeout ${handlerTimeoutMs}ms must be strictly less than ${frameworkLogicalId}'s ${frameworkTimeoutMs}ms`,
    );
    assert.ok(
      frameworkTimeoutMs <= customResourceTimeoutMs,
      `${frameworkLogicalId}'s ${frameworkTimeoutMs}ms must fit inside the custom resource service timeout ${customResourceTimeoutMs}ms`,
    );
  }
});

test("AppTheoryMicrovmImage fails closed on invalid props", () => {
  const app = new cdk.App();

  {
    const stack = new cdk.Stack(app, "MissingPropsStack");
    assert.throws(() => new apptheory.AppTheoryMicrovmImage(stack, "Image"), /requires props/);
  }

  {
    const stack = new cdk.Stack(app, "MissingConnectorsStack");
    const connector = importedMicrovmConnector(stack);
    assert.throws(
      () =>
        new apptheory.AppTheoryMicrovmImage(
          stack,
          "Image",
          microvmImageProps(connector, { egressNetworkConnectors: [] }),
        ),
      /at least 1 egressNetworkConnectors entry/,
    );
  }

  {
    const stack = new cdk.Stack(app, "AmbiguousLoggingStack");
    const connector = importedMicrovmConnector(stack);
    assert.throws(
      () =>
        new apptheory.AppTheoryMicrovmImage(
          stack,
          "Image",
          microvmImageProps(connector, {
            logging: { cloudWatch: { logGroup: "/aws/lambda/test" }, disabled: true },
          }),
        ),
      /logging must specify exactly one/,
    );
  }

  {
    const stack = new cdk.Stack(app, "DisabledFalseStack");
    const connector = importedMicrovmConnector(stack);
    assert.throws(
      () =>
        new apptheory.AppTheoryMicrovmImage(
          stack,
          "Image",
          microvmImageProps(connector, { logging: { disabled: false } }),
        ),
      /logging.disabled must be true/,
    );
  }

  {
    const stack = new cdk.Stack(app, "TooManyResourcesStack");
    const connector = importedMicrovmConnector(stack);
    assert.throws(
      () =>
        new apptheory.AppTheoryMicrovmImage(
          stack,
          "Image",
          microvmImageProps(connector, {
            resources: [{ minimumMemoryInMiB: 2048 }, { minimumMemoryInMiB: 4096 }],
          }),
        ),
      /supports exactly 1 resources entry/,
    );
  }

  {
    const stack = new cdk.Stack(app, "InvalidHookModeStack");
    const connector = importedMicrovmConnector(stack);
    assert.throws(
      () =>
        new apptheory.AppTheoryMicrovmImage(
          stack,
          "Image",
          microvmImageProps(connector, {
            hooks: { microvmImageHooks: { ready: "ON" } },
          }),
        ),
      /hooks.microvmImageHooks.ready must be ENABLED or DISABLED/,
    );
  }

  {
    const stack = new cdk.Stack(app, "HookGroupWithoutPortStack");
    const connector = importedMicrovmConnector(stack);
    assert.throws(
      () =>
        new apptheory.AppTheoryMicrovmImage(
          stack,
          "Image",
          microvmImageProps(connector, {
            hooks: { microvmImageHooks: { validate: apptheory.AppTheoryMicrovmHookMode.ENABLED } },
          }),
        ),
      /hooks\.port is required/,
    );
  }

  {
    const stack = new cdk.Stack(app, "PortWithoutHookGroupStack");
    const connector = importedMicrovmConnector(stack);
    assert.throws(
      () =>
        new apptheory.AppTheoryMicrovmImage(
          stack,
          "Image",
          microvmImageProps(connector, {
            hooks: { port: 8080 },
          }),
        ),
      /hooks\.port requires props\.hooks\.microvmHooks or props\.hooks\.microvmImageHooks/,
    );
  }

  {
    const stack = new cdk.Stack(app, "DuplicateEnvStack");
    const connector = importedMicrovmConnector(stack);
    assert.throws(
      () =>
        new apptheory.AppTheoryMicrovmImage(
          stack,
          "Image",
          microvmImageProps(connector, {
            environmentVariables: [
              { key: "DUPLICATE", value: "one" },
              { key: "DUPLICATE", value: "two" },
            ],
          }),
        ),
      /duplicate environmentVariables key values/,
    );
  }
});

function microvmControllerLambdaProps(overrides = {}) {
  return {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
    environment: {
      APP_ENV: "test",
    },
    ...overrides,
  };
}

function microvmAuthorizer(stack) {
  return new lambda.Function(stack, "AuthorizerFn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ isAuthorized: true });"),
  });
}

function microvmControllerNetworkProps(stack, egressConnector, options = {}) {
  return {
    ingressNetworkConnectors: [apptheory.AppTheoryMicrovmNetworkConnector.allIngress(stack, "ControllerIngress")],
    egressNetworkConnectors: [egressConnector],
    shellIngressNetworkConnector: apptheory.AppTheoryMicrovmNetworkConnector.shellIngress(stack, "ControllerShellIngress"),
    ...(options.executionRole === false
      ? {}
      : {
          executionRole: new iam.Role(stack, "ControllerExecutionRole", {
            assumedBy: new iam.ServicePrincipal("lambda.amazonaws.com"),
          }),
        }),
  };
}

test("AppTheoryMicrovmController synthesizes protected controller deployment", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");
  const connector = importedMicrovmConnector(stack);
  const ingressConnector = apptheory.AppTheoryMicrovmNetworkConnector.allIngress(stack, "IngressConnector");
  const shellIngressConnector = apptheory.AppTheoryMicrovmNetworkConnector.shellIngress(stack, "ShellIngressConnector");
  const image = new apptheory.AppTheoryMicrovmImage(stack, "Image", microvmImageProps(connector));
  const authorizer = microvmAuthorizer(stack);
  const executionRole = new iam.Role(stack, "MicrovmExecutionRole", {
    assumedBy: new iam.ServicePrincipal("lambda.amazonaws.com"),
  });

  const controller = new apptheory.AppTheoryMicrovmController(stack, "Controller", {
    controller: microvmControllerLambdaProps(),
    authorizer,
    microvmImage: image,
    ingressNetworkConnectors: [ingressConnector],
    egressNetworkConnectors: [connector],
    shellIngressNetworkConnector: shellIngressConnector,
    executionRole,
    apiName: "apptheory-microvm-controller",
    sessionTableName: "apptheory-microvm-sessions",
    stage: {
      stageName: "prod",
      accessLogging: true,
      throttlingRateLimit: 25,
      throttlingBurstLimit: 50,
    },
  });

  assert.ok(controller.endpoint, "Should expose controller base endpoint");
  assert.ok(controller.controllerFunction.functionArn, "Should expose controller Lambda");
  assert.ok(controller.sessionTable.tableArn, "Should expose durable session registry table");

  const template = assertions.Template.fromStack(stack).toJSON();
  const routes = resourcesOfType(template, "AWS::ApiGatewayV2::Route");
  assert.deepEqual(
    routes.map((route) => route.Properties.RouteKey).sort(),
    [
      "DELETE /microvms/{session_id}",
      "GET /microvms",
      "GET /microvms/{session_id}",
      "ANY /microvms/{session_id}/invoke",
      "ANY /microvms/{session_id}/invoke/{proxy+}",
      "POST /microvms",
      "POST /microvms/{session_id}/auth-token",
      "POST /microvms/{session_id}/resume",
      "POST /microvms/{session_id}/shell-auth-token",
      "POST /microvms/{session_id}/suspend",
    ].sort(),
  );
  for (const route of routes) {
    assert.equal(route.Properties.AuthorizationType, "CUSTOM", "Controller route should be custom-authorized");
    assert.ok(route.Properties.AuthorizerId, "Controller route should reference the authorizer");
  }

  assertions.Template.fromStack(stack).hasResourceProperties("AWS::DynamoDB::Table", {
    TableName: "apptheory-microvm-sessions",
    KeySchema: [
      { AttributeName: "pk", KeyType: "HASH" },
      { AttributeName: "sk", KeyType: "RANGE" },
    ],
    TimeToLiveSpecification: { AttributeName: "ttl", Enabled: true },
  });

  const functions = resourcesOfType(template, "AWS::Lambda::Function");
  const controllerFunction = functions.find((resource) => {
    const env = resource.Properties?.Environment?.Variables ?? {};
    return env.APPTHEORY_MICROVM_CONTRACT_NAME === "apptheory.lambda_microvm";
  });
  assert.ok(controllerFunction, "Should synthesize controller Lambda with AppTheory MicroVM env");
  const env = controllerFunction.Properties.Environment.Variables;
  assert.equal(env.APP_ENV, "test");
  assert.equal(env.APPTHEORY_MICROVM_CONTRACT_VERSION, "m16.microvm/v1");
  assert.equal(
    env.APPTHEORY_MICROVM_CONTROLLER_OPERATIONS,
    "run,get,list,suspend,resume,terminate,invoke,auth-token,shell-auth-token",
  );
  assert.ok(env.APPTHEORY_MICROVM_CONTROLLER_ROUTES.includes("DELETE /microvms/{session_id}"));
  assert.ok(env.APPTHEORY_MICROVM_CONTROLLER_ROUTES.includes("ANY /microvms/{session_id}/invoke/{proxy+}"));
  assert.ok(!env.APPTHEORY_MICROVM_CONTROLLER_ROUTES.includes("/start"));
  assert.ok(!env.APPTHEORY_MICROVM_CONTROLLER_ROUTES.includes("/stop"));
  assert.ok(!env.APPTHEORY_MICROVM_CONTROLLER_ROUTES.includes("/status"));
  assert.equal(env.APPTHEORY_MICROVM_CONTROLLER_AUTH_REQUIRED, "true");
  assert.equal(env.APPTHEORY_MICROVM_CONTROLLER_AUTH_DEFAULT, "deny");
  assert.ok(renderedString(env.APPTHEORY_MICROVM_SESSION_REGISTRY_TABLE).includes("SessionTable"));
  assert.ok(renderedString(env.APPTHEORY_MICROVM_IMAGE_REF).includes("MicrovmImage"));
  assert.ok(renderedString(env.APPTHEORY_MICROVM_NETWORK_CONNECTOR_REFS).includes("NetworkConnector"));
  assert.ok(renderedString(env.APPTHEORY_MICROVM_EGRESS_NETWORK_CONNECTOR_REFS).includes("NetworkConnector"));
  assert.ok(renderedString(env.APPTHEORY_MICROVM_INGRESS_NETWORK_CONNECTOR_REFS).includes("ALL_INGRESS"));
  assert.ok(renderedString(env.APPTHEORY_MICROVM_INGRESS_NETWORK_CONNECTOR_REFS).includes("SHELL_INGRESS"));
  assert.ok(renderedString(env.APPTHEORY_MICROVM_SHELL_INGRESS_NETWORK_CONNECTOR_REF).includes("SHELL_INGRESS"));
  assert.ok(renderedString(env.APPTHEORY_MICROVM_EXECUTION_ROLE_ARN).includes("MicrovmExecutionRole"));
  assert.equal(
    env.APPTHEORY_MICROVM_LOGGING,
    '{"cloud_watch":{"log_group":"/aws/lambda/microvm/apptheory","log_stream":"image-build"}}',
  );

  const policyActions = iamPolicyActions(template);
  assert.ok(policyActions.includes("dynamodb:PutItem"));
  assert.ok(policyActions.includes("lambda:RunMicrovm"));
  assert.ok(policyActions.includes("lambda:CreateMicrovmAuthToken"));
  assert.ok(policyActions.includes("lambda:CreateMicrovmShellAuthToken"));
  assert.ok(policyActions.includes("lambda:PassNetworkConnector"));
  assert.ok(policyActions.includes("iam:PassRole"));

  const microvmControlPlaneStatements = resourcesOfType(template, "AWS::IAM::Policy")
    .flatMap((resource) => resource.Properties?.PolicyDocument?.Statement ?? [])
    .filter((statement) => renderedString(statement.Action).includes("lambda:RunMicrovm"));
  assert.equal(microvmControlPlaneStatements.length, 1, "Should synthesize one MicroVM instance control statement");
  const microvmControlPlaneActions = Array.isArray(microvmControlPlaneStatements[0].Action)
    ? microvmControlPlaneStatements[0].Action
    : [microvmControlPlaneStatements[0].Action];
  assert.deepEqual(
    [...microvmControlPlaneActions].sort(),
    [
      "lambda:CreateMicrovmAuthToken",
      "lambda:CreateMicrovmShellAuthToken",
      "lambda:GetMicrovm",
      "lambda:ResumeMicrovm",
      "lambda:RunMicrovm",
      "lambda:SuspendMicrovm",
      "lambda:TerminateMicrovm",
    ].sort(),
  );
  assert.equal(
    microvmControlPlaneStatements[0].Resource,
    "*",
    "Current Lambda MicroVM control-plane actions are permission-only and must synthesize wildcard resources",
  );

  const passConnectorStatements = resourcesOfType(template, "AWS::IAM::Policy")
    .flatMap((resource) => resource.Properties?.PolicyDocument?.Statement ?? [])
    .filter((statement) => renderedString(statement.Action).includes("lambda:PassNetworkConnector"));
  assert.equal(passConnectorStatements.length, 1, "Should synthesize one PassNetworkConnector statement");
  assert.equal(passConnectorStatements[0].Resource, "*");

  const passRoleStatements = resourcesOfType(template, "AWS::IAM::Policy")
    .flatMap((resource) => resource.Properties?.PolicyDocument?.Statement ?? [])
    .filter((statement) => renderedString(statement.Action).includes("iam:PassRole"));
  assert.equal(passRoleStatements.length, 1, "Should scope iam:PassRole to the configured execution role");
  assert.ok(renderedString(passRoleStatements[0].Resource).includes("MicrovmExecutionRole"));

  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("microvm-controller", template);
  } else {
    expectSnapshot("microvm-controller", template);
  }
});

test("AppTheoryMicrovmController scopes one invoke permission per controller route by default", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");
  const connector = importedMicrovmConnector(stack);

  new apptheory.AppTheoryMicrovmController(stack, "Controller", {
    controller: microvmControllerLambdaProps(),
    authorizer: microvmAuthorizer(stack),
    microvmImage: {
      microvmImageArn: "arn:aws:lambda:us-east-1:123456789012:microvm-image/imported",
      logging: { disabled: true },
    },
    ...microvmControllerNetworkProps(stack, connector, { executionRole: false }),
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const routes = resourcesOfType(template, "AWS::ApiGatewayV2::Route");
  assert.equal(routes.length, 10, "Should synthesize the canonical controller route family");
  assert.equal(
    lambdaPermissionCount(template),
    routes.length + 1,
    "Should synthesize one route-scoped permission per route plus the authorizer permission",
  );
  assert.deepEqual(apiScopedLambdaPermissions(template), [], "Default synthesis must not grant an API-scoped permission");
  const routeScopedResourceNames = lambdaPermissionEntries(template)
    .map((entry) => lambdaPermissionSourceArnResourceName(entry.sourceArn))
    .filter((resourceName) => typeof resourceName === "string" && resourceName.startsWith("/*/*/microvms"));
  assert.equal(routeScopedResourceNames.length, routes.length, "Should scope one permission per controller route");
});

test("AppTheoryMicrovmController can use API-scoped invoke permissions", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");
  const connector = importedMicrovmConnector(stack);

  new apptheory.AppTheoryMicrovmController(stack, "Controller", {
    controller: microvmControllerLambdaProps(),
    authorizer: microvmAuthorizer(stack),
    microvmImage: {
      microvmImageArn: "arn:aws:lambda:us-east-1:123456789012:microvm-image/imported",
      logging: { disabled: true },
    },
    ...microvmControllerNetworkProps(stack, connector, { executionRole: false }),
    scopePermissionToRoute: false,
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  assert.equal(
    lambdaPermissionCount(template),
    2,
    "Should synthesize one API-scoped controller permission plus the authorizer permission",
  );
  const [permission] = apiScopedLambdaPermissions(template);
  assert.ok(permission, "Should synthesize the CDK API-scoped permission");
  assert.equal(lambdaPermissionSourceArnResourceName(permission.sourceArn), "/*/*/*");
  assert.equal(
    lambdaPermissionEntries(template).filter((entry) => entry.id.includes("Authorizer")).length,
    1,
    "Should preserve the authorizer invoke permission",
  );
});

test("AppTheoryMicrovmController preserves explicit disabled runtime logging without an execution role", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "DisabledRuntimeLoggingStack");
  const connector = importedMicrovmConnector(stack);

  new apptheory.AppTheoryMicrovmController(stack, "Controller", {
    controller: microvmControllerLambdaProps(),
    authorizer: microvmAuthorizer(stack),
    microvmImage: {
      microvmImageArn: "arn:aws:lambda:us-east-1:123456789012:microvm-image/imported",
      logging: { disabled: true },
    },
    ...microvmControllerNetworkProps(stack, connector, { executionRole: false }),
  });

  const functions = resourcesOfType(assertions.Template.fromStack(stack).toJSON(), "AWS::Lambda::Function");
  const controllerFunction = functions.find((resource) => {
    const env = resource.Properties?.Environment?.Variables ?? {};
    return env.APPTHEORY_MICROVM_CONTRACT_NAME === "apptheory.lambda_microvm";
  });
  assert.ok(controllerFunction, "Should synthesize the controller Lambda");
  const env = controllerFunction.Properties.Environment.Variables;
  assert.equal(env.APPTHEORY_MICROVM_LOGGING, '{"disabled":true}');
  assert.equal(env.APPTHEORY_MICROVM_EXECUTION_ROLE_ARN, undefined);
});

test("AppTheoryMicrovmController fails closed on invalid props", () => {
  const app = new cdk.App();

  {
    const stack = new cdk.Stack(app, "MissingAuthStack");
    const connector = importedMicrovmConnector(stack);
    const image = new apptheory.AppTheoryMicrovmImage(stack, "Image", microvmImageProps(connector));
    assert.throws(
      () =>
        new apptheory.AppTheoryMicrovmController(stack, "Controller", {
          controller: microvmControllerLambdaProps(),
          microvmImage: image,
          ...microvmControllerNetworkProps(stack, connector),
        }),
      /requires props\.authorizer/,
    );
  }

  {
    const stack = new cdk.Stack(app, "MissingConnectorsStack");
    const connector = importedMicrovmConnector(stack);
    const image = new apptheory.AppTheoryMicrovmImage(stack, "Image", microvmImageProps(connector));
    assert.throws(
      () =>
        new apptheory.AppTheoryMicrovmController(stack, "Controller", {
          controller: microvmControllerLambdaProps(),
          authorizer: microvmAuthorizer(stack),
          microvmImage: image,
          ...microvmControllerNetworkProps(stack, connector),
          egressNetworkConnectors: [],
        }),
      /at least 1 egressNetworkConnectors entry/,
    );
  }

  {
    const stack = new cdk.Stack(app, "MissingIngressStack");
    const connector = importedMicrovmConnector(stack);
    const image = new apptheory.AppTheoryMicrovmImage(stack, "Image", microvmImageProps(connector));
    assert.throws(
      () =>
        new apptheory.AppTheoryMicrovmController(stack, "Controller", {
          controller: microvmControllerLambdaProps(),
          authorizer: microvmAuthorizer(stack),
          microvmImage: image,
          ...microvmControllerNetworkProps(stack, connector),
          ingressNetworkConnectors: [],
        }),
      /at least 1 ingressNetworkConnectors entry/,
    );
  }

  {
    const stack = new cdk.Stack(app, "MissingShellIngressStack");
    const connector = importedMicrovmConnector(stack);
    const image = new apptheory.AppTheoryMicrovmImage(stack, "Image", microvmImageProps(connector));
    assert.throws(
      () =>
        new apptheory.AppTheoryMicrovmController(stack, "Controller", {
          controller: microvmControllerLambdaProps(),
          authorizer: microvmAuthorizer(stack),
          microvmImage: image,
          ...microvmControllerNetworkProps(stack, connector),
          shellIngressNetworkConnector: undefined,
        }),
      /requires props\.shellIngressNetworkConnector/,
    );
  }

  {
    const stack = new cdk.Stack(app, "IngressKindStack");
    const connector = importedMicrovmConnector(stack);
    const image = new apptheory.AppTheoryMicrovmImage(stack, "Image", microvmImageProps(connector));
    assert.throws(
      () =>
        new apptheory.AppTheoryMicrovmController(stack, "Controller", {
          controller: microvmControllerLambdaProps(),
          authorizer: microvmAuthorizer(stack),
          microvmImage: image,
          ...microvmControllerNetworkProps(stack, connector),
          ingressNetworkConnectors: [connector],
        }),
      /ingressNetworkConnectors\[0\] must be .*ingress connector reference/,
    );
  }

  {
    const stack = new cdk.Stack(app, "EgressKindStack");
    const connector = importedMicrovmConnector(stack);
    const ingressConnector = apptheory.AppTheoryMicrovmNetworkConnector.allIngress(stack, "IngressConnector");
    const image = new apptheory.AppTheoryMicrovmImage(stack, "Image", microvmImageProps(connector));
    assert.throws(
      () =>
        new apptheory.AppTheoryMicrovmController(stack, "Controller", {
          controller: microvmControllerLambdaProps(),
          authorizer: microvmAuthorizer(stack),
          microvmImage: image,
          ...microvmControllerNetworkProps(stack, connector),
          egressNetworkConnectors: [ingressConnector],
        }),
      /egressNetworkConnectors\[0\] must be .*egress connector reference/,
    );
  }

  {
    const stack = new cdk.Stack(app, "ShellKindStack");
    const connector = importedMicrovmConnector(stack);
    const ingressConnector = apptheory.AppTheoryMicrovmNetworkConnector.allIngress(stack, "IngressConnector");
    const image = new apptheory.AppTheoryMicrovmImage(stack, "Image", microvmImageProps(connector));
    assert.throws(
      () =>
        new apptheory.AppTheoryMicrovmController(stack, "Controller", {
          controller: microvmControllerLambdaProps(),
          authorizer: microvmAuthorizer(stack),
          microvmImage: image,
          ...microvmControllerNetworkProps(stack, connector),
          shellIngressNetworkConnector: ingressConnector,
        }),
      /shellIngressNetworkConnector must be .*shell-ingress connector reference/,
    );
  }

  {
    const stack = new cdk.Stack(app, "CloudWatchWithoutExecutionRoleStack");
    const connector = importedMicrovmConnector(stack);
    const image = new apptheory.AppTheoryMicrovmImage(stack, "Image", microvmImageProps(connector));
    assert.throws(
      () =>
        new apptheory.AppTheoryMicrovmController(stack, "Controller", {
          controller: microvmControllerLambdaProps(),
          authorizer: microvmAuthorizer(stack),
          microvmImage: image,
          ...microvmControllerNetworkProps(stack, connector, { executionRole: false }),
        }),
      /requires props\.executionRole when props\.microvmImage\.logging\.cloudWatch is configured/,
    );
  }

  {
    const stack = new cdk.Stack(app, "StructuralImageWithoutLoggingStack");
    const connector = importedMicrovmConnector(stack);
    assert.throws(
      () =>
        new apptheory.AppTheoryMicrovmController(stack, "Controller", {
          controller: microvmControllerLambdaProps(),
          authorizer: microvmAuthorizer(stack),
          microvmImage: {
            microvmImageArn: "arn:aws:lambda:us-east-1:123456789012:microvm-image/imported",
          },
          ...microvmControllerNetworkProps(stack, connector, { executionRole: false }),
        }),
      /requires props\.microvmImage\.logging/,
    );
  }

  {
    const stack = new cdk.Stack(app, "ReservedEnvStack");
    const connector = importedMicrovmConnector(stack);
    const image = new apptheory.AppTheoryMicrovmImage(stack, "Image", microvmImageProps(connector));
    assert.throws(
      () =>
        new apptheory.AppTheoryMicrovmController(stack, "Controller", {
          controller: microvmControllerLambdaProps({
            environment: {
              APPTHEORY_MICROVM_CONTROLLER_AUTH_DEFAULT: "allow",
            },
          }),
          authorizer: microvmAuthorizer(stack),
          microvmImage: image,
          ...microvmControllerNetworkProps(stack, connector),
        }),
      /cannot override reserved APPTHEORY_MICROVM_CONTROLLER_AUTH_DEFAULT/,
    );
  }

  {
    const stack = new cdk.Stack(app, "ReservedLoggingEnvStack");
    const connector = importedMicrovmConnector(stack);
    const image = new apptheory.AppTheoryMicrovmImage(stack, "Image", microvmImageProps(connector));
    assert.throws(
      () =>
        new apptheory.AppTheoryMicrovmController(stack, "Controller", {
          controller: microvmControllerLambdaProps({
            environment: {
              APPTHEORY_MICROVM_LOGGING: '{"disabled":true}',
            },
          }),
          authorizer: microvmAuthorizer(stack),
          microvmImage: image,
          ...microvmControllerNetworkProps(stack, connector),
        }),
      /cannot override reserved APPTHEORY_MICROVM_LOGGING/,
    );
  }

  {
    const stack = new cdk.Stack(app, "ReservedRoutesEnvStack");
    const connector = importedMicrovmConnector(stack);
    const image = new apptheory.AppTheoryMicrovmImage(stack, "Image", microvmImageProps(connector));
    assert.throws(
      () =>
        new apptheory.AppTheoryMicrovmController(stack, "Controller", {
          controller: microvmControllerLambdaProps({
            environment: {
              APPTHEORY_MICROVM_CONTROLLER_ROUTES: "POST /unsafe",
            },
          }),
          authorizer: microvmAuthorizer(stack),
          microvmImage: image,
          ...microvmControllerNetworkProps(stack, connector),
        }),
      /cannot override reserved APPTHEORY_MICROVM_CONTROLLER_ROUTES/,
    );
  }

  {
    const stack = new cdk.Stack(app, "CustomerManagedEncryptionStack");
    const connector = importedMicrovmConnector(stack);
    const image = new apptheory.AppTheoryMicrovmImage(stack, "Image", microvmImageProps(connector));
    assert.throws(
      () =>
        new apptheory.AppTheoryMicrovmController(stack, "Controller", {
          controller: microvmControllerLambdaProps(),
          authorizer: microvmAuthorizer(stack),
          microvmImage: image,
          ...microvmControllerNetworkProps(stack, connector),
          sessionTableEncryption: dynamodb.TableEncryption.CUSTOMER_MANAGED,
        }),
      /requires sessionTableEncryptionKey/,
    );
  }

  {
    const stack = new cdk.Stack(app, "MissingHeaderStack");
    const connector = importedMicrovmConnector(stack);
    const image = new apptheory.AppTheoryMicrovmImage(stack, "Image", microvmImageProps(connector));
    assert.throws(
      () =>
        new apptheory.AppTheoryMicrovmController(stack, "Controller", {
          controller: microvmControllerLambdaProps(),
          authorizer: microvmAuthorizer(stack),
          microvmImage: image,
          ...microvmControllerNetworkProps(stack, connector),
          authorizerHeaderName: " ",
        }),
      /authorizerHeaderName is required/,
    );
  }
});

// ============================================================================
// AppTheoryMcpServer tests live in mcp-server-redesign.test.cjs.
// ============================================================================

// ============================================================================
// AppTheoryRemoteMcpServer tests
// ============================================================================

test("AppTheoryRemoteMcpServer (basic) synthesizes expected template", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });

  const remoteMcp = new apptheory.AppTheoryRemoteMcpServer(stack, "RemoteMcp", {
    handler: fn,
    publicTransport: true,
    apiName: "apptheory-remote-mcp-test",
  });

  const template = assertions.Template.fromStack(stack).toJSON();

  // Verify: REST API exists
  assertions.Template.fromStack(stack).hasResourceProperties("AWS::ApiGateway::RestApi", {
    Name: "apptheory-remote-mcp-test",
  });

  const methodPaths = restApiMethodPaths(template);

  // Verify: Streaming enabled on POST/GET methods (ResponseTransferMode + URI suffix + timeout)
  let streamingMethods = 0;

  for (const [key, resource] of Object.entries(template.Resources)) {
    if (resource.Type !== "AWS::ApiGateway::Method") continue;

    const method = resource.Properties?.HttpMethod;

    if (method !== "POST" && method !== "GET") continue;

    const integration = resource.Properties?.Integration;
    assert.equal(integration?.ResponseTransferMode, "STREAM", `Method ${key} should be streaming`);
    assert.equal(integration?.TimeoutInMillis, 900000, `Method ${key} should have 15min timeout`);

    const uri = integration?.Uri;
    if (uri && uri["Fn::Join"]) {
      const uriParts = uri["Fn::Join"][1];
      const hasStreamingUri = uriParts.some(
        (p) => typeof p === "string" && p.includes("/response-streaming-invocations"),
      );
      assert.ok(hasStreamingUri, `Method ${key} should have streaming invocation URI`);
    } else {
      assert.fail(`Method ${key} should have a Fn::Join integration URI`);
    }

    streamingMethods++;
  }

  assert.ok(methodPaths.some((m) => m.method === "POST" && m.path === "/mcp"), "Should have POST /mcp method");
  assert.ok(methodPaths.some((m) => m.method === "GET" && m.path === "/mcp"), "Should have GET /mcp method");
  assert.ok(methodPaths.some((m) => m.method === "DELETE" && m.path === "/mcp"), "Should have DELETE /mcp method");
  assert.ok(streamingMethods >= 2, "Should have streaming enabled on POST and GET");
  assertStreamingRouteStageVariable(template, "GET", "/mcp");
  assertStreamingRouteStageVariable(template, "POST", "/mcp");
  assert.equal(restApiStageVariables(template)[restApiStreamingRouteStageVariableName("DELETE", "/mcp")], undefined);

  // ADV-1148-1: the non-actor (`actorPath: false`) variant must still resolve to a
  // mounted family route. The construct mounts the family transport route `/mcp`,
  // and the advertised metadata URL must stay on that same origin with the
  // algebra-derived family protected-resource path (never a hand-written string).
  const familyStageName = Object.values(template.Resources).find((r) => r.Type === "AWS::ApiGateway::Stage")
    .Properties.StageName;
  const familyOrigin = `https://${remoteMcp.router.api.restApiId}.execute-api.${stack.region}.${stack.urlSuffix}/${familyStageName}`;
  const familyProtectedPath = apptheory.AppTheoryMcpRouteAlgebra.protectedResourcePathFromMcpPath("/mcp");
  assert.equal(
    remoteMcp.protectedResourceMetadataUrl,
    `${familyOrigin}${familyProtectedPath}`,
    "the family metadata URL must be the algebra-derived family protected-resource path on the constructed origin",
  );
  assert.equal(remoteMcp.endpoint, `${familyOrigin}/mcp`, "the family endpoint must sit on the same origin");
  assert.ok(
    methodPaths.some(
      (m) => m.method === "GET" && m.path === remoteMcp.endpoint.slice(familyOrigin.length),
    ),
    "the family endpoint must resolve to the mounted family GET route",
  );
  // ADV-1148-1: the per-actor wiring warning is scoped to the per-actor route; the
  // family (actorPath: false) construct must not emit it.
  assert.equal(
    Node.of(remoteMcp).metadata.filter((entry) => entry.type === "aws:cdk:warning").length,
    0,
    "the family construct must not emit the per-actor wiring warning",
  );

  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("remote-mcp-server-basic", template);
  } else {
    expectSnapshot("remote-mcp-server-basic", template);
  }
});

test("AppTheoryRemoteMcpServer applies a configured API Gateway authorizer", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });
  const authorizerFn = new lambda.Function(stack, "AuthorizerFn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ isAuthorized: true });"),
  });
  const authorizer = new apigw.TokenAuthorizer(stack, "McpAuthorizer", {
    handler: authorizerFn,
    resultsCacheTtl: cdk.Duration.minutes(5),
  });

  new apptheory.AppTheoryRemoteMcpServer(stack, "RemoteMcp", {
    handler: fn,
    apiName: "apptheory-remote-mcp-test",
    authorizer,
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const methodResources = Object.values(template.Resources ?? {}).filter(
    (resource) => resource.Type === "AWS::ApiGateway::Method",
  );
  const transportMethods = methodResources.filter((resource) =>
    ["POST", "GET", "DELETE"].includes(resource.Properties?.HttpMethod),
  );
  const authorizerEntries = Object.entries(template.Resources ?? {}).filter(
    ([, resource]) => resource.Type === "AWS::ApiGateway::Authorizer",
  );

  assert.equal(authorizerEntries.length, 1, "Should synthesize the configured API Gateway authorizer");
  const [authorizerId, authorizerResource] = authorizerEntries[0];
  assert.equal(authorizerResource.Properties?.Type, "TOKEN", "TokenAuthorizer should synthesize a TOKEN authorizer");

  assert.ok(transportMethods.length >= 3, "Should synthesize the /mcp transport methods");
  for (const method of transportMethods) {
    assert.equal(
      method.Properties?.AuthorizationType,
      "CUSTOM",
      `Method ${method.Properties?.HttpMethod} should use the authorizer's CUSTOM authorization type`,
    );
    assert.deepEqual(
      method.Properties?.AuthorizerId,
      { Ref: authorizerId },
      `Method ${method.Properties?.HttpMethod} should bind the configured authorizer`,
    );
  }
});

test("AppTheoryRestApiRouter accepts an explicit authorization type without an authorizer", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });

  const router = new apptheory.AppTheoryRestApiRouter(stack, "Router", {
    apiName: "apptheory-router-authorization-test",
    authorizationType: apigw.AuthorizationType.IAM,
  });
  router.addLambdaIntegration("/secure", ["GET"], fn);

  const template = assertions.Template.fromStack(stack).toJSON();
  const methods = Object.values(template.Resources ?? {}).filter(
    (resource) => resource.Type === "AWS::ApiGateway::Method" && resource.Properties?.HttpMethod === "GET",
  );

  assert.equal(methods.length, 1, "Should synthesize the configured GET method");
  assert.equal(methods[0].Properties?.AuthorizationType, "AWS_IAM");
  assert.equal(methods[0].Properties?.AuthorizerId, undefined);
});

test("AppTheoryRemoteMcpServer can suppress test-invoke-stage permissions", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });

  new apptheory.AppTheoryRemoteMcpServer(stack, "RemoteMcp", {
    handler: fn,
    publicTransport: true,
    apiName: "apptheory-remote-mcp-test",
    allowTestInvoke: false,
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  assert.equal(lambdaPermissionCount(template), 3, "Should synthesize one permission per Remote MCP method without test invoke");
  assertNoTestInvokeStagePermissions(template);

  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("remote-mcp-server-basic-no-test-invoke", template);
  } else {
    expectSnapshot("remote-mcp-server-basic-no-test-invoke", template);
  }
});

test("AppTheoryRemoteMcpServer can use API-scoped invoke permissions", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });

  new apptheory.AppTheoryRemoteMcpServer(stack, "RemoteMcp", {
    handler: fn,
    publicTransport: true,
    apiName: "apptheory-remote-mcp-test",
    scopePermissionToMethod: false,
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  assert.equal(lambdaPermissionCount(template), 1, "Should synthesize one API-scoped permission for the Remote MCP handler");
  assertNoTestInvokeStagePermissions(template);

  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("remote-mcp-server-basic-api-scoped-permissions", template);
  } else {
    expectSnapshot("remote-mcp-server-basic-api-scoped-permissions", template);
  }
});

test("AppTheoryRemoteMcpServer (actor path) synthesizes expected template", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });

  const remoteMcp = new apptheory.AppTheoryRemoteMcpServer(stack, "RemoteMcp", {
    handler: fn,
    publicTransport: true,
    apiName: "apptheory-remote-mcp-actor-test",
    actorPath: true,
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const methodPaths = restApiMethodPaths(template);

  assert.ok(
    methodPaths.some((m) => m.method === "POST" && m.path === "/mcp/{actor}"),
    "Should have POST /mcp/{actor} method",
  );
  assert.ok(
    methodPaths.some((m) => m.method === "GET" && m.path === "/mcp/{actor}"),
    "Should have GET /mcp/{actor} method",
  );
  assert.ok(
    methodPaths.some((m) => m.method === "DELETE" && m.path === "/mcp/{actor}"),
    "Should have DELETE /mcp/{actor} method",
  );
  assert.ok(
    methodPaths.some((m) => m.method === "GET" && m.path === "/.well-known/oauth-protected-resource/mcp/{actor}"),
    "Should have GET protected resource metadata route for /mcp/{actor}",
  );

  // The route-derived per-actor challenge surface, computed independently here
  // from the shared route algebra plus the constructed execute-api origin.
  const algebraProtectedPath = apptheory.AppTheoryMcpRouteAlgebra.protectedResourcePathFromMcpPath("/mcp/{actor}");
  assert.equal(algebraProtectedPath, "/.well-known/oauth-protected-resource/mcp/{actor}");
  const stageName = Object.values(template.Resources).find((r) => r.Type === "AWS::ApiGateway::Stage")
    .Properties.StageName;
  const metadataOrigin =
    `https://${remoteMcp.router.api.restApiId}.execute-api.${stack.region}.${stack.urlSuffix}/${stageName}`;
  assert.equal(
    remoteMcp.protectedResourceMetadataUrl,
    `${metadataOrigin}${algebraProtectedPath}`,
    "protectedResourceMetadataUrl should be the algebra-derived per-actor metadata URL template",
  );
  assert.ok(
    remoteMcp.endpoint.endsWith("/mcp/{actor}"),
    "endpoint should stay the per-actor transport template",
  );

  // ADV-1148-1: prove the advertised metadata URL maps to a route that is actually
  // mounted in the synthesized template. Strip the origin-with-stage prefix to get
  // the API-relative path, substitute a sample actor for {actor}, and require the
  // path to be one of the mounted GET routes.
  assert.ok(
    remoteMcp.protectedResourceMetadataUrl.startsWith(metadataOrigin),
    "the advertised metadata URL must sit on the constructed execute-api origin",
  );
  const advertisedPathTemplate = remoteMcp.protectedResourceMetadataUrl.slice(metadataOrigin.length);
  const sampleActor = "alpha";
  const advertisedPath = advertisedPathTemplate.replace("{actor}", sampleActor);
  assert.ok(
    methodPaths.some(
      (m) => m.method === "GET" && m.path.replace("{actor}", sampleActor) === advertisedPath,
    ),
    "the advertised per-actor metadata URL must resolve to a mounted GET route",
  );

  const functions = Object.values(template.Resources).filter((resource) => resource.Type === "AWS::Lambda::Function");
  assert.ok(functions.length >= 1, "Should synthesize a Lambda function");
  for (const lambdaFunction of functions) {
    const variables = lambdaFunction.Properties?.Environment?.Variables ?? {};
    assert.ok(
      !Object.prototype.hasOwnProperty.call(variables, "MCP_ENDPOINT"),
      "the construct must not inject an MCP_ENDPOINT environment variable",
    );
  }

  // ADV-1148-1: the construct emits a synth-time warning telling the adopter to wire
  // `protectedResourceMetadataUrl` through their runtime's template option. CDK
  // construct annotations are recorded as `aws:cdk:warning` metadata on the construct
  // node (surfaced by `cdk synth` and in the cloud-assembly manifest), not in the
  // CloudFormation template, so this is asserted against the node metadata.
  const warningMetadata = Node.of(remoteMcp).metadata.filter((entry) => entry.type === "aws:cdk:warning");
  assert.ok(
    warningMetadata.some(
      (entry) =>
        entry.data.includes("protectedResourceMetadataUrl") &&
        entry.data.includes("ResourceMetadataURLTemplate") &&
        entry.data.includes("resourceMetadataURLTemplate") &&
        entry.data.includes("resource_metadata_url_template"),
    ),
    "the per-actor construct must emit a synth warning naming protectedResourceMetadataUrl and each language's template option",
  );

  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("remote-mcp-server-actor-path", template);
  } else {
    expectSnapshot("remote-mcp-server-actor-path", template);
  }
});

test("AppTheoryRemoteMcpServer can register /.well-known/mcp.json", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });

  new apptheory.AppTheoryRemoteMcpServer(stack, "RemoteMcp", {
    handler: fn,
    publicTransport: true,
    apiName: "apptheory-remote-mcp-discovery-test",
    actorPath: true,
    enableWellKnownMcpDiscovery: true,
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const methodPaths = restApiMethodPaths(template);

  assert.ok(
    methodPaths.some((m) => m.method === "GET" && m.path === "/.well-known/mcp.json"),
    "Should have GET /.well-known/mcp.json method",
  );

  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("remote-mcp-server-discovery", template);
  } else {
    expectSnapshot("remote-mcp-server-discovery", template);
  }
});

test("AppTheoryRemoteMcpServer (with tables) synthesizes expected template", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });

  new apptheory.AppTheoryRemoteMcpServer(stack, "RemoteMcp", {
    handler: fn,
    publicTransport: true,
    apiName: "apptheory-remote-mcp-tables-test",
    enableSessionTable: true,
    sessionTableName: "mcp-sessions",
    sessionTtlMinutes: 120,
    enableStreamTable: true,
    streamTableName: "mcp-streams",
    streamTtlMinutes: 240,
    enableTaskTable: true,
    taskTableName: "mcp-tasks",
    taskTtlMinutes: 180,
  });

  const template = assertions.Template.fromStack(stack).toJSON();

  // Verify: Session table exists (pk + TTL)
  assertions.Template.fromStack(stack).hasResourceProperties("AWS::DynamoDB::Table", {
    TableName: "mcp-sessions",
    KeySchema: [{ AttributeName: "sessionId", KeyType: "HASH" }],
    TimeToLiveSpecification: { AttributeName: "expiresAt", Enabled: true },
  });

  // Verify: Stream table exists (pk/sk + TTL)
  assertions.Template.fromStack(stack).hasResourceProperties("AWS::DynamoDB::Table", {
    TableName: "mcp-streams",
    KeySchema: [
      { AttributeName: "sessionId", KeyType: "HASH" },
      { AttributeName: "eventId", KeyType: "RANGE" },
    ],
    TimeToLiveSpecification: { AttributeName: "expiresAt", Enabled: true },
  });

  // Verify: Task table exists (pk/sk + TTL)
  assertions.Template.fromStack(stack).hasResourceProperties("AWS::DynamoDB::Table", {
    TableName: "mcp-tasks",
    KeySchema: [
      { AttributeName: "sessionId", KeyType: "HASH" },
      { AttributeName: "taskId", KeyType: "RANGE" },
    ],
    TimeToLiveSpecification: { AttributeName: "expiresAt", Enabled: true },
  });

  // Verify: Stream spill bucket is private, encrypted, and expires objects.
  assertions.Template.fromStack(stack).hasResourceProperties("AWS::S3::Bucket", {
    PublicAccessBlockConfiguration: {
      BlockPublicAcls: true,
      BlockPublicPolicy: true,
      IgnorePublicAcls: true,
      RestrictPublicBuckets: true,
    },
    BucketEncryption: {
      ServerSideEncryptionConfiguration: [
        {
          ServerSideEncryptionByDefault: {
            SSEAlgorithm: "AES256",
          },
        },
      ],
    },
    LifecycleConfiguration: {
      Rules: [
        {
          ExpirationInDays: 1,
          Status: "Enabled",
        },
      ],
    },
  });

  // Verify: Lambda has IAM policies for DynamoDB access
  const policies = Object.entries(template.Resources).filter(
    ([, resource]) => resource.Type === "AWS::IAM::Policy",
  );
  assert.ok(policies.length >= 1, "Should have IAM policy for DynamoDB access");

  const functions = Object.values(template.Resources).filter((resource) => resource.Type === "AWS::Lambda::Function");
  const env = functions[0].Properties?.Environment?.Variables ?? {};
  assert.equal(env.MCP_STREAM_SPILL_PREFIX, "mcp-stream-events");
  assert.equal(env.MCP_STREAM_SPILL_INLINE_MAX_BYTES, "32768");
  assert.equal(env.MCP_STREAM_MAX_EVENT_BYTES, "10485760");
  assert.ok(env.MCP_STREAM_SPILL_BUCKET, "Should set MCP_STREAM_SPILL_BUCKET");
  assert.equal(env.MCP_TASK_TTL_MINUTES, "180");
  assert.ok(env.MCP_TASK_TABLE, "Should set MCP_TASK_TABLE");

  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("remote-mcp-server-tables", template);
  } else {
    expectSnapshot("remote-mcp-server-tables", template);
  }
});

test("AppTheoryRemoteMcpServer validates stream spill thresholds", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });

  assert.throws(
    () =>
      new apptheory.AppTheoryRemoteMcpServer(stack, "RemoteMcpInlineTooLarge", {
        handler: fn,
        publicTransport: true,
        enableStreamTable: true,
        streamSpillInlineMaxBytes: 350 * 1024 + 1,
      }),
    /streamSpillInlineMaxBytes must be less than or equal to 358400/,
  );

  assert.throws(
    () =>
      new apptheory.AppTheoryRemoteMcpServer(stack, "RemoteMcpMaxBelowInline", {
        handler: fn,
        publicTransport: true,
        enableStreamTable: true,
        streamSpillInlineMaxBytes: 4096,
        streamMaxEventBytes: 1024,
      }),
    /streamMaxEventBytes must be greater than or equal to streamSpillInlineMaxBytes/,
  );
});

test("AppTheoryRemoteMcpServer (with custom domain) synthesizes expected template", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const fn = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });

  const zone = new route53.PublicHostedZone(stack, "Zone", { zoneName: "example.com" });
  const cert = new apptheory.AppTheoryCertificate(stack, "Cert", {
    domainName: "mcp.example.com",
    hostedZone: zone,
  });

  new apptheory.AppTheoryRemoteMcpServer(stack, "RemoteMcp", {
    handler: fn,
    publicTransport: true,
    apiName: "apptheory-remote-mcp-domain-test",
    domain: {
      domainName: "mcp.example.com",
      certificate: cert.certificate,
      hostedZone: zone,
    },
  });

  const template = assertions.Template.fromStack(stack).toJSON();

  // Verify: REST domain + mapping + Route53 alias record exist
  const domainNames = Object.entries(template.Resources).filter(
    ([, resource]) => resource.Type === "AWS::ApiGateway::DomainName",
  );
  assert.ok(domainNames.length >= 1, "Should have API Gateway REST DomainName");

  const mappings = Object.entries(template.Resources).filter(
    ([, resource]) => resource.Type === "AWS::ApiGateway::BasePathMapping",
  );
  assert.ok(mappings.length >= 1, "Should have API Gateway REST BasePathMapping");

  const records = Object.entries(template.Resources).filter(
    ([, resource]) => resource.Type === "AWS::Route53::RecordSet",
  );
  assert.ok(records.length >= 1, "Should have Route53 record");

  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("remote-mcp-server-domain", template);
  } else {
    expectSnapshot("remote-mcp-server-domain", template);
  }

  // ADV-1148-1: the same origin/path consistency proof for a per-actor custom-domain
  // deployment. The public origin is rebuilt from the *synthesized* DomainName and
  // BasePathMapping values (not the input props), so the advertised metadata URL is
  // provably on the deployed custom domain and maps to a mounted GET route.
  const actorApp = new cdk.App();
  const actorStack = new cdk.Stack(actorApp, "TestStack");
  const actorFn = new lambda.Function(actorStack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });
  const actorZone = new route53.PublicHostedZone(actorStack, "Zone", { zoneName: "example.com" });
  const actorCert = new apptheory.AppTheoryCertificate(actorStack, "Cert", {
    domainName: "mcp.example.com",
    hostedZone: actorZone,
  });
  const actorRemoteMcp = new apptheory.AppTheoryRemoteMcpServer(actorStack, "RemoteMcp", {
    handler: actorFn,
    publicTransport: true,
    apiName: "apptheory-remote-mcp-domain-actor-test",
    actorPath: true,
    domain: {
      domainName: "mcp.example.com",
      certificate: actorCert.certificate,
      hostedZone: actorZone,
    },
  });
  const actorTemplate = assertions.Template.fromStack(actorStack).toJSON();

  const basePathMapping = resourcesOfType(actorTemplate, "AWS::ApiGateway::BasePathMapping")[0];
  const synthesizedDomainName = resourcesOfType(actorTemplate, "AWS::ApiGateway::DomainName")[0].Properties
    .DomainName;
  const synthesizedBasePath = String(basePathMapping.Properties.BasePath ?? "").replace(/^\/+|\/+$/g, "");
  const mappedStage = actorTemplate.Resources[basePathMapping.Properties.Stage.Ref];
  assert.equal(mappedStage.Properties.StageName, "prod", "the custom domain maps the deployed stage at its base path");
  const synthesizedOrigin =
    `https://${synthesizedDomainName}${synthesizedBasePath ? `/${synthesizedBasePath}` : ""}`;

  const domainProtectedPath = apptheory.AppTheoryMcpRouteAlgebra.protectedResourcePathFromMcpPath("/mcp/{actor}");
  assert.equal(
    actorRemoteMcp.protectedResourceMetadataUrl,
    `${synthesizedOrigin}${domainProtectedPath}`,
    "the advertised per-actor metadata URL must sit on the synthesized custom-domain origin",
  );
  const domainAdvertisedPath = actorRemoteMcp.protectedResourceMetadataUrl
    .slice(synthesizedOrigin.length)
    .replace("{actor}", "alpha");
  assert.ok(
    restApiMethodPaths(actorTemplate).some(
      (m) => m.method === "GET" && m.path.replace("{actor}", "alpha") === domainAdvertisedPath,
    ),
    "the advertised per-actor metadata URL must resolve to a mounted GET route on the custom domain",
  );
});

// ============================================================================
// AppTheoryMcpProtectedResource tests
// ============================================================================

test("AppTheoryMcpProtectedResource synthesizes expected template", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const router = new apptheory.AppTheoryRestApiRouter(stack, "Router", {
    apiName: "apptheory-protected-resource-test",
  });

  new apptheory.AppTheoryMcpProtectedResource(stack, "Protected", {
    router,
    resource: "https://mcp.example.com/mcp",
    authorizationServers: ["https://auth.example.com"],
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const methodPaths = restApiMethodPaths(template);

  let mockGetMethods = 0;
  for (const resource of Object.values(template.Resources)) {
    if (resource.Type !== "AWS::ApiGateway::Method") continue;
    if (resource.Properties?.HttpMethod !== "GET") continue;
    if (resource.Properties?.Integration?.Type !== "MOCK") continue;
    mockGetMethods++;
  }
  assert.equal(mockGetMethods, 1, "Should have one GET mock method for the protected resource metadata route");
  assert.ok(
    methodPaths.some((m) => m.method === "GET" && m.path === "/.well-known/oauth-protected-resource/mcp"),
    "Should mount the RFC 9728 path-scoped metadata route",
  );

  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("mcp-protected-resource", template);
  } else {
    expectSnapshot("mcp-protected-resource", template);
  }
});

test("AppTheoryMcpProtectedResource metadataPath selects the secondary static route", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");
  const router = new apptheory.AppTheoryRestApiRouter(stack, "Router", {
    apiName: "apptheory-static-protected-resource-test",
  });

  new apptheory.AppTheoryMcpProtectedResource(stack, "Protected", {
    router,
    resource: cdk.Fn.join("", ["https://", "mcp.example.com/mcp"]),
    authorizationServers: [cdk.Fn.join("", ["https://", "auth.example.com"])],
    metadataPath: "/.well-known/oauth-protected-resource/custom-mcp",
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  assert.ok(
    restApiMethodPaths(template).some(
      (method) => method.method === "GET" && method.path === "/.well-known/oauth-protected-resource/custom-mcp",
    ),
    "Explicit metadataPath should own the secondary static document route",
  );
});

test("AppTheoryMcpProtectedResource URL-valued props carry jsii deprecation notices", () => {
  const assembly = JSON.parse(fs.readFileSync(path.join(__dirname, "..", ".jsii"), "utf8"));
  const props = assembly.types["@theory-cloud/apptheory-cdk.AppTheoryMcpProtectedResourceProps"];
  const byName = new Map(props.properties.map((property) => [property.name, property]));
  for (const name of ["resource", "authorizationServers"]) {
    const docs = byName.get(name)?.docs ?? {};
    assert.match(docs.deprecated ?? "", /AppTheoryMcpServer/);
    assert.equal(docs.stability, "deprecated");
  }
});

// ============================================================================
// AppTheoryInstallParameters tests
// ============================================================================

test("AppTheoryInstallParameters emits the exact governed parameter surface", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack", { synthesizer: new cdk.BootstraplessSynthesizer() });

  new apptheory.AppTheoryInstallParameters(stack, "InstallParameters");

  const template = assertions.Template.fromStack(stack).toJSON();
  assert.deepEqual(template.Parameters, {
    TargetAccountId: {
      Type: "String",
      Description: "Exact 12-digit namespace AWS account. Required at install; no default.",
      AllowedPattern: "^[0-9]{12}$",
    },
    NamespaceSlug: {
      Type: "String",
      Description: "Theory Cloud namespace slug.",
      AllowedPattern: "^[a-z0-9][a-z0-9-]{1,62}$",
    },
    AccountClass: {
      Type: "String",
      Description: "Installed AWS account class.",
      AllowedValues: ["namespace_dedicated"],
    },
    TargetApplicationId: {
      Type: "String",
      Description: "Target Theory Cloud application identifier.",
      AllowedPattern: "^app-[a-z0-9][a-z0-9-]{0,62}$",
    },
    TenantId: {
      Type: "String",
      Description: "Autheory tenant identifier for the namespace install.",
      AllowedPattern: "^[A-Za-z0-9_.:-]{3,160}$",
    },
    DnsHost: {
      Type: "String",
      Description: "Exact Cloud Keeper DNS host under <namespace_slug>.theorycloud.app.",
      AllowedPattern: "^[a-z0-9][a-z0-9.-]{2,252}\\.theorycloud\\.app$",
    },
    Stage: {
      Type: "String",
      Description: "Namespace install stage.",
      AllowedValues: ["lab", "live"],
    },
    PublicHostedZoneId: {
      Type: "String",
      Description: "Exact Route 53 hosted-zone ID for <namespace_slug>.theorycloud.app.",
      AllowedPattern: "^[A-Z0-9]{8,32}$",
    },
    AuthorizationServerOrigin: {
      Type: "String",
      Description: "Exact Autheory HTTPS authorization-server origin.",
      AllowedPattern: "^https://[A-Za-z0-9.-]+$",
    },
    AutheoryJwksUrl: {
      Type: "String",
      Description: "Exact Autheory HTTPS JWKS URL.",
      AllowedPattern: "^https://[A-Za-z0-9.-]+/[^?#]+$",
    },
  });
});

test("AppTheoryInstallParameters asserts the target account matches the caller", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack", { synthesizer: new cdk.BootstraplessSynthesizer() });

  new apptheory.AppTheoryInstallParameters(stack, "InstallParameters");

  const template = assertions.Template.fromStack(stack).toJSON();
  assert.deepEqual(template.Rules, {
    TargetAccountMatchesCaller: {
      Assertions: [{
        Assert: {
          "Fn::Equals": [
            { Ref: "TargetAccountId" },
            { Ref: "AWS::AccountId" },
          ],
        },
        AssertDescription: "TargetAccountId must equal the AWS account evaluating this stack",
      }],
    },
  });
});

test("AppTheoryInstallParameters accessors resolve to parameter Ref tokens", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack", { synthesizer: new cdk.BootstraplessSynthesizer() });
  const parameters = new apptheory.AppTheoryInstallParameters(stack, "InstallParameters");
  const accessors = {
    TargetAccountId: parameters.targetAccountId,
    NamespaceSlug: parameters.namespaceSlug,
    AccountClass: parameters.accountClass,
    TargetApplicationId: parameters.targetApplicationId,
    TenantId: parameters.tenantId,
    DnsHost: parameters.dnsHost,
    Stage: parameters.stage,
    PublicHostedZoneId: parameters.publicHostedZoneId,
    AuthorizationServerOrigin: parameters.authorizationServerOrigin,
    AutheoryJwksUrl: parameters.autheoryJwksUrl,
  };

  for (const [name, value] of Object.entries(accessors)) {
    new cdk.CfnOutput(stack, `${name}Value`, { value });
  }

  const template = assertions.Template.fromStack(stack).toJSON();
  for (const name of Object.keys(accessors)) {
    assert.deepEqual(
      template.Outputs[`${name}Value`].Value,
      { Ref: name },
      `${name} accessor should remain wired to its parameter`,
    );
  }
});

test("AppTheoryInstallParameters leaves invalid literal values to CloudFormation", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack", { synthesizer: new cdk.BootstraplessSynthesizer() });
  const parameters = new apptheory.AppTheoryInstallParameters(stack, "InstallParameters");

  // A default is injected only for this proof: CDK synthesis intentionally
  // does not evaluate CfnParameter AllowedPattern constraints.
  parameters.node.findChild("DnsHost").default = "keeper.example.com";

  assert.doesNotThrow(() => assertions.Template.fromStack(stack).toJSON());
  const template = assertions.Template.fromStack(stack).toJSON();
  assert.equal(template.Parameters.DnsHost.Default, "keeper.example.com");
  assert.equal(template.Parameters.DnsHost.AllowedPattern, "^[a-z0-9][a-z0-9.-]{2,252}\\.theorycloud\\.app$");
});

test("AppTheoryInstallParameters rejects a second instance in the same stack", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack", { synthesizer: new cdk.BootstraplessSynthesizer() });

  new apptheory.AppTheoryInstallParameters(stack, "InstallParametersOne");
  new apptheory.AppTheoryInstallParameters(stack, "InstallParametersTwo");

  assert.throws(
    () => assertions.Template.fromStack(stack).toJSON(),
    {
      name: "SectionAlreadyContains",
      message: "section 'Parameters' already contains 'TargetAccountId'",
    },
  );
});

test("AppTheoryInstallParameters rejects a stack-level parameter logical-ID collision", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack", { synthesizer: new cdk.BootstraplessSynthesizer() });

  new apptheory.AppTheoryInstallParameters(stack, "InstallParameters");
  new cdk.CfnParameter(stack, "TargetAccountId");

  assert.throws(
    () => assertions.Template.fromStack(stack).toJSON(),
    {
      name: "SectionAlreadyContains",
      message: "section 'Parameters' already contains 'TargetAccountId'",
    },
  );
});

test("AppTheoryInstallParameters rejects a stack-level rule logical-ID collision", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack", { synthesizer: new cdk.BootstraplessSynthesizer() });

  new apptheory.AppTheoryInstallParameters(stack, "InstallParameters");
  new cdk.CfnRule(stack, "TargetAccountMatchesCaller");

  assert.throws(
    () => assertions.Template.fromStack(stack).toJSON(),
    {
      name: "SectionAlreadyContains",
      message: "section 'Rules' already contains 'TargetAccountMatchesCaller'",
    },
  );
});

test("AppTheoryInstallParameters rejects a scope outside a Stack", () => {
  const root = new Construct(undefined, "Root");

  assert.throws(
    () => new apptheory.AppTheoryInstallParameters(root, "InstallParameters"),
    /CfnParameter at 'Root\/InstallParameters\/TargetAccountId' should be created in the scope of a Stack/,
  );
});

// ============================================================================
// AppTheoryS3VersionedIngress tests
// ============================================================================

test("AppTheoryS3VersionedIngress synthesizes the pinned ingress bucket posture", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack", { synthesizer: new cdk.BootstraplessSynthesizer() });

  new apptheory.AppTheoryS3VersionedIngress(stack, "Ingress", {
    bucketName: "apptheory-artifact-ingress-test",
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const buckets = resourcesOfType(template, "AWS::S3::Bucket");
  assert.equal(buckets.length, 1, "Ingress must own exactly one bucket");
  assert.deepEqual(buckets[0].Properties, {
    BucketEncryption: {
      ServerSideEncryptionConfiguration: [
        {
          ServerSideEncryptionByDefault: {
            SSEAlgorithm: "AES256",
          },
        },
      ],
    },
    BucketName: "apptheory-artifact-ingress-test",
    LifecycleConfiguration: {
      Rules: [
        {
          AbortIncompleteMultipartUpload: {
            DaysAfterInitiation: 7,
          },
          Status: "Enabled",
        },
      ],
    },
    OwnershipControls: {
      Rules: [{ ObjectOwnership: "BucketOwnerEnforced" }],
    },
    PublicAccessBlockConfiguration: {
      BlockPublicAcls: true,
      BlockPublicPolicy: true,
      IgnorePublicAcls: true,
      RestrictPublicBuckets: true,
    },
    VersioningConfiguration: {
      Status: "Enabled",
    },
  });

  const lifecycleRules = buckets[0].Properties?.LifecycleConfiguration?.Rules;
  assert.equal(lifecycleRules.length, 1, "Ingress must own exactly one lifecycle rule");
  assert.equal(lifecycleRules[0].AbortIncompleteMultipartUpload?.DaysAfterInitiation, 7);
  assert.equal(lifecycleRules[0].Status, "Enabled");
  assert.deepEqual(
    Object.keys(lifecycleRules[0]).filter(
      (key) => key === "Expiration" || key.startsWith("NoncurrentVersion"),
    ),
    [],
    "Retention is operator-owned; ingress lifecycle must not expire current or noncurrent objects",
  );
  assert.equal(buckets[0].DeletionPolicy, "Retain");
  assert.equal(buckets[0].UpdateReplacePolicy, "Retain");

  const bucketPolicies = resourcesOfType(template, "AWS::S3::BucketPolicy");
  assert.equal(bucketPolicies.length, 1, "Ingress must enforce TLS through one bucket policy");
  const statements = bucketPolicies[0].Properties.PolicyDocument.Statement;
  assert.equal(statements.length, 1);
  assert.deepEqual(statements[0].Condition, { Bool: { "aws:SecureTransport": "false" } });
  assert.equal(statements[0].Effect, "Deny");
  assert.equal(statements[0].Action, "s3:*");
  assert.deepEqual(statements[0].Principal, { AWS: "*" });
  assert.equal(statements[0].Resource.length, 2, "TLS denial must cover the bucket and every object");

  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("s3-versioned-ingress", template);
  } else {
    expectSnapshot("s3-versioned-ingress", template);
  }
});

test("AppTheoryS3VersionedIngress exposes bucket identity and the canonical key root", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack", { synthesizer: new cdk.BootstraplessSynthesizer() });
  const ingress = new apptheory.AppTheoryS3VersionedIngress(stack, "Ingress", {
    bucketName: "apptheory-artifact-ingress-test",
  });

  assert.deepEqual(stack.resolve(ingress.bucketName), {
    Ref: "IngressBucket08FFB5F0",
  });
  assert.equal(ingress.keyRoot, "ns/");
  assert.equal(apptheory.AppTheoryS3VersionedIngress.KEY_ROOT, "ns/");
  assert.deepEqual(stack.resolve(ingress.bucketArn), {
    "Fn::GetAtt": ["IngressBucket08FFB5F0", "Arn"],
  });
});

test("AppTheoryS3VersionedIngress grants only exact-key upload and versioned read", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack", { synthesizer: new cdk.BootstraplessSynthesizer() });
  const ingress = new apptheory.AppTheoryS3VersionedIngress(stack, "Ingress");
  const role = new iam.Role(stack, "Role", {
    assumedBy: new iam.ServicePrincipal("lambda.amazonaws.com"),
  });
  const bundleId = "rel_0123456789abcdefghijklmnop";

  ingress.grantUpload(role, "acme", bundleId);
  ingress.grantVersionedRead(role, "acme", bundleId);

  const template = assertions.Template.fromStack(stack).toJSON();
  const policies = resourcesOfType(template, "AWS::IAM::Policy");
  assert.equal(policies.length, 1);
  const statements = policies[0].Properties.PolicyDocument.Statement;
  assert.equal(statements.length, 2, "Each helper must contribute exactly one statement");
  assert.deepEqual(statements.map((statement) => statement.Action), ["s3:PutObject", "s3:GetObjectVersion"]);
  for (const statement of statements) {
    assert.equal(statement.Effect, "Allow");
    assert.deepEqual(statement.Resource, {
      "Fn::Join": [
        "",
        [
          { "Fn::GetAtt": ["IngressBucket08FFB5F0", "Arn"] },
          `/ns/acme/${bundleId}`,
        ],
      ],
    });
    assert.ok(!JSON.stringify(statement.Resource).includes("*"), "Exact bundle ARN must contain no wildcard");
  }
});

test("AppTheoryS3VersionedIngress rejects invalid literal bundle locations", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack", { synthesizer: new cdk.BootstraplessSynthesizer() });
  const ingress = new apptheory.AppTheoryS3VersionedIngress(stack, "Ingress");
  const role = new iam.Role(stack, "Role", {
    assumedBy: new iam.ServicePrincipal("lambda.amazonaws.com"),
  });
  const validBundleId = "rel_0123456789abcdefghijklmnop";

  for (const slug of ["a", "Acme", "-acme", "acme/other", "acme*"]) {
    assert.throws(
      () => ingress.grantUpload(role, slug, validBundleId),
      /namespaceSlug must match \^\[a-z0-9\]/,
    );
  }
  for (const bundleId of ["rel_short", "REL_0123456789ABCDEFGHIJKLMNOP", "rel_0123456789abcdefghijklmnopq", "rel_0123456789abcdefghijklmno*"]) {
    assert.throws(
      () => ingress.grantVersionedRead(role, "acme", bundleId),
      /bundleId must match \^rel_/,
    );
  }
});

test("AppTheoryS3VersionedIngress rejects unresolved token locations", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack", { synthesizer: new cdk.BootstraplessSynthesizer() });
  const ingress = new apptheory.AppTheoryS3VersionedIngress(stack, "Ingress");
  const role = new iam.Role(stack, "Role", {
    assumedBy: new iam.ServicePrincipal("lambda.amazonaws.com"),
  });
  const slug = new cdk.CfnParameter(stack, "NamespaceSlug", { type: "String" });
  const bundleId = new cdk.CfnParameter(stack, "BundleId", { type: "String" });
  const validBundleId = "rel_0123456789abcdefghijklmnop";

  // A CloudFormation-resolved token (which may resolve to a wildcard) cannot yield an exact-key
  // grant, so AppTheory fails closed at synthesis for both location inputs.
  assert.throws(
    () => ingress.grantUpload(role, slug.valueAsString, validBundleId),
    /namespaceSlug must be a literal value/,
  );
  assert.throws(
    () => ingress.grantVersionedRead(role, "acme", bundleId.valueAsString),
    /bundleId must be a literal value/,
  );
  assert.throws(
    () => ingress.grantUpload(role, slug.valueAsString, bundleId.valueAsString),
    /namespaceSlug must be a literal value/,
  );

  const template = assertions.Template.fromStack(stack).toJSON();
  assert.deepEqual(
    resourcesOfType(template, "AWS::IAM::Policy"),
    [],
    "a rejected token location must add no grant policy",
  );
});

test("AppTheoryS3VersionedIngress keeps structural grant guards unconditional", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack", { synthesizer: new cdk.BootstraplessSynthesizer() });
  const ingress = new apptheory.AppTheoryS3VersionedIngress(stack, "Ingress");
  const role = new iam.Role(stack, "Role", {
    assumedBy: new iam.ServicePrincipal("lambda.amazonaws.com"),
  });
  const bundleId = "rel_0123456789abcdefghijklmnop";

  assert.throws(() => ingress.grantUpload(undefined, "acme", bundleId), /requires a grantable principal/);
  assert.throws(() => ingress.grantUpload(role, undefined, bundleId), /requires namespaceSlug/);
  assert.throws(() => ingress.grantUpload(role, "acme", undefined), /requires bundleId/);
});

test("AppTheoryS3VersionedIngress rejects a scope outside a Stack", () => {
  const root = new Construct(undefined, "Root");

  assert.throws(
    () => new apptheory.AppTheoryS3VersionedIngress(root, "Ingress"),
    /CfnBucket at 'Root\/Ingress\/Bucket\/Resource' should be created in the scope of a Stack/,
  );
});

function webFunctionCode(stack) {
  const bucket = new s3.Bucket(stack, "Code", { versioned: true });
  return lambda.WebFunctionCode.fromBucket(bucket, "app.zip");
}

// One phase of a deploy: the same construct at the same path, over the code object named by
// `codeKey`. Synthesizing two phases in one process is how a test sees what CloudFormation would
// do on the second deploy without deploying anything.
function synthWebFunctionPhase(codeKey, weights) {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");
  const bucket = new s3.Bucket(stack, "Code", { versioned: true });
  const web = new apptheory.AppTheoryWebFunction(stack, "Web", {
    code: lambda.WebFunctionCode.fromBucket(bucket, codeKey),
    runtime: lambda.WebFunctionRuntime.NODEJS_24_X,
    entryPoint: "server.mjs",
  });
  if (weights !== undefined) {
    web.endpoint.resource.revisionWeights = weights(web);
  }
  return assertions.Template.fromStack(stack).toJSON();
}

function webFunctionRevision(template) {
  const entries = Object.entries(template.Resources ?? {}).filter(
    ([, resource]) => resource.Type === "AWS::Lambda::WebFunctionRevision",
  );
  assert.equal(entries.length, 1, "a composition creates exactly one revision");
  return entries[0];
}

function webFunctionResources(template, type) {
  return Object.values(template.Resources ?? {}).filter((resource) => resource.Type === type);
}

function webFunctionWarnings(stack) {
  const warnings = [];
  for (const construct of stack.node.findAll()) {
    for (const metadata of construct.node.metadata) {
      if (metadata.type === "aws:cdk:warning") warnings.push(String(metadata.data));
    }
  }
  return warnings;
}

test("AppTheoryWebFunction synthesizes a function, its revision and an IamAuth endpoint", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  new apptheory.AppTheoryWebFunction(stack, "Web", {
    code: webFunctionCode(stack),
    runtime: lambda.WebFunctionRuntime.NODEJS_24_X,
    entryPoint: "server.mjs",
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("web-function", template);
  } else {
    expectSnapshot("web-function", template);
  }

  const functions = webFunctionResources(template, "AWS::Lambda::WebFunction");
  const revisions = webFunctionResources(template, "AWS::Lambda::WebFunctionRevision");
  const endpoints = webFunctionResources(template, "AWS::Lambda::WebFunctionEndpoint");
  assert.equal(functions.length, 1, "Should synthesize exactly one WebFunction");
  assert.equal(revisions.length, 1, "Should synthesize exactly one revision");
  assert.equal(endpoints.length, 1, "Should synthesize exactly one endpoint");
  assert.equal(endpoints[0].Properties.AuthType, "IamAuth");
});

test("AppTheoryWebFunction defaults to IamAuth and warns nothing", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const web = new apptheory.AppTheoryWebFunction(stack, "Web", {
    code: webFunctionCode(stack),
    runtime: lambda.WebFunctionRuntime.NODEJS_24_X,
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const endpoints = webFunctionResources(template, "AWS::Lambda::WebFunctionEndpoint");
  assert.equal(endpoints[0].Properties.AuthType, "IamAuth");
  assert.equal(web.endpoint.authType, lambda.WebFunctionAuthType.IAM_AUTH);
  assert.deepEqual(
    webFunctionWarnings(stack).filter((warning) => /APPLICATION_MANAGED/.test(warning)),
    [],
    "an IamAuth endpoint must not warn about a public endpoint",
  );
});

test("AppTheoryWebFunction makes an endpoint public only on an explicit ApplicationManaged opt-in", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  new apptheory.AppTheoryWebFunction(stack, "Web", {
    code: webFunctionCode(stack),
    runtime: lambda.WebFunctionRuntime.NODEJS_24_X,
    authType: lambda.WebFunctionAuthType.APPLICATION_MANAGED,
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const endpoints = webFunctionResources(template, "AWS::Lambda::WebFunctionEndpoint");
  assert.equal(endpoints[0].Properties.AuthType, "ApplicationManaged");
  const publicWarnings = webFunctionWarnings(stack).filter((warning) => /APPLICATION_MANAGED/.test(warning));
  assert.equal(publicWarnings.length, 1, "the documented public-endpoint warning must reach the author");
  assert.match(publicWarnings[0], /will not enforce authentication/);
});

test("AppTheoryWebFunction pins all traffic to its own revision by default", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  new apptheory.AppTheoryWebFunction(stack, "Web", {
    code: webFunctionCode(stack),
    runtime: lambda.WebFunctionRuntime.NODEJS_24_X,
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const endpoints = webFunctionResources(template, "AWS::Lambda::WebFunctionEndpoint");
  const weights = endpoints[0].Properties.RevisionWeights;
  assert.equal(weights.length, 1, "the endpoint sends all traffic to one revision");
  assert.equal(weights[0].Weight, 100);
});

test("AppTheoryWebFunction shifts traffic between revisions through the L1 escape hatch", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  const web = new apptheory.AppTheoryWebFunction(stack, "Web", {
    code: webFunctionCode(stack),
    runtime: lambda.WebFunctionRuntime.NODEJS_24_X,
  });

  // WebFunctionTraffic only expresses single(revisionId), so a weighted split is the
  // documented L1 escape hatch: assign the underlying CfnWebFunctionEndpoint's property.
  web.endpoint.resource.revisionWeights = [
    { revisionId: web.revisionId, weight: 90 },
    { revisionId: "4d0a6f3c-1c66-4d63-9db2-8dbd4a1a9c7e", weight: 10 },
  ];

  const template = assertions.Template.fromStack(stack).toJSON();
  const endpoints = webFunctionResources(template, "AWS::Lambda::WebFunctionEndpoint");
  const weights = endpoints[0].Properties.RevisionWeights;
  assert.equal(weights.length, 2);
  assert.equal(weights[0].Weight, 90);
  assert.equal(weights[1].Weight, 10);
  assert.equal(weights[1].RevisionId, "4d0a6f3c-1c66-4d63-9db2-8dbd4a1a9c7e");
});

test("AppTheoryWebFunction keeps the revision it supersedes, so a code change never deletes it", () => {
  // Two phases of one deploy, as the lab ran them (factory receipt 2026-11-29, finding AT-W2-F1):
  // deploy v1, then deploy v2 while the endpoint still routes weight to v1's revision.
  const v1 = synthWebFunctionPhase("app-v1.zip");
  const v2 = synthWebFunctionPhase("app-v2.zip");

  const [v1Id, v1Revision] = webFunctionRevision(v1);
  const [v2Id, v2Revision] = webFunctionRevision(v2);

  // The code change replaces the revision resource in place rather than adding a second one, so
  // CloudFormation's cleanup after the update is what would delete the prior revision.
  assert.equal(v2Id, v1Id, "a code change must replace the one revision, not create another resource");
  assert.notDeepEqual(
    v2Revision.Properties.BuildConfig.CodeConfig,
    v1Revision.Properties.BuildConfig.CodeConfig,
    "the two phases must deploy different code, so the update replaces the revision",
  );

  // CloudFormation deletes the prior revision on replacement unless the resource says otherwise,
  // and the deletion fails for any revision the endpoint still routes to. The lab measured that
  // failure: 822 s of cleanup retries and a revision left serving traffic outside the stack.
  assert.equal(
    v2Revision.UpdateReplacePolicy,
    "Retain",
    "replacing the revision must retain the prior one, not schedule it for deletion",
  );
  assert.equal(v2Revision.DeletionPolicy, "Retain", "the revision is not deleted out from under the endpoint");
  assert.equal(v2Revision.Condition, undefined, "the retain policy must not be conditional");
});

test("AppTheoryWebFunction keeps a prior revision that a weighted split still routes to", () => {
  // The documented split: v2 at 50, the revision v1 deployed at 50, addressed by the literal
  // revision id an operator reads back from the stack outputs.
  const priorRevisionId = "rev-mc9yn";
  const split = synthWebFunctionPhase("app-v2.zip", (web) => [
    { revisionId: web.revisionId, weight: 50 },
    { revisionId: priorRevisionId, weight: 50 },
  ]);

  const [revisionId, revision] = webFunctionRevision(split);
  const endpoint = webFunctionResources(split, "AWS::Lambda::WebFunctionEndpoint")[0];
  assert.deepEqual(
    endpoint.Properties.RevisionWeights.map((entry) => entry.Weight),
    [50, 50],
    "the split the lab measured must be expressible through the documented escape hatch",
  );
  assert.equal(endpoint.Properties.RevisionWeights[1].RevisionId, priorRevisionId);

  assert.equal(
    revision.UpdateReplacePolicy,
    "Retain",
    `a revision resource (${revisionId}) that serves half the traffic must survive the next code change`,
  );
  assert.equal(revision.DeletionPolicy, "Retain");
});

test("AppTheoryWebFunction accepts nodejs26.x through the runtime escape", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  new apptheory.AppTheoryWebFunction(stack, "Web", {
    code: webFunctionCode(stack),
    runtime: lambda.WebFunctionRuntime.of("nodejs26.x"),
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  assert.equal(webFunctionResources(template, "AWS::Lambda::WebFunction").length, 1);
});

test("AppTheoryWebFunction composes a Python ASGI Web Function and writes its entry point", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  new apptheory.AppTheoryWebFunction(stack, "Web", {
    code: webFunctionCode(stack),
    runtime: lambda.WebFunctionRuntime.of("python3.15"),
    pythonApp: { module: "main", interface: apptheory.AppTheoryPythonInterface.ASGI },
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  if (process.env.UPDATE_SNAPSHOTS === "1") {
    writeSnapshot("web-function-python", template);
  } else {
    expectSnapshot("web-function-python", template);
  }

  const revisions = webFunctionResources(template, "AWS::Lambda::WebFunctionRevision");
  assert.equal(revisions.length, 1, "Should synthesize exactly one revision");
  assert.equal(revisions[0].Properties.BuildConfig.RuntimeConfig.Runtime, "python3.15");
  assert.deepEqual(
    revisions[0].Properties.ServiceConfig.EnvironmentVariables,
    { AWS_LAMBDA_PYTHON_ENTRYPOINT: "asgi:main:app" },
    "the interface is part of the entry point, so the runtime never detects one",
  );
  const endpoints = webFunctionResources(template, "AWS::Lambda::WebFunctionEndpoint");
  assert.equal(endpoints[0].Properties.AuthType, "IamAuth");
});

test("AppTheoryWebFunction composes a Python WSGI Web Function", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  new apptheory.AppTheoryWebFunction(stack, "Web", {
    code: webFunctionCode(stack),
    runtime: lambda.WebFunctionRuntime.of("python3.15"),
    pythonApp: { module: "api", callable: "application", interface: apptheory.AppTheoryPythonInterface.WSGI },
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const revisions = webFunctionResources(template, "AWS::Lambda::WebFunctionRevision");
  assert.deepEqual(revisions[0].Properties.ServiceConfig.EnvironmentVariables, {
    AWS_LAMBDA_PYTHON_ENTRYPOINT: "wsgi:api:application",
  });
});

test("AppTheoryWebFunction keeps author environment variables beside the composed entry point", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  new apptheory.AppTheoryWebFunction(stack, "Web", {
    code: webFunctionCode(stack),
    runtime: lambda.WebFunctionRuntime.of("python3.15"),
    environment: { APP_THEORY_TENANT: "example" },
    pythonApp: { module: "main", interface: apptheory.AppTheoryPythonInterface.ASGI },
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const revisions = webFunctionResources(template, "AWS::Lambda::WebFunctionRevision");
  assert.deepEqual(revisions[0].Properties.ServiceConfig.EnvironmentVariables, {
    APP_THEORY_TENANT: "example",
    AWS_LAMBDA_PYTHON_ENTRYPOINT: "asgi:main:app",
  });
});

test("AppTheoryWebFunction requires pythonApp with a Python runtime", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  assert.throws(
    () =>
      new apptheory.AppTheoryWebFunction(stack, "Web", {
        code: webFunctionCode(stack),
        runtime: lambda.WebFunctionRuntime.of("python3.15"),
      }),
    /requires pythonApp with "python3\.15": a Python Web Function serves an ASGI or WSGI application/,
  );
});

test("AppTheoryWebFunction refuses pythonApp with a Node.js runtime", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  assert.throws(
    () =>
      new apptheory.AppTheoryWebFunction(stack, "Web", {
        code: webFunctionCode(stack),
        runtime: lambda.WebFunctionRuntime.NODEJS_24_X,
        pythonApp: { module: "main", interface: apptheory.AppTheoryPythonInterface.ASGI },
      }),
    /does not accept pythonApp with "nodejs24\.x": only a Python Web Function serves an ASGI or WSGI application/,
  );
});

test("AppTheoryWebFunction refuses a Node.js entry file with a Python runtime", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  assert.throws(
    () =>
      new apptheory.AppTheoryWebFunction(stack, "Web", {
        code: webFunctionCode(stack),
        runtime: lambda.WebFunctionRuntime.of("python3.15"),
        entryPoint: "server.mjs",
        pythonApp: { module: "main", interface: apptheory.AppTheoryPythonInterface.ASGI },
      }),
    /does not accept entryPoint with "python3\.15": a Python Web Function serves an ASGI or WSGI application named by pythonApp/,
  );
});

test("AppTheoryWebFunction refuses an entry point smuggled through pythonApp", () => {
  const attempt = (pythonApp) => () => {
    const stack = new cdk.Stack(new cdk.App(), "TestStack");
    new apptheory.AppTheoryWebFunction(stack, "Web", {
      code: webFunctionCode(stack),
      runtime: lambda.WebFunctionRuntime.of("python3.15"),
      pythonApp,
    });
  };

  assert.throws(
    attempt({ module: "asgi:main", interface: apptheory.AppTheoryPythonInterface.ASGI }),
    /does not accept "asgi:main" as pythonApp\.module; give the module name only/,
  );
  assert.throws(
    attempt({ module: "main", callable: "app:extra", interface: apptheory.AppTheoryPythonInterface.ASGI }),
    /does not accept "app:extra" as pythonApp\.callable; give the callable name only/,
  );
  assert.throws(
    attempt({ module: "  ", interface: apptheory.AppTheoryPythonInterface.ASGI }),
    /requires pythonApp\.module/,
  );
});

test("AppTheoryWebFunction refuses a Python interface it cannot write", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  assert.throws(
    () =>
      new apptheory.AppTheoryWebFunction(stack, "Web", {
        code: webFunctionCode(stack),
        runtime: lambda.WebFunctionRuntime.of("python3.15"),
        pythonApp: { module: "main", interface: "auto" },
      }),
    /does not accept "auto" as pythonApp\.interface; use asgi or wsgi/,
  );
});

test("AppTheoryWebFunction refuses a runtime it cannot compose", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");

  assert.throws(
    () =>
      new apptheory.AppTheoryWebFunction(stack, "Web", {
        code: webFunctionCode(stack),
        runtime: lambda.WebFunctionRuntime.of("nodejs18.x"),
      }),
    /does not support runtime "nodejs18\.x"; supported runtimes are nodejs24\.x, nodejs26\.x, python3\.15/,
  );
});

test("AppTheoryWebFunction refuses every reserved environment variable", () => {
  const attempt = (props) => () => {
    const stack = new cdk.Stack(new cdk.App(), "TestStack");
    new apptheory.AppTheoryWebFunction(stack, "Web", { code: webFunctionCode(stack), ...props });
  };

  assert.throws(
    attempt({
      runtime: lambda.WebFunctionRuntime.NODEJS_24_X,
      environment: { AWS_LAMBDA_HTTP_ENDPOINT: "127.0.0.1:3000" },
    }),
    /does not accept AWS_LAMBDA_HTTP_ENDPOINT in props\.environment; the Lambda service sets it and the application reads it/,
  );
  assert.throws(
    attempt({
      runtime: lambda.WebFunctionRuntime.NODEJS_24_X,
      environment: { AWS_LAMBDA_NODEJS_ENTRYPOINT: "server.mjs" },
    }),
    /does not accept AWS_LAMBDA_NODEJS_ENTRYPOINT in props\.environment; set entryPoint instead/,
  );
  assert.throws(
    attempt({
      runtime: lambda.WebFunctionRuntime.of("python3.15"),
      environment: { AWS_LAMBDA_PYTHON_ENTRYPOINT: "asgi:main:app" },
      pythonApp: { module: "main", interface: apptheory.AppTheoryPythonInterface.ASGI },
    }),
    /does not accept AWS_LAMBDA_PYTHON_ENTRYPOINT in props\.environment; set pythonApp instead/,
  );
});

function refusalAlarmTemplate(build) {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");
  build(stack);
  const resources = Object.values(
    assertions.Template.fromStack(stack).toJSON().Resources ?? {},
  );
  return AppTheoryRefusalAlarms(resources);
}

function AppTheoryRefusalAlarms(resources) {
  return resources.filter((resource) => resource.Type === "AWS::CloudWatch::Alarm");
}

test("AppTheoryRefusalAlarm synthesizes the alarm at the configured threshold", () => {
  const alarms = refusalAlarmTemplate((stack) => {
    new apptheory.AppTheoryRefusalAlarm(stack, "RefusalAlarm", {
      serviceName: "theorymcp-events",
      reasons: ["type_outside_prefix", "namespace_unknown", "stale_seq"],
      threshold: 25,
      period: cdk.Duration.minutes(15),
      evaluationPeriods: 3,
    });
  });

  assert.equal(alarms.length, 1);
  const [alarm] = alarms;
  assert.equal(alarm.Properties.Threshold, 25);
  // The period rides each Metrics Insights query; the expression that sums them
  // has no period of its own.
  assert.equal(
    alarm.Properties.Metrics.find((metric) => metric.ReturnData === true).Period,
    undefined,
  );
  for (const query of alarm.Properties.Metrics.filter((metric) => metric.ReturnData !== true)) {
    assert.equal(query.Period, 900);
  }
  assert.equal(alarm.Properties.EvaluationPeriods, 3);
  assert.equal(alarm.Properties.ComparisonOperator, "GreaterThanOrEqualToThreshold");
  assert.equal(alarm.Properties.TreatMissingData, "notBreaching");
  assert.equal(alarm.Properties.AlarmActions, undefined);
  // Three configured reasons are three equality queries summed, because the
  // documented Metrics Insights grammar has no IN, no OR and no grouping.
  const metrics = alarm.Properties.Metrics;
  assert.equal(
    metrics.find((metric) => metric.ReturnData === true).Expression,
    "refusal1 + refusal2 + refusal3",
  );
  assert.deepEqual(
    metrics
      .filter((metric) => metric.ReturnData !== true)
      .map((metric) => metric.Expression),
    [
      "SELECT SUM(\"RefusalCount\") FROM SCHEMA(\"AppTheory\", \"service\", \"operation\", \"reason\") " +
        "WHERE \"service\" = 'theorymcp-events' AND \"reason\" = 'type_outside_prefix'",
      "SELECT SUM(\"RefusalCount\") FROM SCHEMA(\"AppTheory\", \"service\", \"operation\", \"reason\") " +
        "WHERE \"service\" = 'theorymcp-events' AND \"reason\" = 'namespace_unknown'",
      "SELECT SUM(\"RefusalCount\") FROM SCHEMA(\"AppTheory\", \"service\", \"operation\", \"reason\") " +
        "WHERE \"service\" = 'theorymcp-events' AND \"reason\" = 'stale_seq'",
    ],
  );
});

test("AppTheoryRefusalAlarm alarms on every operation and reason by default", () => {
  const alarms = refusalAlarmTemplate((stack) => {
    new apptheory.AppTheoryRefusalAlarm(stack, "RefusalAlarm");
  });

  assert.equal(alarms.length, 1);
  const [alarm] = alarms;
  assert.equal(alarm.Properties.Threshold, 1);
  assert.equal(
    alarm.Properties.Metrics.find((metric) => metric.ReturnData === true).Period,
    300,
  );
  assert.equal(alarm.Properties.EvaluationPeriods, 1);
  assert.equal(
    alarm.Properties.Metrics.find((metric) => metric.ReturnData === true).Expression,
    "SELECT SUM(\"RefusalCount\") FROM SCHEMA(\"AppTheory\", \"service\", \"operation\", \"reason\") WHERE \"service\" = 'apptheory'",
  );
});

test("AppTheoryRefusalAlarm scopes the query to configured operations", () => {
  const alarms = refusalAlarmTemplate((stack) => {
    new apptheory.AppTheoryRefusalAlarm(stack, "RefusalAlarm", {
      serviceName: "theorymcp-events",
      operations: ["event_state_produce", "event_state_consume"],
      reasons: ["stale_seq"],
    });
  });

  assert.equal(
    alarms[0].Properties.Metrics.find((metric) => metric.ReturnData === true).Expression,
    "refusal1 + refusal2",
  );
  assert.deepEqual(
    alarms[0].Properties.Metrics
      .filter((metric) => metric.ReturnData !== true)
      .map((metric) => metric.Expression),
    [
      "SELECT SUM(\"RefusalCount\") FROM SCHEMA(\"AppTheory\", \"service\", \"operation\", \"reason\") " +
        "WHERE \"service\" = 'theorymcp-events' AND \"operation\" = 'event_state_produce' AND \"reason\" = 'stale_seq'",
      "SELECT SUM(\"RefusalCount\") FROM SCHEMA(\"AppTheory\", \"service\", \"operation\", \"reason\") " +
        "WHERE \"service\" = 'theorymcp-events' AND \"operation\" = 'event_state_consume' AND \"reason\" = 'stale_seq'",
    ],
  );
});

test("AppTheoryRefusalAlarm routes to the supplied SNS topic", () => {
  const alarms = refusalAlarmTemplate((stack) => {
    const topic = new sns.Topic(stack, "Incidents");
    new apptheory.AppTheoryRefusalAlarm(stack, "RefusalAlarm", {
      serviceName: "theorymcp-events",
      alarmTopic: topic,
    });
  });

  assert.equal(alarms.length, 1);
  assert.equal(alarms[0].Properties.AlarmActions.length, 1);
  assert.ok(
    JSON.stringify(alarms[0].Properties.AlarmActions[0]).includes("Incidents"),
  );
});

test("no refusal alarm exists when it is not configured", () => {
  const alarms = refusalAlarmTemplate((stack) => {
    new apptheory.AppTheoryObservability(stack, "Observability", {
      serviceName: "theorymcp-events",
      createDashboard: false,
    });
  });

  const refusalAlarms = alarms.filter((alarm) =>
    JSON.stringify(alarm.Properties).includes("RefusalCount"),
  );
  assert.equal(refusalAlarms.length, 0);
  // The observability construct must not start publishing refusal alarms as a
  // side effect of gaining the refusal metric in the runtime.
  assert.equal(alarms.length, 2);
});

test("no environment variable can retune the refusal alarm", () => {
  const baseline = refusalAlarmTemplate((stack) => {
    new apptheory.AppTheoryRefusalAlarm(stack, "RefusalAlarm", {
      serviceName: "theorymcp-events",
      reasons: ["stale_seq"],
      threshold: 25,
      period: cdk.Duration.minutes(15),
    });
  });

  const injected = {
    APPTHEORY_REFUSAL_THRESHOLD: "0",
    APPTHEORY_REFUSAL_PERIOD_MINUTES: "60",
    APPTHEORY_REFUSAL_REASONS: "everything",
    APPTHEORY_REFUSAL_ALARM_DISABLED: "true",
  };
  for (const [key, value] of Object.entries(injected)) {
    process.env[key] = value;
  }
  try {
    const withEnv = refusalAlarmTemplate((stack) => {
      new apptheory.AppTheoryRefusalAlarm(stack, "RefusalAlarm", {
        serviceName: "theorymcp-events",
        reasons: ["stale_seq"],
        threshold: 25,
        period: cdk.Duration.minutes(15),
      });
    });
    assert.deepEqual(withEnv, baseline);
  } finally {
    for (const key of Object.keys(injected)) {
      delete process.env[key];
    }
  }
});

// The runtime owns the EMF schema; a construct that graphs or alarms those
// metrics has to name the emitted dimension tuple exactly, because a Metrics
// Insights `FROM SCHEMA(...)` over a tuple the runtime does not emit returns no
// data, and an alarm over no data never fires. These cases read the emitted
// envelope out of the shared contract fixtures instead of restating it, so the
// construct cannot drift from the runtime again without a fixture failing.
function emittedEmfDimensions(fixtureRelPath) {
  const fixture = JSON.parse(
    fs.readFileSync(path.join(__dirname, "..", "..", fixtureRelPath), "utf8"),
  );
  const line = (fixture.expect?.emf_logs ?? [])[0];
  assert.ok(line, `fixture ${fixtureRelPath} must pin an emitted EMF line`);
  const envelope = JSON.parse(line);
  return envelope._aws.CloudWatchMetrics[0].Dimensions[0];
}

function schemaDimensionsIn(expression) {
  const match = /FROM SCHEMA\("AppTheory", ([^)]+)\)/.exec(String(expression));
  assert.ok(match, `expected a SCHEMA clause in ${expression}`);
  // The builder double-quotes every label key, because a keyword the published
  // reserved list names must be quoted and `method` and `operation` are on it.
  // Unwrap the quotes to compare against the emitted dimension names.
  return match[1]
    .split(",")
    .map((dimension) => dimension.trim().replace(/^"(.*)"$/, "$1"));
}

test("AppTheoryObservability alarms name the request EMF dimension tuple the runtime emits", () => {
  const emitted = emittedEmfDimensions(
    "contract-tests/fixtures/observability/request-emf-error.json",
  );

  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");
  new apptheory.AppTheoryObservability(stack, "Observability", {
    serviceName: "orders",
    createDashboard: false,
  });

  const resources = Object.values(assertions.Template.fromStack(stack).toJSON().Resources ?? {});
  const alarms = resources.filter((resource) => resource.Type === "AWS::CloudWatch::Alarm");
  assert.equal(alarms.length, 2);
  for (const alarm of alarms) {
    const expression = alarm.Properties.Metrics.find((metric) => metric.ReturnData === true).Expression;
    assert.deepEqual(schemaDimensionsIn(expression), emitted, expression);
  }
});

test("AppTheoryRefusalAlarm names the refusal EMF dimension tuple the runtime emits", () => {
  const emitted = emittedEmfDimensions(
    "contract-tests/fixtures/observability/refusal-metric.json",
  );

  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");
  new apptheory.AppTheoryRefusalAlarm(stack, "RefusalAlarm", { serviceName: "orders" });

  const resources = Object.values(assertions.Template.fromStack(stack).toJSON().Resources ?? {});
  const alarms = resources.filter((resource) => resource.Type === "AWS::CloudWatch::Alarm");
  assert.equal(alarms.length, 1);
  const expression = alarms[0].Properties.Metrics.find((metric) => metric.ReturnData === true).Expression;
  assert.deepEqual(schemaDimensionsIn(expression), emitted, expression);
});
