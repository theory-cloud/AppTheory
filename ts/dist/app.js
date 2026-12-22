import { Buffer } from "node:buffer";
import { RealClock } from "./clock.js";
import { Context, EventContext, WebSocketContext } from "./context.js";
import { AppError, AppTheoryError } from "./errors.js";
import { normalizeDynamoDBStreamRecord, normalizeEventBridgeWorkloadEnvelope, } from "./event-workloads.js";
import { normalizeHTTPErrorFormat, } from "./http-error-format.js";
import { RandomIdGenerator } from "./ids.js";
import { applyAppSyncContextValues, appSyncErrorResponse, appSyncPayloadFromResponse, appSyncRequestFromEvent, appSyncRequestIdFromContext, appSyncRequestIdFromResponse, createAppSyncContext, isAppSyncResolverEvent, requestFromAppSync, } from "./internal/aws-appsync.js";
import { albTargetGroupResponseFromResponse, apigatewayProxyResponseFromResponse, apigatewayV2ResponseFromResponse, lambdaFunctionURLResponseFromResponse, requestFromALBTargetGroup, requestFromAPIGatewayProxy, requestFromAPIGatewayV2, requestFromLambdaFunctionURL, requestFromWebSocketEvent, } from "./internal/aws-http.js";
import { serveLambdaFunctionURLStreaming, } from "./internal/aws-lambda-streaming.js";
import { dynamoDBTableNameFromStreamArn, eventBridgeRuleNameFromArn, kinesisStreamNameFromArn, snsTopicNameFromArn, sqsQueueNameFromArn, webSocketManagementEndpoint, } from "./internal/aws-names.js";
import { canonicalizeHeaders, cloneQuery, firstHeaderValue, normalizeBodyStream, normalizeMethod, normalizePath, } from "./internal/http.js";
import { REFUSAL_METRIC_NAME, boundedRefusalLabel, } from "./internal/refusal-metric.js";
import { normalizeRequest } from "./internal/request.js";
import { errorResponse, errorResponseWithFormat, errorResponseWithRequestId, errorResponseWithRequestIdTraceIdAndFormat, normalizeResponse, responseForError, responseForErrorWithFormat, responseForErrorWithRequestId, responseForErrorWithRequestIdTraceIdAndFormat, } from "./internal/response.js";
import { Router } from "./internal/router.js";
import { extractTraceIdFromHeaders } from "./internal/trace-context.js";
import { REQUEST_ID_SOURCE_SERVER, normalizeRequestIdSource, wellFormedClientRequestId, } from "./request-id-source.js";
import { vary } from "./response.js";
import { generateSecureOpenAPI, generateSecureOpenAPIJSON, } from "./secure-openapi.js";
import { cloneSecurePrincipal, normalizeSecurePrincipal, } from "./secure-principal.js";
import { WebSocketManagementClient } from "./websocket-management.js";
function errorCodeFrom(err) {
    if (err instanceof AppTheoryError) {
        const code = String(err.code ?? "").trim();
        return code || "app.internal";
    }
    if (err instanceof AppError) {
        const code = String(err.code ?? "").trim();
        return code || "app.internal";
    }
    return "app.internal";
}
export { HTTP_ERROR_FORMAT_FLAT_LEGACY, HTTP_ERROR_FORMAT_NESTED, } from "./http-error-format.js";
const authPostureBrand = Symbol("apptheory.auth-posture");
function normalizeScopeList(scopes) {
    const out = [];
    const seen = new Set();
    for (const raw of scopes) {
        const scope = String(raw ?? "").trim();
        if (!scope || seen.has(scope))
            continue;
        seen.add(scope);
        out.push(scope);
    }
    return out;
}
function createAuthPosture(kind, scopes = [], scopesSupplied = false) {
    return Object.freeze({
        [authPostureBrand]: true,
        kind,
        scopes: Object.freeze(normalizeScopeList(scopes)),
        scopesSupplied,
    });
}
function decodeAuthPosture(posture) {
    const value = posture;
    if (!value || value[authPostureBrand] !== true) {
        throw new Error("apptheory: invalid auth posture");
    }
    const kind = String(value.kind ?? "");
    const scopes = normalizeScopeList(Array.isArray(value.scopes) ? value.scopes : []);
    const supplied = Boolean(value.scopesSupplied);
    if (![
        "public",
        "optional",
        "authenticated",
        "authenticated_any_of",
        "internal_only",
    ].includes(kind)) {
        throw new Error("apptheory: invalid auth posture");
    }
    const scoped = kind === "authenticated" || kind === "authenticated_any_of";
    if (!scoped && (scopes.length > 0 || supplied)) {
        throw new Error("apptheory: invalid auth posture");
    }
    if (scoped && supplied && scopes.length === 0) {
        throw new Error("apptheory: authenticated scopes normalize to empty");
    }
    return {
        [authPostureBrand]: true,
        kind,
        scopes,
        scopesSupplied: supplied,
    };
}
/** Creates an anonymous secure route posture. */
export function Public() {
    return createAuthPosture("public");
}
/** Creates an optional-principal secure route posture. */
export function Optional() {
    return createAuthPosture("optional");
}
/** Creates an authenticated secure route posture requiring all supplied scopes. */
export function Authenticated(...scopes) {
    return createAuthPosture("authenticated", scopes, scopes.length > 0);
}
/** Creates an authenticated secure route posture requiring at least one supplied scope. */
export function AuthenticatedAnyOf(...scopes) {
    return createAuthPosture("authenticated_any_of", scopes, true);
}
/** Creates an internal-principal-only secure route posture. */
export function InternalOnly() {
    return createAuthPosture("internal_only");
}
const secureConstructionOptions = new WeakMap();
const secureRegisterRoute = Symbol("apptheory.secure-register-route");
const secureRegisterAppSync = Symbol("apptheory.secure-register-appsync");
const secureRegisterWebSocket = Symbol("apptheory.secure-register-websocket");
const secureRoutesSnapshot = Symbol("apptheory.secure-routes-snapshot");
function canonicalRouteKey(methodValue, pathValue) {
    const method = String(methodValue ?? "")
        .trim()
        .toUpperCase();
    if (!method)
        throw new Error("apptheory: route method is empty");
    let path = String(pathValue ?? "").trim();
    const queryIndex = path.indexOf("?");
    if (queryIndex >= 0)
        path = path.slice(0, queryIndex);
    path = path.trim();
    if (!path)
        path = "/";
    if (!path.startsWith("/"))
        path = `/${path}`;
    const rawSegments = path === "/" ? [] : path.slice(1).split("/");
    const canonical = [];
    for (let index = 0; index < rawSegments.length; index += 1) {
        let segment = String(rawSegments[index] ?? "").trim();
        if (!segment)
            throw new Error("apptheory: invalid route pattern");
        if (segment.startsWith(":") && segment.length > 1) {
            segment = `{${segment.slice(1)}}`;
        }
        if (segment.startsWith("{") && segment.endsWith("}")) {
            let name = segment.slice(1, -1).trim();
            const proxy = name.endsWith("+");
            if (proxy)
                name = name.slice(0, -1).trim();
            if (!name || name.includes("{") || name.includes("}")) {
                throw new Error("apptheory: invalid route pattern");
            }
            if (proxy && index !== rawSegments.length - 1) {
                throw new Error("apptheory: invalid route pattern");
            }
            canonical.push(`{${name}${proxy ? "+" : ""}}`);
            continue;
        }
        if (segment.includes("{") || segment.includes("}")) {
            throw new Error("apptheory: invalid route pattern");
        }
        canonical.push(segment);
    }
    path = canonical.length > 0 ? `/${canonical.join("/")}` : "/";
    return { key: `${method} ${path}`, method, path };
}
/**
 * Contract-first application container for routes, middleware, and Lambda event dispatch.
 *
 * @deprecated Use SecureApp for new HTTP, AppSync, and WebSocket applications.
 * Existing App behavior remains frozen for compatibility.
 */
