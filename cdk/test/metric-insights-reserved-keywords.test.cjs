const assert = require("node:assert/strict");
const test = require("node:test");

const cdk = require("aws-cdk-lib");
const assertions = require("aws-cdk-lib/assertions");

const apptheory = require("../lib");
const {
  RESERVED_KEYWORDS,
  RESERVED_KEYWORDS_RETRIEVED,
  RESERVED_KEYWORDS_SOURCE,
  assertMetricsInsightsQuery,
  isReservedKeyword,
  unquotedIdentifiers,
} = require("./lib/metric-insights-grammar.cjs");

// CloudWatch Metrics Insights reserves a long list of words: "If any of these
// words are in a namespace, metric name, or label key in a query, you must
// enclose them in double quote marks. Reserved keywords are not case sensitive."
//
// `OPERATION` and `METHOD` are both on that list, and so are `PATH`, `TYPE`,
// `STATE`, `SOURCE`, `ERROR`, `RESULT`, and `REQUEST`. AppTheory's own schemas
// name `operation` and `method`, so an unquoted label key is not a hypothetical
// style quibble: it is a query the service does not accept, over an alarm that
// then never fires.
//
// The fix is one rule rather than a quoted subset — the query builder quotes
// every identifier it emits, in `SELECT`, in `SCHEMA(...)`, and in `WHERE` — and
// these cases hold it to that. The red controls below are the shapes this
// package emitted before the fix.

test("the vendored reserved keyword list is the published list, with its source", () => {
  assert.equal(
    RESERVED_KEYWORDS_SOURCE,
    "https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/cloudwatch-metrics-insights-reserved-keywords.html",
  );
  assert.match(RESERVED_KEYWORDS_RETRIEVED, /^\d{4}-\d{2}-\d{2}$/);
  assert.ok(
    RESERVED_KEYWORDS.size >= 900,
    `expected the full published list, found ${RESERVED_KEYWORDS.size} keywords`,
  );

  // Spot-check the words the findings named, plus the neighbours the published
  // page lists alongside them. A truncated or hand-typed list would miss these.
  for (const keyword of [
    "OPERATION",
    "METHOD",
    "PATH",
    "TYPE",
    "STATE",
    "SOURCE",
    "ERROR",
    "RESULT",
    "REQUEST",
    "VALUE",
    "KEY",
  ]) {
    assert.ok(RESERVED_KEYWORDS.has(keyword), `${keyword} must be in the vendored list`);
    assert.ok(isReservedKeyword(keyword.toLowerCase()), "the list is not case sensitive");
  }

  // The AppTheory schemas: two reserved label keys, four ordinary ones. The
  // distinction is exactly why quoting one hand-picked list of keys is the
  // wrong fix, and quoting every key is the right one.
  for (const keyword of ["operation", "method"]) {
    assert.ok(isReservedKeyword(keyword), `${keyword} must be reserved`);
  }
  for (const identifier of ["service", "reason", "route", "status_class", "error_code"]) {
    assert.equal(isReservedKeyword(identifier), false, `${identifier} must not be reserved`);
  }
});

test("the validator rejects an unquoted reserved keyword in every identifier position", () => {
  assert.throws(
    () =>
      assertMetricsInsightsQuery(
        "SELECT SUM(RefusalCount) FROM SCHEMA(\"AppTheory\", service, operation, reason)",
      ),
    /reserved keyword "operation" must be double-quoted when used as a schema label key/,
  );
  assert.throws(
    () =>
      assertMetricsInsightsQuery(
        "SELECT SUM(RefusalCount) FROM SCHEMA(\"AppTheory\", \"service\", \"operation\", \"reason\") " +
          "WHERE \"service\" = 'theorymcp-events' AND operation = 'event_state_produce'",
      ),
    /reserved keyword "operation" must be double-quoted when used as a WHERE label key/,
  );
  assert.throws(
    () =>
      assertMetricsInsightsQuery(
        "SELECT SUM(\"RefusalCount\") FROM SCHEMA(\"AppTheory\", \"service\", \"operation\", \"reason\") " +
          "GROUP BY operation",
      ),
    /reserved keyword "operation" must be double-quoted when used as a GROUP BY label key/,
  );
  assert.throws(
    () => assertMetricsInsightsQuery("SELECT SUM(ERROR) FROM SCHEMA(\"AppTheory\", \"service\")"),
    /reserved keyword "ERROR" must be double-quoted when used as a metric name/,
  );
  assert.throws(
    () => assertMetricsInsightsQuery('SELECT SUM("RefusalCount") FROM error'),
    /reserved keyword "error" must be double-quoted when used as a namespace/,
  );

  // Quoted, every one of those is accepted — quoting an identifier is always
  // legal, which is what makes "quote everything" a safe rule to emit.
  assert.doesNotThrow(() =>
    assertMetricsInsightsQuery(
      "SELECT SUM(\"RefusalCount\") FROM SCHEMA(\"AppTheory\", \"service\", \"operation\", \"reason\") " +
        "WHERE \"service\" = 'theorymcp-events' AND \"operation\" = 'event_state_produce'",
    ),
  );
  assert.doesNotThrow(() =>
    assertMetricsInsightsQuery(
      "SELECT AVG(\"RequestCount\") FROM SCHEMA(\"AppTheory\", \"service\", \"method\") GROUP BY \"method\"",
    ),
  );
});

