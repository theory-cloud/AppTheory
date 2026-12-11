import type { App } from "../app.js";
import type { Context } from "../context.js";
import { json as jsonResponse } from "../response.js";
import type { Headers, Query, Response } from "../types.js";

import { normalizeMicroVMCommand } from "./controller-contract.js";
import {
  controllerErrorResponse,
  normalizeMicroVMControllerRequest,
} from "./controller.js";
import { safeError } from "./errors.js";
import {
  MICROVM_ERROR_CONTROLLER_COMMAND_FAILED,
  MICROVM_ERROR_CONTROLLER_INCOMPLETE,
  MICROVM_ERROR_INVALID_CONTROLLER_REQUEST,
  MICROVM_ERROR_PROVIDER_OPERATION_FAILED,
  MICROVM_ERROR_SESSION_OWNER_MISMATCH,
  MICROVM_ERROR_SESSION_REGISTRY_INCOMPLETE,
  MICROVM_ERROR_TENANT_BINDING_VIOLATION,
  MICROVM_ERROR_UNAUTHENTICATED_CONTROLLER,
  MicroVMCommand,
  MicroVMSafeError,
  type MicroVMCommandName,
  type MicroVMControllerInvokeRequest,
  type MicroVMControllerRequest,
  type MicroVMControllerResponse,
  type MicroVMControllerRouteTarget,
  type MicroVMProviderInvokeOutput,
  type MicroVMProviderIdlePolicy,
  type MicroVMProviderPortScope,
  type MicroVMSessionSpec,
} from "./model.js";
import {
  normalizeMicroVMProviderInvokePath,
  normalizeStringArray,
  sanitizeMicroVMProviderInvokeHeaders,
} from "./provider.js";

export function registerMicroVMControllerRoutes(
  app: App,
  controller: MicroVMControllerRouteTarget,
): App {
  if (!app) {
    throw new Error(
      "apptheory: microvm controller route registration requires an app",
    );
  }
  if (!controller) {
    throw safeError(
      MICROVM_ERROR_CONTROLLER_INCOMPLETE,
      "apptheory: microvm controller route registration requires a controller",
      "",
    );
  }
  const routes: Array<{
    method: string;
    path: string;
    command: MicroVMCommandName;
  }> = [
    { method: "POST", path: "/microvms", command: MicroVMCommand.Run },
    { method: "GET", path: "/microvms", command: MicroVMCommand.List },
    {
      method: "GET",
      path: "/microvms/{session_id}",
      command: MicroVMCommand.Get,
    },
    {
      method: "POST",
      path: "/microvms/{session_id}/suspend",
      command: MicroVMCommand.Suspend,
    },
    {
      method: "POST",
      path: "/microvms/{session_id}/resume",
      command: MicroVMCommand.Resume,
    },
    {
      method: "DELETE",
      path: "/microvms/{session_id}",
      command: MicroVMCommand.Terminate,
    },
    {
      method: "POST",
      path: "/microvms/{session_id}/auth-token",
      command: MicroVMCommand.AuthToken,
    },
    {
      method: "POST",
      path: "/microvms/{session_id}/shell-auth-token",
      command: MicroVMCommand.ShellAuthToken,
    },
    {
      method: "POST",
      path: "/microvms/{session_id}/shell-token",
      command: MicroVMCommand.ShellAuthToken,
    },
  ];
  for (const route of routes) {
    app.handleStrict(
      route.method,
      route.path,
      microVMControllerRouteHandler(controller, route.command),
      { authRequired: true },
    );
  }
  for (const method of microVMControllerInvokeMethods()) {
    for (const path of [
      "/microvms/{session_id}/invoke",
      "/microvms/{session_id}/invoke/{proxy+}",
    ]) {
      app.handleStrict(
        method,
        path,
        microVMControllerInvokeRouteHandler(controller),
        { authRequired: true },
      );
    }
  }
  return app;
}

