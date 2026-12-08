// Residual rows 76 and 58, held against the synthesized examples/cdk/lambda-role
// stack.
//
// Row 76 — the custom Lambda's role reads a Secrets Manager secret this stack
// encrypts with its own customer managed key, and the role had no kms:Decrypt at
// all, so the example's documented read fails at run time with
// AccessDeniedException on the key. The fix grants exactly `kms:Decrypt` on
// exactly that CMK's ARN: no `kms:*`, no wildcard resource, and not the
// environment key the role does not read.
//
// Row 58 — the REST REQUEST authorizer caches its policy for 60 seconds on
// `X-Tenant` + `scope` while it decides on the `Authorization` header, so two
// callers presenting different credentials but the same tenant and scope shared
// one cached decision. The fix puts the credential into the cache key: the
// identity source API Gateway derives the key from now names the Authorization
// header, and the authorizer stores a digest of it (never the raw credential).
//
// Both are asserted against the real stack, synthesized through the example's
// own ts-node exactly as `cdk synth` does, so the fixture cannot drift from the
// assertion.
const assert = require("node:assert/strict");
const path = require("node:path");
const test = require("node:test");

const EXAMPLE = path.resolve(__dirname, "..", "..", "examples", "cdk", "lambda-role");
const STACK_NAME = "LambdaRoleExample";
const EXAMPLE_NODE_MODULES = path.join(EXAMPLE, "node_modules");

// The example's own toolchain: aws-cdk-lib, constructs and ts-node are its
// dependencies, resolved from its node_modules, not the cdk package's.
require(path.join(EXAMPLE_NODE_MODULES, "ts-node")).register({
  project: path.join(EXAMPLE, "tsconfig.json"),
  transpileOnly: true,
});

let cached;
function synthesize() {
  if (cached) return cached;
  const cdk = require(path.join(EXAMPLE_NODE_MODULES, "aws-cdk-lib"));
  const { LambdaRoleStack } = require(path.join(EXAMPLE, "lib", "lambda-role-stack.ts"));
  const app = new cdk.App();
  new LambdaRoleStack(app, STACK_NAME);
  const assembly = app.synth();
  const stack = assembly.getStackByName(STACK_NAME);
  cached = { template: stack.template, stack };
  return cached;
}

function resourcesOfType(template, type) {
  return Object.entries(template.Resources ?? {}).filter(([, resource]) => resource.Type === type);
}

function renderResource(value) {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(renderResource).join("");
  if (value && Array.isArray(value["Fn::Join"])) return renderResource(value["Fn::Join"][1]);
  if (value && value.Ref === "AWS::Partition") return "aws";
  if (value && value["Fn::GetAtt"]) return `${value["Fn::GetAtt"][0]}.${value["Fn::GetAtt"][1]}`;
  return JSON.stringify(value);
}

function policyStatements(template) {
  const statements = [];
  for (const [id, resource] of resourcesOfType(template, "AWS::IAM::Policy")) {
    for (const statement of resource.Properties?.PolicyDocument?.Statement ?? []) {
      statements.push({ id, roles: resource.Properties?.Roles ?? [], statement });
    }
  }
  return statements;
}

function actionsOf(statement) {
  return Array.isArray(statement.Action) ? statement.Action : [statement.Action];
}

function resourcesOf(statement) {
  if (statement.Resource === undefined) return [];
  return Array.isArray(statement.Resource) ? statement.Resource : [statement.Resource];
}

// ---------------------------------------------------------------------------
// Row 76
// ---------------------------------------------------------------------------

