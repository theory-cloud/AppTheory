import { Duration } from "aws-cdk-lib";
import * as apigwv2 from "aws-cdk-lib/aws-apigatewayv2";
import * as acm from "aws-cdk-lib/aws-certificatemanager";
import type * as lambda from "aws-cdk-lib/aws-lambda";
import * as logs from "aws-cdk-lib/aws-logs";
import type * as route53 from "aws-cdk-lib/aws-route53";
import { Construct } from "constructs";
import type { AppTheoryNamingContext } from "./naming-context";
import { AppTheoryApiDomain } from "./api-domain";
import type { AppTheoryRegionalWafOptions } from "./regional-waf";
export interface AppTheoryHttpApiCorsOptions {
    /**
     * Allowed origins.
     * @default ["*"]
     */
    readonly allowOrigins?: string[];
    /**
     * Allowed HTTP methods: the exact set the gateway's CORS preflight answer
     * declares in `Access-Control-Allow-Methods`.
     *
     * The set is exact, never a reflection of what the browser asked for, and it
     * mirrors the runtime's own `CORSConfig.AllowMethods` rule — declare the same
     * set in both halves. Omitting the prop uses the documented default; an
     * explicitly empty set (or one that normalizes to nothing) fails synthesis
     * instead of deploying, because a method set that admits nothing is a
     * deployment error, not a posture.
     * @default ["GET", "POST", "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS"]
     */
    readonly allowMethods?: string[];
    /**
     * Allowed headers.
     * @default ["content-type", "authorization", "x-request-id", "x-tenant-id"]
     */
    readonly allowHeaders?: string[];
    /**
     * Exposed response headers.
     * @default ["x-request-id"]
     */
    readonly exposeHeaders?: string[];
    /**
     * Whether browsers may send credentials.
     * @default false
     */
    readonly allowCredentials?: boolean;
    /**
     * Browser preflight cache duration.
     * @default Duration.minutes(10)
     */
    readonly maxAge?: Duration;
}
export interface AppTheoryHttpApiDomainOptions {
    /**
     * Custom domain name, for example `api.example.com`.
     */
    readonly domainName: string;
    /**
     * ACM certificate for the domain.
     * Provide either certificate or certificateArn.
     */
    readonly certificate?: acm.ICertificate;
    /**
     * ACM certificate ARN.
     * Provide either certificate or certificateArn.
     */
    readonly certificateArn?: string;
    /**
     * Route53 hosted zone for optional CNAME record creation.
     * @default undefined
     */
    readonly hostedZone?: route53.IHostedZone;
    /**
     * API mapping key under the custom domain.
     * @default undefined
     */
    readonly apiMappingKey?: string;
    /**
     * Stage to map. Defaults to this construct's stage.
     * @default this.stage
     */
    readonly stage?: apigwv2.IStage;
    /**
     * Whether to create a CNAME when hostedZone is provided.
     * @default true when hostedZone is provided
     */
    readonly createCname?: boolean;
    /**
     * CNAME record TTL.
     * @default Duration.seconds(300)
     */
    readonly recordTtl?: Duration;
    /**
     * Mutual TLS configuration.
     * @default undefined
     */
    readonly mutualTlsAuthentication?: apigwv2.MTLSConfig;
    /**
     * TLS security policy.
     * @default TLS 1.2 under a derived naming context, otherwise the API Gateway default
     */
    readonly securityPolicy?: apigwv2.SecurityPolicy;
}
export interface AppTheoryHttpApiStageOptions {
    /**
     * Stage name.
     * @default "$default"
     */
    readonly stageName?: string;
    /**
     * Enable CloudWatch access logging or provide a log group.
     * @default false
     */
    readonly accessLogging?: boolean | logs.ILogGroup;
    /**
     * Retention period for an auto-created access log group.
     * @default logs.RetentionDays.ONE_MONTH
     */
    readonly accessLogRetention?: logs.RetentionDays;
    /**
     * API Gateway v2 access-log format. Defaults to the AppTheory JSON format.
     * Valid only when `accessLogging` is enabled.
     * @default the AppTheory JSON access-log format
     */
    readonly accessLogFormat?: string;
    /**
     * Throttling rate limit, applied to the stage's `DefaultRouteSettings`.
     *
     * The throttle is a property of the stage the stack already has, so enabling,
     * changing or removing it updates that stage in place and never replaces it.
     * @default undefined
     */
    readonly throttlingRateLimit?: number;
    /**
     * Throttling burst limit, applied to the stage's `DefaultRouteSettings`.
     *
     * The throttle is a property of the stage the stack already has, so enabling,
     * changing or removing it updates that stage in place and never replaces it.
     * @default undefined
     */
    readonly throttlingBurstLimit?: number;
}
/**
 * @deprecated API Gateway v2 HTTP API stages are not supported WAFv2 regional
 * association targets. Use AppTheoryRestApi or AppTheoryRestApiRouter with
 * AppTheoryRegionalWafOptions for WAF-protected REST API stages.
 */
