#!/usr/bin/env node
// Focused construct assertions for the CDK examples that were never synthesized
// in CI. scripts/verify-cdk-synth.sh hashes every template; a hash alone would
// also accept a template that lost the feature the example exists to show, so
// each of these stacks is checked for the resources and properties its README
// promises. Templates are read from the synthesis output, never from a mock.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const [stackName, templatePath] = process.argv.slice(2);
if (!stackName || !templatePath) {
  console.error("usage: verify-cdk-example-assertions.mjs <stack-name> <template.json>");
  process.exit(2);
}

const template = JSON.parse(readFileSync(templatePath, "utf8"));
const resources = template.Resources ?? {};
const entries = Object.entries(resources);

function byType(type) {
  return entries.filter(([, resource]) => resource.Type === type);
}

function byId(id) {
  const resource = resources[id];
  assert.ok(resource, `missing resource ${id}`);
  return resource;
}

function props(id) {
  return byId(id).Properties ?? {};
}

// CloudFormation encodes generated ARNs/names as Fn::Join; flattening the
// static parts makes an assertion readable without evaluating the template.
function flat(value) {
  if (typeof value === "string") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(flat).join("");
  }
  if (value && typeof value === "object") {
    if (Array.isArray(value["Fn::Join"])) {
      return flat(value["Fn::Join"][1]);
    }
    return Object.values(value).map(flat).join("");
  }
  return "";
}

function statementsOf(type) {
  return byType(type).flatMap(([, resource]) => {
    const document = resource.Properties?.PolicyDocument ?? resource.Properties;
    const statements = document?.Statement ?? [];
    return Array.isArray(statements) ? statements : [statements];
  });
}

function actionsOf(statements) {
  return statements.flatMap((statement) =>
    Array.isArray(statement.Action) ? statement.Action : [statement.Action],
  );
}

function assertHasAction(statements, action) {
  assert.ok(actionsOf(statements).includes(action), `expected an IAM statement allowing ${action}`);
}

function assertHasActionPrefix(statements, prefix) {
  assert.ok(
    actionsOf(statements).some((action) => String(action).startsWith(prefix)),
    `expected an IAM statement allowing ${prefix}*`,
  );
}

// A revision the endpoint may still route weight to must survive the update that supersedes it.
// CloudFormation deletes a replaced resource unless the template retains it, and deleting a
// revision that carries weight fails (the lab measured the retry loop and the unmanaged revision
// that followed). Every revision here therefore has to say so in the template itself.
function assertRevisionsAreRetained() {
  const revisions = byType("AWS::Lambda::WebFunctionRevision");
  assert.ok(revisions.length > 0, "expected at least one Web Function revision");
  for (const [id, revision] of revisions) {
    assert.equal(revision.UpdateReplacePolicy, "Retain", `${id} must retain the revision it supersedes`);
    assert.equal(revision.DeletionPolicy, "Retain", `${id} must not delete the revision out from under the endpoint`);
  }
}

