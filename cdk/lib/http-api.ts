import { Duration } from "aws-cdk-lib";
import * as apigwv2 from "aws-cdk-lib/aws-apigatewayv2";
import * as apigwv2Authorizers from "aws-cdk-lib/aws-apigatewayv2-authorizers";
import * as apigwv2Integrations from "aws-cdk-lib/aws-apigatewayv2-integrations";
import * as acm from "aws-cdk-lib/aws-certificatemanager";
import type * as lambda from "aws-cdk-lib/aws-lambda";
import * as logs from "aws-cdk-lib/aws-logs";
import type * as route53 from "aws-cdk-lib/aws-route53";
import { Construct } from "constructs";

import { defaultLogicalName } from "./private/logical-name";
import { refuseExplicitName } from "./private/refuse-explicit-name";
import { httpApiAccessLogFormat, retentionFor } from "./private/standard-logging";
import type { AppTheoryNamingContext } from "./naming-context";

import { AppTheoryApiDomain } from "./api-domain";
import { buildCorsPreflight } from "./cors";
import { applyStageThrottle } from "./http-stage-throttling";
import type { AppTheoryRegionalWafOptions } from "./regional-waf";
import { semanticRouteConstructId } from "./route-ids";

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
export interface AppTheoryHttpApiWafOptions extends AppTheoryRegionalWafOptions {}

/** Gateway authorization posture for an explicit AppTheoryHttpApi route. */
export enum AppTheoryHttpApiRouteAuthorizer {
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
  CUSTOM = "custom",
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
  readonly routeSettings?: { [routeKey: string]: AppTheoryHttpApiRouteThrottling };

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

export class AppTheoryHttpApi extends Construct {
  public readonly api: apigwv2.HttpApi;
  public readonly stage: apigwv2.IStage;
  public readonly accessLogGroup?: logs.ILogGroup;
  public readonly domain?: AppTheoryApiDomain;

  constructor(scope: Construct, id: string, props: AppTheoryHttpApiProps) {
    super(scope, id);

    if (props.waf) {
      throw new Error(
        "AppTheoryHttpApi does not support WAFv2 regional WebACL associations for API Gateway v2 HTTP APIs; use AppTheoryRestApi or AppTheoryRestApiRouter for WAF-protected REST stages",
      );
    }

    const configuredStageOpts = props.stage ?? {};
    const stageOpts = effectiveStageOptions(configuredStageOpts, props.namingContext);
    const stageName = stageOpts.stageName ?? "$default";
    if (stageOpts.accessLogFormat !== undefined && !stageOpts.accessLogging) {
      throw new Error("AppTheoryHttpApi: stage.accessLogFormat requires stage.accessLogging");
    }
    const namingContext = props.namingContext;
    const logical = props.logicalName ?? (namingContext ? defaultLogicalName(this) : undefined);
    refuseExplicitName(namingContext, "AppTheoryHttpApi", "apiName", "api_http", logical, props.apiName !== undefined);
    const derivedApiName = namingContext && logical ? namingContext.physicalName("api_http", logical) : undefined;
    // A throttle does not need its own stage: it is written onto the stage the
    // stack already has (applyStageThrottle), so enabling or changing it is an
    // in-place property update rather than a replacement of the `$default`
    // stage, which CloudFormation cannot delete (THE-3930).
    const needsExplicitStage = stageName !== "$default" || stageOpts.accessLogging;

    this.api = new apigwv2.HttpApi(this, "Api", {
      apiName: derivedApiName && !derivedApiName.generated ? derivedApiName.name : props.apiName,
      corsPreflight: buildCorsPreflight(props.cors),
      createDefaultStage: !needsExplicitStage,
      disableExecuteApiEndpoint: props.domain?.mutualTlsAuthentication !== undefined ? true : undefined,
    });
    if (namingContext && logical) {
      // Contract section 11.4: declare the resource carrying the composed name.
      namingContext.declareName("api_http", logical, this.api);
    }

    const stage = needsExplicitStage
      ? new apigwv2.HttpStage(this, "Stage", {
          httpApi: this.api,
          stageName,
          autoDeploy: true,
        })
      : this.api.defaultStage;
    if (!stage) {
      throw new Error("AppTheoryHttpApi: failed to create API stage");
    }
    this.stage = stage;
    applyStageThrottle(stage, "AppTheoryHttpApi", {
      rateLimit: stageOpts.throttlingRateLimit,
      burstLimit: stageOpts.throttlingBurstLimit,
    });
    this.configureAccessLogging(stageOpts, stage, namingContext, logical);

    // Every route key this construct emits, in API Gateway `METHOD path` form.
    // `routeSettings` is validated against this set so a typo is a named
    // synthesis error instead of silently ignored stage configuration.
    const emittedRouteKeys = new Set<string>();

    if (resolveGreedyRoutes(props.greedyRoutes)) {
      emittedRouteKeys.add("ANY /");
      emittedRouteKeys.add("ANY /{proxy+}");

      this.api.addRoutes({
        path: "/",
        methods: [apigwv2.HttpMethod.ANY],
        integration: new apigwv2Integrations.HttpLambdaIntegration("Root", props.handler, {
          payloadFormatVersion: apigwv2.PayloadFormatVersion.VERSION_2_0,
          scopePermissionToRoute: props.scopePermissionToRoute ?? true,
        }),
      });

      this.api.addRoutes({
        path: "/{proxy+}",
        methods: [apigwv2.HttpMethod.ANY],
        integration: new apigwv2Integrations.HttpLambdaIntegration("Proxy", props.handler, {
          payloadFormatVersion: apigwv2.PayloadFormatVersion.VERSION_2_0,
          scopePermissionToRoute: props.scopePermissionToRoute ?? true,
        }),
      });
    }

    const explicitRoutes = props.routes ?? [];
    if (explicitRoutes.length > 0) {
      this.addExplicitRoutes(explicitRoutes, props.handler, props.scopePermissionToRoute ?? true, emittedRouteKeys);
    }
    if (props.routeSettings !== undefined) {
      configureRouteSettings(stage, props.routeSettings, emittedRouteKeys);
    }

    if (props.domain) {
      this.configureDomain(props.domain, props.namingContext);
    }
  }