export class App {
    _router;
    _clock;
    _ids;
    _tier;
    _httpErrorFormat;
    _requestIdSource;
    _limits;
    _cors;
    _authHook;
    _authPrincipalHook;
    _tenantClaim;
    _policyHook;
    _observability;
    _webSocketRoutes;
    _webSocketEnabled;
    _webSocketClientFactory;
    _sqsRoutes;
    _kinesisRoutes;
    _snsRoutes;
    _eventBridgeRoutes;
    _dynamoDBRoutes;
    _middlewares;
    _eventMiddlewares;
    _secure;
    _securePrincipalResolver;
    _secureRoutes;
    constructor(options = {}) {
        const secureOptions = secureConstructionOptions.get(options);
        if (secureOptions)
            secureConstructionOptions.delete(options);
        this._router = new Router();
        this._clock = options.clock ?? new RealClock();
        this._ids = options.ids ?? new RandomIdGenerator();
        this._tier =
            options.tier === "p0" || options.tier === "p1" || options.tier === "p2"
                ? options.tier
                : "p2";
        this._httpErrorFormat = normalizeHTTPErrorFormat(options.httpErrorFormat);
        this._requestIdSource = normalizeRequestIdSource(options.requestIdSource);
        this._limits = {
            maxRequestBytes: Number(options.limits?.maxRequestBytes ?? 0),
            maxResponseBytes: Number(options.limits?.maxResponseBytes ?? 0),
        };
        this._cors = normalizeCorsConfig(options.cors);
        this._authHook = options.authHook ?? null;
        this._authPrincipalHook = options.authPrincipalHook ?? null;
        this._tenantClaim = String(options.tenantClaim ?? "").trim();
        this._policyHook = options.policyHook ?? null;
        this._observability = options.observability ?? null;
        this._webSocketRoutes = [];
        this._webSocketEnabled = secureOptions
            ? secureOptions.webSocketSupport
            : true;
        this._webSocketClientFactory =
            typeof options.webSocketClientFactory === "function"
                ? options.webSocketClientFactory
                : (endpoint) => new WebSocketManagementClient({ endpoint });
        this._sqsRoutes = [];
        this._kinesisRoutes = [];
        this._snsRoutes = [];
        this._eventBridgeRoutes = [];
        this._dynamoDBRoutes = [];
        this._middlewares = [];
        this._eventMiddlewares = [];
        this._secure = Boolean(secureOptions);
        this._securePrincipalResolver = secureOptions?.principalResolver ?? null;
        this._secureRoutes = [];
    }
    /** Returns the configured HTTP error-envelope format. */
    getHTTPErrorFormat() {
        return this._httpErrorFormat;
    }
    /** Registers a handler for an HTTP method and route pattern. */
    handle(method, pattern, handler, options = {}) {
        this._router.add(method, pattern, handler, options);
        return this;
    }
    [secureRegisterRoute](method, pattern, handler, postureValue, surface, appSyncParentType = "", appSyncField = "", options = {}) {
        if (!this._secure)
            throw new Error("apptheory: secure core is required");
        const posture = decodeAuthPosture(postureValue);
        const canonical = canonicalRouteKey(method, pattern);
        this._router.addSecure(canonical.method, canonical.path, handler, {
            surface,
            posture: posture.kind,
            scopes: posture.scopes,
            posturePresent: true,
            guard: options.guard ?? null,
        });
        this._secureRoutes.push({
            surface,
            method: canonical.method,
            path: canonical.path,
            posture: posture.kind,
            ...(posture.scopes.length > 0 ? { scopes: [...posture.scopes] } : {}),
            ...(surface === "appsync" ? { appSyncParentType, appSyncField } : {}),
        });
    }
    [secureRegisterAppSync](parentTypeName, fieldName, handler, posture) {
        const parent = String(parentTypeName ?? "").trim();
        const field = String(fieldName ?? "").trim();
        if (!parent || !field) {
            throw new Error("apptheory: appsync parent type and field are required");
        }
        const method = parent === "Query" || parent === "Subscription" ? "GET" : "POST";
        this[secureRegisterRoute](method, `/${field}`, handler, posture, "appsync", parent, field);
    }
    [secureRegisterWebSocket](routeKey, handler, postureValue) {
        if (!this._secure)
            throw new Error("apptheory: secure core is required");
        const key = String(routeKey ?? "").trim();
        if (!key || typeof handler !== "function") {
            throw new Error("apptheory: invalid websocket route");
        }
        if (this._webSocketRoutes.some((route) => route.routeKey === key)) {
            throw new Error("apptheory: duplicate websocket route");
        }
        const posture = decodeAuthPosture(postureValue);
        this._webSocketRoutes.push({
            routeKey: key,
            handler,
            posture,
            posturePresent: true,
        });
        this._webSocketEnabled = true;
        this._secureRoutes.push({
            surface: "websocket",
            method: "",
            path: "",
            posture: posture.kind,
            ...(posture.scopes.length > 0 ? { scopes: [...posture.scopes] } : {}),
            webSocketRouteKey: key,
        });
    }
    [secureRoutesSnapshot]() {
        return this._secureRoutes.map((route) => ({
            ...route,
            ...(route.scopes ? { scopes: [...route.scopes] } : {}),
        }));
    }
    /**
     * Registers a route and throws registration errors.
     *
     * Fluent registration fails closed with a startup throw. The Strict variants are
     * the supported error-returning registration API for callers that register
     * conditionally and want to log the failure and continue: they throw the same
     * canonical AppTheoryError the fluent path throws, so a caller can catch it
     * rather than guarding every registration site.
     */
    handleStrict(method, pattern, handler, options = {}) {
        this._router.addStrict(method, pattern, handler, options);
        return this;
    }
    /** Registers a GET route handler. */
    get(pattern, handler) {
        return this.handle("GET", pattern, handler);
    }
    /** Registers a POST route handler. */
    post(pattern, handler) {
        return this.handle("POST", pattern, handler);
    }
    /** Registers a PUT route handler. */
    put(pattern, handler) {
        return this.handle("PUT", pattern, handler);
    }
    /** Registers a PATCH route handler. */
    patch(pattern, handler) {
        return this.handle("PATCH", pattern, handler);
    }
    /** Registers an OPTIONS route handler. */
    options(pattern, handler) {
        return this.handle("OPTIONS", pattern, handler);
    }
    /** Registers a DELETE route handler. */
    delete(pattern, handler) {
        return this.handle("DELETE", pattern, handler);
    }
    /** Appends HTTP middleware around route handlers. */
    use(middleware) {
        if (typeof middleware !== "function")
            return this;
        this._middlewares.push(middleware);
        return this;
    }
    /** Appends event middleware around event workload handlers. */
    useEvents(middleware) {
        if (typeof middleware !== "function")
            return this;
        this._eventMiddlewares.push(middleware);
        return this;
    }
    _applyMiddlewares(handler) {
        if (typeof handler !== "function" || this._middlewares.length === 0) {
            return handler;
        }
        let wrapped = handler;
        for (let i = this._middlewares.length - 1; i >= 0; i -= 1) {
            const mw = this._middlewares[i];
            if (typeof mw !== "function")
                continue;
            const next = wrapped;
            wrapped = async (ctx) => mw(ctx, next);
        }
        return wrapped;
    }
    _applyEventMiddlewares(handler) {
        if (typeof handler !== "function" || this._eventMiddlewares.length === 0) {
            return handler ? async (ctx, event) => handler(ctx, event) : null;
        }
        let wrapped = async (ctx, event) => handler(ctx, event);
        for (let i = this._eventMiddlewares.length - 1; i >= 0; i -= 1) {
            const mw = this._eventMiddlewares[i];
            if (typeof mw !== "function")
                continue;
            const next = wrapped;
            wrapped = async (ctx, event) => mw(ctx, event, async () => next(ctx, event));
        }
        return wrapped;
    }
    _httpErrorResponse(code, message, headers = {}) {
        return errorResponseWithFormat(this._httpErrorFormat, code, message, headers);
    }
    _httpErrorResponseWithRequestIdTraceId(code, message, headers = {}, requestId = "", traceId = "") {
        return errorResponseWithRequestIdTraceIdAndFormat(this._httpErrorFormat, code, message, headers, requestId, traceId);
    }
    _responseForHTTPError(err) {
        return responseForErrorWithFormat(this._httpErrorFormat, err);
    }
    // _recordAdapterDecodeError routes an adapter-level request decode failure
    // through the observability hooks without changing admission behavior. The
    // portable path records observability only after a request decodes
    // successfully, so a decode failure (for example an invalid query string in
    // an HTTP API v2 or Function URL event) previously produced an error response
    // with no Log/Metric/Span record. The hook fires for the same P2 tier that
    // the portable path observes, using the error's code and the response status,
    // with the real duration measured from the adapter entry timestamp.
    _recordAdapterDecodeError(method, path, err, status, durationMs) {
        if (this._tier !== "p2")
            return;
        recordObservability(this._observability, {
            method,
            path,
            route: UNMATCHED_ROUTE_TEMPLATE,
            requestId: "",
            tenantId: "",
            traceId: "",
            status,
            errorCode: errorCodeFrom(err),
            durationMs,
        });
    }
    _responseForHTTPErrorWithRequestIdTraceId(err, requestId, traceId) {
        return responseForErrorWithRequestIdTraceIdAndFormat(this._httpErrorFormat, err, requestId, traceId);
    }
    async _authorizeSecure(secureRoute, requestCtx) {
        if (!secureRoute?.posturePresent) {
            throw new AppError("app.internal", "internal error");
        }
        const posture = secureRoute.posture;
        if (![
            "public",
            "optional",
            "authenticated",
            "authenticated_any_of",
            "internal_only",
        ].includes(posture)) {
            throw new AppError("app.internal", "internal error");
        }
        if (posture === "public")
            return;
        requestCtx.middlewareTrace.push("auth");
        let resolved = null;
        if (this._securePrincipalResolver) {
            resolved = await this._securePrincipalResolver(requestCtx);
        }
        const normalized = normalizeSecurePrincipal(resolved);
        if (normalized.invalidKind) {
            throw new AppError("app.unauthorized", "unauthorized");
        }
        const principal = normalized.principal;
        if (!principal || !principal.identity) {
            if (posture === "optional")
                return;
            throw new AppError("app.unauthorized", "unauthorized");
        }
        requestCtx._securePrincipal = cloneSecurePrincipal(principal);
        requestCtx.authIdentity = principal.identity;
        this._bindVerifiedPrincipal(requestCtx, principal.claims);
        if (posture === "authenticated" &&
            secureRoute.scopes.some((scope) => !principal.scopes.includes(scope))) {
            throw new AppError("app.forbidden", "forbidden");
        }
        if (posture === "authenticated_any_of" &&
            !secureRoute.scopes.some((scope) => principal.scopes.includes(scope))) {
            throw new AppError("app.forbidden", "forbidden");
        }
        if (posture === "internal_only" && principal.kind !== "internal") {
            throw new AppError("app.forbidden", "forbidden");
        }
    }
    _tenantBindingRequired() {
        return (this._authPrincipalHook !== null || this._securePrincipalResolver !== null);
    }
    async _authenticate(requestCtx) {
        if (this._authPrincipalHook) {
            const resolved = await this._authPrincipalHook(requestCtx);
            if (!resolved)
                return null;
            const identity = String(resolved.identity ?? "").trim();
            if (!identity)
                return null;
            const claims = {};
            if (resolved.claims && typeof resolved.claims === "object") {
                for (const [key, value] of Object.entries(resolved.claims)) {
                    claims[key] = value;
                }
            }
            return {
                identity,
                scopes: Array.isArray(resolved.scopes)
                    ? resolved.scopes.map((scope) => String(scope ?? ""))
                    : [],
                claims,
            };
        }
        if (!this._authHook)
            return null;
        const identity = String((await this._authHook(requestCtx)) ?? "").trim();
        if (!identity)
            return null;
        return { identity };
    }
    // Publishes the verified principal's claims on the request context and binds the
    // configured tenant claim. Surfaces that bind identity (tenant, namespace) read
    // the claim from here rather than from the request.
    _bindVerifiedPrincipal(requestCtx, claims) {
        requestCtx.principalClaims = { ...(claims ?? {}) };
        this._bindVerifiedTenant(requestCtx, claims);
    }
    _bindVerifiedTenant(requestCtx, claims) {
        const claim = this._tenantClaim;
        if (!claim)
            return;
        const value = claims?.[claim];
        if (typeof value !== "string")
            return;
        const text = value.trim();
        if (!text)
            return;
        requestCtx.tenantId = text;
        requestCtx.tenantBound = true;
    }
    /** Registers a WebSocket route handler by route key. */
    webSocket(routeKey, handler) {
        const key = String(routeKey ?? "").trim();
        if (!key || typeof handler !== "function")
            return this;
        this._webSocketRoutes.push({ routeKey: key, handler });
        return this;
    }
    /** Registers an SQS queue handler by queue name. */
    sqs(queueName, handler) {
        const name = String(queueName ?? "").trim();
        if (!name || typeof handler !== "function")
            return this;
        this._sqsRoutes.push({ queueName: name, handler });
        return this;
    }
    /** Registers a Kinesis stream handler by stream name. */
    kinesis(streamName, handler) {
        const name = String(streamName ?? "").trim();
        if (!name || typeof handler !== "function")
            return this;
        this._kinesisRoutes.push({ streamName: name, handler });
        return this;
    }
    /** Registers an SNS topic handler by topic name. */
    sns(topicName, handler) {
        const name = String(topicName ?? "").trim();
        if (!name || typeof handler !== "function")
            return this;
        this._snsRoutes.push({ topicName: name, handler });
        return this;
    }
    /** Registers an EventBridge handler for a selector. */
    eventBridge(selector, handler) {
        if (typeof handler !== "function")
            return this;
        const sel = {
            ruleName: String(selector?.ruleName ?? "").trim(),
            source: String(selector?.source ?? "").trim(),
            detailType: String(selector?.detailType ?? "").trim(),
        };
        if (!sel.ruleName && !sel.source && !sel.detailType)
            return this;
        this._eventBridgeRoutes.push({ selector: sel, handler });
        return this;
    }
    /** Registers a DynamoDB Streams handler by table name. */
    dynamoDB(tableName, handler) {
        const name = String(tableName ?? "").trim();
        if (!name || typeof handler !== "function")
            return this;
        this._dynamoDBRoutes.push({ tableName: name, handler });
        return this;
    }
    /**
     * Records one structured refusal outcome: the operation that refused and the
     * low-cardinality reason code for the refusal.
     *
     * Together the pair answers "which operation refused, and why" for the failure
     * mode where an operation is refused before it does any work — a producer
     * refused for writing outside its type prefix or into an unknown namespace, a
     * consumer refused for a stale sequence. Such refusals are correct behavior,
     * so they are not errors and do not belong in the error envelope, but a spike
     * in them is an incident. Recording them as one bounded metric is what lets a
     * deployment alarm on the refusal rate without alarming on ordinary 4xx
     * traffic; the CDK `AppTheoryRefusalAlarm` construct alarms on this metric.
     *
     * The signature deliberately accepts no tenant, request, record, or resource
     * identifier: a refusal metric dimensions only on the operation and the
     * reason, so an application cannot mint unbounded CloudWatch metric series
     * (and billing) from per-tenant or per-id labels. Both labels are bounded
     * here as well: an empty label becomes `unspecified`, and a label longer than
     * 64 characters or carrying a character outside `[a-z0-9_.:-]` becomes
     * `invalid` rather than being emitted verbatim. Bounding a label never hides
     * a refusal from an alarm, because `invalid` is itself an alarmable dimension
     * value.
     *
     * Recording is a no-op when no metric hook is configured, which is the same
     * posture as the framework's other observability records: the P2 default
     * wires the hook to the EMF sink, and a lower tier records nothing.
     */
    recordRefusal(operation, reason) {
        const metric = this._observability?.metric;
        if (typeof metric !== "function")
            return;
        metric({
            name: REFUSAL_METRIC_NAME,
            value: 1,
            durationMs: 0,
            tags: {
                operation: boundedRefusalLabel(operation),
                reason: boundedRefusalLabel(reason),
            },
        });
    }
    /** Serves a normalized AppTheory request and returns a normalized response. */
    async serve(request, ctx) {
        return this._serve(request, ctx);
    }
    async _serve(request, ctx, contextOptions) {
        const respondToServeError = (err, errorRequest, requestId, traceId = "") => {
            if (typeof contextOptions?.errorResponder === "function") {
                return contextOptions.errorResponder(err, errorRequest, requestId, traceId);
            }
            if (requestId) {
                const resolvedTraceId = String(traceId ?? "").trim() ||
                    String(errorRequest?.traceId ?? "").trim();
                return this._responseForHTTPErrorWithRequestIdTraceId(err, requestId, resolvedTraceId);
            }
            return this._responseForHTTPError(err);
        };
        if (this._tier === "p0") {
            let normalized;
            try {
                normalized = normalizeRequest(request);
            }
            catch (err) {
                return respondToServeError(err, request, String(contextOptions?.fallbackRequestId ?? "").trim());
            }
            const { match, allowed } = this._router.match(normalized.method, normalized.path, this._secure ? (contextOptions?.surface ?? "http") : undefined);
            if (!match) {
                if (typeof contextOptions?.errorResponder === "function") {
                    if (allowed.length > 0) {
                        return respondToServeError(new AppError("app.method_not_allowed", "method not allowed"), normalized, String(contextOptions?.fallbackRequestId ?? "").trim());
                    }
                    return respondToServeError(new AppError("app.not_found", "not found"), normalized, String(contextOptions?.fallbackRequestId ?? "").trim());
                }
                if (allowed.length > 0) {
                    return this._httpErrorResponse("app.method_not_allowed", "method not allowed", {
                        allow: [formatAllowHeader(allowed)],
                    });
                }
                return this._httpErrorResponse("app.not_found", "not found");
            }
            const requestCtx = new Context({
                request: normalized,
                params: match.params,
                clock: this._clock,
                ids: this._ids,
                ctx,
                traceId: normalized.traceId,
                tenantBindingRequired: this._tenantBindingRequired(),
                appSync: contextOptions?.appSync ?? null,
            });
            contextOptions?.configure?.(requestCtx);
            try {
                if (this._secure) {
                    await this._authorizeSecure(match.route.secure, requestCtx);
                }
                const guard = match.route.guard;
                if (guard) {
                    const denied = await guard(requestCtx);
                    if (denied) {
                        return normalizeResponse(denied);
                    }
                }
                const handler = this._applyMiddlewares(match.route.handler);
                const out = await handler(requestCtx);
                if (!out) {
                    return respondToServeError(new AppError("app.internal", "internal error"), normalized, String(contextOptions?.fallbackRequestId ?? "").trim());
                }
                return normalizeResponse(out);
            }
            catch (err) {
                return respondToServeError(err, normalized, String(contextOptions?.fallbackRequestId ?? "").trim());
            }
        }
        const startedAtMs = this._clock.now().valueOf();
        const preHeaders = canonicalizeHeaders(request.headers);
        const preQuery = cloneQuery(request.query);
        let traceId = extractTraceIdFromHeaders(preHeaders);
        let method = normalizeMethod(request.method);
        let path = normalizePath(request.path);
        let route = UNMATCHED_ROUTE_TEMPLATE;
        // The client x-request-id is honored as the request ID only when it is
        // well-formed and the app is in the default source mode. A malformed value
        // is ignored as if the header were absent, so it can never reach the
        // response header, the error envelope, the handler context, or the logs.
        const clientRequestId = wellFormedClientRequestId(firstHeaderValue(preHeaders, "x-request-id"));
        let requestId = "";
        if (this._requestIdSource !== REQUEST_ID_SOURCE_SERVER) {
            requestId = clientRequestId;
        }
        if (!requestId) {
            requestId = String(contextOptions?.fallbackRequestId ?? "").trim();
            if (!requestId) {
                requestId = this._ids.newId();
            }
        }
        const origin = firstHeaderValue(preHeaders, "origin");
        const middlewareTrace = ["request_id", "recovery", "logging"];
        if (origin)
            middlewareTrace.push("cors");
        let tenantId = extractTenantId(preHeaders, preQuery);
        const remainingMs = extractRemainingMs(ctx);
        const tier = this._tier;
        const finish = (resp, errCode) => {
            const out = finalizeP1Response(resp, requestId, origin, this._cors);
            if (tier === "p2") {
                recordObservability(this._observability, {
                    method,
                    path,
                    route,
                    requestId,
                    tenantId,
                    traceId,
                    status: out.status,
                    errorCode: errCode ?? "",
                    durationMs: durationMs(startedAtMs, this._clock.now().valueOf()),
                });
            }
            return out;
        };
        if (isCorsPreflight(method, preHeaders)) {
            // The preflight answer is the stage's declared method set. It is
            // cache-safe — independent of Access-Control-Request-Method — so
            // `vary: origin` alone is sufficient and the requested method is never
            // echoed. A stage that declares no method answers no method.
            const allowMethods = corsAllowMethodsValue(this._cors);
            const resp = normalizeResponse({
                status: 204,
                headers: allowMethods
                    ? { "access-control-allow-methods": [allowMethods] }
                    : {},
                cookies: [],
                body: Buffer.alloc(0),
                isBase64: false,
            });
            return finish(resp, "");
        }
        let normalized;
        try {
            normalized = normalizeRequest(request, this._limits.maxRequestBytes);
        }
        catch (err) {
            const code = errorCodeFrom(err);
            return finish(respondToServeError(err, request, requestId, traceId), code);
        }
        method = normalized.method;
        path = normalized.path;
        traceId = normalized.traceId;
        if (this._limits.maxRequestBytes > 0 &&
            Buffer.from(normalized.body).length > this._limits.maxRequestBytes) {
            if (typeof contextOptions?.errorResponder === "function") {
                return finish(respondToServeError(new AppError("app.too_large", "request too large"), normalized, requestId, traceId), "app.too_large");
            }
            return finish(this._httpErrorResponseWithRequestIdTraceId("app.too_large", "request too large", {}, requestId, traceId), "app.too_large");
        }
        const { match, allowed } = this._router.match(normalized.method, normalized.path, this._secure ? (contextOptions?.surface ?? "http") : undefined);
        if (!match) {
            if (typeof contextOptions?.errorResponder === "function") {
                if (allowed.length > 0) {
                    return finish(respondToServeError(new AppError("app.method_not_allowed", "method not allowed"), normalized, requestId, traceId), "app.method_not_allowed");
                }
                return finish(respondToServeError(new AppError("app.not_found", "not found"), normalized, requestId, traceId), "app.not_found");
            }
            if (allowed.length > 0) {
                return finish(this._httpErrorResponseWithRequestIdTraceId("app.method_not_allowed", "method not allowed", { allow: [formatAllowHeader(allowed)] }, requestId, traceId), "app.method_not_allowed");
            }
            return finish(this._httpErrorResponseWithRequestIdTraceId("app.not_found", "not found", {}, requestId, traceId), "app.not_found");
        }
        route = match.route.pattern;
        const requestCtx = new Context({
            request: normalized,
            params: match.params,
            clock: this._clock,
            ids: this._ids,
            ctx,
            requestId,
            traceId,
            tenantId,
            requestedTenantId: tenantId,
            authIdentity: "",
            clientRequestId,
            remainingMs,
            middlewareTrace,
            tenantBindingRequired: this._tenantBindingRequired(),
            appSync: contextOptions?.appSync ?? null,
        });
        contextOptions?.configure?.(requestCtx);
        if (tier === "p2" && typeof this._policyHook === "function") {
            let decision;
            try {
                decision = await this._policyHook(requestCtx.policyHookView());
            }
            catch (err) {
                const code = errorCodeFrom(err);
                return finish(respondToServeError(err, normalized, requestId, traceId), code);
            }
            const code = String(decision?.code ?? "").trim();
            if (code) {
                const message = String(decision?.message ?? "").trim() || defaultPolicyMessage(code);
                if (typeof contextOptions?.errorResponder === "function") {
                    return finish(respondToServeError(new AppError(code, message), normalized, requestId, traceId), code);
                }
                return finish(this._httpErrorResponseWithRequestIdTraceId(code, message, decision?.headers ?? {}, requestId, traceId), code);
            }
        }
        if (this._secure) {
            try {
                await this._authorizeSecure(match.route.secure, requestCtx);
            }
            catch (err) {
                const code = errorCodeFrom(err);
                return finish(respondToServeError(err, normalized, requestId, traceId), code);
            }
        }
        else if (match.route.authRequired) {
            middlewareTrace.push("auth");
            try {
                const principal = await this._authenticate(requestCtx);
                if (!principal) {
                    throw new AppError("app.unauthorized", "unauthorized");
                }
                requestCtx.authIdentity = principal.identity;
                this._bindVerifiedPrincipal(requestCtx, principal.claims);
            }
            catch (err) {
                const code = errorCodeFrom(err);
                return finish(respondToServeError(err, normalized, requestId, traceId), code);
            }
        }
        // Authentication rebinds the tenant to the verified claim. Log the tenant the
        // request was actually authorized under, not the caller-supplied header value.
        tenantId = requestCtx.tenantId;
        const guard = match.route.guard;
        if (guard) {
            let denied;
            try {
                denied = await guard(requestCtx);
            }
            catch (err) {
                const code = errorCodeFrom(err);
                return finish(respondToServeError(err, normalized, requestId, traceId), code);
            }
            if (denied) {
                let guarded;
                try {
                    guarded = normalizeResponse(denied);
                }
                catch (err) {
                    const code = errorCodeFrom(err);
                    return finish(respondToServeError(err, normalized, requestId, traceId), code);
                }
                return finish(guarded, "");
            }
        }
        middlewareTrace.push("handler");
        let out;
        try {
            const handler = this._applyMiddlewares(match.route.handler);
            out = await handler(requestCtx);
        }
        catch (err) {
            const code = errorCodeFrom(err);
            return finish(respondToServeError(err, normalized, requestId, traceId), code);
        }
        if (!out) {
            return finish(respondToServeError(new AppError("app.internal", "internal error"), normalized, requestId, traceId), "app.internal");
        }
        let resp;
        try {
            resp = normalizeResponse(out);
        }
        catch (err) {
            const code = errorCodeFrom(err);
            return finish(respondToServeError(err, normalized, requestId, traceId), code);
        }
        if (this._limits.maxResponseBytes > 0 &&
            resp.body.length > this._limits.maxResponseBytes) {
            if (typeof contextOptions?.errorResponder === "function") {
                return finish(respondToServeError(new AppError("app.too_large", "response too large"), normalized, requestId, traceId), "app.too_large");
            }
            return finish(this._httpErrorResponseWithRequestIdTraceId("app.too_large", "response too large", {}, requestId, traceId), "app.too_large");
        }
        if (this._limits.maxResponseBytes > 0 && resp.bodyStream) {
            resp = {
                ...resp,
                bodyStream: limitResponseBodyStream(resp.bodyStream, resp.body.length, this._limits.maxResponseBytes),
            };
        }
        return finish(resp, "");
    }
    /** Serves an API Gateway HTTP API v2 event. */
    async serveAPIGatewayV2(event, ctx) {
        const startedAtMs = this._clock.now().valueOf();
        let request;
        try {
            request = requestFromAPIGatewayV2(event);
        }
        catch (err) {
            const resp = this._responseForHTTPError(err);
            this._recordAdapterDecodeError(String(event.requestContext?.http?.method ?? ""), String(event.requestContext?.http?.path ?? "/"), err, resp.status, durationMs(startedAtMs, this._clock.now().valueOf()));
            return await apigatewayV2ResponseFromResponse(resp);
        }
        const resp = await this.serve(request, ctx);
        return await apigatewayV2ResponseFromResponse(resp);
    }
    /** Serves a Lambda Function URL event. */
    async serveLambdaFunctionURL(event, ctx) {
        const startedAtMs = this._clock.now().valueOf();
        let request;
        try {
            request = requestFromLambdaFunctionURL(event);
        }
        catch (err) {
            const resp = this._responseForHTTPError(err);
            this._recordAdapterDecodeError(String(event.requestContext?.http?.method ?? ""), String(event.requestContext?.http?.path ?? "/"), err, resp.status, durationMs(startedAtMs, this._clock.now().valueOf()));
            return await lambdaFunctionURLResponseFromResponse(resp);
        }
        const resp = await this.serve(request, ctx);
        return await lambdaFunctionURLResponseFromResponse(resp);
    }
    /** Serves an API Gateway REST proxy event. */
    async serveAPIGatewayProxy(event, ctx) {
        let request;
        try {
            request = requestFromAPIGatewayProxy(event);
        }
        catch (err) {
            return apigatewayProxyResponseFromResponse(this._responseForHTTPError(err));
        }
        const resp = await this.serve(request, ctx);
        return apigatewayProxyResponseFromResponse(resp);
    }
    /** Serves an ALB target group event. */
    async serveALB(event, ctx) {
        let request;
        try {
            request = requestFromALBTargetGroup(event);
        }
        catch (err) {
            return albTargetGroupResponseFromResponse(this._responseForHTTPError(err));
        }
        const resp = await this.serve(request, ctx);
        return albTargetGroupResponseFromResponse(resp);
    }
    /** Serves an AppSync direct Lambda resolver event. */
    async serveAppSync(event, ctx) {
        const startedAtMs = this._clock.now().valueOf();
        const fallbackRequestId = appSyncRequestIdFromContext(ctx);
        const requestMetadata = appSyncRequestFromEvent(event);
        let request;
        try {
            request = requestFromAppSync(event);
        }
        catch (err) {
            const resp = appSyncErrorResponse(err, requestMetadata, fallbackRequestId);
            this._recordAdapterDecodeError(String(event?.info?.parentTypeName ?? ""), `/${String(event?.info?.fieldName ?? "")}`, err, resp.status, durationMs(startedAtMs, this._clock.now().valueOf()));
            return appSyncPayloadFromResponse(resp);
        }
        let resp = null;
        try {
            resp = await this._serve(request, ctx, {
                appSync: createAppSyncContext(event),
                surface: "appsync",
                fallbackRequestId,
                configure: (requestCtx) => {
                    applyAppSyncContextValues(requestCtx, event);
                },
                errorResponder: (err, errorRequest, requestId) => appSyncErrorResponse(err, errorRequest, requestId),
            });
            return appSyncPayloadFromResponse(resp);
        }
        catch (err) {
            return appSyncPayloadFromResponse(appSyncErrorResponse(err, requestMetadata, resp
                ? appSyncRequestIdFromResponse(resp, fallbackRequestId)
                : fallbackRequestId));
        }
    }
    _webSocketRouteForEvent(event) {
        const routeKey = String(event?.requestContext?.routeKey ?? "").trim();
        if (!routeKey)
            return null;
        for (const route of this._webSocketRoutes) {
            if (route.routeKey === routeKey)
                return route;
        }
        return null;
    }
    /** Serves an API Gateway WebSocket event. */
    async serveWebSocket(event, ctx) {
        const startedAtMs = this._clock.now().valueOf();
        const route = this._webSocketRouteForEvent(event);
        let handler = route?.handler ?? null;
        let requestId = String(event?.requestContext?.requestId ?? "").trim();
        if (!requestId) {
            const awsRequestId = ctx &&
                typeof ctx === "object" &&
                typeof ctx["awsRequestId"] === "string"
                ? String(ctx["awsRequestId"]).trim()
                : "";
            requestId = awsRequestId || this._ids.newId();
        }
        let request;
        try {
            request = requestFromWebSocketEvent(event);
        }
        catch (err) {
            const resp = this._tier === "p0"
                ? responseForError(err)
                : responseForErrorWithRequestId(err, requestId);
            this._recordAdapterDecodeError(String(event?.requestContext?.routeKey ?? ""), String(event?.path ?? "/"), err, resp.status, durationMs(startedAtMs, this._clock.now().valueOf()));
            return apigatewayProxyResponseFromResponse(resp);
        }
        const domainName = String(event?.requestContext?.domainName ?? "").trim();
        const stage = String(event?.requestContext?.stage ?? "").trim();
        const wsCtx = new WebSocketContext({
            clock: this._clock,
            ids: this._ids,
            ctx,
            requestId,
            remainingMs: extractRemainingMs(ctx),
            connectionId: String(event?.requestContext?.connectionId ?? "").trim(),
            routeKey: String(event?.requestContext?.routeKey ?? "").trim(),
            domainName,
            stage,
            eventType: String(event?.requestContext?.eventType ?? "").trim(),
            managementEndpoint: webSocketManagementEndpoint(domainName, stage, String(event?.path ?? "").trim()),
            body: request.body,
            clientFactory: this._webSocketClientFactory,
        });
        const requestCtx = new Context({
            request,
            params: {},
            clock: this._clock,
            ids: this._ids,
            ctx,
            requestId,
            tenantId: extractTenantId(request.headers, request.query),
            authIdentity: "",
            remainingMs: extractRemainingMs(ctx),
            middlewareTrace: [],
            tenantBindingRequired: this._tenantBindingRequired(),
            webSocket: wsCtx,
        });
        if (!handler) {
            if (this._tier === "p0") {
                return apigatewayProxyResponseFromResponse(errorResponse("app.not_found", "not found"));
            }
            return apigatewayProxyResponseFromResponse(errorResponseWithRequestId("app.not_found", "not found", {}, requestId));
        }
        if (this._secure) {
            const secureRoute = route;
            try {
                await this._authorizeSecure(secureRoute
                    ? {
                        posture: secureRoute.posture?.kind ?? "public",
                        scopes: [...(secureRoute.posture?.scopes ?? [])],
                        posturePresent: secureRoute.posturePresent,
                    }
                    : null, requestCtx);
            }
            catch (err) {
                if (this._tier === "p0") {
                    return apigatewayProxyResponseFromResponse(responseForError(err));
                }
                return apigatewayProxyResponseFromResponse(responseForErrorWithRequestId(err, requestId));
            }
        }
        handler = this._applyMiddlewares(handler);
        let resp;
        try {
            resp = await handler(requestCtx);
        }
        catch (err) {
            if (this._tier === "p0") {
                return apigatewayProxyResponseFromResponse(responseForError(err));
            }
            return apigatewayProxyResponseFromResponse(responseForErrorWithRequestId(err, requestId));
        }
        if (!resp) {
            if (this._tier === "p0") {
                return apigatewayProxyResponseFromResponse(errorResponse("app.internal", "internal error"));
            }
            return apigatewayProxyResponseFromResponse(errorResponseWithRequestId("app.internal", "internal error", {}, requestId));
        }
        // A dual-body response (non-empty buffered body + bodyStream) is divergent
        // across adapters, so the normalizer fails closed on the ambiguous shape.
        // Route that failure through the same error handling as a thrown handler
        // error so the WS serve path never lets the TypeError escape (aligned with
        // Go and Py).
        try {
            return apigatewayProxyResponseFromResponse(normalizeResponse(resp));
        }
        catch (err) {
            if (this._tier === "p0") {
                return apigatewayProxyResponseFromResponse(responseForError(err));
            }
            return apigatewayProxyResponseFromResponse(responseForErrorWithRequestId(err, requestId));
        }
    }
    _eventContext(ctx) {
        const requestId = ctx &&
            typeof ctx === "object" &&
            typeof ctx["awsRequestId"] === "string" &&
            String(ctx["awsRequestId"]).trim()
            ? String(ctx["awsRequestId"]).trim()
            : this._ids.newId();
        return new EventContext({
            clock: this._clock,
            ids: this._ids,
            ctx,
            requestId,
            remainingMs: extractRemainingMs(ctx),
        });
    }
    _sqsHandlerForEvent(event) {
        const records = Array.isArray(event?.Records) ? event.Records : [];
        if (records.length === 0)
            return null;
        const queueName = sqsQueueNameFromArn(String(records[0]?.eventSourceARN ?? ""));
        if (!queueName)
            return null;
        for (const route of this._sqsRoutes) {
            if (route.queueName === queueName)
                return route.handler;
        }
        return null;
    }
    /** Serves an SQS event with partial-batch failure output. */
    async serveSQSEvent(event, ctx) {
        const records = Array.isArray(event?.Records) ? event.Records : [];
        const handler = this._sqsHandlerForEvent(event);
        if (!handler) {
            const failures = records
                .map((r) => String(r?.messageId ?? "").trim())
                .filter(Boolean)
                .map((id) => ({ itemIdentifier: id }));
            return { batchItemFailures: failures };
        }
        const eventCtx = this._eventContext(ctx);
        let failures = [];
        const wrapped = this._applyEventMiddlewares(handler);
        for (const record of records) {
            let recordError = null;
            try {
                await (wrapped ?? handler)(eventCtx, record);
            }
            catch (err) {
                recordError = err;
            }
            if (recordError) {
                failures.push({
                    itemIdentifier: String(record?.messageId ?? ""),
                });
            }
        }
        failures = failures.filter((f) => f.itemIdentifier);
        return { batchItemFailures: failures };
    }
    _kinesisHandlerForEvent(event) {
        const records = Array.isArray(event?.Records) ? event.Records : [];
        if (records.length === 0)
            return null;
        const streamName = kinesisStreamNameFromArn(String(records[0]?.eventSourceARN ?? ""));
        if (!streamName)
            return null;
        for (const route of this._kinesisRoutes) {
            if (route.streamName === streamName)
                return route.handler;
        }
        return null;
    }
    /** Serves a Kinesis event with partial-batch failure output. */
    async serveKinesisEvent(event, ctx) {
        const records = Array.isArray(event?.Records) ? event.Records : [];
        const handler = this._kinesisHandlerForEvent(event);
        if (!handler) {
            const failures = records
                .map(kinesisRecordSequenceNumber)
                .filter(Boolean)
                .map((id) => ({ itemIdentifier: id }));
            return { batchItemFailures: failures };
        }
        const eventCtx = this._eventContext(ctx);
        let failures = [];
        const wrapped = this._applyEventMiddlewares(handler);
        for (const record of records) {
            let recordError = null;
            try {
                await (wrapped ?? handler)(eventCtx, record);
            }
            catch (err) {
                recordError = err;
            }
            if (recordError) {
                failures.push({
                    itemIdentifier: kinesisRecordSequenceNumber(record),
                });
            }
        }
        failures = failures.filter((f) => f.itemIdentifier);
        return { batchItemFailures: failures };
    }
    _snsHandlerForEvent(event) {
        const records = Array.isArray(event?.Records) ? event.Records : [];
        if (records.length === 0)
            return null;
        const topicArn = String(records[0]?.Sns?.TopicArn ?? "").trim();
        const topicName = snsTopicNameFromArn(topicArn);
        if (!topicName)
            return null;
        for (const route of this._snsRoutes) {
            if (route.topicName === topicName)
                return route.handler;
        }
        return null;
    }
    /** Serves an SNS event through the registered topic handler. */
    async serveSNSEvent(event, ctx) {
        const records = Array.isArray(event?.Records) ? event.Records : [];
        const handler = this._snsHandlerForEvent(event);
        if (!handler) {
            throw new Error("apptheory: unrecognized sns topic");
        }
        const eventCtx = this._eventContext(ctx);
        const out = [];
        const wrapped = this._applyEventMiddlewares(handler);
        for (const record of records) {
            try {
                out.push(await (wrapped ?? handler)(eventCtx, record));
            }
            catch (err) {
                // A panicking / throwing user callback must not take down the SNS
                // adapter path with an arbitrary error; map it to the established
                // event-workload failure shape (same as the EventBridge adapter).
                throw sanitizeEventWorkloadError(err);
            }
        }
        return out;
    }
    _eventBridgeHandlerForEvent(event) {
        const resources = Array.isArray(event?.resources) ? event.resources : [];
        const source = String(event?.source ?? "").trim();
        const detailType = String(event["detail-type"] ??
            event?.detailType ??
            "").trim();
        if (resources.length === 0 && !source && !detailType)
            return null;
        for (const route of this._eventBridgeRoutes) {
            const sel = route.selector ?? {};
            if (sel.ruleName) {
                let matched = false;
                for (const resource of resources) {
                    if (eventBridgeRuleNameFromArn(resource) === sel.ruleName) {
                        matched = true;
                        break;
                    }
                }
                if (!matched)
                    continue;
                return route.handler;
            }
            if (sel.source && sel.source !== source)
                continue;
            if (sel.detailType && sel.detailType !== detailType)
                continue;
            return route.handler;
        }
        return null;
    }
    /** Serves an EventBridge event through registered selectors. */
    async serveEventBridge(event, ctx) {
        const handler = this._eventBridgeHandlerForEvent(event);
        if (!handler) {
            return null;
        }
        const eventCtx = this._eventContext(ctx);
        const observation = eventBridgeObservation(eventCtx, event);
        const wrapped = this._applyEventMiddlewares(handler);
        try {
            const out = await (wrapped ?? handler)(eventCtx, event);
            recordEventObservability(this._observability, observation, "success", "");
            return out;
        }
        catch (err) {
            recordEventObservability(this._observability, observation, "error", "app.internal");
            throw sanitizeEventWorkloadError(err);
        }
    }
    _dynamoDBHandlerForEvent(event) {
        const records = Array.isArray(event?.Records) ? event.Records : [];
        if (records.length === 0)
            return null;
        const tableName = dynamoDBTableNameFromStreamArn(String(records[0]?.eventSourceARN ?? ""));
        if (!tableName)
            return null;
        for (const route of this._dynamoDBRoutes) {
            if (route.tableName === tableName)
                return route.handler;
        }
        return null;
    }
    /** Serves a DynamoDB Streams event with partial-batch failure output. */
    async serveDynamoDBStream(event, ctx) {
        const records = Array.isArray(event?.Records) ? event.Records : [];
        const handler = this._dynamoDBHandlerForEvent(event);
        const eventCtx = this._eventContext(ctx);
        let failures = [];
        const wrapped = this._applyEventMiddlewares(handler);
        for (const record of records) {
            let recordError = null;
            try {
                if (!handler) {
                    throw eventWorkloadFailedError();
                }
                await (wrapped ?? handler)(eventCtx, record);
            }
            catch (err) {
                recordError = err;
            }
            const observation = dynamoDBStreamObservation(eventCtx, record);
            if (recordError) {
                failures.push({
                    itemIdentifier: dynamoDBStreamSequenceNumber(record),
                });
                recordEventObservability(this._observability, observation, "error", "app.internal");
                continue;
            }
            recordEventObservability(this._observability, observation, "success", "");
        }
        failures = failures.filter((f) => f.itemIdentifier);
        return { batchItemFailures: failures };
    }
    /** Detects and dispatches a supported Lambda event shape through one entrypoint. */
    async handleLambda(event, ctx) {
        if (!event || typeof event !== "object") {
            throw new Error("apptheory: event must be an object");
        }
        const record = event;
        const records = Array.isArray(record["Records"])
            ? record["Records"]
            : [];
        if (records.length > 0 && records[0] && typeof records[0] === "object") {
            const first = records[0];
            if ("Sns" in first) {
                return this.serveSNSEvent(event, ctx);
            }
            const src = String(first["eventSource"] ?? "").trim();
            if (src === "aws:sqs") {
                return this.serveSQSEvent(event, ctx);
            }
            if (src === "aws:kinesis") {
                return this.serveKinesisEvent(event, ctx);
            }
            if (src === "aws:dynamodb") {
                return this.serveDynamoDBStream(event, ctx);
            }
        }
        if (typeof (record["detail-type"] ?? undefined) === "string") {
            return this.serveEventBridge(event, ctx);
        }
        if (typeof record["detailType"] === "string") {
            return this.serveEventBridge(event, ctx);
        }
        if (isAppSyncResolverEvent(event)) {
            return this.serveAppSync(event, ctx);
        }
        if (record["requestContext"] &&
            typeof record["requestContext"] === "object") {
            const rc = record["requestContext"];
            if (typeof rc["connectionId"] === "string" &&
                String(rc["connectionId"]).trim()) {
                if (!this._webSocketEnabled) {
                    throw new Error("apptheory: unknown event type");
                }
                return this.serveWebSocket(event, ctx);
            }
            if (rc["http"] && typeof rc["http"] === "object") {
                if ("routeKey" in record &&
                    !isLambdaFunctionUrlDomain(rc["domainName"])) {
                    return this.serveAPIGatewayV2(event, ctx);
                }
                return this.serveLambdaFunctionURL(event, ctx);
            }
            if (rc["elb"] && typeof rc["elb"] === "object") {
                const elb = rc["elb"];
                if (typeof elb["targetGroupArn"] === "string" &&
                    String(elb["targetGroupArn"]).trim()) {
                    return this.serveALB(event, ctx);
                }
            }
            if (typeof record["httpMethod"] === "string" &&
                String(record["httpMethod"]).trim()) {
                return this.serveAPIGatewayProxy(event, ctx);
            }
        }
        throw new Error("apptheory: unknown event type");
    }
    /** Returns whether standard AWS Lambda environment markers are present. */
    isLambda() {
        return Boolean(process.env["AWS_LAMBDA_FUNCTION_NAME"] ||
            process.env["AWS_LAMBDA_RUNTIME_API"] ||
            process.env["LAMBDA_TASK_ROOT"] ||
            process.env["AWS_EXECUTION_ENV"]);
    }
}
const SECURE_OPTION_KEYS = new Set([
    "clock",
    "ids",
    "tier",
    "httpErrorFormat",
    "requestIdSource",
    "limits",
    "cors",
    "principalResolver",
    "tenantClaim",
    "policyHook",
    "observability",
    "webSocketSupport",
    "webSocketClientFactory",
]);
/** Closed-by-default AppTheory HTTP, AppSync, and WebSocket facade. */
export class SecureApp {
    #core;
    constructor(options = {}) {
        if (!options || typeof options !== "object" || Array.isArray(options)) {
            throw new Error("apptheory: invalid secure configuration");
        }
        for (const key of Object.keys(options)) {
            if (!SECURE_OPTION_KEYS.has(key)) {
                throw new Error("apptheory: invalid secure configuration");
            }
        }
        const tier = options.tier ?? "p2";
        if (tier !== "p0" && tier !== "p1" && tier !== "p2") {
            throw new Error("apptheory: invalid secure configuration");
        }
        if (options.principalResolver !== undefined &&
            typeof options.principalResolver !== "function") {
            throw new Error("apptheory: invalid secure configuration");
        }
        if (options.webSocketClientFactory !== undefined &&
            typeof options.webSocketClientFactory !== "function") {
            throw new Error("apptheory: invalid secure configuration");
        }
        const coreOptions = {
            tier,
            ...(options.clock !== undefined ? { clock: options.clock } : {}),
            ...(options.ids !== undefined ? { ids: options.ids } : {}),
            ...(options.httpErrorFormat !== undefined
                ? { httpErrorFormat: options.httpErrorFormat }
                : {}),
            ...(options.requestIdSource !== undefined
                ? { requestIdSource: options.requestIdSource }
                : {}),
            ...(options.limits !== undefined ? { limits: options.limits } : {}),
            ...(options.cors !== undefined ? { cors: options.cors } : {}),
            ...(options.tenantClaim !== undefined
                ? { tenantClaim: options.tenantClaim }
                : {}),
            ...(options.policyHook !== undefined
                ? { policyHook: options.policyHook }
                : {}),
            ...(options.observability !== undefined
                ? { observability: options.observability }
                : {}),
            ...(options.webSocketClientFactory !== undefined
                ? { webSocketClientFactory: options.webSocketClientFactory }
                : {}),
        };
        secureConstructionOptions.set(coreOptions, {
            principalResolver: options.principalResolver ?? null,
            webSocketSupport: Boolean(options.webSocketSupport),
        });
        this.#core = new App(coreOptions);
    }
    handle(method, pattern, handler, posture, options = {}) {
        this.#core[secureRegisterRoute](method, pattern, handler, posture, "http", "", "", options);
        return this;
    }
    get(pattern, handler, posture, options = {}) {
        return this.handle("GET", pattern, handler, posture, options);
    }
    post(pattern, handler, posture, options = {}) {
        return this.handle("POST", pattern, handler, posture, options);
    }
    put(pattern, handler, posture, options = {}) {
        return this.handle("PUT", pattern, handler, posture, options);
    }
    patch(pattern, handler, posture, options = {}) {
        return this.handle("PATCH", pattern, handler, posture, options);
    }
    options(pattern, handler, posture, options = {}) {
        return this.handle("OPTIONS", pattern, handler, posture, options);
    }
    delete(pattern, handler, posture, options = {}) {
        return this.handle("DELETE", pattern, handler, posture, options);
    }
    /**
     * Records one structured refusal outcome through this app's observability
     * hooks.
     *
     * The secure facade exposes the recorder so a closed-by-default application
     * does not have to leave the secure surface to record a refusal: it delegates
     * to the core app, so the secure path and the core path cannot disagree about
     * the record or its bounded labels.
     */
    recordRefusal(operation, reason) {
        this.#core.recordRefusal(operation, reason);
    }
    appSyncField(parentTypeName, fieldName, handler, posture) {
        this.#core[secureRegisterAppSync](parentTypeName, fieldName, handler, posture);
        return this;
    }
    webSocket(routeKey, handler, posture) {
        this.#core[secureRegisterWebSocket](routeKey, handler, posture);
        return this;
    }
    routes() {
        return this.#core[secureRoutesSnapshot]();
    }
    generateOpenAPI(spec) {
        return generateSecureOpenAPI(this.routes(), spec);
    }
    generateOpenAPIJSON(spec) {
        return generateSecureOpenAPIJSON(this.routes(), spec);
    }
    use(middleware) {
        this.#core.use(middleware);
        return this;
    }
    useEvents(middleware) {
        this.#core.useEvents(middleware);
        return this;
    }
    sqs(queueName, handler) {
        this.#core.sqs(queueName, handler);
        return this;
    }
    sns(topicName, handler) {
        this.#core.sns(topicName, handler);
        return this;
    }
    kinesis(streamName, handler) {
        this.#core.kinesis(streamName, handler);
        return this;
    }
    eventBridge(selector, handler) {
        this.#core.eventBridge(selector, handler);
        return this;
    }
    dynamoDB(tableName, handler) {
        this.#core.dynamoDB(tableName, handler);
        return this;
    }
    serve(request, ctx) {
        return this.#core.serve(request, ctx);
    }
    serveALB(event, ctx) {
        return this.#core.serveALB(event, ctx);
    }
    serveAPIGatewayProxy(event, ctx) {
        return this.#core.serveAPIGatewayProxy(event, ctx);
    }
    serveAPIGatewayV2(event, ctx) {
        return this.#core.serveAPIGatewayV2(event, ctx);
    }
    serveLambdaFunctionURL(event, ctx) {
        return this.#core.serveLambdaFunctionURL(event, ctx);
    }
    serveAppSync(event, ctx) {
        return this.#core.serveAppSync(event, ctx);
    }
    serveWebSocket(event, ctx) {
        return this.#core.serveWebSocket(event, ctx);
    }
    serveDynamoDBStream(event, ctx) {
        return this.#core.serveDynamoDBStream(event, ctx);
    }
    serveEventBridge(event, ctx) {
        return this.#core.serveEventBridge(event, ctx);
    }
    serveKinesisEvent(event, ctx) {
        return this.#core.serveKinesisEvent(event, ctx);
    }
    serveSNSEvent(event, ctx) {
        return this.#core.serveSNSEvent(event, ctx);
    }
    serveSQSEvent(event, ctx) {
        return this.#core.serveSQSEvent(event, ctx);
    }
    handleLambda(event, ctx) {
        return this.#core.handleLambda(event, ctx);
    }
    isLambda() {
        return this.#core.isLambda();
    }
}
/** Creates an AppTheory application with the provided runtime options. */
export function createApp(options = {}) {
    return new App(options);
}
/** Creates a Lambda Function URL streaming handler for an AppTheory app. */
export function createLambdaFunctionURLStreamingHandler(app) {
    const aws = globalThis.awslambda;
    if (aws && typeof aws === "object" && "streamifyResponse" in aws) {
        const streamify = aws
            .streamifyResponse;
        if (streamify) {
            return streamify((event, responseStream, ctx) => serveLambdaFunctionURLStreaming(app, event, responseStream, ctx));
        }
    }
    return async (event, ctx) => app.serveLambdaFunctionURL(event, ctx);
}
function isAbortSignalLike(value) {
    return typeof AbortSignal !== "undefined" && value instanceof AbortSignal;
}
function abortSignalFromTimeoutCarrier(value) {
    if (isAbortSignalLike(value)) {
        return value;
    }
    if (value && typeof value === "object") {
        const signal = value.signal;
        if (isAbortSignalLike(signal)) {
            return signal;
        }
    }
    return null;
}
function timeoutContextCarrier(parent, signal) {
    if (parent == null) {
        return signal;
    }
    if (typeof parent === "object") {
        return { ...parent, signal };
    }
    return { parent, signal };
}
// isLambdaFunctionUrlDomain reports whether a provider requestContext domainName
// belongs to a Lambda Function URL endpoint, for example
// "abcd1234.lambda-url.us-east-1.on.aws". Function URL payloads carry a
// top-level routeKey just like API Gateway v2, so routeKey presence alone is not
// a safe discriminator.
function isLambdaFunctionUrlDomain(value) {
    const host = String(value ?? "")
        .trim()
        .toLowerCase();
    return host.includes(".lambda-url.") && host.endsWith(".on.aws");
}
function cloneContextWithTimeoutCarrier(ctx, carrier) {
    const ctxInternal = ctx;
    const clone = new Context({
        request: ctx.request,
        params: ctx.params,
        clock: ctxInternal._clock,
        ids: ctxInternal._ids,
        ctx: carrier,
        requestId: ctx.requestId,
        traceId: ctx.traceId,
        tenantId: ctx.tenantId,
        requestedTenantId: ctx.requestedTenantId,
        authIdentity: ctx.authIdentity,
        clientRequestId: ctx.clientRequestId,
        tenantBound: ctx.tenantBound,
        tenantBindingRequired: ctx.tenantBindingRequired,
        remainingMs: ctx.remainingMs,
        middlewareTrace: ctx.middlewareTrace,
        webSocket: ctx.asWebSocket(),
        appSync: ctx.asAppSync(),
    });
    const cloneInternal = clone;
    cloneInternal._values = ctxInternal._values;
    cloneInternal._securePrincipal = cloneSecurePrincipal(ctxInternal._securePrincipal);
    return clone;
}
function normalizeTimeoutConfig(config) {
    let defaultTimeoutMs = Number(config?.defaultTimeoutMs ?? 0);
    if (!Number.isFinite(defaultTimeoutMs))
        defaultTimeoutMs = 0;
    defaultTimeoutMs = Math.floor(defaultTimeoutMs);
    if (defaultTimeoutMs === 0)
        defaultTimeoutMs = 30_000;
    const timeoutMessage = String(config?.timeoutMessage ?? "").trim() || "request timeout";
    const operationTimeoutsMs = config?.operationTimeoutsMs &&
        typeof config.operationTimeoutsMs === "object"
        ? config.operationTimeoutsMs
        : null;
    const tenantTimeoutsMs = config?.tenantTimeoutsMs && typeof config.tenantTimeoutsMs === "object"
        ? config.tenantTimeoutsMs
        : null;
    return {
        defaultTimeoutMs,
        operationTimeoutsMs,
        tenantTimeoutsMs,
        timeoutMessage,
    };
}
function timeoutForContext(ctx, config) {
    let timeoutMs = Number(config?.defaultTimeoutMs ?? 0);
    if (!Number.isFinite(timeoutMs))
        timeoutMs = 0;
    const tenant = String(ctx?.tenantId ?? "").trim();
    if (tenant && config?.tenantTimeoutsMs && tenant in config.tenantTimeoutsMs) {
        const override = Number(config.tenantTimeoutsMs[tenant]);
        if (Number.isFinite(override)) {
            timeoutMs = override;
        }
    }
    const method = String(ctx?.request?.method ?? "")
        .trim()
        .toUpperCase();
    const path = String(ctx?.request?.path ?? "").trim() || "/";
    const op = `${method}:${path}`;
    if (config?.operationTimeoutsMs && op in config.operationTimeoutsMs) {
        const override = Number(config.operationTimeoutsMs[op]);
        if (Number.isFinite(override)) {
            timeoutMs = override;
        }
    }
    const remainingMs = Number(ctx?.remainingMs ?? 0);
    if (Number.isFinite(remainingMs) &&
        remainingMs > 0 &&
        remainingMs < timeoutMs) {
        timeoutMs = remainingMs;
    }
    timeoutMs = Math.floor(timeoutMs);
    return timeoutMs;
}
/**
 * Creates middleware that fails requests closed when timeout policy expires.
 *
 * The handler chain runs on the invoking task with an abort signal that carries
 * the deadline, and the middleware reports `app.timeout` once the chain returns
 * if its abort signal fired. It starts no handler promise, race, or task of its
 * own: a handler that observes its signal unwinds immediately, and a handler
 * that ignores it runs until it returns, bounded by the Lambda function timeout
 * rather than abandoned by the middleware. There is no grace window and no
 * abandoned work, and a handler that ignores cancellation can hold the
 * invocation until the Lambda function timeout.
 */
