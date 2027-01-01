// AppTheorySecretRotation: the AppTheory-owned wiring for a Secrets Manager
// rotation function, and the safety gate in front of it.
//
// Two things are held here, in both directions:
//
//   1. The gate. `enabled` defaults to `false`, and while it is false the
//      template carries no `AWS::SecretsManager::RotationSchedule` at all —
//      Secrets Manager cannot start rotating a secret this deployment has not
//      proved. The grants are already there, so turning rotation on adds the
//      schedule and nothing else.
//   2. The grants. Exactly the four rotation actions on exactly this secret's
//      ARN, `GetRandomPassword` alone on `*` (IAM gives that action no
//      resource-level permission), the secret's customer-managed key through
//      the Secrets Manager service principal, and a Lambda resource policy
//      pinned to this account and this secret.
const assert = require("node:assert/strict");
const test = require("node:test");

const cdk = require("aws-cdk-lib");
const assertions = require("aws-cdk-lib/assertions");
const iam = require("aws-cdk-lib/aws-iam");
const kms = require("aws-cdk-lib/aws-kms");
const lambda = require("aws-cdk-lib/aws-lambda");
const secretsmanager = require("aws-cdk-lib/aws-secretsmanager");

const apptheory = require("../lib");

const ACCOUNT = "998115851393";
const REGION = "us-east-1";
const SERVICE_PRINCIPAL = "secretsmanager.amazonaws.com";
const ROTATION_ACTIONS = [
  "secretsmanager:DescribeSecret",
  "secretsmanager:GetSecretValue",
  "secretsmanager:PutSecretValue",
  "secretsmanager:UpdateSecretVersionStage",
];

function stackWithEnv() {
  const app = new cdk.App();
  return new cdk.Stack(app, "Stack", { env: { account: ACCOUNT, region: REGION } });
}

function rotationFunction(stack, id = "RotationFunction") {
  return new lambda.Function(stack, id, {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({});"),
  });
}

function secret(stack, id = "Secret") {
  return new secretsmanager.Secret(stack, id, { generateSecretString: {} });
}

function resourcesOfType(template, type) {
  return Object.entries(template.Resources ?? {}).filter(([, resource]) => resource.Type === type);
}

function statementsOf(template) {
  const statements = [];
  for (const [id, resource] of Object.entries(template.Resources ?? {})) {
    if (resource.Type === "AWS::IAM::Policy") {
      for (const statement of resource.Properties?.PolicyDocument?.Statement ?? []) {
        statements.push({ id, ...statement });
      }
    }
    if (resource.Type === "AWS::IAM::Role") {
      for (const policy of resource.Properties?.Policies ?? []) {
        for (const statement of policy.PolicyDocument?.Statement ?? []) {
          statements.push({ id, ...statement });
        }
      }
    }
  }
  return statements;
}

function actionsOf(statement) {
  if (statement.Action === undefined) return [];
  return Array.isArray(statement.Action) ? statement.Action.map(String) : [String(statement.Action)];
}

function secretsManagerStatements(template) {
  return statementsOf(template).filter((statement) =>
    actionsOf(statement).some((action) => action.startsWith("secretsmanager:")),
  );
}

function resourcesOf(statement) {
  if (statement.Resource === undefined) return [];
  return Array.isArray(statement.Resource) ? statement.Resource : [statement.Resource];
}

// A composed ARN is an `Fn::Join` over `aws-cdk-lib`'s partition pseudo
// parameter, so the assertion compares the string a deploy would evaluate.
function render(value) {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(render).join("");
  if (value && Array.isArray(value["Fn::Join"])) return render(value["Fn::Join"][1]);
  if (value && value.Ref === "AWS::Partition") return "aws";
  return JSON.stringify(value);
}

test("the gate defaults to closed: no rotation schedule until enabled is true", () => {
  const stack = stackWithEnv();
  const target = secret(stack);
  const fn = rotationFunction(stack);
  const rotation = new apptheory.AppTheorySecretRotation(stack, "Rotation", {
    secret: target,
    rotationFunction: fn,
    automaticallyAfterDays: 30,
  });

  assert.equal(rotation.enabled, false, "enabled must default to false");
  assert.equal(rotation.schedule, undefined, "no schedule exists while the gate is closed");

  const template = assertions.Template.fromStack(stack).toJSON();
  assert.deepEqual(
    resourcesOfType(template, "AWS::SecretsManager::RotationSchedule"),
    [],
    "a deployment with the gate closed must carry no rotation schedule at all",
  );
});