  private addExplicitRoutes(
    routes: AppTheoryHttpApiRouteOptions[],
    routeHandler: lambda.IFunction,
    scopePermissionToRoute: boolean,
    emittedRouteKeys: Set<string>,
  ): void {
    const integration = new apigwv2Integrations.HttpLambdaIntegration("Explicit", routeHandler, {
      payloadFormatVersion: apigwv2.PayloadFormatVersion.VERSION_2_0,
      scopePermissionToRoute,
    });
    const seen = new Set<string>();
    for (const route of routes) {
      const routePath = normalizeExplicitRoutePath(route.path);
      const configuredMethods = route.methods ?? [];
      if (configuredMethods.length === 0) {
        throw new Error(
          `AppTheoryHttpApi: routes entry for ${JSON.stringify(routePath)} requires at least one method`,
        );
      }
      for (const rawMethod of configuredMethods) {
        const method = String(rawMethod).trim().toUpperCase();
        if (!EXPLICIT_ROUTE_METHODS.has(method)) {
          throw new Error(
            `AppTheoryHttpApi: routes method must be one of ${[...EXPLICIT_ROUTE_METHODS].join(", ")} (got ${JSON.stringify(rawMethod)})`,
          );
        }
        const routeId = semanticRouteConstructId(method, routePath);
        if (seen.has(routeId)) {
          throw new Error(
            `AppTheoryHttpApi: routes contains the duplicate route ${method} ${routePath}`,
          );
        }
        seen.add(routeId);
        const routeKey = `${method} ${routePath}`;
        emittedRouteKeys.add(routeKey);
        new apigwv2.HttpRoute(this, routeId, {
          httpApi: this.api,
          routeKey: apigwv2.HttpRouteKey.with(routePath, method as apigwv2.HttpMethod),
          integration,
          authorizer: explicitRouteAuthorizer(route, routeKey),
        });
      }
    }
  }

