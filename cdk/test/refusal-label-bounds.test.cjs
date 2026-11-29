const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const cdk = require("aws-cdk-lib");
const assertions = require("aws-cdk-lib/assertions");

const apptheory = require("../lib");
const {
  REFUSAL_LABEL_INVALID,
  REFUSAL_LABEL_MAX_LENGTH,
  REFUSAL_LABEL_UNSPECIFIED,
  boundedRefusalLabel,
  boundedRefusalLabels,
} = require("../lib/internal/refusal-labels");
const { assertMetricsInsightsQuery } = require("./lib/metric-insights-grammar.cjs");

const REPO_ROOT = path.join(__dirname, "..", "..");
const REFUSAL_FIXTURES = [
  "contract-tests/fixtures/observability/refusal-metric.json",
  "contract-tests/fixtures/observability/refusal-metric-bounded-labels.json",
];
const RUNNERS = [
  "contract-tests/runners/go/apptheory_p2.go",
  "contract-tests/runners/ts/run.cjs",
  "contract-tests/runners/py/run.py",
];

function readFixture(relativePath) {
  return JSON.parse(fs.readFileSync(path.join(REPO_ROOT, relativePath), "utf8"));
}

/** The dimension values of the refusal EMF record the runtime actually emitted. */
function emittedRefusalDimensions(fixture) {
  const line = (fixture.expect?.emf_logs ?? []).find((entry) =>
    String(entry).includes("RefusalCount"),
  );
  assert.ok(line, `fixture ${fixture.id} must pin a refusal EMF record`);
  const envelope = JSON.parse(line);
  const dimensions = envelope._aws.CloudWatchMetrics[0].Dimensions[0];
  assert.deepEqual(dimensions, ["service", "operation", "reason"]);
  return { operation: envelope.operation, reason: envelope.reason };
}

/**
 * The literal operands each contract runner feeds to the refusal recorder for a
 * fixture handler.
 *
 * The fixture names the handler; the runner source is what the three languages
 * actually pass. Reading both is what makes this a cross-check instead of a
 * restatement: the fixture pins the emitted label, the runner pins the declared
 * constant, and the construct has to reconcile them.
 */
function runnerRefusalLiterals(relativePath, handlerNames) {
  const source = fs.readFileSync(path.join(REPO_ROOT, relativePath), "utf8");
  const call = /(?:record_refusal|RecordRefusal|recordRefusal)\(\s*"([^"]*)"\s*,\s*"([^"]*)"\s*\)/g;
  const found = [];
  let match;
  while ((match = call.exec(source)) !== null) {
    const before = source.slice(0, match.index);
    let owner = null;
    let ownerIndex = -1;
    for (const handler of handlerNames) {
      const at = before.lastIndexOf(handler);
      if (at > ownerIndex) {
        ownerIndex = at;
        owner = handler;
      }
    }
    if (owner === null) continue;
    found.push({ handler: owner, operation: match[1], reason: match[2] });
  }
  return found;
}

function refusalAlarmExpressions(props) {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack");
  new apptheory.AppTheoryRefusalAlarm(stack, "RefusalAlarm", props);
  const resources = Object.values(
    assertions.Template.fromStack(stack).toJSON().Resources ?? {},
  );
  const alarm = resources.find((resource) => resource.Type === "AWS::CloudWatch::Alarm");
  assert.ok(alarm, "the construct must synthesize an alarm");
  return {
    returned: (alarm.Properties.Metrics ?? []).find((metric) => metric.ReturnData === true),
    queries: (alarm.Properties.Metrics ?? [])
      .filter((metric) => typeof metric.Expression === "string" && metric.Expression.includes("SELECT "))
      .map((metric) => metric.Expression),
  };
}

const fixtures = REFUSAL_FIXTURES.map(readFixture);
const handlers = fixtures.map((fixture) => fixture.setup.routes[0].handler);

test("the construct bounds a label exactly as the runtime does", async () => {
  // The runtime implementation is the source of truth; compare against the real
  // one instead of trusting the copy in this package.
  const runtime = await import(
    path.join(REPO_ROOT, "ts", "dist", "internal", "refusal-metric.js")
  );

  const cases = [
    "stale_seq",
    "Stale_Seq",
    "  Event_State_Consume  ",
    "TYPE_OUTSIDE_PREFIX",
    "",
    "   ",
    "auth/invalid_token",
    "type_outside_prefix:corp.orders/v2",
    "events/produce/tenant-3f9a1c",
    "stale seq",
    "stale.seq",
    "stale-seq",
    "stale:seq",
    "é",
    "a".repeat(REFUSAL_LABEL_MAX_LENGTH),
    "a".repeat(REFUSAL_LABEL_MAX_LENGTH + 1),
    "A".repeat(REFUSAL_LABEL_MAX_LENGTH + 1),
  ];
  for (const value of cases) {
    assert.equal(
      boundedRefusalLabel(value),
      runtime.boundedRefusalLabel(value),
      `label ${JSON.stringify(value)} must bound identically in the construct and the runtime`,
    );
  }

  // The documented sentinels are the ones the runtime emits.
  assert.equal(boundedRefusalLabel(""), runtime.REFUSAL_LABEL_UNSPECIFIED);
  assert.equal(boundedRefusalLabel("no/slashes"), runtime.REFUSAL_LABEL_INVALID);
  assert.equal(REFUSAL_LABEL_UNSPECIFIED, "unspecified");
  assert.equal(REFUSAL_LABEL_INVALID, "invalid");
});

