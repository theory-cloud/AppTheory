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
exports.AppTheoryRemoteMcpServer = void 0;
const JSII_RTTI_SYMBOL_1 = Symbol.for("jsii.rtti");
const aws_cdk_lib_1 = require("aws-cdk-lib");
const aws_apigateway_1 = require("aws-cdk-lib/aws-apigateway");
const dynamodb = __importStar(require("aws-cdk-lib/aws-dynamodb"));
const s3 = __importStar(require("aws-cdk-lib/aws-s3"));
const constructs_1 = require("constructs");
const rest_api_router_1 = require("./rest-api-router");
const mcp_paths_1 = require("./mcp-paths");
const mcp_route_algebra_1 = require("./mcp-route-algebra");
const logical_name_1 = require("./private/logical-name");
const string_utils_1 = require("./private/string-utils");
const STREAM_SPILL_INLINE_DEFAULT_BYTES = 32 * 1024;
const STREAM_SPILL_INLINE_SAFE_MAX_BYTES = 350 * 1024;
const STREAM_MAX_EVENT_DEFAULT_BYTES = 10 * 1024 * 1024;
/**
 * A Claude-first Remote MCP server construct that provisions:
 * - API Gateway REST API v1
 * - Streaming-enabled Lambda proxy integrations for `/mcp` (POST/GET) using
 *   Lambda response streaming (`/response-streaming-invocations`)
 * - Optional DynamoDB tables for sessions, streams, and task runtime state
 *
 * This construct is designed for MCP Streamable HTTP (2025-06-18).
 */
class AppTheoryRemoteMcpServer extends constructs_1.Construct {
    static [JSII_RTTI_SYMBOL_1] = { fqn: "@theory-cloud/apptheory-cdk.AppTheoryRemoteMcpServer", version: "7.10.0-rc.1" };
    /**
     * The underlying REST API router.
     */
    router;
    /**
     * The MCP endpoint URL or template (`.../mcp` or `.../mcp/{actor}`).
     */
    endpoint;
    /**
     * The route-derived RFC 9728 protected-resource metadata URL template.
     *
     * Derived from the same route model as `endpoint` through the shared MCP
     * route algebra: the algebra's resource-path → protected-resource-path
     * derivation applied to the transport resource path, mounted on the same
     * origin. With `actorPath` enabled this is a per-actor template such as
     * `https://{apiId}.execute-api.{region}.amazonaws.com/prod/.well-known/oauth-protected-resource/mcp/{actor}`;
     * otherwise it is the family-wide
     * `https://{apiId}.execute-api.{region}.amazonaws.com/prod/.well-known/oauth-protected-resource/mcp`.
     *
     * This is the construct's route-derived per-actor challenge surface. The
     * construct injects no environment variable (the framework-injected
     * `MCP_ENDPOINT` is retired), so pass this value into the adopter's own app
     * code and configure it as the runtime's bearer template option —
     * `oauth.RequireBearerTokenOptions{ResourceMetadataURLTemplate: ...}` (Go),
     * `requireBearerTokenMiddleware({ resourceMetadataURLTemplate: ... })`
     * (TypeScript), or
     * `RequireBearerTokenOptions(resource_metadata_url_template=...)` (Python) —
     * so the runtime resolves `{actor}` from the matched route and advertises a
     * matching `WWW-Authenticate` challenge. Passing it as a static
     * `ResourceMetadataURL` would advertise the literal `{actor}`.
     */
    protectedResourceMetadataUrl;
    /**
     * The DynamoDB session table (if enabled).
     */
    sessionTable;
    /**
     * The DynamoDB stream/event log table (if enabled).
     */
    streamTable;
    /**
     * The DynamoDB task runtime table (if enabled).
     */
    taskTable;
    /**
     * The S3 spill bucket for large stream event payloads (if stream storage is enabled).
     */
    streamSpillBucket;
    constructor(scope, id, props) {
        super(scope, id);
        // Fail closed on the transport's authorization posture. API Gateway's
        // default is an open method, so "no authorizer" used to synthesize a public
        // MCP transport silently. An adopter now states one of the two postures:
        // an authorizer, or the named public choice.
        const publicTransport = props.publicTransport === true;
        if (props.authorizer !== undefined && publicTransport) {
            throw new Error("AppTheoryRemoteMcpServer: authorizer and publicTransport: true are mutually exclusive; pass the authorizer for an authorizer-protected transport, or publicTransport: true for a deliberately unauthenticated one, never both");
        }
        if (props.authorizer === undefined && !publicTransport) {
            throw new Error("AppTheoryRemoteMcpServer refuses to synthesize an unauthenticated MCP transport: pass `authorizer` (an API Gateway IAuthorizer) to authorize the transport methods, or pass `publicTransport: true` to state explicitly that the transport is meant to be public");
        }
        const authorizationType = publicTransport ? aws_apigateway_1.AuthorizationType.NONE : props.authorizationType;
        this.router = new rest_api_router_1.AppTheoryRestApiRouter(this, "Api", {
            namingContext: props.namingContext,
            logicalName: props.namingContext ? (0, logical_name_1.defaultLogicalName)(this) : undefined,
            apiName: props.apiName,
            description: props.description,
            stage: props.stage,
            cors: props.cors,
            domain: props.domain,
            allowTestInvoke: props.allowTestInvoke,
            scopePermissionToMethod: props.scopePermissionToMethod,
            authorizer: props.authorizer,
            authorizationType,
        });
        const routeModel = remoteMcpRouteModel(props.actorPath);
        const transportPath = routeModel.resourcePath;
        // Streamable HTTP routes (streaming enabled for SSE delivery)
        this.router.addLambdaIntegration(transportPath, ["POST"], props.handler, { streaming: true });
        this.router.addLambdaIntegration(transportPath, ["GET"], props.handler, { streaming: true });
        this.router.addLambdaIntegration(transportPath, ["DELETE"], props.handler);
        if (props.actorPath) {
            this.router.addLambdaIntegration(routeModel.protectedResourcePath, ["GET"], props.handler);
            // ADV-1148-1: the per-actor route is advertised as `protectedResourceMetadataUrl`
            // (a URL template ending in `/mcp/{actor}`). No environment variable is injected,
            // so the adopter must wire the value explicitly in their own app code.
            aws_cdk_lib_1.Annotations.of(this).addWarning(`actorPath: true mounts the per-actor route "${routeModel.protectedResourcePath}" and advertises it via the "protectedResourceMetadataUrl" property. ` +
                "This construct injects no environment variable (the framework-injected MCP_ENDPOINT is retired), so pass \"protectedResourceMetadataUrl\" into your own app configuration and set it as the runtime's bearer template option: " +
                "Go oauth.RequireBearerTokenOptions{ResourceMetadataURLTemplate: ...}, " +
                "TypeScript requireBearerTokenMiddleware({ resourceMetadataURLTemplate: ... }), " +
                "Python RequireBearerTokenOptions(resource_metadata_url_template=...). " +
                "Without that wiring the protected per-actor route advertises only the bare \"Bearer\" challenge.");
        }
        if (props.enableWellKnownMcpDiscovery) {
            this.router.addLambdaIntegration("/.well-known/mcp.json", ["GET"], props.handler);
        }
        // Optional session table (matches runtime/mcp/session_dynamo.go schema)
        if (props.enableSessionTable) {
            const table = new dynamodb.Table(this, "SessionTable", {
                tableName: props.sessionTableName,
                billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
                partitionKey: { name: "sessionId", type: dynamodb.AttributeType.STRING },
                timeToLiveAttribute: "expiresAt",
                removalPolicy: aws_cdk_lib_1.RemovalPolicy.DESTROY,
                pointInTimeRecoverySpecification: {
                    pointInTimeRecoveryEnabled: true,
                },
                encryption: dynamodb.TableEncryption.AWS_MANAGED,
            });
            table.grantReadWriteData(props.handler);
            this.sessionTable = table;
        }
        if (this.sessionTable) {
            this.addEnvironment(props.handler, "MCP_SESSION_TABLE", this.sessionTable.tableName);
            this.addEnvironment(props.handler, "MCP_SESSION_TTL_MINUTES", String(props.sessionTtlMinutes ?? 60));
        }
        this.validateStreamSpillThresholds(props);
        // Optional stream/event log table (schema is opinionated but intentionally flexible)
        if (props.enableStreamTable) {
            const table = new dynamodb.Table(this, "StreamTable", {
                tableName: props.streamTableName,
                billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
                partitionKey: { name: "sessionId", type: dynamodb.AttributeType.STRING },
                sortKey: { name: "eventId", type: dynamodb.AttributeType.STRING },
                timeToLiveAttribute: "expiresAt",
                removalPolicy: aws_cdk_lib_1.RemovalPolicy.DESTROY,
                pointInTimeRecoverySpecification: {
                    pointInTimeRecoveryEnabled: true,
                },
                encryption: dynamodb.TableEncryption.AWS_MANAGED,
            });
            table.grantReadWriteData(props.handler);
            this.streamTable = table;
            const spillBucket = new s3.Bucket(this, "StreamSpillBucket", {
                blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
                encryption: s3.BucketEncryption.S3_MANAGED,
                enforceSSL: true,
                lifecycleRules: [
                    {
                        enabled: true,
                        expiration: aws_cdk_lib_1.Duration.days(streamSpillExpirationDays(props.streamTtlMinutes ?? 60)),
                    },
                ],
                removalPolicy: aws_cdk_lib_1.RemovalPolicy.DESTROY,
                autoDeleteObjects: true,
            });
            spillBucket.grantReadWrite(props.handler);
            this.streamSpillBucket = spillBucket;
        }
        if (this.streamTable) {
            this.addEnvironment(props.handler, "MCP_STREAM_TABLE", this.streamTable.tableName);
            this.addEnvironment(props.handler, "MCP_STREAM_TTL_MINUTES", String(props.streamTtlMinutes ?? 60));
            if (this.streamSpillBucket) {
                this.addEnvironment(props.handler, "MCP_STREAM_SPILL_BUCKET", this.streamSpillBucket.bucketName);
                this.addEnvironment(props.handler, "MCP_STREAM_SPILL_PREFIX", "mcp-stream-events");
                this.addEnvironment(props.handler, "MCP_STREAM_SPILL_INLINE_MAX_BYTES", String(props.streamSpillInlineMaxBytes ?? STREAM_SPILL_INLINE_DEFAULT_BYTES));
                this.addEnvironment(props.handler, "MCP_STREAM_MAX_EVENT_BYTES", String(props.streamMaxEventBytes ?? STREAM_MAX_EVENT_DEFAULT_BYTES));
            }
        }
        // Optional task table (matches runtime/mcp/task_dynamo.go schema)
        if (props.enableTaskTable) {
            const table = new dynamodb.Table(this, "TaskTable", {
                tableName: props.taskTableName,
                billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
                partitionKey: { name: "sessionId", type: dynamodb.AttributeType.STRING },
                sortKey: { name: "taskId", type: dynamodb.AttributeType.STRING },
                timeToLiveAttribute: "expiresAt",
                removalPolicy: aws_cdk_lib_1.RemovalPolicy.DESTROY,
                pointInTimeRecoverySpecification: {
                    pointInTimeRecoveryEnabled: true,
                },
                encryption: dynamodb.TableEncryption.AWS_MANAGED,
            });
            table.grantReadWriteData(props.handler);
            this.taskTable = table;
        }
        if (this.taskTable) {
            this.addEnvironment(props.handler, "MCP_TASK_TABLE", this.taskTable.tableName);
            this.addEnvironment(props.handler, "MCP_TASK_TTL_MINUTES", String(props.taskTtlMinutes ?? 10));
        }
        const stageName = props.stage?.stageName ?? "prod";
        const endpointOrigin = computeEndpointOrigin(this.router, stageName, props.domain);
        this.endpoint = `${endpointOrigin}${routeModel.resourcePath}`;
        this.protectedResourceMetadataUrl = `${endpointOrigin}${routeModel.protectedResourcePath}`;
    }
    /**
     * Add an environment variable to the Lambda function.
     * Uses addEnvironment if available (Function), otherwise no-op for imported functions.
     */
    addEnvironment(handler, key, value) {
        if ("addEnvironment" in handler && typeof handler.addEnvironment === "function") {
            handler.addEnvironment(key, value);
        }
    }
    validateStreamSpillThresholds(props) {
        const inlineMax = props.streamSpillInlineMaxBytes ?? STREAM_SPILL_INLINE_DEFAULT_BYTES;
        const eventMax = props.streamMaxEventBytes ?? STREAM_MAX_EVENT_DEFAULT_BYTES;
        if (!Number.isInteger(inlineMax) || inlineMax <= 0) {
            throw new Error("AppTheoryRemoteMcpServer: streamSpillInlineMaxBytes must be a positive integer");
        }
        if (inlineMax > STREAM_SPILL_INLINE_SAFE_MAX_BYTES) {
            throw new Error(`AppTheoryRemoteMcpServer: streamSpillInlineMaxBytes must be less than or equal to ${STREAM_SPILL_INLINE_SAFE_MAX_BYTES}`);
        }
        if (!Number.isInteger(eventMax) || eventMax <= 0) {
            throw new Error("AppTheoryRemoteMcpServer: streamMaxEventBytes must be a positive integer");
        }
        if (eventMax < inlineMax) {
            throw new Error("AppTheoryRemoteMcpServer: streamMaxEventBytes must be greater than or equal to streamSpillInlineMaxBytes");
        }
    }
}
exports.AppTheoryRemoteMcpServer = AppTheoryRemoteMcpServer;
function streamSpillExpirationDays(ttlMinutes) {
    if (!Number.isFinite(ttlMinutes) || ttlMinutes <= 0) {
        return 1;
    }
    return Math.max(1, Math.ceil(ttlMinutes / (24 * 60)));
}
/**
 * Build the route model from the shared MCP route-algebra surface.
 *
 * The protected-resource route is never hand-written: it is the algebra's
 * resource-path → protected-resource-path derivation, so the mounted metadata
 * route and the `protectedResourceMetadataUrl` template cannot drift. The
 * `{actor}` placeholder survives the derivation intact.
 */
