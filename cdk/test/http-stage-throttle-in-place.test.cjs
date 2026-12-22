"use strict";

// Controls for the in-place stage throttle (Factory docs/173 item 30, THE-3930).
//
// A throttle handed to `HttpStage`'s `throttle` prop forced the construct down
// its explicit-stage branch, so the first deploy that named a throttle moved the
// `$default` stage from one logical id to another. CloudFormation then had to
// delete the old `$default` stage, which API Gateway refuses. These controls
// start from a stack with the stage and then apply, change and remove the
// throttle, asserting the stage keeps its logical id and carries the values on
// `DefaultRouteSettings`.

const test = require("node:test");
const assert = require("node:assert/strict");

const cdk = require("aws-cdk-lib");
const iam = require("aws-cdk-lib/aws-iam");
const lambda = require("aws-cdk-lib/aws-lambda");
const apptheory = require("../lib/index.js");

function stagesOf(template) {
  return Object.entries(template.Resources ?? {})
    .filter(([, resource]) => resource.Type === "AWS::ApiGatewayV2::Stage")
    .map(([logicalId, resource]) => ({ logicalId, properties: resource.Properties ?? {} }));
}

function handlerFor(stack, id = "Fn") {
  return new lambda.Function(stack, id, {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
  });
}

function synthHttpApi(props) {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "Stack", { env: { account: "123456789012", region: "us-east-1" } });
  new apptheory.AppTheoryHttpApi(stack, "HttpApi", { handler: handlerFor(stack), ...props });
  return app.synth().getStackByName("Stack").template;
}

function asStageShape(stages) {
  return { logicalIds: stages.map((stage) => stage.logicalId), properties: stages.map((stage) => stage.properties) };
}

test("AppTheoryHttpApi applies, changes and removes a $default stage throttle without replacing the stage", () => {
  const base = stagesOf(synthHttpApi({}));
  const throttled = stagesOf(synthHttpApi({ stage: { throttlingRateLimit: 10, throttlingBurstLimit: 20 } }));
  const changed = stagesOf(synthHttpApi({ stage: { throttlingRateLimit: 30, throttlingBurstLimit: 40 } }));
  const removed = stagesOf(synthHttpApi({ stage: { throttlingRateLimit: undefined, throttlingBurstLimit: undefined } }));

  assert.equal(base.length, 1, `expected exactly one stage, got ${JSON.stringify(asStageShape(base))}`);
  for (const [name, stages] of [["throttled", throttled], ["changed", changed], ["removed", removed]]) {
    assert.equal(
      stages.length,
      1,
      `the ${name} stack must keep exactly one stage, got ${JSON.stringify(asStageShape(stages))}`,
    );
    assert.equal(
      stages[0].logicalId,
      base[0].logicalId,
      `the ${name} stack moved the stage to a new logical id, which replaces the $default stage`,
    );
    assert.equal(stages[0].properties.StageName, "$default", `the ${name} stack's stage is not the $default stage`);
  }

  assert.equal(base[0].properties.DefaultRouteSettings, undefined, "a stack without a throttle carries no throttle");
  assert.deepEqual(
    throttled[0].properties.DefaultRouteSettings,
    { ThrottlingRateLimit: 10, ThrottlingBurstLimit: 20 },
    "the applied throttle is not on the stage's DefaultRouteSettings",
  );
  assert.deepEqual(
    changed[0].properties.DefaultRouteSettings,
    { ThrottlingRateLimit: 30, ThrottlingBurstLimit: 40 },
    "changing the throttle did not update the stage in place",
  );
  assert.equal(
    removed[0].properties.DefaultRouteSettings,
    undefined,
    "removing the throttle left DefaultRouteSettings behind",
  );
});

test("AppTheoryHttpApi applies a stage throttle in place on a named stage", () => {
  const base = stagesOf(synthHttpApi({ stage: { stageName: "live" } }));
  const throttled = stagesOf(synthHttpApi({ stage: { stageName: "live", throttlingRateLimit: 5, throttlingBurstLimit: 10 } }));

  assert.equal(base.length, 1, "a named stage must synthesize one stage");
  assert.equal(throttled.length, 1, "a throttled named stage must synthesize one stage");
  assert.equal(base[0].logicalId, throttled[0].logicalId, "the named stage moved to a new logical id");
  assert.equal(throttled[0].properties.StageName, "live");
  assert.deepEqual(throttled[0].properties.DefaultRouteSettings, {
    ThrottlingRateLimit: 5,
    ThrottlingBurstLimit: 10,
  });
});

