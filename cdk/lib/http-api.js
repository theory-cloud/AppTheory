"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.AppTheoryHttpApi = exports.AppTheoryHttpApiRouteAuthorizer = void 0;
const JSII_RTTI_SYMBOL_1 = Symbol.for("jsii.rtti");
const apigwv2 = __importStar(require("aws-cdk-lib/aws-apigatewayv2"));
const apigwv2Authorizers = __importStar(require("aws-cdk-lib/aws-apigatewayv2-authorizers"));
const apigwv2Integrations = __importStar(require("aws-cdk-lib/aws-apigatewayv2-integrations"));
const acm = __importStar(require("aws-cdk-lib/aws-certificatemanager"));
const logs = __importStar(require("aws-cdk-lib/aws-logs"));
const constructs_1 = require("constructs");
const logical_name_1 = require("./private/logical-name");
const refuse_explicit_name_1 = require("./private/refuse-explicit-name");
const standard_logging_1 = require("./private/standard-logging");
const api_domain_1 = require("./api-domain");
const cors_1 = require("./cors");
const http_stage_throttling_1 = require("./http-stage-throttling");
const route_ids_1 = require("./route-ids");
/** Gateway authorization posture for an explicit AppTheoryHttpApi route. */
var AppTheoryHttpApiRouteAuthorizer;
(function (AppTheoryHttpApiRouteAuthorizer) {
    /** AWS IAM (SigV4) on the route. */
    AppTheoryHttpApiRouteAuthorizer["IAM"] = "iam";
    /** No gateway authorizer; the runtime owns admission. */
    AppTheoryHttpApiRouteAuthorizer["NONE"] = "none";
    /**
     * A `REQUEST` (Lambda) API Gateway authorizer on the route, rendered as
     * `AuthorizationType: CUSTOM` from the route's `customAuthorizer`.
     *
     * Requires `customAuthorizer` on the same route entry: this posture never
     * falls back to `NONE`, and a `CUSTOM` route without an authorizer reference
     * fails synthesis.
     */
    AppTheoryHttpApiRouteAuthorizer["CUSTOM"] = "custom";
})(AppTheoryHttpApiRouteAuthorizer || (exports.AppTheoryHttpApiRouteAuthorizer = AppTheoryHttpApiRouteAuthorizer = {}));
class AppTheoryHttpApi extends constructs_1.Construct {
    static [JSII_RTTI_SYMBOL_1] = { fqn: "@theory-cloud/apptheory-cdk.AppTheoryHttpApi", version: "7.13.0" };
    api;
    stage;
    accessLogGroup;
    domain;
    constructor(scope, id, props) {
        super(scope, id);
        if (props.waf) {
            throw new Error("AppTheoryHttpApi does not support WAFv2 regional WebACL associations for API Gateway v2 HTTP APIs; use AppTheoryRestApi or AppTheoryRestApiRouter for WAF-protected REST stages");
        }
        const configuredStageOpts = props.stage ?? {};
        const stageOpts = effectiveStageOptions(configuredStageOpts, props.namingContext);
        const stageName = stageOpts.stageName ?? "$default";
        if (stageOpts.accessLogFormat !== undefined && !stageOpts.accessLogging) {
            throw new Error("AppTheoryHttpApi: stage.accessLogFormat requires stage.accessLogging");
        }
        const namingContext = props.namingContext;
        const logical = props.logicalName ?? (namingContext ? (0, logical_name_1.defaultLogicalName)(this) : undefined);
        (0, refuse_explicit_name_1.refuseExplicitName)(namingContext, "AppTheoryHttpApi", "apiName", "api_http", logical, props.apiName !== undefined);
        const derivedApiName = namingContext && logical ? namingContext.physicalName("api_http", logical) : undefined;
        // A throttle does not need its own stage: it is written onto the stage the
        // stack already has (applyStageThrottle), so enabling or changing it is an
        // in-place property update rather than a replacement of the `$default`
        // stage, which CloudFormation cannot delete (THE-3930).
        const needsExplicitStage = stageName !== "$default" || stageOpts.accessLogging;
        this.api = new apigwv2.HttpApi(this, "Api", {
            apiName: derivedApiName && !derivedApiName.generated ? derivedApiName.name : props.apiName,
            corsPreflight: (0, cors_1.buildCorsPreflight)(props.cors),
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
        (0, http_stage_throttling_1.applyStageThrottle)(stage, "AppTheoryHttpApi", {
            rateLimit: stageOpts.throttlingRateLimit,
            burstLimit: stageOpts.throttlingBurstLimit,
        });
        this.configureAccessLogging(stageOpts, stage, namingContext, logical);
        // Every route key this construct emits, in API Gateway `METHOD path` form.
        // `routeSettings` is validated against this set so a typo is a named
        // synthesis error instead of silently ignored stage configuration.
        const emittedRouteKeys = new Set();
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
    addExplicitRoutes(routes, routeHandler, scopePermissionToRoute, emittedRouteKeys) {
        const integration = new apigwv2Integrations.HttpLambdaIntegration("Explicit", routeHandler, {
            payloadFormatVersion: apigwv2.PayloadFormatVersion.VERSION_2_0,
            scopePermissionToRoute,
        });
        const seen = new Set();
        for (const route of routes) {
            const routePath = normalizeExplicitRoutePath(route.path);
            const configuredMethods = route.methods ?? [];
            if (configuredMethods.length === 0) {
                throw new Error(`AppTheoryHttpApi: routes entry for ${JSON.stringify(routePath)} requires at least one method`);
            }
            for (const rawMethod of configuredMethods) {
                const method = String(rawMethod).trim().toUpperCase();
                if (!EXPLICIT_ROUTE_METHODS.has(method)) {
                    throw new Error(`AppTheoryHttpApi: routes method must be one of ${[...EXPLICIT_ROUTE_METHODS].join(", ")} (got ${JSON.stringify(rawMethod)})`);
                }
                const routeId = (0, route_ids_1.semanticRouteConstructId)(method, routePath);
                if (seen.has(routeId)) {
                    throw new Error(`AppTheoryHttpApi: routes contains the duplicate route ${method} ${routePath}`);
                }
                seen.add(routeId);
                const routeKey = `${method} ${routePath}`;
                emittedRouteKeys.add(routeKey);
                new apigwv2.HttpRoute(this, routeId, {
                    httpApi: this.api,
                    routeKey: apigwv2.HttpRouteKey.with(routePath, method),
                    integration,
                    authorizer: explicitRouteAuthorizer(route, routeKey),
                });
            }
        }
    }
    configureAccessLogging(stageOpts, stage, namingContext, logical) {
        if (!stageOpts.accessLogging) {
            return;
        }
        const standard = namingContext?.standardLogging === true;
        if (standard && !logical) {
            throw new Error("AppTheoryHttpApi standard logging requires a logical name");
        }
        let logGroup;
        if (stageOpts.accessLogging === true) {
            // The construct-created access-log group is a logging resource: under the
            // standard profile it takes the contract log-source name, and under the
            // legacy profile it keeps today's CloudFormation-generated name and
            // consumes no naming entry (r3, ADV-1312-1).
            logGroup = standard && logical
                ? new logs.LogGroup(this, "AccessLogs", {
                    logGroupName: namingContext.logGroupName(`logs/access/api/${logical}`),
                    retention: (0, standard_logging_1.retentionFor)(namingContext.retentionDays),
                })
                : new logs.LogGroup(this, "AccessLogs", {
                    retention: stageOpts.accessLogRetention ?? logs.RetentionDays.ONE_MONTH,
                });
            if (standard && logical && namingContext) {
                // Contract section 11.4: declare the resource carrying the log-source name.
                namingContext.declareName("log_group", `logs/access/api/${logical}`, logGroup);
            }
        }
        else {
            logGroup = stageOpts.accessLogging;
        }
        this.accessLogGroup = logGroup;
        const cfnStage = stage.node.defaultChild;
        cfnStage.accessLogSettings = {
            destinationArn: logGroup.logGroupArn,
            format: stageOpts.accessLogFormat ?? (standard ? (0, standard_logging_1.httpApiAccessLogFormat)() : defaultAccessLogFormat()),
        };
    }
    configureDomain(options, namingContext) {
        const certificate = options.certificate ?? (options.certificateArn
            ? acm.Certificate.fromCertificateArn(this, "ImportedCertificate", options.certificateArn)
            : undefined);
        if (!certificate) {
            throw new Error("AppTheoryHttpApi domain requires either certificate or certificateArn");
        }
        const domain = new api_domain_1.AppTheoryApiDomain(this, "Domain", {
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
        this.domain = domain;
    }
}
exports.AppTheoryHttpApi = AppTheoryHttpApi;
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
function normalizeExplicitRoutePath(value) {
    const routePath = String(value ?? "").trim();
    if (routePath === "" || !routePath.startsWith("/") || (routePath.length > 1 && routePath.endsWith("/"))) {
        throw new Error(`AppTheoryHttpApi: routes path must be an absolute path with no trailing slash (got ${JSON.stringify(value)})`);
    }
    for (const segment of routePath.slice(1).split("/")) {
        if (segment === "" || segment === "." || segment === "..") {
            throw new Error(`AppTheoryHttpApi: routes path must not contain empty or dot segments (got ${JSON.stringify(value)})`);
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
function resolveGreedyRoutes(value) {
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
 * failure mode this construct refuses.
 */
function explicitRouteAuthorizer(route, routeKey) {
    const posture = route.authorizer;
    const customAuthorizer = route.customAuthorizer;
    if (posture !== undefined &&
        posture !== AppTheoryHttpApiRouteAuthorizer.IAM &&
        posture !== AppTheoryHttpApiRouteAuthorizer.NONE &&
        posture !== AppTheoryHttpApiRouteAuthorizer.CUSTOM) {
        throw new Error(`AppTheoryHttpApi: routes authorizer must be AppTheoryHttpApiRouteAuthorizer.IAM, .NONE or .CUSTOM (got ${JSON.stringify(posture)})`);
    }
    if (posture !== AppTheoryHttpApiRouteAuthorizer.CUSTOM) {
        if (customAuthorizer !== undefined) {
            throw new Error(`AppTheoryHttpApi: routes entry ${JSON.stringify(routeKey)} supplies customAuthorizer but its authorizer is ${describeAuthorizerPosture(posture)}; remove customAuthorizer or set authorizer to AppTheoryHttpApiRouteAuthorizer.CUSTOM`);
        }
        return posture === AppTheoryHttpApiRouteAuthorizer.IAM
            ? new apigwv2Authorizers.HttpIamAuthorizer()
            : new apigwv2.HttpNoneAuthorizer();
    }
    if (customAuthorizer === undefined || customAuthorizer === null) {
        throw new Error(`AppTheoryHttpApi: routes entry ${JSON.stringify(routeKey)} sets authorizer AppTheoryHttpApiRouteAuthorizer.CUSTOM but has no customAuthorizer; supply an aws-apigatewayv2 IHttpRouteAuthorizer (for example a HttpLambdaAuthorizer)`);
    }
    if (typeof customAuthorizer.bind !== "function") {
        throw new Error(`AppTheoryHttpApi: routes entry ${JSON.stringify(routeKey)} customAuthorizer must be an aws-apigatewayv2 IHttpRouteAuthorizer (got ${describeValue(customAuthorizer)}); pass the authorizer reference, not the authorizer Lambda function or a CfnAuthorizer`);
    }
    return customAuthorizer;
}
function describeAuthorizerPosture(posture) {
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
function describeValue(value) {
    if (value === null) {
        return "null";
    }
    if (constructs_1.Construct.isConstruct(value)) {
        return "a construct";
    }
    if (typeof value === "function") {
        return "a function";
    }
    return typeof value;
}
function configureRouteSettings(stage, settings, emittedRouteKeys) {
    const cfnStage = stage.node.defaultChild;
    const mapped = {};
    const emittedKeys = [...emittedRouteKeys].sort().map((key) => JSON.stringify(key)).join(", ");
    for (const [routeKey, value] of Object.entries(settings)) {
        if (!emittedRouteKeys.has(routeKey)) {
            throw new Error(`AppTheoryHttpApi: routeSettings[${JSON.stringify(routeKey)}] does not match any route this construct emits (emitted: ${emittedKeys === "" ? "none" : emittedKeys})`);
        }
        const rateLimit = value.rateLimit;
        const burstLimit = value.burstLimit;
        if (rateLimit === undefined && burstLimit === undefined) {
            throw new Error(`AppTheoryHttpApi: routeSettings[${JSON.stringify(routeKey)}] requires rateLimit or burstLimit`);
        }
        if (rateLimit !== undefined && (!Number.isFinite(rateLimit) || rateLimit <= 0)) {
            throw new Error(`AppTheoryHttpApi: routeSettings[${JSON.stringify(routeKey)}].rateLimit must be a positive finite number`);
        }
        if (burstLimit !== undefined && (!Number.isFinite(burstLimit) || burstLimit <= 0)) {
            throw new Error(`AppTheoryHttpApi: routeSettings[${JSON.stringify(routeKey)}].burstLimit must be a positive finite number`);
        }
        const entry = {};
        if (rateLimit !== undefined)
            entry["ThrottlingRateLimit"] = rateLimit;
        if (burstLimit !== undefined)
            entry["ThrottlingBurstLimit"] = burstLimit;
        mapped[routeKey] = entry;
    }
    cfnStage.routeSettings = mapped;
}
function defaultAccessLogFormat() {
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
function effectiveStageOptions(stage, namingContext) {
    if (namingContext?.standardLogging === true && stage.accessLogging === undefined) {
        return { ...stage, accessLogging: true };
    }
    return stage;
}
//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoiaHR0cC1hcGkuanMiLCJzb3VyY2VzIjpbImh0dHAtYXBpLnRzIl0sIm5hbWVzIjpbXSwibWFwcGluZ3MiOiI7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7QUFDQSxNQUFZLE9BQU8seURBQXFDO0FBQ3hELE1BQVksa0JBQWtCLHFFQUFpRDtBQUMvRSxNQUFZLG1CQUFtQixzRUFBa0Q7QUFDakYsTUFBWSxHQUFHLCtEQUEyQztBQUUxRCxNQUFZLElBQUksaURBQTZCO0FBRTdDLDJDQUF1QztBQUV2Qyx5REFBNEQ7QUFDNUQseUVBQW9FO0FBQ3BFLGlFQUFrRjtBQUdsRiw2Q0FBa0Q7QUFDbEQsaUNBQTRDO0FBQzVDLG1FQUE2RDtBQUU3RCwyQ0FBdUQ7QUFpS3ZELDRFQUE0RTtBQUM1RSxJQUFZLCtCQWNYO0FBZEQsV0FBWSwrQkFBK0I7SUFDekMsb0NBQW9DO0lBQ3BDLDhDQUFXLENBQUE7SUFDWCx5REFBeUQ7SUFDekQsZ0RBQWEsQ0FBQTtJQUNiOzs7Ozs7O09BT0c7SUFDSCxvREFBaUIsQ0FBQTtBQUNuQixDQUFDLEVBZFcsK0JBQStCLGFBQS9CLCtCQUErQixHQUEvQiwrQkFBK0IsUUFjMUM7QUF1TkQsc0JBQThCLFNBQVEsc0JBQVM7O0lBQzdCLEdBQUcsQ0FBa0I7SUFDckIsS0FBSyxDQUFpQjtJQUN0QixjQUFjLENBQWtCO0lBQ2hDLE1BQU0sQ0FBc0I7SUFFNUMsWUFBWSxLQUFnQixFQUFFLEVBQVUsRUFBRSxLQUE0QjtRQUNwRSxLQUFLLENBQUMsS0FBSyxFQUFFLEVBQUUsQ0FBQyxDQUFDO1FBRWpCLElBQUksS0FBSyxDQUFDLEdBQUcsRUFBRSxDQUFDO1lBQ2QsTUFBTSxJQUFJLEtBQUssQ0FDYixpTEFBaUwsQ0FDbEwsQ0FBQztRQUNKLENBQUM7UUFFRCxNQUFNLG1CQUFtQixHQUFHLEtBQUssQ0FBQyxLQUFLLElBQUksRUFBRSxDQUFDO1FBQzlDLE1BQU0sU0FBUyxHQUFHLHFCQUFxQixDQUFDLG1CQUFtQixFQUFFLEtBQUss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QztBQUNMLENBQUM7QUFFRDs7O0dBR0c7QUFDSCxTQUFTLHFCQUFxQixDQUM1QixLQUFtQyxFQUNuQyxhQUFzQztJQUV0QyxJQUFJLGFBQWEsRUFBRSxlQUFlLEtBQUssSUFBSSxJQUFJLEtBQUssQ0FBQyxhQUFhLEtBQUssU0FBUyxFQUFFLENBQUM7UUFDakYsT0FBTyxFQUFFLEdBQUcsS0FBSyxFQUFFLGFBQWEsRUFBRSxJQUFJLEVBQUUsQ0FBQztJQUMzQyxDQUFDO0lBQ0QsT0FBTyxLQUFLLENBQUM7QUFDZixDQUFDIiwic291cmNlc0NvbnRlbnQiOlsiaW1wb3J0IHsgRHVyYXRpb24gfSBmcm9tIFwiYXdzLWNkay1saWJcIjtcbmltcG9ydCAqIGFzIGFwaWd3djIgZnJvbSBcImF3cy1jZGstbGliL2F3cy1hcGlnYXRld2F5djJcIjtcbmltcG9ydCAqIGFzIGFwaWd3djJBdXRob3JpemVycyBmcm9tIFwiYXdzLWNkay1saWIvYXdzLWFwaWdhdGV3YXl2Mi1hdXRob3JpemVyc1wiO1xuaW1wb3J0ICogYXMgYXBpZ3d2MkludGVncmF0aW9ucyBmcm9tIFwiYXdzLWNkay1saWIvYXdzLWFwaWdhdGV3YXl2Mi1pbnRlZ3JhdGlvbnNcIjtcbmltcG9ydCAqIGFzIGFjbSBmcm9tIFwiYXdzLWNkay1saWIvYXdzLWNlcnRpZmljYXRlbWFuYWdlclwiO1xuaW1wb3J0IHR5cGUgKiBhcyBsYW1iZGEgZnJvbSBcImF3cy1jZGstbGliL2F3cy1sYW1iZGFcIjtcbmltcG9ydCAqIGFzIGxvZ3MgZnJvbSBcImF3cy1jZGstbGliL2F3cy1sb2dzXCI7XG5pbXBvcnQgdHlwZSAqIGFzIHJvdXRlNTMgZnJvbSBcImF3cy1jZGstbGliL2F3cy1yb3V0ZTUzXCI7XG5pbXBvcnQgeyBDb25zdHJ1Y3QgfSBmcm9tIFwiY29uc3RydWN0c1wiO1xuXG5pbXBvcnQgeyBkZWZhdWx0TG9naWNhbE5hbWUgfSBmcm9tIFwiLi9wcml2YXRlL2xvZ2ljYWwtbmFtZVwiO1xuaW1wb3J0IHsgcmVmdXNlRXhwbGljaXROYW1lIH0gZnJvbSBcIi4vcHJpdmF0ZS9yZWZ1c2UtZXhwbGljaXQtbmFtZVwiO1xuaW1wb3J0IHsgaHR0cEFwaUFjY2Vzc0xvZ0Zvcm1hdCwgcmV0ZW50aW9uRm9yIH0gZnJvbSBcIi4vcHJpdmF0ZS9zdGFuZGFyZC1sb2dnaW5nXCI7XG5pbXBvcnQgdHlwZSB7IEFwcFRoZW9yeU5hbWluZ0NvbnRleHQgfSBmcm9tIFwiLi9uYW1pbmctY29udGV4dFwiO1xuXG5pbXBvcnQgeyBBcHBUaGVvcnlBcGlEb21haW4gfSBmcm9tIFwiLi9hcGktZG9tYWluXCI7XG5pbXBvcnQgeyBidWlsZENvcnNQcmVmbGlnaHQgfSBmcm9tIFwiLi9jb3JzXCI7XG5pbXBvcnQgeyBhcHBseVN0YWdlVGhyb3R0bGUgfSBmcm9tIFwiLi9odHRwLXN0YWdlLXRocm90dGxpbmdcIjtcbmltcG9ydCB0eXBlIHsgQXBwVGhlb3J5UmVnaW9uYWxXYWZPcHRpb25zIH0gZnJvbSBcIi4vcmVnaW9uYWwtd2FmXCI7XG5pbXBvcnQgeyBzZW1hbnRpY1JvdXRlQ29uc3RydWN0SWQgfSBmcm9tIFwiLi9yb3V0ZS1pZHNcIjtcblxuZXhwb3J0IGludGVyZmFjZSBBcHBUaGVvcnlIdHRwQXBpQ29yc09wdGlvbnMge1xuICAvKipcbiAgICogQWxsb3dlZCBvcmlnaW5zLlxuICAgKiBAZGVmYXVsdCBbXCIqXCJdXG4gICAqL1xuICByZWFkb25seSBhbGxvd09yaWdpbnM/OiBzdHJpbmdbXTtcblxuICAvKipcbiAgICogQWxsb3dlZCBIVFRQIG1ldGhvZHM6IHRoZSBleGFjdCBzZXQgdGhlIGdhdGV3YXkncyBDT1JTIHByZWZsaWdodCBhbnN3ZXJcbiAgICogZGVjbGFyZXMgaW4gYEFjY2Vzcy1Db250cm9sLUFsbG93LU1ldGhvZHNgLlxuICAgKlxuICAgKiBUaGUgc2V0IGlzIGV4YWN0LCBuZXZlciBhIHJlZmxlY3Rpb24gb2Ygd2hhdCB0aGUgYnJvd3NlciBhc2tlZCBmb3IsIGFuZCBpdFxuICAgKiBtaXJyb3JzIHRoZSBydW50aW1lJ3Mgb3duIGBDT1JTQ29uZmlnLkFsbG93TWV0aG9kc2AgcnVsZSDigJQgZGVjbGFyZSB0aGUgc2FtZVxuICAgKiBzZXQgaW4gYm90aCBoYWx2ZXMuIE9taXR0aW5nIHRoZSBwcm9wIHVzZXMgdGhlIGRvY3VtZW50ZWQgZGVmYXVsdDsgYW5cbiAgICogZXhwbGljaXRseSBlbXB0eSBzZXQgKG9yIG9uZSB0aGF0IG5vcm1hbGl6ZXMgdG8gbm90aGluZykgZmFpbHMgc3ludGhlc2lzXG4gICAqIGluc3RlYWQgb2YgZGVwbG95aW5nLCBiZWNhdXNlIGEgbWV0aG9kIHNldCB0aGF0IGFkbWl0cyBub3RoaW5nIGlzIGFcbiAgICogZGVwbG95bWVudCBlcnJvciwgbm90IGEgcG9zdHVyZS5cbiAgICogQGRlZmF1bHQgW1wiR0VUXCIsIFwiUE9TVFwiLCBcIlBVVFwiLCBcIkRFTEVURVwiLCBcIlBBVENIXCIsIFwiSEVBRFwiLCBcIk9QVElPTlNcIl1cbiAgICovXG4gIHJlYWRvbmx5IGFsbG93TWV0aG9kcz86IHN0cmluZ1tdO1xuXG4gIC8qKlxuICAgKiBBbGxvd2VkIGhlYWRlcnMuXG4gICAqIEBkZWZhdWx0IFtcImNvbnRlbnQtdHlwZVwiLCBcImF1dGhvcml6YXRpb25cIiwgXCJ4LXJlcXVlc3QtaWRcIiwgXCJ4LXRlbmFudC1pZFwiXVxuICAgKi9cbiAgcmVhZG9ubHkgYWxsb3dIZWFkZXJzPzogc3RyaW5nW107XG5cbiAgLyoqXG4gICAqIEV4cG9zZWQgcmVzcG9uc2UgaGVhZGVycy5cbiAgICogQGRlZmF1bHQgW1wieC1yZXF1ZXN0LWlkXCJdXG4gICAqL1xuICByZWFkb25seSBleHBvc2VIZWFkZXJzPzogc3RyaW5nW107XG5cbiAgLyoqXG4gICAqIFdoZXRoZXIgYnJvd3NlcnMgbWF5IHNlbmQgY3JlZGVudGlhbHMuXG4gICAqIEBkZWZhdWx0IGZhbHNlXG4gICAqL1xuICByZWFkb25seSBhbGxvd0NyZWRlbnRpYWxzPzogYm9vbGVhbjtcblxuICAvKipcbiAgICogQnJvd3NlciBwcmVmbGlnaHQgY2FjaGUgZHVyYXRpb24uXG4gICAqIEBkZWZhdWx0IER1cmF0aW9uLm1pbnV0ZXMoMTApXG4gICAqL1xuICByZWFkb25seSBtYXhBZ2U/OiBEdXJhdGlvbjtcbn1cblxuZXhwb3J0IGludGVyZmFjZSBBcHBUaGVvcnlIdHRwQXBpRG9tYWluT3B0aW9ucyB7XG4gIC8qKlxuICAgKiBDdXN0b20gZG9tYWluIG5hbWUsIGZvciBleGFtcGxlIGBhcGkuZXhhbXBsZS5jb21gLlxuICAgKi9cbiAgcmVhZG9ubHkgZG9tYWluTmFtZTogc3RyaW5nO1xuXG4gIC8qKlxuICAgKiBBQ00gY2VydGlmaWNhdGUgZm9yIHRoZSBkb21haW4uXG4gICAqIFByb3ZpZGUgZWl0aGVyIGNlcnRpZmljYXRlIG9yIGNlcnRpZmljYXRlQXJuLlxuICAgKi9cbiAgcmVhZG9ubHkgY2VydGlmaWNhdGU/OiBhY20uSUNlcnRpZmljYXRlO1xuXG4gIC8qKlxuICAgKiBBQ00gY2VydGlmaWNhdGUgQVJOLlxuICAgKiBQcm92aWRlIGVpdGhlciBjZXJ0aWZpY2F0ZSBvciBjZXJ0aWZpY2F0ZUFybi5cbiAgICovXG4gIHJlYWRvbmx5IGNlcnRpZmljYXRlQXJuPzogc3RyaW5nO1xuXG4gIC8qKlxuICAgKiBSb3V0ZTUzIGhvc3RlZCB6b25lIGZvciBvcHRpb25hbCBDTkFNRSByZWNvcmQgY3JlYXRpb24uXG4gICAqIEBkZWZhdWx0IHVuZGVmaW5lZFxuICAgKi9cbiAgcmVhZG9ubHkgaG9zdGVkWm9uZT86IHJvdXRlNTMuSUhvc3RlZFpvbmU7XG5cbiAgLyoqXG4gICAqIEFQSSBtYXBwaW5nIGtleSB1bmRlciB0aGUgY3VzdG9tIGRvbWFpbi5cbiAgICogQGRlZmF1bHQgdW5kZWZpbmVkXG4gICAqL1xuICByZWFkb25seSBhcGlNYXBwaW5nS2V5Pzogc3RyaW5nO1xuXG4gIC8qKlxuICAgKiBTdGFnZSB0byBtYXAuIERlZmF1bHRzIHRvIHRoaXMgY29uc3RydWN0J3Mgc3RhZ2UuXG4gICAqIEBkZWZhdWx0IHRoaXMuc3RhZ2VcbiAgICovXG4gIHJlYWRvbmx5IHN0YWdlPzogYXBpZ3d2Mi5JU3RhZ2U7XG5cbiAgLyoqXG4gICAqIFdoZXRoZXIgdG8gY3JlYXRlIGEgQ05BTUUgd2hlbiBob3N0ZWRab25lIGlzIHByb3ZpZGVkLlxuICAgKiBAZGVmYXVsdCB0cnVlIHdoZW4gaG9zdGVkWm9uZSBpcyBwcm92aWRlZFxuICAgKi9cbiAgcmVhZG9ubHkgY3JlYXRlQ25hbWU/OiBib29sZWFuO1xuXG4gIC8qKlxuICAgKiBDTkFNRSByZWNvcmQgVFRMLlxuICAgKiBAZGVmYXVsdCBEdXJhdGlvbi5zZWNvbmRzKDMwMClcbiAgICovXG4gIHJlYWRvbmx5IHJlY29yZFR0bD86IER1cmF0aW9uO1xuXG4gIC8qKlxuICAgKiBNdXR1YWwgVExTIGNvbmZpZ3VyYXRpb24uXG4gICAqIEBkZWZhdWx0IHVuZGVmaW5lZFxuICAgKi9cbiAgcmVhZG9ubHkgbXV0dWFsVGxzQXV0aGVudGljYXRpb24/OiBhcGlnd3YyLk1UTFNDb25maWc7XG5cbiAgLyoqXG4gICAqIFRMUyBzZWN1cml0eSBwb2xpY3kuXG4gICAqIEBkZWZhdWx0IFRMUyAxLjIgdW5kZXIgYSBkZXJpdmVkIG5hbWluZyBjb250ZXh0LCBvdGhlcndpc2UgdGhlIEFQSSBHYXRld2F5IGRlZmF1bHRcbiAgICovXG4gIHJlYWRvbmx5IHNlY3VyaXR5UG9saWN5PzogYXBpZ3d2Mi5TZWN1cml0eVBvbGljeTtcbn1cblxuZXhwb3J0IGludGVyZmFjZSBBcHBUaGVvcnlIdHRwQXBpU3RhZ2VPcHRpb25zIHtcbiAgLyoqXG4gICAqIFN0YWdlIG5hbWUuXG4gICAqIEBkZWZhdWx0IFwiJGRlZmF1bHRcIlxuICAgKi9cbiAgcmVhZG9ubHkgc3RhZ2VOYW1lPzogc3RyaW5nO1xuXG4gIC8qKlxuICAgKiBFbmFibGUgQ2xvdWRXYXRjaCBhY2Nlc3MgbG9nZ2luZyBvciBwcm92aWRlIGEgbG9nIGdyb3VwLlxuICAgKiBAZGVmYXVsdCBmYWxzZVxuICAgKi9cbiAgcmVhZG9ubHkgYWNjZXNzTG9nZ2luZz86IGJvb2xlYW4gfCBsb2dzLklMb2dHcm91cDtcblxuICAvKipcbiAgICogUmV0ZW50aW9uIHBlcmlvZCBmb3IgYW4gYXV0by1jcmVhdGVkIGFjY2VzcyBsb2cgZ3JvdXAuXG4gICAqIEBkZWZhdWx0IGxvZ3MuUmV0ZW50aW9uRGF5cy5PTkVfTU9OVEhcbiAgICovXG4gIHJlYWRvbmx5IGFjY2Vzc0xvZ1JldGVudGlvbj86IGxvZ3MuUmV0ZW50aW9uRGF5cztcblxuICAvKipcbiAgICogQVBJIEdhdGV3YXkgdjIgYWNjZXNzLWxvZyBmb3JtYXQuIERlZmF1bHRzIHRvIHRoZSBBcHBUaGVvcnkgSlNPTiBmb3JtYXQuXG4gICAqIFZhbGlkIG9ubHkgd2hlbiBgYWNjZXNzTG9nZ2luZ2AgaXMgZW5hYmxlZC5cbiAgICogQGRlZmF1bHQgdGhlIEFwcFRoZW9yeSBKU09OIGFjY2Vzcy1sb2cgZm9ybWF0XG4gICAqL1xuICByZWFkb25seSBhY2Nlc3NMb2dGb3JtYXQ/OiBzdHJpbmc7XG5cbiAgLyoqXG4gICAqIFRocm90dGxpbmcgcmF0ZSBsaW1pdCwgYXBwbGllZCB0byB0aGUgc3RhZ2UncyBgRGVmYXVsdFJvdXRlU2V0dGluZ3NgLlxuICAgKlxuICAgKiBUaGUgdGhyb3R0bGUgaXMgYSBwcm9wZXJ0eSBvZiB0aGUgc3RhZ2UgdGhlIHN0YWNrIGFscmVhZHkgaGFzLCBzbyBlbmFibGluZyxcbiAgICogY2hhbmdpbmcgb3IgcmVtb3ZpbmcgaXQgdXBkYXRlcyB0aGF0IHN0YWdlIGluIHBsYWNlIGFuZCBuZXZlciByZXBsYWNlcyBpdC5cbiAgICogQGRlZmF1bHQgdW5kZWZpbmVkXG4gICAqL1xuICByZWFkb25seSB0aHJvdHRsaW5nUmF0ZUxpbWl0PzogbnVtYmVyO1xuXG4gIC8qKlxuICAgKiBUaHJvdHRsaW5nIGJ1cnN0IGxpbWl0LCBhcHBsaWVkIHRvIHRoZSBzdGFnZSdzIGBEZWZhdWx0Um91dGVTZXR0aW5nc2AuXG4gICAqXG4gICAqIFRoZSB0aHJvdHRsZSBpcyBhIHByb3BlcnR5IG9mIHRoZSBzdGFnZSB0aGUgc3RhY2sgYWxyZWFkeSBoYXMsIHNvIGVuYWJsaW5nLFxuICAgKiBjaGFuZ2luZyBvciByZW1vdmluZyBpdCB1cGRhdGVzIHRoYXQgc3RhZ2UgaW4gcGxhY2UgYW5kIG5ldmVyIHJlcGxhY2VzIGl0LlxuICAgKiBAZGVmYXVsdCB1bmRlZmluZWRcbiAgICovXG4gIHJlYWRvbmx5IHRocm90dGxpbmdCdXJzdExpbWl0PzogbnVtYmVyO1xufVxuXG4vKipcbiAqIEBkZXByZWNhdGVkIEFQSSBHYXRld2F5IHYyIEhUVFAgQVBJIHN0YWdlcyBhcmUgbm90IHN1cHBvcnRlZCBXQUZ2MiByZWdpb25hbFxuICogYXNzb2NpYXRpb24gdGFyZ2V0cy4gVXNlIEFwcFRoZW9yeVJlc3RBcGkgb3IgQXBwVGhlb3J5UmVzdEFwaVJvdXRlciB3aXRoXG4gKiBBcHBUaGVvcnlSZWdpb25hbFdhZk9wdGlvbnMgZm9yIFdBRi1wcm90ZWN0ZWQgUkVTVCBBUEkgc3RhZ2VzLlxuICovXG5leHBvcnQgaW50ZXJmYWNlIEFwcFRoZW9yeUh0dHBBcGlXYWZPcHRpb25zIGV4dGVuZHMgQXBwVGhlb3J5UmVnaW9uYWxXYWZPcHRpb25zIHt9XG5cbi8qKiBHYXRld2F5IGF1dGhvcml6YXRpb24gcG9zdHVyZSBmb3IgYW4gZXhwbGljaXQgQXBwVGhlb3J5SHR0cEFwaSByb3V0ZS4gKi9cbmV4cG9ydCBlbnVtIEFwcFRoZW9yeUh0dHBBcGlSb3V0ZUF1dGhvcml6ZXIge1xuICAvKiogQVdTIElBTSAoU2lnVjQpIG9uIHRoZSByb3V0ZS4gKi9cbiAgSUFNID0gXCJpYW1cIixcbiAgLyoqIE5vIGdhdGV3YXkgYXV0aG9yaXplcjsgdGhlIHJ1bnRpbWUgb3ducyBhZG1pc3Npb24uICovXG4gIE5PTkUgPSBcIm5vbmVcIixcbiAgLyoqXG4gICAqIEEgYFJFUVVFU1RgIChMYW1iZGEpIEFQSSBHYXRld2F5IGF1dGhvcml6ZXIgb24gdGhlIHJvdXRlLCByZW5kZXJlZCBhc1xuICAgKiBgQXV0aG9yaXphdGlvblR5cGU6IENVU1RPTWAgZnJvbSB0aGUgcm91dGUncyBgY3VzdG9tQXV0aG9yaXplcmAuXG4gICAqXG4gICAqIFJlcXVpcmVzIGBjdXN0b21BdXRob3JpemVyYCBvbiB0aGUgc2FtZSByb3V0ZSBlbnRyeTogdGhpcyBwb3N0dXJlIG5ldmVyXG4gICAqIGZhbGxzIGJhY2sgdG8gYE5PTkVgLCBhbmQgYSBgQ1VTVE9NYCByb3V0ZSB3aXRob3V0IGFuIGF1dGhvcml6ZXIgcmVmZXJlbmNlXG4gICAqIGZhaWxzIHN5bnRoZXNpcy5cbiAgICovXG4gIENVU1RPTSA9IFwiY3VzdG9tXCIsXG59XG5cbi8qKlxuICogT25lIGV4cGxpY2l0LCBzZW1hbnRpY2FsbHkgaWRlbnRpZmllZCByb3V0ZSBhZGRlZCBhbG9uZ3NpZGUgdGhlIGNvbnN0cnVjdCdzXG4gKiBncmVlZHkgYEFOWSAvYCBhbmQgYEFOWSAve3Byb3h5K31gIHJvdXRlcy5cbiAqXG4gKiBBUEkgR2F0ZXdheSBwcmVjZWRlbmNlIGdpdmVzIGEgZnVsbCBtZXRob2QrcGF0aCBtYXRjaCBwcmlvcml0eSBvdmVyIHRoZVxuICogZ3JlZWR5IHJvdXRlcywgc28gYSBtb3JlIHNwZWNpZmljIHJvdXRlIHdpdGggYSBzdHJpY3RlciBhdXRob3JpemVyIChmb3JcbiAqIGV4YW1wbGUgYEFXU19JQU1gKSB3aW5zIGZvciBpdHMgb3duIHBhdGguIEEgd3JvbmctbWV0aG9kIHJlcXVlc3Qgb24gc3VjaCBhXG4gKiBwYXRoIGZhbGxzIHRocm91Z2ggdG8gdGhlIHJ1bnRpbWUncyBmYWlsLWNsb3NlZCA0MDQvNDA1IHdoZW4gdGhlIHJ1bnRpbWUgZG9lc1xuICogbm90IGRlY2xhcmUgaXQuXG4gKi9cbmV4cG9ydCBpbnRlcmZhY2UgQXBwVGhlb3J5SHR0cEFwaVJvdXRlT3B0aW9ucyB7XG4gIC8qKiBBYnNvbHV0ZSByb3V0ZSBwYXRoLiBTZWdtZW50cyBhcmUgbGl0ZXJhbHMsIGB7cGFyYW1ldGVyfWAsIG9yIGB7cHJveHkrfWAgc2VnbWVudHMuICovXG4gIHJlYWRvbmx5IHBhdGg6IHN0cmluZztcbiAgLyoqIEhUVFAgbWV0aG9kcyB3aXJlZCBmb3IgdGhlIHJvdXRlLCBmb3IgZXhhbXBsZSBgW1wiR0VUXCJdYCBvciBgW1wiQU5ZXCJdYC4gKi9cbiAgcmVhZG9ubHkgbWV0aG9kczogc3RyaW5nW107XG4gIC8qKlxuICAgKiBHYXRld2F5IGF1dGhvcml6YXRpb24gcG9zdHVyZSBmb3IgdGhlIHJvdXRlLlxuICAgKlxuICAgKiBPbWl0IGZvciBgTk9ORWAuIGBJQU1gIHJlbmRlcnMgYEF1dGhvcml6YXRpb25UeXBlOiBBV1NfSUFNYCwgYE5PTkVgXG4gICAqIHJlbmRlcnMgYE5PTkVgLCBhbmQgYENVU1RPTWAgcmVuZGVycyBgQXV0aG9yaXphdGlvblR5cGU6IENVU1RPTWAgZnJvbSB0aGlzXG4gICAqIHJvdXRlJ3MgYGN1c3RvbUF1dGhvcml6ZXJgLiBFdmVyeSBleHBsaWNpdCB2YWx1ZSBvdGhlciB0aGFuIGBJQU1gLCBgTk9ORWBcbiAgICogb3IgYENVU1RPTWAg4oCUIGFuIHVwcGVyY2FzZSBzcGVsbGluZywgYSBtaXNzcGVsbGluZywgYG51bGxgLCBhIG51bWJlciwgYW5cbiAgICogb2JqZWN0LCBvciBhbnkgdW5jaGVja2VkIGNvbmZpZ3VyYXRpb24gdmFsdWUg4oCUIGZhaWxzIHN5bnRoZXNpcyBiZWZvcmUgdGhpc1xuICAgKiByb3V0ZSBpcyBlbWl0dGVkIGluc3RlYWQgb2Ygc2lsZW50bHkgZmFsbGluZyBiYWNrIHRvIGBOT05FYC5cbiAgICogQGRlZmF1bHQgQXBwVGhlb3J5SHR0cEFwaVJvdXRlQXV0aG9yaXplci5OT05FXG4gICAqL1xuICByZWFkb25seSBhdXRob3JpemVyPzogQXBwVGhlb3J5SHR0cEFwaVJvdXRlQXV0aG9yaXplcjtcblxuICAvKipcbiAgICogVGhlIEFQSSBHYXRld2F5IEhUVFAgQVBJIGF1dGhvcml6ZXIgYm91bmQgdG8gdGhpcyByb3V0ZS5cbiAgICpcbiAgICogUmVxdWlyZWQgd2hlbiBgYXV0aG9yaXplcmAgaXMgYEFwcFRoZW9yeUh0dHBBcGlSb3V0ZUF1dGhvcml6ZXIuQ1VTVE9NYCwgYW5kXG4gICAqIHRoZSBvbmx5IHdheSB0byBkZWNsYXJlIGEgYENVU1RPTWAgcm91dGUuIFVzZSBpdCBmb3IgYSBgUkVRVUVTVGAgKExhbWJkYSlcbiAgICogYXV0aG9yaXplciBpbiBmcm9udCBvZiBhIGNhbGxlciBzdXJmYWNlIEFQSSBHYXRld2F5IGNhbm5vdCBhdXRoZW50aWNhdGVcbiAgICogaXRzZWxmIOKAlCBhIGJyb3dzZXIgc2Vzc2lvbiBjb29raWUgb3IgYSBiZWFyZXIgaGVhZGVyLCBzYXkg4oCUIHdoZXJlIGBJQU1gXG4gICAqIHdvdWxkIHJlamVjdCB0aGUgY2FsbGVyIGFuZCBhIGBKV1RgIGF1dGhvcml6ZXIgY2Fubm90IHJlYWQgYSBjb29raWUuIFRoZVxuICAgKiBjb25zdHJ1Y3QgYmluZHMgdGhlIHJlZmVyZW5jZSB0byB0aGlzIHJvdXRlIGFuZCByZW5kZXJzIGl0cyBhdXRob3JpemVyIGlkLFxuICAgKiBzbyBgQVdTOjpBcGlHYXRld2F5VjI6OlJvdXRlYCBjYXJyaWVzIGBBdXRob3JpemF0aW9uVHlwZTogQ1VTVE9NYCBhbmQgdGhlXG4gICAqIGBBdXRob3JpemVySWRgIG9mIHRoYXQgYXV0aG9yaXplci5cbiAgICpcbiAgICogU3VwcGx5IGFuIGBhd3MtYXBpZ2F0ZXdheXYyYCBhdXRob3JpemVyICpyZWZlcmVuY2UqIOKAlCBhblxuICAgKiBgSUh0dHBSb3V0ZUF1dGhvcml6ZXJgIHN1Y2ggYXMgYEh0dHBMYW1iZGFBdXRob3JpemVyYCwgb3IgYW4gaW1wb3J0IGZyb21cbiAgICogYEh0dHBBdXRob3JpemVyLmZyb21IdHRwQXV0aG9yaXplckF0dHJpYnV0ZXNgIOKAlCBub3QgdGhlIGF1dGhvcml6ZXIgTGFtYmRhXG4gICAqIGZ1bmN0aW9uIGFuZCBub3QgYSBgQ2ZuQXV0aG9yaXplcmAgcmVzb3VyY2UuIEEgdmFsdWUgdGhhdCBpcyBub3QgYW5cbiAgICogYElIdHRwUm91dGVBdXRob3JpemVyYCBmYWlscyBzeW50aGVzaXMuXG4gICAqXG4gICAqIFN1cHBseWluZyB0aGlzIHdoaWxlIGBhdXRob3JpemVyYCBpcyBvbWl0dGVkLCBgTk9ORWAgb3IgYElBTWAgZmFpbHNcbiAgICogc3ludGhlc2lzOiBhIHN1cHBsaWVkIGF1dGhvcml6ZXIgaXMgbmV2ZXIgc2lsZW50bHkgaWdub3JlZC5cbiAgICogQGRlZmF1bHQgdW5kZWZpbmVkXG4gICAqL1xuICByZWFkb25seSBjdXN0b21BdXRob3JpemVyPzogYXBpZ3d2Mi5JSHR0cFJvdXRlQXV0aG9yaXplcjtcbn1cblxuLyoqIFJvdXRlLWxldmVsIHRocm90dGxpbmcgYXBwbGllZCB0byBvbmUgQVBJIEdhdGV3YXkgcm91dGUga2V5LiAqL1xuZXhwb3J0IGludGVyZmFjZSBBcHBUaGVvcnlIdHRwQXBpUm91dGVUaHJvdHRsaW5nIHtcbiAgLyoqIFJlcXVlc3RzIHBlciBzZWNvbmQgZm9yIHRoZSByb3V0ZSBrZXkuIEBkZWZhdWx0IHRoZSBzdGFnZSBkZWZhdWx0ICovXG4gIHJlYWRvbmx5IHJhdGVMaW1pdD86IG51bWJlcjtcbiAgLyoqIEJ1cnN0IGxpbWl0IGZvciB0aGUgcm91dGUga2V5LiBAZGVmYXVsdCB0aGUgc3RhZ2UgZGVmYXVsdCAqL1xuICByZWFkb25seSBidXJzdExpbWl0PzogbnVtYmVyO1xufVxuXG5leHBvcnQgaW50ZXJmYWNlIEFwcFRoZW9yeUh0dHBBcGlQcm9wcyB7XG4gIHJlYWRvbmx5IGhhbmRsZXI6IGxhbWJkYS5JRnVuY3Rpb247XG4gIHJlYWRvbmx5IGFwaU5hbWU/OiBzdHJpbmc7XG5cbiAgLyoqXG4gICAqIE9wdGlvbmFsIG5hbWluZyBhbmQgbG9nZ2luZyBjb250ZXh0LlxuICAgKlxuICAgKiBXaXRoIHRoZSBzdGFuZGFyZCBsb2dnaW5nIHByb2ZpbGUgQVBJIGFjY2VzcyBsb2dnaW5nIGlzIG9uIGJ5IGRlZmF1bHQgdG8gYVxuICAgKiBsb2cgZ3JvdXAgbmFtZWQgYGxvZ3MvYWNjZXNzL2FwaS97bG9naWNhbE5hbWV9YCBjYXJyeWluZyB0aGUgY29udHJhY3Qnc1xuICAgKiBKU09OIGZpZWxkIHNldC4gUGFzcyBgc3RhZ2UuYWNjZXNzTG9nZ2luZzogZmFsc2VgIHRvIG9wdCBvdXQuXG4gICAqXG4gICAqIFdpdGggbm8gY29udGV4dCB0aGUgY29uc3RydWN0IHN5bnRoZXNpemVzIGV4YWN0bHkgYXMgYmVmb3JlLlxuICAgKlxuICAgKiBAZGVmYXVsdCB1bmRlZmluZWRcbiAgICovXG4gIHJlYWRvbmx5IG5hbWluZ0NvbnRleHQ/OiBBcHBUaGVvcnlOYW1pbmdDb250ZXh0O1xuXG4gIC8qKlxuICAgKiBUaGUgQVBJJ3MgbG9naWNhbCBuYW1lLiBEZWZhdWx0cyB0byB0aGUga2ViYWItY2FzZWQgY29uc3RydWN0IGlkIHdoZW4gYVxuICAgKiBuYW1pbmcgY29udGV4dCBpcyBwcmVzZW50LlxuICAgKlxuICAgKiBAZGVmYXVsdCB1bmRlZmluZWRcbiAgICovXG4gIHJlYWRvbmx5IGxvZ2ljYWxOYW1lPzogc3RyaW5nO1xuICAvKipcbiAgICogV2hldGhlciBMYW1iZGEgaW52b2tlIHBlcm1pc3Npb25zIHNob3VsZCBiZSBzY29wZWQgdG8gaW5kaXZpZHVhbCBIVFRQIEFQSSB2MiByb3V0ZXMuXG4gICAqXG4gICAqIFdoZW4gZmFsc2UsIHRoZSBjb25zdHJ1Y3QgZ3JhbnRzIG9uZSBBUEktc2NvcGVkIGludm9rZSBwZXJtaXNzaW9uIHBlciBMYW1iZGEgaW5zdGVhZCBvZlxuICAgKiBvbmUgcGVybWlzc2lvbiBwZXIgcm91dGUuIFRoaXMgaXMgdGhlIHNjYWxhYmxlIGNob2ljZSBmb3Igcm91dGUgZmFtaWxpZXMgdGhhdCBzaGFyZSBvbmVcbiAgICogTGFtYmRhLCB3aGVyZSB0aGUgcGVyLXJvdXRlIHBlcm1pc3Npb25zIGNhbiBleGhhdXN0IHRoZSBMYW1iZGEgcmVzb3VyY2UgcG9saWN5IHNpemVcbiAgICogbGltaXQuXG4gICAqXG4gICAqIFRoZSB0cmFkZS1vZmYgaXMgZXhwbGljaXQ6IHRoZSBBUEktc2NvcGVkIHBlcm1pc3Npb24gYWxsb3dzIGV2ZXJ5IHJvdXRlIG9uIHRoYXQgSFRUUCBBUElcbiAgICogdG8gaW52b2tlIHRoZSBoYW5kbGVyLCBub3Qgb25seSB0aGUgcm91dGVzIHRoaXMgY29uc3RydWN0IG93bnMuXG4gICAqXG4gICAqIEBkZWZhdWx0IHRydWVcbiAgICovXG4gIHJlYWRvbmx5IHNjb3BlUGVybWlzc2lvblRvUm91dGU/OiBib29sZWFuO1xuXG4gIC8qKlxuICAgKiBDT1JTIGNvbmZpZ3VyYXRpb24uIFNldCB0byB0cnVlIGZvciBBcHBUaGVvcnkgZGVmYXVsdHMuXG4gICAqIEBkZWZhdWx0IHVuZGVmaW5lZFxuICAgKi9cbiAgcmVhZG9ubHkgY29ycz86IGJvb2xlYW4gfCBBcHBUaGVvcnlIdHRwQXBpQ29yc09wdGlvbnM7XG5cbiAgLyoqXG4gICAqIFdoZXRoZXIgdGhlIGNvbnN0cnVjdCBlbWl0cyB0aGUgdHdvIGdyZWVkeSBjYXRjaC1hbGwgcm91dGVzIGBBTlkgL2AgYW5kXG4gICAqIGBBTlkgL3twcm94eSt9YC5cbiAgICpcbiAgICogYHRydWVgICh0aGUgZGVmYXVsdCkgZW1pdHMgZXhhY3RseSB0aGUgcm91dGVzIHRoaXMgY29uc3RydWN0IGhhcyBhbHdheXNcbiAgICogZW1pdHRlZCwgc28gYSBzdGFjayB0aGF0IGRvZXMgbm90IHNldCB0aGUgcHJvcCBzeW50aGVzaXplcyBieXRlLWlkZW50aWNhbGx5LlxuICAgKlxuICAgKiBgZmFsc2VgIGVtaXRzIG5vIGdyZWVkeSByb3V0ZSBhdCBhbGw6IHRoZSBBUEkgY2FycmllcyBvbmx5IHRoZSBleHBsaWNpdFxuICAgKiBgcm91dGVzYCBlbnRyaWVzLiBVc2UgaXQgd2hlcmUgYSBzZWN1cml0eSBiYXNlbGluZSByZWZ1c2VzIGFuIHVuYXV0aGVudGljYXRlZFxuICAgKiBncmVlZHkgY2F0Y2gtYWxsIOKAlCBkZWNsYXJlIGV2ZXJ5IHBhdGggdGhlIHJ1bnRpbWUgc2VydmVzIGluIGByb3V0ZXNgLCBlYWNoXG4gICAqIHdpdGggaXRzIG93biBnYXRld2F5IGF1dGhvcml6ZXIuIEEgYGZhbHNlYCBBUEkgd2l0aCBubyBgcm91dGVzYCBlbWl0cyBub1xuICAgKiByb3V0ZSBhbmQgYW5zd2VycyBldmVyeSByZXF1ZXN0IHdpdGggdGhlIGdhdGV3YXkncyBvd24gZmFpbC1jbG9zZWQgNDA0LlxuICAgKlxuICAgKiBUaGlzIHByb3AgZ292ZXJucyBvbmx5IHRoZSB0d28gcm91dGVzIGBBcHBUaGVvcnlIdHRwQXBpYCBpdHNlbGYgZW1pdHMuXG4gICAqIGBBcHBUaGVvcnlNY3BTZXJ2ZXJgIGJ1aWxkcyBhbmQgb3ducyBpdHMgb3duIGBIdHRwQXBpYCBhbmQgaXRzIG93biByb3V0ZVxuICAgKiBpbnZlbnRvcnkgKGBBcHBUaGVvcnlNY3BSb3V0ZU1vZGVsYCksIHNvIGl0IGlzIGNvbXBvc2VkIG5leHQgdG8gdGhpc1xuICAgKiBjb25zdHJ1Y3QgcmF0aGVyIHRoYW4gdGhyb3VnaCBpdCBhbmQgaXMgdW5hZmZlY3RlZCBieSB0aGlzIHByb3AuXG4gICAqXG4gICAqIGByb3V0ZVNldHRpbmdzYCBpcyB2YWxpZGF0ZWQgYWdhaW5zdCB0aGUgcm91dGUga2V5cyB0aGUgY29uc3RydWN0IGVtaXRzIGluXG4gICAqIHRoZSBtb2RlIGl0IHJ1bnMgaW4sIHNvIGEga2V5IGZvciBhIGdyZWVkeSByb3V0ZSBpcyByZWZ1c2VkIHdoZW4gdGhpcyBwcm9wXG4gICAqIGlzIGBmYWxzZWAuXG4gICAqIEBkZWZhdWx0IHRydWVcbiAgICovXG4gIHJlYWRvbmx5IGdyZWVkeVJvdXRlcz86IGJvb2xlYW47XG5cbiAgLyoqXG4gICAqIEV4cGxpY2l0LCBzZW1hbnRpY2FsbHkgaWRlbnRpZmllZCByb3V0ZXMgYWRkZWQgYWxvbmdzaWRlIHRoZSBjb25zdHJ1Y3Qnc1xuICAgKiBncmVlZHkgYEFOWSAvYCBhbmQgYEFOWSAve3Byb3h5K31gIHJvdXRlcy5cbiAgICpcbiAgICogV2l0aCBgZ3JlZWR5Um91dGVzOiBmYWxzZWAgdGhlc2UgYXJlIHRoZSBvbmx5IHJvdXRlcyB0aGUgQVBJIGVtaXRzLCBzb1xuICAgKiBldmVyeSBwYXRoIHRoZSBydW50aW1lIHNlcnZlcyBtdXN0IGJlIGRlY2xhcmVkIGhlcmUuXG4gICAqXG4gICAqIFVzZSB0aGlzIHdoZXJlIGEgc3RyaWN0ZXIgcGVyLXBhdGggZ2F0ZXdheSBwb3N0dXJlIChmb3IgZXhhbXBsZVxuICAgKiBgQXBwVGhlb3J5SHR0cEFwaVJvdXRlQXV0aG9yaXplci5JQU1gKSBtdXN0IHdpbiBvdmVyIHRoZSBncmVlZHkgcm91dGVzOiBhXG4gICAqIGZ1bGwgbWV0aG9kK3BhdGggbWF0Y2ggb3V0cmFua3MgdGhlIGdyZWVkeSByb3V0ZSBieSBBUEkgR2F0ZXdheSBwcmVjZWRlbmNlLFxuICAgKiBhbmQgYSB3cm9uZy1tZXRob2QgcmVxdWVzdCBvbiBzdWNoIGEgcGF0aCBpcyBkZW5pZWQgYnkgdGhlIHJ1bnRpbWUgd2l0aCB0aGVcbiAgICogZmFpbC1jbG9zZWQgNDA0LzQwNSBlbnZlbG9wZS5cbiAgICpcbiAgICogRWFjaCBlbnRyeSdzIGBhdXRob3JpemVyYCBpcyBgQXBwVGhlb3J5SHR0cEFwaVJvdXRlQXV0aG9yaXplci5JQU1gLFxuICAgKiBgLk5PTkVgICh0aGUgZGVmYXVsdCksIG9yIGAuQ1VTVE9NYCDigJQgdGhlIGxhc3QgcmVuZGVyZWQgYXNcbiAgICogYEF1dGhvcml6YXRpb25UeXBlOiBDVVNUT01gIGZyb20gdGhlIGVudHJ5J3MgYGN1c3RvbUF1dGhvcml6ZXJgLCB3aGljaCBpc1xuICAgKiBob3cgYSBgUkVRVUVTVGAgKExhbWJkYSkgYXV0aG9yaXplciBmcm9udGluZyBhIGNvb2tpZS0gb3IgYmVhcmVyLVxuICAgKiBhdXRoZW50aWNhdGVkIGJyb3dzZXIgc3VyZmFjZSBpcyBkZWNsYXJlZC5cbiAgICpcbiAgICogUm91dGUgY29uc3RydWN0IGlkcyBhcmUgZGVyaXZlZCBmcm9tIHRoZSBtZXRob2QgYW5kIHBhdGgsIHNvIGluc2VydGluZyxcbiAgICogcmVtb3ZpbmcsIG9yIHJlb3JkZXJpbmcgYW4gZW50cnkgbmV2ZXIgcmVuYW1lcyBhbiB1bnJlbGF0ZWQgcm91dGUuXG4gICAqXG4gICAqIEEgZGVjbGFyZWQgYE9QVElPTlNgIHJvdXRlIGNvZXhpc3RzIHdpdGgsIGFuZCBjYW4gYmUgc2hhZG93ZWQgYnksIHRoZVxuICAgKiBBUEktbGV2ZWwgQ09SUyBjb25maWd1cmF0aW9uIGBjb3JzYCBpbnN0YWxscy4gYGJ1aWxkQ29yc1ByZWZsaWdodGAgaW5jbHVkZXNcbiAgICogYE9QVElPTlNgIGluIGl0cyBkZWZhdWx0IGBhbGxvd01ldGhvZHNgLCBhbmQgd2hpbGUgYE9QVElPTlNgIGlzIGluIHRoYXRcbiAgICogbGlzdCBBUEkgR2F0ZXdheSBhbnN3ZXJzIG1hdGNoaW5nIHByZWZsaWdodCByZXF1ZXN0cyBpdHNlbGYgYmVmb3JlIHRoZVxuICAgKiByb3V0ZSBpbnRlZ3JhdGlvbiBydW5zLCBzbyBhIGRlY2xhcmVkIGBPUFRJT05TYCByb3V0ZSBvbiB0aGUgc2FtZSBwYXRoIGlzXG4gICAqIG5ldmVyIHJlYWNoZWQuIFNldHRpbmcgYGNvcnMuYWxsb3dNZXRob2RzYCB3aXRob3V0IGBPUFRJT05TYCByZW1vdmVzIGdhdGV3YXlcbiAgICogcHJlZmxpZ2h0IGhhbmRsaW5nIGVudGlyZWx5OyBhIGRlY2xhcmVkIGBPUFRJT05TYCByb3V0ZSBpcyB0aGVuIHRoZSBvbmx5XG4gICAqIHRoaW5nIHRoYXQgYW5zd2VycyBhIHByZWZsaWdodCByZXF1ZXN0LCBhbmQgaXQgaXMgc3ViamVjdCB0byB0aGF0IHJvdXRlJ3NcbiAgICogb3duIGF1dGhvcml6ZXIuIERlY2xhcmUgdGhlIG1ldGhvZHMgeW91IG5lZWQgaW4gYGNvcnMuYWxsb3dNZXRob2RzYCByYXRoZXJcbiAgICogdGhhbiBkZXBlbmRpbmcgb24gYSBkZWNsYXJlZCBgT1BUSU9OU2Agcm91dGUuXG4gICAqIEBkZWZhdWx0IHVuZGVmaW5lZFxuICAgKi9cbiAgcmVhZG9ubHkgcm91dGVzPzogQXBwVGhlb3J5SHR0cEFwaVJvdXRlT3B0aW9uc1tdO1xuXG4gIC8qKlxuICAgKiBSb3V0ZS1sZXZlbCB0aHJvdHRsaW5nIGtleWVkIGJ5IEFQSSBHYXRld2F5IHJvdXRlIGtleSAoZm9yIGV4YW1wbGVcbiAgICogYFwiQU5ZIC97cHJveHkrfVwiYCkuIEFwcGxpZWQgdG8gdGhlIHN0YWdlJ3Mgcm91dGUgc2V0dGluZ3MuXG4gICAqXG4gICAqIEV2ZXJ5IGtleSBpcyB2YWxpZGF0ZWQgYXQgc3ludGhlc2lzIHRpbWUgYWdhaW5zdCB0aGUgcm91dGUga2V5cyB0aGlzXG4gICAqIGNvbnN0cnVjdCBlbWl0cyDigJQgdGhlIGdyZWVkeSBgQU5ZIC9gIGFuZCBgQU5ZIC97cHJveHkrfWAgcm91dGVzIHBsdXMgb25lXG4gICAqIGA8TUVUSE9EPiA8cGF0aD5gIGtleSBwZXIgYHJvdXRlc2AgZW50cnksIGFuZCB3aXRoIGBncmVlZHlSb3V0ZXM6IGZhbHNlYFxuICAgKiBvbmx5IHRob3NlIGByb3V0ZXNgIGVudHJpZXMuIEEga2V5IHRoYXQgbWF0Y2hlcyBubyBlbWl0dGVkIHJvdXRlIGZhaWxzXG4gICAqIHN5bnRoZXNpcyB3aXRoIGEgbmFtZWQgZXJyb3IgbGlzdGluZyB0aGUgZW1pdHRlZCBrZXlzLCByYXRoZXIgdGhhbiBiZWluZ1xuICAgKiBzaWxlbnRseSBpZ25vcmVkIGJ5IEFQSSBHYXRld2F5LlxuICAgKiBAZGVmYXVsdCB1bmRlZmluZWRcbiAgICovXG4gIHJlYWRvbmx5IHJvdXRlU2V0dGluZ3M/OiB7IFtyb3V0ZUtleTogc3RyaW5nXTogQXBwVGhlb3J5SHR0cEFwaVJvdXRlVGhyb3R0bGluZyB9O1xuXG4gIC8qKlxuICAgKiBDdXN0b20gZG9tYWluIGNvbmZpZ3VyYXRpb24uXG4gICAqXG4gICAqIFdoZW4gYGRvbWFpbi5tdXR1YWxUbHNBdXRoZW50aWNhdGlvbmAgaXMgc2V0LCBBcHBUaGVvcnkgZmFpbHMgY2xvc2VkIGFuZFxuICAgKiBkaXNhYmxlcyB0aGUgZGVmYXVsdCBgZXhlY3V0ZS1hcGlgIGVuZHBvaW50IHNvIHRoZSBBUEkgaXMgcmVhY2hhYmxlIG9ubHlcbiAgICogdGhyb3VnaCB0aGUgbXV0dWFsLVRMUyBjdXN0b20gZG9tYWluLiBXaXRob3V0IG11dHVhbCBUTFMgdGhlIGRlZmF1bHRcbiAgICogZW5kcG9pbnQga2VlcHMgdGhlIEFXUyBkZWZhdWx0IChlbmFibGVkKSwgc28gb3JkaW5hcnkgY3VzdG9tIGRvbWFpbnMgYXJlXG4gICAqIHVuYWZmZWN0ZWQuXG4gICAqXG4gICAqIEBkZWZhdWx0IHVuZGVmaW5lZFxuICAgKi9cbiAgcmVhZG9ubHkgZG9tYWluPzogQXBwVGhlb3J5SHR0cEFwaURvbWFpbk9wdGlvbnM7XG5cbiAgLyoqXG4gICAqIFN0YWdlIGNvbmZpZ3VyYXRpb24uXG4gICAqIEBkZWZhdWx0IHVuZGVmaW5lZFxuICAgKi9cbiAgcmVhZG9ubHkgc3RhZ2U/OiBBcHBUaGVvcnlIdHRwQXBpU3RhZ2VPcHRpb25zO1xuXG4gIC8qKlxuICAgKiBSZWdpb25hbCBXQUYgYXR0YWNobWVudCBpcyBpbnRlbnRpb25hbGx5IHVuYXZhaWxhYmxlIGZvciBBUEkgR2F0ZXdheSB2MlxuICAgKiBIVFRQIEFQSXMuIFN1cHBseWluZyB0aGlzIHByb3AgZmFpbHMgY2xvc2VkIGR1cmluZyBzeW50aGVzaXMgaW5zdGVhZCBvZlxuICAgKiBwcm9kdWNpbmcgYW4gdW5zdXBwb3J0ZWQgYC9hcGlzLy4uLi9zdGFnZXMvLi4uYCBXZWJBQ0wgYXNzb2NpYXRpb24uXG4gICAqXG4gICAqIFVzZSBBcHBUaGVvcnlSZXN0QXBpIG9yIEFwcFRoZW9yeVJlc3RBcGlSb3V0ZXIgd2hlbiBhIFdBRi1wcm90ZWN0ZWQgQVBJXG4gICAqIEdhdGV3YXkgc3RhZ2UgaXMgcmVxdWlyZWQuXG4gICAqIEBkZWZhdWx0IHVuZGVmaW5lZFxuICAgKiBAZGVwcmVjYXRlZCBIVFRQIEFQSSBXQUYgYXNzb2NpYXRpb24gaXMgdW5zdXBwb3J0ZWQgYnkgQVdTIFdBRnYyLlxuICAgKi9cbiAgcmVhZG9ubHkgd2FmPzogYm9vbGVhbiB8IEFwcFRoZW9yeUh0dHBBcGlXYWZPcHRpb25zO1xufVxuXG5leHBvcnQgY2xhc3MgQXBwVGhlb3J5SHR0cEFwaSBleHRlbmRzIENvbnN0cnVjdCB7XG4gIHB1YmxpYyByZWFkb25seSBhcGk6IGFwaWd3djIuSHR0cEFwaTtcbiAgcHVibGljIHJlYWRvbmx5IHN0YWdlOiBhcGlnd3YyLklTdGFnZTtcbiAgcHVibGljIHJlYWRvbmx5IGFjY2Vzc0xvZ0dyb3VwPzogbG9ncy5JTG9nR3JvdXA7XG4gIHB1YmxpYyByZWFkb25seSBkb21haW4/OiBBcHBUaGVvcnlBcGlEb21haW47XG5cbiAgY29uc3RydWN0b3Ioc2NvcGU6IENvbnN0cnVjdCwgaWQ6IHN0cmluZywgcHJvcHM6IEFwcFRoZW9yeUh0dHBBcGlQcm9wcykge1xuICAgIHN1cGVyKHNjb3BlLCBpZCk7XG5cbiAgICBpZiAocHJvcHMud2FmKSB7XG4gICAgICB0aHJvdyBuZXcgRXJyb3IoXG4gICAgICAgIFwiQXBwVGhlb3J5SHR0cEFwaSBkb2VzIG5vdCBzdXBwb3J0IFdBRnYyIHJlZ2lvbmFsIFdlYkFDTCBhc3NvY2lhdGlvbnMgZm9yIEFQSSBHYXRld2F5IHYyIEhUVFAgQVBJczsgdXNlIEFwcFRoZW9yeVJlc3RBcGkgb3IgQXBwVGhlb3J5UmVzdEFwaVJvdXRlciBmb3IgV0FGLXByb3RlY3RlZCBSRVNUIHN0YWdlc1wiLFxuICAgICAgKTtcbiAgICB9XG5cbiAgICBjb25zdCBjb25maWd1cmVkU3RhZ2VPcHRzID0gcHJvcHMuc3RhZ2UgPz8ge307XG4gICAgY29uc3Qgc3RhZ2VPcHRzID0gZWZmZWN0aXZlU3RhZ2VPcHRpb25zKGNvbmZpZ3VyZWRTdGFnZU9wdHMsIHByb3BzLm5hbWluZ0NvbnRleHQpO1xuICAgIGNvbnN0IHN0YWdlTmFtZSA9IHN0YWdlT3B0cy5zdGFnZU5hbWUgPz8gXCIkZGVmYXVsdFwiO1xuICAgIGlmIChzdGFnZU9wdHMuYWNjZXNzTG9nRm9ybWF0ICE9PSB1bmRlZmluZWQgJiYgIXN0YWdlT3B0cy5hY2Nlc3NMb2dnaW5nKSB7XG4gICAgICB0aHJvdyBuZXcgRXJyb3IoXCJBcHBUaGVvcnlIdHRwQXBpOiBzdGFnZS5hY2Nlc3NMb2dGb3JtYXQgcmVxdWlyZXMgc3RhZ2UuYWNjZXNzTG9nZ2luZ1wiKTtcbiAgICB9XG4gICAgY29uc3QgbmFtaW5nQ29udGV4dCA9IHByb3BzLm5hbWluZ0NvbnRleHQ7XG4gICAgY29uc3QgbG9naWNhbCA9IHByb3BzLmxvZ2ljYWxOYW1lID8/IChuYW1pbmdDb250ZXh0ID8gZGVmYXVsdExvZ2ljYWxOYW1lKHRoaXMpIDogdW5kZWZpbmVkKTtcbiAgICByZWZ1c2VFeHBsaWNpdE5hbWUobmFtaW5nQ29udGV4dCwgXCJBcHBUaGVvcnlIdHRwQXBpXCIsIFwiYXBpTmFtZVwiLCBcImFwaV9odHRwXCIsIGxvZ2ljYWwsIHByb3BzLmFwaU5hbWUgIT09IHVuZGVmaW5lZCk7XG4gICAgY29uc3QgZGVyaXZlZEFwaU5hbWUgPSBuYW1pbmdDb250ZXh0ICYmIGxvZ2ljYWwgPyBuYW1pbmdDb250ZXh0LnBoeXNpY2FsTmFtZShcImFwaV9odHRwXCIsIGxvZ2ljYWwpIDogdW5kZWZpbmVkO1xuICAgIC8vIEEgdGhyb3R0bGUgZG9lcyBub3QgbmVlZCBpdHMgb3duIHN0YWdlOiBpdCBpcyB3cml0dGVuIG9udG8gdGhlIHN0YWdlIHRoZVxuICAgIC8vIHN0YWNrIGFscmVhZHkgaGFzIChhcHBseVN0YWdlVGhyb3R0bGUpLCBzbyBlbmFibGluZyBvciBjaGFuZ2luZyBpdCBpcyBhblxuICAgIC8vIGluLXBsYWNlIHByb3BlcnR5IHVwZGF0ZSByYXRoZXIgdGhhbiBhIHJlcGxhY2VtZW50IG9mIHRoZSBgJGRlZmF1bHRgXG4gICAgLy8gc3RhZ2UsIHdoaWNoIENsb3VkRm9ybWF0aW9uIGNhbm5vdCBkZWxldGUgKFRIRS0zOTMwKS5cbiAgICBjb25zdCBuZWVkc0V4cGxpY2l0U3RhZ2UgPSBzdGFnZU5hbWUgIT09IFwiJGRlZmF1bHRcIiB8fCBzdGFnZU9wdHMuYWNjZXNzTG9nZ2luZztcblxuICAgIHRoaXMuYXBpID0gbmV3IGFwaWd3djIuSHR0cEFwaSh0aGlzLCBcIkFwaVwiLCB7XG4gICAgICBhcGlOYW1lOiBkZXJpdmVkQXBpTmFtZSAmJiAhZGVyaXZlZEFwaU5hbWUuZ2VuZXJhdGVkID8gZGVyaXZlZEFwaU5hbWUubmFtZSA6IHByb3BzLmFwaU5hbWUsXG4gICAgICBjb3JzUHJlZmxpZ2h0OiBidWlsZENvcnNQcmVmbGlnaHQocHJvcHMuY29ycyksXG4gICAgICBjcmVhdGVEZWZhdWx0U3RhZ2U6ICFuZWVkc0V4cGxpY2l0U3RhZ2UsXG4gICAgICBkaXNhYmxlRXhlY3V0ZUFwaUVuZHBvaW50OiBwcm9wcy5kb21haW4/Lm11dHVhbFRsc0F1dGhlbnRpY2F0aW9uICE9PSB1bmRlZmluZWQgPyB0cnVlIDogdW5kZWZpbmVkLFxuICAgIH0pO1xuICAgIGlmIChuYW1pbmdDb250ZXh0ICYmIGxvZ2ljYWwpIHtcbiAgICAgIC8vIENvbnRyYWN0IHNlY3Rpb24gMTEuNDogZGVjbGFyZSB0aGUgcmVzb3VyY2UgY2FycnlpbmcgdGhlIGNvbXBvc2VkIG5hbWUuXG4gICAgICBuYW1pbmdDb250ZXh0LmRlY2xhcmVOYW1lKFwiYXBpX2h0dHBcIiwgbG9naWNhbCwgdGhpcy5hcGkpO1xuICAgIH1cblxuICAgIGNvbnN0IHN0YWdlID0gbmVlZHNFeHBsaWNpdFN0YWdlXG4gICAgICA/IG5ldyBhcGlnd3YyLkh0dHBTdGFnZSh0aGlzLCBcIlN0YWdlXCIsIHtcbiAgICAgICAgICBodHRwQXBpOiB0aGlzLmFwaSxcbiAgICAgICAgICBzdGFnZU5hbWUsXG4gICAgICAgICAgYXV0b0RlcGxveTogdHJ1ZSxcbiAgICAgICAgfSlcbiAgICAgIDogdGhpcy5hcGkuZGVmYXVsdFN0YWdlO1xuICAgIGlmICghc3RhZ2UpIHtcbiAgICAgIHRocm93IG5ldyBFcnJvcihcIkFwcFRoZW9yeUh0dHBBcGk6IGZhaWxlZCB0byBjcmVhdGUgQVBJIHN0YWdlXCIpO1xuICAgIH1cbiAgICB0aGlzLnN0YWdlID0gc3RhZ2U7XG4gICAgYXBwbHlTdGFnZVRocm90dGxlKHN0YWdlLCBcIkFwcFRoZW9yeUh0dHBBcGlcIiwge1xuICAgICAgcmF0ZUxpbWl0OiBzdGFnZU9wdHMudGhyb3R0bGluZ1JhdGVMaW1pdCxcbiAgICAgIGJ1cnN0TGltaXQ6IHN0YWdlT3B0cy50aHJvdHRsaW5nQnVyc3RMaW1pdCxcbiAgICB9KTtcbiAgICB0aGlzLmNvbmZpZ3VyZUFjY2Vzc0xvZ2dpbmcoc3RhZ2VPcHRzLCBzdGFnZSwgbmFtaW5nQ29udGV4dCwgbG9naWNhbCk7XG5cbiAgICAvLyBFdmVyeSByb3V0ZSBrZXkgdGhpcyBjb25zdHJ1Y3QgZW1pdHMsIGluIEFQSSBHYXRld2F5IGBNRVRIT0QgcGF0aGAgZm9ybS5cbiAgICAvLyBgcm91dGVTZXR0aW5nc2AgaXMgdmFsaWRhdGVkIGFnYWluc3QgdGhpcyBzZXQgc28gYSB0eXBvIGlzIGEgbmFtZWRcbiAgICAvLyBzeW50aGVzaXMgZXJyb3IgaW5zdGVhZCBvZiBzaWxlbnRseSBpZ25vcmVkIHN0YWdlIGNvbmZpZ3VyYXRpb24uXG4gICAgY29uc3QgZW1pdHRlZFJvdXRlS2V5cyA9IG5ldyBTZXQ8c3RyaW5nPigpO1xuXG4gICAgaWYgKHJlc29sdmVHcmVlZHlSb3V0ZXMocHJvcHMuZ3JlZWR5Um91dGVzKSkge1xuICAgICAgZW1pdHRlZFJvdXRlS2V5cy5hZGQoXCJBTlkgL1wiKTtcbiAgICAgIGVtaXR0ZWRSb3V0ZUtleXMuYWRkKFwiQU5ZIC97cHJveHkrfVwiKTtcblxuICAgICAgdGhpcy5hcGkuYWRkUm91dGVzKHtcbiAgICAgICAgcGF0aDogXCIvXCIsXG4gICAgICAgIG1ldGhvZHM6IFthcGlnd3YyLkh0dHBNZXRob2QuQU5ZXSxcbiAgICAgICAgaW50ZWdyYXRpb246IG5ldyBhcGlnd3YySW50ZWdyYXRpb25zLkh0dHBMYW1iZGFJbnRlZ3JhdGlvbihcIlJvb3RcIiwgcHJvcHMuaGFuZGxlciwge1xuICAgICAgICAgIHBheWxvYWRGb3JtYXRWZXJzaW9uOiBhcGlnd3YyLlBheWxvYWRGb3JtYXRWZXJzaW9uLlZFUlNJT05fMl8wLFxuICAgICAgICAgIHNjb3BlUGVybWlzc2lvblRvUm91dGU6IHByb3BzLnNjb3BlUGVybWlzc2lvblRvUm91dGUgPz8gdHJ1ZSxcbiAgICAgICAgfSksXG4gICAgICB9KTtcblxuICAgICAgdGhpcy5hcGkuYWRkUm91dGVzKHtcbiAgICAgICAgcGF0aDogXCIve3Byb3h5K31cIixcbiAgICAgICAgbWV0aG9kczogW2FwaWd3djIuSHR0cE1ldGhvZC5BTlldLFxuICAgICAgICBpbnRlZ3JhdGlvbjogbmV3IGFwaWd3djJJbnRlZ3JhdGlvbnMuSHR0cExhbWJkYUludGVncmF0aW9uKFwiUHJveHlcIiwgcHJvcHMuaGFuZGxlciwge1xuICAgICAgICAgIHBheWxvYWRGb3JtYXRWZXJzaW9uOiBhcGlnd3YyLlBheWxvYWRGb3JtYXRWZXJzaW9uLlZFUlNJT05fMl8wLFxuICAgICAgICAgIHNjb3BlUGVybWlzc2lvblRvUm91dGU6IHByb3BzLnNjb3BlUGVybWlzc2lvblRvUm91dGUgPz8gdHJ1ZSxcbiAgICAgICAgfSksXG4gICAgICB9KTtcbiAgICB9XG5cbiAgICBjb25zdCBleHBsaWNpdFJvdXRlcyA9IHByb3BzLnJvdXRlcyA/PyBbXTtcbiAgICBpZiAoZXhwbGljaXRSb3V0ZXMubGVuZ3RoID4gMCkge1xuICAgICAgdGhpcy5hZGRFeHBsaWNpdFJvdXRlcyhleHBsaWNpdFJvdXRlcywgcHJvcHMuaGFuZGxlciwgcHJvcHMuc2NvcGVQZXJtaXNzaW9uVG9Sb3V0ZSA/PyB0cnVlLCBlbWl0dGVkUm91dGVLZXlzKTtcbiAgICB9XG4gICAgaWYgKHByb3BzLnJvdXRlU2V0dGluZ3MgIT09IHVuZGVmaW5lZCkge1xuICAgICAgY29uZmlndXJlUm91dGVTZXR0aW5ncyhzdGFnZSwgcHJvcHMucm91dGVTZXR0aW5ncywgZW1pdHRlZFJvdXRlS2V5cyk7XG4gICAgfVxuXG4gICAgaWYgKHByb3BzLmRvbWFpbikge1xuICAgICAgdGhpcy5jb25maWd1cmVEb21haW4ocHJvcHMuZG9tYWluLCBwcm9wcy5uYW1pbmdDb250ZXh0KTtcbiAgICB9XG4gIH1cblxuICBwcml2YXRlIGFkZEV4cGxpY2l0Um91dGVzKFxuICAgIHJvdXRlczogQXBwVGhlb3J5SHR0cEFwaVJvdXRlT3B0aW9uc1tdLFxuICAgIHJvdXRlSGFuZGxlcjogbGFtYmRhLklGdW5jdGlvbixcbiAgICBzY29wZVBlcm1pc3Npb25Ub1JvdXRlOiBib29sZWFuLFxuICAgIGVtaXR0ZWRSb3V0ZUtleXM6IFNldDxzdHJpbmc+LFxuICApOiB2b2lkIHtcbiAgICBjb25zdCBpbnRlZ3JhdGlvbiA9IG5ldyBhcGlnd3YySW50ZWdyYXRpb25zLkh0dHBMYW1iZGFJbnRlZ3JhdGlvbihcIkV4cGxpY2l0XCIsIHJvdXRlSGFuZGxlciwge1xuICAgICAgcGF5bG9hZEZvcm1hdFZlcnNpb246IGFwaWd3djIuUGF5bG9hZEZvcm1hdFZlcnNpb24uVkVSU0lPTl8yXzAsXG4gICAgICBzY29wZVBlcm1pc3Npb25Ub1JvdXRlLFxuICAgIH0pO1xuICAgIGNvbnN0IHNlZW4gPSBuZXcgU2V0PHN0cmluZz4oKTtcbiAgICBmb3IgKGNvbnN0IHJvdXRlIG9mIHJvdXRlcykge1xuICAgICAgY29uc3Qgcm91dGVQYXRoID0gbm9ybWFsaXplRXhwbGljaXRSb3V0ZVBhdGgocm91dGUucGF0aCk7XG4gICAgICBjb25zdCBjb25maWd1cmVkTWV0aG9kcyA9IHJvdXRlLm1ldGhvZHMgPz8gW107XG4gICAgICBpZiAoY29uZmlndXJlZE1ldGhvZHMubGVuZ3RoID09PSAwKSB7XG4gICAgICAgIHRocm93IG5ldyBFcnJvcihcbiAgICAgICAgICBgQXBwVGhlb3J5SHR0cEFwaTogcm91dGVzIGVudHJ5IGZvciAke0pTT04uc3RyaW5naWZ5KHJvdXRlUGF0aCl9IHJlcXVpcmVzIGF0IGxlYXN0IG9uZSBtZXRob2RgLFxuICAgICAgICApO1xuICAgICAgfVxuICAgICAgZm9yIChjb25zdCByYXdNZXRob2Qgb2YgY29uZmlndXJlZE1ldGhvZHMpIHtcbiAgICAgICAgY29uc3QgbWV0aG9kID0gU3RyaW5nKHJhd01ldGhvZCkudHJpbSgpLnRvVXBwZXJDYXNlKCk7XG4gICAgICAgIGlmICghRVhQTElDSVRfUk9VVEVfTUVUSE9EUy5oYXMobWV0aG9kKSkge1xuICAgICAgICAgIHRocm93IG5ldyBFcnJvcihcbiAgICAgICAgICAgIGBBcHBUaGVvcnlIdHRwQXBpOiByb3V0ZXMgbWV0aG9kIG11c3QgYmUgb25lIG9mICR7Wy4uLkVYUExJQ0lUX1JPVVRFX01FVEhPRFNdLmpvaW4oXCIsIFwiKX0gKGdvdCAke0pTT04uc3RyaW5naWZ5KHJhd01ldGhvZCl9KWAsXG4gICAgICAgICAgKTtcbiAgICAgICAgfVxuICAgICAgICBjb25zdCByb3V0ZUlkID0gc2VtYW50aWNSb3V0ZUNvbnN0cnVjdElkKG1ldGhvZCwgcm91dGVQYXRoKTtcbiAgICAgICAgaWYgKHNlZW4uaGFzKHJvdXRlSWQpKSB7XG4gICAgICAgICAgdGhyb3cgbmV3IEVycm9yKFxuICAgICAgICAgICAgYEFwcFRoZW9yeUh0dHBBcGk6IHJvdXRlcyBjb250YWlucyB0aGUgZHVwbGljYXRlIHJvdXRlICR7bWV0aG9kfSAke3JvdXRlUGF0aH1gLFxuICAgICAgICAgICk7XG4gICAgICAgIH1cbiAgICAgICAgc2Vlbi5hZGQocm91dGVJZCk7XG4gICAgICAgIGNvbnN0IHJvdXRlS2V5ID0gYCR7bWV0aG9kfSAke3JvdXRlUGF0aH1gO1xuICAgICAgICBlbWl0dGVkUm91dGVLZXlzLmFkZChyb3V0ZUtleSk7XG4gICAgICAgIG5ldyBhcGlnd3YyLkh0dHBSb3V0ZSh0aGlzLCByb3V0ZUlkLCB7XG4gICAgICAgICAgaHR0cEFwaTogdGhpcy5hcGksXG4gICAgICAgICAgcm91dGVLZXk6IGFwaWd3djIuSHR0cFJvdXRlS2V5LndpdGgocm91dGVQYXRoLCBtZXRob2QgYXMgYXBpZ3d2Mi5IdHRwTWV0aG9kKSxcbiAgICAgICAgICBpbnRlZ3JhdGlvbixcbiAgICAgICAgICBhdXRob3JpemVyOiBleHBsaWNpdFJvdXRlQXV0aG9yaXplcihyb3V0ZSwgcm91dGVLZXkpLFxuICAgICAgICB9KTtcbiAgICAgIH1cbiAgICB9XG4gIH1cblxuICBwcml2YXRlIGNvbmZpZ3VyZUFjY2Vzc0xvZ2dpbmcoXG4gICAgc3RhZ2VPcHRzOiBBcHBUaGVvcnlIdHRwQXBpU3RhZ2VPcHRpb25zLFxuICAgIHN0YWdlOiBhcGlnd3YyLklTdGFnZSxcbiAgICBuYW1pbmdDb250ZXh0PzogQXBwVGhlb3J5TmFtaW5nQ29udGV4dCxcbiAgICBsb2dpY2FsPzogc3RyaW5nLFxuICApOiB2b2lkIHtcbiAgICBpZiAoIXN0YWdlT3B0cy5hY2Nlc3NMb2dnaW5nKSB7XG4gICAgICByZXR1cm47XG4gICAgfVxuXG4gICAgY29uc3Qgc3RhbmRhcmQgPSBuYW1pbmdDb250ZXh0Py5zdGFuZGFyZExvZ2dpbmcgPT09IHRydWU7XG4gICAgaWYgKHN0YW5kYXJkICYmICFsb2dpY2FsKSB7XG4gICAgICB0aHJvdyBuZXcgRXJyb3IoXCJBcHBUaGVvcnlIdHRwQXBpIHN0YW5kYXJkIGxvZ2dpbmcgcmVxdWlyZXMgYSBsb2dpY2FsIG5hbWVcIik7XG4gICAgfVxuICAgIGxldCBsb2dHcm91cDogbG9ncy5JTG9nR3JvdXA7XG4gICAgaWYgKHN0YWdlT3B0cy5hY2Nlc3NMb2dnaW5nID09PSB0cnVlKSB7XG4gICAgICAvLyBUaGUgY29uc3RydWN0LWNyZWF0ZWQgYWNjZXNzLWxvZyBncm91cCBpcyBhIGxvZ2dpbmcgcmVzb3VyY2U6IHVuZGVyIHRoZVxuICAgICAgLy8gc3RhbmRhcmQgcHJvZmlsZSBpdCB0YWtlcyB0aGUgY29udHJhY3QgbG9nLXNvdXJjZSBuYW1lLCBhbmQgdW5kZXIgdGhlXG4gICAgICAvLyBsZWdhY3kgcHJvZmlsZSBpdCBrZWVwcyB0b2RheSdzIENsb3VkRm9ybWF0aW9uLWdlbmVyYXRlZCBuYW1lIGFuZFxuICAgICAgLy8gY29uc3VtZXMgbm8gbmFtaW5nIGVudHJ5IChyMywgQURWLTEzMTItMSkuXG4gICAgICBsb2dHcm91cCA9IHN0YW5kYXJkICYmIGxvZ2ljYWxcbiAgICAgICAgPyBuZXcgbG9ncy5Mb2dHcm91cCh0aGlzLCBcIkFjY2Vzc0xvZ3NcIiwge1xuICAgICAgICAgICAgbG9nR3JvdXBOYW1lOiBuYW1pbmdDb250ZXh0IS5sb2dHcm91cE5hbWUoYGxvZ3MvYWNjZXNzL2FwaS8ke2xvZ2ljYWx9YCksXG4gICAgICAgICAgICByZXRlbnRpb246IHJldGVudGlvbkZvcihuYW1pbmdDb250ZXh0IS5yZXRlbnRpb25EYXlzKSxcbiAgICAgICAgICB9KVxuICAgICAgICA6IG5ldyBsb2dzLkxvZ0dyb3VwKHRoaXMsIFwiQWNjZXNzTG9nc1wiLCB7XG4gICAgICAgICAgICByZXRlbnRpb246IHN0YWdlT3B0cy5hY2Nlc3NMb2dSZXRlbnRpb24gPz8gbG9ncy5SZXRlbnRpb25EYXlzLk9ORV9NT05USCxcbiAgICAgICAgICB9KTtcbiAgICAgIGlmIChzdGFuZGFyZCAmJiBsb2dpY2FsICYmIG5hbWluZ0NvbnRleHQpIHtcbiAgICAgICAgLy8gQ29udHJhY3Qgc2VjdGlvbiAxMS40OiBkZWNsYXJlIHRoZSByZXNvdXJjZSBjYXJyeWluZyB0aGUgbG9nLXNvdXJjZSBuYW1lLlxuICAgICAgICBuYW1pbmdDb250ZXh0LmRlY2xhcmVOYW1lKFwibG9nX2dyb3VwXCIsIGBsb2dzL2FjY2Vzcy9hcGkvJHtsb2dpY2FsfWAsIGxvZ0dyb3VwKTtcbiAgICAgIH1cbiAgICB9IGVsc2Uge1xuICAgICAgbG9nR3JvdXAgPSBzdGFnZU9wdHMuYWNjZXNzTG9nZ2luZztcbiAgICB9XG4gICAgKHRoaXMgYXMgeyBhY2Nlc3NMb2dHcm91cD86IGxvZ3MuSUxvZ0dyb3VwIH0pLmFjY2Vzc0xvZ0dyb3VwID0gbG9nR3JvdXA7XG5cbiAgICBjb25zdCBjZm5TdGFnZSA9IHN0YWdlLm5vZGUuZGVmYXVsdENoaWxkIGFzIGFwaWd3djIuQ2ZuU3RhZ2U7XG4gICAgY2ZuU3RhZ2UuYWNjZXNzTG9nU2V0dGluZ3MgPSB7XG4gICAgICBkZXN0aW5hdGlvbkFybjogbG9nR3JvdXAubG9nR3JvdXBBcm4sXG4gICAgICBmb3JtYXQ6IHN0YWdlT3B0cy5hY2Nlc3NMb2dGb3JtYXQgPz8gKHN0YW5kYXJkID8gaHR0cEFwaUFjY2Vzc0xvZ0Zvcm1hdCgpIDogZGVmYXVsdEFjY2Vzc0xvZ0Zvcm1hdCgpKSxcbiAgICB9O1xuICB9XG5cbiAgcHJpdmF0ZSBjb25maWd1cmVEb21haW4ob3B0aW9uczogQXBwVGhlb3J5SHR0cEFwaURvbWFpbk9wdGlvbnMsIG5hbWluZ0NvbnRleHQ/OiBBcHBUaGVvcnlOYW1pbmdDb250ZXh0KTogdm9pZCB7XG4gICAgY29uc3QgY2VydGlmaWNhdGUgPSBvcHRpb25zLmNlcnRpZmljYXRlID8/IChvcHRpb25zLmNlcnRpZmljYXRlQXJuXG4gICAgICA/IGFjbS5DZXJ0aWZpY2F0ZS5mcm9tQ2VydGlmaWNhdGVBcm4odGhpcywgXCJJbXBvcnRlZENlcnRpZmljYXRlXCIsIG9wdGlvbnMuY2VydGlmaWNhdGVBcm4pXG4gICAgICA6IHVuZGVmaW5lZCk7XG4gICAgaWYgKCFjZXJ0aWZpY2F0ZSkge1xuICAgICAgdGhyb3cgbmV3IEVycm9yKFwiQXBwVGhlb3J5SHR0cEFwaSBkb21haW4gcmVxdWlyZXMgZWl0aGVyIGNlcnRpZmljYXRlIG9yIGNlcnRpZmljYXRlQXJuXCIpO1xuICAgIH1cblxuICAgIGNvbnN0IGRvbWFpbiA9IG5ldyBBcHBUaGVvcnlBcGlEb21haW4odGhpcywgXCJEb21haW5cIiwge1xuICAgICAgZG9tYWluTmFtZTogb3B0aW9ucy5kb21haW5OYW1lLFxuICAgICAgY2VydGlmaWNhdGUsXG4gICAgICBodHRwQXBpOiB0aGlzLmFwaSxcbiAgICAgIHN0YWdlOiBvcHRpb25zLnN0YWdlID8/IHRoaXMuc3RhZ2UsXG4gICAgICBob3N0ZWRab25lOiBvcHRpb25zLmhvc3RlZFpvbmUsXG4gICAgICBhcGlNYXBwaW5nS2V5OiBvcHRpb25zLmFwaU1hcHBpbmdLZXksXG4gICAgICBjcmVhdGVDbmFtZTogb3B0aW9ucy5jcmVhdGVDbmFtZSxcbiAgICAgIHJlY29yZFR0bDogb3B0aW9ucy5yZWNvcmRUdGwsXG4gICAgICBtdXR1YWxUbHNBdXRoZW50aWNhdGlvbjogb3B0aW9ucy5tdXR1YWxUbHNBdXRoZW50aWNhdGlvbixcbiAgICAgIHNlY3VyaXR5UG9saWN5OiBvcHRpb25zLnNlY3VyaXR5UG9saWN5LFxuICAgICAgbmFtaW5nQ29udGV4dCxcbiAgICB9KTtcbiAgICAodGhpcyBhcyB7IGRvbWFpbj86IEFwcFRoZW9yeUFwaURvbWFpbiB9KS5kb21haW4gPSBkb21haW47XG4gIH1cbn1cblxuY29uc3QgRVhQTElDSVRfUk9VVEVfTUVUSE9EUyA9IG5ldyBTZXQoW1xuICBcIkFOWVwiLFxuICBcIkRFTEVURVwiLFxuICBcIkdFVFwiLFxuICBcIkhFQURcIixcbiAgXCJPUFRJT05TXCIsXG4gIFwiUEFUQ0hcIixcbiAgXCJQT1NUXCIsXG4gIFwiUFVUXCIsXG5dKTtcblxuZnVuY3Rpb24gbm9ybWFsaXplRXhwbGljaXRSb3V0ZVBhdGgodmFsdWU6IHN0cmluZyk6IHN0cmluZyB7XG4gIGNvbnN0IHJvdXRlUGF0aCA9IFN0cmluZyh2YWx1ZSA/PyBcIlwiKS50cmltKCk7XG4gIGlmIChyb3V0ZVBhdGggPT09IFwiXCIgfHwgIXJvdXRlUGF0aC5zdGFydHNXaXRoKFwiL1wiKSB8fCAocm91dGVQYXRoLmxlbmd0aCA+IDEgJiYgcm91dGVQYXRoLmVuZHNXaXRoKFwiL1wiKSkpIHtcbiAgICB0aHJvdyBuZXcgRXJyb3IoXG4gICAgICBgQXBwVGhlb3J5SHR0cEFwaTogcm91dGVzIHBhdGggbXVzdCBiZSBhbiBhYnNvbHV0ZSBwYXRoIHdpdGggbm8gdHJhaWxpbmcgc2xhc2ggKGdvdCAke0pTT04uc3RyaW5naWZ5KHZhbHVlKX0pYCxcbiAgICApO1xuICB9XG4gIGZvciAoY29uc3Qgc2VnbWVudCBvZiByb3V0ZVBhdGguc2xpY2UoMSkuc3BsaXQoXCIvXCIpKSB7XG4gICAgaWYgKHNlZ21lbnQgPT09IFwiXCIgfHwgc2VnbWVudCA9PT0gXCIuXCIgfHwgc2VnbWVudCA9PT0gXCIuLlwiKSB7XG4gICAgICB0aHJvdyBuZXcgRXJyb3IoXG4gICAgICAgIGBBcHBUaGVvcnlIdHRwQXBpOiByb3V0ZXMgcGF0aCBtdXN0IG5vdCBjb250YWluIGVtcHR5IG9yIGRvdCBzZWdtZW50cyAoZ290ICR7SlNPTi5zdHJpbmdpZnkodmFsdWUpfSlgLFxuICAgICAgKTtcbiAgICB9XG4gIH1cbiAgcmV0dXJuIHJvdXRlUGF0aDtcbn1cblxuLyoqXG4gKiBSZXNvbHZlIHRoZSBncmVlZHktcm91dGUgcG9zdHVyZS4gYHVuZGVmaW5lZGAga2VlcHMgdG9kYXkncyBlbWlzc2lvblxuICogKGJ5dGUtaWRlbnRpY2FsKSwgd2hpbGUgYSB2YWx1ZSB0aGF0IGlzIG5vdCBhIGJvb2xlYW4gZmFpbHMgc3ludGhlc2lzIGluc3RlYWRcbiAqIG9mIGJlaW5nIHJlYWQgZm9yIHRydXRoaW5lc3Mg4oCUIGEgc3RyaW5nIGBcImZhbHNlXCJgIHdvdWxkIG90aGVyd2lzZSBlbWl0IHRoZVxuICogZ3JlZWR5IHJvdXRlcyB0aGUgY2FsbGVyIG1lYW50IHRvIHJlbW92ZS5cbiAqL1xuZnVuY3Rpb24gcmVzb2x2ZUdyZWVkeVJvdXRlcyh2YWx1ZT86IGJvb2xlYW4pOiBib29sZWFuIHtcbiAgaWYgKHZhbHVlID09PSB1bmRlZmluZWQpIHtcbiAgICByZXR1cm4gdHJ1ZTtcbiAgfVxuICBpZiAodHlwZW9mIHZhbHVlICE9PSBcImJvb2xlYW5cIikge1xuICAgIHRocm93IG5ldyBFcnJvcihgQXBwVGhlb3J5SHR0cEFwaTogZ3JlZWR5Um91dGVzIG11c3QgYmUgYSBib29sZWFuIChnb3QgJHtKU09OLnN0cmluZ2lmeSh2YWx1ZSl9KWApO1xuICB9XG4gIHJldHVybiB2YWx1ZTtcbn1cblxuLyoqXG4gKiBSZXNvbHZlIG9uZSBleHBsaWNpdCByb3V0ZSdzIGdhdGV3YXkgYXV0aG9yaXplci5cbiAqXG4gKiBUaGUgcG9zdHVyZSBpcyB2YWxpZGF0ZWQgYWdhaW5zdCB0aGUgZXhhY3QgZW51bSBmaXJzdCwgc28gZXZlcnkgbm9uLWVudW1cbiAqIHNwZWxsaW5nIGtlZXBzIGZhaWxpbmcgc3ludGhlc2lzIHJhdGhlciB0aGFuIGJlaW5nIHJlYWQgZm9yIHRydXRoaW5lc3MuIEFcbiAqIHN1cHBsaWVkIGBjdXN0b21BdXRob3JpemVyYCBvbiBhIHJvdXRlIHRoYXQgaXMgbm90IGBDVVNUT01gIGZhaWxzIHN5bnRoZXNpc1xuICogdG9vOiBzaWxlbnRseSBpZ25vcmluZyBhbiBhdXRob3JpemVyIHRoZSBjYWxsZXIgd2lyZWQgaW4gaXMgZXhhY3RseSB0aGVcbiAqIGZhaWx1cmUgbW9kZSB0aGlzIGNvbnN0cnVjdCByZWZ1c2VzLlxuICovXG5mdW5jdGlvbiBleHBsaWNpdFJvdXRlQXV0aG9yaXplcihcbiAgcm91dGU6IEFwcFRoZW9yeUh0dHBBcGlSb3V0ZU9wdGlvbnMsXG4gIHJvdXRlS2V5OiBzdHJpbmcsXG4pOiBhcGlnd3YyLklIdHRwUm91dGVBdXRob3JpemVyIHtcbiAgY29uc3QgcG9zdHVyZSA9IHJvdXRlLmF1dGhvcml6ZXI7XG4gIGNvbnN0IGN1c3RvbUF1dGhvcml6ZXIgPSByb3V0ZS5jdXN0b21BdXRob3JpemVyO1xuICBpZiAoXG4gICAgcG9zdHVyZSAhPT0gdW5kZWZpbmVkICYmXG4gICAgcG9zdHVyZSAhPT0gQXBwVGhlb3J5SHR0cEFwaVJvdXRlQXV0aG9yaXplci5JQU0gJiZcbiAgICBwb3N0dXJlICE9PSBBcHBUaGVvcnlIdHRwQXBpUm91dGVBdXRob3JpemVyLk5PTkUgJiZcbiAgICBwb3N0dXJlICE9PSBBcHBUaGVvcnlIdHRwQXBpUm91dGVBdXRob3JpemVyLkNVU1RPTVxuICApIHtcbiAgICB0aHJvdyBuZXcgRXJyb3IoXG4gICAgICBgQXBwVGhlb3J5SHR0cEFwaTogcm91dGVzIGF1dGhvcml6ZXIgbXVzdCBiZSBBcHBUaGVvcnlIdHRwQXBpUm91dGVBdXRob3JpemVyLklBTSwgLk5PTkUgb3IgLkNVU1RPTSAoZ290ICR7SlNPTi5zdHJpbmdpZnkocG9zdHVyZSl9KWAsXG4gICAgKTtcbiAgfVxuICBpZiAocG9zdHVyZSAhPT0gQXBwVGhlb3J5SHR0cEFwaVJvdXRlQXV0aG9yaXplci5DVVNUT00pIHtcbiAgICBpZiAoY3VzdG9tQXV0aG9yaXplciAhPT0gdW5kZWZpbmVkKSB7XG4gICAgICB0aHJvdyBuZXcgRXJyb3IoXG4gICAgICAgIGBBcHBUaGVvcnlIdHRwQXBpOiByb3V0ZXMgZW50cnkgJHtKU09OLnN0cmluZ2lmeShyb3V0ZUtleSl9IHN1cHBsaWVzIGN1c3RvbUF1dGhvcml6ZXIgYnV0IGl0cyBhdXRob3JpemVyIGlzICR7ZGVzY3JpYmVBdXRob3JpemVyUG9zdHVyZShwb3N0dXJlKX07IHJlbW92ZSBjdXN0b21BdXRob3JpemVyIG9yIHNldCBhdXRob3JpemVyIHRvIEFwcFRoZW9yeUh0dHBBcGlSb3V0ZUF1dGhvcml6ZXIuQ1VTVE9NYCxcbiAgICAgICk7XG4gICAgfVxuICAgIHJldHVybiBwb3N0dXJlID09PSBBcHBUaGVvcnlIdHRwQXBpUm91dGVBdXRob3JpemVyLklBTVxuICAgICAgPyBuZXcgYXBpZ3d2MkF1dGhvcml6ZXJzLkh0dHBJYW1BdXRob3JpemVyKClcbiAgICAgIDogbmV3IGFwaWd3djIuSHR0cE5vbmVBdXRob3JpemVyKCk7XG4gIH1cbiAgaWYgKGN1c3RvbUF1dGhvcml6ZXIgPT09IHVuZGVmaW5lZCB8fCBjdXN0b21BdXRob3JpemVyID09PSBudWxsKSB7XG4gICAgdGhyb3cgbmV3IEVycm9yKFxuICAgICAgYEFwcFRoZW9yeUh0dHBBcGk6IHJvdXRlcyBlbnRyeSAke0pTT04uc3RyaW5naWZ5KHJvdXRlS2V5KX0gc2V0cyBhdXRob3JpemVyIEFwcFRoZW9yeUh0dHBBcGlSb3V0ZUF1dGhvcml6ZXIuQ1VTVE9NIGJ1dCBoYXMgbm8gY3VzdG9tQXV0aG9yaXplcjsgc3VwcGx5IGFuIGF3cy1hcGlnYXRld2F5djIgSUh0dHBSb3V0ZUF1dGhvcml6ZXIgKGZvciBleGFtcGxlIGEgSHR0cExhbWJkYUF1dGhvcml6ZXIpYCxcbiAgICApO1xuICB9XG4gIGlmICh0eXBlb2YgKGN1c3RvbUF1dGhvcml6ZXIgYXMgeyBiaW5kPzogdW5rbm93biB9KS5iaW5kICE9PSBcImZ1bmN0aW9uXCIpIHtcbiAgICB0aHJvdyBuZXcgRXJyb3IoXG4gICAgICBgQXBwVGhlb3J5SHR0cEFwaTogcm91dGVzIGVudHJ5ICR7SlNPTi5zdHJpbmdpZnkocm91dGVLZXkpfSBjdXN0b21BdXRob3JpemVyIG11c3QgYmUgYW4gYXdzLWFwaWdhdGV3YXl2MiBJSHR0cFJvdXRlQXV0aG9yaXplciAoZ290ICR7ZGVzY3JpYmVWYWx1ZShjdXN0b21BdXRob3JpemVyKX0pOyBwYXNzIHRoZSBhdXRob3JpemVyIHJlZmVyZW5jZSwgbm90IHRoZSBhdXRob3JpemVyIExhbWJkYSBmdW5jdGlvbiBvciBhIENmbkF1dGhvcml6ZXJgLFxuICAgICk7XG4gIH1cbiAgcmV0dXJuIGN1c3RvbUF1dGhvcml6ZXI7XG59XG5cbmZ1bmN0aW9uIGRlc2NyaWJlQXV0aG9yaXplclBvc3R1cmUocG9zdHVyZT86IEFwcFRoZW9yeUh0dHBBcGlSb3V0ZUF1dGhvcml6ZXIpOiBzdHJpbmcge1xuICBzd2l0Y2ggKHBvc3R1cmUpIHtcbiAgICBjYXNlIHVuZGVmaW5lZDpcbiAgICAgIHJldHVybiBcIm9taXR0ZWQgKEFwcFRoZW9yeUh0dHBBcGlSb3V0ZUF1dGhvcml6ZXIuTk9ORSlcIjtcbiAgICBjYXNlIEFwcFRoZW9yeUh0dHBBcGlSb3V0ZUF1dGhvcml6ZXIuSUFNOlxuICAgICAgcmV0dXJuIFwiQXBwVGhlb3J5SHR0cEFwaVJvdXRlQXV0aG9yaXplci5JQU1cIjtcbiAgICBkZWZhdWx0OlxuICAgICAgcmV0dXJuIFwiQXBwVGhlb3J5SHR0cEFwaVJvdXRlQXV0aG9yaXplci5OT05FXCI7XG4gIH1cbn1cblxuLyoqXG4gKiBOYW1lIGEgdmFsdWUgZm9yIGFuIGVycm9yIG1lc3NhZ2Ugd2l0aG91dCBzdHJpbmdpZnlpbmcgYSBjb25zdHJ1Y3QgZ3JhcGgsXG4gKiB3aGVyZSBgSlNPTi5zdHJpbmdpZnlgIHdvdWxkIHdhbGsgYSBjeWNsaWMgcGFyZW50IGNoYWluIOKAlCBhbmQgd2l0aG91dFxuICogcmVwb3J0aW5nIGEgY29uc3RydWN0J3MgbWluaWZpZWQgcnVudGltZSBjbGFzcyBuYW1lLCB3aGljaCBpcyBhblxuICogaW1wbGVtZW50YXRpb24gZGV0YWlsIG9mIHRoZSBDREsgYnVuZGxlLlxuICovXG5mdW5jdGlvbiBkZXNjcmliZVZhbHVlKHZhbHVlOiB1bmtub3duKTogc3RyaW5nIHtcbiAgaWYgKHZhbHVlID09PSBudWxsKSB7XG4gICAgcmV0dXJuIFwibnVsbFwiO1xuICB9XG4gIGlmIChDb25zdHJ1Y3QuaXNDb25zdHJ1Y3QodmFsdWUpKSB7XG4gICAgcmV0dXJuIFwiYSBjb25zdHJ1Y3RcIjtcbiAgfVxuICBpZiAodHlwZW9mIHZhbHVlID09PSBcImZ1bmN0aW9uXCIpIHtcbiAgICByZXR1cm4gXCJhIGZ1bmN0aW9uXCI7XG4gIH1cbiAgcmV0dXJuIHR5cGVvZiB2YWx1ZTtcbn1cblxuZnVuY3Rpb24gY29uZmlndXJlUm91dGVTZXR0aW5ncyhcbiAgc3RhZ2U6IGFwaWd3djIuSVN0YWdlLFxuICBzZXR0aW5nczogeyBbcm91dGVLZXk6IHN0cmluZ106IEFwcFRoZW9yeUh0dHBBcGlSb3V0ZVRocm90dGxpbmcgfSxcbiAgZW1pdHRlZFJvdXRlS2V5czogU2V0PHN0cmluZz4sXG4pOiB2b2lkIHtcbiAgY29uc3QgY2ZuU3RhZ2UgPSBzdGFnZS5ub2RlLmRlZmF1bHRDaGlsZCBhcyBhcGlnd3YyLkNmblN0YWdlO1xuICBjb25zdCBtYXBwZWQ6IHsgW3JvdXRlS2V5OiBzdHJpbmddOiB7IFtwcm9wZXJ0eTogc3RyaW5nXTogbnVtYmVyIH0gfSA9IHt9O1xuICBjb25zdCBlbWl0dGVkS2V5cyA9IFsuLi5lbWl0dGVkUm91dGVLZXlzXS5zb3J0KCkubWFwKChrZXkpID0+IEpTT04uc3RyaW5naWZ5KGtleSkpLmpvaW4oXCIsIFwiKTtcbiAgZm9yIChjb25zdCBbcm91dGVLZXksIHZhbHVlXSBvZiBPYmplY3QuZW50cmllcyhzZXR0aW5ncykpIHtcbiAgICBpZiAoIWVtaXR0ZWRSb3V0ZUtleXMuaGFzKHJvdXRlS2V5KSkge1xuICAgICAgdGhyb3cgbmV3IEVycm9yKFxuICAgICAgICBgQXBwVGhlb3J5SHR0cEFwaTogcm91dGVTZXR0aW5nc1ske0pTT04uc3RyaW5naWZ5KHJvdXRlS2V5KX1dIGRvZXMgbm90IG1hdGNoIGFueSByb3V0ZSB0aGlzIGNvbnN0cnVjdCBlbWl0cyAoZW1pdHRlZDogJHtlbWl0dGVkS2V5cyA9PT0gXCJcIiA/IFwibm9uZVwiIDogZW1pdHRlZEtleXN9KWAsXG4gICAgICApO1xuICAgIH1cbiAgICBjb25zdCByYXRlTGltaXQgPSB2YWx1ZS5yYXRlTGltaXQ7XG4gICAgY29uc3QgYnVyc3RMaW1pdCA9IHZhbHVlLmJ1cnN0TGltaXQ7XG4gICAgaWYgKHJhdGVMaW1pdCA9PT0gdW5kZWZpbmVkICYmIGJ1cnN0TGltaXQgPT09IHVuZGVmaW5lZCkge1xuICAgICAgdGhyb3cgbmV3IEVycm9yKFxuICAgICAgICBgQXBwVGhlb3J5SHR0cEFwaTogcm91dGVTZXR0aW5nc1ske0pTT04uc3RyaW5naWZ5KHJvdXRlS2V5KX1dIHJlcXVpcmVzIHJhdGVMaW1pdCBvciBidXJzdExpbWl0YCxcbiAgICAgICk7XG4gICAgfVxuICAgIGlmIChyYXRlTGltaXQgIT09IHVuZGVmaW5lZCAmJiAoIU51bWJlci5pc0Zpbml0ZShyYXRlTGltaXQpIHx8IHJhdGVMaW1pdCA8PSAwKSkge1xuICAgICAgdGhyb3cgbmV3IEVycm9yKFxuICAgICAgICBgQXBwVGhlb3J5SHR0cEFwaTogcm91dGVTZXR0aW5nc1ske0pTT04uc3RyaW5naWZ5KHJvdXRlS2V5KX1dLnJhdGVMaW1pdCBtdXN0IGJlIGEgcG9zaXRpdmUgZmluaXRlIG51bWJlcmAsXG4gICAgICApO1xuICAgIH1cbiAgICBpZiAoYnVyc3RMaW1pdCAhPT0gdW5kZWZpbmVkICYmICghTnVtYmVyLmlzRmluaXRlKGJ1cnN0TGltaXQpIHx8IGJ1cnN0TGltaXQgPD0gMCkpIHtcbiAgICAgIHRocm93IG5ldyBFcnJvcihcbiAgICAgICAgYEFwcFRoZW9yeUh0dHBBcGk6IHJvdXRlU2V0dGluZ3NbJHtKU09OLnN0cmluZ2lmeShyb3V0ZUtleSl9XS5idXJzdExpbWl0IG11c3QgYmUgYSBwb3NpdGl2ZSBmaW5pdGUgbnVtYmVyYCxcbiAgICAgICk7XG4gICAgfVxuICAgIGNvbnN0IGVudHJ5OiB7IFtwcm9wZXJ0eTogc3RyaW5nXTogbnVtYmVyIH0gPSB7fTtcbiAgICBpZiAocmF0ZUxpbWl0ICE9PSB1bmRlZmluZWQpIGVudHJ5W1wiVGhyb3R0bGluZ1JhdGVMaW1pdFwiXSA9IHJhdGVMaW1pdDtcbiAgICBpZiAoYnVyc3RMaW1pdCAhPT0gdW5kZWZpbmVkKSBlbnRyeVtcIlRocm90dGxpbmdCdXJzdExpbWl0XCJdID0gYnVyc3RMaW1pdDtcbiAgICBtYXBwZWRbcm91dGVLZXldID0gZW50cnk7XG4gIH1cbiAgY2ZuU3RhZ2Uucm91dGVTZXR0aW5ncyA9IG1hcHBlZDtcbn1cblxuZnVuY3Rpb24gZGVmYXVsdEFjY2Vzc0xvZ0Zvcm1hdCgpOiBzdHJpbmcge1xuICByZXR1cm4gSlNPTi5zdHJpbmdpZnkoe1xuICAgIHJlcXVlc3RJZDogXCIkY29udGV4dC5yZXF1ZXN0SWRcIixcbiAgICBpcDogXCIkY29udGV4dC5pZGVudGl0eS5zb3VyY2VJcFwiLFxuICAgIHJlcXVlc3RUaW1lOiBcIiRjb250ZXh0LnJlcXVlc3RUaW1lXCIsXG4gICAgaHR0cE1ldGhvZDogXCIkY29udGV4dC5odHRwTWV0aG9kXCIsXG4gICAgcm91dGVLZXk6IFwiJGNvbnRleHQucm91dGVLZXlcIixcbiAgICBzdGF0dXM6IFwiJGNvbnRleHQuc3RhdHVzXCIsXG4gICAgcHJvdG9jb2w6IFwiJGNvbnRleHQucHJvdG9jb2xcIixcbiAgICByZXNwb25zZUxlbmd0aDogXCIkY29udGV4dC5yZXNwb25zZUxlbmd0aFwiLFxuICAgIGludGVncmF0aW9uTGF0ZW5jeTogXCIkY29udGV4dC5pbnRlZ3JhdGlvbkxhdGVuY3lcIixcbiAgfSk7XG59XG5cbi8qKlxuICogQXBwbHkgdGhlIHN0YW5kYXJkIGxvZ2dpbmcgcHJvZmlsZSdzIGRlZmF1bHQtb24gYWNjZXNzIGxvZ2dpbmcuIEFuIGV4cGxpY2l0XG4gKiBgYWNjZXNzTG9nZ2luZ2AgdmFsdWUsIGluY2x1ZGluZyBgZmFsc2VgLCBhbHdheXMgd2lucy5cbiAqL1xuZnVuY3Rpb24gZWZmZWN0aXZlU3RhZ2VPcHRpb25zKFxuICBzdGFnZTogQXBwVGhlb3J5SHR0cEFwaVN0YWdlT3B0aW9ucyxcbiAgbmFtaW5nQ29udGV4dD86IEFwcFRoZW9yeU5hbWluZ0NvbnRleHQsXG4pOiBBcHBUaGVvcnlIdHRwQXBpU3RhZ2VPcHRpb25zIHtcbiAgaWYgKG5hbWluZ0NvbnRleHQ/LnN0YW5kYXJkTG9nZ2luZyA9PT0gdHJ1ZSAmJiBzdGFnZS5hY2Nlc3NMb2dnaW5nID09PSB1bmRlZmluZWQpIHtcbiAgICByZXR1cm4geyAuLi5zdGFnZSwgYWNjZXNzTG9nZ2luZzogdHJ1ZSB9O1xuICB9XG4gIHJldHVybiBzdGFnZTtcbn1cbiJdfQ==