export function registerControllerRoutes(
  app: App,
  controller: MicroVMControllerRouteTarget,
): App {
  return registerMicroVMControllerRoutes(app, controller);
}

export function microVMControllerRouteHandler(
  controller: MicroVMControllerRouteTarget,
  command: MicroVMCommandName,
): (ctx: Context) => Promise<Response> {
  return async (ctx: Context): Promise<Response> => {
    const parsed = microVMControllerRequestFromHTTP(ctx, controller, command);
    if (parsed instanceof MicroVMSafeError) {
      const request: MicroVMControllerRequest = {
        command,
        request_id: String(ctx?.requestId ?? "").trim(),
        tenant_id: String(ctx?.tenantId ?? "").trim(),
        namespace: "",
        auth_context: {
          subject: String(ctx?.authIdentity ?? "").trim(),
          tenant_id: String(ctx?.tenantId ?? "").trim(),
        },
      };
      return microVMControllerHTTPResponse(
        controllerErrorResponse(request, parsed),
      );
    }
    const response = await controller.handle(parsed);
    return microVMControllerHTTPResponse(response);
  };
}

export function microVMControllerInvokeRouteHandler(
  controller: MicroVMControllerRouteTarget,
): (ctx: Context) => Promise<Response> {
  return async (ctx: Context): Promise<Response> => {
    const parsed = microVMControllerInvokeRequestFromHTTP(ctx, controller);
    if (parsed instanceof MicroVMSafeError) {
      return microVMControllerHTTPResponse(
        controllerErrorResponse(microVMInvokeErrorRequest(ctx), parsed),
      );
    }
    if (typeof controller.invoke !== "function") {
      return microVMControllerHTTPResponse(
        controllerErrorResponse(
          microVMInvokeRequestEnvelope(parsed),
          safeError(
            MICROVM_ERROR_CONTROLLER_INCOMPLETE,
            "apptheory: microvm controller route registration requires an invoke-capable controller",
            parsed.request_id,
          ),
        ),
      );
    }
    try {
      const output = await controller.invoke(parsed);
      return microVMControllerInvokeHTTPResponse(output);
    } catch (err) {
      const safe =
        err instanceof MicroVMSafeError
          ? err
          : safeError(
              MICROVM_ERROR_CONTROLLER_COMMAND_FAILED,
              "apptheory: microvm controller command failed",
              parsed.request_id,
            );
      return microVMControllerHTTPResponse(
        controllerErrorResponse(microVMInvokeRequestEnvelope(parsed), safe),
      );
    }
  };
}

const CONTROLLER_TENANT_NOT_VERIFIED =
  "apptheory: microvm controller route tenant is not derived from the verified claim";
const CONTROLLER_TENANT_BINDING_MISMATCH =
  "apptheory: microvm controller route tenant binding mismatch";
const CONTROLLER_NAMESPACE_NOT_VERIFIED =
  "apptheory: microvm controller route namespace is not derived from the verified claim";
const CONTROLLER_NAMESPACE_BINDING_MISMATCH =
  "apptheory: microvm controller route namespace binding mismatch";

// MicroVMControllerBinding is the authorized identity a controller route request is
// keyed and authorized under. Both values come from the verified principal's
// claims; neither is read from the request body, headers or query.
interface MicroVMControllerBinding {
  tenantId: string;
  namespace: string;
  subject: string;
}