const assertions = {
  AppTheoryWebFunctionExample() {
    // The example exists to show both sides of the endpoint authorization decision over one
    // application, so the template must carry two complete compositions and both auth types.
    const webFunctions = byType("AWS::Lambda::WebFunction");
    assert.equal(webFunctions.length, 2, "expected two Web Functions");
    assert.equal(byType("AWS::Lambda::WebFunctionRevision").length, 2, "expected one revision each");
    const endpoints = byType("AWS::Lambda::WebFunctionEndpoint");
    assert.equal(endpoints.length, 2, "expected one endpoint each");

    const authTypes = endpoints.map(([, endpoint]) => endpoint.Properties.AuthType).sort();
    assert.deepEqual(authTypes, ["ApplicationManaged", "IamAuth"]);

    const endpointNames = endpoints.map(([, endpoint]) => endpoint.Properties.EndpointName).sort();
    assert.deepEqual(endpointNames, ["private", "public"]);

    for (const [id, endpoint] of endpoints) {
      const weights = endpoint.Properties.RevisionWeights;
      assert.equal(weights.length, 1, `${id} must send its traffic to one revision`);
      assert.equal(weights[0].Weight, 100);
    }

    // An IamAuth endpoint is only reachable by a signed request, so the example must not lose
    // the safe default by drifting both endpoints to ApplicationManaged.
    const privateEndpoint = endpoints.find(([, endpoint]) => endpoint.Properties.EndpointName === "private");
    assert.equal(privateEndpoint[1].Properties.AuthType, "IamAuth");

    for (const [id, revision] of byType("AWS::Lambda::WebFunctionRevision")) {
      assert.equal(revision.Properties.BuildConfig.RuntimeConfig.Runtime, "nodejs24.x", `${id} runtime`);
      // The application reads AWS_LAMBDA_HTTP_ENDPOINT for its listen address; the example sets
      // only the entry file, which is what the L2 encodes for Node.js runtimes.
      const environment = revision.Properties.ServiceConfig.EnvironmentVariables;
      assert.equal(environment.AWS_LAMBDA_NODEJS_ENTRYPOINT, "server.mjs", `${id} entry point`);
      assert.equal(
        Object.hasOwn(environment, "AWS_LAMBDA_HTTP_ENDPOINT"),
        false,
        `${id} must not set the variable the Lambda service owns`,
      );
    }

    // A weighted rollout or a rollback addresses a revision an earlier deploy produced, so the
    // example's revisions must be the kind that survive being superseded.
    assertRevisionsAreRetained();
  },

  AppTheoryWebFunctionPythonExample() {
    // The example exists to show both interfaces a Python Web Function can serve, over one
    // application: two complete compositions, two python3.15 revisions, and the entry point each
    // one declares instead of an environment variable an operator could override.
    assert.equal(byType("AWS::Lambda::WebFunction").length, 2, "expected two Web Functions");
    assert.equal(byType("AWS::Lambda::WebFunctionRevision").length, 2, "expected one revision each");
    const endpoints = byType("AWS::Lambda::WebFunctionEndpoint");
    assert.equal(endpoints.length, 2, "expected one endpoint each");

    const authTypes = endpoints.map(([, endpoint]) => endpoint.Properties.AuthType).sort();
    assert.deepEqual(authTypes, ["IamAuth", "IamAuth"], "both endpoints must keep the safe default");
    const endpointNames = endpoints.map(([, endpoint]) => endpoint.Properties.EndpointName).sort();
    assert.deepEqual(endpointNames, ["asgi", "wsgi"]);
    for (const [id, endpoint] of endpoints) {
      const weights = endpoint.Properties.RevisionWeights;
      assert.equal(weights.length, 1, `${id} must send its traffic to one revision`);
      assert.equal(weights[0].Weight, 100);
    }

    const entryPoints = [];
    for (const [id, revision] of byType("AWS::Lambda::WebFunctionRevision")) {
      assert.equal(
        revision.Properties.BuildConfig.RuntimeConfig.Runtime,
        "python3.15",
        `${id} must run the Python Web Function runtime`,
      );
      const environment = revision.Properties.ServiceConfig.EnvironmentVariables;
      entryPoints.push(environment.AWS_LAMBDA_PYTHON_ENTRYPOINT);
      // A Python application never learns where to listen, so the variable the Node.js side reads
      // must not appear here.
      assert.equal(
        Object.hasOwn(environment, "AWS_LAMBDA_HTTP_ENDPOINT"),
        false,
        `${id} must not set the variable only a Node.js application reads`,
      );
    }
    assert.deepEqual(entryPoints.sort(), ["asgi:main:app", "wsgi:main_wsgi:application"]);

    // Same reason as the Node.js example: a Python revision can be a split or rollback target too.
    assertRevisionsAreRetained();
  },

  AppTheoryCodeBuildJobRunnerExample() {
    const projects = byType("AWS::CodeBuild::Project");
    assert.equal(projects.length, 1, "expected one CodeBuild project");
    const project = projects[0][1].Properties;
    const names = project.Environment.EnvironmentVariables.map((entry) => entry.Name);
    for (const name of ["APPTHEORY_JOBS_TABLE_NAME", "INGEST_BUCKET", "SECRET_ARN"]) {
      assert.ok(names.includes(name), `project is missing environment variable ${name}`);
    }

    const rules = byType("AWS::Events::Rule");
    assert.equal(rules.length, 1, "expected one state-change rule");
    const rule = rules[0][1].Properties;
    assert.equal(rule.Name, "import-job-runner-state-changes");
    assert.deepEqual(rule.EventPattern.source, ["aws.codebuild"]);
    assert.deepEqual(rule.EventPattern["detail-type"], ["CodeBuild Build State Change"]);
    assert.equal(flat(rule.EventPattern.detail["project-name"]), flat({ Ref: projects[0][0] }));

    const policies = statementsOf("AWS::IAM::Policy");
    assertHasAction(policies, "dynamodb:GetItem");
    assertHasAction(policies, "dynamodb:PutItem");
    assertHasActionPrefix(policies, "s3:GetObject");
    assertHasAction(policies, "secretsmanager:GetSecretValue");
  },

  LambdaRoleExample() {
    const roles = byType("AWS::IAM::Role");
    const roleNames = roles
      .map(([, role]) => role.Properties.RoleName)
      .filter((name) => typeof name === "string" && name.startsWith("apptheory-"));
    assert.deepEqual(roleNames.sort(), [
      "apptheory-basic-lambda-role",
      "apptheory-custom-lambda-role",
      "apptheory-dynamic-lambda-role",
      "apptheory-encrypted-lambda-role",
      "apptheory-tracing-lambda-role",
    ]);

    const functions = byType("AWS::Lambda::Function").filter(
      ([id]) => !id.includes("AutoDeleteObjects"),
    );
    assert.equal(functions.length, 7, "expected seven example functions");
    assert.ok(
      functions.some(([, fn]) => fn.Properties.Handler === "authorizer.handler"),
      "missing the authorizer echo function",
    );
    assert.ok(
      functions.some(([, fn]) => fn.Properties.Handler === "policy-authorizer.handler"),
      "missing the IAM-policy authorizer function",
    );
    // The JWT and Cognito authorizers the runner validates tokens against.
    const jwtAuthorizers = byType("AWS::ApiGatewayV2::Authorizer").filter(
      ([, authorizer]) => authorizer.Properties.AuthorizerType === "JWT",
    );
    assert.equal(jwtAuthorizers.length, 1, "missing the HTTP API JWT authorizer");
    assert.ok(
      jwtAuthorizers[0][1].Properties.JwtConfiguration?.Issuer,
      "the JWT authorizer has no issuer",
    );
    const cognitoAuthorizers = byType("AWS::ApiGateway::Authorizer").filter(
      ([, authorizer]) => authorizer.Properties.Type === "COGNITO_USER_POOLS",
    );
    assert.equal(cognitoAuthorizers.length, 1, "missing the REST Cognito authorizer");
    // The REST TOKEN/REQUEST and HTTP API IAM-policy authorizers R2b serves.
    const tokenAuthorizer = byType("AWS::ApiGateway::Authorizer").find(
      ([, authorizer]) => authorizer.Properties.Type === "TOKEN",
    );
    assert.ok(tokenAuthorizer, "missing the REST TOKEN authorizer");
    assert.equal(tokenAuthorizer[1].Properties.AuthorizerResultTtlInSeconds, 60);
    assert.equal(
      tokenAuthorizer[1].Properties.IdentitySource,
      "method.request.header.Authorization",
    );
    const requestAuthorizer = byType("AWS::ApiGateway::Authorizer").find(
      ([, authorizer]) => authorizer.Properties.Type === "REQUEST",
    );
    assert.ok(requestAuthorizer, "missing the REST REQUEST authorizer");
    // The REQUEST authorizer decides on the Authorization header as well, so
    // the cache key API Gateway derives has to name every input it reads: the
    // credential first, then the tenant and the scope.
    assert.equal(
      requestAuthorizer[1].Properties.IdentitySource,
      "method.request.header.Authorization, method.request.header.X-Tenant, method.request.querystring.scope",
    );
    // Row 76: the function that reads the Secrets Manager secret this stack
    // encrypts with its own customer managed key holds exactly one KMS grant:
    // kms:Decrypt on exactly that key. The reader had no grant at all, so the
    // documented read failed at run time with AccessDeniedException on the key.
    const customFn = functions.find(([, fn]) =>
      String(fn.Properties.Description ?? "").includes("Secrets Manager"),
    );
    assert.ok(customFn, "missing the custom-permissions function");
    const [customFnId, customFnResource] = customFn;
    const customRoleId = customFnResource.Properties.Role["Fn::GetAtt"][0];
    const rolePolicies = byType("AWS::IAM::Policy").filter(([, policy]) =>
      JSON.stringify(policy.Properties.Roles ?? []).includes(customRoleId),
    );
    assert.ok(rolePolicies.length > 0, `expected the policies of ${customRoleId}`);
    const kmsResources = byType("AWS::KMS::Key").map(([id]) => id);
    assert.equal(kmsResources.length, 2, "the example declares two CMKs");
    const dataKeyId = kmsResources.find((id) => id.startsWith("DataKey"));
    assert.ok(dataKeyId, `expected the application data key among ${kmsResources.join(", ")}`);
    const actionsOfStatement = (statement) =>
      Array.isArray(statement.Action) ? statement.Action : [statement.Action];
    const kmsStatements = rolePolicies.flatMap(([, policy]) =>
      (policy.Properties.PolicyDocument?.Statement ?? []).filter((statement) =>
        actionsOfStatement(statement).some((action) => String(action).startsWith("kms:")),
      ),
    );
    assert.equal(
      kmsStatements.length,
      1,
      `expected exactly one KMS statement on ${customFnId}'s role, got ${JSON.stringify(kmsStatements)}`,
    );
    assert.deepEqual(
      actionsOfStatement(kmsStatements[0]),
      ["kms:Decrypt"],
      "the reader's grant must be exactly kms:Decrypt",
    );
    assert.equal(kmsStatements[0].Effect, "Allow");
    const grantedKms = kmsStatements[0].Resource;
    assert.deepEqual(
      grantedKms,
      { "Fn::GetAtt": [dataKeyId, "Arn"] },
      `the grant must name the CMK the secret is encrypted with, got ${JSON.stringify(grantedKms)}`,
    );

    const policyHttpAuthorizers = byType("AWS::ApiGatewayV2::Authorizer").filter(
      ([, authorizer]) => authorizer.Properties.AuthorizerType === "REQUEST",
    );
    assert.equal(policyHttpAuthorizers.length, 1, "missing the HTTP API policy authorizer");
    assert.notEqual(
      policyHttpAuthorizers[0][1].Properties.EnableSimpleResponses,
      true,
      "the HTTP API policy authorizer must not use simple responses",
    );
    const customMethods = byType("AWS::ApiGateway::Method").filter(
      ([, method]) => method.Properties.AuthorizationType === "CUSTOM",
    );
    assert.equal(customMethods.length, 3, "expected three CUSTOM-authorizer methods");
    const scopedMethods = byType("AWS::ApiGateway::Method").filter(
      ([, method]) => method.Properties.AuthorizationType === "COGNITO_USER_POOLS",
    );
    assert.equal(scopedMethods.length, 2, "expected two Cognito-protected methods");
    assert.deepEqual(
      scopedMethods.map(([, method]) => method.Properties.AuthorizationScopes).sort(),
      [["api/admin"], ["aws.cognito.signin.user.admin"]],
    );
    const tracing = functions.filter(([, fn]) => fn.Properties.TracingConfig?.Mode === "Active");
    assert.equal(tracing.length, 3, "expected three X-Ray-traced functions");
    const encrypted = functions.find(([, fn]) => fn.Properties.Handler === "encrypted.handler");
    assert.ok(encrypted, "missing encrypted handler function");
    assert.ok(encrypted[1].Properties.KmsKeyArn, "encrypted function has no KMS key");

    assert.equal(byType("AWS::KMS::Key").length, 2, "expected two KMS keys");
    assert.equal(byType("AWS::KMS::Alias").length, 2, "expected two KMS aliases");

    const policies = statementsOf("AWS::IAM::Policy");
    for (const action of [
      "xray:PutTraceSegments",
      "kms:Decrypt",
      "kms:Encrypt",
      "s3:GetObject",
      "ssm:GetParameter",
      "secretsmanager:GetSecretValue",
    ]) {
      assertHasAction(policies, action);
    }
    const managed = byType("AWS::IAM::Role").flatMap(
      ([, role]) => role.Properties.ManagedPolicyArns ?? [],
    );
    assert.ok(
      managed.some((arn) => flat(arn).includes("AmazonSQSReadOnlyAccess")),
      "missing AmazonSQSReadOnlyAccess managed policy",
    );
  },

  AppTheoryLambdaPackagingExample() {
    const layers = byType("AWS::Lambda::LayerVersion");
    assert.equal(layers.length, 2, "expected the Node and Python layers");
    const layerFunctions = byType("AWS::Lambda::Function").filter(
      ([, fn]) => Array.isArray(fn.Properties.Layers) && fn.Properties.Layers.length === 1,
    );
    assert.equal(layerFunctions.length, 2, "expected two functions that declare a layer");
    const imageFunctions = byType("AWS::Lambda::Function").filter(
      ([, fn]) => fn.Properties.PackageType === "Image",
    );
    assert.equal(imageFunctions.length, 3, "expected three container-image functions");
    const buildArgs = imageFunctions.map(
      ([, fn]) => fn.Metadata?.["aws:asset:docker-build-args"]?.["IMAGE_VALUE"],
    );
    assert.deepEqual(buildArgs.sort(), ["go-image-build", "node-image-build", "python-image-build"]);
    for (const [id, fn] of imageFunctions) {
      assert.ok(fn.Metadata?.["aws:asset:path"], `${id} has no Docker asset path`);
      assert.ok(fn.Metadata?.["aws:asset:dockerfile-path"], `${id} has no Dockerfile`);
      assert.ok(fn.Properties.Code?.ImageUri, `${id} has no ImageUri`);
    }
    const routes = byType("AWS::ApiGatewayV2::Route").map(
      ([, route]) => route.Properties.RouteKey,
    );
    assert.deepEqual(routes.sort(), [
      "GET /image/go",
      "GET /image/node",
      "GET /image/python",
      "GET /layer/node",
      "GET /layer/python",
    ]);
  },

  EdgeGatewayExample() {
    const distributions = byType("AWS::CloudFront::Distribution");
    assert.equal(distributions.length, 2, "expected the edge and geo distributions");
    const configs = distributions.map(([, distribution]) => distribution.Properties.DistributionConfig);
    const edgeConfig = configs.find((config) => config.Comment && config.Comment.startsWith("Edge gateway"));
    const geoConfig = configs.find((config) => config.Comment && config.Comment.startsWith("Geo restricted"));
    assert.ok(edgeConfig, "missing edge distribution");
    assert.ok(geoConfig, "missing geo distribution");

    const versions = byType("AWS::Lambda::Version");
    assert.equal(versions.length, 4, "expected four Lambda@Edge versions");
    const behavior = edgeConfig.DefaultCacheBehavior;
    const associations = behavior.LambdaFunctionAssociations ?? [];
    assert.deepEqual(
      associations.map((association) => association.EventType).sort(),
      ["origin-request", "origin-response", "viewer-request", "viewer-response"],
      "the default behavior must carry all four Lambda@Edge events",
    );
    for (const association of associations) {
      assert.ok(association.LambdaFunctionARN.Ref, "a Lambda@Edge association must reference a version");
      const version = resources[association.LambdaFunctionARN.Ref];
      assert.equal(version.Type, "AWS::Lambda::Version", "the association must name a numbered version");
    }
    for (const eventType of ["viewer-request", "origin-request"]) {
      const association = associations.find((entry) => entry.EventType === eventType);
      assert.equal(association.IncludeBody, true, `${eventType} must include the body`);
    }

    const stores = byType("AWS::CloudFront::KeyValueStore");
    assert.equal(stores.length, 1, "expected one key value store");
    const functions = byType("AWS::CloudFront::Function");
    assert.equal(functions.length, 1, "expected one CloudFront Function");
    assert.equal(functions[0][1].Properties.FunctionConfig.Runtime, "cloudfront-js-2.0");
    const associationsOf = functions[0][1].Properties.FunctionConfig.KeyValueStoreAssociations ?? [];
    assert.equal(associationsOf.length, 1, "the function must be associated with the store");
    const storeRef = associationsOf[0].KeyValueStoreARN ?? {};
    const storeTarget = storeRef.Ref ?? (storeRef["Fn::GetAtt"] ?? [])[0];
    assert.equal(storeTarget, stores[0][0], "the association must name the key value store");

    assert.equal(byType("AWS::CloudFront::PublicKey").length, 1, "expected one FLE public key");
    assert.equal(byType("AWS::CloudFront::FieldLevelEncryptionProfile").length, 1);
    assert.equal(byType("AWS::CloudFront::FieldLevelEncryptionConfig").length, 1);
    const apiBehavior = edgeConfig.CacheBehaviors.find((entry) => entry.PathPattern === "/api/*");
    assert.ok(apiBehavior, "missing the /api/* behavior");
    assert.ok(apiBehavior.FieldLevelEncryptionId, "the /api/* behavior must link the FLE configuration");
    assert.equal(apiBehavior.ViewerProtocolPolicy, "redirect-to-https");
    assert.deepEqual(
      [...apiBehavior.AllowedMethods].sort(),
      ["DELETE", "GET", "HEAD", "OPTIONS", "PATCH", "POST", "PUT"],
    );

    assert.deepEqual(geoConfig.Restrictions.GeoRestriction.RestrictionType, "whitelist");
    assert.deepEqual([...geoConfig.Restrictions.GeoRestriction.Locations].sort(), ["DE", "US"]);
  },

  AppTheoryProtectedPublicApiHttpExample() {
    // The example exists to show the protected public API shape an HTTP API can have, so the
    // template must still show: the default endpoint off, the API custom domain as the CloudFront
    // origin, a CLOUDFRONT-scope web ACL on the distribution, and no regional association
    // anywhere (an API Gateway v2 HTTP API stage is not a supported regional WAFv2 target).
    const apis = byType("AWS::ApiGatewayV2::Api");
    assert.equal(apis.length, 1, "expected one HTTP API");
    assert.equal(
      apis[0][1].Properties.DisableExecuteApiEndpoint,
      true,
      "the HTTP API default endpoint must be off",
    );

    const domains = byType("AWS::ApiGatewayV2::DomainName");
    assert.equal(domains.length, 1, "expected one API custom domain");
    assert.equal(domains[0][1].Properties.DomainName, "api-origin.example.com");

    const mappings = byType("AWS::ApiGatewayV2::ApiMapping");
    assert.equal(mappings.length, 1, "expected one API mapping");
    assert.equal(mappings[0][1].Properties.Stage, "$default");

    const distributions = byType("AWS::CloudFront::Distribution");
    assert.equal(distributions.length, 1, "expected one distribution");
    const config = distributions[0][1].Properties.DistributionConfig;
    assert.deepEqual(
      config.Origins.map((origin) => origin.DomainName),
      ["api-origin.example.com"],
      "the CloudFront origin must be the API custom domain, never a raw execute-api host",
    );
    assert.ok(config.WebACLId, "the distribution must carry a web ACL");
    assert.deepEqual(config.Aliases, ["api.example.com"]);

    const edgeAcls = byType("AWS::WAFv2::WebACL").filter(
      ([, acl]) => acl.Properties.Scope === "CLOUDFRONT",
    );
    assert.equal(edgeAcls.length, 1, "expected one CLOUDFRONT-scope web ACL");
    assert.ok(
      edgeAcls[0][1].Properties.Rules.length > 0,
      "the CLOUDFRONT-scope web ACL must carry the shipped baseline",
    );
    assert.equal(
      byType("AWS::WAFv2::WebACLAssociation").length,
      0,
      "an HTTP API stage takes no regional WAFv2 association",
    );
    assert.equal(
      byType("AWS::WAFv2::WebACL").filter(([, acl]) => acl.Properties.Scope === "REGIONAL").length,
      0,
      "an HTTP API gets no REGIONAL-scope web ACL",
    );
  },

  AppTheoryProtectedPublicApiRestExample() {
    // The REST example shows the other half of rule 1: the same distribution shape plus the
    // REGIONAL-scope ACL and its stage association, which a REST API stage does support.
    const apis = byType("AWS::ApiGateway::RestApi");
    assert.equal(apis.length, 1, "expected one REST API");
    assert.equal(
      apis[0][1].Properties.DisableExecuteApiEndpoint,
      true,
      "the REST API default endpoint must be off",
    );

    const domains = byType("AWS::ApiGateway::DomainName");
    assert.equal(domains.length, 1, "expected one API custom domain");
    assert.equal(domains[0][1].Properties.DomainName, "api-origin.example.com");

    const distributions = byType("AWS::CloudFront::Distribution");
    assert.equal(distributions.length, 1, "expected one distribution");
    const config = distributions[0][1].Properties.DistributionConfig;
    assert.deepEqual(
      config.Origins.map((origin) => origin.DomainName),
      ["api-origin.example.com"],
      "the CloudFront origin must be the API custom domain, never a raw execute-api host",
    );
    assert.ok(config.WebACLId, "the distribution must carry a web ACL");

    const edgeAcls = byType("AWS::WAFv2::WebACL").filter(
      ([, acl]) => acl.Properties.Scope === "CLOUDFRONT",
    );
    assert.equal(edgeAcls.length, 1, "expected one CLOUDFRONT-scope web ACL");
    const regionalAcls = byType("AWS::WAFv2::WebACL").filter(
      ([, acl]) => acl.Properties.Scope === "REGIONAL",
    );
    assert.equal(regionalAcls.length, 1, "expected one REGIONAL-scope web ACL");

    const associations = byType("AWS::WAFv2::WebACLAssociation");
    assert.equal(associations.length, 1, "expected one regional WAFv2 association");
    const resourceArn = flat(associations[0][1].Properties.ResourceArn);
    assert.ok(
      resourceArn.includes("/restapis/") && resourceArn.includes("/stages/"),
      `the association must name a REST API stage, got ${resourceArn}`,
    );
  },

  MediaCdnExample() {
    const distributions = byType("AWS::CloudFront::Distribution");
    assert.equal(distributions.length, 2, "expected public and private distributions");
    const configs = distributions.map(([, distribution]) => distribution.Properties.DistributionConfig);
    const publicConfig = configs.find((config) => config.Comment.startsWith("Public media"));
    const privateConfig = configs.find((config) => config.Comment.startsWith("Private media"));
    assert.ok(publicConfig, "missing public media distribution");
    assert.ok(privateConfig, "missing private media distribution");

    assert.equal(byType("AWS::CloudFront::KeyGroup").length, 1, "expected one key group");
    assert.equal(byType("AWS::CloudFront::PublicKey").length, 1, "expected one public key");
    const keyGroup = byType("AWS::CloudFront::KeyGroup")[0][0];
    assert.deepEqual(privateConfig.DefaultCacheBehavior.TrustedKeyGroups, [{ Ref: keyGroup }]);
    assert.equal(publicConfig.DefaultCacheBehavior.TrustedKeyGroups, undefined);

    for (const config of configs) {
      assert.equal(config.Origins.length, 1, "expected one S3 origin per distribution");
      assert.ok(
        config.Origins[0].OriginAccessControlId,
        "media origin must use an origin access control",
      );
    }
    const mediaBuckets = byType("AWS::S3::Bucket").filter(([id]) => id.includes("MediaBucket"));
    assert.equal(mediaBuckets.length, 2, "expected one media bucket per distribution");
  },

  PathRoutedFrontendExample() {
    const distributions = byType("AWS::CloudFront::Distribution");
    assert.equal(distributions.length, 1, "expected one distribution");
    const config = distributions[0][1].Properties.DistributionConfig;
    const apiOrigin = config.Origins.find((origin) =>
      String(origin.DomainName).includes("execute-api"),
    );
    assert.ok(apiOrigin, "missing API origin");
    assert.equal(config.DefaultCacheBehavior.TargetOriginId, apiOrigin.Id);

    const behaviors = new Map(
      (config.CacheBehaviors ?? []).map((behavior) => [behavior.PathPattern, behavior]),
    );
    assert.deepEqual([...behaviors.keys()].sort(), ["/auth/*", "/auth/wallet/*", "/l/*"]);
    assert.equal(behaviors.get("/auth/wallet/*").TargetOriginId, apiOrigin.Id);
    for (const pattern of ["/l/*", "/auth/*"]) {
      const behavior = behaviors.get(pattern);
      assert.ok(behavior.TargetOriginId.startsWith("PathRoutedFrontendExampleFrontendDistributionOrigin"), pattern);
      const events = (behavior.FunctionAssociations ?? []).map((association) => association.EventType);
      assert.deepEqual(events, ["viewer-request"], `${pattern} must rewrite viewer requests`);
    }
    assert.equal(behaviors.get("/auth/wallet/*").FunctionAssociations, undefined);

    const functions = byType("AWS::CloudFront::Function");
    assert.equal(functions.length, 1, "expected one SPA rewrite function");
    const buckets = byType("AWS::S3::Bucket").filter(([id]) => id.includes("Bucket"));
    assert.equal(buckets.length, 3, "expected two SPA buckets and the log bucket");
  },

  RestV1RouterExample() {
    assert.equal(byType("AWS::ApiGateway::RestApi").length, 1, "expected one REST API");
    assert.equal(byType("AWS::Lambda::Function").length, 4, "expected four routed functions");

    const methods = byType("AWS::ApiGateway::Method").map(([, method]) => method.Properties);
    const integrations = methods.filter(
      (method) => method.Integration?.Type === "AWS_PROXY",
    );

    const streaming = integrations.filter(
      (integration) => integration.Integration.ResponseTransferMode === "STREAM",
    );
    assert.equal(streaming.length, 1, "expected exactly one streaming integration");
    assert.equal(streaming[0].HttpMethod, "GET");
    assert.equal(
      integrations.filter((method) => method.Integration.ResponseTransferMode === "BUFFERED").length,
      5,
      "expected five buffered integrations (graphql, inventory, proxy)",
    );

    const resourceParts = byType("AWS::ApiGateway::Resource").map(
      ([, resource]) => resource.Properties.PathPart,
    );
    for (const part of ["sse", "api", "graphql", "inventory", "{id}", "{proxy+}"]) {
      assert.ok(resourceParts.includes(part), `missing REST resource part ${part}`);
    }

    const stage = byType("AWS::ApiGateway::Stage")[0][1].Properties;
    assert.equal(stage.StageName, "prod");
    assert.ok(stage.AccessLogSetting?.DestinationArn, "stage is missing access logging");
    const settings = stage.MethodSettings[0];
    assert.equal(settings.ThrottlingRateLimit, 100);
    assert.equal(settings.ThrottlingBurstLimit, 200);
    assert.equal(settings.MetricsEnabled, true);
  },

  SqsQueueExample() {
    const queues = new Map(
      byType("AWS::SQS::Queue").map(([, queue]) => [queue.Properties.QueueName, queue.Properties]),
    );
    for (const name of [
      "contract-events",
      "contract-events-dlq",
      "events-queue",
      "events-queue-dlq",
      "simple-queue",
      "simple-queue-dlq",
      "persistence-events",
      "persistence-events-dlq",
    ]) {
      assert.ok(queues.has(name), `missing queue ${name}`);
    }
    assert.equal(queues.get("contract-events").RedrivePolicy.maxReceiveCount, 3);
    assert.equal(queues.get("events-queue").RedrivePolicy.maxReceiveCount, 5);
    assert.equal(queues.get("simple-queue").RedrivePolicy.maxReceiveCount, 3);
    assert.equal(queues.get("contract-events").VisibilityTimeout, 60);
    assert.equal(queues.get("events-queue").VisibilityTimeout, 300);
    // The --data-dir restart row: a queue no consumer drains, with a redrive
    // policy and a visibility timeout the third session changes through context.
    assert.equal(queues.get("persistence-events").RedrivePolicy.maxReceiveCount, 4);
    assert.equal(queues.get("persistence-events").VisibilityTimeout, 90);
    assert.ok(
      !queues.has("persistence-events-extra"),
      "the context-gated queue must not exist in the committed template",
    );

    const mappings = byType("AWS::Lambda::EventSourceMapping").map(
      ([, mapping]) => mapping.Properties,
    );
    const worker = mappings.find((mapping) => mapping.BatchSize === 100);
    assert.ok(worker, "missing the batch-100 worker mapping");
    assert.equal(worker.MaximumBatchingWindowInSeconds, 10);
    assert.deepEqual(worker.FunctionResponseTypes, ["ReportBatchItemFailures"]);
    assert.ok(
      mappings.some((mapping) => mapping.BatchSize === 1),
      "missing the single-message DLQ mapping",
    );
    assert.ok(
      mappings.some(
        (mapping) => mapping.BatchSize === 50 && mapping.MaximumBatchingWindowInSeconds === 5,
      ),
      "missing the processor mapping",
    );

    // The S3 notification destinations are declared through CDK's
    // Bucket.addEventNotification, whose custom resource carries the bucket API
    // shape the runner reads. Losing it would silently drop the row's proof.
    const notifications = byType("Custom::S3BucketNotifications");
    assert.equal(notifications.length, 1, "missing the bucket notification configuration");
    const configuration = notifications[0][1].Properties.NotificationConfiguration;
    assert.equal(configuration.LambdaFunctionConfigurations.length, 1);
    assert.deepEqual(configuration.LambdaFunctionConfigurations[0].Events, ["s3:ObjectCreated:*"]);
    const rules = configuration.LambdaFunctionConfigurations[0].Filter.Key.FilterRules;
    assert.ok(rules.some((rule) => rule.Name === "prefix" && rule.Value === "incoming/"));
    assert.ok(rules.some((rule) => rule.Name === "suffix" && rule.Value === ".json"));
    assert.deepEqual(configuration.QueueConfigurations[0].Events, ["s3:ObjectRemoved:*"]);
    const queueRules = configuration.QueueConfigurations[0].Filter.Key.FilterRules;
    assert.ok(queueRules.some((rule) => rule.Name === "prefix" && rule.Value === "incoming/"));
    assert.deepEqual(configuration.TopicConfigurations[0].Events, ["s3:ObjectCreated:*"]);
    // The Lambda and SNS configurations share the incoming/ prefix for the same
    // event type, so their suffixes must not overlap.
    // https://docs.aws.amazon.com/AmazonS3/latest/userguide/notification-how-to-filtering.html
    const topicRules = configuration.TopicConfigurations[0].Filter.Key.FilterRules;
    assert.ok(topicRules.some((rule) => rule.Name === "prefix" && rule.Value === "incoming/"));
    assert.ok(topicRules.some((rule) => rule.Name === "suffix" && rule.Value === ".csv"));

    const policies = statementsOf("AWS::IAM::Policy");
    assertHasAction(policies, "sqs:SendMessage");
    assertHasAction(policies, "sqs:ReceiveMessage");
  },
  // Row 56: the example's hosted-auth POST answered 303 with a Location taken
  // from the caller-supplied `idp_authorize` field. The bytes the stack ships
  // are asserted here, not the TypeScript that produced them: the inline issuer
  // code is read out of the synthesized template and evaluated the way the
  // Lambda Node.js runtime evaluates it.
  AppTheoryLocalTls() {
    const issuers = byType("AWS::Lambda::Function").filter(([, fn]) =>
      String(fn.Properties.Code?.ZipFile ?? "").includes("idp_authorize"),
    );
    assert.equal(issuers.length, 1, "expected the inline issuer function");
    const source = issuers[0][1].Properties.Code.ZipFile;
    const module_ = { exports: {} };
    // The Lambda Node.js runtime loads the inline code as a CommonJS module; this
    // script is an ES module, so it passes a require built from its own URL.
    const inlineRequire = createRequire(import.meta.url);
    new Function("exports", "require", "module", "__filename", "__dirname", source)(
      module_.exports,
      inlineRequire,
      module_,
      "/var/task/index.js",
      "/var/task",
    );
    assert.equal(typeof module_.exports.handler, "function", "the inline code must export the handler");

    const authorizePost = (idpAuthorize, state = "local-state-303") => ({
      rawPath: "/auth/authorize",
      requestContext: { http: { method: "POST" } },
      headers: { host: "app.localhost:4443", "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        action: "sso_local-oidc",
        idp_authorize: idpAuthorize,
        state,
        redirect_uri: "https://app.localhost:4443/auth/callback",
      }).toString(),
      isBase64Encoded: false,
    });
    const locationOf = (response) => {
      for (const [name, value] of Object.entries(response?.headers ?? {})) {
        if (name.toLowerCase() === "location") return value;
      }
      return undefined;
    };

    const hostile = [
      "https://attacker.example/authorize",
      "https://idp.localhost@attacker.example/authorize",
      "https://idp.localhost.attacker.example/authorize",
      "//attacker.example/authorize",
      "/authorize",
      "javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "http://idp.localhost:4443/authorize",
      "https://idp.localhost/authorize\r\nSet-Cookie: admin=1",
      "https://idp.localhost/authorize\nX-Injected: 1",
      "",
    ];
    return hostile
      .reduce(
        (chain, value) =>
          chain.then(async () => {
            const response = await module_.exports.handler(authorizePost(value));
            assert.equal(
              response.statusCode,
              400,
              `idp_authorize ${JSON.stringify(value)} must be refused, got ${response.statusCode}`,
            );
            assert.equal(
              locationOf(response),
              undefined,
              `idp_authorize ${JSON.stringify(value)} must produce no Location at all`,
            );
            assert.equal(response.cookies, undefined, "a refused redirect sets no cookies either");
          }),
        Promise.resolve(),
      )
      .then(async () => {
        const target = "https://idp.localhost:4443/authorize?client_id=local-tls-example";
        const response = await module_.exports.handler(authorizePost(target));
        assert.equal(response.statusCode, 303, "the SSO hand-off is a 303 See Other");
        assert.equal(
          locationOf(response),
          `${target}&state=local-state-303&code=local-code`,
          "the legitimate IdP URL reaches the viewer unchanged, with the state and code appended",
        );
        const bare = await module_.exports.handler(
          authorizePost("https://idp.localhost:4443/authorize", "s-1"),
        );
        assert.equal(
          locationOf(bare),
          "https://idp.localhost:4443/authorize?state=s-1&code=local-code",
          "an absolute https URL with no query keeps its separator",
        );
      });
  },
  AppTheoryImportPipelineDemo() {
    // The example's Lambda code is a Go binary compiled from the handler directory, but
    // what that binary contains is decided one level up: the handler imports `pkg/jobs`
    // (which imports `pkg/sanitization`) through the repository module, so a dependency
    // bump in `go.mod`/`go.sum` changes the binary. Hashing the handler directory alone
    // (AssetHashType.SOURCE, what the example used to do) leaves the asset key — and so
    // the deployed code — untouched by exactly that change. The asset hash must therefore
    // be CUSTOM over the handler plus every module input the build reads.
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const stackSource = readFileSync(
      path.join(repoRoot, "examples/cdk/import-pipeline/lib/import-pipeline-stack.ts"),
      "utf8",
    );
    assert.match(
      stackSource,
      /assetHashType:\s*cdk\.AssetHashType\.CUSTOM/,
      "the import-pipeline Lambda code must be hashed with AssetHashType.CUSTOM",
    );

    const moduleInputSegments = [["pkg", "jobs"], ["pkg", "sanitization"], ["go.mod"], ["go.sum"]];
    const moduleInputs = moduleInputSegments.map((segments) => path.join(repoRoot, ...segments));
    for (const segments of moduleInputSegments) {
      const literal = `path.join(repoRoot, ${segments.map((segment) => `"${segment}"`).join(", ")})`;
      assert.ok(
        stackSource.includes(literal),
        `the import-pipeline asset hash must include ${segments.join("/")} (${literal})`,
      );
    }

    const handlerDirs = ["ingest", "worker"].map((name) =>
      path.join(repoRoot, "examples/cdk/import-pipeline/handlers", name),
    );
    const goSumPath = path.join(repoRoot, "go.sum");
    // One added byte is the smallest possible dependency bump: a new module line in
    // go.sum changes which sums the build trusts, and so what `go build` links.
    const bumpedGoSum = new Map([
      [goSumPath, Buffer.concat([readFileSync(goSumPath), Buffer.from("\n")])],
    ]);
    const empty = new Map();

    for (const handlerDir of handlerDirs) {
      const shipped = assetHashFor([handlerDir, ...moduleInputs], empty);
      const shippedAfterBump = assetHashFor([handlerDir, ...moduleInputs], bumpedGoSum);
      assert.notEqual(
        shipped,
        shippedAfterBump,
        `a go.sum change must move the shipped asset hash of ${path.basename(handlerDir)}`,
      );

      // The control that fails first: the handler directory alone is blind to the bump,
      // which is why SOURCE hashing could not see a dependency-driven binary drift.
      const handlerOnly = assetHashFor([handlerDir], empty);
      const handlerOnlyAfterBump = assetHashFor([handlerDir], bumpedGoSum);
      assert.equal(
        handlerOnly,
        handlerOnlyAfterBump,
        "hashing the handler directory alone is blind to go.sum, the drift this fixes",
      );
      assert.notEqual(
        shipped,
        handlerOnly,
        `the shipped asset hash of ${path.basename(handlerDir)} must not be its handler-only hash`,
      );
    }

    // The two handlers are different programs, so a template that reused one asset key
    // for both would deploy the wrong binary to one of them.
    const bootstrapped = byType("AWS::Lambda::Function").filter(
      ([, resource]) => resource.Properties.Handler === "bootstrap",
    );
    assert.equal(bootstrapped.length, 2, "expected two bootstrapped Go Lambda functions");
    for (const [id, resource] of bootstrapped) {
      assert.equal(resource.Properties.Runtime, "provided.al2023", `${id} runtime`);
      const s3Key = flat(resource.Properties.Code?.S3Key);
      assert.match(
        s3Key,
        /^[0-9a-f]{64}\.zip$/,
        `${id} must be addressed by a hashed asset key, got ${s3Key}`,
      );
    }
    const assetKeys = bootstrapped.map(([, resource]) => flat(resource.Properties.Code?.S3Key));
    assert.equal(new Set(assetKeys).size, 2, "each handler must ship under its own asset key");

    // The pipeline the example documents: the queue consumer reports batch item
    // failures so a partial batch is retried only for the records that failed, and the
    // S3 Object Created rule lands on the ingest handler.
    const mappings = byType("AWS::Lambda::EventSourceMapping");
    assert.equal(mappings.length, 1, "expected one queue consumer mapping");
    assert.deepEqual(
      mappings[0][1].Properties.FunctionResponseTypes,
      ["ReportBatchItemFailures"],
      "the worker must report batch item failures",
    );
    const s3Rule = byType("AWS::Events::Rule").find(
      ([, rule]) => flat(rule.Properties?.EventPattern?.source) === "aws.s3",
    );
    assert.ok(s3Rule, "expected the S3 Object Created rule");
    const targetArn = s3Rule[1].Properties.Targets[0].Arn;
    assert.ok(
      Array.isArray(targetArn?.["Fn::GetAtt"]) &&
        targetArn["Fn::GetAtt"][0].startsWith("IngestHandlerFunction"),
      "the ingest rule must target the ingest handler",
    );
  },
};