  private configureAccessLogging(
    stageOpts: AppTheoryHttpApiStageOptions,
    stage: apigwv2.IStage,
    namingContext?: AppTheoryNamingContext,
    logical?: string,
  ): void {
    if (!stageOpts.accessLogging) {
      return;
    }

    const standard = namingContext?.standardLogging === true;
    if (standard && !logical) {
      throw new Error("AppTheoryHttpApi standard logging requires a logical name");
    }
    let logGroup: logs.ILogGroup;
    if (stageOpts.accessLogging === true) {
      // The construct-created access-log group is a logging resource: under the
      // standard profile it takes the contract log-source name, and under the
      // legacy profile it keeps today's CloudFormation-generated name and
      // consumes no naming entry (r3, ADV-1312-1).
      logGroup = standard && logical
        ? new logs.LogGroup(this, "AccessLogs", {
            logGroupName: namingContext!.logGroupName(`logs/access/api/${logical}`),
            retention: retentionFor(namingContext!.retentionDays),
          })
        : new logs.LogGroup(this, "AccessLogs", {
            retention: stageOpts.accessLogRetention ?? logs.RetentionDays.ONE_MONTH,
          });
      if (standard && logical && namingContext) {
        // Contract section 11.4: declare the resource carrying the log-source name.
        namingContext.declareName("log_group", `logs/access/api/${logical}`, logGroup);
      }
    } else {
      logGroup = stageOpts.accessLogging;
    }
    (this as { accessLogGroup?: logs.ILogGroup }).accessLogGroup = logGroup;

    const cfnStage = stage.node.defaultChild as apigwv2.CfnStage;
    cfnStage.accessLogSettings = {
      destinationArn: logGroup.logGroupArn,
      format: stageOpts.accessLogFormat ?? (standard ? httpApiAccessLogFormat() : defaultAccessLogFormat()),
    };
  }