// microVMControllerVerifiedBinding resolves the tenant and namespace a controller
// route is authorized under. It fails closed.
//
// The tenant is the verified-principal claim the app binds (tenantClaim) and the
// namespace is the verified-principal claim the controller names
// (namespaceClaim). There is no compatibility path: an app with no principal-aware
// resolver binds no verified tenant, and a controller that names no namespace claim
// binds no verified namespace, so both refuse the request rather than trust the
// caller's x-tenant-id / x-namespace-id header, tenant_id / namespace body field or
// query value.
function microVMControllerVerifiedBinding(
  ctx: Context,
  controller: MicroVMControllerRouteTarget,
): MicroVMControllerBinding | MicroVMSafeError {
  const requestId = String(ctx?.requestId ?? "").trim();
  if (!ctx || !ctx.tenantBindingRequired || !ctx.tenantBound) {
    return safeError(
      MICROVM_ERROR_TENANT_BINDING_VIOLATION,
      CONTROLLER_TENANT_NOT_VERIFIED,
      requestId,
    );
  }
  const tenantId = String(ctx.tenantId ?? "").trim();
  if (!tenantId) {
    return safeError(
      MICROVM_ERROR_TENANT_BINDING_VIOLATION,
      CONTROLLER_TENANT_NOT_VERIFIED,
      requestId,
    );
  }
  const claim = String(controller?.namespaceClaim ?? "").trim();
  if (!claim) {
    return safeError(
      MICROVM_ERROR_TENANT_BINDING_VIOLATION,
      CONTROLLER_NAMESPACE_NOT_VERIFIED,
      requestId,
    );
  }
  const namespace = microVMControllerVerifiedClaimString(ctx, claim);
  if (!namespace) {
    return safeError(
      MICROVM_ERROR_TENANT_BINDING_VIOLATION,
      CONTROLLER_NAMESPACE_NOT_VERIFIED,
      requestId,
    );
  }
  return {
    tenantId,
    namespace,
    subject: String(ctx.authIdentity ?? "").trim(),
  };
}

// microVMControllerVerifiedClaimString reads a non-empty string claim from the
// verified principal.
function microVMControllerVerifiedClaimString(
  ctx: Context,
  claim: string,
): string {
  const claims = ctx?.principalClaims;
  if (!claims || !claim) return "";
  const value = claims[claim];
  return typeof value === "string" ? value.trim() : "";
}

// microVMControllerCallerBindingMismatch rejects every caller-supplied tenant or
// namespace that disagrees with the verified binding. Caller values are only ever
// cross-checked; they never become the value the request is authorized or keyed
// under.
function microVMControllerCallerBindingMismatch(
  ctx: Context,
  binding: MicroVMControllerBinding,
  bodyTenantId: string,
  bodyNamespace: string,
): MicroVMSafeError | null {
  const requestId = String(ctx.requestId ?? "").trim();
  const tenantCandidates = [
    firstHeaderValueFromMap(ctx.request.headers, "x-tenant-id"),
    bodyTenantId,
    firstQueryValue(ctx.request.query, "tenant_id"),
  ];
  for (const candidate of tenantCandidates) {
    const value = String(candidate ?? "").trim();
    if (value && value !== binding.tenantId) {
      return safeError(
        MICROVM_ERROR_TENANT_BINDING_VIOLATION,
        CONTROLLER_TENANT_BINDING_MISMATCH,
        requestId,
      );
    }
  }
  const namespaceCandidates = [
    firstHeaderValueFromMap(ctx.request.headers, "x-namespace-id"),
    bodyNamespace,
    firstQueryValue(ctx.request.query, "namespace"),
  ];
  for (const candidate of namespaceCandidates) {
    const value = String(candidate ?? "").trim();
    if (value && value !== binding.namespace) {
      return safeError(
        MICROVM_ERROR_TENANT_BINDING_VIOLATION,
        CONTROLLER_NAMESPACE_BINDING_MISMATCH,
        requestId,
      );
    }
  }
  return null;
}

