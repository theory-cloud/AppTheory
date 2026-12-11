// Residual row 48: AppTheoryRemoteMcpServer created its transport methods with
// AuthorizationType.NONE when no authorizer was passed.
//
// API Gateway's default is open, so an adopter who forgot `authorizer` got an
// unauthenticated MCP transport with no signal at synthesis. The construct now
// fails closed: an authorizer, or the explicit named public choice, is required.
//
// Controls: the explicit public choice must still synthesize NONE (an adopter
// who means it is not blocked), and a real authorizer must still wire exactly as
// before (AuthorizationType.CUSTOM plus the authorizer id on every method).
const assert = require("node:assert/strict");
const test = require("node:test");

const cdk = require("aws-cdk-lib");
const apigw = require("aws-cdk-lib/aws-apigateway");
const assertions = require("aws-cdk-lib/assertions");
const lambda = require("aws-cdk-lib/aws-lambda");

const apptheory = require("../lib");

function handler(stack) {
  return new lambda.Function(stack, "McpHandler", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200 });"),
  });
}

function tokenAuthorizer(stack) {
  const fn = new lambda.Function(stack, "AuthorizerFn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({ principalId: 'x', policyDocument: {} });"),
  });
  return new apigw.TokenAuthorizer(stack, "Authorizer", {
    handler: fn,
    identitySource: "method.request.header.Authorization",
  });
}

function methods(template) {
  return Object.entries(template.Resources ?? {})
    .filter(([, resource]) => resource.Type === "AWS::ApiGateway::Method")
    .map(([id, resource]) => ({ id, properties: resource.Properties ?? {} }));
}

test("repro row 48: the construct refuses to synthesize an unauthenticated MCP transport", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "Stack", { env: { account: "998115851393", region: "us-east-1" } });
  const mcpHandler = handler(stack);

  assert.throws(
    () => {
      new apptheory.AppTheoryRemoteMcpServer(stack, "RemoteMcp", { handler: mcpHandler });
      app.synth();
    },
    (error) => {
      // The message has to name the construct, the reason and both remedies, or
      // an adopter cannot act on it.
      assert.match(error.message, /AppTheoryRemoteMcpServer/);
      assert.match(error.message, /unauthenticated/i);
      assert.match(error.message, /authorizer/);
      assert.match(error.message, /publicTransport: true/);
      return true;
    },
    "an authorizer or the explicit public choice must be required",
  );
});

test("repro row 48: the explicit public choice refuses a contradiction", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "Stack", { env: { account: "998115851393", region: "us-east-1" } });
  const mcpHandler = handler(stack);
  const authorizer = tokenAuthorizer(stack);

  assert.throws(
    () => {
      new apptheory.AppTheoryRemoteMcpServer(stack, "RemoteMcp", {
        handler: mcpHandler,
        authorizer,
        publicTransport: true,
      });
      app.synth();
    },
    /authorizer and publicTransport: true are mutually exclusive/,
    "declaring the transport public while passing an authorizer must not synthesize",
  );
});

test("control row 48: the explicit public choice still synthesizes NONE", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "Stack", { env: { account: "998115851393", region: "us-east-1" } });
  const mcpHandler = handler(stack);

  new apptheory.AppTheoryRemoteMcpServer(stack, "RemoteMcp", {
    handler: mcpHandler,
    publicTransport: true,
  });
  const template = assertions.Template.fromStack(stack).toJSON();
  const synthesized = methods(template);
  assert.ok(synthesized.length >= 3, "expected the transport methods");
  for (const method of synthesized) {
    assert.equal(method.properties.AuthorizationType, "NONE", `${method.id} must stay explicitly public`);
    assert.equal(method.properties.AuthorizerId, undefined, `${method.id} must carry no authorizer`);
  }
});

test("control row 48: a real authorizer still wires as before", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "Stack", { env: { account: "998115851393", region: "us-east-1" } });
  const mcpHandler = handler(stack);
  const authorizer = tokenAuthorizer(stack);

  const mcp = new apptheory.AppTheoryRemoteMcpServer(stack, "RemoteMcp", {
    handler: mcpHandler,
    authorizer,
  });
  const template = assertions.Template.fromStack(stack).toJSON();
  const synthesized = methods(template);
  assert.ok(synthesized.length >= 3, "expected the transport methods");
  for (const method of synthesized) {
    assert.equal(method.properties.AuthorizationType, "CUSTOM", `${method.id} must carry the authorizer`);
    assert.ok(method.properties.AuthorizerId, `${method.id} must name the authorizer resource`);
  }
  assert.ok(mcp.endpoint.endsWith("/mcp"), "the construct's public endpoint is unchanged");
});