export function timeoutMiddleware(config = {}) {
    const cfg = normalizeTimeoutConfig(config);
    return async (ctx, next) => {
        const timeoutMs = timeoutForContext(ctx, cfg);
        if (timeoutMs <= 0) {
            return next(ctx);
        }
        const controller = new AbortController();
        const parentSignal = abortSignalFromTimeoutCarrier(ctx?.ctx ?? null);
        let removeParentAbortListener = () => { };
        if (parentSignal) {
            if (parentSignal.aborted) {
                controller.abort(parentSignal.reason);
            }
            else {
                const onParentAbort = () => controller.abort(parentSignal.reason);
                parentSignal.addEventListener("abort", onParentAbort, { once: true });
                removeParentAbortListener = () => parentSignal.removeEventListener("abort", onParentAbort);
            }
        }
        const handlerCtx = cloneContextWithTimeoutCarrier(ctx, timeoutContextCarrier(ctx?.ctx ?? null, controller.signal));
        const timer = setTimeout(() => {
            controller.abort(cfg.timeoutMessage);
        }, timeoutMs);
        try {
            const resp = await next(handlerCtx);
            if (!controller.signal.aborted) {
                return resp;
            }
        }
        catch (err) {
            if (!controller.signal.aborted) {
                throw err;
            }
        }
        finally {
            clearTimeout(timer);
            removeParentAbortListener();
        }
        throw new AppError("app.timeout", cfg.timeoutMessage);
    };
}
function extractTenantId(headers, query) {
    const headerTenant = firstHeaderValue(headers, "x-tenant-id");
    if (headerTenant)
        return headerTenant;
    const values = query["tenant"] ?? [];
    return values.length > 0 ? String(values[0]) : "";
}
function isCorsPreflight(method, headers) {
    return (normalizeMethod(method) === "OPTIONS" &&
        Boolean(firstHeaderValue(headers, "access-control-request-method")));
}
function normalizeCorsConfig(cors) {
    const allowCredentials = Boolean(cors?.allowCredentials);
    let allowedOrigins = null;
    if (cors && typeof cors === "object" && "allowedOrigins" in cors) {
        const raw = cors.allowedOrigins;
        if (Array.isArray(raw)) {
            const normalized = [];
            for (const origin of raw) {
                const trimmed = String(origin ?? "").trim();
                if (!trimmed)
                    continue;
                if (trimmed === "*") {
                    allowedOrigins = ["*"];
                    break;
                }
                normalized.push(trimmed);
            }
            if (!allowedOrigins) {
                allowedOrigins = normalized;
            }
        }
    }
    let allowHeaders = null;
    if (cors && typeof cors === "object" && "allowHeaders" in cors) {
        const raw = cors.allowHeaders;
        if (Array.isArray(raw)) {
            const normalized = [];
            for (const header of raw) {
                const trimmed = String(header ?? "").trim();
                if (!trimmed)
                    continue;
                normalized.push(trimmed);
            }
            allowHeaders = normalized;
        }
    }
    let allowMethods = null;
    if (cors && typeof cors === "object" && "allowMethods" in cors) {
        const raw = cors.allowMethods;
        if (Array.isArray(raw)) {
            const normalized = [];
            const seen = new Set();
            for (const method of raw) {
                const normalizedMethod = String(method ?? "")
                    .trim()
                    .toUpperCase();
                if (!normalizedMethod)
                    continue;
                if (seen.has(normalizedMethod))
                    continue;
                seen.add(normalizedMethod);
                normalized.push(normalizedMethod);
            }
            allowMethods = normalized;
        }
    }
    return { allowedOrigins, allowCredentials, allowHeaders, allowMethods };
}
function corsOriginAllowed(origin, cors) {
    const originValue = String(origin ?? "").trim();
    if (!originValue)
        return false;
    const allowed = cors.allowedOrigins;
    if (allowed === null) {
        return !cors.allowCredentials;
    }
    if (!Array.isArray(allowed) || allowed.length === 0) {
        return false;
    }
    return allowed.some((entry) => entry === "*" || entry === originValue);
}
/**
 * Returns the exact declared method set for the preflight answer, or "" when the
 * stage declared no method. It never consults the requested method: an
 * undeclared method is not admitted.
 */
