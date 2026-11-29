const assert = require("node:assert/strict");
const test = require("node:test");

const cdk = require("aws-cdk-lib");
const assertions = require("aws-cdk-lib/assertions");

const apptheory = require("../lib");
const {
  MetricsInsightsSyntaxError,
  assertMetricsInsightsQuery,
} = require("./lib/metric-insights-grammar.cjs");

// The documented Metrics Insights grammar is the acceptance criterion for every
// query an AppTheory construct generates. These cases prove the validator is a
// real check and not a rubber stamp: each red control is a query that the
// documented language does not accept, and each is a shape this package used to
// emit or could plausibly emit.
//
// The validator also enforces the published quotation rule for reserved
// keywords, using the vendored list in `test/lib/metric-insights-reserved-keywords.json`
// rather than a hand-picked subset. `operation` and `method` are reserved
// keywords and both appear in AppTheory's own schemas, which is why the query
// builder quotes every identifier it emits.

test("the grammar accepts the documented query shapes", () => {
  const accepted = [
    "SELECT SUM(\"RefusalCount\") FROM SCHEMA(\"AppTheory\", \"service\", \"operation\", \"reason\") WHERE \"service\" = 'apptheory'",
    "SELECT SUM(\"RefusalCount\") FROM SCHEMA(\"AppTheory\", \"service\", \"operation\", \"reason\") WHERE \"service\" = 'theorymcp-events' AND \"reason\" = 'stale_seq'",
    "SELECT SUM(\"RequestCount\") FROM SCHEMA(\"AppTheory\", \"service\", \"method\", \"route\", \"status_class\", \"error_code\") WHERE \"service\" = 'orders' AND \"status_class\" = '5xx' AND \"error_code\" != ''",
    "SELECT MAX(CPUUtilization) FROM \"AWS/EC2\" WHERE InstanceType = 'c3.4xlarge'",
    "SELECT AVG(\"Duration\") FROM SCHEMA(\"AppTheory\", \"service\") GROUP BY service ORDER BY AVG() DESC LIMIT 10",
    "SELECT SUM(\"RefusalCount\") FROM SCHEMA(\"AppTheory\")",
    // Quoting is required for a reserved keyword, not for an ordinary
    // identifier, so the bare spelling of an ordinary key stays accepted. The
    // rejected shapes below are the ones the published rule forbids.
    "SELECT AVG(RequestCount) FROM SCHEMA(\"AppTheory\", service, reason) WHERE reason != ''",
  ];
  for (const query of accepted) {
    assert.doesNotThrow(() => assertMetricsInsightsQuery(query), query);
  }
});

test("the grammar rejects a reserved keyword that is not double-quoted", () => {
  // The rule is the published one: "If any of these words are in a namespace,
  // metric name, or label key in a query, you must enclose them in double quote
  // marks." `operation` and `method` are both on the list, and both appear in
  // AppTheory's own schemas.
  assert.throws(
    () =>
      assertMetricsInsightsQuery(
        "SELECT SUM(\"RefusalCount\") FROM SCHEMA(\"AppTheory\", \"service\", operation, \"reason\")",
      ),
    /reserved keyword "operation" must be double-quoted when used as a schema label key/,
  );
  assert.throws(
    () =>
      assertMetricsInsightsQuery(
        "SELECT SUM(\"RefusalCount\") FROM SCHEMA(\"AppTheory\", \"service\", \"reason\") " +
          "WHERE \"service\" = 'theorymcp-events' AND method = 'GET'",
      ),
    /reserved keyword "method" must be double-quoted when used as a WHERE label key/,
  );
});

test("the grammar rejects IN, which the documented language does not have", () => {
  assert.throws(
    () =>
      assertMetricsInsightsQuery(
        "SELECT SUM(\"RefusalCount\") FROM SCHEMA(\"AppTheory\", \"service\", \"operation\", \"reason\") " +
          "WHERE \"service\" = 'theorymcp-events' AND reason IN ('type_outside_prefix', 'stale_seq')",
      ),
    /label values must be single-quoted|expected a WHERE operator/,
  );
});

