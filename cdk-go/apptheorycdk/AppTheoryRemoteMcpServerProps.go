package apptheorycdk

import (
	"github.com/aws/aws-cdk-go/awscdk/v2/awsapigateway"
	"github.com/aws/aws-cdk-go/awscdk/v2/awslambda"
)

// Props for the AppTheoryRemoteMcpServer construct.
//
// This construct is intended for Claude-first Remote MCP deployments:
// - API Gateway REST API v1 (required for response streaming)
// - Streamable HTTP mount at `/mcp` (POST/GET/DELETE).
type AppTheoryRemoteMcpServerProps struct {
	// The Lambda function that handles MCP Streamable HTTP requests.
	Handler awslambda.IFunction `field:"required" json:"handler" yaml:"handler"`
	// Enable per-actor MCP endpoint bundles.
	//
	// When enabled, the construct mounts the transport at `/mcp/{actor}` and
	// co-registers the RFC 9728 discovery route at
	// `/.well-known/oauth-protected-resource/mcp/{actor}`.
	//
	// The public `endpoint` and `protectedResourceMetadataUrl` then become route
	// templates ending in `/mcp/{actor}` and
	// `/.well-known/oauth-protected-resource/mcp/{actor}` respectively. Both are
	// derived from the same route model through the shared MCP route algebra.
	// Default: false.
	//
	ActorPath *bool `field:"optional" json:"actorPath" yaml:"actorPath"`
	// Whether API Gateway console test invocations should be granted Lambda invoke permissions.
	//
	// When false, the construct suppresses the extra `test-invoke-stage` Lambda permissions
	// that CDK adds for each REST API method. This reduces Lambda resource policy size while
	// preserving deployed-stage invoke permissions.
	// Default: true.
	//
	AllowTestInvoke *bool `field:"optional" json:"allowTestInvoke" yaml:"allowTestInvoke"`
	// Optional API name.
	// Default: undefined.
	//
	ApiName *string `field:"optional" json:"apiName" yaml:"apiName"`
	// Optional API Gateway authorization type for the MCP routes.
	//
	// Usually omitted: when `authorizer` is set, API Gateway derives the type
	// from the authorizer itself. Set this explicitly to override that inference.
	// Default: undefined (derived from `authorizer`, or `NONE` when `publicTransport` is true).
	//
	AuthorizationType awsapigateway.AuthorizationType `field:"optional" json:"authorizationType" yaml:"authorizationType"`
	// Optional API Gateway authorizer applied to the MCP routes.
	//
	// This adds edge-level authorization in front of the Lambda handler. It does
	// not replace the app-level OAuth middleware, which still owns the RFC 9728
	// discovery challenge and bearer-token validation.
	//
	// The construct fails closed: pass this, or `publicTransport: true`. There is
	// no silent default, because API Gateway's default is an open method, so an
	// MCP transport behind no edge control would be a server anyone on the
	// internet can drive.
	// Default: undefined (requires `publicTransport: true`).
	//
	Authorizer awsapigateway.IAuthorizer `field:"optional" json:"authorizer" yaml:"authorizer"`
	// CORS configuration for the REST API.
	//
	// Note: For browser clients, your Lambda handler still needs to emit
	// the appropriate `Access-Control-Allow-Origin` headers.
	// Default: undefined (no CORS preflight).
	//
	Cors interface{} `field:"optional" json:"cors" yaml:"cors"`
	// Optional API description.
	// Default: undefined.
	//
	Description *string `field:"optional" json:"description" yaml:"description"`
	// Optional custom domain configuration.
	// Default: undefined.
	//
	Domain *AppTheoryRestApiRouterDomainOptions `field:"optional" json:"domain" yaml:"domain"`
	// Create a DynamoDB table for MCP session storage.
	// Default: false.
	//
	EnableSessionTable *bool `field:"optional" json:"enableSessionTable" yaml:"enableSessionTable"`
	// Create a DynamoDB table for stream/event log storage.
	//
	// This is intended for durable resumable SSE implementations where stream
	// events must survive Lambda container recycling.
	// Default: false.
	//
	EnableStreamTable *bool `field:"optional" json:"enableStreamTable" yaml:"enableStreamTable"`
	// Create a DynamoDB table for MCP task runtime state.
	//
	// Task state is session-scoped and durable so task-augmented tool execution
	// can survive Lambda container recycling while preserving AppTheory's
	// fail-closed session boundary.
	// Default: false.
	//
	EnableTaskTable *bool `field:"optional" json:"enableTaskTable" yaml:"enableTaskTable"`
	// Register `GET /.well-known/mcp.json` and route it to the handler.
	//
	// This lets the construct own the final MCP discovery route alongside the
	// transport and protected-resource metadata routes. The handler remains
	// responsible for serving the discovery document content.
	// Default: false.
	//
	EnableWellKnownMcpDiscovery *bool `field:"optional" json:"enableWellKnownMcpDiscovery" yaml:"enableWellKnownMcpDiscovery"`
	// Optional naming and logging context.
	//
	// The construct passes it to the REST API router it builds, so the router
	// follows the same rules as every other AppTheory REST surface: with the
	// standard logging profile the API's access logging comes from the contract,
	// and under a derived naming profile the REST custom domain takes the
	// Security Hub APIGateway.11 security policy with `endpointAccessMode:
	// STRICT`. The router's logical name defaults to the kebab-cased construct
	// id.
	//
	// With no context the construct synthesizes exactly as before.
	// Default: undefined.
	//
	NamingContext AppTheoryNamingContext `field:"optional" json:"namingContext" yaml:"namingContext"`
	// Whether the MCP transport is deliberately public.
	//
	// This is the named public choice the construct requires when no `authorizer`
	// is passed. Set it to `true` only for a transport that is meant to be
	// reachable without API Gateway authorization — a local harness, a public
	// demo, or an endpoint whose only control is the runtime's own bearer
	// middleware. The methods then synthesize `AuthorizationType.NONE`, exactly
	// as a public deployment needs, and the deployment says so in one place a
	// reviewer can grep for.
	//
	// Mutually exclusive with `authorizer`: a transport that carries an authorizer
	// is not public, and passing both is a contradiction the construct refuses.
	// Default: false.
	//
	PublicTransport *bool `field:"optional" json:"publicTransport" yaml:"publicTransport"`
	// Whether Lambda invoke permissions should be scoped to individual REST API methods.
	//
	// When false, the construct grants one API-scoped invoke permission per Lambda instead of
	// one permission per method/path pair. This is the scalable choice for large Remote MCP
	// route bundles that share one handler.
	// Default: true.
	//
	ScopePermissionToMethod *bool `field:"optional" json:"scopePermissionToMethod" yaml:"scopePermissionToMethod"`
	// Session DynamoDB table name (only used when enableSessionTable is true).
	// Default: undefined (auto-generated).
	//
	SessionTableName *string `field:"optional" json:"sessionTableName" yaml:"sessionTableName"`
	// Session TTL in minutes (exposed to the handler as MCP_SESSION_TTL_MINUTES).
	// Default: 60.
	//
	SessionTtlMinutes *float64 `field:"optional" json:"sessionTtlMinutes" yaml:"sessionTtlMinutes"`
	// Stage configuration.
	// Default: undefined (router defaults applied).
	//
	Stage *AppTheoryRestApiRouterStageOptions `field:"optional" json:"stage" yaml:"stage"`
	// Hard maximum byte size for a single logical MCP stream event.
	//
	// Events over this size fail closed with a stable stream delivery error
	// rather than timing out after a failed persistence append.
	// Default: 10485760.
	//
	StreamMaxEventBytes *float64 `field:"optional" json:"streamMaxEventBytes" yaml:"streamMaxEventBytes"`
	// Inline byte threshold for MCP stream events before AppTheory spills the logical event payload to the managed S3 spill bucket.
	//
	// This is a storage threshold only. MCP clients still receive one logical
	// JSON-RPC response event and replay continues to use Last-Event-ID. The
	// value must not exceed AppTheory's DynamoDB-safe inline ceiling of 358400
	// bytes.
	// Default: 32768.
	//
	StreamSpillInlineMaxBytes *float64 `field:"optional" json:"streamSpillInlineMaxBytes" yaml:"streamSpillInlineMaxBytes"`
	// Stream DynamoDB table name (only used when enableStreamTable is true).
	// Default: undefined (auto-generated).
	//
	StreamTableName *string `field:"optional" json:"streamTableName" yaml:"streamTableName"`
	// Stream/event TTL in minutes (exposed to the handler as MCP_STREAM_TTL_MINUTES).
	// Default: 60.
	//
	StreamTtlMinutes *float64 `field:"optional" json:"streamTtlMinutes" yaml:"streamTtlMinutes"`
	// Task DynamoDB table name (only used when enableTaskTable is true).
	// Default: undefined (auto-generated).
	//
	TaskTableName *string `field:"optional" json:"taskTableName" yaml:"taskTableName"`
	// Task TTL in minutes (exposed to the handler as MCP_TASK_TTL_MINUTES).
	// Default: 10.
	//
	TaskTtlMinutes *float64 `field:"optional" json:"taskTtlMinutes" yaml:"taskTtlMinutes"`
}
