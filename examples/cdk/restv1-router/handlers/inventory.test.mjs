// The inventory handler's own checks, run with `node --test`.
//
// The example is reference curriculum: a reader copies the handler into a real
// REST API. Three properties therefore have to hold here, not in prose:
//
//   1. The stored identity of a record is the path's, never the body's. A client
//      that sends `{"id": "..."}` either agrees with the path or is refused; it
//      can never move the record it just wrote. Mass assignment is how a copy of
//      this example hands a caller control of a server-derived key.
//   2. A malformed body is a deliberate 4xx. An unhandled JSON.parse throws out
//      of the handler, which API Gateway turns into a 502 and which no caller can
//      distinguish from an outage.
//   3. A write that is refused changes nothing.
//
// The authorizer posture is documented in the README and in the stack: these
// routes run behind an anonymous route because the example is about routing. A
// copy must attach an authorizer, and the handler does not pretend otherwise.

import assert from "node:assert/strict";
import { test } from "node:test";

import { handler } from "./inventory.mjs";

function event(method, id, body) {
  return {
    httpMethod: method,
    pathParameters: { id },
    body: body === undefined ? null : body,
  };
}

function body(response) {
  return response.body === "" ? null : JSON.parse(response.body);
}

test("repro_AT_2_path_identity_is_server_derived_on_PUT", async () => {
  // A body without an id updates the record the path names, and the stored
  // identity stays the path's.
  const updated = await handler(event("PUT", "item-1", JSON.stringify({ name: "Renamed", quantity: 7 })));
  assert.equal(updated.statusCode, 200);
  assert.equal(body(updated).id, "item-1");
  const stored = body(await handler(event("GET", "item-1")));
  assert.equal(stored.id, "item-1", "the stored identity must be the path's");
  assert.equal(stored.name, "Renamed", "the rest of the body updates the record");
  assert.equal(stored.quantity, 7);

  // A body that names another identity is refused, and nothing is created under
  // the client-supplied identity either.
  const conflicting = await handler(
    event("PUT", "item-1", JSON.stringify({ id: "attacker-chosen", name: "Hijacked" })),
  );
  assert.equal(conflicting.statusCode, 400, "a body that names another identity is a client error");
  const smuggled = await handler(event("GET", "attacker-chosen"));
  assert.equal(smuggled.statusCode, 404, "the client-supplied id must not become a record key");
  const after = body(await handler(event("GET", "item-1")));
  assert.equal(after.id, "item-1");
  assert.equal(after.name, "Renamed", "a refused write must not change the stored record");
});

test("repro_AT_2_conflicting_body_id_is_refused", async () => {
  const response = await handler(
    event("PUT", "item-2", JSON.stringify({ id: "someone-else", name: "Conflicting" })),
  );
  assert.equal(response.statusCode, 400, "a body that names another identity is a client error");
  const stored = body(await handler(event("GET", "item-2")));
  assert.equal(stored.name, "Widget B", "a refused write must not change the stored record");
});

test("repro_AT_2_malformed_json_is_a_deliberate_4xx", async () => {
  let response;
  try {
    response = await handler(event("PUT", "item-3", '{"name": "unterminated"'));
  } catch (error) {
    assert.fail(`the handler threw instead of answering 4xx: ${error.message}`);
  }
  assert.equal(response.statusCode, 400, "malformed JSON is a client error, not a 502");
  assert.match(String(response.headers["Content-Type"]), /application\/json/);
  assert.ok(body(response).error, "the refusal carries a machine-readable error");
  const stored = body(await handler(event("GET", "item-3")));
  assert.equal(stored.name, "Gadget C", "a malformed body must not change the stored record");
});

test("repro_AT_2_non_object_json_is_refused", async () => {
  for (const raw of ['"a string"', "[1,2,3]", "42", "null"]) {
    const response = await handler(event("PUT", "item-1", raw));
    assert.equal(response.statusCode, 400, `${raw} must be refused as a client error`);
    assert.ok(body(response).error, `${raw} must carry a machine-readable error`);
  }
});

test("repro_AT_2_matching_body_id_is_accepted", async () => {
  const response = await handler(
    event("PUT", "item-9", JSON.stringify({ id: "item-9", name: "New", quantity: 3 })),
  );
  assert.equal(response.statusCode, 200);
  assert.equal(body(response).id, "item-9");
  const stored = body(await handler(event("GET", "item-9")));
  assert.equal(stored.name, "New");
});

test("repro_AT_2_missing_path_identity_is_a_client_error", async () => {
  const noPath = await handler({ httpMethod: "PUT", pathParameters: {}, body: "{}" });
  assert.equal(noPath.statusCode, 400, "a write with no path identity is refused");
  const blank = await handler(event("PUT", "   ", "{}"));
  assert.equal(blank.statusCode, 400, "a blank path identity is refused");
});
