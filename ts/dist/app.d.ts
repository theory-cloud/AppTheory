import type { ALBTargetGroupRequest, ALBTargetGroupResponse, AppSyncResolverEvent, APIGatewayProxyRequest, APIGatewayProxyResponse, APIGatewayV2HTTPRequest, APIGatewayV2HTTPResponse, APIGatewayWebSocketProxyRequest, DynamoDBStreamEvent, DynamoDBStreamEventResponse, DynamoDBStreamRecord, EventBridgeEvent, EventBridgeSelector, KinesisEvent, KinesisEventResponse, KinesisEventRecord, LambdaFunctionURLRequest, LambdaFunctionURLResponse, SNSEvent, SNSEventRecord, SQSEvent, SQSEventResponse, SQSMessage } from "./aws-types.js";
import { type Clock } from "./clock.js";
import { Context, EventContext } from "./context.js";
import type { EventMiddleware, Handler, Middleware, RouteGuard, WebSocketClientFactory } from "./context.js";
import { type HTTPErrorFormat } from "./http-error-format.js";
import { type IdGenerator } from "./ids.js";
import { type RequestIdSource } from "./request-id-source.js";
import { generateSecureOpenAPI, type SecureOpenAPISpec } from "./secure-openapi.js";
import { type SecurePrincipal } from "./secure-principal.js";
import type { Headers, Request, Response } from "./types.js";
export type { PrincipalKind, SecurePrincipal } from "./secure-principal.js";
export type { OpenAPIAuthSchemes, SecureOpenAPISpec, } from "./secure-openapi.js";
/** Runtime tier selected for AppTheory request handling. */
export type Tier = "p0" | "p1" | "p2";
/** Request and response byte guardrails for the runtime. */
export interface Limits {
    maxRequestBytes?: number;
    maxResponseBytes?: number;
}
/** CORS policy applied by P1 and P2 HTTP response finalization. */
export interface CORSConfig {
    allowedOrigins?: string[];
    allowCredentials?: boolean;
    allowHeaders?: string[];
    /**
     * The exact set of HTTP methods the preflight answer declares in
     * Access-Control-Allow-Methods.
     *
     * The runtime never echoes Access-Control-Request-Method: the preflight
     * answer is the declared set, so a method the stage did not name is not
     * admitted. It fails closed when no method is declared — an omitted and an
     * explicit empty set behave identically and answer no method at all (no
     * Access-Control-Allow-Methods header), rather than falling back to an echo
     * of whatever the caller asked for.
     */
    allowMethods?: string[];
}
/** Per-route registration options. */
export interface RouteOptions {
    authRequired?: boolean;
    /** Runs after route authorization and before application middleware. */
    guard?: RouteGuard;
}
/** Hook that resolves the authenticated identity for protected routes. */
export type AuthHook = (ctx: Context) => string | Promise<string>;
/** Richer auth state resolved for a request by a principal-aware auth hook. */
export interface AuthPrincipal {
    identity: string;
    scopes?: string[];
    claims?: Record<string, unknown>;
}
/** Principal-aware auth hook resolving the current request principal. */
export type PrincipalAuthHook = (ctx: Context) => AuthPrincipal | null | Promise<AuthPrincipal | null>;
/** Decision returned by a P2 policy hook to fail a request closed. */
export interface PolicyDecision {
    code: string;
    message?: string;
    headers?: Headers;
}
/** P2 policy hook used for rate limiting or load shedding decisions. */
export type PolicyHook = (ctx: Context) => PolicyDecision | null | undefined | Promise<PolicyDecision | null | undefined>;
/** Portable P2 request log record emitted by observability hooks. */
export interface LogRecord {
    level: string;
    event: string;
    requestId: string;
    tenantId: string;
    method: string;
    path: string;
    status: number;
    errorCode: string;
    durationMs: number;
    traceId?: string;
    trigger?: string;
    correlationId?: string;
    source?: string;
    detailType?: string;
    tableName?: string;
    eventId?: string;
    eventName?: string;
}
/** Portable P2 metric record emitted by observability hooks. */
export interface MetricRecord {
    name: string;
    value: number;
    durationMs: number;
    tags: Record<string, string>;
}
/** Portable P2 span-shaped record emitted by observability hooks. */
export interface SpanRecord {
    name: string;
    attributes: Record<string, string>;
}
/** Callbacks that receive AppTheory P2 log, metric, and span records. */
export interface ObservabilityHooks {
    log?: (record: LogRecord) => void;
    metric?: (record: MetricRecord) => void;
    span?: (record: SpanRecord) => void;
}
/** Timeout middleware configuration for operations and tenants. */
export interface TimeoutConfig {
    defaultTimeoutMs?: number;
    operationTimeoutsMs?: Record<string, number>;
    tenantTimeoutsMs?: Record<string, number>;
    timeoutMessage?: string;
}
export type { HTTPErrorFormat } from "./http-error-format.js";
export { HTTP_ERROR_FORMAT_FLAT_LEGACY, HTTP_ERROR_FORMAT_NESTED, } from "./http-error-format.js";
/** Handler for one SQS message in a batch. */
export type SQSHandler = (ctx: EventContext, message: SQSMessage) => void | Promise<void>;
/** Handler for one Kinesis record in a batch. */
export type KinesisHandler = (ctx: EventContext, record: KinesisEventRecord) => void | Promise<void>;
/** Handler for one SNS record. */
export type SNSHandler = (ctx: EventContext, record: SNSEventRecord) => unknown | Promise<unknown>;
/** Handler for one DynamoDB Streams record in a batch. */
export type DynamoDBStreamHandler = (ctx: EventContext, record: DynamoDBStreamRecord) => void | Promise<void>;
/** Handler for an EventBridge event. */
export type EventBridgeHandler = (ctx: EventContext, event: EventBridgeEvent) => unknown | Promise<unknown>;
declare const authPostureBrand: unique symbol;
/** Opaque secure-route authorization posture. */
export interface AuthPosture {
    readonly [authPostureBrand]: true;
}
export type AuthPostureKind = "public" | "optional" | "authenticated" | "authenticated_any_of" | "internal_only";
/** Creates an anonymous secure route posture. */
export declare function Public(): AuthPosture;
/** Creates an optional-principal secure route posture. */
export declare function Optional(): AuthPosture;
/** Creates an authenticated secure route posture requiring all supplied scopes. */
export declare function Authenticated(...scopes: string[]): AuthPosture;
/** Creates an authenticated secure route posture requiring at least one supplied scope. */
export declare function AuthenticatedAnyOf(...scopes: string[]): AuthPosture;
/** Creates an internal-principal-only secure route posture. */
export declare function InternalOnly(): AuthPosture;
export type SecurePrincipalResolver = (ctx: Context) => SecurePrincipal | null | undefined | Promise<SecurePrincipal | null | undefined>;
export type SecureRouteSurface = "http" | "appsync" | "websocket";
/** Immutable secure route introspection metadata. */
export interface SecureRoute {
    surface: SecureRouteSurface;
    method: string;
    path: string;
    posture: AuthPostureKind;
    scopes?: string[];
    appSyncParentType?: string;
    appSyncField?: string;
    webSocketRouteKey?: string;
}
/** Closed options accepted by SecureApp. */
export interface SecureOptions {
    clock?: Clock;
    ids?: IdGenerator;
    tier?: Tier;
    httpErrorFormat?: HTTPErrorFormat;
    requestIdSource?: RequestIdSource;
    limits?: Limits;
    cors?: CORSConfig;
    principalResolver?: SecurePrincipalResolver;
    tenantClaim?: string;
    policyHook?: PolicyHook;
    observability?: ObservabilityHooks;
    webSocketSupport?: boolean;
    webSocketClientFactory?: WebSocketClientFactory;
}
/** Options accepted by the legacy App constructor. */
interface AppOptions {
    clock?: Clock;
    ids?: IdGenerator;
    tier?: Tier;
    httpErrorFormat?: HTTPErrorFormat;
    requestIdSource?: RequestIdSource;
    limits?: Limits;
    cors?: CORSConfig;
    authHook?: AuthHook;
    authPrincipalHook?: PrincipalAuthHook;
    tenantClaim?: string;
    policyHook?: PolicyHook;
    observability?: ObservabilityHooks;
    webSocketClientFactory?: WebSocketClientFactory;
}
declare const secureRegisterRoute: unique symbol;
declare const secureRegisterAppSync: unique symbol;
declare const secureRegisterWebSocket: unique symbol;
declare const secureRoutesSnapshot: unique symbol;
/**
 * Contract-first application container for routes, middleware, and Lambda event dispatch.
 *
 * @deprecated Use SecureApp for new HTTP, AppSync, and WebSocket applications.
 * Existing App behavior remains frozen for compatibility.
 */