export function microVMControllerRequestFromHTTP(
  ctx: Context,
  controller: MicroVMControllerRouteTarget,
  command: MicroVMCommandName,
): MicroVMControllerRequest | MicroVMSafeError {
  if (!ctx) {
    return safeError(
      MICROVM_ERROR_INVALID_CONTROLLER_REQUEST,
      "apptheory: microvm controller route context is missing",
      "",
    );
  }
  const payloadResult = microVMControllerRoutePayload(ctx);
  if (payloadResult instanceof MicroVMSafeError) return payloadResult;
  const payload = payloadResult;
  const pathSessionID = String(ctx.param("session_id") ?? "").trim();
  const bodySessionID = stringFromPayload(payload, "session_id");
  if (pathSessionID && bodySessionID && pathSessionID !== bodySessionID) {
    return safeError(
      MICROVM_ERROR_TENANT_BINDING_VIOLATION,
      "apptheory: microvm controller route session binding mismatch",
      ctx.requestId,
    );
  }
  // Tenant and namespace binding on the MicroVM controller surface.
  //
  // Both are derived from the verified principal — the tenant from the claim named
  // by the app's tenantClaim, the namespace from the claim named by the controller's
  // namespaceClaim — and never from the request body, headers or query. A
  // caller-supplied tenant or namespace is only cross-checked, and a disagreement is
  // rejected with m16.microvm.tenant_binding_violation.
  //
  // There is no compatibility path: an app that binds no verified tenant, and a
  // controller that names no namespace claim, refuse the request.
  const binding = microVMControllerVerifiedBinding(ctx, controller);
  if (binding instanceof MicroVMSafeError) return binding;
  const payloadTenant = stringFromPayload(payload, "tenant_id");
  const payloadNamespace = stringFromPayload(payload, "namespace");
  const mismatch = microVMControllerCallerBindingMismatch(
    ctx,
    binding,
    payloadTenant,
    payloadNamespace,
  );
  if (mismatch) return mismatch;
  const request: MicroVMControllerRequest = {
    command: normalizeMicroVMCommand(command),
    request_id: String(ctx.requestId ?? "").trim(),
    tenant_id: binding.tenantId,
    namespace: binding.namespace,
    auth_context: {
      subject: binding.subject,
      tenant_id: binding.tenantId,
      namespace: binding.namespace,
    },
    session_id: pathSessionID || bodySessionID,
    image_ref: stringFromPayload(payload, "image_ref"),
    image_version: stringFromPayload(payload, "image_version"),
    network_connector_ref: stringFromPayload(payload, "network_connector_ref"),
    ingress_network_connector_refs: stringListFromPayload(
      payload,
      "ingress_network_connector_refs",
    ),
    egress_network_connector_refs: stringListFromPayload(
      payload,
      "egress_network_connector_refs",
    ),
    session_spec: sessionSpecFromPayload(payload),
    maximum_duration_seconds: intFromPayload(
      payload,
      "maximum_duration_seconds",
    ),
    ttl_seconds: intFromPayload(payload, "ttl_seconds"),
    allowed_port_scope: portScopesFromPayload(payload),
    max_results:
      positiveIntFromPayload(payload, "max_results") ||
      positiveIntFromString(firstQueryValue(ctx.request.query, "max_results")),
  };
  const idlePolicy = idlePolicyFromPayload(payload);
  if (idlePolicy) request.idle_policy = idlePolicy;
  return normalizeMicroVMControllerRequest(request);
}

export function microVMControllerInvokeRequestFromHTTP(
  ctx: Context,
  controller: MicroVMControllerRouteTarget,
): MicroVMControllerInvokeRequest | MicroVMSafeError {
  if (!ctx) {
    return safeError(
      MICROVM_ERROR_INVALID_CONTROLLER_REQUEST,
      "apptheory: microvm controller route context is missing",
      "",
    );
  }
  // Tenant and namespace binding on the MicroVM controller surface; see
  // microVMControllerRequestFromHTTP.
  const binding = microVMControllerVerifiedBinding(ctx, controller);
  if (binding instanceof MicroVMSafeError) return binding;
  const mismatch = microVMControllerCallerBindingMismatch(ctx, binding, "", "");
  if (mismatch) return mismatch;
  const proxyPath = String(ctx.param("proxy") ?? "").trim() || "/";
  return {
    request_id: String(ctx.requestId ?? "").trim(),
    tenant_id: binding.tenantId,
    namespace: binding.namespace,
    auth_context: {
      subject: binding.subject,
      tenant_id: binding.tenantId,
      namespace: binding.namespace,
    },
    session_id: String(ctx.param("session_id") ?? "").trim(),
    method: String(ctx.request.method ?? "")
      .trim()
      .toUpperCase(),
    path: normalizeMicroVMProviderInvokePath(proxyPath),
    query: cloneInvokeQuery(ctx.request.query),
    headers: sanitizeMicroVMProviderInvokeHeaders(ctx.request.headers),
    body: ctx.request.body
      ? new Uint8Array(ctx.request.body)
      : new Uint8Array(),
    port:
      positiveIntFromString(
        firstHeaderValueFromMap(
          ctx.request.headers,
          "x-apptheory-microvm-port",
        ),
      ) || 8080,
    ttl_seconds:
      positiveIntFromString(
        firstHeaderValueFromMap(
          ctx.request.headers,
          "x-apptheory-microvm-token-ttl",
        ),
      ) || 60,
  };
}

