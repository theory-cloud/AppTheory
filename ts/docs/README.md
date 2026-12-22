# AppTheory TypeScript Documentation

<!-- AI Training: This is the OFFICIAL documentation index for AppTheory TypeScript -->
**This directory contains the OFFICIAL package-local documentation for the AppTheory TypeScript package (`@theory-cloud/apptheory`). For canonical cross-language external guidance, start at `docs/README.md`; use this directory for TypeScript-specific quick starts, package build details, and maintainer-facing mirrors.**

## Quick links

### 🚀 Getting started
- [Getting Started](./getting-started.md) — install and run your first route locally.
- [Canonical Getting Started](../../docs/getting-started.md) — cross-language onboarding under the canonical docs root.

### 📚 Core documentation
- [Docs Contract](./_contract.yaml) — canonical TypeScript package knowledgebase scope: fixed ingestible, optional ingestible, and contract-only docs.
- [API Reference](./api-reference.md) — key exports and where to find the authoritative type surface.
- [Core Patterns](./core-patterns.md) — routing, middleware, streaming, SSE, and error patterns.
- [Development Guidelines](./development-guidelines.md) — contract-only maintainer guidance for keeping the package docs set aligned.
- [Testing Guide](./testing-guide.md) — unit tests and contract parity checks.
- [Troubleshooting](./troubleshooting.md) — common failures and fixes.
- [Migration Guide](./migration-guide.md) — moving from raw Lambda handlers.
- [Canonical Docs Index](../../docs/README.md) — canonical external navigation root for AppTheory.

### 🤖 AI knowledge base (YAML triad)
- Docs Contract: `ts/docs/_contract.yaml`
- Concepts: `ts/docs/_concepts.yaml`
- Patterns: `ts/docs/_patterns.yaml`
- Decisions: `ts/docs/_decisions.yaml`

## Package-local scope

- `docs/` is the canonical external docs root for AppTheory.
- `ts/docs/` remains an official package-local surface for TypeScript-specific examples and authoring details.
- Reflect shared user-facing guidance in `docs/` before treating `ts/docs/` content as complete.
- `ts/docs/_contract.yaml` and `ts/docs/development-guidelines.md` are contract-only maintainer surfaces and should not be treated as user-facing knowledgebase content.
- `api-snapshots/ts.txt` and `ts/README.md` are sanctioned optional sources when a knowledgebase needs export-level or package-root context.

## What this package is

AppTheory TypeScript provides:
- an `App` container with router + middleware
- AWS event adapters/builders (HTTP + event sources + WebSockets)
- response helpers (`json`, `text`, `html`, `sse`, streaming helpers)
- a deterministic test environment (`createTestEnv`)

Contract note: portable behavior is defined by the fixture-backed contract:
`docs/development/planning/apptheory/supporting/apptheory-runtime-contract-v0.md`.

## TypeScript semantic API map

The generated snapshot coverage index below proves export-name coverage only; it is not a substitute for
operator-facing API guidance. Keep these human-authored groups current when the TypeScript surface grows:

- Runtime app model: `App`, `createApp`, `Context`, `Request`, `Response`, middleware hooks, and response helpers.
- Closed-default routing: `SecureApp`, `SecureOptions`, `AuthPosture`, `Public`, `Optional`, `Authenticated`,
  `AuthenticatedAnyOf`, `InternalOnly`, `SecurePrincipal`, `SecurePrincipalResolver`, `routes`, and app-bound secure OpenAPI generation.
- AWS adapters and test builders: `buildAPIGatewayV2Request`, `buildLambdaFunctionURLRequest`, `buildAppSyncEvent`,
  `buildSQSEvent`, `buildKinesisEvent`, and the corresponding `serve*` entrypoints.
- MCP/OAuth surfaces: `McpServer`, registries, in-memory/Dynamo stores, bearer-token middleware, metadata handlers,
  DCR, PKCE, and protected-resource helpers.
- MCP facade: `registerMcpFacade(app, config)` takes the Go-shaped `FacadeConfig` and mounts the full route surface
  from the shared route algebra — the MCP transport routes, protected-resource and canonical/suffix authorization-server
  metadata, the derived authorize/token/register shapes (only when the matching handler factories are supplied), the
  opt-in root discovery route, and the stage-global callback — failing closed before any route is added. It registers
  the transport routes under one explicit `McpTransportPosture` (`iam` | `jwt` | `runtime-bearer` | `none-public`) and
  fails closed when the posture and the runtime bearer assertion disagree. `registerMcpFacadeSecure(secureApp, config)`
  is the closed-by-default counterpart: it mounts the identical surface and returns the identical inventory, declaring
  each route's explicit `AuthPosture` instead of a route option — the transport routes are `Authenticated()` under
  `iam`/`jwt` and `Public()` under `runtime-bearer`/`none-public`, and every OAuth-surface route is `Public()`. The
  application's own `SecurePrincipalResolver`, tier, and `PolicyHook` keep governing every non-facade route, and an
  undeclared route stays undeliverable. The testkit helpers `countingTransportHandler`,
  `assertCredentialFreeTransportDenied`, and `assertBearerTokenReachesTransportHandler` — and their
  `...SecureApp` companions, which drive the same assertions through a `SecureApp` — pin that a credential-free
  transport request is denied before it reaches
  the handler, and that a valid bearer token does reach it.
- Storage and data helpers: `ObjectStore`, `ObjectRef`, `createS3ObjectStore`, `ObjectStoreUploadGranter`, `DynamoJobLedger`, and rate-limit
  primitives.
