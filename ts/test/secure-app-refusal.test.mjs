import test from "node:test";
import assert from "node:assert/strict";

import { Public, SecureApp } from "../dist/index.js";

function capture() {
  const metrics = [];
  const app = new SecureApp({
    tier: "p2",
    observability: {
      metric: (record) => metrics.push(record),
    },
  });
  return { app, metrics };
}

// The refusal recorder has to be reachable from the closed-by-default surface.
// A developer adding refusal recording to a SecureApp handler calls it on the
// app in hand; when the facade does not expose it the call throws inside the
// handler and the request answers 500 with no refusal metric recorded — a
// refusal recorded as a server error, which is the one thing the primitive
// exists to prevent.
test("a SecureApp handler can record a refusal and answer its 409", async () => {
  const { app, metrics } = capture();
  app.post(
    "/event-state/consume",
    async () => {
      app.recordRefusal("event_state_consume", "stale_seq");
      return { status: 409, headers: {}, cookies: [], body: "stale_sequence" };
    },
    Public(),
  );

  const response = await app.serve({
    method: "POST",
    path: "/event-state/consume",
    headers: {},
    body: "",
  });

  assert.equal(response.status, 409);
  const refusals = metrics.filter((record) => record.name === "apptheory.refusal");
  assert.equal(refusals.length, 1);
  assert.deepEqual(refusals[0].tags, {
    operation: "event_state_consume",
    reason: "stale_seq",
  });
});

test("the SecureApp recorder bounds labels exactly as the core app does", async () => {
  const { app, metrics } = capture();

  app.recordRefusal("  Event_State_Produce  ", "Type_Outside_Prefix");
  app.recordRefusal("", "   ");
  app.recordRefusal("events/produce/tenant-3f9a1c", "type_outside_prefix:corp.orders/v2");

  const refusals = metrics.filter((record) => record.name === "apptheory.refusal");
  assert.deepEqual(
    refusals.map((record) => record.tags),
    [
      { operation: "event_state_produce", reason: "type_outside_prefix" },
      { operation: "unspecified", reason: "unspecified" },
      { operation: "invalid", reason: "invalid" },
    ],
  );
});

test("the SecureApp recorder is a no-op without a metric hook", () => {
  const app = new SecureApp({ tier: "p0" });
  app.recordRefusal("event_state_consume", "stale_seq");
});

test("a nil refusal reason cannot smuggle a dimension into the secure path", async () => {
  const { app, metrics } = capture();
  app.recordRefusal("event_state_consume", undefined);

  const [record] = metrics.filter((entry) => entry.name === "apptheory.refusal");
  assert.deepEqual(Object.keys(record.tags).sort(), ["operation", "reason"]);
  assert.equal(record.tags.reason, "unspecified");
});