// The example stacks hash their bundled Lambda assets with AssetHashType.CUSTOM over
// the paths their build reads. This mirrors that digest so a control can prove the
// hash moves with a module dependency and the handler-only hash does not.
function assetHashFor(inputPaths, overrides) {
  const hash = createHash("sha256");
  for (const inputPath of [...inputPaths].sort()) {
    hashPath(hash, inputPath, inputPath, overrides);
  }
  return hash.digest("hex");
}

function hashPath(hash, root, current, overrides) {
  const name = path.basename(current);
  if (
    name === "__pycache__" ||
    name.endsWith("_test.go") ||
    name.endsWith(".pyc") ||
    name.endsWith(".pyo") ||
    name.endsWith(".egg-info")
  ) {
    return;
  }
  hash.update(path.relative(path.dirname(root), current).replaceAll(path.sep, "/"));
  let children;
  try {
    children = readdirSync(current, { withFileTypes: true });
  } catch (error) {
    if (error.code !== "ENOTDIR") {
      throw error;
    }
    hash.update(overrides.get(current) ?? readFileSync(current));
    return;
  }
  for (const child of children.sort((left, right) => (left.name < right.name ? -1 : 1))) {
    hashPath(hash, root, path.join(current, child.name), overrides);
  }
}

const assertion = assertions[stackName];
if (!assertion) {
  console.error(`no focused assertions for stack ${stackName}`);
  process.exit(2);
}

try {
  assertion();
} catch (error) {
  console.error(`cdk-assertions: FAIL (${stackName}): ${error.message}`);
  process.exit(1);
}
console.log(`cdk-assertions: PASS (${stackName})`);
