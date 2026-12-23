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
})(AppTheoryHttpApiRouteAuthorizer || (exports.AppTheoryHttpApiRouteAuthorizer = AppTheoryHttpApiRouteAuthorizer = {}));
class AppTheoryHttpApi extends constructs_1.Construct {
    static [JSII_RTTI_SYMBOL_1] = { fqn: "@theory-cloud/apptheory-cdk.AppTheoryHttpApi", version: "7.12.0-rc.1" };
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
        const emittedRouteKeys = new Set(["ANY /", "ANY /{proxy+}"]);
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
                emittedRouteKeys.add(`${method} ${routePath}`);
                new apigwv2.HttpRoute(this, routeId, {
                    httpApi: this.api,
                    routeKey: apigwv2.HttpRouteKey.with(routePath, method),
                    integration,
                    authorizer: explicitRouteAuthorizer(route.authorizer),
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
function explicitRouteAuthorizer(posture) {
    if (posture === undefined) {
        return new apigwv2.HttpNoneAuthorizer();
    }
    switch (posture) {
        case AppTheoryHttpApiRouteAuthorizer.IAM:
            return new apigwv2Authorizers.HttpIamAuthorizer();
        case AppTheoryHttpApiRouteAuthorizer.NONE:
            return new apigwv2.HttpNoneAuthorizer();
        default:
            throw new Error(`AppTheoryHttpApi: routes authorizer must be AppTheoryHttpApiRouteAuthorizer.IAM or .NONE (got ${JSON.stringify(posture)})`);
    }
}
function configureRouteSettings(stage, settings, emittedRouteKeys) {
    const cfnStage = stage.node.defaultChild;
    const mapped = {};
    for (const [routeKey, value] of Object.entries(settings)) {
        if (!emittedRouteKeys.has(routeKey)) {
            throw new Error(`AppTheoryHttpApi: routeSettings[${JSON.stringify(routeKey)}] does not match any route this construct emits (emitted: ${[...emittedRouteKeys].sort().map((key) => JSON.stringify(key)).join(", ")})`);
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
//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoiaHR0cC1hcGkuanMiLCJzb3VyY2VzIjpbImh0dHAtYXBpLnRzIl0sIm5hbWVzIjpbXSwibWFwcGluZ3MiOiI7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7QUFDQSxNQUFZLE9BQU8seURBQXFDO0FBQ3hELE1BQVksa0JBQWtCLHFFQUFpRDtBQUMvRSxNQUFZLG1CQUFtQixzRUFBa0Q7QUFDakYsTUFBWSxHQUFHLCtEQUEyQztBQUUxRCxNQUFZLElBQUksaURBQTZCO0FBRTdDLDJDQUF1QztBQUV2Qyx5REFBNEQ7QUFDNUQseUVBQW9FO0FBQ3BFLGlFQUFrRjtBQUdsRiw2Q0FBa0Q7QUFDbEQsaUNBQTRDO0FBQzVDLG1FQUE2RDtBQUU3RCwyQ0FBdUQ7QUFpS3ZELDRFQUE0RTtBQUM1RSxJQUFZLCtCQUtYO0FBTEQsV0FBWSwrQkFBK0I7SUFDekMsb0NBQW9DO0lBQ3BDLDhDQUFXLENBQUE7SUFDWCx5REFBeUQ7SUFDekQsZ0RBQWEsQ0FBQTtBQUNmLENBQUMsRUFMVywrQkFBK0IsYUFBL0IsK0JBQStCLEdBQS9CLCtCQUErQixRQUsxQztBQTBKRCxzQkFBOEIsU0FBUSxzQkFBUzs7SUFDN0IsR0FBRyxDQUFrQjtJQUNyQixLQUFLLENBQWlCO0lBQ3RCLGNBQWMsQ0FBa0I7SUFDaEMsTUFBTSxDQUFzQjtJQUU1QyxZQUFZLEtBQWdCLEVBQUUsRUFBVSxFQUFFLEtBQTRCO1FBQ3BFLEtBQUssQ0FBQyxLQUFLLEVBQUUsRUFBRSxDQUFDLENBQUM7UUFFakIsSUFBSSxLQUFLLENBQUMsR0FBRyxFQUFFLENBQUM7WUFDZCxNQUFNLElBQUksS0FBSyxDQUNiLGlMQUFpTCxDQUNsTCxDQUFDO1FBQ0osQ0FBQztRQUVELE1BQU0sbUJBQW1CLEdBQUcsS0FBSyxDQUFDLEtBQUssSUFBSSxFQUFFLENBQUM7UUFDOUMsTUFBTSxTQUFTLEdBQUcscUJBQXFCLENBQUMsbUJBQW1CLEVBQUUsS0FBSyxDQUFDLGFBQWEsQ0FBQyxDQUFDO1FBQ2xGLE1BQU0sU0FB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QkFBaUI7UUFDekIsUUFBUSxFQUFFLG1CQUFtQjtRQUM3QixjQUFjLEVBQUUseUJBQXlCO1FBQ3pDLGtCQUFrQixFQUFFLDZCQUE2QjtLQUNsRCxDQUFDLENBQUM7QUFDTCxDQUFDO0FBRUQ7OztHQUdHO0FBQ0gsU0FBUyxxQkFBcUIsQ0FDNUIsS0FBbUMsRUFDbkMsYUFBc0M7SUFFdEMsSUFBSSxhQUFhLEVBQUUsZUFBZSxLQUFLLElBQUksSUFBSSxLQUFLLENBQUMsYUFBYSxLQUFLLFNBQVMsRUFBRSxDQUFDO1FBQ2pGLE9BQU8sRUFBRSxHQUFHLEtBQUssRUFBRSxhQUFhLEVBQUUsSUFBSSxFQUFFLENBQUM7SUFDM0MsQ0FBQztJQUNELE9BQU8sS0FBSyxDQUFDO0FBQ2YsQ0FBQyIsInNvdXJjZXNDb250ZW50IjpbImltcG9ydCB7IER1cmF0aW9uIH0gZnJvbSBcImF3cy1jZGstbGliXCI7XG5pbXBvcnQgKiBhcyBhcGlnd3YyIGZyb20gXCJhd3MtY2RrLWxpYi9hd3MtYXBpZ2F0ZXdheXYyXCI7XG5pbXBvcnQgKiBhcyBhcGlnd3YyQXV0aG9yaXplcnMgZnJvbSBcImF3cy1jZGstbGliL2F3cy1hcGlnYXRld2F5djItYXV0aG9yaXplcnNcIjtcbmltcG9ydCAqIGFzIGFwaWd3djJJbnRlZ3JhdGlvbnMgZnJvbSBcImF3cy1jZGstbGliL2F3cy1hcGlnYXRld2F5djItaW50ZWdyYXRpb25zXCI7XG5pbXBvcnQgKiBhcyBhY20gZnJvbSBcImF3cy1jZGstbGliL2F3cy1jZXJ0aWZpY2F0ZW1hbmFnZXJcIjtcbmltcG9ydCB0eXBlICogYXMgbGFtYmRhIGZyb20gXCJhd3MtY2RrLWxpYi9hd3MtbGFtYmRhXCI7XG5pbXBvcnQgKiBhcyBsb2dzIGZyb20gXCJhd3MtY2RrLWxpYi9hd3MtbG9nc1wiO1xuaW1wb3J0IHR5cGUgKiBhcyByb3V0ZTUzIGZyb20gXCJhd3MtY2RrLWxpYi9hd3Mtcm91dGU1M1wiO1xuaW1wb3J0IHsgQ29uc3RydWN0IH0gZnJvbSBcImNvbnN0cnVjdHNcIjtcblxuaW1wb3J0IHsgZGVmYXVsdExvZ2ljYWxOYW1lIH0gZnJvbSBcIi4vcHJpdmF0ZS9sb2dpY2FsLW5hbWVcIjtcbmltcG9ydCB7IHJlZnVzZUV4cGxpY2l0TmFtZSB9IGZyb20gXCIuL3ByaXZhdGUvcmVmdXNlLWV4cGxpY2l0LW5hbWVcIjtcbmltcG9ydCB7IGh0dHBBcGlBY2Nlc3NMb2dGb3JtYXQsIHJldGVudGlvbkZvciB9IGZyb20gXCIuL3ByaXZhdGUvc3RhbmRhcmQtbG9nZ2luZ1wiO1xuaW1wb3J0IHR5cGUgeyBBcHBUaGVvcnlOYW1pbmdDb250ZXh0IH0gZnJvbSBcIi4vbmFtaW5nLWNvbnRleHRcIjtcblxuaW1wb3J0IHsgQXBwVGhlb3J5QXBpRG9tYWluIH0gZnJvbSBcIi4vYXBpLWRvbWFpblwiO1xuaW1wb3J0IHsgYnVpbGRDb3JzUHJlZmxpZ2h0IH0gZnJvbSBcIi4vY29yc1wiO1xuaW1wb3J0IHsgYXBwbHlTdGFnZVRocm90dGxlIH0gZnJvbSBcIi4vaHR0cC1zdGFnZS10aHJvdHRsaW5nXCI7XG5pbXBvcnQgdHlwZSB7IEFwcFRoZW9yeVJlZ2lvbmFsV2FmT3B0aW9ucyB9IGZyb20gXCIuL3JlZ2lvbmFsLXdhZlwiO1xuaW1wb3J0IHsgc2VtYW50aWNSb3V0ZUNvbnN0cnVjdElkIH0gZnJvbSBcIi4vcm91dGUtaWRzXCI7XG5cbmV4cG9ydCBpbnRlcmZhY2UgQXBwVGhlb3J5SHR0cEFwaUNvcnNPcHRpb25zIHtcbiAgLyoqXG4gICAqIEFsbG93ZWQgb3JpZ2lucy5cbiAgICogQGRlZmF1bHQgW1wiKlwiXVxuICAgKi9cbiAgcmVhZG9ubHkgYWxsb3dPcmlnaW5zPzogc3RyaW5nW107XG5cbiAgLyoqXG4gICAqIEFsbG93ZWQgSFRUUCBtZXRob2RzOiB0aGUgZXhhY3Qgc2V0IHRoZSBnYXRld2F5J3MgQ09SUyBwcmVmbGlnaHQgYW5zd2VyXG4gICAqIGRlY2xhcmVzIGluIGBBY2Nlc3MtQ29udHJvbC1BbGxvdy1NZXRob2RzYC5cbiAgICpcbiAgICogVGhlIHNldCBpcyBleGFjdCwgbmV2ZXIgYSByZWZsZWN0aW9uIG9mIHdoYXQgdGhlIGJyb3dzZXIgYXNrZWQgZm9yLCBhbmQgaXRcbiAgICogbWlycm9ycyB0aGUgcnVudGltZSdzIG93biBgQ09SU0NvbmZpZy5BbGxvd01ldGhvZHNgIHJ1bGUg4oCUIGRlY2xhcmUgdGhlIHNhbWVcbiAgICogc2V0IGluIGJvdGggaGFsdmVzLiBPbWl0dGluZyB0aGUgcHJvcCB1c2VzIHRoZSBkb2N1bWVudGVkIGRlZmF1bHQ7IGFuXG4gICAqIGV4cGxpY2l0bHkgZW1wdHkgc2V0IChvciBvbmUgdGhhdCBub3JtYWxpemVzIHRvIG5vdGhpbmcpIGZhaWxzIHN5bnRoZXNpc1xuICAgKiBpbnN0ZWFkIG9mIGRlcGxveWluZywgYmVjYXVzZSBhIG1ldGhvZCBzZXQgdGhhdCBhZG1pdHMgbm90aGluZyBpcyBhXG4gICAqIGRlcGxveW1lbnQgZXJyb3IsIG5vdCBhIHBvc3R1cmUuXG4gICAqIEBkZWZhdWx0IFtcIkdFVFwiLCBcIlBPU1RcIiwgXCJQVVRcIiwgXCJERUxFVEVcIiwgXCJQQVRDSFwiLCBcIkhFQURcIiwgXCJPUFRJT05TXCJdXG4gICAqL1xuICByZWFkb25seSBhbGxvd01ldGhvZHM/OiBzdHJpbmdbXTtcblxuICAvKipcbiAgICogQWxsb3dlZCBoZWFkZXJzLlxuICAgKiBAZGVmYXVsdCBbXCJjb250ZW50LXR5cGVcIiwgXCJhdXRob3JpemF0aW9uXCIsIFwieC1yZXF1ZXN0LWlkXCIsIFwieC10ZW5hbnQtaWRcIl1cbiAgICovXG4gIHJlYWRvbmx5IGFsbG93SGVhZGVycz86IHN0cmluZ1tdO1xuXG4gIC8qKlxuICAgKiBFeHBvc2VkIHJlc3BvbnNlIGhlYWRlcnMuXG4gICAqIEBkZWZhdWx0IFtcIngtcmVxdWVzdC1pZFwiXVxuICAgKi9cbiAgcmVhZG9ubHkgZXhwb3NlSGVhZGVycz86IHN0cmluZ1tdO1xuXG4gIC8qKlxuICAgKiBXaGV0aGVyIGJyb3dzZXJzIG1heSBzZW5kIGNyZWRlbnRpYWxzLlxuICAgKiBAZGVmYXVsdCBmYWxzZVxuICAgKi9cbiAgcmVhZG9ubHkgYWxsb3dDcmVkZW50aWFscz86IGJvb2xlYW47XG5cbiAgLyoqXG4gICAqIEJyb3dzZXIgcHJlZmxpZ2h0IGNhY2hlIGR1cmF0aW9uLlxuICAgKiBAZGVmYXVsdCBEdXJhdGlvbi5taW51dGVzKDEwKVxuICAgKi9cbiAgcmVhZG9ubHkgbWF4QWdlPzogRHVyYXRpb247XG59XG5cbmV4cG9ydCBpbnRlcmZhY2UgQXBwVGhlb3J5SHR0cEFwaURvbWFpbk9wdGlvbnMge1xuICAvKipcbiAgICogQ3VzdG9tIGRvbWFpbiBuYW1lLCBmb3IgZXhhbXBsZSBgYXBpLmV4YW1wbGUuY29tYC5cbiAgICovXG4gIHJlYWRvbmx5IGRvbWFpbk5hbWU6IHN0cmluZztcblxuICAvKipcbiAgICogQUNNIGNlcnRpZmljYXRlIGZvciB0aGUgZG9tYWluLlxuICAgKiBQcm92aWRlIGVpdGhlciBjZXJ0aWZpY2F0ZSBvciBjZXJ0aWZpY2F0ZUFybi5cbiAgICovXG4gIHJlYWRvbmx5IGNlcnRpZmljYXRlPzogYWNtLklDZXJ0aWZpY2F0ZTtcblxuICAvKipcbiAgICogQUNNIGNlcnRpZmljYXRlIEFSTi5cbiAgICogUHJvdmlkZSBlaXRoZXIgY2VydGlmaWNhdGUgb3IgY2VydGlmaWNhdGVBcm4uXG4gICAqL1xuICByZWFkb25seSBjZXJ0aWZpY2F0ZUFybj86IHN0cmluZztcblxuICAvKipcbiAgICogUm91dGU1MyBob3N0ZWQgem9uZSBmb3Igb3B0aW9uYWwgQ05BTUUgcmVjb3JkIGNyZWF0aW9uLlxuICAgKiBAZGVmYXVsdCB1bmRlZmluZWRcbiAgICovXG4gIHJlYWRvbmx5IGhvc3RlZFpvbmU/OiByb3V0ZTUzLklIb3N0ZWRab25lO1xuXG4gIC8qKlxuICAgKiBBUEkgbWFwcGluZyBrZXkgdW5kZXIgdGhlIGN1c3RvbSBkb21haW4uXG4gICAqIEBkZWZhdWx0IHVuZGVmaW5lZFxuICAgKi9cbiAgcmVhZG9ubHkgYXBpTWFwcGluZ0tleT86IHN0cmluZztcblxuICAvKipcbiAgICogU3RhZ2UgdG8gbWFwLiBEZWZhdWx0cyB0byB0aGlzIGNvbnN0cnVjdCdzIHN0YWdlLlxuICAgKiBAZGVmYXVsdCB0aGlzLnN0YWdlXG4gICAqL1xuICByZWFkb25seSBzdGFnZT86IGFwaWd3djIuSVN0YWdlO1xuXG4gIC8qKlxuICAgKiBXaGV0aGVyIHRvIGNyZWF0ZSBhIENOQU1FIHdoZW4gaG9zdGVkWm9uZSBpcyBwcm92aWRlZC5cbiAgICogQGRlZmF1bHQgdHJ1ZSB3aGVuIGhvc3RlZFpvbmUgaXMgcHJvdmlkZWRcbiAgICovXG4gIHJlYWRvbmx5IGNyZWF0ZUNuYW1lPzogYm9vbGVhbjtcblxuICAvKipcbiAgICogQ05BTUUgcmVjb3JkIFRUTC5cbiAgICogQGRlZmF1bHQgRHVyYXRpb24uc2Vjb25kcygzMDApXG4gICAqL1xuICByZWFkb25seSByZWNvcmRUdGw/OiBEdXJhdGlvbjtcblxuICAvKipcbiAgICogTXV0dWFsIFRMUyBjb25maWd1cmF0aW9uLlxuICAgKiBAZGVmYXVsdCB1bmRlZmluZWRcbiAgICovXG4gIHJlYWRvbmx5IG11dHVhbFRsc0F1dGhlbnRpY2F0aW9uPzogYXBpZ3d2Mi5NVExTQ29uZmlnO1xuXG4gIC8qKlxuICAgKiBUTFMgc2VjdXJpdHkgcG9saWN5LlxuICAgKiBAZGVmYXVsdCBUTFMgMS4yIHVuZGVyIGEgZGVyaXZlZCBuYW1pbmcgY29udGV4dCwgb3RoZXJ3aXNlIHRoZSBBUEkgR2F0ZXdheSBkZWZhdWx0XG4gICAqL1xuICByZWFkb25seSBzZWN1cml0eVBvbGljeT86IGFwaWd3djIuU2VjdXJpdHlQb2xpY3k7XG59XG5cbmV4cG9ydCBpbnRlcmZhY2UgQXBwVGhlb3J5SHR0cEFwaVN0YWdlT3B0aW9ucyB7XG4gIC8qKlxuICAgKiBTdGFnZSBuYW1lLlxuICAgKiBAZGVmYXVsdCBcIiRkZWZhdWx0XCJcbiAgICovXG4gIHJlYWRvbmx5IHN0YWdlTmFtZT86IHN0cmluZztcblxuICAvKipcbiAgICogRW5hYmxlIENsb3VkV2F0Y2ggYWNjZXNzIGxvZ2dpbmcgb3IgcHJvdmlkZSBhIGxvZyBncm91cC5cbiAgICogQGRlZmF1bHQgZmFsc2VcbiAgICovXG4gIHJlYWRvbmx5IGFjY2Vzc0xvZ2dpbmc/OiBib29sZWFuIHwgbG9ncy5JTG9nR3JvdXA7XG5cbiAgLyoqXG4gICAqIFJldGVudGlvbiBwZXJpb2QgZm9yIGFuIGF1dG8tY3JlYXRlZCBhY2Nlc3MgbG9nIGdyb3VwLlxuICAgKiBAZGVmYXVsdCBsb2dzLlJldGVudGlvbkRheXMuT05FX01PTlRIXG4gICAqL1xuICByZWFkb25seSBhY2Nlc3NMb2dSZXRlbnRpb24/OiBsb2dzLlJldGVudGlvbkRheXM7XG5cbiAgLyoqXG4gICAqIEFQSSBHYXRld2F5IHYyIGFjY2Vzcy1sb2cgZm9ybWF0LiBEZWZhdWx0cyB0byB0aGUgQXBwVGhlb3J5IEpTT04gZm9ybWF0LlxuICAgKiBWYWxpZCBvbmx5IHdoZW4gYGFjY2Vzc0xvZ2dpbmdgIGlzIGVuYWJsZWQuXG4gICAqIEBkZWZhdWx0IHRoZSBBcHBUaGVvcnkgSlNPTiBhY2Nlc3MtbG9nIGZvcm1hdFxuICAgKi9cbiAgcmVhZG9ubHkgYWNjZXNzTG9nRm9ybWF0Pzogc3RyaW5nO1xuXG4gIC8qKlxuICAgKiBUaHJvdHRsaW5nIHJhdGUgbGltaXQsIGFwcGxpZWQgdG8gdGhlIHN0YWdlJ3MgYERlZmF1bHRSb3V0ZVNldHRpbmdzYC5cbiAgICpcbiAgICogVGhlIHRocm90dGxlIGlzIGEgcHJvcGVydHkgb2YgdGhlIHN0YWdlIHRoZSBzdGFjayBhbHJlYWR5IGhhcywgc28gZW5hYmxpbmcsXG4gICAqIGNoYW5naW5nIG9yIHJlbW92aW5nIGl0IHVwZGF0ZXMgdGhhdCBzdGFnZSBpbiBwbGFjZSBhbmQgbmV2ZXIgcmVwbGFjZXMgaXQuXG4gICAqIEBkZWZhdWx0IHVuZGVmaW5lZFxuICAgKi9cbiAgcmVhZG9ubHkgdGhyb3R0bGluZ1JhdGVMaW1pdD86IG51bWJlcjtcblxuICAvKipcbiAgICogVGhyb3R0bGluZyBidXJzdCBsaW1pdCwgYXBwbGllZCB0byB0aGUgc3RhZ2UncyBgRGVmYXVsdFJvdXRlU2V0dGluZ3NgLlxuICAgKlxuICAgKiBUaGUgdGhyb3R0bGUgaXMgYSBwcm9wZXJ0eSBvZiB0aGUgc3RhZ2UgdGhlIHN0YWNrIGFscmVhZHkgaGFzLCBzbyBlbmFibGluZyxcbiAgICogY2hhbmdpbmcgb3IgcmVtb3ZpbmcgaXQgdXBkYXRlcyB0aGF0IHN0YWdlIGluIHBsYWNlIGFuZCBuZXZlciByZXBsYWNlcyBpdC5cbiAgICogQGRlZmF1bHQgdW5kZWZpbmVkXG4gICAqL1xuICByZWFkb25seSB0aHJvdHRsaW5nQnVyc3RMaW1pdD86IG51bWJlcjtcbn1cblxuLyoqXG4gKiBAZGVwcmVjYXRlZCBBUEkgR2F0ZXdheSB2MiBIVFRQIEFQSSBzdGFnZXMgYXJlIG5vdCBzdXBwb3J0ZWQgV0FGdjIgcmVnaW9uYWxcbiAqIGFzc29jaWF0aW9uIHRhcmdldHMuIFVzZSBBcHBUaGVvcnlSZXN0QXBpIG9yIEFwcFRoZW9yeVJlc3RBcGlSb3V0ZXIgd2l0aFxuICogQXBwVGhlb3J5UmVnaW9uYWxXYWZPcHRpb25zIGZvciBXQUYtcHJvdGVjdGVkIFJFU1QgQVBJIHN0YWdlcy5cbiAqL1xuZXhwb3J0IGludGVyZmFjZSBBcHBUaGVvcnlIdHRwQXBpV2FmT3B0aW9ucyBleHRlbmRzIEFwcFRoZW9yeVJlZ2lvbmFsV2FmT3B0aW9ucyB7fVxuXG4vKiogR2F0ZXdheSBhdXRob3JpemF0aW9uIHBvc3R1cmUgZm9yIGFuIGV4cGxpY2l0IEFwcFRoZW9yeUh0dHBBcGkgcm91dGUuICovXG5leHBvcnQgZW51bSBBcHBUaGVvcnlIdHRwQXBpUm91dGVBdXRob3JpemVyIHtcbiAgLyoqIEFXUyBJQU0gKFNpZ1Y0KSBvbiB0aGUgcm91dGUuICovXG4gIElBTSA9IFwiaWFtXCIsXG4gIC8qKiBObyBnYXRld2F5IGF1dGhvcml6ZXI7IHRoZSBydW50aW1lIG93bnMgYWRtaXNzaW9uLiAqL1xuICBOT05FID0gXCJub25lXCIsXG59XG5cbi8qKlxuICogT25lIGV4cGxpY2l0LCBzZW1hbnRpY2FsbHkgaWRlbnRpZmllZCByb3V0ZSBhZGRlZCBhbG9uZ3NpZGUgdGhlIGNvbnN0cnVjdCdzXG4gKiBncmVlZHkgYEFOWSAvYCBhbmQgYEFOWSAve3Byb3h5K31gIHJvdXRlcy5cbiAqXG4gKiBBUEkgR2F0ZXdheSBwcmVjZWRlbmNlIGdpdmVzIGEgZnVsbCBtZXRob2QrcGF0aCBtYXRjaCBwcmlvcml0eSBvdmVyIHRoZVxuICogZ3JlZWR5IHJvdXRlcywgc28gYSBtb3JlIHNwZWNpZmljIHJvdXRlIHdpdGggYSBzdHJpY3RlciBhdXRob3JpemVyIChmb3JcbiAqIGV4YW1wbGUgYEFXU19JQU1gKSB3aW5zIGZvciBpdHMgb3duIHBhdGguIEEgd3JvbmctbWV0aG9kIHJlcXVlc3Qgb24gc3VjaCBhXG4gKiBwYXRoIGZhbGxzIHRocm91Z2ggdG8gdGhlIHJ1bnRpbWUncyBmYWlsLWNsb3NlZCA0MDQvNDA1IHdoZW4gdGhlIHJ1bnRpbWUgZG9lc1xuICogbm90IGRlY2xhcmUgaXQuXG4gKi9cbmV4cG9ydCBpbnRlcmZhY2UgQXBwVGhlb3J5SHR0cEFwaVJvdXRlT3B0aW9ucyB7XG4gIC8qKiBBYnNvbHV0ZSByb3V0ZSBwYXRoLiBTZWdtZW50cyBhcmUgbGl0ZXJhbHMsIGB7cGFyYW1ldGVyfWAsIG9yIGB7cHJveHkrfWAgc2VnbWVudHMuICovXG4gIHJlYWRvbmx5IHBhdGg6IHN0cmluZztcbiAgLyoqIEhUVFAgbWV0aG9kcyB3aXJlZCBmb3IgdGhlIHJvdXRlLCBmb3IgZXhhbXBsZSBgW1wiR0VUXCJdYCBvciBgW1wiQU5ZXCJdYC4gKi9cbiAgcmVhZG9ubHkgbWV0aG9kczogc3RyaW5nW107XG4gIC8qKlxuICAgKiBHYXRld2F5IGF1dGhvcml6YXRpb24gcG9zdHVyZSBmb3IgdGhlIHJvdXRlLlxuICAgKlxuICAgKiBPbWl0IGZvciBgTk9ORWAuIEV2ZXJ5IGV4cGxpY2l0IHZhbHVlIG90aGVyIHRoYW4gYElBTWAgb3IgYE5PTkVgIOKAlCBhblxuICAgKiB1cHBlcmNhc2Ugc3BlbGxpbmcsIGEgbWlzc3BlbGxpbmcsIGBudWxsYCwgYSBudW1iZXIsIGFuIG9iamVjdCwgb3IgYW55XG4gICAqIHVuY2hlY2tlZCBjb25maWd1cmF0aW9uIHZhbHVlIOKAlCBmYWlscyBzeW50aGVzaXMgYmVmb3JlIHRoaXMgcm91dGUgaXNcbiAgICogZW1pdHRlZCBpbnN0ZWFkIG9mIHNpbGVudGx5IGZhbGxpbmcgYmFjayB0byBgTk9ORWAuXG4gICAqIEBkZWZhdWx0IEFwcFRoZW9yeUh0dHBBcGlSb3V0ZUF1dGhvcml6ZXIuTk9ORVxuICAgKi9cbiAgcmVhZG9ubHkgYXV0aG9yaXplcj86IEFwcFRoZW9yeUh0dHBBcGlSb3V0ZUF1dGhvcml6ZXI7XG59XG5cbi8qKiBSb3V0ZS1sZXZlbCB0aHJvdHRsaW5nIGFwcGxpZWQgdG8gb25lIEFQSSBHYXRld2F5IHJvdXRlIGtleS4gKi9cbmV4cG9ydCBpbnRlcmZhY2UgQXBwVGhlb3J5SHR0cEFwaVJvdXRlVGhyb3R0bGluZyB7XG4gIC8qKiBSZXF1ZXN0cyBwZXIgc2Vjb25kIGZvciB0aGUgcm91dGUga2V5LiBAZGVmYXVsdCB0aGUgc3RhZ2UgZGVmYXVsdCAqL1xuICByZWFkb25seSByYXRlTGltaXQ/OiBudW1iZXI7XG4gIC8qKiBCdXJzdCBsaW1pdCBmb3IgdGhlIHJvdXRlIGtleS4gQGRlZmF1bHQgdGhlIHN0YWdlIGRlZmF1bHQgKi9cbiAgcmVhZG9ubHkgYnVyc3RMaW1pdD86IG51bWJlcjtcbn1cblxuZXhwb3J0IGludGVyZmFjZSBBcHBUaGVvcnlIdHRwQXBpUHJvcHMge1xuICByZWFkb25seSBoYW5kbGVyOiBsYW1iZGEuSUZ1bmN0aW9uO1xuICByZWFkb25seSBhcGlOYW1lPzogc3RyaW5nO1xuXG4gIC8qKlxuICAgKiBPcHRpb25hbCBuYW1pbmcgYW5kIGxvZ2dpbmcgY29udGV4dC5cbiAgICpcbiAgICogV2l0aCB0aGUgc3RhbmRhcmQgbG9nZ2luZyBwcm9maWxlIEFQSSBhY2Nlc3MgbG9nZ2luZyBpcyBvbiBieSBkZWZhdWx0IHRvIGFcbiAgICogbG9nIGdyb3VwIG5hbWVkIGBsb2dzL2FjY2Vzcy9hcGkve2xvZ2ljYWxOYW1lfWAgY2FycnlpbmcgdGhlIGNvbnRyYWN0J3NcbiAgICogSlNPTiBmaWVsZCBzZXQuIFBhc3MgYHN0YWdlLmFjY2Vzc0xvZ2dpbmc6IGZhbHNlYCB0byBvcHQgb3V0LlxuICAgKlxuICAgKiBXaXRoIG5vIGNvbnRleHQgdGhlIGNvbnN0cnVjdCBzeW50aGVzaXplcyBleGFjdGx5IGFzIGJlZm9yZS5cbiAgICpcbiAgICogQGRlZmF1bHQgdW5kZWZpbmVkXG4gICAqL1xuICByZWFkb25seSBuYW1pbmdDb250ZXh0PzogQXBwVGhlb3J5TmFtaW5nQ29udGV4dDtcblxuICAvKipcbiAgICogVGhlIEFQSSdzIGxvZ2ljYWwgbmFtZS4gRGVmYXVsdHMgdG8gdGhlIGtlYmFiLWNhc2VkIGNvbnN0cnVjdCBpZCB3aGVuIGFcbiAgICogbmFtaW5nIGNvbnRleHQgaXMgcHJlc2VudC5cbiAgICpcbiAgICogQGRlZmF1bHQgdW5kZWZpbmVkXG4gICAqL1xuICByZWFkb25seSBsb2dpY2FsTmFtZT86IHN0cmluZztcbiAgLyoqXG4gICAqIFdoZXRoZXIgTGFtYmRhIGludm9rZSBwZXJtaXNzaW9ucyBzaG91bGQgYmUgc2NvcGVkIHRvIGluZGl2aWR1YWwgSFRUUCBBUEkgdjIgcm91dGVzLlxuICAgKlxuICAgKiBXaGVuIGZhbHNlLCB0aGUgY29uc3RydWN0IGdyYW50cyBvbmUgQVBJLXNjb3BlZCBpbnZva2UgcGVybWlzc2lvbiBwZXIgTGFtYmRhIGluc3RlYWQgb2ZcbiAgICogb25lIHBlcm1pc3Npb24gcGVyIHJvdXRlLiBUaGlzIGlzIHRoZSBzY2FsYWJsZSBjaG9pY2UgZm9yIHJvdXRlIGZhbWlsaWVzIHRoYXQgc2hhcmUgb25lXG4gICAqIExhbWJkYSwgd2hlcmUgdGhlIHBlci1yb3V0ZSBwZXJtaXNzaW9ucyBjYW4gZXhoYXVzdCB0aGUgTGFtYmRhIHJlc291cmNlIHBvbGljeSBzaXplXG4gICAqIGxpbWl0LlxuICAgKlxuICAgKiBUaGUgdHJhZGUtb2ZmIGlzIGV4cGxpY2l0OiB0aGUgQVBJLXNjb3BlZCBwZXJtaXNzaW9uIGFsbG93cyBldmVyeSByb3V0ZSBvbiB0aGF0IEhUVFAgQVBJXG4gICAqIHRvIGludm9rZSB0aGUgaGFuZGxlciwgbm90IG9ubHkgdGhlIHJvdXRlcyB0aGlzIGNvbnN0cnVjdCBvd25zLlxuICAgKlxuICAgKiBAZGVmYXVsdCB0cnVlXG4gICAqL1xuICByZWFkb25seSBzY29wZVBlcm1pc3Npb25Ub1JvdXRlPzogYm9vbGVhbjtcblxuICAvKipcbiAgICogQ09SUyBjb25maWd1cmF0aW9uLiBTZXQgdG8gdHJ1ZSBmb3IgQXBwVGhlb3J5IGRlZmF1bHRzLlxuICAgKiBAZGVmYXVsdCB1bmRlZmluZWRcbiAgICovXG4gIHJlYWRvbmx5IGNvcnM/OiBib29sZWFuIHwgQXBwVGhlb3J5SHR0cEFwaUNvcnNPcHRpb25zO1xuXG4gIC8qKlxuICAgKiBFeHBsaWNpdCwgc2VtYW50aWNhbGx5IGlkZW50aWZpZWQgcm91dGVzIGFkZGVkIGFsb25nc2lkZSB0aGUgY29uc3RydWN0J3NcbiAgICogZ3JlZWR5IGBBTlkgL2AgYW5kIGBBTlkgL3twcm94eSt9YCByb3V0ZXMuXG4gICAqXG4gICAqIFVzZSB0aGlzIHdoZXJlIGEgc3RyaWN0ZXIgcGVyLXBhdGggZ2F0ZXdheSBwb3N0dXJlIChmb3IgZXhhbXBsZVxuICAgKiBgQXBwVGhlb3J5SHR0cEFwaVJvdXRlQXV0aG9yaXplci5JQU1gKSBtdXN0IHdpbiBvdmVyIHRoZSBncmVlZHkgcm91dGVzOiBhXG4gICAqIGZ1bGwgbWV0aG9kK3BhdGggbWF0Y2ggb3V0cmFua3MgdGhlIGdyZWVkeSByb3V0ZSBieSBBUEkgR2F0ZXdheSBwcmVjZWRlbmNlLFxuICAgKiBhbmQgYSB3cm9uZy1tZXRob2QgcmVxdWVzdCBvbiBzdWNoIGEgcGF0aCBpcyBkZW5pZWQgYnkgdGhlIHJ1bnRpbWUgd2l0aCB0aGVcbiAgICogZmFpbC1jbG9zZWQgNDA0LzQwNSBlbnZlbG9wZS5cbiAgICpcbiAgICogUm91dGUgY29uc3RydWN0IGlkcyBhcmUgZGVyaXZlZCBmcm9tIHRoZSBtZXRob2QgYW5kIHBhdGgsIHNvIGluc2VydGluZyxcbiAgICogcmVtb3ZpbmcsIG9yIHJlb3JkZXJpbmcgYW4gZW50cnkgbmV2ZXIgcmVuYW1lcyBhbiB1bnJlbGF0ZWQgcm91dGUuXG4gICAqXG4gICAqIEEgZGVjbGFyZWQgYE9QVElPTlNgIHJvdXRlIGNvZXhpc3RzIHdpdGgsIGFuZCBjYW4gYmUgc2hhZG93ZWQgYnksIHRoZVxuICAgKiBBUEktbGV2ZWwgQ09SUyBjb25maWd1cmF0aW9uIGBjb3JzYCBpbnN0YWxscy4gYGJ1aWxkQ29yc1ByZWZsaWdodGAgaW5jbHVkZXNcbiAgICogYE9QVElPTlNgIGluIGl0cyBkZWZhdWx0IGBhbGxvd01ldGhvZHNgLCBhbmQgd2hpbGUgYE9QVElPTlNgIGlzIGluIHRoYXRcbiAgICogbGlzdCBBUEkgR2F0ZXdheSBhbnN3ZXJzIG1hdGNoaW5nIHByZWZsaWdodCByZXF1ZXN0cyBpdHNlbGYgYmVmb3JlIHRoZVxuICAgKiByb3V0ZSBpbnRlZ3JhdGlvbiBydW5zLCBzbyBhIGRlY2xhcmVkIGBPUFRJT05TYCByb3V0ZSBvbiB0aGUgc2FtZSBwYXRoIGlzXG4gICAqIG5ldmVyIHJlYWNoZWQuIFNldHRpbmcgYGNvcnMuYWxsb3dNZXRob2RzYCB3aXRob3V0IGBPUFRJT05TYCByZW1vdmVzIGdhdGV3YXlcbiAgICogcHJlZmxpZ2h0IGhhbmRsaW5nIGVudGlyZWx5OyBhIGRlY2xhcmVkIGBPUFRJT05TYCByb3V0ZSBpcyB0aGVuIHRoZSBvbmx5XG4gICAqIHRoaW5nIHRoYXQgYW5zd2VycyBhIHByZWZsaWdodCByZXF1ZXN0LCBhbmQgaXQgaXMgc3ViamVjdCB0byB0aGF0IHJvdXRlJ3NcbiAgICogb3duIGF1dGhvcml6ZXIuIERlY2xhcmUgdGhlIG1ldGhvZHMgeW91IG5lZWQgaW4gYGNvcnMuYWxsb3dNZXRob2RzYCByYXRoZXJcbiAgICogdGhhbiBkZXBlbmRpbmcgb24gYSBkZWNsYXJlZCBgT1BUSU9OU2Agcm91dGUuXG4gICAqIEBkZWZhdWx0IHVuZGVmaW5lZFxuICAgKi9cbiAgcmVhZG9ubHkgcm91dGVzPzogQXBwVGhlb3J5SHR0cEFwaVJvdXRlT3B0aW9uc1tdO1xuXG4gIC8qKlxuICAgKiBSb3V0ZS1sZXZlbCB0aHJvdHRsaW5nIGtleWVkIGJ5IEFQSSBHYXRld2F5IHJvdXRlIGtleSAoZm9yIGV4YW1wbGVcbiAgICogYFwiQU5ZIC97cHJveHkrfVwiYCkuIEFwcGxpZWQgdG8gdGhlIHN0YWdlJ3Mgcm91dGUgc2V0dGluZ3MuXG4gICAqXG4gICAqIEV2ZXJ5IGtleSBpcyB2YWxpZGF0ZWQgYXQgc3ludGhlc2lzIHRpbWUgYWdhaW5zdCB0aGUgcm91dGUga2V5cyB0aGlzXG4gICAqIGNvbnN0cnVjdCBlbWl0cyDigJQgdGhlIGdyZWVkeSBgQU5ZIC9gIGFuZCBgQU5ZIC97cHJveHkrfWAgcm91dGVzIHBsdXMgb25lXG4gICAqIGA8TUVUSE9EPiA8cGF0aD5gIGtleSBwZXIgYHJvdXRlc2AgZW50cnkuIEEga2V5IHRoYXQgbWF0Y2hlcyBubyBlbWl0dGVkXG4gICAqIHJvdXRlIGZhaWxzIHN5bnRoZXNpcyB3aXRoIGEgbmFtZWQgZXJyb3IgbGlzdGluZyB0aGUgZW1pdHRlZCBrZXlzLCByYXRoZXJcbiAgICogdGhhbiBiZWluZyBzaWxlbnRseSBpZ25vcmVkIGJ5IEFQSSBHYXRld2F5LlxuICAgKiBAZGVmYXVsdCB1bmRlZmluZWRcbiAgICovXG4gIHJlYWRvbmx5IHJvdXRlU2V0dGluZ3M/OiB7IFtyb3V0ZUtleTogc3RyaW5nXTogQXBwVGhlb3J5SHR0cEFwaVJvdXRlVGhyb3R0bGluZyB9O1xuXG4gIC8qKlxuICAgKiBDdXN0b20gZG9tYWluIGNvbmZpZ3VyYXRpb24uXG4gICAqXG4gICAqIFdoZW4gYGRvbWFpbi5tdXR1YWxUbHNBdXRoZW50aWNhdGlvbmAgaXMgc2V0LCBBcHBUaGVvcnkgZmFpbHMgY2xvc2VkIGFuZFxuICAgKiBkaXNhYmxlcyB0aGUgZGVmYXVsdCBgZXhlY3V0ZS1hcGlgIGVuZHBvaW50IHNvIHRoZSBBUEkgaXMgcmVhY2hhYmxlIG9ubHlcbiAgICogdGhyb3VnaCB0aGUgbXV0dWFsLVRMUyBjdXN0b20gZG9tYWluLiBXaXRob3V0IG11dHVhbCBUTFMgdGhlIGRlZmF1bHRcbiAgICogZW5kcG9pbnQga2VlcHMgdGhlIEFXUyBkZWZhdWx0IChlbmFibGVkKSwgc28gb3JkaW5hcnkgY3VzdG9tIGRvbWFpbnMgYXJlXG4gICAqIHVuYWZmZWN0ZWQuXG4gICAqXG4gICAqIEBkZWZhdWx0IHVuZGVmaW5lZFxuICAgKi9cbiAgcmVhZG9ubHkgZG9tYWluPzogQXBwVGhlb3J5SHR0cEFwaURvbWFpbk9wdGlvbnM7XG5cbiAgLyoqXG4gICAqIFN0YWdlIGNvbmZpZ3VyYXRpb24uXG4gICAqIEBkZWZhdWx0IHVuZGVmaW5lZFxuICAgKi9cbiAgcmVhZG9ubHkgc3RhZ2U/OiBBcHBUaGVvcnlIdHRwQXBpU3RhZ2VPcHRpb25zO1xuXG4gIC8qKlxuICAgKiBSZWdpb25hbCBXQUYgYXR0YWNobWVudCBpcyBpbnRlbnRpb25hbGx5IHVuYXZhaWxhYmxlIGZvciBBUEkgR2F0ZXdheSB2MlxuICAgKiBIVFRQIEFQSXMuIFN1cHBseWluZyB0aGlzIHByb3AgZmFpbHMgY2xvc2VkIGR1cmluZyBzeW50aGVzaXMgaW5zdGVhZCBvZlxuICAgKiBwcm9kdWNpbmcgYW4gdW5zdXBwb3J0ZWQgYC9hcGlzLy4uLi9zdGFnZXMvLi4uYCBXZWJBQ0wgYXNzb2NpYXRpb24uXG4gICAqXG4gICAqIFVzZSBBcHBUaGVvcnlSZXN0QXBpIG9yIEFwcFRoZW9yeVJlc3RBcGlSb3V0ZXIgd2hlbiBhIFdBRi1wcm90ZWN0ZWQgQVBJXG4gICAqIEdhdGV3YXkgc3RhZ2UgaXMgcmVxdWlyZWQuXG4gICAqIEBkZWZhdWx0IHVuZGVmaW5lZFxuICAgKiBAZGVwcmVjYXRlZCBIVFRQIEFQSSBXQUYgYXNzb2NpYXRpb24gaXMgdW5zdXBwb3J0ZWQgYnkgQVdTIFdBRnYyLlxuICAgKi9cbiAgcmVhZG9ubHkgd2FmPzogYm9vbGVhbiB8IEFwcFRoZW9yeUh0dHBBcGlXYWZPcHRpb25zO1xufVxuXG5leHBvcnQgY2xhc3MgQXBwVGhlb3J5SHR0cEFwaSBleHRlbmRzIENvbnN0cnVjdCB7XG4gIHB1YmxpYyByZWFkb25seSBhcGk6IGFwaWd3djIuSHR0cEFwaTtcbiAgcHVibGljIHJlYWRvbmx5IHN0YWdlOiBhcGlnd3YyLklTdGFnZTtcbiAgcHVibGljIHJlYWRvbmx5IGFjY2Vzc0xvZ0dyb3VwPzogbG9ncy5JTG9nR3JvdXA7XG4gIHB1YmxpYyByZWFkb25seSBkb21haW4/OiBBcHBUaGVvcnlBcGlEb21haW47XG5cbiAgY29uc3RydWN0b3Ioc2NvcGU6IENvbnN0cnVjdCwgaWQ6IHN0cmluZywgcHJvcHM6IEFwcFRoZW9yeUh0dHBBcGlQcm9wcykge1xuICAgIHN1cGVyKHNjb3BlLCBpZCk7XG5cbiAgICBpZiAocHJvcHMud2FmKSB7XG4gICAgICB0aHJvdyBuZXcgRXJyb3IoXG4gICAgICAgIFwiQXBwVGhlb3J5SHR0cEFwaSBkb2VzIG5vdCBzdXBwb3J0IFdBRnYyIHJlZ2lvbmFsIFdlYkFDTCBhc3NvY2lhdGlvbnMgZm9yIEFQSSBHYXRld2F5IHYyIEhUVFAgQVBJczsgdXNlIEFwcFRoZW9yeVJlc3RBcGkgb3IgQXBwVGhlb3J5UmVzdEFwaVJvdXRlciBmb3IgV0FGLXByb3RlY3RlZCBSRVNUIHN0YWdlc1wiLFxuICAgICAgKTtcbiAgICB9XG5cbiAgICBjb25zdCBjb25maWd1cmVkU3RhZ2VPcHRzID0gcHJvcHMuc3RhZ2UgPz8ge307XG4gICAgY29uc3Qgc3RhZ2VPcHRzID0gZWZmZWN0aXZlU3RhZ2VPcHRpb25zKGNvbmZpZ3VyZWRTdGFnZU9wdHMsIHByb3BzLm5hbWluZ0NvbnRleHQpO1xuICAgIGNvbnN0IHN0YWdlTmFtZSA9IHN0YWdlT3B0cy5zdGFnZU5hbWUgPz8gXCIkZGVmYXVsdFwiO1xuICAgIGlmIChzdGFnZU9wdHMuYWNjZXNzTG9nRm9ybWF0ICE9PSB1bmRlZmluZWQgJiYgIXN0YWdlT3B0cy5hY2Nlc3NMb2dnaW5nKSB7XG4gICAgICB0aHJvdyBuZXcgRXJyb3IoXCJBcHBUaGVvcnlIdHRwQXBpOiBzdGFnZS5hY2Nlc3NMb2dGb3JtYXQgcmVxdWlyZXMgc3RhZ2UuYWNjZXNzTG9nZ2luZ1wiKTtcbiAgICB9XG4gICAgY29uc3QgbmFtaW5nQ29udGV4dCA9IHByb3BzLm5hbWluZ0NvbnRleHQ7XG4gICAgY29uc3QgbG9naWNhbCA9IHByb3BzLmxvZ2ljYWxOYW1lID8/IChuYW1pbmdDb250ZXh0ID8gZGVmYXVsdExvZ2ljYWxOYW1lKHRoaXMpIDogdW5kZWZpbmVkKTtcbiAgICByZWZ1c2VFeHBsaWNpdE5hbWUobmFtaW5nQ29udGV4dCwgXCJBcHBUaGVvcnlIdHRwQXBpXCIsIFwiYXBpTmFtZVwiLCBcImFwaV9odHRwXCIsIGxvZ2ljYWwsIHByb3BzLmFwaU5hbWUgIT09IHVuZGVmaW5lZCk7XG4gICAgY29uc3QgZGVyaXZlZEFwaU5hbWUgPSBuYW1pbmdDb250ZXh0ICYmIGxvZ2ljYWwgPyBuYW1pbmdDb250ZXh0LnBoeXNpY2FsTmFtZShcImFwaV9odHRwXCIsIGxvZ2ljYWwpIDogdW5kZWZpbmVkO1xuICAgIC8vIEEgdGhyb3R0bGUgZG9lcyBub3QgbmVlZCBpdHMgb3duIHN0YWdlOiBpdCBpcyB3cml0dGVuIG9udG8gdGhlIHN0YWdlIHRoZVxuICAgIC8vIHN0YWNrIGFscmVhZHkgaGFzIChhcHBseVN0YWdlVGhyb3R0bGUpLCBzbyBlbmFibGluZyBvciBjaGFuZ2luZyBpdCBpcyBhblxuICAgIC8vIGluLXBsYWNlIHByb3BlcnR5IHVwZGF0ZSByYXRoZXIgdGhhbiBhIHJlcGxhY2VtZW50IG9mIHRoZSBgJGRlZmF1bHRgXG4gICAgLy8gc3RhZ2UsIHdoaWNoIENsb3VkRm9ybWF0aW9uIGNhbm5vdCBkZWxldGUgKFRIRS0zOTMwKS5cbiAgICBjb25zdCBuZWVkc0V4cGxpY2l0U3RhZ2UgPSBzdGFnZU5hbWUgIT09IFwiJGRlZmF1bHRcIiB8fCBzdGFnZU9wdHMuYWNjZXNzTG9nZ2luZztcblxuICAgIHRoaXMuYXBpID0gbmV3IGFwaWd3djIuSHR0cEFwaSh0aGlzLCBcIkFwaVwiLCB7XG4gICAgICBhcGlOYW1lOiBkZXJpdmVkQXBpTmFtZSAmJiAhZGVyaXZlZEFwaU5hbWUuZ2VuZXJhdGVkID8gZGVyaXZlZEFwaU5hbWUubmFtZSA6IHByb3BzLmFwaU5hbWUsXG4gICAgICBjb3JzUHJlZmxpZ2h0OiBidWlsZENvcnNQcmVmbGlnaHQocHJvcHMuY29ycyksXG4gICAgICBjcmVhdGVEZWZhdWx0U3RhZ2U6ICFuZWVkc0V4cGxpY2l0U3RhZ2UsXG4gICAgICBkaXNhYmxlRXhlY3V0ZUFwaUVuZHBvaW50OiBwcm9wcy5kb21haW4/Lm11dHVhbFRsc0F1dGhlbnRpY2F0aW9uICE9PSB1bmRlZmluZWQgPyB0cnVlIDogdW5kZWZpbmVkLFxuICAgIH0pO1xuICAgIGlmIChuYW1pbmdDb250ZXh0ICYmIGxvZ2ljYWwpIHtcbiAgICAgIC8vIENvbnRyYWN0IHNlY3Rpb24gMTEuNDogZGVjbGFyZSB0aGUgcmVzb3VyY2UgY2FycnlpbmcgdGhlIGNvbXBvc2VkIG5hbWUuXG4gICAgICBuYW1pbmdDb250ZXh0LmRlY2xhcmVOYW1lKFwiYXBpX2h0dHBcIiwgbG9naWNhbCwgdGhpcy5hcGkpO1xuICAgIH1cblxuICAgIGNvbnN0IHN0YWdlID0gbmVlZHNFeHBsaWNpdFN0YWdlXG4gICAgICA/IG5ldyBhcGlnd3YyLkh0dHBTdGFnZSh0aGlzLCBcIlN0YWdlXCIsIHtcbiAgICAgICAgICBodHRwQXBpOiB0aGlzLmFwaSxcbiAgICAgICAgICBzdGFnZU5hbWUsXG4gICAgICAgICAgYXV0b0RlcGxveTogdHJ1ZSxcbiAgICAgICAgfSlcbiAgICAgIDogdGhpcy5hcGkuZGVmYXVsdFN0YWdlO1xuICAgIGlmICghc3RhZ2UpIHtcbiAgICAgIHRocm93IG5ldyBFcnJvcihcIkFwcFRoZW9yeUh0dHBBcGk6IGZhaWxlZCB0byBjcmVhdGUgQVBJIHN0YWdlXCIpO1xuICAgIH1cbiAgICB0aGlzLnN0YWdlID0gc3RhZ2U7XG4gICAgYXBwbHlTdGFnZVRocm90dGxlKHN0YWdlLCBcIkFwcFRoZW9yeUh0dHBBcGlcIiwge1xuICAgICAgcmF0ZUxpbWl0OiBzdGFnZU9wdHMudGhyb3R0bGluZ1JhdGVMaW1pdCxcbiAgICAgIGJ1cnN0TGltaXQ6IHN0YWdlT3B0cy50aHJvdHRsaW5nQnVyc3RMaW1pdCxcbiAgICB9KTtcbiAgICB0aGlzLmNvbmZpZ3VyZUFjY2Vzc0xvZ2dpbmcoc3RhZ2VPcHRzLCBzdGFnZSwgbmFtaW5nQ29udGV4dCwgbG9naWNhbCk7XG5cbiAgICAvLyBFdmVyeSByb3V0ZSBrZXkgdGhpcyBjb25zdHJ1Y3QgZW1pdHMsIGluIEFQSSBHYXRld2F5IGBNRVRIT0QgcGF0aGAgZm9ybS5cbiAgICAvLyBgcm91dGVTZXR0aW5nc2AgaXMgdmFsaWRhdGVkIGFnYWluc3QgdGhpcyBzZXQgc28gYSB0eXBvIGlzIGEgbmFtZWRcbiAgICAvLyBzeW50aGVzaXMgZXJyb3IgaW5zdGVhZCBvZiBzaWxlbnRseSBpZ25vcmVkIHN0YWdlIGNvbmZpZ3VyYXRpb24uXG4gICAgY29uc3QgZW1pdHRlZFJvdXRlS2V5cyA9IG5ldyBTZXQoW1wiQU5ZIC9cIiwgXCJBTlkgL3twcm94eSt9XCJdKTtcblxuICAgIHRoaXMuYXBpLmFkZFJvdXRlcyh7XG4gICAgICBwYXRoOiBcIi9cIixcbiAgICAgIG1ldGhvZHM6IFthcGlnd3YyLkh0dHBNZXRob2QuQU5ZXSxcbiAgICAgIGludGVncmF0aW9uOiBuZXcgYXBpZ3d2MkludGVncmF0aW9ucy5IdHRwTGFtYmRhSW50ZWdyYXRpb24oXCJSb290XCIsIHByb3BzLmhhbmRsZXIsIHtcbiAgICAgICAgcGF5bG9hZEZvcm1hdFZlcnNpb246IGFwaWd3djIuUGF5bG9hZEZvcm1hdFZlcnNpb24uVkVSU0lPTl8yXzAsXG4gICAgICAgIHNjb3BlUGVybWlzc2lvblRvUm91dGU6IHByb3BzLnNjb3BlUGVybWlzc2lvblRvUm91dGUgPz8gdHJ1ZSxcbiAgICAgIH0pLFxuICAgIH0pO1xuXG4gICAgdGhpcy5hcGkuYWRkUm91dGVzKHtcbiAgICAgIHBhdGg6IFwiL3twcm94eSt9XCIsXG4gICAgICBtZXRob2RzOiBbYXBpZ3d2Mi5IdHRwTWV0aG9kLkFOWV0sXG4gICAgICBpbnRlZ3JhdGlvbjogbmV3IGFwaWd3djJJbnRlZ3JhdGlvbnMuSHR0cExhbWJkYUludGVncmF0aW9uKFwiUHJveHlcIiwgcHJvcHMuaGFuZGxlciwge1xuICAgICAgICBwYXlsb2FkRm9ybWF0VmVyc2lvbjogYXBpZ3d2Mi5QYXlsb2FkRm9ybWF0VmVyc2lvbi5WRVJTSU9OXzJfMCxcbiAgICAgICAgc2NvcGVQZXJtaXNzaW9uVG9Sb3V0ZTogcHJvcHMuc2NvcGVQZXJtaXNzaW9uVG9Sb3V0ZSA/PyB0cnVlLFxuICAgICAgfSksXG4gICAgfSk7XG5cbiAgICBjb25zdCBleHBsaWNpdFJvdXRlcyA9IHByb3BzLnJvdXRlcyA/PyBbXTtcbiAgICBpZiAoZXhwbGljaXRSb3V0ZXMubGVuZ3RoID4gMCkge1xuICAgICAgdGhpcy5hZGRFeHBsaWNpdFJvdXRlcyhleHBsaWNpdFJvdXRlcywgcHJvcHMuaGFuZGxlciwgcHJvcHMuc2NvcGVQZXJtaXNzaW9uVG9Sb3V0ZSA/PyB0cnVlLCBlbWl0dGVkUm91dGVLZXlzKTtcbiAgICB9XG4gICAgaWYgKHByb3BzLnJvdXRlU2V0dGluZ3MgIT09IHVuZGVmaW5lZCkge1xuICAgICAgY29uZmlndXJlUm91dGVTZXR0aW5ncyhzdGFnZSwgcHJvcHMucm91dGVTZXR0aW5ncywgZW1pdHRlZFJvdXRlS2V5cyk7XG4gICAgfVxuXG4gICAgaWYgKHByb3BzLmRvbWFpbikge1xuICAgICAgdGhpcy5jb25maWd1cmVEb21haW4ocHJvcHMuZG9tYWluLCBwcm9wcy5uYW1pbmdDb250ZXh0KTtcbiAgICB9XG4gIH1cblxuICBwcml2YXRlIGFkZEV4cGxpY2l0Um91dGVzKFxuICAgIHJvdXRlczogQXBwVGhlb3J5SHR0cEFwaVJvdXRlT3B0aW9uc1tdLFxuICAgIHJvdXRlSGFuZGxlcjogbGFtYmRhLklGdW5jdGlvbixcbiAgICBzY29wZVBlcm1pc3Npb25Ub1JvdXRlOiBib29sZWFuLFxuICAgIGVtaXR0ZWRSb3V0ZUtleXM6IFNldDxzdHJpbmc+LFxuICApOiB2b2lkIHtcbiAgICBjb25zdCBpbnRlZ3JhdGlvbiA9IG5ldyBhcGlnd3YySW50ZWdyYXRpb25zLkh0dHBMYW1iZGFJbnRlZ3JhdGlvbihcIkV4cGxpY2l0XCIsIHJvdXRlSGFuZGxlciwge1xuICAgICAgcGF5bG9hZEZvcm1hdFZlcnNpb246IGFwaWd3djIuUGF5bG9hZEZvcm1hdFZlcnNpb24uVkVSU0lPTl8yXzAsXG4gICAgICBzY29wZVBlcm1pc3Npb25Ub1JvdXRlLFxuICAgIH0pO1xuICAgIGNvbnN0IHNlZW4gPSBuZXcgU2V0PHN0cmluZz4oKTtcbiAgICBmb3IgKGNvbnN0IHJvdXRlIG9mIHJvdXRlcykge1xuICAgICAgY29uc3Qgcm91dGVQYXRoID0gbm9ybWFsaXplRXhwbGljaXRSb3V0ZVBhdGgocm91dGUucGF0aCk7XG4gICAgICBjb25zdCBjb25maWd1cmVkTWV0aG9kcyA9IHJvdXRlLm1ldGhvZHMgPz8gW107XG4gICAgICBpZiAoY29uZmlndXJlZE1ldGhvZHMubGVuZ3RoID09PSAwKSB7XG4gICAgICAgIHRocm93IG5ldyBFcnJvcihcbiAgICAgICAgICBgQXBwVGhlb3J5SHR0cEFwaTogcm91dGVzIGVudHJ5IGZvciAke0pTT04uc3RyaW5naWZ5KHJvdXRlUGF0aCl9IHJlcXVpcmVzIGF0IGxlYXN0IG9uZSBtZXRob2RgLFxuICAgICAgICApO1xuICAgICAgfVxuICAgICAgZm9yIChjb25zdCByYXdNZXRob2Qgb2YgY29uZmlndXJlZE1ldGhvZHMpIHtcbiAgICAgICAgY29uc3QgbWV0aG9kID0gU3RyaW5nKHJhd01ldGhvZCkudHJpbSgpLnRvVXBwZXJDYXNlKCk7XG4gICAgICAgIGlmICghRVhQTElDSVRfUk9VVEVfTUVUSE9EUy5oYXMobWV0aG9kKSkge1xuICAgICAgICAgIHRocm93IG5ldyBFcnJvcihcbiAgICAgICAgICAgIGBBcHBUaGVvcnlIdHRwQXBpOiByb3V0ZXMgbWV0aG9kIG11c3QgYmUgb25lIG9mICR7Wy4uLkVYUExJQ0lUX1JPVVRFX01FVEhPRFNdLmpvaW4oXCIsIFwiKX0gKGdvdCAke0pTT04uc3RyaW5naWZ5KHJhd01ldGhvZCl9KWAsXG4gICAgICAgICAgKTtcbiAgICAgICAgfVxuICAgICAgICBjb25zdCByb3V0ZUlkID0gc2VtYW50aWNSb3V0ZUNvbnN0cnVjdElkKG1ldGhvZCwgcm91dGVQYXRoKTtcbiAgICAgICAgaWYgKHNlZW4uaGFzKHJvdXRlSWQpKSB7XG4gICAgICAgICAgdGhyb3cgbmV3IEVycm9yKFxuICAgICAgICAgICAgYEFwcFRoZW9yeUh0dHBBcGk6IHJvdXRlcyBjb250YWlucyB0aGUgZHVwbGljYXRlIHJvdXRlICR7bWV0aG9kfSAke3JvdXRlUGF0aH1gLFxuICAgICAgICAgICk7XG4gICAgICAgIH1cbiAgICAgICAgc2Vlbi5hZGQocm91dGVJZCk7XG4gICAgICAgIGVtaXR0ZWRSb3V0ZUtleXMuYWRkKGAke21ldGhvZH0gJHtyb3V0ZVBhdGh9YCk7XG4gICAgICAgIG5ldyBhcGlnd3YyLkh0dHBSb3V0ZSh0aGlzLCByb3V0ZUlkLCB7XG4gICAgICAgICAgaHR0cEFwaTogdGhpcy5hcGksXG4gICAgICAgICAgcm91dGVLZXk6IGFwaWd3djIuSHR0cFJvdXRlS2V5LndpdGgocm91dGVQYXRoLCBtZXRob2QgYXMgYXBpZ3d2Mi5IdHRwTWV0aG9kKSxcbiAgICAgICAgICBpbnRlZ3JhdGlvbixcbiAgICAgICAgICBhdXRob3JpemVyOiBleHBsaWNpdFJvdXRlQXV0aG9yaXplcihyb3V0ZS5hdXRob3JpemVyKSxcbiAgICAgICAgfSk7XG4gICAgICB9XG4gICAgfVxuICB9XG5cbiAgcHJpdmF0ZSBjb25maWd1cmVBY2Nlc3NMb2dnaW5nKFxuICAgIHN0YWdlT3B0czogQXBwVGhlb3J5SHR0cEFwaVN0YWdlT3B0aW9ucyxcbiAgICBzdGFnZTogYXBpZ3d2Mi5JU3RhZ2UsXG4gICAgbmFtaW5nQ29udGV4dD86IEFwcFRoZW9yeU5hbWluZ0NvbnRleHQsXG4gICAgbG9naWNhbD86IHN0cmluZyxcbiAgKTogdm9pZCB7XG4gICAgaWYgKCFzdGFnZU9wdHMuYWNjZXNzTG9nZ2luZykge1xuICAgICAgcmV0dXJuO1xuICAgIH1cblxuICAgIGNvbnN0IHN0YW5kYXJkID0gbmFtaW5nQ29udGV4dD8uc3RhbmRhcmRMb2dnaW5nID09PSB0cnVlO1xuICAgIGlmIChzdGFuZGFyZCAmJiAhbG9naWNhbCkge1xuICAgICAgdGhyb3cgbmV3IEVycm9yKFwiQXBwVGhlb3J5SHR0cEFwaSBzdGFuZGFyZCBsb2dnaW5nIHJlcXVpcmVzIGEgbG9naWNhbCBuYW1lXCIpO1xuICAgIH1cbiAgICBsZXQgbG9nR3JvdXA6IGxvZ3MuSUxvZ0dyb3VwO1xuICAgIGlmIChzdGFnZU9wdHMuYWNjZXNzTG9nZ2luZyA9PT0gdHJ1ZSkge1xuICAgICAgLy8gVGhlIGNvbnN0cnVjdC1jcmVhdGVkIGFjY2Vzcy1sb2cgZ3JvdXAgaXMgYSBsb2dnaW5nIHJlc291cmNlOiB1bmRlciB0aGVcbiAgICAgIC8vIHN0YW5kYXJkIHByb2ZpbGUgaXQgdGFrZXMgdGhlIGNvbnRyYWN0IGxvZy1zb3VyY2UgbmFtZSwgYW5kIHVuZGVyIHRoZVxuICAgICAgLy8gbGVnYWN5IHByb2ZpbGUgaXQga2VlcHMgdG9kYXkncyBDbG91ZEZvcm1hdGlvbi1nZW5lcmF0ZWQgbmFtZSBhbmRcbiAgICAgIC8vIGNvbnN1bWVzIG5vIG5hbWluZyBlbnRyeSAocjMsIEFEVi0xMzEyLTEpLlxuICAgICAgbG9nR3JvdXAgPSBzdGFuZGFyZCAmJiBsb2dpY2FsXG4gICAgICAgID8gbmV3IGxvZ3MuTG9nR3JvdXAodGhpcywgXCJBY2Nlc3NMb2dzXCIsIHtcbiAgICAgICAgICAgIGxvZ0dyb3VwTmFtZTogbmFtaW5nQ29udGV4dCEubG9nR3JvdXBOYW1lKGBsb2dzL2FjY2Vzcy9hcGkvJHtsb2dpY2FsfWApLFxuICAgICAgICAgICAgcmV0ZW50aW9uOiByZXRlbnRpb25Gb3IobmFtaW5nQ29udGV4dCEucmV0ZW50aW9uRGF5cyksXG4gICAgICAgICAgfSlcbiAgICAgICAgOiBuZXcgbG9ncy5Mb2dHcm91cCh0aGlzLCBcIkFjY2Vzc0xvZ3NcIiwge1xuICAgICAgICAgICAgcmV0ZW50aW9uOiBzdGFnZU9wdHMuYWNjZXNzTG9nUmV0ZW50aW9uID8/IGxvZ3MuUmV0ZW50aW9uRGF5cy5PTkVfTU9OVEgsXG4gICAgICAgICAgfSk7XG4gICAgICBpZiAoc3RhbmRhcmQgJiYgbG9naWNhbCAmJiBuYW1pbmdDb250ZXh0KSB7XG4gICAgICAgIC8vIENvbnRyYWN0IHNlY3Rpb24gMTEuNDogZGVjbGFyZSB0aGUgcmVzb3VyY2UgY2FycnlpbmcgdGhlIGxvZy1zb3VyY2UgbmFtZS5cbiAgICAgICAgbmFtaW5nQ29udGV4dC5kZWNsYXJlTmFtZShcImxvZ19ncm91cFwiLCBgbG9ncy9hY2Nlc3MvYXBpLyR7bG9naWNhbH1gLCBsb2dHcm91cCk7XG4gICAgICB9XG4gICAgfSBlbHNlIHtcbiAgICAgIGxvZ0dyb3VwID0gc3RhZ2VPcHRzLmFjY2Vzc0xvZ2dpbmc7XG4gICAgfVxuICAgICh0aGlzIGFzIHsgYWNjZXNzTG9nR3JvdXA/OiBsb2dzLklMb2dHcm91cCB9KS5hY2Nlc3NMb2dHcm91cCA9IGxvZ0dyb3VwO1xuXG4gICAgY29uc3QgY2ZuU3RhZ2UgPSBzdGFnZS5ub2RlLmRlZmF1bHRDaGlsZCBhcyBhcGlnd3YyLkNmblN0YWdlO1xuICAgIGNmblN0YWdlLmFjY2Vzc0xvZ1NldHRpbmdzID0ge1xuICAgICAgZGVzdGluYXRpb25Bcm46IGxvZ0dyb3VwLmxvZ0dyb3VwQXJuLFxuICAgICAgZm9ybWF0OiBzdGFnZU9wdHMuYWNjZXNzTG9nRm9ybWF0ID8/IChzdGFuZGFyZCA/IGh0dHBBcGlBY2Nlc3NMb2dGb3JtYXQoKSA6IGRlZmF1bHRBY2Nlc3NMb2dGb3JtYXQoKSksXG4gICAgfTtcbiAgfVxuXG4gIHByaXZhdGUgY29uZmlndXJlRG9tYWluKG9wdGlvbnM6IEFwcFRoZW9yeUh0dHBBcGlEb21haW5PcHRpb25zLCBuYW1pbmdDb250ZXh0PzogQXBwVGhlb3J5TmFtaW5nQ29udGV4dCk6IHZvaWQge1xuICAgIGNvbnN0IGNlcnRpZmljYXRlID0gb3B0aW9ucy5jZXJ0aWZpY2F0ZSA/PyAob3B0aW9ucy5jZXJ0aWZpY2F0ZUFyblxuICAgICAgPyBhY20uQ2VydGlmaWNhdGUuZnJvbUNlcnRpZmljYXRlQXJuKHRoaXMsIFwiSW1wb3J0ZWRDZXJ0aWZpY2F0ZVwiLCBvcHRpb25zLmNlcnRpZmljYXRlQXJuKVxuICAgICAgOiB1bmRlZmluZWQpO1xuICAgIGlmICghY2VydGlmaWNhdGUpIHtcbiAgICAgIHRocm93IG5ldyBFcnJvcihcIkFwcFRoZW9yeUh0dHBBcGkgZG9tYWluIHJlcXVpcmVzIGVpdGhlciBjZXJ0aWZpY2F0ZSBvciBjZXJ0aWZpY2F0ZUFyblwiKTtcbiAgICB9XG5cbiAgICBjb25zdCBkb21haW4gPSBuZXcgQXBwVGhlb3J5QXBpRG9tYWluKHRoaXMsIFwiRG9tYWluXCIsIHtcbiAgICAgIGRvbWFpbk5hbWU6IG9wdGlvbnMuZG9tYWluTmFtZSxcbiAgICAgIGNlcnRpZmljYXRlLFxuICAgICAgaHR0cEFwaTogdGhpcy5hcGksXG4gICAgICBzdGFnZTogb3B0aW9ucy5zdGFnZSA/PyB0aGlzLnN0YWdlLFxuICAgICAgaG9zdGVkWm9uZTogb3B0aW9ucy5ob3N0ZWRab25lLFxuICAgICAgYXBpTWFwcGluZ0tleTogb3B0aW9ucy5hcGlNYXBwaW5nS2V5LFxuICAgICAgY3JlYXRlQ25hbWU6IG9wdGlvbnMuY3JlYXRlQ25hbWUsXG4gICAgICByZWNvcmRUdGw6IG9wdGlvbnMucmVjb3JkVHRsLFxuICAgICAgbXV0dWFsVGxzQXV0aGVudGljYXRpb246IG9wdGlvbnMubXV0dWFsVGxzQXV0aGVudGljYXRpb24sXG4gICAgICBzZWN1cml0eVBvbGljeTogb3B0aW9ucy5zZWN1cml0eVBvbGljeSxcbiAgICAgIG5hbWluZ0NvbnRleHQsXG4gICAgfSk7XG4gICAgKHRoaXMgYXMgeyBkb21haW4/OiBBcHBUaGVvcnlBcGlEb21haW4gfSkuZG9tYWluID0gZG9tYWluO1xuICB9XG59XG5cbmNvbnN0IEVYUExJQ0lUX1JPVVRFX01FVEhPRFMgPSBuZXcgU2V0KFtcbiAgXCJBTllcIixcbiAgXCJERUxFVEVcIixcbiAgXCJHRVRcIixcbiAgXCJIRUFEXCIsXG4gIFwiT1BUSU9OU1wiLFxuICBcIlBBVENIXCIsXG4gIFwiUE9TVFwiLFxuICBcIlBVVFwiLFxuXSk7XG5cbmZ1bmN0aW9uIG5vcm1hbGl6ZUV4cGxpY2l0Um91dGVQYXRoKHZhbHVlOiBzdHJpbmcpOiBzdHJpbmcge1xuICBjb25zdCByb3V0ZVBhdGggPSBTdHJpbmcodmFsdWUgPz8gXCJcIikudHJpbSgpO1xuICBpZiAocm91dGVQYXRoID09PSBcIlwiIHx8ICFyb3V0ZVBhdGguc3RhcnRzV2l0aChcIi9cIikgfHwgKHJvdXRlUGF0aC5sZW5ndGggPiAxICYmIHJvdXRlUGF0aC5lbmRzV2l0aChcIi9cIikpKSB7XG4gICAgdGhyb3cgbmV3IEVycm9yKFxuICAgICAgYEFwcFRoZW9yeUh0dHBBcGk6IHJvdXRlcyBwYXRoIG11c3QgYmUgYW4gYWJzb2x1dGUgcGF0aCB3aXRoIG5vIHRyYWlsaW5nIHNsYXNoIChnb3QgJHtKU09OLnN0cmluZ2lmeSh2YWx1ZSl9KWAsXG4gICAgKTtcbiAgfVxuICBmb3IgKGNvbnN0IHNlZ21lbnQgb2Ygcm91dGVQYXRoLnNsaWNlKDEpLnNwbGl0KFwiL1wiKSkge1xuICAgIGlmIChzZWdtZW50ID09PSBcIlwiIHx8IHNlZ21lbnQgPT09IFwiLlwiIHx8IHNlZ21lbnQgPT09IFwiLi5cIikge1xuICAgICAgdGhyb3cgbmV3IEVycm9yKFxuICAgICAgICBgQXBwVGhlb3J5SHR0cEFwaTogcm91dGVzIHBhdGggbXVzdCBub3QgY29udGFpbiBlbXB0eSBvciBkb3Qgc2VnbWVudHMgKGdvdCAke0pTT04uc3RyaW5naWZ5KHZhbHVlKX0pYCxcbiAgICAgICk7XG4gICAgfVxuICB9XG4gIHJldHVybiByb3V0ZVBhdGg7XG59XG5cbmZ1bmN0aW9uIGV4cGxpY2l0Um91dGVBdXRob3JpemVyKHBvc3R1cmU/OiBBcHBUaGVvcnlIdHRwQXBpUm91dGVBdXRob3JpemVyKTogYXBpZ3d2Mi5JSHR0cFJvdXRlQXV0aG9yaXplciB7XG4gIGlmIChwb3N0dXJlID09PSB1bmRlZmluZWQpIHtcbiAgICByZXR1cm4gbmV3IGFwaWd3djIuSHR0cE5vbmVBdXRob3JpemVyKCk7XG4gIH1cbiAgc3dpdGNoIChwb3N0dXJlKSB7XG4gICAgY2FzZSBBcHBUaGVvcnlIdHRwQXBpUm91dGVBdXRob3JpemVyLklBTTpcbiAgICAgIHJldHVybiBuZXcgYXBpZ3d2MkF1dGhvcml6ZXJzLkh0dHBJYW1BdXRob3JpemVyKCk7XG4gICAgY2FzZSBBcHBUaGVvcnlIdHRwQXBpUm91dGVBdXRob3JpemVyLk5PTkU6XG4gICAgICByZXR1cm4gbmV3IGFwaWd3djIuSHR0cE5vbmVBdXRob3JpemVyKCk7XG4gICAgZGVmYXVsdDpcbiAgICAgIHRocm93IG5ldyBFcnJvcihcbiAgICAgICAgYEFwcFRoZW9yeUh0dHBBcGk6IHJvdXRlcyBhdXRob3JpemVyIG11c3QgYmUgQXBwVGhlb3J5SHR0cEFwaVJvdXRlQXV0aG9yaXplci5JQU0gb3IgLk5PTkUgKGdvdCAke0pTT04uc3RyaW5naWZ5KHBvc3R1cmUpfSlgLFxuICAgICAgKTtcbiAgfVxufVxuXG5mdW5jdGlvbiBjb25maWd1cmVSb3V0ZVNldHRpbmdzKFxuICBzdGFnZTogYXBpZ3d2Mi5JU3RhZ2UsXG4gIHNldHRpbmdzOiB7IFtyb3V0ZUtleTogc3RyaW5nXTogQXBwVGhlb3J5SHR0cEFwaVJvdXRlVGhyb3R0bGluZyB9LFxuICBlbWl0dGVkUm91dGVLZXlzOiBTZXQ8c3RyaW5nPixcbik6IHZvaWQge1xuICBjb25zdCBjZm5TdGFnZSA9IHN0YWdlLm5vZGUuZGVmYXVsdENoaWxkIGFzIGFwaWd3djIuQ2ZuU3RhZ2U7XG4gIGNvbnN0IG1hcHBlZDogeyBbcm91dGVLZXk6IHN0cmluZ106IHsgW3Byb3BlcnR5OiBzdHJpbmddOiBudW1iZXIgfSB9ID0ge307XG4gIGZvciAoY29uc3QgW3JvdXRlS2V5LCB2YWx1ZV0gb2YgT2JqZWN0LmVudHJpZXMoc2V0dGluZ3MpKSB7XG4gICAgaWYgKCFlbWl0dGVkUm91dGVLZXlzLmhhcyhyb3V0ZUtleSkpIHtcbiAgICAgIHRocm93IG5ldyBFcnJvcihcbiAgICAgICAgYEFwcFRoZW9yeUh0dHBBcGk6IHJvdXRlU2V0dGluZ3NbJHtKU09OLnN0cmluZ2lmeShyb3V0ZUtleSl9XSBkb2VzIG5vdCBtYXRjaCBhbnkgcm91dGUgdGhpcyBjb25zdHJ1Y3QgZW1pdHMgKGVtaXR0ZWQ6ICR7Wy4uLmVtaXR0ZWRSb3V0ZUtleXNdLnNvcnQoKS5tYXAoKGtleSkgPT4gSlNPTi5zdHJpbmdpZnkoa2V5KSkuam9pbihcIiwgXCIpfSlgLFxuICAgICAgKTtcbiAgICB9XG4gICAgY29uc3QgcmF0ZUxpbWl0ID0gdmFsdWUucmF0ZUxpbWl0O1xuICAgIGNvbnN0IGJ1cnN0TGltaXQgPSB2YWx1ZS5idXJzdExpbWl0O1xuICAgIGlmIChyYXRlTGltaXQgPT09IHVuZGVmaW5lZCAmJiBidXJzdExpbWl0ID09PSB1bmRlZmluZWQpIHtcbiAgICAgIHRocm93IG5ldyBFcnJvcihcbiAgICAgICAgYEFwcFRoZW9yeUh0dHBBcGk6IHJvdXRlU2V0dGluZ3NbJHtKU09OLnN0cmluZ2lmeShyb3V0ZUtleSl9XSByZXF1aXJlcyByYXRlTGltaXQgb3IgYnVyc3RMaW1pdGAsXG4gICAgICApO1xuICAgIH1cbiAgICBpZiAocmF0ZUxpbWl0ICE9PSB1bmRlZmluZWQgJiYgKCFOdW1iZXIuaXNGaW5pdGUocmF0ZUxpbWl0KSB8fCByYXRlTGltaXQgPD0gMCkpIHtcbiAgICAgIHRocm93IG5ldyBFcnJvcihcbiAgICAgICAgYEFwcFRoZW9yeUh0dHBBcGk6IHJvdXRlU2V0dGluZ3NbJHtKU09OLnN0cmluZ2lmeShyb3V0ZUtleSl9XS5yYXRlTGltaXQgbXVzdCBiZSBhIHBvc2l0aXZlIGZpbml0ZSBudW1iZXJgLFxuICAgICAgKTtcbiAgICB9XG4gICAgaWYgKGJ1cnN0TGltaXQgIT09IHVuZGVmaW5lZCAmJiAoIU51bWJlci5pc0Zpbml0ZShidXJzdExpbWl0KSB8fCBidXJzdExpbWl0IDw9IDApKSB7XG4gICAgICB0aHJvdyBuZXcgRXJyb3IoXG4gICAgICAgIGBBcHBUaGVvcnlIdHRwQXBpOiByb3V0ZVNldHRpbmdzWyR7SlNPTi5zdHJpbmdpZnkocm91dGVLZXkpfV0uYnVyc3RMaW1pdCBtdXN0IGJlIGEgcG9zaXRpdmUgZmluaXRlIG51bWJlcmAsXG4gICAgICApO1xuICAgIH1cbiAgICBjb25zdCBlbnRyeTogeyBbcHJvcGVydHk6IHN0cmluZ106IG51bWJlciB9ID0ge307XG4gICAgaWYgKHJhdGVMaW1pdCAhPT0gdW5kZWZpbmVkKSBlbnRyeVtcIlRocm90dGxpbmdSYXRlTGltaXRcIl0gPSByYXRlTGltaXQ7XG4gICAgaWYgKGJ1cnN0TGltaXQgIT09IHVuZGVmaW5lZCkgZW50cnlbXCJUaHJvdHRsaW5nQnVyc3RMaW1pdFwiXSA9IGJ1cnN0TGltaXQ7XG4gICAgbWFwcGVkW3JvdXRlS2V5XSA9IGVudHJ5O1xuICB9XG4gIGNmblN0YWdlLnJvdXRlU2V0dGluZ3MgPSBtYXBwZWQ7XG59XG5cbmZ1bmN0aW9uIGRlZmF1bHRBY2Nlc3NMb2dGb3JtYXQoKTogc3RyaW5nIHtcbiAgcmV0dXJuIEpTT04uc3RyaW5naWZ5KHtcbiAgICByZXF1ZXN0SWQ6IFwiJGNvbnRleHQucmVxdWVzdElkXCIsXG4gICAgaXA6IFwiJGNvbnRleHQuaWRlbnRpdHkuc291cmNlSXBcIixcbiAgICByZXF1ZXN0VGltZTogXCIkY29udGV4dC5yZXF1ZXN0VGltZVwiLFxuICAgIGh0dHBNZXRob2Q6IFwiJGNvbnRleHQuaHR0cE1ldGhvZFwiLFxuICAgIHJvdXRlS2V5OiBcIiRjb250ZXh0LnJvdXRlS2V5XCIsXG4gICAgc3RhdHVzOiBcIiRjb250ZXh0LnN0YXR1c1wiLFxuICAgIHByb3RvY29sOiBcIiRjb250ZXh0LnByb3RvY29sXCIsXG4gICAgcmVzcG9uc2VMZW5ndGg6IFwiJGNvbnRleHQucmVzcG9uc2VMZW5ndGhcIixcbiAgICBpbnRlZ3JhdGlvbkxhdGVuY3k6IFwiJGNvbnRleHQuaW50ZWdyYXRpb25MYXRlbmN5XCIsXG4gIH0pO1xufVxuXG4vKipcbiAqIEFwcGx5IHRoZSBzdGFuZGFyZCBsb2dnaW5nIHByb2ZpbGUncyBkZWZhdWx0LW9uIGFjY2VzcyBsb2dnaW5nLiBBbiBleHBsaWNpdFxuICogYGFjY2Vzc0xvZ2dpbmdgIHZhbHVlLCBpbmNsdWRpbmcgYGZhbHNlYCwgYWx3YXlzIHdpbnMuXG4gKi9cbmZ1bmN0aW9uIGVmZmVjdGl2ZVN0YWdlT3B0aW9ucyhcbiAgc3RhZ2U6IEFwcFRoZW9yeUh0dHBBcGlTdGFnZU9wdGlvbnMsXG4gIG5hbWluZ0NvbnRleHQ/OiBBcHBUaGVvcnlOYW1pbmdDb250ZXh0LFxuKTogQXBwVGhlb3J5SHR0cEFwaVN0YWdlT3B0aW9ucyB7XG4gIGlmIChuYW1pbmdDb250ZXh0Py5zdGFuZGFyZExvZ2dpbmcgPT09IHRydWUgJiYgc3RhZ2UuYWNjZXNzTG9nZ2luZyA9PT0gdW5kZWZpbmVkKSB7XG4gICAgcmV0dXJuIHsgLi4uc3RhZ2UsIGFjY2Vzc0xvZ2dpbmc6IHRydWUgfTtcbiAgfVxuICByZXR1cm4gc3RhZ2U7XG59XG4iXX0=