test("repro row 76: the role that reads the CMK-encrypted secret can decrypt with that key", () => {
  const { template } = synthesize();

  // The function that reads the secret: the pattern-4 handler, which reads every
  // Secrets Manager secret the stack declares.
  const customFns = resourcesOfType(template, "AWS::Lambda::Function").filter(([, resource]) =>
    String(resource.Properties?.Description ?? "").includes("Secrets Manager"),
  );
  assert.equal(customFns.length, 1, "expected the custom-permissions function");
  const [customFnId, customFn] = customFns[0];
  const roleId = JSON.parse(JSON.stringify(customFn.Properties.Role))["Fn::GetAtt"][0];

  // Every policy statement that reaches that role, and only that role's.
  const statements = policyStatements(template).filter((entry) => {
    const rendered = JSON.stringify(entry.roles);
    return entry.roles.some((role) => JSON.stringify(role).includes(roleId)) || rendered.includes(roleId);
  });
  assert.ok(statements.length > 0, `expected the policies of ${roleId}`);

  // The customer managed key the stack encrypts that secret with.
  const keyIds = resourcesOfType(template, "AWS::KMS::Key").map(([id]) => id);
  assert.equal(keyIds.length, 2, "the example declares two CMKs");
  const dataKeyId = keyIds.find((id) => id.startsWith("DataKey"));
  assert.ok(dataKeyId, `expected the application data key among ${keyIds.join(", ")}`);

  const grants = statements.filter((entry) =>
    actionsOf(entry.statement).some((action) => String(action).startsWith("kms:")),
  );
  assert.equal(
    grants.length,
    1,
    `expected exactly one KMS statement on ${customFnId}'s role, got ${JSON.stringify(grants.map((entry) => entry.statement))}`,
  );
  const [grant] = grants;
  assert.deepEqual(actionsOf(grant.statement), ["kms:Decrypt"], "the grant must be exactly kms:Decrypt");
  assert.equal(grant.statement.Effect, "Allow");
  const resources = resourcesOf(grant.statement);
  assert.equal(resources.length, 1, "the grant must name exactly one key");
  assert.equal(
    renderResource(resources[0]),
    `${dataKeyId}.Arn`,
    "the grant must name the CMK's ARN, not the environment key and not a wildcard",
  );
  assert.equal(
    JSON.stringify(grant.statement).includes("*"),
    false,
    "no wildcard may appear in the KMS grant",
  );

  // No widening anywhere in an identity policy: no statement this stack grants a
  // role reaches `kms:*` (the key's own resource policy keeps the account
  // principal it needs, which is not an identity grant).
  const identityActions = policyStatements(template).flatMap((entry) => actionsOf(entry.statement));
  assert.equal(identityActions.includes("kms:*"), false);
});

test("control row 76: the other roles keep the KMS grants they already had", () => {
  const { template } = synthesize();
  const all = policyStatements(template);
  const kmsStatements = all.filter((entry) =>
    actionsOf(entry.statement).some((action) => String(action).startsWith("kms:")),
  );

  // The encrypted-environment role's two statements are untouched by the fix:
  // decrypt on its own environment key, and the application key set it already
  // carried.
  const bySid = new Map(kmsStatements.map((entry) => [entry.statement.Sid, entry.statement]));
  assert.deepEqual(bySid.get("AllowEnvironmentDecryption"), {
    Action: "kms:Decrypt",
    Effect: "Allow",
    Resource: { "Fn::GetAtt": ["EnvKey3176B034", "Arn"] },
    Sid: "AllowEnvironmentDecryption",
  });
  const applicationKey = kmsStatements.find((entry) =>
    actionsOf(entry.statement).includes("kms:GenerateDataKey*"),
  );
  assert.ok(applicationKey, "the encrypted-environment role keeps its application-key statement");
  assert.deepEqual(actionsOf(applicationKey.statement), [
    "kms:Decrypt",
    "kms:Encrypt",
    "kms:ReEncrypt*",
    "kms:GenerateDataKey*",
  ]);

  // The secret read keeps the resource the example documents.
  const secrets = all.filter((entry) => actionsOf(entry.statement).includes("secretsmanager:GetSecretValue"));
  assert.equal(secrets.length, 1, "the example keeps exactly one secret-read statement");
  assert.match(JSON.stringify(secrets[0].statement), /secret:app/, "the secret read keeps its resource");
});

// ---------------------------------------------------------------------------
// Row 58
// ---------------------------------------------------------------------------

function requestAuthorizer(template) {
  const authorizers = resourcesOfType(template, "AWS::ApiGateway::Authorizer");
  const request = authorizers.find(([, resource]) => resource.Properties?.Type === "REQUEST");
  assert.ok(request, "expected the REST REQUEST authorizer");
  return request[1];
}

/**
 * The identity-source expressions API Gateway builds the cache key from.
 *
 * `AWS::ApiGateway::Authorizer.IdentitySource` is a comma-separated list of
 * `method.request.*`, `stageVariables.*` or `context.*` expressions; API Gateway
 * derives the cached-decision key from exactly those values. Reading the list
 * back out of the synthesized template is what makes the cache-key claims below
 * a property of the deployment rather than of this test.
 */