test("AppTheoryHttpApi refuses a stage throttle that API Gateway would reject", () => {
  const cases = [
    { stage: { throttlingRateLimit: 0 }, error: /stage\.throttlingRateLimit must be a positive finite number/ },
    { stage: { throttlingRateLimit: -1 }, error: /stage\.throttlingRateLimit must be a positive finite number/ },
    { stage: { throttlingBurstLimit: 0 }, error: /stage\.throttlingBurstLimit must be a positive finite number/ },
    { stage: { throttlingBurstLimit: Number.NaN }, error: /stage\.throttlingBurstLimit must be a positive finite number/ },
  ];
  for (const { stage, error } of cases) {
    assert.throws(() => synthHttpApi({ stage }), error, `expected ${JSON.stringify(stage)} to be refused`);
  }
});

function synthIngestionEndpoint(props) {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "Stack", { env: { account: "123456789012", region: "us-east-1" } });
  new apptheory.AppTheoryHttpIngestionEndpoint(stack, "Endpoint", {
    handler: handlerFor(stack, "Handler"),
    authorizer: handlerFor(stack, "AuthorizerFn"),
    ...props,
  });
  return app.synth().getStackByName("Stack").template;
}

test("AppTheoryHttpIngestionEndpoint applies a $default stage throttle without replacing the stage", () => {
  const base = stagesOf(synthIngestionEndpoint({}));
  const throttled = stagesOf(synthIngestionEndpoint({ stage: { throttlingRateLimit: 50, throttlingBurstLimit: 100 } }));
  const changed = stagesOf(synthIngestionEndpoint({ stage: { throttlingRateLimit: 75 } }));

  assert.equal(base.length, 1, "the ingestion endpoint must synthesize one stage");
  for (const [name, stages] of [["throttled", throttled], ["changed", changed]]) {
    assert.equal(stages.length, 1, `the ${name} ingestion endpoint must synthesize one stage`);
    assert.equal(stages[0].logicalId, base[0].logicalId, `the ${name} ingestion endpoint replaced its stage`);
    assert.equal(stages[0].properties.StageName, "$default");
  }
  assert.equal(base[0].properties.DefaultRouteSettings, undefined);
  assert.deepEqual(throttled[0].properties.DefaultRouteSettings, {
    ThrottlingRateLimit: 50,
    ThrottlingBurstLimit: 100,
  });
  assert.deepEqual(changed[0].properties.DefaultRouteSettings, { ThrottlingRateLimit: 75 });
});

function synthMicrovmController(stage) {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "Stack", { env: { account: "123456789012", region: "us-east-1" } });
  const connector = apptheory.AppTheoryMicrovmNetworkConnector.internetEgress(stack, "EgressConnector");
  const image = new apptheory.AppTheoryMicrovmImage(stack, "Image", {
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
        suspendTimeoutInSeconds: 30,
        terminate: apptheory.AppTheoryMicrovmHookMode.ENABLED,
        terminateTimeoutInSeconds: 30,
      },
    },
    logging: {
      cloudWatch: {
        logGroup: "/aws/lambda/microvm/apptheory",
        logStream: "image-build",
      },
    },
    resources: [{ minimumMemoryInMiB: 2048 }],
  });
  new apptheory.AppTheoryMicrovmController(stack, "Controller", {
    controller: {
      runtime: lambda.Runtime.NODEJS_24_X,
      handler: "index.handler",
      code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
    },
    authorizer: handlerFor(stack, "AuthorizerFn"),
    microvmImage: image,
    ingressNetworkConnectors: [apptheory.AppTheoryMicrovmNetworkConnector.allIngress(stack, "IngressConnector")],
    egressNetworkConnectors: [connector],
    shellIngressNetworkConnector: apptheory.AppTheoryMicrovmNetworkConnector.shellIngress(stack, "ShellIngress"),
    executionRole: new iam.Role(stack, "ExecutionRole", {
      assumedBy: new iam.ServicePrincipal("lambda.amazonaws.com"),
    }),
    apiName: "apptheory-microvm-controller",
    ...(stage === undefined ? {} : { stage }),
  });
  return app.synth().getStackByName("Stack").template;
}

test("AppTheoryMicrovmController applies a $default stage throttle without replacing the stage", () => {
  const base = stagesOf(synthMicrovmController(undefined));
  const throttled = stagesOf(synthMicrovmController({ throttlingRateLimit: 10, throttlingBurstLimit: 20 }));

  const baseDefault = base.filter((stage) => stage.properties.StageName === "$default");
  const throttledDefault = throttled.filter((stage) => stage.properties.StageName === "$default");
  assert.equal(baseDefault.length, 1, "the controller must synthesize one $default stage");
  assert.equal(throttledDefault.length, 1, "the throttled controller must synthesize one $default stage");
  assert.equal(
    throttledDefault[0].logicalId,
    baseDefault[0].logicalId,
    "the controller replaced its $default stage instead of throttling it in place",
  );
  assert.deepEqual(throttledDefault[0].properties.DefaultRouteSettings, {
    ThrottlingRateLimit: 10,
    ThrottlingBurstLimit: 20,
  });
});
