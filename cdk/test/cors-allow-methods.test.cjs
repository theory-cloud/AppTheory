const assert = require("node:assert/strict");
const test = require("node:test");

const cdk = require("aws-cdk-lib");
const assertions = require("aws-cdk-lib/assertions");
const lambda = require("aws-cdk-lib/aws-lambda");

const apptheory = require("../lib");

function handler(stack) {
  return new lambda.Function(stack, "Handler", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({});"),
  });
}

function resourcesOfType(template, type) {
  return Object.values(template.Resources ?? {}).filter((resource) => resource.Type === type);
}

/** The OPTIONS mock integration's Access-Control-Allow-Methods header value. */
function restAllowMethods(template) {
  const methods = resourcesOfType(template, "AWS::ApiGateway::Method").filter(
    (resource) => resource.Properties?.HttpMethod === "OPTIONS",
  );
  assert.equal(methods.length, 1, "expected exactly one OPTIONS preflight method");
  const response = methods[0].Properties.Integration.IntegrationResponses[0];
  return response.ResponseParameters["method.response.header.Access-Control-Allow-Methods"];
}

test("AppTheoryHttpApi answers preflight with exactly the declared CORS method set", () => {
  {
    const app = new cdk.App();
    const stack = new cdk.Stack(app, "CorsDefaultStack");
    new apptheory.AppTheoryHttpApi(stack, "HttpApi", {
      handler: handler(stack),
      cors: true,
    });
    const [api] = resourcesOfType(assertions.Template.fromStack(stack).toJSON(), "AWS::ApiGatewayV2::Api");
    assert.deepEqual(api.Properties.CorsConfiguration.AllowMethods, [
      "GET",
      "POST",
      "PUT",
      "DELETE",
      "PATCH",
      "HEAD",
      "OPTIONS",
    ]);
  }

  {
    // The declared set is normalized (trimmed, upper-cased, de-duplicated) and is
    // never the browser's requested method: the runtime's AllowMethods rule.
    const app = new cdk.App();
    const stack = new cdk.Stack(app, "CorsDeclaredStack");
    new apptheory.AppTheoryHttpApi(stack, "HttpApi", {
      handler: handler(stack),
      cors: { allowOrigins: ["https://app.example.com"], allowMethods: ["get", " Post ", "GET"] },
    });
    const [api] = resourcesOfType(assertions.Template.fromStack(stack).toJSON(), "AWS::ApiGatewayV2::Api");
    assert.deepEqual(api.Properties.CorsConfiguration.AllowMethods, ["GET", "POST"]);
  }
});

test("AppTheoryHttpApi refuses an explicitly empty CORS allowMethods set at synthesis", () => {
  for (const allowMethods of [[], [" ", ""]]) {
    const app = new cdk.App();
    const stack = new cdk.Stack(app, "CorsEmptyStack");
    assert.throws(
      () =>
        new apptheory.AppTheoryHttpApi(stack, "HttpApi", {
          handler: handler(stack),
          cors: { allowMethods },
        }),
      /AppTheoryHttpApi cors\.allowMethods must declare at least one HTTP method/,
    );
  }
});

test("AppTheoryRestApiRouter answers preflight with exactly the declared CORS method set", () => {
  {
    const app = new cdk.App();
    const stack = new cdk.Stack(app, "RestCorsDefaultStack");
    const router = new apptheory.AppTheoryRestApiRouter(stack, "Router", {
      apiName: "apptheory-cors-default",
      cors: true,
    });
    router.addLambdaIntegration("/{proxy+}", ["ANY"], handler(stack));
    assert.equal(
      restAllowMethods(assertions.Template.fromStack(stack).toJSON()),
      "'GET,POST,PUT,DELETE,OPTIONS,PATCH,HEAD'",
    );
  }

  {
    const app = new cdk.App();
    const stack = new cdk.Stack(app, "RestCorsDeclaredStack");
    const router = new apptheory.AppTheoryRestApiRouter(stack, "Router", {
      apiName: "apptheory-cors-declared",
      cors: { allowOrigins: ["https://app.example.com"], allowMethods: ["get", " post ", "GET"] },
    });
    router.addLambdaIntegration("/{proxy+}", ["ANY"], handler(stack));
    assert.equal(restAllowMethods(assertions.Template.fromStack(stack).toJSON()), "'GET,POST'");
  }
});

test("AppTheoryRestApiRouter refuses an explicitly empty CORS allowMethods set at synthesis", () => {
  for (const allowMethods of [[], ["  "]]) {
    const app = new cdk.App();
    const stack = new cdk.Stack(app, "RestCorsEmptyStack");
    assert.throws(
      () => {
        const router = new apptheory.AppTheoryRestApiRouter(stack, "Router", {
          apiName: "apptheory-cors-empty",
          cors: { allowMethods },
        });
        router.addLambdaIntegration("/{proxy+}", ["ANY"], handler(stack));
        assertions.Template.fromStack(stack);
      },
      /AppTheoryRestApiRouter cors\.allowMethods must declare at least one HTTP method/,
    );
  }
});
