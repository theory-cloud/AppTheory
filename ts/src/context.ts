import { Buffer } from "node:buffer";

import type { AppSyncResolverEvent } from "./aws-types.js";
import { RealClock, type Clock } from "./clock.js";
import { AppError } from "./errors.js";
import { RandomIdGenerator, type IdGenerator } from "./ids.js";
import { toBuffer } from "./internal/http.js";
import { hasJSONContentType } from "./internal/response.js";
import { normalizeSourceProvenance } from "./internal/source-provenance.js";
import {
  cloneSecurePrincipal,
  type SecurePrincipal,
} from "./secure-principal.js";
import type { Headers, Query, Response, SourceProvenance } from "./types.js";

/** Client shape used by WebSocketContext to manage API Gateway WebSocket connections. */
export interface WebSocketManagementClientLike {
  postToConnection: (
    connectionId: string,
    data: Uint8Array,
  ) => void | Promise<void>;
  getConnection: (connectionId: string) => unknown | Promise<unknown>;
  deleteConnection: (connectionId: string) => void | Promise<void>;
}

/** Creates a WebSocket management client for an endpoint and Lambda context. */
export type WebSocketClientFactory = (
  endpoint: string,
  ctx: unknown | null,
) => WebSocketManagementClientLike | Promise<WebSocketManagementClientLike>;

/** AppSync resolver metadata exposed to AppTheory route handlers. */
export class AppSyncContext {
  readonly fieldName: string;
  readonly parentTypeName: string;
  readonly arguments: Record<string, unknown>;
  readonly identity: Record<string, unknown>;
  readonly source: Record<string, unknown>;
  readonly variables: Record<string, unknown>;
  readonly stash: Record<string, unknown>;
  readonly prev: unknown;
  readonly requestHeaders: Record<string, string>;
  readonly rawEvent: AppSyncResolverEvent;

  constructor(options: {
    fieldName?: string;
    parentTypeName?: string;
    arguments?: Record<string, unknown>;
    identity?: Record<string, unknown>;
    source?: Record<string, unknown>;
    variables?: Record<string, unknown>;
    stash?: Record<string, unknown>;
    prev?: unknown;
    requestHeaders?: Record<string, string>;
    rawEvent: AppSyncResolverEvent;
  }) {
    this.fieldName = String(options.fieldName ?? "").trim();
    this.parentTypeName = String(options.parentTypeName ?? "").trim();
    this.arguments =
      options.arguments && typeof options.arguments === "object"
        ? { ...options.arguments }
        : {};
    this.identity =
      options.identity && typeof options.identity === "object"
        ? { ...options.identity }
        : {};
    this.source =
      options.source && typeof options.source === "object"
        ? { ...options.source }
        : {};
    this.variables =
      options.variables && typeof options.variables === "object"
        ? { ...options.variables }
        : {};
    this.stash =
      options.stash && typeof options.stash === "object"
        ? { ...options.stash }
        : {};
    this.prev = options.prev ?? null;
    this.requestHeaders =
      options.requestHeaders && typeof options.requestHeaders === "object"
        ? { ...options.requestHeaders }
        : {};
    const rawInfo = options.rawEvent.info ?? {};
    this.rawEvent = {
      ...options.rawEvent,
      arguments:
        options.rawEvent.arguments &&
        typeof options.rawEvent.arguments === "object"
          ? { ...options.rawEvent.arguments }
          : {},
      identity:
        options.rawEvent.identity &&
        typeof options.rawEvent.identity === "object"
          ? { ...options.rawEvent.identity }
          : {},
      source:
        options.rawEvent.source && typeof options.rawEvent.source === "object"
          ? { ...options.rawEvent.source }
          : {},
      stash:
        options.rawEvent.stash && typeof options.rawEvent.stash === "object"
          ? { ...options.rawEvent.stash }
          : {},
      ...(options.rawEvent.request &&
      typeof options.rawEvent.request === "object" &&
      options.rawEvent.request.headers &&
      typeof options.rawEvent.request.headers === "object"
        ? { request: { headers: { ...options.rawEvent.request.headers } } }
        : {}),
      info: {
        ...rawInfo,
        ...(rawInfo.variables && typeof rawInfo.variables === "object"
          ? { variables: { ...rawInfo.variables } }
          : {}),
        ...(Array.isArray(rawInfo.selectionSetList)
          ? { selectionSetList: [...rawInfo.selectionSetList] }
          : {}),
      },
    };
  }
}

