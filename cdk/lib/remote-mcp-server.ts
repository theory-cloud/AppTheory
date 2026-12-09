import { Annotations, Duration, RemovalPolicy, Stack } from "aws-cdk-lib";
import type * as apigateway from "aws-cdk-lib/aws-apigateway";
import { AuthorizationType as RestAuthorizationType } from "aws-cdk-lib/aws-apigateway";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import type * as lambda from "aws-cdk-lib/aws-lambda";
import * as s3 from "aws-cdk-lib/aws-s3";
import { Construct } from "constructs";

import {
  AppTheoryRestApiRouter,
  type AppTheoryRestApiRouterCorsOptions,
  type AppTheoryRestApiRouterDomainOptions,
  type AppTheoryRestApiRouterStageOptions,
} from "./rest-api-router";
import { AppTheoryMcpPaths } from "./mcp-paths";
import { AppTheoryMcpRouteAlgebra } from "./mcp-route-algebra";
import { defaultLogicalName } from "./private/logical-name";
import { trimRepeatedChar } from "./private/string-utils";
import type { AppTheoryNamingContext } from "./naming-context";

const STREAM_SPILL_INLINE_DEFAULT_BYTES = 32 * 1024;
const STREAM_SPILL_INLINE_SAFE_MAX_BYTES = 350 * 1024;
const STREAM_MAX_EVENT_DEFAULT_BYTES = 10 * 1024 * 1024;

/**
 * Props for the AppTheoryRemoteMcpServer construct.
 *
 * This construct is intended for Claude-first Remote MCP deployments:
 * - API Gateway REST API v1 (required for response streaming)
 * - Streamable HTTP mount at `/mcp` (POST/GET/DELETE)
 */
export interface AppTheoryRemoteMcpServerProps {
  /**
   * Optional naming and logging context.
   *
   * The construct passes it to the REST API router it builds, so the router
   * follows the same rules as every other AppTheory REST surface: with the
   * standard logging profile the API's access logging comes from the contract,
   * and under a derived naming profile the REST custom domain takes the
   * Security Hub APIGateway.11 security policy with `endpointAccessMode:
   * STRICT`. The router's logical name defaults to the kebab-cased construct
   * id.
   *
   * With no context the construct synthesizes exactly as before.
   *
   * @default undefined
   */
  readonly namingContext?: AppTheoryNamingContext;

  /**
   * The Lambda function that handles MCP Streamable HTTP requests.
   */
  readonly handler: lambda.IFunction;

  /**
   * Optional API name.
   * @default undefined
   */
  readonly apiName?: string;

  /**
   * Optional API description.
   * @default undefined
   */
  readonly description?: string;

  /**
   * Stage configuration.
   * @default undefined (router defaults applied)
   */
  readonly stage?: AppTheoryRestApiRouterStageOptions;

  /**
   * CORS configuration for the REST API.
   *
   * Note: For browser clients, your Lambda handler still needs to emit
   * the appropriate `Access-Control-Allow-Origin` headers.
   *
   * @default undefined (no CORS preflight)
   */
  readonly cors?: boolean | AppTheoryRestApiRouterCorsOptions;

  /**
   * Optional custom domain configuration.
   * @default undefined
   */
  readonly domain?: AppTheoryRestApiRouterDomainOptions;

  /**
   * Whether API Gateway console test invocations should be granted Lambda invoke permissions.
   *
   * When false, the construct suppresses the extra `test-invoke-stage` Lambda permissions
   * that CDK adds for each REST API method. This reduces Lambda resource policy size while
   * preserving deployed-stage invoke permissions.
   *
   * @default true
   */
  readonly allowTestInvoke?: boolean;

  /**
   * Whether Lambda invoke permissions should be scoped to individual REST API methods.
   *
   * When false, the construct grants one API-scoped invoke permission per Lambda instead of
   * one permission per method/path pair. This is the scalable choice for large Remote MCP
   * route bundles that share one handler.
   *
   * @default true
   */
  readonly scopePermissionToMethod?: boolean;