test("the grammar rejects OR, parentheses, and undocumented comparison operators", () => {
  assert.throws(
    () =>
      assertMetricsInsightsQuery(
        "SELECT SUM(\"RefusalCount\") FROM SCHEMA(\"AppTheory\", \"service\", \"operation\", \"reason\") " +
          "WHERE \"service\" = 'a' OR \"service\" = 'b'",
      ),
    /OR is not in the documented WHERE operator set/,
  );
  assert.throws(
    () =>
      assertMetricsInsightsQuery(
        "SELECT SUM(\"RefusalCount\") FROM SCHEMA(\"AppTheory\", \"service\", \"operation\", \"reason\") " +
          "WHERE (\"service\" = 'a')",
      ),
    /expected WHERE label key identifier/,
  );
  assert.throws(
    () =>
      assertMetricsInsightsQuery(
        "SELECT SUM(\"RefusalCount\") FROM SCHEMA(\"AppTheory\", \"service\", \"operation\", \"reason\") " +
          "WHERE reason > 'm'",
      ),
    /operator ">" is not in the documented WHERE operator set/,
  );
});

test("the grammar rejects unquoted label values and unknown aggregates", () => {
  assert.throws(
    () =>
      assertMetricsInsightsQuery(
        "SELECT SUM(\"RefusalCount\") FROM SCHEMA(\"AppTheory\", \"service\") WHERE service = theorymcp",
      ),
    /label values must be single-quoted/,
  );
  assert.throws(
    () =>
      assertMetricsInsightsQuery(
        "SELECT TOTAL(RefusalCount) FROM SCHEMA(\"AppTheory\", \"service\")",
      ),
    /expected an aggregate function in SELECT/,
  );
});

function refusalAlarmTemplate(props) {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");
  new apptheory.AppTheoryRefusalAlarm(stack, "RefusalAlarm", props);
  const resources = Object.values(
    assertions.Template.fromStack(stack).toJSON().Resources ?? {},
  );
  return resources.filter((resource) => resource.Type === "AWS::CloudWatch::Alarm");
}

function metricsInsightsExpressions(alarm) {
  return (alarm.Properties.Metrics ?? [])
    .filter((metric) => typeof metric.Expression === "string" && metric.Expression.includes("SELECT "))
    .map((metric) => metric.Expression);
}

function returnedExpression(alarm) {
  const entry = (alarm.Properties.Metrics ?? []).find((metric) => metric.ReturnData === true);
  assert.ok(entry, "the alarm must mark exactly one expression as return data");
  return entry;
}

test("a single configured reason synthesizes one query the grammar accepts", () => {
  const alarms = refusalAlarmTemplate({
    serviceName: "theorymcp-events",
    reasons: ["stale_seq"],
  });

  assert.equal(alarms.length, 1);
  const [alarm] = alarms;
  const expressions = metricsInsightsExpressions(alarm);
  assert.deepEqual(expressions, [
    "SELECT SUM(\"RefusalCount\") FROM SCHEMA(\"AppTheory\", \"service\", \"operation\", \"reason\") " +
      "WHERE \"service\" = 'theorymcp-events' AND \"reason\" = 'stale_seq'",
  ]);
  for (const expression of expressions) {
    assertMetricsInsightsQuery(expression);
  }
  assert.equal(returnedExpression(alarm).Expression, expressions[0]);
});