- Semantic vector helpers: `VectorStore`, `VectorRecord`, `QueryHit`, `SemanticIndex`, `SemanticRecord`,
  `FakeVectorStore`, `createFakeVectorStore`, `S3VectorStore`, `createS3VectorStore`, `TitanEmbedder`,
  `TitanEmbedderConfig`, `BedrockRuntimeLike`, `Embedder`, `VectorStoreCall`, `VectorStoreError`,
  `VECTORSTORE_ERROR_INVALID_CONFIG`, `VECTORSTORE_ERROR_INVALID_INPUT`, `VECTORSTORE_ERROR_INVALID_VECTOR`,
  `VECTORSTORE_ERROR_DIMENSION_MISMATCH`, `VECTORSTORE_ERROR_EMBEDDING_FAILED`, `VECTORSTORE_ERROR_NOT_FOUND`,
  `VECTORSTORE_ERROR_UNSUPPORTED_OPERATION`, `DefaultTitanEmbedTextModelId`, `DefaultEmbeddingDimensions`,
  `DefaultQueryTopK`, `MaxQueryTopK`, `MaxPutDeleteBatchSize`, `EnvVectorBucketName`, `EnvVectorIndexName`,
  `EnvVectorIndexArn`, `EnvVectorDimension`, `EnvEmbeddingProvider`, `EnvEmbeddingModelId`,
  `EnvEmbeddingDimensions`, `EnvEmbeddingNormalize`, `PutVectorsInput`, `GetVectorsInput`, `DeleteVectorsInput`,
  `QueryVectorsInput`, `S3VectorStoreConfig`, `SemanticIndexConfig`, `cloneVector`, `cloneMetadata`,
  `normalizeTopK`, `validateDimension`, `validateVector`, and `validateRequiredMetadata`.
- MicroVM and generated contract helpers: `MicroVMController`, `MicroVMProviderLogging`,
  `MicroVMProviderCloudWatchLogging`, `MICROVM_ENV_LOGGING`, provider/session validators, and `generateOpenAPI`.

<!-- apptheory-api-docs:ts:start -->
## TypeScript snapshot coverage index

This index is maintained with `scripts/verify-api-docs.sh` so handwritten docs cannot drift from `api-snapshots/ts.txt`.

<details>
<summary>1022 exported top-level symbols</summary>