  private configureDomain(options: AppTheoryHttpApiDomainOptions, namingContext?: AppTheoryNamingContext): void {
    const certificate = options.certificate ?? (options.certificateArn
      ? acm.Certificate.fromCertificateArn(this, "ImportedCertificate", options.certificateArn)
      : undefined);
    if (!certificate) {
      throw new Error("AppTheoryHttpApi domain requires either certificate or certificateArn");
    }

    const domain = new AppTheoryApiDomain(this, "Domain", {
      domainName: options.domainName,
      certificate,
      httpApi: this.api,
      stage: options.stage ?? this.stage,
      hostedZone: options.hostedZone,
      apiMappingKey: options.apiMappingKey,
      createCname: options.createCname,
      recordTtl: options.recordTtl,
      mutualTlsAuthentication: options.mutualTlsAuthentication,
      securityPolicy: options.securityPolicy,
      namingContext,
    });
    (this as { domain?: AppTheoryApiDomain }).domain = domain;
  }
}

const EXPLICIT_ROUTE_METHODS = new Set([
  "ANY",
  "DELETE",
  "GET",
  "HEAD",
  "OPTIONS",
  "PATCH",
  "POST",
  "PUT",
]);

function normalizeExplicitRoutePath(value: string): string {
  const routePath = String(value ?? "").trim();
  if (routePath === "" || !routePath.startsWith("/") || (routePath.length > 1 && routePath.endsWith("/"))) {
    throw new Error(
      `AppTheoryHttpApi: routes path must be an absolute path with no trailing slash (got ${JSON.stringify(value)})`,
    );
  }
  for (const segment of routePath.slice(1).split("/")) {
    if (segment === "" || segment === "." || segment === "..") {
      throw new Error(
        `AppTheoryHttpApi: routes path must not contain empty or dot segments (got ${JSON.stringify(value)})`,
      );
    }
  }
  return routePath;
}

/**
 * Resolve the greedy-route posture. `undefined` keeps today's emission
 * (byte-identical), while a value that is not a boolean fails synthesis instead
 * of being read for truthiness — a string `"false"` would otherwise emit the
 * greedy routes the caller meant to remove.
 */
function resolveGreedyRoutes(value?: boolean): boolean {
  if (value === undefined) {
    return true;
  }
  if (typeof value !== "boolean") {
    throw new Error(`AppTheoryHttpApi: greedyRoutes must be a boolean (got ${JSON.stringify(value)})`);
  }
  return value;
}

/**
 * Resolve one explicit route's gateway authorizer.
 *
 * The posture is validated against the exact enum first, so every non-enum
 * spelling keeps failing synthesis rather than being read for truthiness. A
 * supplied `customAuthorizer` on a route that is not `CUSTOM` fails synthesis
 * too: silently ignoring an authorizer the caller wired in is exactly the
 * failure mode this construct refuses. A `CUSTOM` reference is returned
 * wrapped in `GuardedCustomRouteAuthorizer`, so the posture it actually binds
 * as is verified at bind time and cannot come out as `NONE`, `AWS_IAM` or
 * `JWT`, or without an authorizer id.
 */
function explicitRouteAuthorizer(
  route: AppTheoryHttpApiRouteOptions,
  routeKey: string,
): apigwv2.IHttpRouteAuthorizer {
  const posture = route.authorizer;
  const customAuthorizer = route.customAuthorizer;
  if (
    posture !== undefined &&
    posture !== AppTheoryHttpApiRouteAuthorizer.IAM &&
    posture !== AppTheoryHttpApiRouteAuthorizer.NONE &&
    posture !== AppTheoryHttpApiRouteAuthorizer.CUSTOM
  ) {
    throw new Error(
      `AppTheoryHttpApi: routes authorizer must be AppTheoryHttpApiRouteAuthorizer.IAM, .NONE or .CUSTOM (got ${JSON.stringify(posture)})`,
    );
  }
  if (posture !== AppTheoryHttpApiRouteAuthorizer.CUSTOM) {
    if (customAuthorizer !== undefined) {
      throw new Error(
        `AppTheoryHttpApi: routes entry ${JSON.stringify(routeKey)} supplies customAuthorizer but its authorizer is ${describeAuthorizerPosture(posture)}; remove customAuthorizer or set authorizer to AppTheoryHttpApiRouteAuthorizer.CUSTOM`,
      );
    }
    return posture === AppTheoryHttpApiRouteAuthorizer.IAM
      ? new apigwv2Authorizers.HttpIamAuthorizer()
      : new apigwv2.HttpNoneAuthorizer();
  }
  if (customAuthorizer === undefined || customAuthorizer === null) {
    throw new Error(
      `AppTheoryHttpApi: routes entry ${JSON.stringify(routeKey)} sets authorizer AppTheoryHttpApiRouteAuthorizer.CUSTOM but has no customAuthorizer; supply an aws-apigatewayv2 IHttpRouteAuthorizer (for example a HttpLambdaAuthorizer)`,
    );
  }
  if (typeof (customAuthorizer as { bind?: unknown }).bind !== "function") {
    throw new Error(
      `AppTheoryHttpApi: routes entry ${JSON.stringify(routeKey)} customAuthorizer must be an aws-apigatewayv2 IHttpRouteAuthorizer (got ${describeValue(customAuthorizer)}); pass the authorizer reference, not the authorizer Lambda function or a CfnAuthorizer`,
    );
  }
  return new GuardedCustomRouteAuthorizer(customAuthorizer, routeKey);
}

/**
 * Bind a `CUSTOM` route's `customAuthorizer` under a posture guard.
 *
 * `IHttpRouteAuthorizer` is a structural interface — `HttpNoneAuthorizer`,
 * `HttpIamAuthorizer`, a `JWT` import and a `fromHttpAuthorizerAttributes`
 * import of any `authorizerType` all satisfy it — and CDK's `HttpRoute`
 * renders whatever `bind()` returns without checking that it matches the
 * posture the caller declared. Returning the reference unchanged would let
 * `AppTheoryHttpApiRouteAuthorizer.CUSTOM` plus a `HttpNoneAuthorizer`
 * synthesize an unauthenticated `AuthorizationType: NONE` route.
 *
 * So the reference is wrapped rather than trusted: `bind` forwards CDK's bind
 * options object to the wrapped authorizer unchanged — the resources it
 * creates, the Lambda permission it grants and the construct scope it binds in
 * are exactly what they would be if the reference were returned unwrapped —
 * and the wrapped `bind` runs exactly once per route. The result is then
 * verified before it reaches the route. A bind result that is not `CUSTOM`, or
 * that carries no authorizer id, fails synthesis with a named error naming the
 * route key — never a silent fallback to `NONE` and never a coercion.
 *
 * This class is deliberately not exported: it is an implementation detail of
 * this module and nothing in the public surface grows by it.
 */
class GuardedCustomRouteAuthorizer implements apigwv2.IHttpRouteAuthorizer {
  private readonly inner: apigwv2.IHttpRouteAuthorizer;
  private readonly routeKey: string;

  constructor(inner: apigwv2.IHttpRouteAuthorizer, routeKey: string) {
    this.inner = inner;
    this.routeKey = routeKey;
  }

