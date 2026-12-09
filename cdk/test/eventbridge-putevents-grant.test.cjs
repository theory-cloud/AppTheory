// Residual row 75: an EventBridge rule's Lambda target gained a target and
// nothing else, so a handler that publishes back to the bus it is wired to had
// no events:PutEvents permission at all.
//
// The fix grants exactly one action on exactly one resource: `events:PutEvents`
// on the ARN of the bus the rule itself is attached to (the account default bus
// when no bus is passed, the explicit bus otherwise). These tests hold that
// pair, byte for byte, in both directions: the grant exists, and nothing else
// about the function's policies moved.
const assert = require("node:assert/strict");
const test = require("node:test");

const cdk = require("aws-cdk-lib");
const assertions = require("aws-cdk-lib/assertions");
const events = require("aws-cdk-lib/aws-events");
const lambda = require("aws-cdk-lib/aws-lambda");

const apptheory = require("../lib");

const DEFAULT_BUS_ARN = "arn:aws:events:us-east-1:998115851393:event-bus/default";

function stackWithEnv() {
  const app = new cdk.App();
  return new cdk.Stack(app, "Stack", { env: { account: "998115851393", region: "us-east-1" } });
}

function handler(stack) {
  return new lambda.Function(stack, "Handler", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler = async () => ({});"),
  });
}

/**
 * Render a resource entry to the ARN a deploy would evaluate.
 *
 * A composed ARN carries `aws-cdk-lib`'s partition pseudo parameter, so the
 * template holds an `Fn::Join` and the assertion compares the evaluated string:
 * that is the value IAM matches the publish against.
 */
function renderArn(value) {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(renderArn).join("");
  if (value && Array.isArray(value["Fn::Join"])) return renderArn(value["Fn::Join"][1]);
  if (value && value.Ref === "AWS::Partition") return "aws";
  return JSON.stringify(value);
}

function statementsWithActions(template, prefix) {
  const found = [];
  for (const [id, resource] of Object.entries(template.Resources ?? {})) {
    if (resource.Type !== "AWS::IAM::Policy" && resource.Type !== "AWS::IAM::Role") continue;
    const statements = resource.Type === "AWS::IAM::Policy"
      ? resource.Properties?.PolicyDocument?.Statement ?? []
      : resource.Properties?.Policies?.flatMap((policy) => policy.PolicyDocument?.Statement ?? []) ?? [];
    for (const statement of statements) {
      const actions = Array.isArray(statement.Action) ? statement.Action : [statement.Action];
      if (actions.some((action) => String(action).startsWith(prefix))) {
        const resources = statement.Resource === undefined
          ? []
          : Array.isArray(statement.Resource)
            ? statement.Resource
            : [statement.Resource];
        found.push({ id, actions, resources, effect: statement.Effect });
      }
    }
  }
  return found;
}

test("repro row 75: an event-pattern rule grants events:PutEvents on the default bus only", () => {
  const stack = stackWithEnv();
  const fn = handler(stack);
  new apptheory.AppTheoryEventBridgeRuleTarget(stack, "Rule", {
    handler: fn,
    eventPattern: { source: ["apptheory.example"], detailType: ["example.item.changed"] },
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const grants = statementsWithActions(template, "events:");
  assert.equal(grants.length, 1, `expected exactly one EventBridge statement, got ${JSON.stringify(grants)}`);
  const [grant] = grants;
  assert.equal(grant.effect, "Allow");
  assert.deepEqual(grant.actions, ["events:PutEvents"], "the grant must be exactly events:PutEvents");
  assert.equal(grant.resources.length, 1, "the grant must name exactly one resource");
  assert.equal(
    renderArn(grant.resources[0]),
    DEFAULT_BUS_ARN,
    "the grant must name exactly the rule's bus ARN",
  );

  // No widening anywhere in the synthesized template's EventBridge statements.
  const rendered = JSON.stringify(template);
  assert.doesNotMatch(rendered, /events:\*/);
  assert.doesNotMatch(rendered, /"events:PutEvents"[\s\S]{0,200}"Resource":\s*"\*"/);
});

test("repro row 75: an explicit bus grants that bus's ARN, never the default one", () => {
  const stack = stackWithEnv();
  const fn = handler(stack);
  const bus = new apptheory.AppTheoryEventBridgeBus(stack, "Bus", { eventBusName: "apptheory-demo" });
  new apptheory.AppTheoryEventBridgeRuleTarget(stack, "Rule", {
    handler: fn,
    eventBus: bus.eventBus,
    eventPattern: { source: ["apptheory.example"] },
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const grants = statementsWithActions(template, "events:PutEvents");
  assert.equal(grants.length, 1, `expected exactly one PutEvents statement, got ${JSON.stringify(grants)}`);
  assert.deepEqual(grants[0].actions, ["events:PutEvents"]);
  assert.deepEqual(
    stack.resolve(grants[0].resources[0]),
    stack.resolve(bus.eventBus.eventBusArn),
    "the grant must name the bus the rule is attached to",
  );
  assert.equal(
    JSON.stringify(grants[0].resources).includes("default"),
    false,
    "a rule on a custom bus must not be granted the default bus",
  );
});

test("control row 75: the schedule-only handler grants the same exact pair", () => {
  const stack = stackWithEnv();
  const fn = handler(stack);
  new apptheory.AppTheoryEventBridgeHandler(stack, "Schedule", {
    handler: fn,
    schedule: events.Schedule.rate(cdk.Duration.minutes(5)),
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const grants = statementsWithActions(template, "events:");
  assert.equal(grants.length, 1, `expected exactly one EventBridge statement, got ${JSON.stringify(grants)}`);
  assert.deepEqual(grants[0].actions, ["events:PutEvents"]);
  assert.equal(grants[0].resources.length, 1);
  assert.equal(renderArn(grants[0].resources[0]), DEFAULT_BUS_ARN);
});

test("control row 75: the rule and its target are still synthesized as before", () => {
  const stack = stackWithEnv();
  const fn = handler(stack);
  new apptheory.AppTheoryEventBridgeRuleTarget(stack, "Rule", {
    handler: fn,
    ruleName: "apptheory-demo-rule",
    eventPattern: { source: ["apptheory.example"] },
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  const rules = Object.entries(template.Resources ?? {}).filter(([, resource]) => resource.Type === "AWS::Events::Rule");
  assert.equal(rules.length, 1, "the construct still declares exactly one rule");
  assert.equal(rules[0][1].Properties.Name, "apptheory-demo-rule");
  assert.equal(rules[0][1].Properties.Targets.length, 1, "the construct still adds exactly one target");
  // The Lambda permission the target needs is unchanged: the fix adds the
  // publish grant, it does not reshape the invoke permission.
  const permissions = Object.values(template.Resources ?? {}).filter(
    (resource) => resource.Type === "AWS::Lambda::Permission",
  );
  assert.equal(permissions.length, 1);
  assert.equal(permissions[0].Properties.Action, "lambda:InvokeFunction");
  assert.equal(permissions[0].Properties.Principal, "events.amazonaws.com");
});

test("control row 75: an explicit opt-out synthesizes no EventBridge grant", () => {
  const stack = stackWithEnv();
  const fn = handler(stack);
  new apptheory.AppTheoryEventBridgeRuleTarget(stack, "Rule", {
    handler: fn,
    eventPattern: { source: ["apptheory.example"] },
    grantPutEvents: false,
  });

  const template = assertions.Template.fromStack(stack).toJSON();
  assert.deepEqual(statementsWithActions(template, "events:"), [], "the opt-out must synthesize no grant");
});