  /**
   * Enable per-actor MCP endpoint bundles.
   *
   * When enabled, the construct mounts the transport at `/mcp/{actor}` and
   * co-registers the RFC 9728 discovery route at
   * `/.well-known/oauth-protected-resource/mcp/{actor}`.
   *
   * The public `endpoint` and `protectedResourceMetadataUrl` then become route
   * templates ending in `/mcp/{actor}` and
   * `/.well-known/oauth-protected-resource/mcp/{actor}` respectively. Both are
   * derived from the same route model through the shared MCP route algebra.
   *
   * @default false
   */
  readonly actorPath?: boolean;

  /**
   * Register `GET /.well-known/mcp.json` and route it to the handler.
   *
   * This lets the construct own the final MCP discovery route alongside the
   * transport and protected-resource metadata routes. The handler remains
   * responsible for serving the discovery document content.
   *
   * @default false
   */
  readonly enableWellKnownMcpDiscovery?: boolean;

  /**
   * Create a DynamoDB table for MCP session storage.
   * @default false
   */
  readonly enableSessionTable?: boolean;

  /**
   * Session DynamoDB table name (only used when enableSessionTable is true).
   * @default undefined (auto-generated)
   */
  readonly sessionTableName?: string;

  /**
   * Session TTL in minutes (exposed to the handler as MCP_SESSION_TTL_MINUTES).
   * @default 60
   */
  readonly sessionTtlMinutes?: number;

  /**
   * Create a DynamoDB table for stream/event log storage.
   *
   * This is intended for durable resumable SSE implementations where stream
   * events must survive Lambda container recycling.
   *
   * @default false
   */
  readonly enableStreamTable?: boolean;

  /**
   * Stream DynamoDB table name (only used when enableStreamTable is true).
   * @default undefined (auto-generated)
   */
  readonly streamTableName?: string;

  /**
   * Stream/event TTL in minutes (exposed to the handler as MCP_STREAM_TTL_MINUTES).
   * @default 60
   */
  readonly streamTtlMinutes?: number;

  /**
   * Create a DynamoDB table for MCP task runtime state.
   *
   * Task state is session-scoped and durable so task-augmented tool execution
   * can survive Lambda container recycling while preserving AppTheory's
   * fail-closed session boundary.
   *
   * @default false
   */
  readonly enableTaskTable?: boolean;

  /**
   * Task DynamoDB table name (only used when enableTaskTable is true).
   * @default undefined (auto-generated)
   */
  readonly taskTableName?: string;

  /**
   * Task TTL in minutes (exposed to the handler as MCP_TASK_TTL_MINUTES).
   * @default 10
   */
  readonly taskTtlMinutes?: number;

  /**
   * Inline byte threshold for MCP stream events before AppTheory spills the
   * logical event payload to the managed S3 spill bucket.
   *
   * This is a storage threshold only. MCP clients still receive one logical
   * JSON-RPC response event and replay continues to use Last-Event-ID. The
   * value must not exceed AppTheory's DynamoDB-safe inline ceiling of 358400
   * bytes.
   *
   * @default 32768
   */
  readonly streamSpillInlineMaxBytes?: number;

  /**
   * Hard maximum byte size for a single logical MCP stream event.
   *
   * Events over this size fail closed with a stable stream delivery error
   * rather than timing out after a failed persistence append.
   *
   * @default 10485760
   */
  readonly streamMaxEventBytes?: number;

  /**
   * Optional API Gateway authorizer applied to the MCP routes.
   *
   * This adds edge-level authorization in front of the Lambda handler. It does
   * not replace the app-level OAuth middleware, which still owns the RFC 9728
   * discovery challenge and bearer-token validation.
   *
   * The construct fails closed: pass this, or `publicTransport: true`. There is
   * no silent default, because API Gateway's default is an open method, so an
   * MCP transport behind no edge control would be a server anyone on the
   * internet can drive.
   *
   * @default undefined (requires `publicTransport: true`)
   */
  readonly authorizer?: apigateway.IAuthorizer;

  /**
   * Whether the MCP transport is deliberately public.
   *
   * This is the named public choice the construct requires when no `authorizer`
   * is passed. Set it to `true` only for a transport that is meant to be
   * reachable without API Gateway authorization — a local harness, a public
   * demo, or an endpoint whose only control is the runtime's own bearer
   * middleware. The methods then synthesize `AuthorizationType.NONE`, exactly
   * as a public deployment needs, and the deployment says so in one place a
   * reviewer can grep for.
   *
   * Mutually exclusive with `authorizer`: a transport that carries an authorizer
   * is not public, and passing both is a contradiction the construct refuses.
   *
   * @default false
   */
  readonly publicTransport?: boolean;

