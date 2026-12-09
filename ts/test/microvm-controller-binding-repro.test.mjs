import test from "node:test";
import assert from "node:assert/strict";

import {
  MICROVM_ERROR_TENANT_BINDING_VIOLATION,
  MicroVMCommand,
  createApp,
  createFakeMicroVMProvider,
  createMemoryMicroVMSessionRegistry,
  createRealMicroVMController,
  registerMicroVMControllerRoutes,
} from "../dist/index.js";

const runBody = (tenantId, namespace) => ({
  tenant_id: tenantId,
  namespace,
  image_ref: "image-ref",
  image_version: "1",
  network_connector_ref: "network-ref",
});

const jsonBody = (response) =>
  JSON.parse(Buffer.from(response.body ?? []).toString("utf8"));

const newController = () =>
  createRealMicroVMController(createFakeMicroVMProvider(new Date(0)), createMemoryMicroVMSessionRegistry(), {
    ids: { newID: () => "binding-session" },
    clock: { now: () => new Date(1000) },
    logging: { disabled: true },
    namespace_claim: "namespace_id",
  });

const serve = (app, method, path, { body, headers, query } = {}) =>
  app.serve({
    method,
    path,
    query,
    headers: {
      "content-type": ["application/json"],
      "x-request-id": [`req-binding-${method}-${path}`],
      ...(headers ?? {}),
    },
    body: Buffer.from(JSON.stringify(body ?? {}), "utf8"),
  });

// Row 41: the MicroVM namespace was read from the request body, the x-namespace-id
// header or the namespace query and then copied into both sides of the
// authorization check, so the namespace was never bound to the verified principal.
test("repro_AT41 caller-supplied namespace is not authoritative", async () => {
  const controller = newController();
  const app = createApp({
    tier: "p1",
    authPrincipalHook: () => ({
      identity: "subject-1",
      claims: { tenant_id: "tenant-1" },
    }),
    tenantClaim: "tenant_id",
  });
  registerMicroVMControllerRoutes(app, controller);

  const response = await serve(app, "POST", "/microvms", {
    body: runBody("tenant-1", "caller-namespace"),
    headers: {
      "x-tenant-id": ["tenant-1"],
      "x-namespace-id": ["caller-namespace"],
    },
  });
  assert.equal(
    response.status,
    403,
    `a caller-selected namespace must never authorize a MicroVM session: ${Buffer.from(response.body ?? []).toString("utf8")}`,
  );
  assert.equal(
    jsonBody(response).error.code,
    MICROVM_ERROR_TENANT_BINDING_VIOLATION,
  );
});

// Row 41, invoke adapter: the same caller-derived namespace reached the invoke
// envelope's auth context.
test("repro_AT41 invoke adapter refuses a caller-selected namespace", async () => {
  const controller = newController();
  const app = createApp({
    tier: "p1",
    authPrincipalHook: () => ({
      identity: "subject-1",
      claims: { tenant_id: "tenant-1" },
    }),
    tenantClaim: "tenant_id",
  });
  registerMicroVMControllerRoutes(app, controller);

  // Seed the session the caller will try to reach; its own outcome is asserted by
  // the run repro above.
  await serve(app, "POST", "/microvms", {
    body: runBody("tenant-1", "caller-namespace"),
    headers: {
      "x-tenant-id": ["tenant-1"],
      "x-namespace-id": ["caller-namespace"],
    },
  });

  const response = await serve(
    app,
    "GET",
    "/microvms/binding-session/invoke/hello",
    {
      headers: {
        "x-tenant-id": ["tenant-1"],
        "x-namespace-id": ["caller-namespace"],
      },
    },
  );
  assert.equal(
    response.status,
    403,
    `the invoke adapter must refuse a caller-selected namespace: ${Buffer.from(response.body ?? []).toString("utf8")}`,
  );
  assert.equal(
    jsonBody(response).error.code,
    MICROVM_ERROR_TENANT_BINDING_VIOLATION,
  );
});

