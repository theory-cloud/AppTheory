import test from "node:test";
import assert from "node:assert/strict";

import { App } from "../dist/index.js";

function capture() {
  const metrics = [];
  const app = new App({
    observability: {
      metric: (record) => metrics.push(record),
    },
  });
  return { app, metrics };
}

test("recordRefusal emits one bounded refusal metric", () => {
  const { app, metrics } = capture();

  app.recordRefusal("event_state_consume", "stale_seq");

  assert.equal(metrics.length, 1);
  const [record] = metrics;
  assert.equal(record.name, "apptheory.refusal");
  assert.equal(record.value, 1);
  assert.equal(record.durationMs, 0);
  assert.deepEqual(record.tags, {
    operation: "event_state_consume",
    reason: "stale_seq",
  });
});

test("recordRefusal dimensions only on operation and reason", () => {
  const { app, metrics } = capture();

  app.recordRefusal("event_state_produce", "type_outside_prefix");

  const [record] = metrics;
  assert.deepEqual(Object.keys(record.tags).sort(), ["operation", "reason"]);
  for (const forbidden of [
    "tenant_id",
    "tenant",
    "request_id",
    "event_id",
    "path",
    "id",
  ]) {
    assert.equal(
      Object.prototype.hasOwnProperty.call(record.tags, forbidden),
      false,
      `refusal metric must not dimension on ${forbidden}`,
    );
  }
});

test("recordRefusal bounds labels so request-derived values cannot mint series", () => {
  const cases = [
    {
      operation: "  Event_State_Consume  ",
      reason: "Stale_Seq",
      wantOperation: "event_state_consume",
      wantReason: "stale_seq",
    },
    {
      operation: "",
      reason: "   ",
      wantOperation: "unspecified",
      wantReason: "unspecified",
    },
    {
      operation: "events/produce/tenant-3f9a1c",
      reason: "type_outside_prefix:corp.orders/v2",
      wantOperation: "invalid",
      wantReason: "invalid",
    },
    {
      operation: "events/produce",
      reason: "type outside prefix",
      wantOperation: "invalid",
      wantReason: "invalid",
    },
    {
      operation: "event_state_çonsume",
      reason: "stale_seq",
      wantOperation: "invalid",
      wantReason: "stale_seq",
    },
    {
      operation: "a".repeat(65),
      reason: "stale_seq",
      wantOperation: "invalid",
      wantReason: "stale_seq",
    },
    {
      operation: "a".repeat(64),
      reason: "stale_seq",
      wantOperation: "a".repeat(64),
      wantReason: "stale_seq",
    },
  ];

  for (const tc of cases) {
    const { app, metrics } = capture();
    app.recordRefusal(tc.operation, tc.reason);
    assert.equal(metrics.length, 1);
    assert.deepEqual(metrics[0].tags, {
      operation: tc.wantOperation,
      reason: tc.wantReason,
    });
  }
});

test("recordRefusal is a no-op without a metric hook", () => {
  const app = new App();
  app.recordRefusal("event_state_consume", "stale_seq");
});