  /**
   * Optional API Gateway authorization type for the MCP routes.
   *
   * Usually omitted: when `authorizer` is set, API Gateway derives the type
   * from the authorizer itself. Set this explicitly to override that inference.
   *
   * @default undefined (derived from `authorizer`, or `NONE` when `publicTransport` is true)
   */
  readonly authorizationType?: apigateway.AuthorizationType;
}

/**
 * A Claude-first Remote MCP server construct that provisions:
 * - API Gateway REST API v1
 * - Streaming-enabled Lambda proxy integrations for `/mcp` (POST/GET) using
 *   Lambda response streaming (`/response-streaming-invocations`)
 * - Optional DynamoDB tables for sessions, streams, and task runtime state
 *
 * This construct is designed for MCP Streamable HTTP (2025-06-18).
 */
export class AppTheoryRemoteMcpServer extends Construct {
  /**
   * The underlying REST API router.
   */
  public readonly router: AppTheoryRestApiRouter;

  /**
   * The MCP endpoint URL or template (`.../mcp` or `.../mcp/{actor}`).
   */
  public readonly endpoint: string;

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
  public readonly protectedResourceMetadataUrl: string;

  /**
   * The DynamoDB session table (if enabled).
   */
  public readonly sessionTable?: dynamodb.ITable;

  /**
   * The DynamoDB stream/event log table (if enabled).
   */
  public readonly streamTable?: dynamodb.ITable;

  /**
   * The DynamoDB task runtime table (if enabled).
   */
  public readonly taskTable?: dynamodb.ITable;

  /**
   * The S3 spill bucket for large stream event payloads (if stream storage is enabled).
   */
  public readonly streamSpillBucket?: s3.IBucket;