/** Request-scoped context passed to HTTP, AppSync, and WebSocket handlers. */
export class Context {
  readonly ctx: unknown | null;
  readonly request: {
    method: string;
    path: string;
    query: Query;
    headers: Headers;
    cookies: Record<string, string>;
    body: Uint8Array;
    isBase64: boolean;
    sourceProvenance: SourceProvenance;
    traceId: string;
  };
  readonly params: Record<string, string>;

  requestId: string;
  traceId: string;
  tenantId: string;
  /**
   * The caller-supplied tenant extracted before authentication, if any.
   *
   * This value is untrusted and must never be used for authorization. It is
   * provided so pre-auth hooks (for example the P2 PolicyHook) can inspect the
   * requested tenant without being handed the authoritative `tenantId`.
   */
  requestedTenantId: string;
  authIdentity: string;
  remainingMs: number;
  middlewareTrace: string[];

  /**
   * The well-formed, client-supplied `x-request-id` header value, or an empty
   * string when the header is absent or malformed.
   *
   * The value is client-supplied and untrusted. Use it for identity and
   * correlation only — never for authorization. It is available in both
   * request-ID source modes; in the server-issued mode it is exposed here and
   * nowhere else.
   */
  readonly clientRequestId: string;

  /**
   * Reports that `tenantId` was derived from the verified principal's
   * configured tenant claim rather than a caller-supplied header or query value.
   */
  tenantBound: boolean;

  /**
   * Reports that the app is configured with a principal-aware resolver, so
   * surfaces that bind tenant to identity must require a claim-derived tenant.
   * False in legacy mode.
   */
  tenantBindingRequired: boolean;

  /**
   * The verified principal's claims, as resolved by the app's principal-aware
   * resolver. Empty when the app has no principal-aware resolver or the request
   * was not authenticated. Surfaces that bind identity to a claim read it from
   * here, never from a caller-supplied header, body field or query value.
   */
  principalClaims: Record<string, unknown>;

  private readonly _clock: Clock;
  private readonly _ids: IdGenerator;
  private readonly _webSocket: WebSocketContext | null;
  private readonly _appSync: AppSyncContext | null;
  private readonly _values: Map<string, unknown>;
  private _securePrincipal: SecurePrincipal | null;

  constructor(options: {
    request: Context["request"];
    params?: Record<string, string>;
    clock?: Clock;
    ids?: IdGenerator;
    ctx?: unknown;
    requestId?: string;
    traceId?: string;
    tenantId?: string;
    requestedTenantId?: string;
    authIdentity?: string;
    clientRequestId?: string;
    tenantBound?: boolean;
    tenantBindingRequired?: boolean;
    principalClaims?: Record<string, unknown>;
    remainingMs?: number;
    middlewareTrace?: string[];
    webSocket?: WebSocketContext | null;
    appSync?: AppSyncContext | null;
  }) {
    this.ctx = options.ctx ?? null;
    this.request = options.request;
    this.params = options.params ?? {};
    this._clock = options.clock ?? new RealClock();
    this._ids = options.ids ?? new RandomIdGenerator();
    this.requestId = options.requestId ?? "";
    this.traceId = options.traceId ?? this.request.traceId ?? "";
    this.tenantId = options.tenantId ?? "";
    this.requestedTenantId = options.requestedTenantId ?? "";
    this.authIdentity = options.authIdentity ?? "";
    this.clientRequestId = options.clientRequestId ?? "";
    this.tenantBound = options.tenantBound === true;
    this.tenantBindingRequired = options.tenantBindingRequired === true;
    this.principalClaims = { ...(options.principalClaims ?? {}) };
    this.remainingMs = Number(options.remainingMs ?? 0);
    this.middlewareTrace = Array.isArray(options.middlewareTrace)
      ? options.middlewareTrace
      : [];
    this._webSocket = options.webSocket ?? null;
    this._appSync = options.appSync ?? null;
    this._values = new Map();
    this._securePrincipal = null;
  }