test("several configured reasons synthesize one accepted query each, summed", () => {
  const reasons = ["type_outside_prefix", "namespace_unknown", "stale_seq"];
  const alarms = refusalAlarmTemplate({
    serviceName: "theorymcp-events",
    reasons,
  });

  assert.equal(alarms.length, 1);
  const [alarm] = alarms;
  const expressions = metricsInsightsExpressions(alarm);
  assert.equal(expressions.length, reasons.length);
  for (const expression of expressions) {
    assertMetricsInsightsQuery(expression);
  }

  // Each configured reason is its own equality predicate. A single query cannot
  // express the set, because the documented grammar has no IN, OR or grouping.
  const queriedReasons = expressions.map((expression) => {
    const parsed = assertMetricsInsightsQuery(expression);
    const reasonPredicates = parsed.where.filter((predicate) => predicate.key === "reason");
    assert.equal(reasonPredicates.length, 1, expression);
    assert.equal(reasonPredicates[0].operator, "=");
    return reasonPredicates[0].value;
  });
  assert.deepEqual([...queriedReasons].sort(), [...reasons].sort());

  // The alarm evaluates the sum of the per-value queries, which is exact because
  // a refusal series carries exactly one reason.
  const returned = returnedExpression(alarm);
  assert.equal(returned.Expression, "refusal1 + refusal2 + refusal3");
  assert.deepEqual(
    (alarm.Properties.Metrics ?? [])
      .filter((metric) => metric.ReturnData !== true)
      .map((metric) => metric.Id),
    ["refusal1", "refusal2", "refusal3"],
  );
  assert.equal(returned.Period, undefined);
  for (const metric of (alarm.Properties.Metrics ?? []).filter((entry) => entry.ReturnData !== true)) {
    assert.equal(metric.Period, 300);
  }
});

test("an operation set and a reason set expand to the accepted query product", () => {
  const operations = ["event_state_produce", "event_state_consume"];
  const reasons = ["type_outside_prefix", "namespace_unknown", "stale_seq"];
  const alarms = refusalAlarmTemplate({
    serviceName: "theorymcp-events",
    operations,
    reasons,
  });

  const [alarm] = alarms;
  const expressions = metricsInsightsExpressions(alarm);
  assert.equal(expressions.length, operations.length * reasons.length);
  const pairs = new Set();
  for (const expression of expressions) {
    const parsed = assertMetricsInsightsQuery(expression);
    const operation = parsed.where.find((predicate) => predicate.key === "operation");
    const reason = parsed.where.find((predicate) => predicate.key === "reason");
    assert.ok(operation && reason, expression);
    pairs.add(`${operation.value}/${reason.value}`);
  }
  assert.deepEqual(
    [...pairs].sort(),
    operations
      .flatMap((operation) => reasons.map((reason) => `${operation}/${reason}`))
      .sort(),
  );
});

test("the refusal alarm refuses a filter set the metric math graph could not hold", () => {
  const reasons = Array.from({ length: 11 }, (_, index) => `reason_${index}`);
  assert.throws(
    () =>
      new apptheory.AppTheoryRefusalAlarm(new cdk.Stack(new cdk.App(), "S"), "RefusalAlarm", {
        serviceName: "theorymcp-events",
        reasons,
      }),
    /expand to 11 Metrics Insights queries.*at most 10 metrics/s,
  );
});

test("every observability alarm query is a documented Metrics Insights query", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");
  new apptheory.AppTheoryObservability(stack, "Observability", {
    serviceName: "orders",
    createDashboard: false,
  });
  const resources = Object.values(
    assertions.Template.fromStack(stack).toJSON().Resources ?? {},
  );
  const alarms = resources.filter((resource) => resource.Type === "AWS::CloudWatch::Alarm");
  assert.ok(alarms.length > 0);
  for (const alarm of alarms) {
    for (const expression of metricsInsightsExpressions(alarm)) {
      assert.doesNotThrow(() => assertMetricsInsightsQuery(expression), expression);
    }
  }
});

test("the parser reports the offending clause instead of accepting it", () => {
  assert.throws(
    () =>
      assertMetricsInsightsQuery(
        "SELECT SUM(\"RefusalCount\") FROM SCHEMA(\"AppTheory\", \"service\") WHERE \"service\" = 'a' LIMIT 501",
      ),
    (error) => error instanceof MetricsInsightsSyntaxError && /LIMIT must be between/.test(error.message),
  );
});