// Row 49: when the app configured no principal-aware resolver the controller route
// surface fell back to the caller's x-tenant-id header, body tenant_id or query
// value, so any authenticated caller could act as any tenant.
test("repro_AT49 legacy caller tenant is refused", async () => {
  const controller = newController();
  const app = createApp({ tier: "p1", authHook: () => "subject-1" });
  registerMicroVMControllerRoutes(app, controller);

  const response = await serve(app, "POST", "/microvms", {
    body: runBody("tenant-1", "namespace-1"),
    headers: {
      "x-tenant-id": ["tenant-1"],
      "x-namespace-id": ["namespace-1"],
    },
  });
  assert.equal(
    response.status,
    403,
    `an unverified caller tenant must never authorize a MicroVM session: ${Buffer.from(response.body ?? []).toString("utf8")}`,
  );
  assert.equal(
    jsonBody(response).error.code,
    MICROVM_ERROR_TENANT_BINDING_VIOLATION,
  );
  assert.equal(
    jsonBody(response).error.message,
    "apptheory: microvm controller route tenant is not derived from the verified claim",
  );
});

// Row 49, invoke adapter.
test("repro_AT49 invoke adapter refuses an unverified caller tenant", async () => {
  const controller = newController();
  const app = createApp({ tier: "p1", authHook: () => "subject-1" });
  registerMicroVMControllerRoutes(app, controller);

  await serve(app, "POST", "/microvms", {
    body: runBody("tenant-1", "namespace-1"),
    headers: {
      "x-tenant-id": ["tenant-1"],
      "x-namespace-id": ["namespace-1"],
    },
  });

  const response = await serve(
    app,
    "GET",
    "/microvms/binding-session/invoke/hello",
    {
      headers: {
        "x-tenant-id": ["tenant-1"],
        "x-namespace-id": ["namespace-1"],
      },
    },
  );
  assert.equal(
    response.status,
    403,
    `the invoke adapter must refuse an unverified caller tenant: ${Buffer.from(response.body ?? []).toString("utf8")}`,
  );
  assert.equal(
    jsonBody(response).error.code,
    MICROVM_ERROR_TENANT_BINDING_VIOLATION,
  );
});

// Control for rows 41 and 49: an authenticated principal whose claims carry both
// the tenant and the namespace still reaches every controller route, and a caller
// that names no tenant or namespace is served from the verified claims.
test("control_AT41_AT49 verified principal reaches controller routes", async () => {
  const controller = newController();
  const app = createApp({
    tier: "p1",
    authPrincipalHook: () => ({
      identity: "subject-1",
      claims: { tenant_id: "tenant-1", namespace_id: "namespace-1" },
    }),
    tenantClaim: "tenant_id",
  });
  registerMicroVMControllerRoutes(app, controller);

  const restated = await serve(app, "POST", "/microvms", {
    body: runBody("tenant-1", "namespace-1"),
    headers: {
      "x-tenant-id": ["tenant-1"],
      "x-namespace-id": ["namespace-1"],
    },
  });
  assert.equal(restated.status, 200);
  assert.equal(jsonBody(restated).namespace, "namespace-1");

  // The caller names no tenant and no namespace: the verified claims supply both.
  const claimsOnly = await serve(app, "GET", "/microvms");
  assert.equal(
    claimsOnly.status,
    200,
    `the verified claims must supply the binding: ${Buffer.from(claimsOnly.body ?? []).toString("utf8")}`,
  );
  assert.deepEqual(
    (jsonBody(claimsOnly).sessions ?? []).map((session) => session.session_id),
    ["binding-session"],
  );

  const fetched = await serve(app, "GET", "/microvms/binding-session");
  assert.equal(fetched.status, 200);
  assert.equal(jsonBody(fetched).session_id, "binding-session");

  const invoked = await serve(app, "GET", "/microvms/binding-session/invoke/hello", {
    headers: {
      "x-tenant-id": ["tenant-1"],
      "x-namespace-id": ["namespace-1"],
    },
  });
  assert.equal(invoked.status, 200);
  assert.equal(
    Buffer.from(invoked.body ?? [])
      .toString("utf8")
      .includes('"path":"/hello"'),
    true,
  );

  const unbound = await serve(app, "POST", "/microvms", {
    body: runBody("tenant-1", "other-namespace"),
    headers: { "x-namespace-id": ["other-namespace"] },
  });
  assert.equal(unbound.status, 403);
  assert.equal(
    jsonBody(unbound).error.message,
    "apptheory: microvm controller route namespace binding mismatch",
  );

  // The command constants the fixture rows use stay in sync with the runtime.
  assert.equal(jsonBody(restated).command, MicroVMCommand.Run);
});