export interface AppTheoryHttpApiWafOptions extends AppTheoryRegionalWafOptions {
}
/** Gateway authorization posture for an explicit AppTheoryHttpApi route. */
export declare enum AppTheoryHttpApiRouteAuthorizer {
    /** AWS IAM (SigV4) on the route. */
    IAM = "iam",
    /** No gateway authorizer; the runtime owns admission. */
    NONE = "none",
    /**
     * A `REQUEST` (Lambda) API Gateway authorizer on the route, rendered as
     * `AuthorizationType: CUSTOM` from the route's `customAuthorizer`.
     *
     * Requires `customAuthorizer` on the same route entry: this posture never
     * falls back to `NONE`, and a `CUSTOM` route without an authorizer reference
     * fails synthesis. The supplied reference is bound and its bind result
     * verified as well — it must bind as `authorizationType: CUSTOM` with a
     * non-empty `authorizerId`, or synthesis fails with a named error instead of
     * emitting a route whose `AuthorizationType` came out `NONE`, `AWS_IAM` or
     * `JWT`.
     */
    CUSTOM = "custom"
}
/**
 * One explicit, semantically identified route. With `greedyRoutes: true` (the
 * default on `AppTheoryHttpApiProps`) routes are added alongside the construct's
 * greedy `ANY /` and `ANY /{proxy+}` routes; with `greedyRoutes: false` they are
 * the only routes the API emits.
 *
 * API Gateway precedence gives a full method+path match priority over the
 * greedy routes, so a more specific route with a stricter authorizer (for
 * example `AWS_IAM`) wins for its own path. A wrong-method request on such a
 * path falls through to the runtime's fail-closed 404/405 when the runtime does
 * not declare it.
 */