test("the vendored list — not a hand-picked subset — drives the rejection", () => {
  // Every keyword on the published list is rejected unquoted, in each position a
  // query can name one. This is the control that a two-entry allow-list could
  // not pass.
  const spellableUnquoted = /^[A-Za-z_][A-Za-z0-9_]*$/;
  let rejectedAsReserved = 0;
  for (const keyword of RESERVED_KEYWORDS) {
    const lowered = keyword.toLowerCase();
    assert.doesNotThrow(
      () =>
        assertMetricsInsightsQuery(
          `SELECT SUM("${lowered}") FROM SCHEMA("AppTheory", "${lowered}") WHERE "${lowered}" = 'x'`,
        ),
      `${lowered} must be accepted when quoted`,
    );
    if (!spellableUnquoted.test(lowered)) {
      // `END-EXEC` cannot be written bare at all; the tokenizer rejects the
      // hyphen before the reserved-keyword rule is reached. Quoting it, above,
      // is the only spelling.
      assert.throws(
        () =>
          assertMetricsInsightsQuery(
            `SELECT SUM("RefusalCount") FROM SCHEMA("AppTheory", ${lowered})`,
          ),
        undefined,
        `${lowered} must not parse unquoted`,
      );
      continue;
    }
    assert.throws(
      () => assertMetricsInsightsQuery(`SELECT SUM("RefusalCount") FROM SCHEMA("AppTheory", ${lowered})`),
      /must be double-quoted/,
      `${lowered} must be rejected unquoted in SCHEMA`,
    );
    assert.throws(
      () =>
        assertMetricsInsightsQuery(
          `SELECT SUM("RefusalCount") FROM SCHEMA("AppTheory", "service") WHERE ${lowered} = 'x'`,
        ),
      /must be double-quoted/,
      `${lowered} must be rejected unquoted in WHERE`,
    );
    assert.throws(
      () => assertMetricsInsightsQuery(`SELECT SUM(${lowered}) FROM SCHEMA("AppTheory", "service")`),
      /must be double-quoted/,
      `${lowered} must be rejected unquoted as a metric name`,
    );
    rejectedAsReserved += 1;
  }
  assert.equal(rejectedAsReserved, RESERVED_KEYWORDS.size - 1);
});

function alarmExpressionsOf(stack) {
  const resources = Object.values(assertions.Template.fromStack(stack).toJSON().Resources ?? {});
  const alarms = resources.filter((resource) => resource.Type === "AWS::CloudWatch::Alarm");
  assert.ok(alarms.length > 0, "expected at least one alarm");
  return alarms.flatMap((alarm) =>
    (alarm.Properties.Metrics ?? [])
      .filter((metric) => typeof metric.Expression === "string" && metric.Expression.includes("SELECT "))
      .map((metric) => metric.Expression),
  );
}

test("the refusal alarm quotes every identifier it emits", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");
  new apptheory.AppTheoryRefusalAlarm(stack, "RefusalAlarm", {
    serviceName: "theorymcp-events",
    operations: ["event_state_produce", "event_state_consume"],
    reasons: ["stale_seq"],
  });

  const expressions = alarmExpressionsOf(stack);
  assert.equal(expressions.length, 2);
  for (const expression of expressions) {
    const parsed = assertMetricsInsightsQuery(expression);
    assert.deepEqual(unquotedIdentifiers(parsed), [], expression);
    // The two label keys the published list reserves are quoted like the rest,
    // in SCHEMA and in WHERE, because the builder quotes everything.
    assert.ok(
      parsed.source.dimensionIdentifiers.every((identifier) => identifier.quoted),
      expression,
    );
    assert.ok(parsed.where.every((predicate) => predicate.keyQuoted), expression);
    assert.equal(parsed.metricNameQuoted, true, expression);
    assert.equal(parsed.source.namespaceQuoted, true, expression);
  }

  // Pinned once, so a diff to the emitted shape is visible in review.
  assert.deepEqual(expressions, [
    'SELECT SUM("RefusalCount") FROM SCHEMA("AppTheory", "service", "operation", "reason") ' +
      'WHERE "service" = \'theorymcp-events\' AND "operation" = \'event_state_produce\' AND "reason" = \'stale_seq\'',
    'SELECT SUM("RefusalCount") FROM SCHEMA("AppTheory", "service", "operation", "reason") ' +
      'WHERE "service" = \'theorymcp-events\' AND "operation" = \'event_state_consume\' AND "reason" = \'stale_seq\'',
  ]);
});

test("the default request alarms quote every identifier they emit", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");
  new apptheory.AppTheoryObservability(stack, "Observability", {
    serviceName: "orders",
    alarmDimensions: {
      service: "orders",
      method: "GET",
      route: "/orders",
      statusClass: "5xx",
      errorCode: "app.internal",
    },
    createDashboard: false,
  });

  const expressions = alarmExpressionsOf(stack);
  assert.equal(expressions.length, 2);
  for (const expression of expressions) {
    const parsed = assertMetricsInsightsQuery(expression);
    assert.deepEqual(unquotedIdentifiers(parsed), [], expression);
    assert.ok(parsed.where.some((predicate) => predicate.key === "method"), expression);
    assert.equal(parsed.metricNameQuoted, true, expression);
  }

  // `method` is the reserved key this schema names, and it is quoted in SCHEMA
  // and in WHERE alike.
  assert.deepEqual(expressions.sort(), [
    'SELECT MAX("RequestDuration") FROM SCHEMA("AppTheory", "service", "method", "route", "status_class", "error_code") ' +
      'WHERE "service" = \'orders\' AND "method" = \'GET\' AND "route" = \'/orders\' AND "status_class" = \'5xx\' AND "error_code" = \'app.internal\'',
    'SELECT SUM("RequestErrors") FROM SCHEMA("AppTheory", "service", "method", "route", "status_class", "error_code") ' +
      'WHERE "service" = \'orders\' AND "method" = \'GET\' AND "route" = \'/orders\' AND "status_class" = \'5xx\' AND "error_code" = \'app.internal\'',
  ]);
});