```text
AcquireLeaseInput, AcquireSemaphoreSlotInput, AGENT_MCP_PATTERN, ALBTargetGroupRequest, ALBTargetGroupResponse, APIGatewayProxyRequest,
APIGatewayProxyResponse, APIGatewayV2HTTPRequest, APIGatewayV2HTTPResponse, APIGatewayWebSocketProxyRequest, App, AppError, AppSyncContext,
AppSyncResolverEvent, AppSyncResolverInfo, AppSyncResolverRequest, AppTheoryError, AppTheoryErrorDetails, appTheoryErrorFromAppError, AppTheoryErrorOptions,
assertBearerTokenReachesTransportHandler, assertBearerTokenReachesTransportHandlerSecureApp, assertCredentialFreeTransportDenied,
assertCredentialFreeTransportDeniedSecureApp, assertInsufficientScopeTransportDenied, assertInsufficientScopeTransportDeniedSecureApp, AtomicRateLimiter,
Authenticated, AuthenticatedAnyOf, AutheoryProvider, AutheoryProviderOptions, AuthHook, AUTHORIZATION_SERVER_PREFIX,
authorizationAuthorizePathForResourcePath, AuthorizationCodeConsumeResult, AuthorizationCodeRecord, AuthorizationCodeStatus, AuthorizationCodeStore,
authorizationRegisterPathForResourcePath, AuthorizationRequest, AuthorizationServerMetadata, authorizationServerMetadataHandler,
AuthorizationServerMetadataOptions, authorizationServerPathForResourcePath, authorizationServerSuffixPathForResourcePath,
authorizationTokenPathForResourcePath, AuthPosture, AuthPostureKind, AuthPrincipal, AWSLambdaMicroVMClientOptions, AWSLambdaMicroVMProvider,
AWSLambdaMicroVMProviderOptions, baseName, BearerTokenClaims, bearerTokenClaimsFromContext, BearerTokenClaimsValidator, bearerTokenFromHeaders,
BearerTokenRecord, BearerTokenValidationOptions, BearerTokenValidator, BedrockRuntimeLike, binary, BindConfig, BindFieldSpec, BindFieldSpecs, BindFieldType,
bindHandler, bindRequest, BindSource, bootstrapOidcDiscovery, BROKER_FAMILY_STATUS_ACTIVE, BROKER_FAMILY_STATUS_REVOKED, BrokerExpiredError,
BrokerFamilyCapabilityMissingError, BrokerFamilyExistsError, BrokerFamilyMismatchError, BrokerFamilyStateUnavailableError,
BrokerLegacyLineageUnsupportedError, BrokerLockedError, BrokerNotFoundError, BrokerRevokedError, BrokerSuccessorExistsError, BrokerVersionConflictError,
buildALBTargetGroupRequest, buildAPIGatewayV2Request, buildAppSyncEvent, buildDynamoDBStreamEvent, buildEventBridgeEvent, buildKinesisEvent,
buildLambdaFunctionURLRequest, buildSNSEvent, buildSQSEvent, buildStepFunctionsTaskTokenEvent, builtInLoggingProfileNames, cacheControlISR, cacheControlSSG,
cacheControlSSR, CALLBACK_PATTERN_KEY, callbackPathForConfiguredPath, canonicalizeIssuerURL, canonicalResourceURL, claudeDynamicClientRegistrationPolicy,
clientIP, ClientRecord, ClientStore, ClientVersionConflictError, Clock, cloneMetadata, cloneVector, CloudWatchLogsSubscription,
cloudWatchLogsSubscriptionData, CloudWatchLogsSubscriptionLogEvent, CloudWatchLogsSubscriptionOptions, CloudWatchLogsSubscriptionSummary,
CodeExchangeRequest, CompleteIdempotencyRecordInput, Config, Context, CONTEXT_KEY_BEARER_CLAIMS, CONTEXT_KEY_BEARER_TOKEN, CONTRACT_VERSION,
CONTRACT_VERSION_V1, CORSConfig, countingTransportHandler, CountingTransportHandler, createApp, createAWSLambdaMicroVMClient, createAWSLambdaMicroVMProvider,
createEMFMetricSink, createFakeMicroVMClient, createFakeMicroVMProvider, createFakeObjectStore, createFakeVectorStore, CreateIdempotencyRecordInput,
CreateJobInput, createKinesisJsonRecord, createLambdaFunctionURLStreamingHandler, createMcpServer, createMcpTestHarness, createMemoryMicroVMSessionRegistry,
createMicroVMController, createMicroVMLifecycleAdapter, createMicroVMRegistryClient, createRealMicroVMController, createReconstructingMicroVMSessionRegistry,
createS3ObjectStore, createS3VectorStore, createTableTheoryMicroVMSessionRegistry, createTestEnv, decodeCloudWatchLogsSubscription, decodeLoggingProfileJSON,
DCR_APPLICATION_TYPE_NATIVE, DCR_APPLICATION_TYPE_WEB, DCRRedirectReason, DCRRedirectVerdict, DEFAULT_CALLBACK_PATH, DEFAULT_FRONT_DOOR_SECRET_TTL_SECONDS, DEFAULT_REFRESH_BUDGET_SECONDS, DEFAULT_REFRESH_GRACE_WINDOW_SECONDS, DEFAULT_TRANSACTION_CAPACITY, DEFAULT_TRANSACTION_PER_SOURCE_CAPACITY, defaultCapabilities, defaultConfig, DefaultEmbeddingDimensions,
defaultJobsConfig, defaultJobsTableName, defaultLoggingProfile, defaultMcpStreamModel, defaultMcpTaskModel, defaultMicroVMControllerContract,
defaultMicroVMLifecycleContract, defaultMicroVMOperationContract, defaultMicroVMProviderStateMappings, defaultMicroVMRealLifecycleContract,
defaultMicroVMSessionRegistryContract, DefaultQueryTopK, DefaultTitanEmbedTextModelId, DeleteVectorsInput, detectMcpProtocolVersion,
detectMcpProtocolVersionForMessage, DynamicClientRegistrationPolicy, DynamicClientRegistrationRequest, DynamicClientRegistrationResponse,
DynamoDBStreamEvent, DynamoDBStreamEventResponse, DynamoDBStreamHandler, DynamoDBStreamRecord, DynamoDBStreamRecordSummary, DynamoJobLedger,
DynamoMcpStreamStore, DynamoMcpTaskStore, DynamoRateLimiter, Embedder, EMFMetricSink, EMFMetricSinkOptions, encodeLoggingProfileEvent,
encodeLoggingProfileEventWithSanitizer, ENDPOINT_KIND_AGENT, ENDPOINT_KIND_NAMESPACE, ENDPOINT_KIND_PARTNER_AGENT, ENDPOINT_KIND_PARTNER_NAMESPACE,
EndpointKind, EndpointPath, EndpointTemplate, EnvEmbeddingDimensions, EnvEmbeddingModelId, EnvEmbeddingNormalize, EnvEmbeddingProvider, EnvJobsTableName,
EnvVectorBucketName, EnvVectorDimension, EnvVectorIndexArn, EnvVectorIndexName, ERR_BEARER_TOKEN_EXPIRED, ERR_BEARER_TOKEN_INSUFFICIENT_SCOPE,
ERR_BEARER_TOKEN_INVALID_AUDIENCE, ERR_INVALID_AUTHORIZATION_HEADER, ERR_INVALID_BEARER_TOKEN, ERR_INVALID_URL, ERR_MISSING_BEARER_TOKEN, ErrorEnvelope,
ErrorType, etag, EventBridgeEvent, EventBridgeHandler, EventBridgeScheduledWorkloadResultSummary, EventBridgeScheduledWorkloadSummary, EventBridgeSelector,
EventBridgeWorkloadEnvelope, EventContext, EventHandler, EventMiddleware, FacadeCapabilities, FacadeConfig, FacadeRoute, FakeAccessTokenClaims, FakeEmbedder,
FakeMicroVMClient, FakeMicroVMProvider, FakeOAuthProvider, FakeOAuthProviderOptions, FakeObjectStore, FakeRefreshStage, FakeTokenRequest, FakeVectorStore,
FakeWebSocketManagementClient, fixedIdGenerator, FixedWindowStrategy, formatRfc3339Nano, formatWindowId, FrontDoorSecretReader, FrontDoorVerification, generateOpenAPI,
generateOpenAPIJSON, getDayWindow, getFixedWindow, getHourWindow, getLogger, getMinuteWindow, GetVectorsInput, Handler, HandlerFactory, hashKey, Headers,
hooksFromEMFMetricSink, hooksFromLogger, hooksFromProfileLogger, html, htmlStream, HTTP_ERROR_FORMAT_FLAT_LEGACY, HTTP_ERROR_FORMAT_NESTED, HTTPErrorFormat,
IdempotencyCreateOutcome, IdempotencyStatus, IdGenerator, IDGenerator, InspectSemaphoreInput, insufficientScopeWWWAuthenticate, InternalOnly,
isAppTheoryError, isAvailabilityFailure, isMicroVMTerminalState, isPerRequestTokenVerdict, ISSUER_MODE_FAMILY, ISSUER_MODE_ROUTE, IssuerMode, isSupportedProfileOutputField,
isTerminalTokenVerdict, isWellFormedClientRequestId, JobLedgerError, JobLedgerErrorType, JobLock, jobLockSortKey, JobMeta, jobMetaSortKey, jobPartitionKey,
JobRecord, jobRecordSortKey, JobRequest, jobRequestSortKey, JobsConfig, jobsTableName, JobStatus, json, judgeDCRRedirectURI, JWKSValidatorOptions,
kinesisCloudWatchLogsSubscriptionRecord, KinesisCloudWatchLogsSubscriptionRecordOptions, KinesisEvent, KinesisEventRecord, KinesisEventRecordInput,
KinesisEventResponse, KinesisHandler, KinesisJsonRecord, KinesisJsonRecordOptions, KinesisJsonRecordSummary, KinesisPutRecordsFailure,
KinesisPutRecordsFailureReport, KinesisPutRecordsFailureReportSummary, KinesisPutRecordsResultRecord, KinesisRecord, LambdaFunctionURLRequest,
LambdaFunctionURLResponse, LambdaFunctionURLStreamingHandler, Limit, LimitDecision, Limits, LogFields, LOGGING_PROFILE_CLOUDWATCH_JSON,
LOGGING_PROFILE_LEGACY, LOGGING_PROFILE_LOCAL_DEV, LOGGING_PROFILE_PAYTHEORY_ALERT_V1, LOGGING_PROFILE_SCHEMA_VERSION, LoggingProfileAlertingHints,
loggingProfileCatalog, LoggingProfileConfig, LoggingProfileEncoding, LoggingProfileEnrichment, LoggingProfileError, LoggingProfileErrorCapture,
LoggingProfileEvent, LoggingProfileJobContext, LoggingProfileRequestContext, LoggingProfileSanitization, LoggingProfileSanitizer,
LoggingProfileValidationError, loggingProfileValidationErrors, LogRecord, ManualClock, ManualIdGenerator, mapMicroVMProviderState, maskFirstLast,
maskFirstLast4, matchesIfNoneMatch, max, MAX_CLIENT_REQUEST_ID_LENGTH, MAX_FRONT_DOOR_SECRET_TTL_SECONDS, MAX_PRESIGN_PUT_EXPIRES_IN, MAX_REFRESH_BUDGET_SECONDS,
MAX_REFRESH_GRACE_WINDOW_SECONDS, MAX_REFRESH_REUSE_RATE_CEILING, MAX_ROUTE_REFRESH_HANDLE_TTL_SECONDS, maxLength, MaxPutDeleteBatchSize, MaxQueryTopK,
MCP_CODE_HEADER_MISMATCH, MCP_CODE_INTERNAL_ERROR, MCP_CODE_INVALID_PARAMS, MCP_CODE_INVALID_REQUEST, MCP_CODE_METHOD_NOT_FOUND,
MCP_CODE_MISSING_REQUIRED_CLIENT_CAPABILITY, MCP_CODE_PARSE_ERROR, MCP_CODE_SERVER_ERROR, MCP_CODE_UNSUPPORTED_PROTOCOL_VERSION, MCP_HEADER_LAST_EVENT_ID,
MCP_HEADER_METHOD, MCP_HEADER_NAME, MCP_HEADER_PROTOCOL_VERSION, MCP_HEADER_SESSION_ID, MCP_PROTOCOL_SHAPE_2025_11_25, MCP_PROTOCOL_SHAPE_2026_07_28,
MCP_PROTOCOL_SHAPE_UNKNOWN, MCP_PROTOCOL_VERSION, MCP_PROTOCOL_VERSION_2026_07_28, MCP_PROTOCOL_VERSION_LEGACY, MCP_PROTOCOL_VERSION_PRIOR,
MCP_RESULT_TYPE_COMPLETE, MCP_RESULT_TYPE_INPUT_REQUIRED, McpCacheableResultConfig, McpCacheHint, McpCacheScope, McpContentBlock, McpDiscoverResult,
McpEventNotFoundError, McpExtensionCapabilities, McpInputRequest, McpInputRequiredResult, McpJSONRecord, McpJSONValue, McpOriginReachability, mcpPath,
McpPromptArgument, McpPromptDef, McpPromptHandler, McpPromptMessage, McpPromptRegistry, McpPromptResult, McpProtocolShape, McpRequestID, McpResourceContent,
McpResourceContext, McpResourceDef, McpResourceHandler, McpResourceRegistry, McpResourceTemplateDef, McpResultType, McpRPCError, McpRPCRequest,
McpRPCResponse, McpServer, McpServerIdentity, McpServerOptions, McpSession, McpSessionCapacityError, McpSessionExpiredError, McpSessionNotFoundError,
McpSessionStore, McpSSEEvent, McpStreamAggregateBackfillError, McpStreamAggregateCapacityError, McpStreamAppendConflictError, McpStreamEvent,
McpStreamEventTooLargeError, McpStreamingToolHandler, McpStreamNotFoundError, McpStreamSpillStore, McpStreamStore, McpStreamTransactionRequiredError,
McpTask, McpTaskInvalidCursorError, McpTaskListRequest, McpTaskListResult, McpTaskLookup, McpTaskMetadata, McpTaskNotFoundError, McpTaskRecord,
McpTaskRuntimeOptions, McpTaskStatus, McpTaskStore, McpTaskSupport, McpTaskTerminalError, McpTestHarness, McpTestHarnessOptions, McpTestInvokeOptions,
McpTestResult, McpTestSSEFrame, McpToolAuthContext, McpToolContext, McpToolDef, McpToolExecution, McpToolHandler, McpToolRegistry, McpToolResult,
McpTransportPosture, MemoryAuthorizationCodeStore, MemoryAuthorizationCodeStoreOptions, MemoryClientStore, MemoryClientStoreOptions, MemoryMcpSessionStore,
MemoryMcpStreamStore, MemoryMcpTaskStore, MemoryMicroVMSessionRegistry, MemoryRateLimitStore, MemoryRateLimitStoreOptions, MemoryRouteRefreshBrokerStore,
MemoryRouteRefreshBrokerStoreOptions, MemoryTransactionStore, MemoryTransactionStoreOptions, metadataJSON, MetricRecord, MICROVM_AWS_LAMBDA_PROVIDER_ID,
MICROVM_CONTRACT_NAME, MICROVM_CONTRACT_VERSION, MICROVM_CONTRACT_VERSION_M16, MICROVM_CONTROLLER_AUTH_DEFAULT_DENY, MICROVM_DEFAULT_SESSION_PROVIDER_ID,
MICROVM_ENV_EGRESS_NETWORK_CONNECTOR_REFS, MICROVM_ENV_EXECUTION_ROLE_ARN, MICROVM_ENV_IMAGE_REF, MICROVM_ENV_INGRESS_NETWORK_CONNECTOR_REFS,
MICROVM_ENV_LOGGING, MICROVM_ENV_NETWORK_CONNECTOR_REFS, MICROVM_ERROR_CONTROLLER_COMMAND_FAILED, MICROVM_ERROR_CONTROLLER_INCOMPLETE,
MICROVM_ERROR_FORBIDDEN_FIELD, MICROVM_ERROR_INVALID_CONTRACT, MICROVM_ERROR_INVALID_CONTROLLER_REQUEST, MICROVM_ERROR_INVALID_LIFECYCLE_EVENT,
MICROVM_ERROR_LIFECYCLE_BYPASS, MICROVM_ERROR_LIFECYCLE_HOOK_FAILED, MICROVM_ERROR_LIFECYCLE_INCOMPLETE, MICROVM_ERROR_OPERATION_CONTRACT_INCOMPLETE,
MICROVM_ERROR_PROVIDER_OPERATION_FAILED, MICROVM_ERROR_PROVIDER_OPERATION_UNSUPPORTED, MICROVM_ERROR_PROVIDER_REQUEST_INVALID,
MICROVM_ERROR_PROVIDER_STATE_MAPPING_INCOMPLETE, MICROVM_ERROR_RAW_SDK_ESCAPE_HATCH, MICROVM_ERROR_REAL_LIFECYCLE_INCOMPLETE,
MICROVM_ERROR_ROUTE_CONTRACT_INCOMPLETE, MICROVM_ERROR_SESSION_OWNER_MISMATCH, MICROVM_ERROR_SESSION_REGISTRY_INCOMPLETE,
MICROVM_ERROR_TENANT_BINDING_VIOLATION, MICROVM_ERROR_TOKEN_SAFETY_VIOLATION, MICROVM_ERROR_UNAUTHENTICATED_CONTROLLER, MICROVM_SESSION_REGISTRY_MODEL_NAME,
MICROVM_SESSION_REGISTRY_TABLE_ENV, MICROVM_SESSION_REGISTRY_TABLE_NAME, MicroVMAuthContext, MicroVMClient, MicroVMClientCall, MicroVMClock, MicroVMCommand,
MicroVMCommandName, MicroVMContractKind, MicroVMController, MicroVMControllerAuthContract, MicroVMControllerCommandContract, MicroVMControllerContract,
MicroVMControllerDeploymentDefaults, MicroVMControllerEnvelopeContract, MicroVMControllerInvokeRequest, MicroVMControllerOptions, MicroVMControllerRequest,
MicroVMControllerResponse, MicroVMControllerRouteTarget, MicroVMCreateSessionInput, MicroVMEscapeHatches, MicroVMHook, MicroVMIDGenerator,
MicroVMLifecycleAdapter, MicroVMLifecycleAdapterOptions, MicroVMLifecycleContract, MicroVMLifecycleEvent, MicroVMLifecycleHandler, MicroVMLifecycleHook,
MicroVMLifecycleHookSpec, MicroVMLifecycleResult, MicroVMLifecycleState, MicroVMLifecycleTransition, MicroVMOperation, MicroVMOperationContract,
MicroVMOperationHTTPRouteContract, MicroVMOperationName, MicroVMProvider, MicroVMProviderCall, MicroVMProviderCloudWatchLogging, MicroVMProviderIdlePolicy,
MicroVMProviderInvokeInput, MicroVMProviderInvokeOutput, MicroVMProviderListInput, MicroVMProviderListOutput, MicroVMProviderLogging,
MicroVMProviderPortScope, MicroVMProviderRunInput, MicroVMProviderSession, MicroVMProviderSessionBinding, MicroVMProviderSessionInput,
MicroVMProviderStateMapping, MicroVMProviderToken, MicroVMProviderTokenInput, MicroVMRealController, MicroVMRealHook, MicroVMRealLifecycleHook,
MicroVMRealLifecycleState, MicroVMRealState, MicroVMRegistryClient, MicroVMRegistryClientOptions, MicroVMSafeError, MicroVMSessionCommandInput,
microVMSessionFromRegistryRecord, MicroVMSessionKey, microVMSessionKey, MicroVMSessionListInput, MicroVMSessionQueryInput, MicroVMSessionReconstructionHook,
MicroVMSessionReconstructionRequest, MicroVMSessionRecord, microVMSessionRecordToRegistryRecord, MicroVMSessionRegistry, MicroVMSessionRegistryContract,
microVMSessionRegistryModel, microVMSessionRegistryPartitionKey, MicroVMSessionRegistryRecord, microVMSessionRegistrySortKey,
microVMSessionRegistryTableName, MicroVMSessionSpec, MicroVMSessionStatus, MicroVMSessionTokenMetadata, microVMSessionTokenMetadataFromProviderToken,
MicroVMState, MicroVMTableTheoryClient, MicroVMTenantBindingRule, MicroVMTokenIssuanceContract, Middleware, min, MIN_REFRESH_BUDGET_SECONDS,
MIN_REFRESH_REUSE_RATE_CEILING, MIN_ROUTE_REFRESH_HANDLE_TTL_SECONDS, minLength, MultiWindowStrategy, NAMESPACE_MCP_PATTERN, newAutheoryProvider,
newAuthorizationServerMetadata, newError, newFakeOAuthProvider, newJobLedgerError, newJwksValidator, newMemoryBearerTokenValidator, newPKCECodeVerifier,
newProtectedResourceMetadata, normalizeCallbackPath, normalizeDynamoDBStreamRecord, normalizeEventBridgeScheduledWorkload,
normalizeEventBridgeWorkloadEnvelope, normalizeHTTPErrorFormat, normalizeRequestIdSource, normalizeRequestOrigin, normalizeStage, normalizeTopK,
oauthAuthorizationServerPath, oauthAuthorizationServerSuffixPath, oauthAuthorizePath, OAuthBearerError, OAuthDiscoveryTemplate, OAuthFacadeTemplate,
oauthRegisterPath, oauthTokenPath, ObjectRef, ObjectStore, OBJECTSTORE_ERROR_INVALID_ENCRYPTION_CONFIG, OBJECTSTORE_ERROR_INVALID_GET_LIMIT,
OBJECTSTORE_ERROR_INVALID_PRESIGN_PUT, OBJECTSTORE_ERROR_INVALID_REF, OBJECTSTORE_ERROR_INVALID_STORE_CONFIG, OBJECTSTORE_ERROR_NOT_FOUND,
OBJECTSTORE_ERROR_OBJECT_TOO_LARGE, OBJECTSTORE_ERROR_UNSUPPORTED_OPERATION, ObjectStoreCall, ObjectStoreDeleteInput, ObjectStoreError, ObjectStoreGetInput,
ObjectStoreGetOutput, ObjectStoreOperation, ObjectStorePresignPutInput, ObjectStorePresignPutOutput, ObjectStorePutInput, ObjectStoreUploadGranter,
ObservabilityHooks, oneOf, OpenAPIAuthSchemes, OpenAPIDocument, OpenAPIFieldSource, OpenAPIFieldSpec, OpenAPIFieldType, OpenAPIRequestSpec,
OpenAPIResponseSpec, OpenAPIRouteSpec, OpenAPISpec, OpenAPIValidationRuleSpec, Optional, ORIGIN_REACHABILITIES, originalHost, originalURI, originURL,
PARAM_AGENT_ID, PARAM_CLIENT_NAMESPACE, PARAM_PARTNER_ID, parseMcpPath, parseMcpTestSSEFrames, parseObjectRef, PARTNER_AGENT_MCP_PATTERN,
PARTNER_NAMESPACE_MCP_PATTERN, pattern, paymentXMLPatterns, PER_REQUEST_TOKEN_ERROR_CODES, pkceChallengeS256, pkceVerifyS256, PolicyDecision, PolicyHook,
PrincipalAuthHook, PrincipalKind, ProfileLogger, ProfileLoggerOptions, PROTECTED_RESOURCE_PREFIX, ProtectedResourceMetadata,
protectedResourceMetadataHandler, protectedResourcePath, protectedResourcePathForResourcePath, protectedResourcePathFromMcpPath,
protectedResourceWWWAuthenticate, Provider, ProviderError, ProviderErrorClass, ProviderMetadata, Public, PutVectorsInput, Query, QueryHit, QueryVectorsInput,
RandomIdGenerator, rapidConnectXMLPatterns, RateLimitBucketKey, RateLimitEntry, RateLimiter, RateLimiterError, RateLimitKey, RateLimitResult, RateLimitStore,
RateLimitStrategy, rateLimitTableName, RateLimitWindow, RealClock, ReconstructingMicroVMSessionRegistry, ReconstructingMicroVMSessionRegistryOptions,
reconstructMicroVMSessionRecord, RecordStatus, REFRESH_CHAIN_ROOT_GENERATION, RefreshLeaseInput, RefreshRequest, RefreshSemaphoreSlotInput,
RefreshSweepConfig, RefreshSweeper, RefreshSweepOutcome, RefreshSweepResult, REFUSAL_REASON_AUDIENCE_MISMATCH, REFUSAL_REASON_EXPIRED_CREDENTIAL,
REFUSAL_REASON_INSUFFICIENT_SCOPE, REFUSAL_REASON_INVALID_CREDENTIAL, REFUSAL_REASON_MISSING_CREDENTIAL, REFUSAL_REASON_UNCLASSIFIED, RefusalClass,
RefusalEvent, RefusalHook, registerControllerRoutes, registerMcpFacade, registerMcpFacadeSecure, registerMicroVMControllerRoutes, ReleaseLeaseInput,
ReleaseSemaphoreSlotInput, reportKinesisPutRecordsFailures, Request, REQUEST_ID_SOURCE_DEFAULT, REQUEST_ID_SOURCE_SERVER, RequestIdSource,
requireBearerTokenGuard, requireBearerTokenMiddleware, RequireBearerTokenOptions, required, requiredForbiddenMicroVMOperationFields,
requireEventBridgeWorkloadEnvelope, ResolvedCapabilities, resourceIndicatorMatches, resourceMetadataURLFromMcpEndpoint, resourceName,
resourcePathFromProtectedResourcePath, Response, rfc9728ResourceMetadataURL, RootDiscoveryConfig, ROUTE_REFRESH_EVENT_GRACE_SERVED,
ROUTE_REFRESH_EVENT_ISSUED, ROUTE_REFRESH_EVENT_LOCK_ACQUIRED, ROUTE_REFRESH_EVENT_REFRESHED, ROUTE_REFRESH_EVENT_REUSE, ROUTE_REFRESH_EVENT_STATE_FAILURE,
ROUTE_REFRESH_EVENT_UPSTREAM_REAUTH_REQUIRED, ROUTE_REFRESH_EVENT_VALIDATION_REJECTED, ROUTE_REFRESH_EXPIRY_SIGNAL_ABSENT,
ROUTE_REFRESH_EXPIRY_SIGNAL_EXPIRED, ROUTE_REFRESH_OUTCOME_ACCESS_TOKEN_ONLY, ROUTE_REFRESH_OUTCOME_BINDING_REJECTED, ROUTE_REFRESH_OUTCOME_RATE_LIMITED,
ROUTE_REFRESH_OUTCOME_REVOKED_FAMILY, ROUTE_REFRESH_OUTCOME_REVOKED_WALK, ROUTE_REFRESH_OUTCOME_ROTATED_FROM_HEAD, ROUTE_REFRESH_REASON_ACCESS_TOKEN_ONLY,
ROUTE_REFRESH_REASON_ALREADY_SERVED, ROUTE_REFRESH_REASON_BINDING_REJECTED, ROUTE_REFRESH_REASON_CLIENT_MISMATCH, ROUTE_REFRESH_REASON_CLIENT_REJECTED,
ROUTE_REFRESH_REASON_FAMILY_HEAD_ABSENT, ROUTE_REFRESH_REASON_FAMILY_REVOKE_FAILED, ROUTE_REFRESH_REASON_FAMILY_REVOKE_UNAVAILABLE,
ROUTE_REFRESH_REASON_FAMILY_STATE_UNAVAILABLE, ROUTE_REFRESH_REASON_HANDLE_MALFORMED, ROUTE_REFRESH_REASON_LEGACY_LINEAGE,
ROUTE_REFRESH_REASON_LEGACY_LINEAGE_ADOPTED, ROUTE_REFRESH_REASON_LINEAGE_VERIFIED, ROUTE_REFRESH_REASON_LOCK_CONTENTION, ROUTE_REFRESH_REASON_RECORD_ABSENT,
ROUTE_REFRESH_REASON_RECORD_EXPIRED, ROUTE_REFRESH_REASON_RECORD_REVOKED, ROUTE_REFRESH_REASON_RECOVERY_PENDING, ROUTE_REFRESH_REASON_RESOURCE_MISMATCH,
ROUTE_REFRESH_REASON_REWRITE_FAILURE, ROUTE_REFRESH_REASON_ROTATED_REUSE, ROUTE_REFRESH_REASON_STALE_PREDECESSOR, ROUTE_REFRESH_REASON_STORE_FAILURE,
ROUTE_REFRESH_REASON_SUCCESSOR_BODY, ROUTE_REFRESH_REASON_UPSTREAM_REJECTED, RouteGuard, RouteInventory, RouteOptions, RouteRefreshBrokerFamilyStore,
RouteRefreshBrokerHandleTTLReporter, RouteRefreshBrokerRecord, RouteRefreshBrokerSeeder, RouteRefreshBrokerStatus, RouteRefreshBrokerStore,
RouteRefreshBrokerTransactionalFamilyStore, RouteRefreshEvent, RouteRefreshEventClass, RouteRefreshEventHook, RouteRefreshFamilyRotation,
RouteRefreshFamilyState, RouteRefreshPolicy, runStoreConformance, S3Encryption, S3EncryptionConfig, S3EncryptionMode, S3ObjectStoreConfig, S3VectorStore,
S3VectorStoreConfig, safeJSONForHTML, sanitizeErrorEnvelope, sanitizeFields, sanitizeFieldValue, sanitizeJSON, sanitizeJSONValue, sanitizeLogString,
sanitizeXML, SecureApp, SecureOpenAPISpec, SecureOptions, SecurePrincipal, SecurePrincipalResolver, SecureRoute, SecureRouteSurface, SemanticIndex,
SemanticIndexConfig, SemanticRecord, SemaphoreInspection, SemaphoreLease, semaphorePartitionKey, semaphoreSlotSortKey, sequenceIdGenerator, setKeys,
setLogger, SlidingWindowStrategy, SNSEntity, SNSEvent, SNSEventRecord, SNSEventRecordInput, SNSHandler, SourceProvenance, SpanRecord, SQSEvent,
SQSEventResponse, SQSHandler, SQSMessage, sse, SSEEvent, sseEventStream, StageGlobalRoute, stepFunctionsTaskToken, StoreConformanceCase, Stores,
StructuredLogger, supportedEndpointTemplates, supportedIssuerModes, supportedOAuthDiscoveryTemplates, supportedOAuthFacadeTemplates,
supportedStageGlobalRoutes, TableTheoryMicroVMSessionRegistry, TableTheoryMicroVMSessionRegistryOptions, TERMINAL_TOKEN_ERROR_CODES,
terminalTokenVerdictCodes, TestEnv, text, Tier, TimeoutConfig, timeoutMiddleware, TimeWindow, TitanEmbedder, TitanEmbedderConfig, TokenClaims,
TokenExpectations, TokenSet, TransactionCapacityExceededError, TransactionRecord, TransactionStatus, TransactionStore, TransitionJobStatusInput, TRANSPORT_POSTURES, TypedHandler, unixSeconds,
unsupportedObjectStoreOperation, UpsertRecordStatusInput, UpstreamFetchTimeoutReporter, URL_MODE_PUBLIC_BASE_URL, URL_MODE_REQUEST_HOST, UrlMode, UsageStats, UsageWindow,
validateDimension, validateDynamicClientRegistrationRequest, validateEndpointPath, validateLoggingProfile, validateMicroVMControllerContract,
validateMicroVMControllerRequest, validateMicroVMEscapeHatches, validateMicroVMLifecycleContract, validateMicroVMOperationContract,
validateMicroVMProviderListInput, validateMicroVMProviderRunInput, validateMicroVMProviderSession, validateMicroVMProviderSessionInput,
validateMicroVMProviderToken, validateMicroVMProviderTokenInput, validateMicroVMRealLifecycleContract, validateMicroVMSessionRecord,
validateMicroVMSessionRegistryContract, validateMicroVMSessionRegistryRecord, validateMicroVMSessionStatus, validateMicroVMSessionTokenMetadata,
validateObjectRef, validateOrThrow, validatePKCECodeVerifier, validatePresignPutInput, validateRequiredMetadata, validateValue, validateVector,
VALIDATION_RULE_ENUM, VALIDATION_RULE_MAX, VALIDATION_RULE_MAX_LENGTH, VALIDATION_RULE_MIN, VALIDATION_RULE_MIN_LENGTH, VALIDATION_RULE_PATTERN,
VALIDATION_RULE_REQUIRED, validationError, ValidationFieldError, ValidationRuleName, ValidationRuleSpec, ValidationSchema, vary, VectorRecord, VectorStore,
VECTORSTORE_ERROR_DIMENSION_MISMATCH, VECTORSTORE_ERROR_EMBEDDING_FAILED, VECTORSTORE_ERROR_INVALID_CONFIG, VECTORSTORE_ERROR_INVALID_INPUT,
VECTORSTORE_ERROR_INVALID_VECTOR, VECTORSTORE_ERROR_NOT_FOUND, VECTORSTORE_ERROR_UNSUPPORTED_OPERATION, VectorStoreCall, VectorStoreError, WebSocketCall,
WebSocketClientFactory, WebSocketContext, WebSocketManagementClient, WebSocketManagementClientLike, wellFormedClientRequestId, WindowConfig, WindowLimit,
wrapError, wrapJobLedgerError, XMLSanitizationPattern,
compileVisibilityPolicy,
ComposedName,
dashStem,
DerivedName,
HOSTED_NAMESPACE_MAX,
hostedPinLead,
KEEPER_ACTIONS_GROUP,
KEEPER_ACTIONS_STREAM,
KeeperAnswer,
keeperDecision,
LOG_SOURCE_PREFIX,
LoggingProfile,
logGroupName,
logSourcePrefix,
NameEntry,
namespacedContext,
NamingContext,
NamingPins,
NamingProfile,
NamingScope,
namingScope,
pathStem,
physicalResourceName,
RESOURCE_NAME_RULES,
RESOURCE_NAMING_CONTRACT,
ResourceNameKind,
ResourceNameRule,
ROLE_POLICY_MAX,
s3AccountRegionalSuffix,
shortenResourceName,
sourceVisible,
synthCheck,
validateHostedNamespace,
validateNamingContext,
validateVisibilitySelector,
VisibilityFutureRules,
VisibilityManifest,
visibilityManifest,
VisibilityPolicy,
visibilityPreview,
VisibilityPreview,
VisibilityRules,
visibilityRuleVersion,
visibilitySelectorArns,
visibilitySelectorMatches,
VisibilityStatement
```
</details>
<!-- apptheory-api-docs:ts:end -->