function corsAllowMethodsValue(cors) {
    const methods = Array.isArray(cors.allowMethods) ? cors.allowMethods : [];
    if (methods.length === 0)
        return "";
    return methods.join(", ");
}
function corsAllowHeadersValue(cors) {
    const headers = Array.isArray(cors.allowHeaders) ? cors.allowHeaders : [];
    if (headers.length > 0) {
        return headers.join(", ");
    }
    if (cors.allowCredentials) {
        return "Content-Type, Authorization";
    }
    return "";
}
function finalizeP1Response(resp, requestId, origin, cors) {
    const headers = canonicalizeHeaders(resp.headers ?? {});
    if (requestId) {
        headers["x-request-id"] = [String(requestId)];
    }
    if (origin && corsOriginAllowed(origin, cors)) {
        headers["access-control-allow-origin"] = [String(origin)];
        headers["vary"] = vary(headers["vary"], "origin");
        if (cors.allowCredentials) {
            headers["access-control-allow-credentials"] = ["true"];
        }
        const allowHeaders = corsAllowHeadersValue(cors);
        if (allowHeaders) {
            headers["access-control-allow-headers"] = [allowHeaders];
        }
    }
    return { ...resp, headers };
}
function defaultPolicyMessage(code) {
    switch (String(code ?? "").trim()) {
        case "app.rate_limited":
            return "rate limited";
        case "app.overloaded":
            return "overloaded";
        default:
            return "internal error";
    }
}
function limitResponseBodyStream(bodyStream, initialBytes, maxResponseBytes) {
    return (async function* () {
        let emitted = Math.max(0, Number(initialBytes) || 0);
        for await (const chunk of normalizeBodyStream(bodyStream)) {
            const bytes = Buffer.from(chunk ?? []);
            if (bytes.length === 0) {
                yield bytes;
                continue;
            }
            if (emitted + bytes.length > maxResponseBytes) {
                throw new AppError("app.too_large", "response too large");
            }
            emitted += bytes.length;
            yield bytes;
        }
    })();
}
function extractRemainingMs(ctx) {
    if (ctx && typeof ctx === "object") {
        if (typeof ctx
            .getRemainingTimeInMillis === "function") {
            const value = Number(ctx.getRemainingTimeInMillis());
            if (Number.isFinite(value) && value > 0) {
                return Math.floor(value);
            }
            return 0;
        }
        if ("remaining_ms" in ctx) {
            const value = Number(ctx["remaining_ms"]);
            if (Number.isFinite(value) && value > 0) {
                return Math.floor(value);
            }
            return 0;
        }
    }
    return 0;
}
const EVENT_WORKLOAD_FAILED_MESSAGE = "apptheory: event workload failed";
const EVENT_TRIGGER_EVENTBRIDGE = "eventbridge";
const EVENT_TRIGGER_DYNAMODB_STREAM = "dynamodb_stream";
function eventWorkloadFailedError() {
    return new Error(EVENT_WORKLOAD_FAILED_MESSAGE);
}
function kinesisRecordSequenceNumber(record) {
    return String(record?.kinesis?.sequenceNumber ?? "").trim();
}
function dynamoDBStreamSequenceNumber(record) {
    const change = record?.dynamodb;
    if (!change || typeof change !== "object")
        return "";
    return String(change["SequenceNumber"] ?? "").trim();
}
function sanitizeEventWorkloadError(err) {
    if (isSafeEventError(err)) {
        return err;
    }
    return eventWorkloadFailedError();
}
function isSafeEventError(err) {
    if (!(err instanceof Error))
        return false;
    return err.safeEventError === true;
}
function eventBridgeObservation(ctx, event) {
    const envelope = normalizeEventBridgeWorkloadEnvelope(ctx, event);
    return {
        trigger: EVENT_TRIGGER_EVENTBRIDGE,
        requestId: envelope.request_id,
        correlationId: envelope.correlation_id,
        source: envelope.source,
        detailType: envelope.detail_type,
        tableName: "",
        eventId: "",
        eventName: "",
    };
}
function dynamoDBStreamObservation(ctx, record) {
    const summary = normalizeDynamoDBStreamRecord(record);
    return {
        trigger: EVENT_TRIGGER_DYNAMODB_STREAM,
        requestId: eventContextRequestId(ctx),
        correlationId: summary.event_id,
        source: "",
        detailType: "",
        tableName: summary.table_name,
        eventId: summary.event_id,
        eventName: summary.event_name,
    };
}
function eventContextRequestId(ctx) {
    return typeof ctx?.requestId === "string" ? ctx.requestId.trim() : "";
}
function recordEventObservability(hooks, observation, outcome, errorCode) {
    if (!hooks)
        return;
    const level = errorCode || outcome === "error" ? "error" : "info";
    if (typeof hooks.log === "function") {
        const record = {
            level,
            event: "event.completed",
            requestId: observation.requestId,
            tenantId: "",
            method: "",
            path: "",
            status: 0,
            errorCode,
            durationMs: 0,
        };
        addNonEmptyLogField(record, "trigger", observation.trigger);
        addNonEmptyLogField(record, "correlationId", observation.correlationId);
        addNonEmptyLogField(record, "source", observation.source);
        addNonEmptyLogField(record, "detailType", observation.detailType);
        addNonEmptyLogField(record, "tableName", observation.tableName);
        addNonEmptyLogField(record, "eventId", observation.eventId);
        addNonEmptyLogField(record, "eventName", observation.eventName);
        hooks.log(record);
    }
    if (typeof hooks.metric === "function") {
        hooks.metric({
            name: "apptheory.event",
            value: 1,
            durationMs: 0,
            tags: eventMetricTags(observation, outcome, errorCode),
        });
    }
    if (typeof hooks.span === "function") {
        hooks.span({
            name: eventSpanName(observation),
            attributes: eventSpanAttributes(observation, outcome, errorCode),
        });
    }
}
function addNonEmptyLogField(record, field, value) {
    const normalized = String(value ?? "").trim();
    if (!normalized)
        return;
    record[field] = normalized;
}
function eventMetricTags(observation, outcome, errorCode) {
    const tags = {
        correlation_id: observation.correlationId,
        error_code: errorCode,
        outcome,
        trigger: observation.trigger,
    };
    if (observation.trigger === EVENT_TRIGGER_EVENTBRIDGE) {
        tags["detail_type"] = observation.detailType;
        tags["source"] = observation.source;
    }
    else if (observation.trigger === EVENT_TRIGGER_DYNAMODB_STREAM) {
        tags["event_name"] = observation.eventName;
        tags["table_name"] = observation.tableName;
    }
    return tags;
}
function eventSpanName(observation) {
    if (observation.trigger === EVENT_TRIGGER_EVENTBRIDGE) {
        return `${EVENT_TRIGGER_EVENTBRIDGE} ${observation.source} ${observation.detailType}`;
    }
    if (observation.trigger === EVENT_TRIGGER_DYNAMODB_STREAM) {
        return `${EVENT_TRIGGER_DYNAMODB_STREAM} ${observation.tableName} ${observation.eventName}`;
    }
    return observation.trigger;
}
function eventSpanAttributes(observation, outcome, errorCode) {
    const attrs = {
        "correlation.id": observation.correlationId,
        "error.code": errorCode,
        outcome,
        trigger: observation.trigger,
    };
    if (observation.trigger === EVENT_TRIGGER_EVENTBRIDGE) {
        attrs["event.detail_type"] = observation.detailType;
        attrs["event.source"] = observation.source;
    }
    else if (observation.trigger === EVENT_TRIGGER_DYNAMODB_STREAM) {
        attrs["dynamodb.event_id"] = observation.eventId;
        attrs["dynamodb.event_name"] = observation.eventName;
        attrs["dynamodb.table_name"] = observation.tableName;
    }
    return attrs;
}
function recordObservability(hooks, { method, path, route, requestId, tenantId, traceId, status, errorCode, durationMs: requestDurationMs, }) {
    if (!hooks)
        return;
    const observedDurationMs = Math.max(0, Math.trunc(requestDurationMs));
    let level = "info";
    if (status >= 500) {
        level = "error";
    }
    else if (status >= 400) {
        level = "warn";
    }
    if (typeof hooks.log === "function") {
        const logRecord = {
            level,
            event: "request.completed",
            requestId,
            tenantId,
            method,
            path,
            status,
            errorCode,
            durationMs: observedDurationMs,
        };
        const resolvedTraceId = String(traceId ?? "").trim();
        if (resolvedTraceId) {
            logRecord.traceId = resolvedTraceId;
        }
        hooks.log(logRecord);
    }
    if (typeof hooks.metric === "function") {
        hooks.metric({
            name: "apptheory.request",
            value: 1,
            durationMs: observedDurationMs,
            tags: {
                method,
                path,
                // route and status_class are the bounded metric dimensions: the concrete
                // path and raw status stay available on the log and span records, while a
                // first-party metric sink dimensions only on these finite values so
                // attacker-selected paths (or tenant hints) cannot mint unbounded
                // CloudWatch metric series.
                route: routeTemplateOrUnmatched(route),
                status: String(status),
                status_class: statusClass(status),
                error_code: errorCode,
                tenant_id: tenantId,
            },
        });
    }
    if (typeof hooks.span === "function") {
        const attributes = {
            "http.method": method,
            "http.route": path,
            "http.status_code": String(status),
            "request.id": requestId,
            "tenant.id": tenantId,
            "error.code": errorCode,
        };
        const resolvedTraceId = String(traceId ?? "").trim();
        if (resolvedTraceId) {
            attributes["trace.id"] = resolvedTraceId;
        }
        hooks.span({
            name: `http ${method} ${path}`,
            attributes,
        });
    }
}
// UNMATCHED_ROUTE_TEMPLATE is the bounded route label recorded for a request that
// did not match a registered route template (an unknown path, a method mismatch,
// an adapter decode failure). It keeps the metric route dimension finite even
// though the concrete request path is attacker-controlled.
const UNMATCHED_ROUTE_TEMPLATE = "unmatched";
function routeTemplateOrUnmatched(route) {
    const resolved = String(route ?? "").trim();
    return resolved || UNMATCHED_ROUTE_TEMPLATE;
}
function statusClass(status) {
    if (status >= 100 && status < 200)
        return "1xx";
    if (status >= 200 && status < 300)
        return "2xx";
    if (status >= 300 && status < 400)
        return "3xx";
    if (status >= 400 && status < 500)
        return "4xx";
    if (status >= 500 && status < 600)
        return "5xx";
    return "unknown";
}
function durationMs(startedAtMs, finishedAtMs) {
    const delta = Math.trunc(finishedAtMs - startedAtMs);
    return delta > 0 ? delta : 0;
}
function formatAllowHeader(methods) {
    const unique = new Set();
    for (const m of methods ?? []) {
        const normalized = normalizeMethod(m);
        if (normalized)
            unique.add(normalized);
    }
    return [...unique].sort().join(", ");
}
//# sourceMappingURL=app.js.map