test("an explicit enabled: false is the same closed gate", () => {
  const stack = stackWithEnv();
  const rotation = new apptheory.AppTheorySecretRotation(stack, "Rotation", {
    secret: secret(stack),
    rotationFunction: rotationFunction(stack),
    enabled: false,
    automaticallyAfterDays: 30,
  });

  assert.equal(rotation.enabled, false);
  assert.equal(rotation.schedule, undefined);
  const template = assertions.Template.fromStack(stack).toJSON();
  assert.deepEqual(resourcesOfType(template, "AWS::SecretsManager::RotationSchedule"), []);
});

test("the gate closed still grants the rotation exactly what it needs to be turned on", () => {
  const stack = stackWithEnv();
  const target = secret(stack);
  const fn = rotationFunction(stack);
  new apptheory.AppTheorySecretRotation(stack, "Rotation", {
    secret: target,
    rotationFunction: fn,
    automaticallyAfterDays: 30,
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const statements = secretsManagerStatements(template);

  const scoped = statements.filter((statement) => actionsOf(statement).length > 1);
  assert.equal(scoped.length, 1, `expected one rotation-action statement, got ${JSON.stringify(statements)}`);
  assert.deepEqual(
    [...actionsOf(scoped[0])].sort(),
    [...ROTATION_ACTIONS].sort(),
    "the rotation Lambda needs exactly the four-step rotation actions",
  );
  assert.deepEqual(
    stack.resolve(resourcesOf(scoped[0])),
    stack.resolve([target.secretArn]),
    "the rotation actions must be scoped to exactly this secret",
  );

  // `GetRandomPassword` is the only Secrets Manager action IAM lets us allow on
  // `*`, because the API has no resource-level permission to scope.
  const wildcard = statements.filter((statement) =>
    resourcesOf(statement).some((resource) => resource === "*"),
  );
  assert.equal(wildcard.length, 1, `expected one wildcard statement, got ${JSON.stringify(wildcard)}`);
  assert.deepEqual(actionsOf(wildcard[0]), ["secretsmanager:GetRandomPassword"]);

  const rendered = JSON.stringify(template);
  assert.doesNotMatch(rendered, /secretsmanager:\*/);

  const permissions = resourcesOfType(template, "AWS::Lambda::Permission");
  assert.equal(permissions.length, 1, `expected one invoke permission, got ${JSON.stringify(permissions)}`);
  const properties = permissions[0][1].Properties;
  assert.equal(properties.Action, "lambda:InvokeFunction");
  assert.equal(properties.Principal, SERVICE_PRINCIPAL);
  assert.equal(properties.SourceAccount, ACCOUNT, "the permission must be pinned to this account");
  assert.deepEqual(
    properties.SourceArn,
    stack.resolve(target.secretArn),
    "the permission must be pinned to this secret",
  );
  assert.deepEqual(properties.FunctionName, stack.resolve(fn.functionArn));
});

test("enabled with automaticallyAfterDays emits one schedule carrying only that rule", () => {
  const stack = stackWithEnv();
  const target = secret(stack);
  const fn = rotationFunction(stack);
  const rotation = new apptheory.AppTheorySecretRotation(stack, "Rotation", {
    secret: target,
    rotationFunction: fn,
    enabled: true,
    automaticallyAfterDays: 30,
  });

  assert.equal(rotation.enabled, true);
  assert.notEqual(rotation.schedule, undefined, "the schedule handle must be exposed when enabled");

  const template = assertions.Template.fromStack(stack).toJSON();
  const schedules = resourcesOfType(template, "AWS::SecretsManager::RotationSchedule");
  assert.equal(schedules.length, 1, "exactly one rotation schedule");

  const [logicalId, schedule] = schedules[0];
  assert.deepEqual(schedule.Properties.RotationRules, { AutomaticallyAfterDays: 30 });
  assert.deepEqual(schedule.Properties.RotationLambdaARN, stack.resolve(fn.functionArn));
  assert.deepEqual(schedule.Properties.SecretId, stack.resolve(target.secretArn));
  assert.equal(
    schedule.Properties.RotateImmediatelyOnUpdate,
    undefined,
    "CloudFormation's own default is left in place, never restated",
  );

  // The schedule must not be created ahead of the resource policy that lets
  // Secrets Manager invoke the function.
  const permissions = resourcesOfType(template, "AWS::Lambda::Permission");
  assert.equal(permissions.length, 1);
  assert.deepEqual(
    schedule.DependsOn,
    [permissions[0][0]],
    `the schedule must depend on its invoke permission (${logicalId})`,
  );
});

test("enabled with scheduleExpression renders that expression, and the window only with it", () => {
  const stack = stackWithEnv();
  const target = secret(stack);
  new apptheory.AppTheorySecretRotation(stack, "Rotation", {
    secret: target,
    rotationFunction: rotationFunction(stack),
    enabled: true,
    scheduleExpression: "cron(0 2 ? * SUN *)",
    rotationWindowDuration: "3h",
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const schedules = resourcesOfType(template, "AWS::SecretsManager::RotationSchedule");
  assert.equal(schedules.length, 1);
  assert.deepEqual(schedules[0][1].Properties.RotationRules, {
    ScheduleExpression: "cron(0 2 ? * SUN *)",
    Duration: "3h",
  });
});

test("rotateImmediatelyOnUpdate is passed through only when the caller sets it", () => {
  const stack = stackWithEnv();
  new apptheory.AppTheorySecretRotation(stack, "Rotation", {
    secret: secret(stack),
    rotationFunction: rotationFunction(stack),
    enabled: true,
    automaticallyAfterDays: 7,
    rotateImmediatelyOnUpdate: false,
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const schedule = resourcesOfType(template, "AWS::SecretsManager::RotationSchedule")[0][1];
  assert.equal(schedule.Properties.RotateImmediatelyOnUpdate, false);
});

test("a customer-managed key is granted to the rotation role through the Secrets Manager service", () => {
  const stack = stackWithEnv();
  const key = new kms.Key(stack, "Key");
  const target = new secretsmanager.Secret(stack, "Secret", { encryptionKey: key });
  const fn = rotationFunction(stack);
  new apptheory.AppTheorySecretRotation(stack, "Rotation", {
    secret: target,
    rotationFunction: fn,
    automaticallyAfterDays: 30,
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const keys = resourcesOfType(template, "AWS::KMS::Key");
  assert.equal(keys.length, 1);
  const statements = keys[0][1].Properties.KeyPolicy.Statement;
  const viaService = statements.filter(
    (statement) => statement.Condition?.StringEquals?.["kms:ViaService"] === `secretsmanager.${REGION}.amazonaws.com`,
  );
  const granted = viaService.filter(
    (statement) => JSON.stringify(statement.Principal?.AWS) === JSON.stringify(stack.resolve(fn.role.roleArn)),
  );
  assert.equal(
    granted.length,
    1,
    `expected one service-scoped key statement for the rotation role, got ${JSON.stringify(viaService)}`,
  );
  assert.deepEqual(
    [...actionsOf(granted[0])].sort(),
    ["kms:Decrypt", "kms:Encrypt", "kms:GenerateDataKey*", "kms:ReEncrypt*"],
  );

  // The key grant goes through the service principal, never as a direct kms:
  // action on the function's role.
  const direct = statementsOf(template).filter((statement) =>
    actionsOf(statement).some((action) => action.startsWith("kms:")),
  );
  assert.deepEqual(direct, [], "the rotation role must carry no direct kms: actions");
});

test("the AWS-managed key path adds no key grant at all", () => {
  const stack = stackWithEnv();
  new apptheory.AppTheorySecretRotation(stack, "Rotation", {
    secret: secret(stack),
    rotationFunction: rotationFunction(stack),
    automaticallyAfterDays: 30,
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  assert.deepEqual(resourcesOfType(template, "AWS::KMS::Key"), []);
  const kmsStatements = statementsOf(template).filter((statement) =>
    actionsOf(statement).some((action) => action.startsWith("kms:")),
  );
  assert.deepEqual(kmsStatements, []);
});

test("a secret imported by name is scoped by its own ARN prefix, never by a wildcard resource", () => {
  const stack = stackWithEnv();
  const imported = secretsmanager.Secret.fromSecretNameV2(stack, "Imported", "apptheory/demo");
  new apptheory.AppTheorySecretRotation(stack, "Rotation", {
    secret: imported,
    rotationFunction: rotationFunction(stack),
    automaticallyAfterDays: 30,
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const scoped = secretsManagerStatements(template).filter((statement) => actionsOf(statement).length > 1);
  assert.equal(scoped.length, 1);
  assert.deepEqual(resourcesOf(scoped[0]).map(render), [
    `${render(stack.resolve(imported.secretArn))}-??????`,
  ]);
  assert.equal(
    resourcesOf(scoped[0]).some((resource) => resource === "*"),
    false,
    "a secret known only by name is still scoped to that one secret",
  );
});

// A secret imported by name knows only its ARN prefix — the six random
// characters AWS appends are not in it. Secrets Manager presents the complete
// ARN, prefix plus suffix, as `aws:SourceArn` when it invokes the rotation
// function, and the Lambda resource policy evaluates that condition with
// `ArnLike`, so a permission pinned to the bare prefix denies every rotation
// while the role policy beside it names the wildcarded ARN. The claim runs with
// the gate open, which is the deployment that carries both the schedule and its
// permission.
test("an imported secret that is turned on pins the invoke permission to the suffix-wildcarded ARN", () => {
  const stack = stackWithEnv();
  const imported = secretsmanager.Secret.fromSecretNameV2(stack, "Imported", "apptheory/demo");
  new apptheory.AppTheorySecretRotation(stack, "Rotation", {
    secret: imported,
    rotationFunction: rotationFunction(stack),
    enabled: true,
    automaticallyAfterDays: 30,
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  assert.equal(
    resourcesOfType(template, "AWS::SecretsManager::RotationSchedule").length,
    1,
    "the gate is open, so the schedule is in the template",
  );
  const permissions = resourcesOfType(template, "AWS::Lambda::Permission");
  assert.equal(permissions.length, 1, `expected one invoke permission, got ${JSON.stringify(permissions)}`);
  assert.deepEqual(
    permissions[0][1].Properties.SourceArn,
    {
      "Fn::Join": [
        "",
        ["arn:", { Ref: "AWS::Partition" }, `:secretsmanager:${REGION}:${ACCOUNT}:secret:apptheory/demo-??????`],
      ],
    },
    "the invoke permission must name the ARN Secrets Manager presents, suffix and all",
  );

  const scoped = secretsManagerStatements(template).filter((statement) => actionsOf(statement).length > 1);
  assert.equal(scoped.length, 1);
  assert.deepEqual(
    resourcesOf(scoped[0]).map(render),
    [render(permissions[0][1].Properties.SourceArn)],
    "the role policy and the invoke permission must name the same ARN",
  );
});

// A secret imported by its complete ARN already carries the six characters AWS
// appends, so the suffix wildcard must not be applied a second time: an ARN
// ending `-AbCdEf-??????` matches nothing.
test("a secret imported by its complete ARN is pinned by that ARN, never by a doubled suffix", () => {
  const stack = stackWithEnv();
  const arn = `arn:aws:secretsmanager:${REGION}:${ACCOUNT}:secret:apptheory/complete-AbCdEf`;
  const imported = secretsmanager.Secret.fromSecretCompleteArn(stack, "Imported", arn);
  new apptheory.AppTheorySecretRotation(stack, "Rotation", {
    secret: imported,
    rotationFunction: rotationFunction(stack),
    enabled: true,
    automaticallyAfterDays: 30,
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const permissions = resourcesOfType(template, "AWS::Lambda::Permission");
  assert.equal(permissions.length, 1, `expected one invoke permission, got ${JSON.stringify(permissions)}`);
  assert.deepEqual(
    permissions[0][1].Properties.SourceArn,
    arn,
    "a complete ARN import is pinned by that ARN as written",
  );
  const scoped = secretsManagerStatements(template).filter((statement) => actionsOf(statement).length > 1);
  assert.equal(scoped.length, 1);
  assert.deepEqual(resourcesOf(scoped[0]), [arn], "the rotation actions are scoped to that same ARN");
  assert.doesNotMatch(
    JSON.stringify(template),
    /\?\?\?\?\?\?/,
    "a complete ARN must not gain a second suffix wildcard",
  );
});

test("a secret imported by partial ARN is scoped by that prefix with the suffix wildcarded", () => {
  const stack = stackWithEnv();
  const partial = `arn:aws:secretsmanager:${REGION}:${ACCOUNT}:secret:apptheory/partial`;
  const imported = secretsmanager.Secret.fromSecretPartialArn(stack, "Imported", partial);
  new apptheory.AppTheorySecretRotation(stack, "Rotation", {
    secret: imported,
    rotationFunction: rotationFunction(stack),
    enabled: true,
    automaticallyAfterDays: 30,
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const permissions = resourcesOfType(template, "AWS::Lambda::Permission");
  assert.equal(permissions.length, 1, `expected one invoke permission, got ${JSON.stringify(permissions)}`);
  assert.deepEqual(
    permissions[0][1].Properties.SourceArn,
    `${partial}-??????`,
    "a partial ARN is pinned by its prefix plus the suffix wildcard",
  );
  const scoped = secretsManagerStatements(template).filter((statement) => actionsOf(statement).length > 1);
  assert.equal(scoped.length, 1);
  assert.deepEqual(resourcesOf(scoped[0]), [`${partial}-??????`], "the role policy names the same prefix and wildcard");
});

test("two rotations sharing one rotation function keep their own invoke permission", () => {
  const stack = stackWithEnv();
  const fn = rotationFunction(stack);
  const first = secret(stack, "FirstSecret");
  const second = secret(stack, "SecondSecret");
  new apptheory.AppTheorySecretRotation(stack, "First", {
    secret: first,
    rotationFunction: fn,
    automaticallyAfterDays: 30,
  });
  new apptheory.AppTheorySecretRotation(stack, "Second", {
    secret: second,
    rotationFunction: fn,
    enabled: true,
    scheduleExpression: "rate(7 days)",
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const permissions = resourcesOfType(template, "AWS::Lambda::Permission");
  assert.equal(permissions.length, 2, "each secret gets its own permission statement");
  const pinned = permissions.map(([, resource]) => JSON.stringify(resource.Properties.SourceArn));
  assert.equal(new Set(pinned).size, 2, "each permission must be pinned to its own secret");
});

// A function whose resource policy this stack cannot own — an imported function
// from another environment — would leave Secrets Manager with no permission to
// invoke, and rotation would fail on the first scheduled window, long after the
// stack update that turned it on. It is refused at synthesis instead.
test("a rotation function that cannot carry a resource policy is refused by name", () => {
  const stack = stackWithEnv();
  const imported = lambda.Function.fromFunctionAttributes(stack, "ImportedFunction", {
    functionArn: `arn:aws:lambda:${REGION}:${ACCOUNT}:function:apptheory-rotation`,
    sameEnvironment: false,
  });

  assert.throws(
    () =>
      new apptheory.AppTheorySecretRotation(stack, "Rotation", {
        secret: secret(stack),
        rotationFunction: imported,
        automaticallyAfterDays: 30,
      }),
    /AppTheorySecretRotation: .*cannot carry a Lambda resource policy/,
  );
});

// The other half of the same family (ADV-1496-R0-01). An imported function
// declared with `sameEnvironment: true` carries the invoke permission, but
// `aws-cdk-lib`'s `FunctionBase.addToRolePolicy` returns without adding
// anything when the function has no role — so both rotation grants were
// dropped in silence, and the stack would have deployed and then failed at its
// first scheduled rotation with zero Secrets Manager statements in the
// template. The construct now counts what it granted and refuses by name.
test("an imported function that carries no role is refused instead of silently dropping the rotation grants", () => {
  const stack = stackWithEnv();
  const imported = lambda.Function.fromFunctionAttributes(stack, "ImportedFunction", {
    functionArn: `arn:aws:lambda:${REGION}:${ACCOUNT}:function:apptheory-rotation`,
    sameEnvironment: true,
  });

  assert.throws(
    () =>
      new apptheory.AppTheorySecretRotation(stack, "Rotation", {
        secret: secret(stack),
        rotationFunction: imported,
        automaticallyAfterDays: 30,
      }),
    /AppTheorySecretRotation: .*dropped the rotation grants/,
  );
});

// An imported function that names a role is a shape the construct can wire:
// the statements land on that role. This is the imported shape the property
// documentation blesses, and it is pinned here in both directions — the grants
// are there, and they are still exactly the secret-scoped rotation actions.
test("an imported function that carries an imported role receives the rotation grants on that role", () => {
  const stack = stackWithEnv();
  const role = iam.Role.fromRoleArn(
    stack,
    "ImportedRole",
    `arn:aws:iam::${ACCOUNT}:role/apptheory-rotation-role`,
  );
  const imported = lambda.Function.fromFunctionAttributes(stack, "ImportedFunction", {
    functionArn: `arn:aws:lambda:${REGION}:${ACCOUNT}:function:apptheory-rotation`,
    sameEnvironment: true,
    role,
  });
  const target = secret(stack);
  new apptheory.AppTheorySecretRotation(stack, "Rotation", {
    secret: target,
    rotationFunction: imported,
    automaticallyAfterDays: 30,
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const statements = secretsManagerStatements(template);
  const scoped = statements.filter((statement) => actionsOf(statement).length > 1);
  assert.equal(scoped.length, 1, `expected one rotation-action statement, got ${JSON.stringify(statements)}`);
  assert.deepEqual([...actionsOf(scoped[0])].sort(), [...ROTATION_ACTIONS].sort());
  assert.deepEqual(
    stack.resolve(resourcesOf(scoped[0])),
    stack.resolve([target.secretArn]),
    "the rotation actions must be scoped to exactly this secret",
  );
  const wildcard = statements.filter((statement) => resourcesOf(statement).some((resource) => resource === "*"));
  assert.equal(wildcard.length, 1);
  assert.deepEqual(actionsOf(wildcard[0]), ["secretsmanager:GetRandomPassword"]);
  assert.doesNotMatch(JSON.stringify(template), /secretsmanager:\*/);

  const attached = resourcesOfType(template, "AWS::IAM::Policy").filter(([, resource]) =>
    JSON.stringify(resource.Properties.Roles ?? []).includes("apptheory-rotation-role"),
  );
  assert.equal(attached.length, 1, "the grants must land on the role the imported function names");
  const permissions = resourcesOfType(template, "AWS::Lambda::Permission");
  assert.equal(permissions.length, 1, "the invoke permission still lands for an imported function");
});

// `kms.Key.grantEncryptDecrypt` is the same silent no-op for a key with no key
// policy: `KeyBase.addToResourcePolicy` returns `{ statementAdded: false }` and
// `Grant` swallows it. An imported key (`Key.fromKeyArn`, `Alias.fromAliasName`)
// carries no key policy at all, so the secret's customer-managed key would name
// no Secrets Manager and every rotation would fail reading the secret.
test("a secret whose customer-managed key is imported without a key policy is refused instead of silently dropping the key grant", () => {
  const stack = stackWithEnv();
  const importedKey = kms.Key.fromKeyArn(
    stack,
    "ImportedKey",
    `arn:aws:kms:${REGION}:${ACCOUNT}:key/1234abcd-12ab-34cd-56ef-1234567890ab`,
  );
  const target = new secretsmanager.Secret(stack, "Secret", {
    generateSecretString: {},
    encryptionKey: importedKey,
  });

  assert.throws(
    () =>
      new apptheory.AppTheorySecretRotation(stack, "Rotation", {
        secret: target,
        rotationFunction: rotationFunction(stack),
        automaticallyAfterDays: 30,
      }),
    /AppTheorySecretRotation: .*dropped the key grant/,
  );
});

test("the rotation rules are validated while the gate is still closed", () => {
  const stack = stackWithEnv();
  const target = secret(stack);
  const fn = rotationFunction(stack);
  assert.throws(
    () =>
      new apptheory.AppTheorySecretRotation(stack, "Neither", {
        secret: target,
        rotationFunction: fn,
      }),
    /exactly one of automaticallyAfterDays or scheduleExpression is required/,
  );
  assert.throws(
    () =>
      new apptheory.AppTheorySecretRotation(stack, "Both", {
        secret: target,
        rotationFunction: fn,
        automaticallyAfterDays: 30,
        scheduleExpression: "rate(7 days)",
      }),
    /automaticallyAfterDays and scheduleExpression are mutually exclusive/,
  );
});

test("automaticallyAfterDays must be a whole number of days AWS accepts", () => {
  const stack = stackWithEnv();
  const target = secret(stack);
  const fn = rotationFunction(stack);

  for (const days of [0, -1, 1.5, 1001, Number.NaN]) {
    assert.throws(
      () =>
        new apptheory.AppTheorySecretRotation(stack, `Rotation${String(days).replace(/[^0-9a-z]/gi, "")}`, {
          secret: target,
          rotationFunction: fn,
          automaticallyAfterDays: days,
        }),
      /automaticallyAfterDays must be an integer from 1 to 1000 days/,
      `automaticallyAfterDays=${String(days)} must be refused`,
    );
  }
});

test("a schedule expression must be a Secrets Manager rate() or cron() expression", () => {
  const stack = stackWithEnv();
  const target = secret(stack);
  const fn = rotationFunction(stack);

  for (const expression of ["", "every day", "rate()", "0 2 ? * SUN *", "at(2027-01-01T00:00:00)"]) {
    assert.throws(
      () =>
        new apptheory.AppTheorySecretRotation(stack, `Rotation${Buffer.from(expression).toString("hex")}`, {
          secret: target,
          rotationFunction: fn,
          scheduleExpression: expression,
        }),
      /scheduleExpression must be a Secrets Manager rate\(\.\.\.\) or cron\(\.\.\.\) expression/,
      `scheduleExpression=${JSON.stringify(expression)} must be refused`,
    );
  }
});

test("a rotation window is refused without a schedule expression, and outside one to 24 hours", () => {
  const stack = stackWithEnv();
  const target = secret(stack);
  const fn = rotationFunction(stack);

  assert.throws(
    () =>
      new apptheory.AppTheorySecretRotation(stack, "WindowOnly", {
        secret: target,
        rotationFunction: fn,
        automaticallyAfterDays: 30,
        rotationWindowDuration: "3h",
      }),
    /rotationWindowDuration is only valid with scheduleExpression/,
  );

  for (const window of ["0h", "25h", "3 hours", "3", "h"]) {
    assert.throws(
      () =>
        new apptheory.AppTheorySecretRotation(stack, `Window${window.replace(/[^0-9a-z]/gi, "")}`, {
          secret: target,
          rotationFunction: fn,
          scheduleExpression: "rate(7 days)",
          rotationWindowDuration: window,
        }),
      /rotationWindowDuration must be 1 to 24 hours/,
      `rotationWindowDuration=${JSON.stringify(window)} must be refused`,
    );
  }
});

test("secret, rotation lambda and enabled schedule synth together without a dependency cycle", () => {
  const stack = stackWithEnv();
  const key = new kms.Key(stack, "Key");
  const target = new secretsmanager.Secret(stack, "Secret", { encryptionKey: key });
  const fn = rotationFunction(stack);
  new apptheory.AppTheorySecretRotation(stack, "Rotation", {
    secret: target,
    rotationFunction: fn,
    enabled: true,
    automaticallyAfterDays: 30,
  });

  // `Template.fromStack` refuses an undeployable template, a dependency cycle
  // included, so this synthesis is the cycle proof.
  const template = assertions.Template.fromStack(stack).toJSON();
  const schedules = resourcesOfType(template, "AWS::SecretsManager::RotationSchedule");
  const policies = resourcesOfType(template, "AWS::IAM::Policy");
  assert.equal(schedules.length, 1);
  assert.equal(policies.length, 1, "the rotation role keeps one inline policy");
  // The role's policy names the secret, and the secret never depends on the
  // role: the only edge into the schedule is its invoke permission.
  const dependsOn = schedules[0][1].DependsOn ?? [];
  assert.equal(dependsOn.length, 1);
  assert.match(dependsOn[0], /SecretsManagerInvokePermission/);
});

test("the construct exposes the schedule it created, and nothing while the gate is closed", () => {
  const stack = stackWithEnv();
  const target = secret(stack);
  const fn = rotationFunction(stack);
  const rotation = new apptheory.AppTheorySecretRotation(stack, "Rotation", {
    secret: target,
    rotationFunction: fn,
    enabled: true,
    automaticallyAfterDays: 30,
  });

  assert.equal(typeof rotation.enabled, "boolean");
  assert.equal(rotation.schedule?.cfnResourceType, "AWS::SecretsManager::RotationSchedule");
  assert.equal(
    rotation.schedule,
    stack.node.findAll().find((child) => child instanceof secretsmanager.CfnRotationSchedule),
    "the exposed handle is the schedule the construct created",
  );
});