  /** Returns the request clock time using the configured clock. */
  now(): Date {
    return this._clock.now();
  }

  /** Returns a deterministic or production ID from the configured generator. */
  newId(): string {
    return this._ids.newId();
  }

  /** Returns a route parameter by name, or an empty string when absent. */
  param(name: string): string {
    return this.params[String(name)] ?? "";
  }

  /** Stores request-scoped middleware state by key. */
  set(key: string, value: unknown): void {
    const k = String(key ?? "").trim();
    if (!k) return;
    this._values.set(k, value);
  }

  /** Returns request-scoped middleware state by key. */
  get(key: string): unknown {
    const k = String(key ?? "").trim();
    if (!k) return undefined;
    return this._values.get(k);
  }

  /**
   * Returns a shallow policy-hook view of this context.
   *
   * The view shares request-scoped state but clears the authoritative
   * `tenantId`, so a pre-auth PolicyHook cannot mistake a caller-supplied
   * tenant for the verified one. The untrusted caller value remains available
   * as `requestedTenantId`.
   */
  policyHookView(): Context {
    const view = Object.create(Context.prototype) as Context;
    Object.assign(view, this);
    view.tenantId = "";
    return view;
  }

  /** Returns normalized source-provenance metadata for the request. */
  sourceProvenance(): SourceProvenance {
    return normalizeSourceProvenance(this.request.sourceProvenance);
  }

  /** Returns the canonical source IP when the provider supplied one. */
  sourceIP(): string {
    return this.sourceProvenance().sourceIP;
  }

  /** Returns the extracted trace ID for correlation, if present. */
  traceContextId(): string {
    return String(this.traceId ?? "").trim();
  }

  /** Decodes the request body as JSON after validating the content type. */
  jsonValue<T = unknown>(): T {
    if (!hasJSONContentType(this.request.headers)) {
      throw new AppError("app.bad_request", "invalid json");
    }
    if (this.request.body.length === 0) {
      return null as T;
    }
    try {
      return JSON.parse(Buffer.from(this.request.body).toString("utf8")) as T;
    } catch {
      throw new AppError("app.bad_request", "invalid json");
    }
  }

  /** Returns WebSocket trigger metadata for WebSocket routes. */
  asWebSocket(): WebSocketContext | null {
    return this._webSocket;
  }

  /** Returns AppSync resolver metadata for AppSync routes. */
  asAppSync(): AppSyncContext | null {
    return this._appSync;
  }

  /** Returns a defensive deep copy of the resolved secure principal. */
  securePrincipal(): SecurePrincipal | null {
    return cloneSecurePrincipal(this._securePrincipal);
  }
}

/** AppTheory HTTP route handler. */
export type Handler = (ctx: Context) => Response | Promise<Response>;

/**
 * Runs after a route's authorization gate and before application middleware.
 * A non-null response denies the request without running any application
 * middleware or the route handler.
 */
export type RouteGuard = (
  ctx: Context,
) => Response | null | undefined | Promise<Response | null | undefined>;

/** Middleware that wraps an AppTheory HTTP handler. */
export type Middleware = (
  ctx: Context,
  next: Handler,
) => Response | Promise<Response>;

/** Context passed to non-HTTP event workload handlers. */
export class EventContext {
  readonly ctx: unknown | null;
  requestId: string;
  remainingMs: number;

  private readonly _clock: Clock;
  private readonly _ids: IdGenerator;
  private readonly _values: Map<string, unknown>;

  constructor(options: {
    clock?: Clock;
    ids?: IdGenerator;
    ctx?: unknown;
    requestId?: string;
    remainingMs?: number;
  }) {
    this.ctx = options.ctx ?? null;
    this._clock = options.clock ?? new RealClock();
    this._ids = options.ids ?? new RandomIdGenerator();
    this.requestId = options.requestId ?? "";
    this.remainingMs = Number(options.remainingMs ?? 0);
    this._values = new Map();
  }

  /** Returns the event clock time using the configured clock. */
  now(): Date {
    return this._clock.now();
  }

  /** Returns a deterministic or production ID from the configured generator. */
  newId(): string {
    return this._ids.newId();
  }