  public bind(options: apigwv2.HttpRouteAuthorizerBindOptions): apigwv2.HttpRouteAuthorizerConfig {
    const bound = this.inner.bind(options);
    if (bound === undefined || bound === null) {
      throw new Error(
        `AppTheoryHttpApi: routes entry ${JSON.stringify(this.routeKey)} sets authorizer AppTheoryHttpApiRouteAuthorizer.CUSTOM but customAuthorizer bound no authorizer config; expected AuthorizationType CUSTOM with an authorizerId`,
      );
    }
    if (bound.authorizationType !== "CUSTOM") {
      throw new Error(
        `AppTheoryHttpApi: routes entry ${JSON.stringify(this.routeKey)} sets authorizer AppTheoryHttpApiRouteAuthorizer.CUSTOM but customAuthorizer bound as ${JSON.stringify(bound.authorizationType)}; expected CUSTOM`,
      );
    }
    const authorizerId = bound.authorizerId;
    if (typeof authorizerId !== "string" || authorizerId.trim() === "") {
      throw new Error(
        `AppTheoryHttpApi: routes entry ${JSON.stringify(this.routeKey)} sets authorizer AppTheoryHttpApiRouteAuthorizer.CUSTOM but customAuthorizer bound without an authorizerId (got ${describeValue(authorizerId)}); expected the id of an existing API Gateway authorizer`,
      );
    }
    return bound;
  }
}

function describeAuthorizerPosture(posture?: AppTheoryHttpApiRouteAuthorizer): string {
  switch (posture) {
    case undefined:
      return "omitted (AppTheoryHttpApiRouteAuthorizer.NONE)";
    case AppTheoryHttpApiRouteAuthorizer.IAM:
      return "AppTheoryHttpApiRouteAuthorizer.IAM";
    default:
      return "AppTheoryHttpApiRouteAuthorizer.NONE";
  }
}

/**
 * Name a value for an error message without stringifying a construct graph,
 * where `JSON.stringify` would walk a cyclic parent chain — and without
 * reporting a construct's minified runtime class name, which is an
 * implementation detail of the CDK bundle.
 */
function describeValue(value: unknown): string {
  if (value === null) {
    return "null";
  }
  if (Construct.isConstruct(value)) {
    return "a construct";
  }
  if (typeof value === "function") {
    return "a function";
  }
  return typeof value;
}

function configureRouteSettings(
  stage: apigwv2.IStage,
  settings: { [routeKey: string]: AppTheoryHttpApiRouteThrottling },
  emittedRouteKeys: Set<string>,
): void {
  const cfnStage = stage.node.defaultChild as apigwv2.CfnStage;
  const mapped: { [routeKey: string]: { [property: string]: number } } = {};
  const emittedKeys = [...emittedRouteKeys].sort().map((key) => JSON.stringify(key)).join(", ");
  for (const [routeKey, value] of Object.entries(settings)) {
    if (!emittedRouteKeys.has(routeKey)) {
      throw new Error(
        `AppTheoryHttpApi: routeSettings[${JSON.stringify(routeKey)}] does not match any route this construct emits (emitted: ${emittedKeys === "" ? "none" : emittedKeys})`,
      );
    }
    const rateLimit = value.rateLimit;
    const burstLimit = value.burstLimit;
    if (rateLimit === undefined && burstLimit === undefined) {
      throw new Error(
        `AppTheoryHttpApi: routeSettings[${JSON.stringify(routeKey)}] requires rateLimit or burstLimit`,
      );
    }
    if (rateLimit !== undefined && (!Number.isFinite(rateLimit) || rateLimit <= 0)) {
      throw new Error(
        `AppTheoryHttpApi: routeSettings[${JSON.stringify(routeKey)}].rateLimit must be a positive finite number`,
      );
    }
    if (burstLimit !== undefined && (!Number.isFinite(burstLimit) || burstLimit <= 0)) {
      throw new Error(
        `AppTheoryHttpApi: routeSettings[${JSON.stringify(routeKey)}].burstLimit must be a positive finite number`,
      );
    }
    const entry: { [property: string]: number } = {};
    if (rateLimit !== undefined) entry["ThrottlingRateLimit"] = rateLimit;
    if (burstLimit !== undefined) entry["ThrottlingBurstLimit"] = burstLimit;
    mapped[routeKey] = entry;
  }
  cfnStage.routeSettings = mapped;
}

function defaultAccessLogFormat(): string {
  return JSON.stringify({
    requestId: "$context.requestId",
    ip: "$context.identity.sourceIp",
    requestTime: "$context.requestTime",
    httpMethod: "$context.httpMethod",
    routeKey: "$context.routeKey",
    status: "$context.status",
    protocol: "$context.protocol",
    responseLength: "$context.responseLength",
    integrationLatency: "$context.integrationLatency",
  });
}

/**
 * Apply the standard logging profile's default-on access logging. An explicit
 * `accessLogging` value, including `false`, always wins.
 */
function effectiveStageOptions(
  stage: AppTheoryHttpApiStageOptions,
  namingContext?: AppTheoryNamingContext,
): AppTheoryHttpApiStageOptions {
  if (namingContext?.standardLogging === true && stage.accessLogging === undefined) {
    return { ...stage, accessLogging: true };
  }
  return stage;
}