export interface AppTheoryHttpApiRouteOptions {
    /** Absolute route path. Segments are literals, `{parameter}`, or `{proxy+}` segments. */
    readonly path: string;
    /** HTTP methods wired for the route, for example `["GET"]` or `["ANY"]`. */
    readonly methods: string[];
    /**
     * Gateway authorization posture for the route.
     *
     * Omit for `NONE`. `IAM` renders `AuthorizationType: AWS_IAM`, `NONE`
     * renders `NONE`, and `CUSTOM` renders `AuthorizationType: CUSTOM` from this
     * route's `customAuthorizer`. Every explicit value other than `IAM`, `NONE`
     * or `CUSTOM` — an uppercase spelling, a misspelling, `null`, a number, an
     * object, or any unchecked configuration value — fails synthesis before this
     * route is emitted instead of silently falling back to `NONE`.
     * @default AppTheoryHttpApiRouteAuthorizer.NONE
     */
    readonly authorizer?: AppTheoryHttpApiRouteAuthorizer;
    /**
     * The API Gateway HTTP API authorizer bound to this route.
     *
     * Required when `authorizer` is `AppTheoryHttpApiRouteAuthorizer.CUSTOM`, and
     * the only way to declare a `CUSTOM` route. Use it for a `REQUEST` (Lambda)
     * authorizer in front of a caller surface API Gateway cannot authenticate
     * itself — a browser session cookie or a bearer header, say — where `IAM`
     * would reject the caller and a `JWT` authorizer cannot read a cookie. The
     * construct binds the reference to this route and renders its authorizer id,
     * so `AWS::ApiGatewayV2::Route` carries `AuthorizationType: CUSTOM` and the
     * `AuthorizerId` of that authorizer.
     *
     * Supply an `aws-apigatewayv2` authorizer *reference* — an
     * `IHttpRouteAuthorizer` — not the authorizer Lambda function and not a
     * `CfnAuthorizer` resource. A value that is not an `IHttpRouteAuthorizer`
     * fails synthesis.
     *
     * The primary shape is a stack-local `HttpLambdaAuthorizer`
     * (`aws-apigatewayv2-authorizers`), which builds the
     * `AWS::ApiGatewayV2::Authorizer` and its invoke permission in the stack,
     * binds as `CUSTOM`, and carries the `REQUEST` type, payload 2.0, simple
     * responses and the cache TTL the caller configures. The other shape is a
     * reference imported from `aws-apigatewayv2`'s
     * `HttpAuthorizer.fromHttpAuthorizerAttributes`, whose `authorizerType`
     * attribute must be the gateway-level `"CUSTOM"` — not the CloudFormation
     * `"REQUEST"`, which CDK's `HttpRoute` refuses when binding the route and
     * which this construct refuses as well. Prefer one of those two shapes — a
     * `HttpLambdaAuthorizer`, or an `aws-apigatewayv2`
     * `HttpAuthorizer.fromHttpAuthorizerAttributes` import given
     * `authorizerType: "CUSTOM"` — because they are the shapes whose `bind`
     * emits `CUSTOM`.
     *
     * The construct does not take the reference's word for the posture. It binds
     * the reference to this route once and requires the bind result to be
     * `authorizationType: CUSTOM` with a non-empty `authorizerId`. A reference
     * that binds as `NONE`, `AWS_IAM` or `JWT` — a `HttpNoneAuthorizer`, a
     * `HttpIamAuthorizer`, or an import whose `authorizerType` is `"NONE"` or
     * `"JWT"` — or that binds with no authorizer id, fails synthesis with a named
     * error naming the route key. Nothing here falls back to `NONE` and nothing
     * coerces the posture.
     *
     * Supplying this while `authorizer` is omitted, `NONE` or `IAM` fails
     * synthesis: a supplied authorizer is never silently ignored.
     * @default undefined
     */
    readonly customAuthorizer?: apigwv2.IHttpRouteAuthorizer;
}
/** Route-level throttling applied to one API Gateway route key. */
export interface AppTheoryHttpApiRouteThrottling {
    /** Requests per second for the route key. @default the stage default */
    readonly rateLimit?: number;
    /** Burst limit for the route key. @default the stage default */
    readonly burstLimit?: number;
}
export interface AppTheoryHttpApiProps {
    readonly handler: lambda.IFunction;
    readonly apiName?: string;
    /**
     * Optional naming and logging context.
     *
     * With the standard logging profile API access logging is on by default to a
     * log group named `logs/access/api/{logicalName}` carrying the contract's
     * JSON field set. Pass `stage.accessLogging: false` to opt out.
     *
     * With no context the construct synthesizes exactly as before.
     *
     * @default undefined
     */
    readonly namingContext?: AppTheoryNamingContext;
    /**
     * The API's logical name. Defaults to the kebab-cased construct id when a
     * naming context is present.
     *
     * @default undefined
     */
    readonly logicalName?: string;
    /**
     * Whether Lambda invoke permissions should be scoped to individual HTTP API v2 routes.
     *
     * When false, the construct grants one API-scoped invoke permission per Lambda instead of
     * one permission per route. This is the scalable choice for route families that share one
     * Lambda, where the per-route permissions can exhaust the Lambda resource policy size
     * limit.
     *
     * The trade-off is explicit: the API-scoped permission allows every route on that HTTP API
     * to invoke the handler, not only the routes this construct owns.
     *
     * @default true
     */
    readonly scopePermissionToRoute?: boolean;
    /**
     * CORS configuration. Set to true for AppTheory defaults.
     * @default undefined
     */
    readonly cors?: boolean | AppTheoryHttpApiCorsOptions;
    /**
     * Whether the construct emits the two greedy catch-all routes `ANY /` and
     * `ANY /{proxy+}`.
     *
     * `true` (the default) emits exactly the routes this construct has always
     * emitted, so a stack that does not set the prop synthesizes byte-identically.
     *
     * `false` emits no greedy route at all: the API carries only the explicit
     * `routes` entries. Use it where a security baseline refuses an unauthenticated
     * greedy catch-all — declare every path the runtime serves in `routes`, each
     * with its own gateway authorizer. A `false` API with no `routes` emits no
     * route and answers every request with the gateway's own fail-closed 404.
     *
     * This prop governs only the two routes `AppTheoryHttpApi` itself emits.
     * `AppTheoryMcpServer` builds and owns its own `HttpApi` and its own route
     * inventory (`AppTheoryMcpRouteModel`), so it is composed next to this
     * construct rather than through it and is unaffected by this prop.
     *
     * `routeSettings` is validated against the route keys the construct emits in
     * the mode it runs in, so a key for a greedy route is refused when this prop
     * is `false`.
     * @default true
     */
    readonly greedyRoutes?: boolean;
    /**
     * Explicit, semantically identified routes. With `greedyRoutes: true` (the
     * default) they are added alongside the construct's greedy `ANY /` and
     * `ANY /{proxy+}` routes; with `greedyRoutes: false` they are the only routes
     * the API emits.
     *
     * A `greedyRoutes: false` API with no `routes` emits no route at all, so
     * every path the runtime serves must be declared here.
     *
     * Use this where a stricter per-path gateway posture (for example
     * `AppTheoryHttpApiRouteAuthorizer.IAM`) must win over the greedy routes: a
     * full method+path match outranks the greedy route by API Gateway precedence,
     * and a wrong-method request on such a path is denied by the runtime with the
     * fail-closed 404/405 envelope.
     *
     * Each entry's `authorizer` is `AppTheoryHttpApiRouteAuthorizer.IAM`,
     * `.NONE` (the default), or `.CUSTOM` — the last rendered as
     * `AuthorizationType: CUSTOM` from the entry's `customAuthorizer`, which is
     * how a `REQUEST` (Lambda) authorizer fronting a cookie- or bearer-
     * authenticated browser surface is declared.
     *
     * Route construct ids are derived from the method and path, so inserting,
     * removing, or reordering an entry never renames an unrelated route.
     *
     * A declared `OPTIONS` route coexists with, and can be shadowed by, the
     * API-level CORS configuration `cors` installs. `buildCorsPreflight` includes
     * `OPTIONS` in its default `allowMethods`, and while `OPTIONS` is in that
     * list API Gateway answers matching preflight requests itself before the
     * route integration runs, so a declared `OPTIONS` route on the same path is
     * never reached. Setting `cors.allowMethods` without `OPTIONS` removes gateway
     * preflight handling entirely; a declared `OPTIONS` route is then the only
     * thing that answers a preflight request, and it is subject to that route's
     * own authorizer. Declare the methods you need in `cors.allowMethods` rather
     * than depending on a declared `OPTIONS` route.
     * @default undefined
     */
    readonly routes?: AppTheoryHttpApiRouteOptions[];
    /**
     * Route-level throttling keyed by API Gateway route key (for example
     * `"ANY /{proxy+}"`). Applied to the stage's route settings.
     *
     * Every key is validated at synthesis time against the route keys this
     * construct emits — the greedy `ANY /` and `ANY /{proxy+}` routes plus one
     * `<METHOD> <path>` key per `routes` entry, and with `greedyRoutes: false`
     * only those `routes` entries. A key that matches no emitted route fails
     * synthesis with a named error listing the emitted keys, rather than being
     * silently ignored by API Gateway.
     * @default undefined
     */
    readonly routeSettings?: {
        [routeKey: string]: AppTheoryHttpApiRouteThrottling;
    };
    /**
     * Custom domain configuration.
     *
     * When `domain.mutualTlsAuthentication` is set, AppTheory fails closed and
     * disables the default `execute-api` endpoint so the API is reachable only
     * through the mutual-TLS custom domain. Without mutual TLS the default
     * endpoint keeps the AWS default (enabled), so ordinary custom domains are
     * unaffected.
     *
     * @default undefined
     */
    readonly domain?: AppTheoryHttpApiDomainOptions;
    /**
     * Stage configuration.
     * @default undefined
     */
    readonly stage?: AppTheoryHttpApiStageOptions;
    /**
     * Regional WAF attachment is intentionally unavailable for API Gateway v2
     * HTTP APIs. Supplying this prop fails closed during synthesis instead of
     * producing an unsupported `/apis/.../stages/...` WebACL association.
     *
     * Use AppTheoryRestApi or AppTheoryRestApiRouter when a WAF-protected API
     * Gateway stage is required.
     * @default undefined
     * @deprecated HTTP API WAF association is unsupported by AWS WAFv2.
     */
    readonly waf?: boolean | AppTheoryHttpApiWafOptions;
}
export declare class AppTheoryHttpApi extends Construct {
    readonly api: apigwv2.HttpApi;
    readonly stage: apigwv2.IStage;
    readonly accessLogGroup?: logs.ILogGroup;
    readonly domain?: AppTheoryApiDomain;
    constructor(scope: Construct, id: string, props: AppTheoryHttpApiProps);
    private addExplicitRoutes;
    private configureAccessLogging;
    private configureDomain;
}