export function microVMControllerRoutePayload(
  ctx: Context,
): Record<string, unknown> | MicroVMSafeError {
  if ((ctx.request.body?.length ?? 0) === 0) return {};
  try {
    const parsed: unknown = JSON.parse(
      Buffer.from(ctx.request.body).toString("utf8"),
    );
    if (
      parsed === null ||
      typeof parsed !== "object" ||
      Array.isArray(parsed)
    ) {
      return safeError(
        MICROVM_ERROR_INVALID_CONTROLLER_REQUEST,
        "apptheory: microvm controller route request is malformed",
        ctx.requestId,
      );
    }
    return parsed as Record<string, unknown>;
  } catch {
    return safeError(
      MICROVM_ERROR_INVALID_CONTROLLER_REQUEST,
      "apptheory: microvm controller route request is malformed",
      ctx.requestId,
    );
  }
}

export function microVMControllerHTTPResponse(
  response: MicroVMControllerResponse,
): Response {
  return jsonResponse(
    microVMControllerHTTPStatus(response.error),
    serializableMicroVMControllerResponse(response),
  );
}

export function microVMControllerInvokeHTTPResponse(
  output: MicroVMProviderInvokeOutput,
): Response {
  return {
    status: Math.trunc(Number(output.status) || 502),
    headers: sanitizeMicroVMProviderInvokeHeaders(output.headers ?? {}),
    cookies: [],
    body: output.body ? new Uint8Array(output.body) : new Uint8Array(),
    isBase64: output.is_base64 === true,
  };
}

export function microVMControllerHTTPStatus(err?: MicroVMSafeError): number {
  if (!err || !err.code) return 200;
  switch (err.code) {
    case MICROVM_ERROR_UNAUTHENTICATED_CONTROLLER:
      return 401;
    case MICROVM_ERROR_TENANT_BINDING_VIOLATION:
    case MICROVM_ERROR_SESSION_OWNER_MISMATCH:
      return 403;
    case MICROVM_ERROR_SESSION_REGISTRY_INCOMPLETE:
      return 404;
    case MICROVM_ERROR_CONTROLLER_INCOMPLETE:
      return 500;
    case MICROVM_ERROR_CONTROLLER_COMMAND_FAILED:
    case MICROVM_ERROR_PROVIDER_OPERATION_FAILED:
      return 502;
    default:
      return 400;
  }
}

function microVMControllerInvokeMethods(): string[] {
  return ["DELETE", "GET", "HEAD", "OPTIONS", "PATCH", "POST", "PUT"];
}

function microVMInvokeRequestEnvelope(
  request: MicroVMControllerInvokeRequest,
): MicroVMControllerRequest {
  return {
    command: MicroVMCommand.Invoke,
    request_id: request.request_id,
    tenant_id: request.tenant_id,
    namespace: request.namespace,
    auth_context: request.auth_context,
    session_id: request.session_id,
  };
}