function remoteMcpRouteModel(actorPath) {
    const resourcePath = actorPath
        ? `${mcp_paths_1.AppTheoryMcpPaths.MCP}/{actor}`
        : mcp_paths_1.AppTheoryMcpPaths.MCP;
    return {
        resourcePath,
        protectedResourcePath: mcp_route_algebra_1.AppTheoryMcpRouteAlgebra.protectedResourcePathFromMcpPath(resourcePath),
    };
}
function computeEndpointOrigin(router, stageName, domain) {
    if (!domain) {
        const stack = aws_cdk_lib_1.Stack.of(router);
        const stage = String(stageName ?? "").trim() || "prod";
        return `https://${router.api.restApiId}.execute-api.${stack.region}.${stack.urlSuffix}/${stage}`;
    }
    const basePath = (0, string_utils_1.trimRepeatedChar)(String(domain.basePath ?? "").trim(), "/");
    const prefix = basePath ? `/${basePath}` : "";
    return `https://${domain.domainName}${prefix}`;
}
//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoicmVtb3RlLW1jcC1zZXJ2ZXIuanMiLCJzb3VyY2VSb290IjoiIiwic291cmNlcyI6WyJyZW1vdGUtbWNwLXNlcnZlci50cyJdLCJuYW1lcyI6W10sIm1hcHBpbmdzIjoiOzs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7O0FBQUEsNkNBQTBFO0FBRTFFLCtEQUF3RjtBQUN4RixtRUFBcUQ7QUFFckQsdURBQXlDO0FBQ3pDLDJDQUF1QztBQUV2Qyx1REFLMkI7QUFDM0IsMkNBQWdEO0FBQ2hELDJEQUErRDtBQUMvRCx5REFBNEQ7QUFDNUQseURBQTBEO0FBRzFELE1BQU0saUNBQWlDLEdBQUcsRUFBRSxHQUFHLElBQUksQ0FBQztBQUNwRCxNQUFNLGtDQUFrQyxHQUFHLEdBQUcsR0FBRyxJQUFJLENBQUM7QUFDdEQsTUFBTSw4QkFBOEIsR0FBRyxFQUFFLEdBQUcsSUFBSSxHQUFHLElBQUksQ0FBQztBQXNQeEQ7Ozs7Ozs7O0dBUUc7QUFDSCxNQUFhLHdCQUF5QixTQUFRLHNCQUFTOztJQUNyRDs7T0FFRztJQUNhLE1BQU0sQ0FBeUI7SUFFL0M7O09BRUc7SUFDYSxRQUFRLENBQVM7SUFFakM7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7T0FzQkc7SUFDYSw0QkFBNEIsQ0FBUztJQUVyRDs7T0FFRztJQUNhLFlBQVksQ0FBbUI7SUFFL0M7O09BRUc7SUFDYSxXQUFXLENBQW1CO0lBRTlDOztPQUVHO0lBQ2EsU0FBUyxDQUFtQjtJQUU1Qzs7T0FFRztJQUNhLGlCQUFpQixDQUFjO0lBRS9DLFlBQVksS0FBZ0IsRUFBRSxFQUFVLEVBQUUsS0FBb0M7UUFDNUUsS0FBSyxDQUFDLEtBQUssRUFBRSxFQUFFLENBQUMsQ0FBQztRQUVqQixzRUFBc0U7UUFDdEUsNEVBQTRFO1FBQzVFLHlFQUF5RTtRQUN6RSw2Q0FBNkM7UUFDN0MsTUFBTSxlQUFlLEdBQUcsS0FBSyxDQUFDLGVBQWUsS0FBSyxJQUFJLENBQUM7UUFDdkQsSUFBSSxLQUFLLENBQUMsVUFBVSxLQUFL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LEVBQUUsQ0FBQyxDQUFDLElBQUksRUFBRSxFQUFFLEdBQUcsQ0FBQyxDQUFDO0lBQzdFLE1BQU0sTUFBTSxHQUFHLFFBQVEsQ0FBQyxDQUFDLENBQUMsSUFBSSxRQUFRLEVBQUUsQ0FBQyxDQUFDLENBQUMsRUFBRSxDQUFDO0lBQzlDLE9BQU8sV0FBVyxNQUFNLENBQUMsVUFBVSxHQUFHLE1BQU0sRUFBRSxDQUFDO0FBQ2pELENBQUMiLCJzb3VyY2VzQ29udGVudCI6WyJpbXBvcnQgeyBBbm5vdGF0aW9ucywgRHVyYXRpb24sIFJlbW92YWxQb2xpY3ksIFN0YWNrIH0gZnJvbSBcImF3cy1jZGstbGliXCI7XG5pbXBvcnQgdHlwZSAqIGFzIGFwaWdhdGV3YXkgZnJvbSBcImF3cy1jZGstbGliL2F3cy1hcGlnYXRld2F5XCI7XG5pbXBvcnQgeyBBdXRob3JpemF0aW9uVHlwZSBhcyBSZXN0QXV0aG9yaXphdGlvblR5cGUgfSBmcm9tIFwiYXdzLWNkay1saWIvYXdzLWFwaWdhdGV3YXlcIjtcbmltcG9ydCAqIGFzIGR5bmFtb2RiIGZyb20gXCJhd3MtY2RrLWxpYi9hd3MtZHluYW1vZGJcIjtcbmltcG9ydCB0eXBlICogYXMgbGFtYmRhIGZyb20gXCJhd3MtY2RrLWxpYi9hd3MtbGFtYmRhXCI7XG5pbXBvcnQgKiBhcyBzMyBmcm9tIFwiYXdzLWNkay1saWIvYXdzLXMzXCI7XG5pbXBvcnQgeyBDb25zdHJ1Y3QgfSBmcm9tIFwiY29uc3RydWN0c1wiO1xuXG5pbXBvcnQge1xuICBBcHBUaGVvcnlSZXN0QXBpUm91dGVyLFxuICB0eXBlIEFwcFRoZW9yeVJlc3RBcGlSb3V0ZXJDb3JzT3B0aW9ucyxcbiAgdHlwZSBBcHBUaGVvcnlSZXN0QXBpUm91dGVyRG9tYWluT3B0aW9ucyxcbiAgdHlwZSBBcHBUaGVvcnlSZXN0QXBpUm91dGVyU3RhZ2VPcHRpb25zLFxufSBmcm9tIFwiLi9yZXN0LWFwaS1yb3V0ZXJcIjtcbmltcG9ydCB7IEFwcFRoZW9yeU1jcFBhdGhzIH0gZnJvbSBcIi4vbWNwLXBhdGhzXCI7XG5pbXBvcnQgeyBBcHBUaGVvcnlNY3BSb3V0ZUFsZ2VicmEgfSBmcm9tIFwiLi9tY3Atcm91dGUtYWxnZWJyYVwiO1xuaW1wb3J0IHsgZGVmYXVsdExvZ2ljYWxOYW1lIH0gZnJvbSBcIi4vcHJpdmF0ZS9sb2dpY2FsLW5hbWVcIjtcbmltcG9ydCB7IHRyaW1SZXBlYXRlZENoYXIgfSBmcm9tIFwiLi9wcml2YXRlL3N0cmluZy11dGlsc1wiO1xuaW1wb3J0IHR5cGUgeyBBcHBUaGVvcnlOYW1pbmdDb250ZXh0IH0gZnJvbSBcIi4vbmFtaW5nLWNvbnRleHRcIjtcblxuY29uc3QgU1RSRUFNX1NQSUxMX0lOTElORV9ERUZBVUxUX0JZVEVTID0gMzIgKiAxMDI0O1xuY29uc3QgU1RSRUFNX1NQSUxMX0lOTElORV9TQUZFX01BWF9CWVRFUyA9IDM1MCAqIDEwMjQ7XG5jb25zdCBTVFJFQU1fTUFYX0VWRU5UX0RFRkFVTFRfQllURVMgPSAxMCAqIDEwMjQgKiAxMDI0O1xuXG4vKipcbiAqIFByb3BzIGZvciB0aGUgQXBwVGhlb3J5UmVtb3RlTWNwU2VydmVyIGNvbnN0cnVjdC5cbiAqXG4gKiBUaGlzIGNvbnN0cnVjdCBpcyBpbnRlbmRlZCBmb3IgQ2xhdWRlLWZpcnN0IFJlbW90ZSBNQ1AgZGVwbG95bWVudHM6XG4gKiAtIEFQSSBHYXRld2F5IFJFU1QgQVBJIHYxIChyZXF1aXJlZCBmb3IgcmVzcG9uc2Ugc3RyZWFtaW5nKVxuICogLSBTdHJlYW1hYmxlIEhUVFAgbW91bnQgYXQgYC9tY3BgIChQT1NUL0dFVC9ERUxFVEUpXG4gKi9cbmV4cG9ydCBpbnRlcmZhY2UgQXBwVGhlb3J5UmVtb3RlTWNwU2VydmVyUHJvcHMge1xuICAvKipcbiAgICogT3B0aW9uYWwgbmFtaW5nIGFuZCBsb2dnaW5nIGNvbnRleHQuXG4gICAqXG4gICAqIFRoZSBjb25zdHJ1Y3QgcGFzc2VzIGl0IHRvIHRoZSBSRVNUIEFQSSByb3V0ZXIgaXQgYnVpbGRzLCBzbyB0aGUgcm91dGVyXG4gICAqIGZvbGxvd3MgdGhlIHNhbWUgcnVsZXMgYXMgZXZlcnkgb3RoZXIgQXBwVGhlb3J5IFJFU1Qgc3VyZmFjZTogd2l0aCB0aGVcbiAgICogc3RhbmRhcmQgbG9nZ2luZyBwcm9maWxlIHRoZSBBUEkncyBhY2Nlc3MgbG9nZ2luZyBjb21lcyBmcm9tIHRoZSBjb250cmFjdCxcbiAgICogYW5kIHVuZGVyIGEgZGVyaXZlZCBuYW1pbmcgcHJvZmlsZSB0aGUgUkVTVCBjdXN0b20gZG9tYWluIHRha2VzIHRoZVxuICAgKiBTZWN1cml0eSBIdWIgQVBJR2F0ZXdheS4xMSBzZWN1cml0eSBwb2xpY3kgd2l0aCBgZW5kcG9pbnRBY2Nlc3NNb2RlOlxuICAgKiBTVFJJQ1RgLiBUaGUgcm91dGVyJ3MgbG9naWNhbCBuYW1lIGRlZmF1bHRzIHRvIHRoZSBrZWJhYi1jYXNlZCBjb25zdHJ1Y3RcbiAgICogaWQuXG4gICAqXG4gICAqIFdpdGggbm8gY29udGV4dCB0aGUgY29uc3RydWN0IHN5bnRoZXNpemVzIGV4YWN0bHkgYXMgYmVmb3JlLlxuICAgKlxuICAgKiBAZGVmYXVsdCB1bmRlZmluZWRcbiAgICovXG4gIHJlYWRvbmx5IG5hbWluZ0NvbnRleHQ/OiBBcHBUaGVvcnlOYW1pbmdDb250ZXh0O1xuXG4gIC8qKlxuICAgKiBUaGUgTGFtYmRhIGZ1bmN0aW9uIHRoYXQgaGFuZGxlcyBNQ1AgU3RyZWFtYWJsZSBIVFRQIHJlcXVlc3RzLlxuICAgKi9cbiAgcmVhZG9ubHkgaGFuZGxlcjogbGFtYmRhLklGdW5jdGlvbjtcblxuICAvKipcbiAgICogT3B0aW9uYWwgQVBJIG5hbWUuXG4gICAqIEBkZWZhdWx0IHVuZGVmaW5lZFxuICAgKi9cbiAgcmVhZG9ubHkgYXBpTmFtZT86IHN0cmluZztcblxuICAvKipcbiAgICogT3B0aW9uYWwgQVBJIGRlc2NyaXB0aW9uLlxuICAgKiBAZGVmYXVsdCB1bmRlZmluZWRcbiAgICovXG4gIHJlYWRvbmx5IGRlc2NyaXB0aW9uPzogc3RyaW5nO1xuXG4gIC8qKlxuICAgKiBTdGFnZSBjb25maWd1cmF0aW9uLlxuICAgKiBAZGVmYXVsdCB1bmRlZmluZWQgKHJvdXRlciBkZWZhdWx0cyBhcHBsaWVkKVxuICAgKi9cbiAgcmVhZG9ubHkgc3RhZ2U/OiBBcHBUaGVvcnlSZXN0QXBpUm91dGVyU3RhZ2VPcHRpb25zO1xuXG4gIC8qKlxuICAgKiBDT1JTIGNvbmZpZ3VyYXRpb24gZm9yIHRoZSBSRVNUIEFQSS5cbiAgICpcbiAgICogTm90ZTogRm9yIGJyb3dzZXIgY2xpZW50cywgeW91ciBMYW1iZGEgaGFuZGxlciBzdGlsbCBuZWVkcyB0byBlbWl0XG4gICAqIHRoZSBhcHByb3ByaWF0ZSBgQWNjZXNzLUNvbnRyb2wtQWxsb3ctT3JpZ2luYCBoZWFkZXJzLlxuICAgKlxuICAgKiBAZGVmYXVsdCB1bmRlZmluZWQgKG5vIENPUlMgcHJlZmxpZ2h0KVxuICAgKi9cbiAgcmVhZG9ubHkgY29ycz86IGJvb2xlYW4gfCBBcHBUaGVvcnlSZXN0QXBpUm91dGVyQ29yc09wdGlvbnM7XG5cbiAgLyoqXG4gICAqIE9wdGlvbmFsIGN1c3RvbSBkb21haW4gY29uZmlndXJhdGlvbi5cbiAgICogQGRlZmF1bHQgdW5kZWZpbmVkXG4gICAqL1xuICByZWFkb25seSBkb21haW4/OiBBcHBUaGVvcnlSZXN0QXBpUm91dGVyRG9tYWluT3B0aW9ucztcblxuICAvKipcbiAgICogV2hldGhlciBBUEkgR2F0ZXdheSBjb25zb2xlIHRlc3QgaW52b2NhdGlvbnMgc2hvdWxkIGJlIGdyYW50ZWQgTGFtYmRhIGludm9rZSBwZXJtaXNzaW9ucy5cbiAgICpcbiAgICogV2hlbiBmYWxzZSwgdGhlIGNvbnN0cnVjdCBzdXBwcmVzc2VzIHRoZSBleHRyYSBgdGVzdC1pbnZva2Utc3RhZ2VgIExhbWJkYSBwZXJtaXNzaW9uc1xuICAgKiB0aGF0IENESyBhZGRzIGZvciBlYWNoIFJFU1QgQVBJIG1ldGhvZC4gVGhpcyByZWR1Y2VzIExhbWJkYSByZXNvdXJjZSBwb2xpY3kgc2l6ZSB3aGlsZVxuICAgKiBwcmVzZXJ2aW5nIGRlcGxveWVkLXN0YWdlIGludm9rZSBwZXJtaXNzaW9ucy5cbiAgICpcbiAgICogQGRlZmF1bHQgdHJ1ZVxuICAgKi9cbiAgcmVhZG9ubHkgYWxsb3dUZXN0SW52b2tlPzogYm9vbGVhbjtcblxuICAvKipcbiAgICogV2hldGhlciBMYW1iZGEgaW52b2tlIHBlcm1pc3Npb25zIHNob3VsZCBiZSBzY29wZWQgdG8gaW5kaXZpZHVhbCBSRVNUIEFQSSBtZXRob2RzLlxuICAgKlxuICAgKiBXaGVuIGZhbHNlLCB0aGUgY29uc3RydWN0IGdyYW50cyBvbmUgQVBJLXNjb3BlZCBpbnZva2UgcGVybWlzc2lvbiBwZXIgTGFtYmRhIGluc3RlYWQgb2ZcbiAgICogb25lIHBlcm1pc3Npb24gcGVyIG1ldGhvZC9wYXRoIHBhaXIuIFRoaXMgaXMgdGhlIHNjYWxhYmxlIGNob2ljZSBmb3IgbGFyZ2UgUmVtb3RlIE1DUFxuICAgKiByb3V0ZSBidW5kbGVzIHRoYXQgc2hhcmUgb25lIGhhbmRsZXIuXG4gICAqXG4gICAqIEBkZWZhdWx0IHRydWVcbiAgICovXG4gIHJlYWRvbmx5IHNjb3BlUGVybWlzc2lvblRvTWV0aG9kPzogYm9vbGVhbjtcblxuICAvKipcbiAgICogRW5hYmxlIHBlci1hY3RvciBNQ1AgZW5kcG9pbnQgYnVuZGxlcy5cbiAgICpcbiAgICogV2hlbiBlbmFibGVkLCB0aGUgY29uc3RydWN0IG1vdW50cyB0aGUgdHJhbnNwb3J0IGF0IGAvbWNwL3thY3Rvcn1gIGFuZFxuICAgKiBjby1yZWdpc3RlcnMgdGhlIFJGQyA5NzI4IGRpc2NvdmVyeSByb3V0ZSBhdFxuICAgKiBgLy53ZWxsLWtub3duL29hdXRoLXByb3RlY3RlZC1yZXNvdXJjZS9tY3Ave2FjdG9yfWAuXG4gICAqXG4gICAqIFRoZSBwdWJsaWMgYGVuZHBvaW50YCBhbmQgYHByb3RlY3RlZFJlc291cmNlTWV0YWRhdGFVcmxgIHRoZW4gYmVjb21lIHJvdXRlXG4gICAqIHRlbXBsYXRlcyBlbmRpbmcgaW4gYC9tY3Ave2FjdG9yfWAgYW5kXG4gICAqIGAvLndlbGwta25vd24vb2F1dGgtcHJvdGVjdGVkLXJlc291cmNlL21jcC97YWN0b3J9YCByZXNwZWN0aXZlbHkuIEJvdGggYXJlXG4gICAqIGRlcml2ZWQgZnJvbSB0aGUgc2FtZSByb3V0ZSBtb2RlbCB0aHJvdWdoIHRoZSBzaGFyZWQgTUNQIHJvdXRlIGFsZ2VicmEuXG4gICAqXG4gICAqIEBkZWZhdWx0IGZhbHNlXG4gICAqL1xuICByZWFkb25seSBhY3RvclBhdGg/OiBib29sZWFuO1xuXG4gIC8qKlxuICAgKiBSZWdpc3RlciBgR0VUIC8ud2VsbC1rbm93bi9tY3AuanNvbmAgYW5kIHJvdXRlIGl0IHRvIHRoZSBoYW5kbGVyLlxuICAgKlxuICAgKiBUaGlzIGxldHMgdGhlIGNvbnN0cnVjdCBvd24gdGhlIGZpbmFsIE1DUCBkaXNjb3Zlcnkgcm91dGUgYWxvbmdzaWRlIHRoZVxuICAgKiB0cmFuc3BvcnQgYW5kIHByb3RlY3RlZC1yZXNvdXJjZSBtZXRhZGF0YSByb3V0ZXMuIFRoZSBoYW5kbGVyIHJlbWFpbnNcbiAgICogcmVzcG9uc2libGUgZm9yIHNlcnZpbmcgdGhlIGRpc2NvdmVyeSBkb2N1bWVudCBjb250ZW50LlxuICAgKlxuICAgKiBAZGVmYXVsdCBmYWxzZVxuICAgKi9cbiAgcmVhZG9ubHkgZW5hYmxlV2VsbEtub3duTWNwRGlzY292ZXJ5PzogYm9vbGVhbjtcblxuICAvKipcbiAgICogQ3JlYXRlIGEgRHluYW1vREIgdGFibGUgZm9yIE1DUCBzZXNzaW9uIHN0b3JhZ2UuXG4gICAqIEBkZWZhdWx0IGZhbHNlXG4gICAqL1xuICByZWFkb25seSBlbmFibGVTZXNzaW9uVGFibGU/OiBib29sZWFuO1xuXG4gIC8qKlxuICAgKiBTZXNzaW9uIER5bmFtb0RCIHRhYmxlIG5hbWUgKG9ubHkgdXNlZCB3aGVuIGVuYWJsZVNlc3Npb25UYWJsZSBpcyB0cnVlKS5cbiAgICogQGRlZmF1bHQgdW5kZWZpbmVkIChhdXRvLWdlbmVyYXRlZClcbiAgICovXG4gIHJlYWRvbmx5IHNlc3Npb25UYWJsZU5hbWU/OiBzdHJpbmc7XG5cbiAgLyoqXG4gICAqIFNlc3Npb24gVFRMIGluIG1pbnV0ZXMgKGV4cG9zZWQgdG8gdGhlIGhhbmRsZXIgYXMgTUNQX1NFU1NJT05fVFRMX01JTlVURVMpLlxuICAgKiBAZGVmYXVsdCA2MFxuICAgKi9cbiAgcmVhZG9ubHkgc2Vzc2lvblR0bE1pbnV0ZXM/OiBudW1iZXI7XG5cbiAgLyoqXG4gICAqIENyZWF0ZSBhIER5bmFtb0RCIHRhYmxlIGZvciBzdHJlYW0vZXZlbnQgbG9nIHN0b3JhZ2UuXG4gICAqXG4gICAqIFRoaXMgaXMgaW50ZW5kZWQgZm9yIGR1cmFibGUgcmVzdW1hYmxlIFNTRSBpbXBsZW1lbnRhdGlvbnMgd2hlcmUgc3RyZWFtXG4gICAqIGV2ZW50cyBtdXN0IHN1cnZpdmUgTGFtYmRhIGNvbnRhaW5lciByZWN5Y2xpbmcuXG4gICAqXG4gICAqIEBkZWZhdWx0IGZhbHNlXG4gICAqL1xuICByZWFkb25seSBlbmFibGVTdHJlYW1UYWJsZT86IGJvb2xlYW47XG5cbiAgLyoqXG4gICAqIFN0cmVhbSBEeW5hbW9EQiB0YWJsZSBuYW1lIChvbmx5IHVzZWQgd2hlbiBlbmFibGVTdHJlYW1UYWJsZSBpcyB0cnVlKS5cbiAgICogQGRlZmF1bHQgdW5kZWZpbmVkIChhdXRvLWdlbmVyYXRlZClcbiAgICovXG4gIHJlYWRvbmx5IHN0cmVhbVRhYmxlTmFtZT86IHN0cmluZztcblxuICAvKipcbiAgICogU3RyZWFtL2V2ZW50IFRUTCBpbiBtaW51dGVzIChleHBvc2VkIHRvIHRoZSBoYW5kbGVyIGFzIE1DUF9TVFJFQU1fVFRMX01JTlVURVMpLlxuICAgKiBAZGVmYXVsdCA2MFxuICAgKi9cbiAgcmVhZG9ubHkgc3RyZWFtVHRsTWludXRlcz86IG51bWJlcjtcblxuICAvKipcbiAgICogQ3JlYXRlIGEgRHluYW1vREIgdGFibGUgZm9yIE1DUCB0YXNrIHJ1bnRpbWUgc3RhdGUuXG4gICAqXG4gICAqIFRhc2sgc3RhdGUgaXMgc2Vzc2lvbi1zY29wZWQgYW5kIGR1cmFibGUgc28gdGFzay1hdWdtZW50ZWQgdG9vbCBleGVjdXRpb25cbiAgICogY2FuIHN1cnZpdmUgTGFtYmRhIGNvbnRhaW5lciByZWN5Y2xpbmcgd2hpbGUgcHJlc2VydmluZyBBcHBUaGVvcnknc1xuICAgKiBmYWlsLWNsb3NlZCBzZXNzaW9uIGJvdW5kYXJ5LlxuICAgKlxuICAgKiBAZGVmYXVsdCBmYWxzZVxuICAgKi9cbiAgcmVhZG9ubHkgZW5hYmxlVGFza1RhYmxlPzogYm9vbGVhbjtcblxuICAvKipcbiAgICogVGFzayBEeW5hbW9EQiB0YWJsZSBuYW1lIChvbmx5IHVzZWQgd2hlbiBlbmFibGVUYXNrVGFibGUgaXMgdHJ1ZSkuXG4gICAqIEBkZWZhdWx0IHVuZGVmaW5lZCAoYXV0by1nZW5lcmF0ZWQpXG4gICAqL1xuICByZWFkb25seSB0YXNrVGFibGVOYW1lPzogc3RyaW5nO1xuXG4gIC8qKlxuICAgKiBUYXNrIFRUTCBpbiBtaW51dGVzIChleHBvc2VkIHRvIHRoZSBoYW5kbGVyIGFzIE1DUF9UQVNLX1RUTF9NSU5VVEVTKS5cbiAgICogQGRlZmF1bHQgMTBcbiAgICovXG4gIHJlYWRvbmx5IHRhc2tUdGxNaW51dGVzPzogbnVtYmVyO1xuXG4gIC8qKlxuICAgKiBJbmxpbmUgYnl0ZSB0aHJlc2hvbGQgZm9yIE1DUCBzdHJlYW0gZXZlbnRzIGJlZm9yZSBBcHBUaGVvcnkgc3BpbGxzIHRoZVxuICAgKiBsb2dpY2FsIGV2ZW50IHBheWxvYWQgdG8gdGhlIG1hbmFnZWQgUzMgc3BpbGwgYnVja2V0LlxuICAgKlxuICAgKiBUaGlzIGlzIGEgc3RvcmFnZSB0aHJlc2hvbGQgb25seS4gTUNQIGNsaWVudHMgc3RpbGwgcmVjZWl2ZSBvbmUgbG9naWNhbFxuICAgKiBKU09OLVJQQyByZXNwb25zZSBldmVudCBhbmQgcmVwbGF5IGNvbnRpbnVlcyB0byB1c2UgTGFzdC1FdmVudC1JRC4gVGhlXG4gICAqIHZhbHVlIG11c3Qgbm90IGV4Y2VlZCBBcHBUaGVvcnkncyBEeW5hbW9EQi1zYWZlIGlubGluZSBjZWlsaW5nIG9mIDM1ODQwMFxuICAgKiBieXRlcy5cbiAgICpcbiAgICogQGRlZmF1bHQgMzI3NjhcbiAgICovXG4gIHJlYWRvbmx5IHN0cmVhbVNwaWxsSW5saW5lTWF4Qnl0ZXM/OiBudW1iZXI7XG5cbiAgLyoqXG4gICAqIEhhcmQgbWF4aW11bSBieXRlIHNpemUgZm9yIGEgc2luZ2xlIGxvZ2ljYWwgTUNQIHN0cmVhbSBldmVudC5cbiAgICpcbiAgICogRXZlbnRzIG92ZXIgdGhpcyBzaXplIGZhaWwgY2xvc2VkIHdpdGggYSBzdGFibGUgc3RyZWFtIGRlbGl2ZXJ5IGVycm9yXG4gICAqIHJhdGhlciB0aGFuIHRpbWluZyBvdXQgYWZ0ZXIgYSBmYWlsZWQgcGVyc2lzdGVuY2UgYXBwZW5kLlxuICAgKlxuICAgKiBAZGVmYXVsdCAxMDQ4NTc2MFxuICAgKi9cbiAgcmVhZG9ubHkgc3RyZWFtTWF4RXZlbnRCeXRlcz86IG51bWJlcjtcblxuICAvKipcbiAgICogT3B0aW9uYWwgQVBJIEdhdGV3YXkgYXV0aG9yaXplciBhcHBsaWVkIHRvIHRoZSBNQ1Agcm91dGVzLlxuICAgKlxuICAgKiBUaGlzIGFkZHMgZWRnZS1sZXZlbCBhdXRob3JpemF0aW9uIGluIGZyb250IG9mIHRoZSBMYW1iZGEgaGFuZGxlci4gSXQgZG9lc1xuICAgKiBub3QgcmVwbGFjZSB0aGUgYXBwLWxldmVsIE9BdXRoIG1pZGRsZXdhcmUsIHdoaWNoIHN0aWxsIG93bnMgdGhlIFJGQyA5NzI4XG4gICAqIGRpc2NvdmVyeSBjaGFsbGVuZ2UgYW5kIGJlYXJlci10b2tlbiB2YWxpZGF0aW9uLlxuICAgKlxuICAgKiBUaGUgY29uc3RydWN0IGZhaWxzIGNsb3NlZDogcGFzcyB0aGlzLCBvciBgcHVibGljVHJhbnNwb3J0OiB0cnVlYC4gVGhlcmUgaXNcbiAgICogbm8gc2lsZW50IGRlZmF1bHQsIGJlY2F1c2UgQVBJIEdhdGV3YXkncyBkZWZhdWx0IGlzIGFuIG9wZW4gbWV0aG9kLCBzbyBhblxuICAgKiBNQ1AgdHJhbnNwb3J0IGJlaGluZCBubyBlZGdlIGNvbnRyb2wgd291bGQgYmUgYSBzZXJ2ZXIgYW55b25lIG9uIHRoZVxuICAgKiBpbnRlcm5ldCBjYW4gZHJpdmUuXG4gICAqXG4gICAqIEBkZWZhdWx0IHVuZGVmaW5lZCAocmVxdWlyZXMgYHB1YmxpY1RyYW5zcG9ydDogdHJ1ZWApXG4gICAqL1xuICByZWFkb25seSBhdXRob3JpemVyPzogYXBpZ2F0ZXdheS5JQXV0aG9yaXplcjtcblxuICAvKipcbiAgICogV2hldGhlciB0aGUgTUNQIHRyYW5zcG9ydCBpcyBkZWxpYmVyYXRlbHkgcHVibGljLlxuICAgKlxuICAgKiBUaGlzIGlzIHRoZSBuYW1lZCBwdWJsaWMgY2hvaWNlIHRoZSBjb25zdHJ1Y3QgcmVxdWlyZXMgd2hlbiBubyBgYXV0aG9yaXplcmBcbiAgICogaXMgcGFzc2VkLiBTZXQgaXQgdG8gYHRydWVgIG9ubHkgZm9yIGEgdHJhbnNwb3J0IHRoYXQgaXMgbWVhbnQgdG8gYmVcbiAgICogcmVhY2hhYmxlIHdpdGhvdXQgQVBJIEdhdGV3YXkgYXV0aG9yaXphdGlvbiDigJQgYSBsb2NhbCBoYXJuZXNzLCBhIHB1YmxpY1xuICAgKiBkZW1vLCBvciBhbiBlbmRwb2ludCB3aG9zZSBvbmx5IGNvbnRyb2wgaXMgdGhlIHJ1bnRpbWUncyBvd24gYmVhcmVyXG4gICAqIG1pZGRsZXdhcmUuIFRoZSBtZXRob2RzIHRoZW4gc3ludGhlc2l6ZSBgQXV0aG9yaXphdGlvblR5cGUuTk9ORWAsIGV4YWN0bHlcbiAgICogYXMgYSBwdWJsaWMgZGVwbG95bWVudCBuZWVkcywgYW5kIHRoZSBkZXBsb3ltZW50IHNheXMgc28gaW4gb25lIHBsYWNlIGFcbiAgICogcmV2aWV3ZXIgY2FuIGdyZXAgZm9yLlxuICAgKlxuICAgKiBNdXR1YWxseSBleGNsdXNpdmUgd2l0aCBgYXV0aG9yaXplcmA6IGEgdHJhbnNwb3J0IHRoYXQgY2FycmllcyBhbiBhdXRob3JpemVyXG4gICAqIGlzIG5vdCBwdWJsaWMsIGFuZCBwYXNzaW5nIGJvdGggaXMgYSBjb250cmFkaWN0aW9uIHRoZSBjb25zdHJ1Y3QgcmVmdXNlcy5cbiAgICpcbiAgICogQGRlZmF1bHQgZmFsc2VcbiAgICovXG4gIHJlYWRvbmx5IHB1YmxpY1RyYW5zcG9ydD86IGJvb2xlYW47XG5cbiAgLyoqXG4gICAqIE9wdGlvbmFsIEFQSSBHYXRld2F5IGF1dGhvcml6YXRpb24gdHlwZSBmb3IgdGhlIE1DUCByb3V0ZXMuXG4gICAqXG4gICAqIFVzdWFsbHkgb21pdHRlZDogd2hlbiBgYXV0aG9yaXplcmAgaXMgc2V0LCBBUEkgR2F0ZXdheSBkZXJpdmVzIHRoZSB0eXBlXG4gICAqIGZyb20gdGhlIGF1dGhvcml6ZXIgaXRzZWxmLiBTZXQgdGhpcyBleHBsaWNpdGx5IHRvIG92ZXJyaWRlIHRoYXQgaW5mZXJlbmNlLlxuICAgKlxuICAgKiBAZGVmYXVsdCB1bmRlZmluZWQgKGRlcml2ZWQgZnJvbSBgYXV0aG9yaXplcmAsIG9yIGBOT05FYCB3aGVuIGBwdWJsaWNUcmFuc3BvcnRgIGlzIHRydWUpXG4gICAqL1xuICByZWFkb25seSBhdXRob3JpemF0aW9uVHlwZT86IGFwaWdhdGV3YXkuQXV0aG9yaXphdGlvblR5cGU7XG59XG5cbi8qKlxuICogQSBDbGF1ZGUtZmlyc3QgUmVtb3RlIE1DUCBzZXJ2ZXIgY29uc3RydWN0IHRoYXQgcHJvdmlzaW9uczpcbiAqIC0gQVBJIEdhdGV3YXkgUkVTVCBBUEkgdjFcbiAqIC0gU3RyZWFtaW5nLWVuYWJsZWQgTGFtYmRhIHByb3h5IGludGVncmF0aW9ucyBmb3IgYC9tY3BgIChQT1NUL0dFVCkgdXNpbmdcbiAqICAgTGFtYmRhIHJlc3BvbnNlIHN0cmVhbWluZyAoYC9yZXNwb25zZS1zdHJlYW1pbmctaW52b2NhdGlvbnNgKVxuICogLSBPcHRpb25hbCBEeW5hbW9EQiB0YWJsZXMgZm9yIHNlc3Npb25zLCBzdHJlYW1zLCBhbmQgdGFzayBydW50aW1lIHN0YXRlXG4gKlxuICogVGhpcyBjb25zdHJ1Y3QgaXMgZGVzaWduZWQgZm9yIE1DUCBTdHJlYW1hYmxlIEhUVFAgKDIwMjUtMDYtMTgpLlxuICovXG5leHBvcnQgY2xhc3MgQXBwVGhlb3J5UmVtb3RlTWNwU2VydmVyIGV4dGVuZHMgQ29uc3RydWN0IHtcbiAgLyoqXG4gICAqIFRoZSB1bmRlcmx5aW5nIFJFU1QgQVBJIHJvdXRlci5cbiAgICovXG4gIHB1YmxpYyByZWFkb25seSByb3V0ZXI6IEFwcFRoZW9yeVJlc3RBcGlSb3V0ZXI7XG5cbiAgLyoqXG4gICAqIFRoZSBNQ1AgZW5kcG9pbnQgVVJMIG9yIHRlbXBsYXRlIChgLi4uL21jcGAgb3IgYC4uLi9tY3Ave2FjdG9yfWApLlxuICAgKi9cbiAgcHVibGljIHJlYWRvbmx5IGVuZHBvaW50OiBzdHJpbmc7XG5cbiAgLyoqXG4gICAqIFRoZSByb3V0ZS1kZXJpdmVkIFJGQyA5NzI4IHByb3RlY3RlZC1yZXNvdXJjZSBtZXRhZGF0YSBVUkwgdGVtcGxhdGUuXG4gICAqXG4gICAqIERlcml2ZWQgZnJvbSB0aGUgc2FtZSByb3V0ZSBtb2RlbCBhcyBgZW5kcG9pbnRgIHRocm91Z2ggdGhlIHNoYXJlZCBNQ1BcbiAgICogcm91dGUgYWxnZWJyYTogdGhlIGFsZ2VicmEncyByZXNvdXJjZS1wYXRoIOKGkiBwcm90ZWN0ZWQtcmVzb3VyY2UtcGF0aFxuICAgKiBkZXJpdmF0aW9uIGFwcGxpZWQgdG8gdGhlIHRyYW5zcG9ydCByZXNvdXJjZSBwYXRoLCBtb3VudGVkIG9uIHRoZSBzYW1lXG4gICAqIG9yaWdpbi4gV2l0aCBgYWN0b3JQYXRoYCBlbmFibGVkIHRoaXMgaXMgYSBwZXItYWN0b3IgdGVtcGxhdGUgc3VjaCBhc1xuICAgKiBgaHR0cHM6Ly97YXBpSWR9LmV4ZWN1dGUtYXBpLntyZWdpb259LmFtYXpvbmF3cy5jb20vcHJvZC8ud2VsbC1rbm93bi9vYXV0aC1wcm90ZWN0ZWQtcmVzb3VyY2UvbWNwL3thY3Rvcn1gO1xuICAgKiBvdGhlcndpc2UgaXQgaXMgdGhlIGZhbWlseS13aWRlXG4gICAqIGBodHRwczovL3thcGlJZH0uZXhlY3V0ZS1hcGkue3JlZ2lvbn0uYW1hem9uYXdzLmNvbS9wcm9kLy53ZWxsLWtub3duL29hdXRoLXByb3RlY3RlZC1yZXNvdXJjZS9tY3BgLlxuICAgKlxuICAgKiBUaGlzIGlzIHRoZSBjb25zdHJ1Y3QncyByb3V0ZS1kZXJpdmVkIHBlci1hY3RvciBjaGFsbGVuZ2Ugc3VyZmFjZS4gVGhlXG4gICAqIGNvbnN0cnVjdCBpbmplY3RzIG5vIGVudmlyb25tZW50IHZhcmlhYmxlICh0aGUgZnJhbWV3b3JrLWluamVjdGVkXG4gICAqIGBNQ1BfRU5EUE9JTlRgIGlzIHJldGlyZWQpLCBzbyBwYXNzIHRoaXMgdmFsdWUgaW50byB0aGUgYWRvcHRlcidzIG93biBhcHBcbiAgICogY29kZSBhbmQgY29uZmlndXJlIGl0IGFzIHRoZSBydW50aW1lJ3MgYmVhcmVyIHRlbXBsYXRlIG9wdGlvbiDigJRcbiAgICogYG9hdXRoLlJlcXVpcmVCZWFyZXJUb2tlbk9wdGlvbnN7UmVzb3VyY2VNZXRhZGF0YVVSTFRlbXBsYXRlOiAuLi59YCAoR28pLFxuICAgKiBgcmVxdWlyZUJlYXJlclRva2VuTWlkZGxld2FyZSh7IHJlc291cmNlTWV0YWRhdGFVUkxUZW1wbGF0ZTogLi4uIH0pYFxuICAgKiAoVHlwZVNjcmlwdCksIG9yXG4gICAqIGBSZXF1aXJlQmVhcmVyVG9rZW5PcHRpb25zKHJlc291cmNlX21ldGFkYXRhX3VybF90ZW1wbGF0ZT0uLi4pYCAoUHl0aG9uKSDigJRcbiAgICogc28gdGhlIHJ1bnRpbWUgcmVzb2x2ZXMgYHthY3Rvcn1gIGZyb20gdGhlIG1hdGNoZWQgcm91dGUgYW5kIGFkdmVydGlzZXMgYVxuICAgKiBtYXRjaGluZyBgV1dXLUF1dGhlbnRpY2F0ZWAgY2hhbGxlbmdlLiBQYXNzaW5nIGl0IGFzIGEgc3RhdGljXG4gICAqIGBSZXNvdXJjZU1ldGFkYXRhVVJMYCB3b3VsZCBhZHZlcnRpc2UgdGhlIGxpdGVyYWwgYHthY3Rvcn1gLlxuICAgKi9cbiAgcHVibGljIHJlYWRvbmx5IHByb3RlY3RlZFJlc291cmNlTWV0YWRhdGFVcmw6IHN0cmluZztcblxuICAvKipcbiAgICogVGhlIER5bmFtb0RCIHNlc3Npb24gdGFibGUgKGlmIGVuYWJsZWQpLlxuICAgKi9cbiAgcHVibGljIHJlYWRvbmx5IHNlc3Npb25UYWJsZT86IGR5bmFtb2RiLklUYWJsZTtcblxuICAvKipcbiAgICogVGhlIER5bmFtb0RCIHN0cmVhbS9ldmVudCBsb2cgdGFibGUgKGlmIGVuYWJsZWQpLlxuICAgKi9cbiAgcHVibGljIHJlYWRvbmx5IHN0cmVhbVRhYmxlPzogZHluYW1vZGIuSVRhYmxlO1xuXG4gIC8qKlxuICAgKiBUaGUgRHluYW1vREIgdGFzayBydW50aW1lIHRhYmxlIChpZiBlbmFibGVkKS5cbiAgICovXG4gIHB1YmxpYyByZWFkb25seSB0YXNrVGFibGU/OiBkeW5hbW9kYi5JVGFibGU7XG5cbiAgLyoqXG4gICAqIFRoZSBTMyBzcGlsbCBidWNrZXQgZm9yIGxhcmdlIHN0cmVhbSBldmVudCBwYXlsb2FkcyAoaWYgc3RyZWFtIHN0b3JhZ2UgaXMgZW5hYmxlZCkuXG4gICAqL1xuICBwdWJsaWMgcmVhZG9ubHkgc3RyZWFtU3BpbGxCdWNrZXQ/OiBzMy5JQnVja2V0O1xuXG4gIGNvbnN0cnVjdG9yKHNjb3BlOiBDb25zdHJ1Y3QsIGlkOiBzdHJpbmcsIHByb3BzOiBBcHBUaGVvcnlSZW1vdGVNY3BTZXJ2ZXJQcm9wcykge1xuICAgIHN1cGVyKHNjb3BlLCBpZCk7XG5cbiAgICAvLyBGYWlsIGNsb3NlZCBvbiB0aGUgdHJhbnNwb3J0J3MgYXV0aG9yaXphdGlvbiBwb3N0dXJlLiBBUEkgR2F0ZXdheSdzXG4gICAgLy8gZGVmYXVsdCBpcyBhbiBvcGVuIG1ldGhvZCwgc28gXCJubyBhdXRob3JpemVyXCIgdXNlZCB0byBzeW50aGVzaXplIGEgcHVibGljXG4gICAgLy8gTUNQIHRyYW5zcG9ydCBzaWxlbnRseS4gQW4gYWRvcHRlciBub3cgc3RhdGVzIG9uZSBvZiB0aGUgdHdvIHBvc3R1cmVzOlxuICAgIC8vIGFuIGF1dGhvcml6ZXIsIG9yIHRoZSBuYW1lZCBwdWJsaWMgY2hvaWNlLlxuICAgIGNvbnN0IHB1YmxpY1RyYW5zcG9ydCA9IHByb3BzLnB1YmxpY1RyYW5zcG9ydCA9PT0gdHJ1ZTtcbiAgICBpZiAocHJvcHMuYXV0aG9yaXplciAhPT0gdW5kZWZpbmVkICYmIHB1YmxpY1RyYW5zcG9ydCkge1xuICAgICAgdGhyb3cgbmV3IEVycm9yKFxuICAgICAgICBcIkFwcFRoZW9yeVJlbW90ZU1jcFNlcnZlcjogYXV0aG9yaXplciBhbmQgcHVibGljVHJhbnNwb3J0OiB0cnVlIGFyZSBtdXR1YWxseSBleGNsdXNpdmU7IHBhc3MgdGhlIGF1dGhvcml6ZXIgZm9yIGFuIGF1dGhvcml6ZXItcHJvdGVjdGVkIHRyYW5zcG9ydCwgb3IgcHVibGljVHJhbnNwb3J0OiB0cnVlIGZvciBhIGRlbGliZXJhdGVseSB1bmF1dGhlbnRpY2F0ZWQgb25lLCBuZXZlciBib3RoXCIsXG4gICAgICApO1xuICAgIH1cbiAgICBpZiAocHJvcHMuYXV0aG9yaXplciA9PT0gdW5kZWZpbmVkICYmICFwdWJsaWNUcmFuc3BvcnQpIHtcbiAgICAgIHRocm93IG5ldyBFcnJvcihcbiAgICAgICAgXCJBcHBUaGVvcnlSZW1vdGVNY3BTZXJ2ZXIgcmVmdXNlcyB0byBzeW50aGVzaXplIGFuIHVuYXV0aGVudGljYXRlZCBNQ1AgdHJhbnNwb3J0OiBwYXNzIGBhdXRob3JpemVyYCAoYW4gQVBJIEdhdGV3YXkgSUF1dGhvcml6ZXIpIHRvIGF1dGhvcml6ZSB0aGUgdHJhbnNwb3J0IG1ldGhvZHMsIG9yIHBhc3MgYHB1YmxpY1RyYW5zcG9ydDogdHJ1ZWAgdG8gc3RhdGUgZXhwbGljaXRseSB0aGF0IHRoZSB0cmFuc3BvcnQgaXMgbWVhbnQgdG8gYmUgcHVibGljXCIsXG4gICAgICApO1xuICAgIH1cbiAgICBjb25zdCBhdXRob3JpemF0aW9uVHlwZSA9IHB1YmxpY1RyYW5zcG9ydCA/IFJlc3RBdXRob3JpemF0aW9uVHlwZS5OT05FIDogcHJvcHMuYXV0aG9yaXphdGlvblR5cGU7XG5cbiAgICB0aGlzLnJvdXRlciA9IG5ldyBBcHBUaGVvcnlSZXN0QXBpUm91dGVyKHRoaXMsIFwiQXBpXCIsIHtcbiAgICAgIG5hbWluZ0NvbnRleHQ6IHByb3BzLm5hbWluZ0NvbnRleHQsXG4gICAgICBsb2dpY2FsTmFtZTogcHJvcHMubmFtaW5nQ29udGV4dCA/IGRlZmF1bHRMb2dpY2FsTmFtZSh0aGlzKSA6IHVuZGVmaW5lZCxcbiAgICAgIGFwaU5hbWU6IHByb3BzLmFwaU5hbWUsXG4gICAgICBkZXNjcmlwdGlvbjogcHJvcHMuZGVzY3JpcHRpb24sXG4gICAgICBzdGFnZTogcHJvcHMuc3RhZ2UsXG4gICAgICBjb3JzOiBwcm9wcy5jb3JzLFxuICAgICAgZG9tYWluOiBwcm9wcy5kb21haW4sXG4gICAgICBhbGxvd1Rlc3RJbnZva2U6IHByb3BzLmFsbG93VGVzdEludm9rZSxcbiAgICAgIHNjb3BlUGVybWlzc2lvblRvTWV0aG9kOiBwcm9wcy5zY29wZVBlcm1pc3Npb25Ub01ldGhvZCxcbiAgICAgIGF1dGhvcml6ZXI6IHByb3BzLmF1dGhvcml6ZXIsXG4gICAgICBhdXRob3JpemF0aW9uVHlwZSxcbiAgICB9KTtcblxuICAgIGNvbnN0IHJvdXRlTW9kZWwgPSByZW1vdGVNY3BSb3V0ZU1vZGVsKHByb3BzLmFjdG9yUGF0aCk7XG4gICAgY29uc3QgdHJhbnNwb3J0UGF0aCA9IHJvdXRlTW9kZWwucmVzb3VyY2VQYXRoO1xuXG4gICAgLy8gU3RyZWFtYWJsZSBIVFRQIHJvdXRlcyAoc3RyZWFtaW5nIGVuYWJsZWQgZm9yIFNTRSBkZWxpdmVyeSlcbiAgICB0aGlzLnJvdXRlci5hZGRMYW1iZGFJbnRlZ3JhdGlvbih0cmFuc3BvcnRQYXRoLCBbXCJQT1NUXCJdLCBwcm9wcy5oYW5kbGVyLCB7IHN0cmVhbWluZzogdHJ1ZSB9KTtcbiAgICB0aGlzLnJvdXRlci5hZGRMYW1iZGFJbnRlZ3JhdGlvbih0cmFuc3BvcnRQYXRoLCBbXCJHRVRcIl0sIHByb3BzLmhhbmRsZXIsIHsgc3RyZWFtaW5nOiB0cnVlIH0pO1xuICAgIHRoaXMucm91dGVyLmFkZExhbWJkYUludGVncmF0aW9uKHRyYW5zcG9ydFBhdGgsIFtcIkRFTEVURVwiXSwgcHJvcHMuaGFuZGxlcik7XG5cbiAgICBpZiAocHJvcHMuYWN0b3JQYXRoKSB7XG4gICAgICB0aGlzLnJvdXRlci5hZGRMYW1iZGFJbnRlZ3JhdGlvbihcbiAgICAgICAgcm91dGVNb2RlbC5wcm90ZWN0ZWRSZXNvdXJjZVBhdGgsXG4gICAgICAgIFtcIkdFVFwiXSxcbiAgICAgICAgcHJvcHMuaGFuZGxlcixcbiAgICAgICk7XG5cbiAgICAgIC8vIEFEVi0xMTQ4LTE6IHRoZSBwZXItYWN0b3Igcm91dGUgaXMgYWR2ZXJ0aXNlZCBhcyBgcHJvdGVjdGVkUmVzb3VyY2VNZXRhZGF0YVVybGBcbiAgICAgIC8vIChhIFVSTCB0ZW1wbGF0ZSBlbmRpbmcgaW4gYC9tY3Ave2FjdG9yfWApLiBObyBlbnZpcm9ubWVudCB2YXJpYWJsZSBpcyBpbmplY3RlZCxcbiAgICAgIC8vIHNvIHRoZSBhZG9wdGVyIG11c3Qgd2lyZSB0aGUgdmFsdWUgZXhwbGljaXRseSBpbiB0aGVpciBvd24gYXBwIGNvZGUuXG4gICAgICBBbm5vdGF0aW9ucy5vZih0aGlzKS5hZGRXYXJuaW5nKFxuICAgICAgICBgYWN0b3JQYXRoOiB0cnVlIG1vdW50cyB0aGUgcGVyLWFjdG9yIHJvdXRlIFwiJHtyb3V0ZU1vZGVsLnByb3RlY3RlZFJlc291cmNlUGF0aH1cIiBhbmQgYWR2ZXJ0aXNlcyBpdCB2aWEgdGhlIFwicHJvdGVjdGVkUmVzb3VyY2VNZXRhZGF0YVVybFwiIHByb3BlcnR5LiBgICtcbiAgICAgICAgXCJUaGlzIGNvbnN0cnVjdCBpbmplY3RzIG5vIGVudmlyb25tZW50IHZhcmlhYmxlICh0aGUgZnJhbWV3b3JrLWluamVjdGVkIE1DUF9FTkRQT0lOVCBpcyByZXRpcmVkKSwgc28gcGFzcyBcXFwicHJvdGVjdGVkUmVzb3VyY2VNZXRhZGF0YVVybFxcXCIgaW50byB5b3VyIG93biBhcHAgY29uZmlndXJhdGlvbiBhbmQgc2V0IGl0IGFzIHRoZSBydW50aW1lJ3MgYmVhcmVyIHRlbXBsYXRlIG9wdGlvbjogXCIgK1xuICAgICAgICBcIkdvIG9hdXRoLlJlcXVpcmVCZWFyZXJUb2tlbk9wdGlvbnN7UmVzb3VyY2VNZXRhZGF0YVVSTFRlbXBsYXRlOiAuLi59LCBcIiArXG4gICAgICAgIFwiVHlwZVNjcmlwdCByZXF1aXJlQmVhcmVyVG9rZW5NaWRkbGV3YXJlKHsgcmVzb3VyY2VNZXRhZGF0YVVSTFRlbXBsYXRlOiAuLi4gfSksIFwiICtcbiAgICAgICAgXCJQeXRob24gUmVxdWlyZUJlYXJlclRva2VuT3B0aW9ucyhyZXNvdXJjZV9tZXRhZGF0YV91cmxfdGVtcGxhdGU9Li4uKS4gXCIgK1xuICAgICAgICBcIldpdGhvdXQgdGhhdCB3aXJpbmcgdGhlIHByb3RlY3RlZCBwZXItYWN0b3Igcm91dGUgYWR2ZXJ0aXNlcyBvbmx5IHRoZSBiYXJlIFxcXCJCZWFyZXJcXFwiIGNoYWxsZW5nZS5cIixcbiAgICAgICk7XG4gICAgfVxuICAgIGlmIChwcm9wcy5lbmFibGVXZWxsS25vd25NY3BEaXNjb3ZlcnkpIHtcbiAgICAgIHRoaXMucm91dGVyLmFkZExhbWJkYUludGVncmF0aW9uKFwiLy53ZWxsLWtub3duL21jcC5qc29uXCIsIFtcIkdFVFwiXSwgcHJvcHMuaGFuZGxlcik7XG4gICAgfVxuXG4gICAgLy8gT3B0aW9uYWwgc2Vzc2lvbiB0YWJsZSAobWF0Y2hlcyBydW50aW1lL21jcC9zZXNzaW9uX2R5bmFtby5nbyBzY2hlbWEpXG4gICAgaWYgKHByb3BzLmVuYWJsZVNlc3Npb25UYWJsZSkge1xuICAgICAgY29uc3QgdGFibGUgPSBuZXcgZHluYW1vZGIuVGFibGUodGhpcywgXCJTZXNzaW9uVGFibGVcIiwge1xuICAgICAgICB0YWJsZU5hbWU6IHByb3BzLnNlc3Npb25UYWJsZU5hbWUsXG4gICAgICAgIGJpbGxpbmdNb2RlOiBkeW5hbW9kYi5CaWxsaW5nTW9kZS5QQVlfUEVSX1JFUVVFU1QsXG4gICAgICAgIHBhcnRpdGlvbktleTogeyBuYW1lOiBcInNlc3Npb25JZFwiLCB0eXBlOiBkeW5hbW9kYi5BdHRyaWJ1dGVUeXBlLlNUUklORyB9LFxuICAgICAgICB0aW1lVG9MaXZlQXR0cmlidXRlOiBcImV4cGlyZXNBdFwiLFxuICAgICAgICByZW1vdmFsUG9saWN5OiBSZW1vdmFsUG9saWN5LkRFU1RST1ksXG4gICAgICAgIHBvaW50SW5UaW1lUmVjb3ZlcnlTcGVjaWZpY2F0aW9uOiB7XG4gICAgICAgICAgcG9pbnRJblRpbWVSZWNvdmVyeUVuYWJsZWQ6IHRydWUsXG4gICAgICAgIH0sXG4gICAgICAgIGVuY3J5cHRpb246IGR5bmFtb2RiLlRhYmxlRW5jcnlwdGlvbi5BV1NfTUFOQUdFRCxcbiAgICAgIH0pO1xuXG4gICAgICB0YWJsZS5ncmFudFJlYWRXcml0ZURhdGEocHJvcHMuaGFuZGxlcik7XG4gICAgICB0aGlzLnNlc3Npb25UYWJsZSA9IHRhYmxlO1xuICAgIH1cblxuICAgIGlmICh0aGlzLnNlc3Npb25UYWJsZSkge1xuICAgICAgdGhpcy5hZGRFbnZpcm9ubWVudChwcm9wcy5oYW5kbGVyLCBcIk1DUF9TRVNTSU9OX1RBQkxFXCIsIHRoaXMuc2Vzc2lvblRhYmxlLnRhYmxlTmFtZSk7XG4gICAgICB0aGlzLmFkZEVudmlyb25tZW50KHByb3BzLmhhbmRsZXIsIFwiTUNQX1NFU1NJT05fVFRMX01JTlVURVNcIiwgU3RyaW5nKHByb3BzLnNlc3Npb25UdGxNaW51dGVzID8/IDYwKSk7XG4gICAgfVxuXG4gICAgdGhpcy52YWxpZGF0ZVN0cmVhbVNwaWxsVGhyZXNob2xkcyhwcm9wcyk7XG5cbiAgICAvLyBPcHRpb25hbCBzdHJlYW0vZXZlbnQgbG9nIHRhYmxlIChzY2hlbWEgaXMgb3BpbmlvbmF0ZWQgYnV0IGludGVudGlvbmFsbHkgZmxleGlibGUpXG4gICAgaWYgKHByb3BzLmVuYWJsZVN0cmVhbVRhYmxlKSB7XG4gICAgICBjb25zdCB0YWJsZSA9IG5ldyBkeW5hbW9kYi5UYWJsZSh0aGlzLCBcIlN0cmVhbVRhYmxlXCIsIHtcbiAgICAgICAgdGFibGVOYW1lOiBwcm9wcy5zdHJlYW1UYWJsZU5hbWUsXG4gICAgICAgIGJpbGxpbmdNb2RlOiBkeW5hbW9kYi5CaWxsaW5nTW9kZS5QQVlfUEVSX1JFUVVFU1QsXG4gICAgICAgIHBhcnRpdGlvbktleTogeyBuYW1lOiBcInNlc3Npb25JZFwiLCB0eXBlOiBkeW5hbW9kYi5BdHRyaWJ1dGVUeXBlLlNUUklORyB9LFxuICAgICAgICBzb3J0S2V5OiB7IG5hbWU6IFwiZXZlbnRJZFwiLCB0eXBlOiBkeW5hbW9kYi5BdHRyaWJ1dGVUeXBlLlNUUklORyB9LFxuICAgICAgICB0aW1lVG9MaXZlQXR0cmlidXRlOiBcImV4cGlyZXNBdFwiLFxuICAgICAgICByZW1vdmFsUG9saWN5OiBSZW1vdmFsUG9saWN5LkRFU1RST1ksXG4gICAgICAgIHBvaW50SW5UaW1lUmVjb3ZlcnlTcGVjaWZpY2F0aW9uOiB7XG4gICAgICAgICAgcG9pbnRJblRpbWVSZWNvdmVyeUVuYWJsZWQ6IHRydWUsXG4gICAgICAgIH0sXG4gICAgICAgIGVuY3J5cHRpb246IGR5bmFtb2RiLlRhYmxlRW5jcnlwdGlvbi5BV1NfTUFOQUdFRCxcbiAgICAgIH0pO1xuXG4gICAgICB0YWJsZS5ncmFudFJlYWRXcml0ZURhdGEocHJvcHMuaGFuZGxlcik7XG4gICAgICB0aGlzLnN0cmVhbVRhYmxlID0gdGFibGU7XG5cbiAgICAgIGNvbnN0IHNwaWxsQnVja2V0ID0gbmV3IHMzLkJ1Y2tldCh0aGlzLCBcIlN0cmVhbVNwaWxsQnVja2V0XCIsIHtcbiAgICAgICAgYmxvY2tQdWJsaWNBY2Nlc3M6IHMzLkJsb2NrUHVibGljQWNjZXNzLkJMT0NLX0FMTCxcbiAgICAgICAgZW5jcnlwdGlvbjogczMuQnVja2V0RW5jcnlwdGlvbi5TM19NQU5BR0VELFxuICAgICAgICBlbmZvcmNlU1NMOiB0cnVlLFxuICAgICAgICBsaWZlY3ljbGVSdWxlczogW1xuICAgICAgICAgIHtcbiAgICAgICAgICAgIGVuYWJsZWQ6IHRydWUsXG4gICAgICAgICAgICBleHBpcmF0aW9uOiBEdXJhdGlvbi5kYXlzKHN0cmVhbVNwaWxsRXhwaXJhdGlvbkRheXMocHJvcHMuc3RyZWFtVHRsTWludXRlcyA/PyA2MCkpLFxuICAgICAgICAgIH0sXG4gICAgICAgIF0sXG4gICAgICAgIHJlbW92YWxQb2xpY3k6IFJlbW92YWxQb2xpY3kuREVTVFJPWSxcbiAgICAgICAgYXV0b0RlbGV0ZU9iamVjdHM6IHRydWUsXG4gICAgICB9KTtcbiAgICAgIHNwaWxsQnVja2V0LmdyYW50UmVhZFdyaXRlKHByb3BzLmhhbmRsZXIpO1xuICAgICAgdGhpcy5zdHJlYW1TcGlsbEJ1Y2tldCA9IHNwaWxsQnVja2V0O1xuICAgIH1cblxuICAgIGlmICh0aGlzLnN0cmVhbVRhYmxlKSB7XG4gICAgICB0aGlzLmFkZEVudmlyb25tZW50KHByb3BzLmhhbmRsZXIsIFwiTUNQX1NUUkVBTV9UQUJMRVwiLCB0aGlzLnN0cmVhbVRhYmxlLnRhYmxlTmFtZSk7XG4gICAgICB0aGlzLmFkZEVudmlyb25tZW50KHByb3BzLmhhbmRsZXIsIFwiTUNQX1NUUkVBTV9UVExfTUlOVVRFU1wiLCBTdHJpbmcocHJvcHMuc3RyZWFtVHRsTWludXRlcyA/PyA2MCkpO1xuICAgICAgaWYgKHRoaXMuc3RyZWFtU3BpbGxCdWNrZXQpIHtcbiAgICAgICAgdGhpcy5hZGRFbnZpcm9ubWVudChwcm9wcy5oYW5kbGVyLCBcIk1DUF9TVFJFQU1fU1BJTExfQlVDS0VUXCIsIHRoaXMuc3RyZWFtU3BpbGxCdWNrZXQuYnVja2V0TmFtZSk7XG4gICAgICAgIHRoaXMuYWRkRW52aXJvbm1lbnQocHJvcHMuaGFuZGxlciwgXCJNQ1BfU1RSRUFNX1NQSUxMX1BSRUZJWFwiLCBcIm1jcC1zdHJlYW0tZXZlbnRzXCIpO1xuICAgICAgICB0aGlzLmFkZEVudmlyb25tZW50KFxuICAgICAgICAgIHByb3BzLmhhbmRsZXIsXG4gICAgICAgICAgXCJNQ1BfU1RSRUFNX1NQSUxMX0lOTElORV9NQVhfQllURVNcIixcbiAgICAgICAgICBTdHJpbmcocHJvcHMuc3RyZWFtU3BpbGxJbmxpbmVNYXhCeXRlcyA/PyBTVFJFQU1fU1BJTExfSU5MSU5FX0RFRkFVTFRfQllURVMpLFxuICAgICAgICApO1xuICAgICAgICB0aGlzLmFkZEVudmlyb25tZW50KFxuICAgICAgICAgIHByb3BzLmhhbmRsZXIsXG4gICAgICAgICAgXCJNQ1BfU1RSRUFNX01BWF9FVkVOVF9CWVRFU1wiLFxuICAgICAgICAgIFN0cmluZyhwcm9wcy5zdHJlYW1NYXhFdmVudEJ5dGVzID8/IFNUUkVBTV9NQVhfRVZFTlRfREVGQVVMVF9CWVRFUyksXG4gICAgICAgICk7XG4gICAgICB9XG4gICAgfVxuXG4gICAgLy8gT3B0aW9uYWwgdGFzayB0YWJsZSAobWF0Y2hlcyBydW50aW1lL21jcC90YXNrX2R5bmFtby5nbyBzY2hlbWEpXG4gICAgaWYgKHByb3BzLmVuYWJsZVRhc2tUYWJsZSkge1xuICAgICAgY29uc3QgdGFibGUgPSBuZXcgZHluYW1vZGIuVGFibGUodGhpcywgXCJUYXNrVGFibGVcIiwge1xuICAgICAgICB0YWJsZU5hbWU6IHByb3BzLnRhc2tUYWJsZU5hbWUsXG4gICAgICAgIGJpbGxpbmdNb2RlOiBkeW5hbW9kYi5CaWxsaW5nTW9kZS5QQVlfUEVSX1JFUVVFU1QsXG4gICAgICAgIHBhcnRpdGlvbktleTogeyBuYW1lOiBcInNlc3Npb25JZFwiLCB0eXBlOiBkeW5hbW9kYi5BdHRyaWJ1dGVUeXBlLlNUUklORyB9LFxuICAgICAgICBzb3J0S2V5OiB7IG5hbWU6IFwidGFza0lkXCIsIHR5cGU6IGR5bmFtb2RiLkF0dHJpYnV0ZVR5cGUuU1RSSU5HIH0sXG4gICAgICAgIHRpbWVUb0xpdmVBdHRyaWJ1dGU6IFwiZXhwaXJlc0F0XCIsXG4gICAgICAgIHJlbW92YWxQb2xpY3k6IFJlbW92YWxQb2xpY3kuREVTVFJPWSxcbiAgICAgICAgcG9pbnRJblRpbWVSZWNvdmVyeVNwZWNpZmljYXRpb246IHtcbiAgICAgICAgICBwb2ludEluVGltZVJlY292ZXJ5RW5hYmxlZDogdHJ1ZSxcbiAgICAgICAgfSxcbiAgICAgICAgZW5jcnlwdGlvbjogZHluYW1vZGIuVGFibGVFbmNyeXB0aW9uLkFXU19NQU5BR0VELFxuICAgICAgfSk7XG5cbiAgICAgIHRhYmxlLmdyYW50UmVhZFdyaXRlRGF0YShwcm9wcy5oYW5kbGVyKTtcbiAgICAgIHRoaXMudGFza1RhYmxlID0gdGFibGU7XG4gICAgfVxuXG4gICAgaWYgKHRoaXMudGFza1RhYmxlKSB7XG4gICAgICB0aGlzLmFkZEVudmlyb25tZW50KHByb3BzLmhhbmRsZXIsIFwiTUNQX1RBU0tfVEFCTEVcIiwgdGhpcy50YXNrVGFibGUudGFibGVOYW1lKTtcbiAgICAgIHRoaXMuYWRkRW52aXJvbm1lbnQocHJvcHMuaGFuZGxlciwgXCJNQ1BfVEFTS19UVExfTUlOVVRFU1wiLCBTdHJpbmcocHJvcHMudGFza1R0bE1pbnV0ZXMgPz8gMTApKTtcbiAgICB9XG5cbiAgICBjb25zdCBzdGFnZU5hbWUgPSBwcm9wcy5zdGFnZT8uc3RhZ2VOYW1lID8/IFwicHJvZFwiO1xuICAgIGNvbnN0IGVuZHBvaW50T3JpZ2luID0gY29tcHV0ZUVuZHBvaW50T3JpZ2luKHRoaXMucm91dGVyLCBzdGFnZU5hbWUsIHByb3BzLmRvbWFpbik7XG4gICAgdGhpcy5lbmRwb2ludCA9IGAke2VuZHBvaW50T3JpZ2lufSR7cm91dGVNb2RlbC5yZXNvdXJjZVBhdGh9YDtcbiAgICB0aGlzLnByb3RlY3RlZFJlc291cmNlTWV0YWRhdGFVcmwgPSBgJHtlbmRwb2ludE9yaWdpbn0ke3JvdXRlTW9kZWwucHJvdGVjdGVkUmVzb3VyY2VQYXRofWA7XG4gIH1cblxuICAvKipcbiAgICogQWRkIGFuIGVudmlyb25tZW50IHZhcmlhYmxlIHRvIHRoZSBMYW1iZGEgZnVuY3Rpb24uXG4gICAqIFVzZXMgYWRkRW52aXJvbm1lbnQgaWYgYXZhaWxhYmxlIChGdW5jdGlvbiksIG90aGVyd2lzZSBuby1vcCBmb3IgaW1wb3J0ZWQgZnVuY3Rpb25zLlxuICAgKi9cbiAgcHJpdmF0ZSBhZGRFbnZpcm9ubWVudChoYW5kbGVyOiBsYW1iZGEuSUZ1bmN0aW9uLCBrZXk6IHN0cmluZywgdmFsdWU6IHN0cmluZyk6IHZvaWQge1xuICAgIGlmIChcImFkZEVudmlyb25tZW50XCIgaW4gaGFuZGxlciAmJiB0eXBlb2YgaGFuZGxlci5hZGRFbnZpcm9ubWVudCA9PT0gXCJmdW5jdGlvblwiKSB7XG4gICAgICBoYW5kbGVyLmFkZEVudmlyb25tZW50KGtleSwgdmFsdWUpO1xuICAgIH1cbiAgfVxuXG4gIHByaXZhdGUgdmFsaWRhdGVTdHJlYW1TcGlsbFRocmVzaG9sZHMocHJvcHM6IEFwcFRoZW9yeVJlbW90ZU1jcFNlcnZlclByb3BzKTogdm9pZCB7XG4gICAgY29uc3QgaW5saW5lTWF4ID0gcHJvcHMuc3RyZWFtU3BpbGxJbmxpbmVNYXhCeXRlcyA/PyBTVFJFQU1fU1BJTExfSU5MSU5FX0RFRkFVTFRfQllURVM7XG4gICAgY29uc3QgZXZlbnRNYXggPSBwcm9wcy5zdHJlYW1NYXhFdmVudEJ5dGVzID8/IFNUUkVBTV9NQVhfRVZFTlRfREVGQVVMVF9CWVRFUztcblxuICAgIGlmICghTnVtYmVyLmlzSW50ZWdlcihpbmxpbmVNYXgpIHx8IGlubGluZU1heCA8PSAwKSB7XG4gICAgICB0aHJvdyBuZXcgRXJyb3IoXCJBcHBUaGVvcnlSZW1vdGVNY3BTZXJ2ZXI6IHN0cmVhbVNwaWxsSW5saW5lTWF4Qnl0ZXMgbXVzdCBiZSBhIHBvc2l0aXZlIGludGVnZXJcIik7XG4gICAgfVxuICAgIGlmIChpbmxpbmVNYXggPiBTVFJFQU1fU1BJTExfSU5MSU5FX1NBRkVfTUFYX0JZVEVTKSB7XG4gICAgICB0aHJvdyBuZXcgRXJyb3IoXG4gICAgICAgIGBBcHBUaGVvcnlSZW1vdGVNY3BTZXJ2ZXI6IHN0cmVhbVNwaWxsSW5saW5lTWF4Qnl0ZXMgbXVzdCBiZSBsZXNzIHRoYW4gb3IgZXF1YWwgdG8gJHtTVFJFQU1fU1BJTExfSU5MSU5FX1NBRkVfTUFYX0JZVEVTfWAsXG4gICAgICApO1xuICAgIH1cbiAgICBpZiAoIU51bWJlci5pc0ludGVnZXIoZXZlbnRNYXgpIHx8IGV2ZW50TWF4IDw9IDApIHtcbiAgICAgIHRocm93IG5ldyBFcnJvcihcIkFwcFRoZW9yeVJlbW90ZU1jcFNlcnZlcjogc3RyZWFtTWF4RXZlbnRCeXRlcyBtdXN0IGJlIGEgcG9zaXRpdmUgaW50ZWdlclwiKTtcbiAgICB9XG4gICAgaWYgKGV2ZW50TWF4IDwgaW5saW5lTWF4KSB7XG4gICAgICB0aHJvdyBuZXcgRXJyb3IoXCJBcHBUaGVvcnlSZW1vdGVNY3BTZXJ2ZXI6IHN0cmVhbU1heEV2ZW50Qnl0ZXMgbXVzdCBiZSBncmVhdGVyIHRoYW4gb3IgZXF1YWwgdG8gc3RyZWFtU3BpbGxJbmxpbmVNYXhCeXRlc1wiKTtcbiAgICB9XG4gIH1cbn1cblxuZnVuY3Rpb24gc3RyZWFtU3BpbGxFeHBpcmF0aW9uRGF5cyh0dGxNaW51dGVzOiBudW1iZXIpOiBudW1iZXIge1xuICBpZiAoIU51bWJlci5pc0Zpbml0ZSh0dGxNaW51dGVzKSB8fCB0dGxNaW51dGVzIDw9IDApIHtcbiAgICByZXR1cm4gMTtcbiAgfVxuICByZXR1cm4gTWF0aC5tYXgoMSwgTWF0aC5jZWlsKHR0bE1pbnV0ZXMgLyAoMjQgKiA2MCkpKTtcbn1cblxuLyoqIFRoZSBjb25zdHJ1Y3QncyByb3V0ZSBtb2RlbCwgZGVyaXZlZCB0aHJvdWdoIHRoZSBzaGFyZWQgTUNQIHJvdXRlIGFsZ2VicmEuICovXG5pbnRlcmZhY2UgUmVtb3RlTWNwUm91dGVNb2RlbCB7XG4gIC8qKiBNQ1AgdHJhbnNwb3J0IHJlc291cmNlIHBhdGggKGAvbWNwYCBvciBgL21jcC97YWN0b3J9YCkuICovXG4gIHJlYWRvbmx5IHJlc291cmNlUGF0aDogc3RyaW5nO1xuXG4gIC8qKiBBbGdlYnJhLWRlcml2ZWQgUkZDIDk3MjggcHJvdGVjdGVkLXJlc291cmNlIG1ldGFkYXRhIHJvdXRlLiAqL1xuICByZWFkb25seSBwcm90ZWN0ZWRSZXNvdXJjZVBhdGg6IHN0cmluZztcbn1cblxuLyoqXG4gKiBCdWlsZCB0aGUgcm91dGUgbW9kZWwgZnJvbSB0aGUgc2hhcmVkIE1DUCByb3V0ZS1hbGdlYnJhIHN1cmZhY2UuXG4gKlxuICogVGhlIHByb3RlY3RlZC1yZXNvdXJjZSByb3V0ZSBpcyBuZXZlciBoYW5kLXdyaXR0ZW46IGl0IGlzIHRoZSBhbGdlYnJhJ3NcbiAqIHJlc291cmNlLXBhdGgg4oaSIHByb3RlY3RlZC1yZXNvdXJjZS1wYXRoIGRlcml2YXRpb24sIHNvIHRoZSBtb3VudGVkIG1ldGFkYXRhXG4gKiByb3V0ZSBhbmQgdGhlIGBwcm90ZWN0ZWRSZXNvdXJjZU1ldGFkYXRhVXJsYCB0ZW1wbGF0ZSBjYW5ub3QgZHJpZnQuIFRoZVxuICogYHthY3Rvcn1gIHBsYWNlaG9sZGVyIHN1cnZpdmVzIHRoZSBkZXJpdmF0aW9uIGludGFjdC5cbiAqL1xuZnVuY3Rpb24gcmVtb3RlTWNwUm91dGVNb2RlbChhY3RvclBhdGg/OiBib29sZWFuKTogUmVtb3RlTWNwUm91dGVNb2RlbCB7XG4gIGNvbnN0IHJlc291cmNlUGF0aCA9IGFjdG9yUGF0aFxuICAgID8gYCR7QXBwVGhlb3J5TWNwUGF0aHMuTUNQfS97YWN0b3J9YFxuICAgIDogQXBwVGhlb3J5TWNwUGF0aHMuTUNQO1xuICByZXR1cm4ge1xuICAgIHJlc291cmNlUGF0aCxcbiAgICBwcm90ZWN0ZWRSZXNvdXJjZVBhdGg6XG4gICAgICBBcHBUaGVvcnlNY3BSb3V0ZUFsZ2VicmEucHJvdGVjdGVkUmVzb3VyY2VQYXRoRnJvbU1jcFBhdGgocmVzb3VyY2VQYXRoKSxcbiAgfTtcbn1cblxuZnVuY3Rpb24gY29tcHV0ZUVuZHBvaW50T3JpZ2luKFxuICByb3V0ZXI6IEFwcFRoZW9yeVJlc3RBcGlSb3V0ZXIsXG4gIHN0YWdlTmFtZTogc3RyaW5nLFxuICBkb21haW4/OiBBcHBUaGVvcnlSZXN0QXBpUm91dGVyRG9tYWluT3B0aW9ucyxcbik6IHN0cmluZyB7XG4gIGlmICghZG9tYWluKSB7XG4gICAgY29uc3Qgc3RhY2sgPSBTdGFjay5vZihyb3V0ZXIpO1xuICAgIGNvbnN0IHN0YWdlID0gU3RyaW5nKHN0YWdlTmFtZSA/PyBcIlwiKS50cmltKCkgfHwgXCJwcm9kXCI7XG4gICAgcmV0dXJuIGBodHRwczovLyR7cm91dGVyLmFwaS5yZXN0QXBpSWR9LmV4ZWN1dGUtYXBpLiR7c3RhY2sucmVnaW9ufS4ke3N0YWNrLnVybFN1ZmZpeH0vJHtzdGFnZX1gO1xuICB9XG5cbiAgY29uc3QgYmFzZVBhdGggPSB0cmltUmVwZWF0ZWRDaGFyKFN0cmluZyhkb21haW4uYmFzZVBhdGggPz8gXCJcIikudHJpbSgpLCBcIi9cIik7XG4gIGNvbnN0IHByZWZpeCA9IGJhc2VQYXRoID8gYC8ke2Jhc2VQYXRofWAgOiBcIlwiO1xuICByZXR1cm4gYGh0dHBzOi8vJHtkb21haW4uZG9tYWluTmFtZX0ke3ByZWZpeH1gO1xufVxuIl19