  /** Stores event-scoped middleware state by key. */
  set(key: string, value: unknown): void {
    const k = String(key ?? "").trim();
    if (!k) return;
    this._values.set(k, value);
  }

  /** Returns event-scoped middleware state by key. */
  get(key: string): unknown {
    const k = String(key ?? "").trim();
    if (!k) return undefined;
    return this._values.get(k);
  }
}

/** Event workload handler for AppTheory event dispatch. */
export type EventHandler = (
  ctx: EventContext,
  event: unknown,
) => unknown | Promise<unknown>;

/** Middleware that wraps an AppTheory event workload handler. */
export type EventMiddleware = (
  ctx: EventContext,
  event: unknown,
  next: () => unknown | Promise<unknown>,
) => unknown | Promise<unknown>;

/** WebSocket trigger metadata and connection-management helpers. */
export class WebSocketContext {
  readonly ctx: unknown | null;
  requestId: string;
  remainingMs: number;

  connectionId: string;
  routeKey: string;
  domainName: string;
  stage: string;
  eventType: string;
  managementEndpoint: string;
  body: Uint8Array;

  private readonly _clock: Clock;
  private readonly _ids: IdGenerator;
  private readonly _clientFactory: WebSocketClientFactory | null;
  private _client: WebSocketManagementClientLike | null;
  private _clientError: Error | null;

  constructor(options: {
    clock?: Clock;
    ids?: IdGenerator;
    ctx?: unknown;
    requestId?: string;
    remainingMs?: number;
    connectionId?: string;
    routeKey?: string;
    domainName?: string;
    stage?: string;
    eventType?: string;
    managementEndpoint?: string;
    body?: Uint8Array | Buffer | string | null;
    clientFactory?: WebSocketClientFactory | null;
  }) {
    this.ctx = options.ctx ?? null;
    this._clock = options.clock ?? new RealClock();
    this._ids = options.ids ?? new RandomIdGenerator();
    this.requestId = options.requestId ?? "";
    this.remainingMs = Number(options.remainingMs ?? 0);

    this.connectionId = String(options.connectionId ?? "").trim();
    this.routeKey = String(options.routeKey ?? "").trim();
    this.domainName = String(options.domainName ?? "").trim();
    this.stage = String(options.stage ?? "").trim();
    this.eventType = String(options.eventType ?? "").trim();
    this.managementEndpoint = String(options.managementEndpoint ?? "").trim();
    this.body = toBuffer(options.body);

    this._clientFactory =
      typeof options.clientFactory === "function"
        ? options.clientFactory
        : null;
    this._client = null;
    this._clientError = null;
  }

  /** Returns the WebSocket request clock time using the configured clock. */
  now(): Date {
    return this._clock.now();
  }

  /** Returns a deterministic or production ID from the configured generator. */
  newId(): string {
    return this._ids.newId();
  }

  private async _managementClient(): Promise<WebSocketManagementClientLike> {
    if (this._client || this._clientError) {
      if (this._clientError) throw this._clientError;
      return this._client as WebSocketManagementClientLike;
    }

    if (!this._clientFactory) {
      this._clientError = new Error(
        "apptheory: missing websocket client factory",
      );
      throw this._clientError;
    }

    const client = await this._clientFactory(this.managementEndpoint, this.ctx);
    if (!client) {
      this._clientError = new Error(
        "apptheory: websocket client factory returned null",
      );
      throw this._clientError;
    }

    this._client = client;
    return client;
  }

  /** Sends bytes to the active WebSocket connection. */
  async sendMessage(data: Uint8Array): Promise<void> {
    const id = String(this.connectionId ?? "").trim();
    if (!id) throw new Error("apptheory: websocket connection id is empty");

    const client = await this._managementClient();
    if (typeof client.postToConnection !== "function") {
      throw new Error("apptheory: websocket client missing postToConnection");
    }

    await client.postToConnection(id, toBuffer(data));
  }

  /** Serializes a value as JSON and sends it to the connection. */
  async sendJSONMessage(value: unknown): Promise<void> {
    await this.sendMessage(Buffer.from(JSON.stringify(value), "utf8"));
  }
}