function microVMInvokeErrorRequest(ctx: Context): MicroVMControllerRequest {
  return {
    command: MicroVMCommand.Invoke,
    request_id: String(ctx?.requestId ?? "").trim(),
    tenant_id: String(ctx?.tenantId ?? "").trim(),
    namespace: "",
    auth_context: {
      subject: String(ctx?.authIdentity ?? "").trim(),
      tenant_id: String(ctx?.tenantId ?? "").trim(),
    },
  };
}

function cloneInvokeQuery(query: Query): Query {
  const out: Query = {};
  for (const [rawKey, rawValues] of Object.entries(query ?? {})) {
    const key = String(rawKey ?? "").trim();
    if (!key || key === "tenant_id" || key === "namespace") continue;
    out[key] = (rawValues ?? []).map((value) => String(value ?? "").trim());
  }
  return out;
}

export function serializableMicroVMControllerResponse(
  response: MicroVMControllerResponse,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...response };
  if (response.error) {
    out["error"] = {
      code: response.error.code,
      message: response.error.message,
      request_id: response.error.request_id ?? "",
    };
  }
  return out;
}

export function firstHeaderValueFromMap(
  headers: Headers,
  name: string,
): string {
  const key = String(name ?? "")
    .trim()
    .toLowerCase();
  const values = headers[key] ?? headers[String(name ?? "").trim()] ?? [];
  return String(values[0] ?? "").trim();
}

export function firstQueryValue(query: Query, name: string): string {
  const values = query[String(name ?? "").trim()] ?? [];
  return String(values[0] ?? "").trim();
}

export function stringFromPayload(
  payload: Record<string, unknown>,
  key: string,
): string {
  return String(payload[key] ?? "").trim();
}

export function stringListFromPayload(
  payload: Record<string, unknown>,
  key: string,
): string[] {
  const value = payload[key];
  if (!Array.isArray(value)) return [];
  return normalizeStringArray(value.map((item) => String(item ?? "")));
}

export function intFromPayload(
  payload: Record<string, unknown>,
  key: string,
): number {
  return Math.trunc(Number(payload[key] ?? 0) || 0);
}

export function positiveIntFromPayload(
  payload: Record<string, unknown>,
  key: string,
): number {
  const value = intFromPayload(payload, key);
  return value > 0 ? value : 0;
}

export function positiveIntFromString(value: string): number {
  const parsed = Math.trunc(Number(String(value ?? "").trim()) || 0);
  return parsed > 0 ? parsed : 0;
}

export function sessionSpecFromPayload(
  payload: Record<string, unknown>,
): MicroVMSessionSpec {
  const raw = payload["session_spec"];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const metadata = (raw as Record<string, unknown>)["metadata"];
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
    return {};
  }
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(metadata)) {
    out[String(key).trim()] = String(value ?? "");
  }
  return Object.keys(out).length > 0 ? { metadata: out } : {};
}

export function idlePolicyFromPayload(
  payload: Record<string, unknown>,
): MicroVMProviderIdlePolicy | undefined {
  const raw = payload["idle_policy"];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  return {
    auto_resume_enabled: record["auto_resume_enabled"] === true,
    max_idle_duration_seconds: Math.trunc(
      Number(record["max_idle_duration_seconds"] ?? 0) || 0,
    ),
    suspended_duration_seconds: Math.trunc(
      Number(record["suspended_duration_seconds"] ?? 0) || 0,
    ),
  };
}

export function portScopesFromPayload(
  payload: Record<string, unknown>,
): MicroVMProviderPortScope[] {
  const raw = payload["allowed_port_scope"];
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(
      (item): item is Record<string, unknown> =>
        Boolean(item) && typeof item === "object" && !Array.isArray(item),
    )
    .map((scope) => ({
      all_ports: scope["all_ports"] === true,
      port: Math.trunc(Number(scope["port"] ?? 0) || 0),
      start_port: Math.trunc(Number(scope["start_port"] ?? 0) || 0),
      end_port: Math.trunc(Number(scope["end_port"] ?? 0) || 0),
    }));
}