test("a configured filter literal names the series the fixtures prove the runtime emits", () => {
  for (const runner of RUNNERS) {
    const literals = runnerRefusalLiterals(runner, handlers);
    assert.equal(
      literals.length,
      fixtures.length,
      `${runner} must feed exactly one refusal call per refusal fixture`,
    );

    for (const literal of literals) {
      const fixture = fixtures.find(
        (candidate) => candidate.setup.routes[0].handler === literal.handler,
      );
      assert.ok(fixture, `${runner} names an unknown handler ${literal.handler}`);
      const emitted = emittedRefusalDimensions(fixture);

      assert.equal(
        boundedRefusalLabel(literal.operation),
        emitted.operation,
        `${runner} operation ${JSON.stringify(literal.operation)} must bound to the emitted fixture label`,
      );
      assert.equal(
        boundedRefusalLabel(literal.reason),
        emitted.reason,
        `${runner} reason ${JSON.stringify(literal.reason)} must bound to the emitted fixture label`,
      );

      // And the alarm the application would configure with the same constants has
      // to query exactly those emitted values.
      const { queries } = refusalAlarmExpressions({
        serviceName: "theorymcp-events",
        operations: [literal.operation],
        reasons: [literal.reason],
      });
      assert.equal(queries.length, 1, queries.join("\n"));
      const parsed = assertMetricsInsightsQuery(queries[0]);
      assert.equal(
        parsed.where.find((predicate) => predicate.key === "operation").value,
        emitted.operation,
        queries[0],
      );
      assert.equal(
        parsed.where.find((predicate) => predicate.key === "reason").value,
        emitted.reason,
        queries[0],
      );
    }
  }
});

test("a mixed-case constant with the same value is one series and one query", () => {
  const { queries } = refusalAlarmExpressions({
    serviceName: "theorymcp-events",
    reasons: ["stale_seq", "Stale_Seq", "  STALE_SEQ  "],
  });
  assert.deepEqual(queries, [
    "SELECT SUM(\"RefusalCount\") FROM SCHEMA(\"AppTheory\", \"service\", \"operation\", \"reason\") " +
      "WHERE \"service\" = 'theorymcp-events' AND \"reason\" = 'stale_seq'",
  ]);
});

test("a blank configured value names the unspecified series instead of widening the alarm", () => {
  assert.deepEqual(boundedRefusalLabels(["   "]), [REFUSAL_LABEL_UNSPECIFIED]);
  assert.deepEqual(boundedRefusalLabels(["", "  "]), [REFUSAL_LABEL_UNSPECIFIED]);

  const { queries } = refusalAlarmExpressions({
    serviceName: "theorymcp-events",
    reasons: ["   "],
  });
  assert.deepEqual(queries, [
    "SELECT SUM(\"RefusalCount\") FROM SCHEMA(\"AppTheory\", \"service\", \"operation\", \"reason\") " +
      "WHERE \"service\" = 'theorymcp-events' AND \"reason\" = 'unspecified'",
  ]);

  // An unset prop is still the only shape that means "every value".
  const unfiltered = refusalAlarmExpressions({ serviceName: "theorymcp-events" });
  assert.deepEqual(unfiltered.queries, [
    "SELECT SUM(\"RefusalCount\") FROM SCHEMA(\"AppTheory\", \"service\", \"operation\", \"reason\") " +
      "WHERE \"service\" = 'theorymcp-events'",
  ]);
});

test("literals that bound to invalid are queried as the invalid series", () => {
  const { queries } = refusalAlarmExpressions({
    serviceName: "theorymcp-events",
    operations: ["events/produce/tenant-3f9a1c"],
    reasons: ["type_outside_prefix:corp.orders/v2"],
  });
  assert.deepEqual(queries, [
    "SELECT SUM(\"RefusalCount\") FROM SCHEMA(\"AppTheory\", \"service\", \"operation\", \"reason\") " +
      "WHERE \"service\" = 'theorymcp-events' AND \"operation\" = 'invalid' AND \"reason\" = 'invalid'",
  ]);
});

test("the fixture-emitted labels are themselves canonical", () => {
  // A fixture that pinned a non-canonical emitted value would mean the runtime
  // emits a label its own bounding rule would reject, and every alarm filter
  // derived from it would be wrong in the other direction.
  for (const fixture of fixtures) {
    const emitted = emittedRefusalDimensions(fixture);
    for (const value of Object.values(emitted)) {
      assert.equal(
        boundedRefusalLabel(value),
        value,
        `fixture ${fixture.id} pins non-canonical label ${JSON.stringify(value)}`,
      );
    }
  }
});