export declare class App {
    private readonly _router;
    private readonly _clock;
    private readonly _ids;
    private readonly _tier;
    private readonly _httpErrorFormat;
    private readonly _requestIdSource;
    private readonly _limits;
    private readonly _cors;
    private readonly _authHook;
    private readonly _authPrincipalHook;
    private readonly _tenantClaim;
    private readonly _policyHook;
    private readonly _observability;
    private readonly _webSocketRoutes;
    private _webSocketEnabled;
    private readonly _webSocketClientFactory;
    private readonly _sqsRoutes;
    private readonly _kinesisRoutes;
    private readonly _snsRoutes;
    private readonly _eventBridgeRoutes;
    private readonly _dynamoDBRoutes;
    private readonly _middlewares;
    private readonly _eventMiddlewares;
    private readonly _secure;
    private readonly _securePrincipalResolver;
    private readonly _secureRoutes;
    constructor(options?: AppOptions);
    /** Returns the configured HTTP error-envelope format. */
    getHTTPErrorFormat(): HTTPErrorFormat;
    /** Registers a handler for an HTTP method and route pattern. */
    handle(method: string, pattern: string, handler: Handler, options?: RouteOptions): this;
    [secureRegisterRoute](method: string, pattern: string, handler: Handler, postureValue: AuthPosture, surface: "http" | "appsync", appSyncParentType?: string, appSyncField?: string, options?: RouteOptions): void;
    [secureRegisterAppSync](parentTypeName: string, fieldName: string, handler: Handler, posture: AuthPosture): void;
    [secureRegisterWebSocket](routeKey: string, handler: Handler, postureValue: AuthPosture): void;
    [secureRoutesSnapshot](): SecureRoute[];
    /**
     * Registers a route and throws registration errors.
     *
     * Fluent registration fails closed with a startup throw. The Strict variants are
     * the supported error-returning registration API for callers that register
     * conditionally and want to log the failure and continue: they throw the same
     * canonical AppTheoryError the fluent path throws, so a caller can catch it
     * rather than guarding every registration site.
     */
    handleStrict(method: string, pattern: string, handler: Handler, options?: RouteOptions): this;
    /** Registers a GET route handler. */
    get(pattern: string, handler: Handler): this;
    /** Registers a POST route handler. */
    post(pattern: string, handler: Handler): this;
    /** Registers a PUT route handler. */
    put(pattern: string, handler: Handler): this;
    /** Registers a PATCH route handler. */
    patch(pattern: string, handler: Handler): this;
    /** Registers an OPTIONS route handler. */
    options(pattern: string, handler: Handler): this;
    /** Registers a DELETE route handler. */
    delete(pattern: string, handler: Handler): this;
    /** Appends HTTP middleware around route handlers. */
    use(middleware: Middleware): this;
    /** Appends event middleware around event workload handlers. */
    useEvents(middleware: EventMiddleware): this;
    private _applyMiddlewares;
    private _applyEventMiddlewares;
    private _httpErrorResponse;
    private _httpErrorResponseWithRequestIdTraceId;
    private _responseForHTTPError;
    private _recordAdapterDecodeError;
    private _responseForHTTPErrorWithRequestIdTraceId;
    private _authorizeSecure;
    private _tenantBindingRequired;
    private _authenticate;
    private _bindVerifiedPrincipal;
    private _bindVerifiedTenant;
    /** Registers a WebSocket route handler by route key. */
    webSocket(routeKey: string, handler: Handler): this;
    /** Registers an SQS queue handler by queue name. */
    sqs(queueName: string, handler: SQSHandler): this;
    /** Registers a Kinesis stream handler by stream name. */
    kinesis(streamName: string, handler: KinesisHandler): this;
    /** Registers an SNS topic handler by topic name. */
    sns(topicName: string, handler: SNSHandler): this;
    /** Registers an EventBridge handler for a selector. */
    eventBridge(selector: EventBridgeSelector, handler: EventBridgeHandler): this;
    /** Registers a DynamoDB Streams handler by table name. */
    dynamoDB(tableName: string, handler: DynamoDBStreamHandler): this;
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
    recordRefusal(operation: string, reason: string): void;
    /** Serves a normalized AppTheory request and returns a normalized response. */
    serve(request: Request, ctx?: unknown): Promise<Response>;
    private _serve;
    /** Serves an API Gateway HTTP API v2 event. */
    serveAPIGatewayV2(event: APIGatewayV2HTTPRequest, ctx?: unknown): Promise<APIGatewayV2HTTPResponse>;
    /** Serves a Lambda Function URL event. */
    serveLambdaFunctionURL(event: LambdaFunctionURLRequest, ctx?: unknown): Promise<LambdaFunctionURLResponse>;
    /** Serves an API Gateway REST proxy event. */
    serveAPIGatewayProxy(event: APIGatewayProxyRequest, ctx?: unknown): Promise<APIGatewayProxyResponse>;
    /** Serves an ALB target group event. */
    serveALB(event: ALBTargetGroupRequest, ctx?: unknown): Promise<ALBTargetGroupResponse>;
    /** Serves an AppSync direct Lambda resolver event. */
    serveAppSync(event: AppSyncResolverEvent, ctx?: unknown): Promise<unknown>;
    private _webSocketRouteForEvent;
    /** Serves an API Gateway WebSocket event. */
    serveWebSocket(event: APIGatewayWebSocketProxyRequest, ctx?: unknown): Promise<APIGatewayProxyResponse>;
    private _eventContext;
    private _sqsHandlerForEvent;
    /** Serves an SQS event with partial-batch failure output. */
    serveSQSEvent(event: SQSEvent, ctx?: unknown): Promise<SQSEventResponse>;
    private _kinesisHandlerForEvent;
    /** Serves a Kinesis event with partial-batch failure output. */
    serveKinesisEvent(event: KinesisEvent, ctx?: unknown): Promise<KinesisEventResponse>;
    private _snsHandlerForEvent;
    /** Serves an SNS event through the registered topic handler. */
    serveSNSEvent(event: SNSEvent, ctx?: unknown): Promise<unknown[]>;
    private _eventBridgeHandlerForEvent;
    /** Serves an EventBridge event through registered selectors. */
    serveEventBridge(event: EventBridgeEvent, ctx?: unknown): Promise<unknown>;
    private _dynamoDBHandlerForEvent;
    /** Serves a DynamoDB Streams event with partial-batch failure output. */
    serveDynamoDBStream(event: DynamoDBStreamEvent, ctx?: unknown): Promise<DynamoDBStreamEventResponse>;
    /** Detects and dispatches a supported Lambda event shape through one entrypoint. */
    handleLambda(event: unknown, ctx?: unknown): Promise<unknown>;
    /** Returns whether standard AWS Lambda environment markers are present. */
    isLambda(): boolean;
}
/** Closed-by-default AppTheory HTTP, AppSync, and WebSocket facade. */
export declare class SecureApp {
    #private;
    constructor(options?: SecureOptions);
    handle(method: string, pattern: string, handler: Handler, posture: AuthPosture, options?: RouteOptions): this;
    get(pattern: string, handler: Handler, posture: AuthPosture, options?: RouteOptions): this;
    post(pattern: string, handler: Handler, posture: AuthPosture, options?: RouteOptions): this;
    put(pattern: string, handler: Handler, posture: AuthPosture, options?: RouteOptions): this;
    patch(pattern: string, handler: Handler, posture: AuthPosture, options?: RouteOptions): this;
    options(pattern: string, handler: Handler, posture: AuthPosture, options?: RouteOptions): this;
    delete(pattern: string, handler: Handler, posture: AuthPosture, options?: RouteOptions): this;
    /**
     * Records one structured refusal outcome through this app's observability
     * hooks.
     *
     * The secure facade exposes the recorder so a closed-by-default application
     * does not have to leave the secure surface to record a refusal: it delegates
     * to the core app, so the secure path and the core path cannot disagree about
     * the record or its bounded labels.
     */
    recordRefusal(operation: string, reason: string): void;
    appSyncField(parentTypeName: string, fieldName: string, handler: Handler, posture: AuthPosture): this;
    webSocket(routeKey: string, handler: Handler, posture: AuthPosture): this;
    routes(): SecureRoute[];
    generateOpenAPI(spec: SecureOpenAPISpec): ReturnType<typeof generateSecureOpenAPI>;
    generateOpenAPIJSON(spec: SecureOpenAPISpec): string;
    use(middleware: Middleware): this;
    useEvents(middleware: EventMiddleware): this;
    sqs(queueName: string, handler: SQSHandler): this;
    sns(topicName: string, handler: SNSHandler): this;
    kinesis(streamName: string, handler: KinesisHandler): this;
    eventBridge(selector: EventBridgeSelector, handler: EventBridgeHandler): this;
    dynamoDB(tableName: string, handler: DynamoDBStreamHandler): this;
    serve(request: Request, ctx?: unknown): Promise<Response>;
    serveALB(event: ALBTargetGroupRequest, ctx?: unknown): Promise<ALBTargetGroupResponse>;
    serveAPIGatewayProxy(event: APIGatewayProxyRequest, ctx?: unknown): Promise<APIGatewayProxyResponse>;
    serveAPIGatewayV2(event: APIGatewayV2HTTPRequest, ctx?: unknown): Promise<APIGatewayV2HTTPResponse>;
    serveLambdaFunctionURL(event: LambdaFunctionURLRequest, ctx?: unknown): Promise<LambdaFunctionURLResponse>;
    serveAppSync(event: AppSyncResolverEvent, ctx?: unknown): Promise<unknown>;
    serveWebSocket(event: APIGatewayWebSocketProxyRequest, ctx?: unknown): Promise<APIGatewayProxyResponse>;
    serveDynamoDBStream(event: DynamoDBStreamEvent, ctx?: unknown): Promise<DynamoDBStreamEventResponse>;
    serveEventBridge(event: EventBridgeEvent, ctx?: unknown): Promise<unknown>;
    serveKinesisEvent(event: KinesisEvent, ctx?: unknown): Promise<KinesisEventResponse>;
    serveSNSEvent(event: SNSEvent, ctx?: unknown): Promise<unknown[]>;
    serveSQSEvent(event: SQSEvent, ctx?: unknown): Promise<SQSEventResponse>;
    handleLambda(event: unknown, ctx?: unknown): Promise<unknown>;
    isLambda(): boolean;
}
/** Creates an AppTheory application with the provided runtime options. */
export declare function createApp(options?: {
    clock?: Clock;
    ids?: IdGenerator;
    tier?: Tier;
    httpErrorFormat?: HTTPErrorFormat;
    requestIdSource?: RequestIdSource;
    limits?: Limits;
    cors?: CORSConfig;
    authHook?: AuthHook;
    authPrincipalHook?: PrincipalAuthHook;
    tenantClaim?: string;
    policyHook?: PolicyHook;
    observability?: ObservabilityHooks;
    webSocketClientFactory?: WebSocketClientFactory;
}): App;
/** Lambda Function URL streaming handler produced for AWS Lambda runtimes. */
export type LambdaFunctionURLStreamingHandler = (event: LambdaFunctionURLRequest, ctx?: unknown) => Promise<unknown>;
/** Creates a Lambda Function URL streaming handler for an AppTheory app. */
export declare function createLambdaFunctionURLStreamingHandler(app: App): LambdaFunctionURLStreamingHandler;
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
export declare function timeoutMiddleware(config?: TimeoutConfig): Middleware;
//# sourceMappingURL=app.d.ts.map