function identitySources(authorizer) {
  return String(authorizer.Properties?.IdentitySource ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function evaluateIdentitySource(expression, request) {
  const headerMatch = /^method\.request\.header\.(.+)$/.exec(expression);
  if (headerMatch) {
    const wanted = headerMatch[1].toLowerCase();
    for (const [name, value] of Object.entries(request.headers ?? {})) {
      if (name.toLowerCase() === wanted) return String(value);
    }
    return undefined;
  }
  const queryMatch = /^method\.request\.querystring\.(.+)$/.exec(expression);
  if (queryMatch) return request.query?.[queryMatch[1]];
  throw new Error(`unsupported identity source expression ${expression}`);
}

function cacheKey(expressions, request) {
  return JSON.stringify(expressions.map((expression) => evaluateIdentitySource(expression, request)));
}

/** The compiled authorizer the stack ships as its asset. */
function compiledAuthorizerHandler() {
  synthesize();
  const assetDir = path.join(EXAMPLE, ".cdk-asset-stage", "handler-asset");
  const compiled = require(path.join(assetDir, "policy-authorizer.js"));
  assert.equal(typeof compiled.handler, "function", "expected the compiled authorizer handler");
  return compiled.handler;
}

function requestEvent(headers, query) {
  return {
    type: "REQUEST",
    methodArn: "arn:aws:execute-api:us-east-1:998115851393:api/prod/GET/request",
    headers,
    queryStringParameters: query,
  };
}

test("repro row 58: different Authorization values cannot share a cached decision", () => {
  const { template } = synthesize();
  const expressions = identitySources(requestAuthorizer(template));

  // The finding: the key named the tenant and the scope and nothing about the
  // credential the authorizer decides on.
  assert.equal(
    expressions.includes("method.request.header.Authorization"),
    true,
    `the cache key must name the Authorization header, got ${JSON.stringify(expressions)}`,
  );
  assert.deepEqual(expressions, [
    "method.request.header.Authorization",
    "method.request.header.X-Tenant",
    "method.request.querystring.scope",
  ]);

  // Driving the real policy function through a cache keyed exactly as API
  // Gateway keys it: two credentials, one tenant and scope, two decisions.
  const handler = compiledAuthorizerHandler();
  const cache = new Map();
  const decide = async (request) => {
    const key = cacheKey(expressions, request);
    if (cache.has(key)) return { ...cache.get(key), cached: true };
    const policy = await handler(requestEvent(request.headers, request.query));
    cache.set(key, policy);
    return { ...policy, cached: false };
  };

  return decide({ headers: { Authorization: "deny", "X-Tenant": "t-1" }, query: { scope: "read" } }).then(
    async (denied) => {
      assert.equal(denied.policyDocument.Statement[0].Effect, "Deny");
      assert.equal(denied.cached, false);
      const allowed = await decide({
        headers: { Authorization: "allow", "X-Tenant": "t-1" },
        query: { scope: "read" },
      });
      assert.equal(
        allowed.cached,
        false,
        "a different credential must not be served the cached decision of another one",
      );
      assert.equal(
        allowed.policyDocument.Statement[0].Effect,
        "Allow",
        "the second credential reaches the authorizer and is decided on its own",
      );
    },
  );
});

test("control row 58: identical Authorization values still reuse the cached decision", () => {
  const { template } = synthesize();
  const expressions = identitySources(requestAuthorizer(template));
  const handler = compiledAuthorizerHandler();
  const cache = new Map();
  const decide = async (request) => {
    const key = cacheKey(expressions, request);
    if (cache.has(key)) return { ...cache.get(key), cached: true };
    const policy = await handler(requestEvent(request.headers, request.query));
    cache.set(key, policy);
    return { ...policy, cached: false };
  };

  const request = { headers: { Authorization: "allow", "X-Tenant": "t-1" }, query: { scope: "read" } };
  return decide(request).then(async (first) => {
    assert.equal(first.cached, false);
    const second = await decide({
      headers: { Authorization: "allow", "X-Tenant": "t-1" },
      query: { scope: "read" },
    });
    assert.equal(second.cached, true, "an identical request must be served the cached decision");
    assert.equal(
      second.context.invocation,
      first.context.invocation,
      "the reused decision must not re-invoke the authorizer",
    );
    assert.deepEqual(second.context, first.context, "a reused decision carries the same context");

    // A different tenant or scope still separates decisions: the credential is an
    // addition to the key, not a replacement for it.
    const otherTenant = await decide({
      headers: { Authorization: "allow", "X-Tenant": "t-2" },
      query: { scope: "read" },
    });
    assert.equal(otherTenant.cached, false);
  });
});

test("control row 58: the authorizer stores a digest, never the raw credential", () => {
  const handler = compiledAuthorizerHandler();
  return handler(
    requestEvent({ Authorization: "allow", "X-Tenant": "t-1" }, { scope: "read" }),
  ).then(async (allow) => {
    const digest = allow.context.authorization_id;
    assert.match(String(digest), /^[0-9a-f]{64}$/, `expected a hashed credential id, got ${digest}`);
    assert.equal(
      JSON.stringify(allow.context).includes("allow"),
      false,
      "the raw credential must never be stored in the authorizer context",
    );

    const deny = await handler(requestEvent({ Authorization: "deny", "X-Tenant": "t-1" }, { scope: "read" }));
    assert.notEqual(
      deny.context.authorization_id,
      digest,
      "two credentials must hash to different ids, so a stored id names one credential",
    );

    const again = await handler(requestEvent({ Authorization: "allow", "X-Tenant": "t-1" }, { scope: "read" }));
    assert.equal(again.context.authorization_id, digest, "the same credential must hash to the same id");
  });
});