  constructor(scope: Construct, id: string, props: AppTheoryRemoteMcpServerProps) {
    super(scope, id);

    // Fail closed on the transport's authorization posture. API Gateway's
    // default is an open method, so "no authorizer" used to synthesize a public
    // MCP transport silently. An adopter now states one of the two postures:
    // an authorizer, or the named public choice.
    const publicTransport = props.publicTransport === true;
    if (props.authorizer !== undefined && publicTransport) {
      throw new Error(
        "AppTheoryRemoteMcpServer: authorizer and publicTransport: true are mutually exclusive; pass the authorizer for an authorizer-protected transport, or publicTransport: true for a deliberately unauthenticated one, never both",
      );
    }
    if (props.authorizer === undefined && !publicTransport) {
      throw new Error(
        "AppTheoryRemoteMcpServer refuses to synthesize an unauthenticated MCP transport: pass `authorizer` (an API Gateway IAuthorizer) to authorize the transport methods, or pass `publicTransport: true` to state explicitly that the transport is meant to be public",
      );
    }
    const authorizationType = publicTransport ? RestAuthorizationType.NONE : props.authorizationType;

    this.router = new AppTheoryRestApiRouter(this, "Api", {
      namingContext: props.namingContext,
      logicalName: props.namingContext ? defaultLogicalName(this) : undefined,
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
      this.router.addLambdaIntegration(
        routeModel.protectedResourcePath,
        ["GET"],
        props.handler,
      );

      // ADV-1148-1: the per-actor route is advertised as `protectedResourceMetadataUrl`
      // (a URL template ending in `/mcp/{actor}`). No environment variable is injected,
      // so the adopter must wire the value explicitly in their own app code.
      Annotations.of(this).addWarning(
        `actorPath: true mounts the per-actor route "${routeModel.protectedResourcePath}" and advertises it via the "protectedResourceMetadataUrl" property. ` +
        "This construct injects no environment variable (the framework-injected MCP_ENDPOINT is retired), so pass \"protectedResourceMetadataUrl\" into your own app configuration and set it as the runtime's bearer template option: " +
        "Go oauth.RequireBearerTokenOptions{ResourceMetadataURLTemplate: ...}, " +
        "TypeScript requireBearerTokenMiddleware({ resourceMetadataURLTemplate: ... }), " +
        "Python RequireBearerTokenOptions(resource_metadata_url_template=...). " +
        "Without that wiring the protected per-actor route advertises only the bare \"Bearer\" challenge.",
      );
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
        removalPolicy: RemovalPolicy.DESTROY,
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
        removalPolicy: RemovalPolicy.DESTROY,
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
            expiration: Duration.days(streamSpillExpirationDays(props.streamTtlMinutes ?? 60)),
          },
        ],
        removalPolicy: RemovalPolicy.DESTROY,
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
        this.addEnvironment(
          props.handler,
          "MCP_STREAM_SPILL_INLINE_MAX_BYTES",
          String(props.streamSpillInlineMaxBytes ?? STREAM_SPILL_INLINE_DEFAULT_BYTES),
        );
        this.addEnvironment(
          props.handler,
          "MCP_STREAM_MAX_EVENT_BYTES",
          String(props.streamMaxEventBytes ?? STREAM_MAX_EVENT_DEFAULT_BYTES),
        );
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
        removalPolicy: RemovalPolicy.DESTROY,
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
  private addEnvironment(handler: lambda.IFunction, key: string, value: string): void {
    if ("addEnvironment" in handler && typeof handler.addEnvironment === "function") {
      handler.addEnvironment(key, value);
    }
  }

  private validateStreamSpillThresholds(props: AppTheoryRemoteMcpServerProps): void {
    const inlineMax = props.streamSpillInlineMaxBytes ?? STREAM_SPILL_INLINE_DEFAULT_BYTES;
    const eventMax = props.streamMaxEventBytes ?? STREAM_MAX_EVENT_DEFAULT_BYTES;

    if (!Number.isInteger(inlineMax) || inlineMax <= 0) {
      throw new Error("AppTheoryRemoteMcpServer: streamSpillInlineMaxBytes must be a positive integer");
    }
    if (inlineMax > STREAM_SPILL_INLINE_SAFE_MAX_BYTES) {
      throw new Error(
        `AppTheoryRemoteMcpServer: streamSpillInlineMaxBytes must be less than or equal to ${STREAM_SPILL_INLINE_SAFE_MAX_BYTES}`,
      );
    }
    if (!Number.isInteger(eventMax) || eventMax <= 0) {
      throw new Error("AppTheoryRemoteMcpServer: streamMaxEventBytes must be a positive integer");
    }
    if (eventMax < inlineMax) {
      throw new Error("AppTheoryRemoteMcpServer: streamMaxEventBytes must be greater than or equal to streamSpillInlineMaxBytes");
    }
  }
}

function streamSpillExpirationDays(ttlMinutes: number): number {
  if (!Number.isFinite(ttlMinutes) || ttlMinutes <= 0) {
    return 1;
  }
  return Math.max(1, Math.ceil(ttlMinutes / (24 * 60)));
}

/** The construct's route model, derived through the shared MCP route algebra. */
interface RemoteMcpRouteModel {
  /** MCP transport resource path (`/mcp` or `/mcp/{actor}`). */
  readonly resourcePath: string;

  /** Algebra-derived RFC 9728 protected-resource metadata route. */
  readonly protectedResourcePath: string;
}

/**
 * Build the route model from the shared MCP route-algebra surface.
 *
 * The protected-resource route is never hand-written: it is the algebra's
 * resource-path → protected-resource-path derivation, so the mounted metadata
 * route and the `protectedResourceMetadataUrl` template cannot drift. The
 * `{actor}` placeholder survives the derivation intact.
 */
function remoteMcpRouteModel(actorPath?: boolean): RemoteMcpRouteModel {
  const resourcePath = actorPath
    ? `${AppTheoryMcpPaths.MCP}/{actor}`
    : AppTheoryMcpPaths.MCP;
  return {
    resourcePath,
    protectedResourcePath:
      AppTheoryMcpRouteAlgebra.protectedResourcePathFromMcpPath(resourcePath),
  };
}

function computeEndpointOrigin(
  router: AppTheoryRestApiRouter,
  stageName: string,
  domain?: AppTheoryRestApiRouterDomainOptions,
): string {
  if (!domain) {
    const stack = Stack.of(router);
    const stage = String(stageName ?? "").trim() || "prod";
    return `https://${router.api.restApiId}.execute-api.${stack.region}.${stack.urlSuffix}/${stage}`;
  }

  const basePath = trimRepeatedChar(String(domain.basePath ?? "").trim(), "/");
  const prefix = basePath ? `/${basePath}` : "";
  return `https://${domain.domainName}${prefix}`;
}
