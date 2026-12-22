# AppTheory Python Documentation

<!-- AI Training: This is the OFFICIAL documentation index for AppTheory Python -->
**This directory contains the OFFICIAL package-local documentation for the AppTheory Python package (`apptheory`). For canonical cross-language external guidance, start at `docs/README.md`; use this directory for Python-specific quick starts, package build details, and maintainer-facing mirrors.**

## Quick links

### 🚀 Getting started
- [Getting Started](./getting-started.md) — install and run your first route locally.
- [Canonical Getting Started](../../docs/getting-started.md) — cross-language onboarding under the canonical docs root.

### 📚 Core documentation
- [Docs Contract](./_contract.yaml) — canonical Python package knowledgebase scope: fixed ingestible, optional ingestible, and contract-only docs.
- [API Reference](./api-reference.md) — key exports and where to find the authoritative public surface.
- [Core Patterns](./core-patterns.md) — routing, middleware, streaming, SSE, and error patterns.
- [Development Guidelines](./development-guidelines.md) — contract-only maintainer guidance for keeping the package docs set aligned.
- [Testing Guide](./testing-guide.md) — unit tests, contract tests, and repo gates.
- [Troubleshooting](./troubleshooting.md) — common failures and fixes.
- [Migration Guide](./migration-guide.md) — moving from raw handlers/frameworks.
- [Canonical Docs Index](../../docs/README.md) — canonical external navigation root for AppTheory.

### 🤖 AI knowledge base (YAML triad)
- Docs Contract: `py/docs/_contract.yaml`
- Concepts: `py/docs/_concepts.yaml`
- Patterns: `py/docs/_patterns.yaml`
- Decisions: `py/docs/_decisions.yaml`

## Package-local scope

- `docs/` is the canonical external docs root for AppTheory.
- `py/docs/` remains an official package-local surface for Python-specific examples and authoring details.
- Reflect shared user-facing guidance in `docs/` before treating `py/docs/` content as complete.
- `py/docs/_contract.yaml` and `py/docs/development-guidelines.md` are contract-only maintainer surfaces and should not be treated as user-facing knowledgebase content.
- `api-snapshots/py.txt` and `py/README.md` are sanctioned optional sources when a knowledgebase needs export-level or package-root context.

## Contract note

Portable behavior is defined by the fixture-backed contract:
`docs/development/planning/apptheory/supporting/apptheory-runtime-contract-v0.md`.

## Python semantic API map

`ASGIApp` and `WSGIApp` are the two applications a Python Lambda Web Function loads: each turns an ASGI or WSGI
request into an AppTheory `Request`, calls `serve`, and writes the `Response` back chunk by chunk — so a streamed body
reaches the client as it is produced, and a per-request `Context` keeps overlapping requests apart. See
[Lambda Web Functions](../../docs/features/web-functions.md#the-python-model-lambdas-server-your-asgi-or-wsgi-application).


The generated snapshot coverage index below proves export-name coverage only; it is not a substitute for
operator-facing API guidance. Keep these human-authored groups current when the Python surface grows:

- Runtime app model: `App`, `create_app`, `Context`, `Request`, `Response`, `create_test_env`, middleware hooks, and
  response helpers.
- Closed-default routing: `SecureApp`, `AuthPosture`, `public`, `optional`, `authenticated`, `authenticated_any_of`, `internal_only`,
  `SecurePrincipal`, `SecurePrincipalResolver`, `routes`, and app-bound secure OpenAPI generation.
- AWS adapters and test builders: `build_apigw_v2_request`, `build_lambda_function_url_request`,
  `build_appsync_event`, `build_sqs_event`, `build_kinesis_event`, and the corresponding `serve_*` entrypoints.
- MCP/OAuth surfaces: `McpServer`, registries, in-memory/Dynamo stores, bearer-token middleware, metadata handlers,
  DCR, PKCE, and protected-resource helpers.
- MCP facade: `register_mcp_facade(app, config)` takes the Go-shaped `FacadeConfig` and mounts the full route surface
  from the shared route algebra — the MCP transport routes, protected-resource and canonical/suffix authorization-server
  metadata, the derived authorize/token/register shapes (only when the matching handler factories are supplied), the
  opt-in root discovery route, and the stage-global callback — failing closed before any route is added. It registers
  the transport routes under one explicit `TRANSPORT_POSTURES` value (`iam` | `jwt` | `runtime-bearer` | `none-public`)
  and fails closed when the posture and the runtime bearer assertion disagree. The testkit helpers
  `counting_transport_handler`, `assert_credential_free_transport_denied`, and
  `assert_bearer_token_reaches_transport_handler` pin that a credential-free transport request is denied before it
  reaches the handler, and that a valid bearer token does reach it.
- Storage and data helpers: `ObjectStore`, `ObjectRef`, `create_s3_object_store`, `ObjectStoreUploadGranter`, `DynamoJobLedger`, and rate-limit
  primitives.
- Semantic vector helpers: `VectorStore`, `VectorRecord`, `QueryHit`, `SemanticIndex`, `SemanticRecord`,
  `FakeVectorStore`, `create_fake_vector_store`, `FakeEmbedder`, `S3VectorStore`, `create_s3_vector_store`,
  `S3VectorStoreConfig`, `TitanEmbedder`, `TitanEmbedderConfig`, `VectorStoreCall`, `VectorStoreError`,
  `DefaultTitanEmbedTextModelId`, `DefaultEmbeddingDimensions`, `DefaultQueryTopK`, `MaxQueryTopK`,
  `MaxPutDeleteBatchSize`, `VECTORSTORE_ERROR_INVALID_CONFIG`, `VECTORSTORE_ERROR_INVALID_INPUT`,
  `VECTORSTORE_ERROR_INVALID_VECTOR`, `VECTORSTORE_ERROR_DIMENSION_MISMATCH`, `VECTORSTORE_ERROR_EMBEDDING_FAILED`,
  `VECTORSTORE_ERROR_NOT_FOUND`, `VECTORSTORE_ERROR_UNSUPPORTED_OPERATION`, `EnvVectorBucketName`,
  `EnvVectorIndexName`, `EnvVectorIndexArn`, `EnvVectorDimension`, `EnvEmbeddingProvider`, `EnvEmbeddingModelId`,
  `EnvEmbeddingDimensions`, `EnvEmbeddingNormalize`,
  `PutVectorsInput`, `GetVectorsInput`, `DeleteVectorsInput`, `QueryVectorsInput`, `SemanticIndexConfig`,
  `normalize_top_k`, `validate_dimension`, `validate_vector`, and `validate_required_metadata`.
- MicroVM and generated contract helpers: `MicroVMController`, `MicroVMProviderLogging`,
  `MicroVMProviderCloudWatchLogging`, `MICROVM_ENV_LOGGING`, provider/session validators, and `generate_openapi`.

<!-- apptheory-api-docs:py:start -->
## Python snapshot coverage index

This index is maintained with `scripts/verify-api-docs.sh` so handwritten docs cannot drift from `api-snapshots/py.txt`.

<details>
<summary>881 exported top-level symbols</summary>

```text
AGENT_MCP_PATTERN, ASGIApp, App, AppError, AppSyncContext, AppSyncResolverEvent, AppSyncResolverInfo, AppSyncResolverRequest, AppTheoryError,
assert_bearer_token_reaches_transport_handler, assert_bearer_token_reaches_transport_handler_secure_app, assert_credential_free_transport_denied,
assert_credential_free_transport_denied_secure_app, assert_insufficient_scope_transport_denied, assert_insufficient_scope_transport_denied_secure_app,
AtomicRateLimiter, authenticated, authenticated_any_of, AutheoryProvider, AutheoryProviderOptions, authorization_authorize_path_for_resource_path,
authorization_register_path_for_resource_path, authorization_server_metadata_handler, authorization_server_path_for_resource_path,
AUTHORIZATION_SERVER_PREFIX, authorization_server_suffix_path_for_resource_path, authorization_token_path_for_resource_path, AuthorizationCodeRecord,
AuthorizationCodeStore, AuthorizationRequest, AuthorizationServerMetadata, AuthPosture, AuthPostureKind, AuthPrincipal, AWSLambdaMicroVMClient,
AWSLambdaMicroVMProvider, base_name, bearer_token_claims_from_context, bearer_token_from_headers, BearerTokenClaims, BearerTokenClaimsValidator,
BearerTokenRecord, BearerTokenValidationOptions, BearerTokenValidator, binary, bind_handler, bind_request, BindConfig, BindField, body,
bootstrap_oidc_discovery, BrokerExpiredError, BrokerLockedError, BrokerRevokedError, BrokerVersionConflictError, build_alb_target_group_request,
build_apigw_v2_request, build_appsync_event, build_dynamodb_stream_event, build_eventbridge_event, build_kinesis_event, build_lambda_function_url_request,
build_sns_event, build_sqs_event, build_stepfunctions_task_token_event, build_websocket_event, built_in_logging_profile_names, cache_control_isr,
cache_control_ssg, cache_control_ssr, callback_path_for_configured_path, CALLBACK_PATTERN_KEY, canonical_resource_url, canonicalize_issuer_url,
claude_dynamic_client_registration_policy, client_ip, ClientRecord, ClientStore, ClientVersionConflictError, Clock, cloudwatch_logs_subscription_data,
CloudWatchLogsSubscription, CloudWatchLogsSubscriptionLogEvent, CloudWatchLogsSubscriptionSummary, CodeExchangeRequest, COMMAND_AUTH_TOKEN, COMMAND_CREATE,
COMMAND_GET, COMMAND_INVOKE, COMMAND_LIST, COMMAND_RESUME, COMMAND_RUN, COMMAND_SESSION, COMMAND_SHELL_AUTH_TOKEN, COMMAND_SHELL_TOKEN, COMMAND_START,
COMMAND_STATUS, COMMAND_STOP, COMMAND_SUSPEND, COMMAND_TERMINATE, Config, ConsumeResult, Context, CONTEXT_KEY_BEARER_CLAIMS, CONTEXT_KEY_BEARER_TOKEN,
CONTRACT_VERSION, CONTRACT_VERSION_V1, CORSConfig, counting_transport_handler, CountingTransportHandler, create_app, create_aws_lambda_microvm_client,
create_aws_lambda_microvm_provider, create_emf_metric_sink, create_fake_microvm_client, create_fake_microvm_provider, create_fake_object_store,
create_fake_vector_store, create_fake_websocket_client_factory, create_kinesis_json_record, create_mcp_server, create_mcp_test_harness,
create_memory_microvm_session_registry, create_microvm_controller, create_microvm_lifecycle_adapter, create_microvm_registry_client,
create_real_microvm_controller, create_reconstructing_microvm_session_registry, create_s3_object_store, create_s3_vector_store,
create_tabletheory_microvm_session_registry, create_test_env, DCR_APPLICATION_TYPE_NATIVE, DCR_APPLICATION_TYPE_WEB,
DCR_REDIRECT_REASON_CODES, DCRRedirectVerdict, decode_cloudwatch_logs_subscription, decode_logging_profile_json, DEFAULT_CALLBACK_PATH,
default_capabilities, default_config, DEFAULT_FRONT_DOOR_SECRET_TTL_SECONDS, default_jobs_config, DEFAULT_JOBS_TABLE_NAME, default_logging_profile, default_mcp_stream_model,
default_mcp_task_model, default_microvm_controller_contract, default_microvm_lifecycle_contract, default_microvm_operation_contract,
default_microvm_provider_state_mappings, default_microvm_real_lifecycle_contract, default_microvm_session_registry_contract, DEFAULT_REFRESH_BUDGET_SECONDS,
DEFAULT_REFRESH_GRACE_WINDOW_SECONDS, DEFAULT_STREAM_TABLE_NAME, DEFAULT_TASK_TABLE_NAME, DefaultEmbeddingDimensions, DefaultQueryTopK,
DefaultTitanEmbedTextModelId, DeleteVectorsInput, detect_mcp_protocol_version, detect_mcp_protocol_version_for_message, DynamicClientRegistrationPolicy,
DynamicClientRegistrationRequest, DynamicClientRegistrationResponse, DynamoDBStreamRecordSummary, DynamoJobLedger, DynamoMcpStreamStore, DynamoMcpTaskStore,
DynamoRateLimiter, EMFMetricSink, encode_logging_profile_event, encode_logging_profile_event_with_sanitizer, ENDPOINT_KIND_AGENT, ENDPOINT_KIND_NAMESPACE,
ENDPOINT_KIND_PARTNER_AGENT, ENDPOINT_KIND_PARTNER_NAMESPACE, EndpointPath, EnvEmbeddingDimensions, EnvEmbeddingModelId, EnvEmbeddingNormalize,
EnvEmbeddingProvider, EnvJobsTableName, EnvVectorBucketName, EnvVectorDimension, EnvVectorIndexArn, EnvVectorIndexName, ERR_BEARER_TOKEN_EXPIRED,
ERR_BEARER_TOKEN_INSUFFICIENT_SCOPE, ERR_BEARER_TOKEN_INVALID_AUDIENCE, ERR_INVALID_AUTHORIZATION_HEADER, ERR_INVALID_BEARER_TOKEN, ERR_INVALID_URL,
ERR_MISSING_BEARER_TOKEN, ERROR_INVALID_GRANT, ERROR_INVALID_REQUEST, ERROR_REAUTH_REQUIRED, ERROR_TEMPORARILY_UNAVAILABLE, ERROR_UPSTREAM, ErrorType, etag,
event_bridge_pattern, event_bridge_rule, EventBridgeScheduledWorkloadResultSummary, EventBridgeScheduledWorkloadSummary, EventBridgeSelector,
EventBridgeWorkloadEnvelope, EventContext, FacadeCapabilities, FacadeConfig, FacadeRoute, FakeEmbedder, FakeMicroVMClient, FakeMicroVMProvider,
FakeObjectStore, FakeUpstreamProvider, FakeVectorStore, FakeWebSocketClientFactory, FakeWebSocketManagementClient, fixed_mcp_id_generator,
FixedWindowStrategy, format_duration, format_rfc3339_nano, format_window_id, FrontDoorVerification, generate_openapi, generate_openapi_json, get_day_window,
get_fixed_window, get_hour_window, get_logger, get_minute_window, GetVectorsInput, HandlerFactory, hash_key, header, HOOK_FAILURE, HOOK_PREPARE_IMAGE,
HOOK_READINESS, HOOK_READY, HOOK_RESUME, HOOK_RUN, HOOK_START, HOOK_STOP, HOOK_SUSPEND, HOOK_TEARDOWN, HOOK_TERMINATE, HOOK_VALIDATE,
hooks_from_emf_metric_sink, hooks_from_logger, hooks_from_profile_logger, html, html_stream, HTTP_ERROR_FORMAT_FLAT_LEGACY, HTTP_ERROR_FORMAT_NESTED,
IdGenerator, IDGenerator, insufficient_scope_www_authenticate, internal_only, is_microvm_terminal_state, is_supported_profile_output_field,
is_well_formed_client_request_id, ISSUER_MODE_FAMILY, ISSUER_MODE_ROUTE, job_lock_sort_key, job_meta_sort_key, job_partition_key, job_record_sort_key,
job_request_sort_key, JobLedgerError, jobs_table_name, JobsConfig, json, judge_dcr_redirect_uri, JWKSValidatorOptions, kinesis_cloudwatch_logs_subscription_record,
KinesisJsonRecord, KinesisJsonRecordSummary, KinesisPutRecordsFailure, KinesisPutRecordsFailureReport, KinesisPutRecordsFailureReportSummary,
KinesisPutRecordsResultRecord, Limit, LimitDecision, Limits, logging_profile_catalog, LOGGING_PROFILE_CLOUDWATCH_JSON, LOGGING_PROFILE_LEGACY,
LOGGING_PROFILE_LOCAL_DEV, LOGGING_PROFILE_PAYTHEORY_ALERT_V1, LOGGING_PROFILE_SCHEMA_VERSION, logging_profile_validation_errors,
LoggingProfileAlertingHints, LoggingProfileConfig, LoggingProfileEncoding, LoggingProfileEnrichment, LoggingProfileError, LoggingProfileErrorCapture,
LoggingProfileEvent, LoggingProfileJobContext, LoggingProfileRequestContext, LoggingProfileSanitization, LoggingProfileSanitizer,
LoggingProfileValidationError, ManualClock, ManualIdGenerator, map_microvm_provider_state, mask_first_last, mask_first_last4, matches_if_none_match,
MAX_CLIENT_REQUEST_ID_LENGTH, MAX_FRONT_DOOR_SECRET_TTL_SECONDS, max_length, MAX_PRESIGN_PUT_EXPIRES_IN, MAX_REFRESH_BUDGET_SECONDS, MAX_REFRESH_GRACE_WINDOW_SECONDS,
MAX_REFRESH_REUSE_RATE_CEILING, max_value, MaxPutDeleteBatchSize, MaxQueryTopK, MCP_CODE_HEADER_MISMATCH, MCP_CODE_INTERNAL_ERROR, MCP_CODE_INVALID_PARAMS,
MCP_CODE_INVALID_REQUEST, MCP_CODE_METHOD_NOT_FOUND, MCP_CODE_MISSING_REQUIRED_CLIENT_CAPABILITY, MCP_CODE_PARSE_ERROR, MCP_CODE_SERVER_ERROR,
MCP_CODE_UNSUPPORTED_PROTOCOL_VERSION, MCP_HEADER_LAST_EVENT_ID, MCP_HEADER_METHOD, MCP_HEADER_NAME, MCP_HEADER_PROTOCOL_VERSION, MCP_HEADER_SESSION_ID,
MCP_PROTOCOL_SHAPE_2025_11_25, MCP_PROTOCOL_SHAPE_2026_07_28, MCP_PROTOCOL_SHAPE_UNKNOWN, MCP_PROTOCOL_VERSION, MCP_PROTOCOL_VERSION_2026_07_28,
MCP_PROTOCOL_VERSION_LEGACY, MCP_PROTOCOL_VERSION_PRIOR, MCP_RESULT_TYPE_COMPLETE, MCP_RESULT_TYPE_INPUT_REQUIRED, McpCacheableResultConfig, McpCacheHint,
McpCacheScope, McpContentBlock, McpDiscoverResult, McpEventNotFoundError, McpExtensionCapabilities, McpInputRequest, McpInputRequiredResult, McpJSONRecord,
McpJSONValue, McpPromptArgument, McpPromptDef, McpPromptHandler, McpPromptMessage, McpPromptRegistry, McpPromptResult, McpProtocolShape, McpRequestID,
McpResourceContent, McpResourceContext, McpResourceDef, McpResourceHandler, McpResourceRegistry, McpResourceTemplateDef, McpResultType, McpRPCError,
McpRPCRequest, McpRPCResponse, McpServer, McpServerIdentity, McpServerOptions, McpSession, McpSessionNotFoundError, McpSessionStore, McpSSEEvent,
McpStreamEvent, McpStreamingToolHandler, McpStreamNotFoundError, McpStreamStore, McpTask, McpTaskInvalidCursorError, McpTaskListRequest, McpTaskListResult,
McpTaskLookup, McpTaskNotFoundError, McpTaskRecord, McpTaskRuntimeOptions, McpTaskStatus, McpTaskStore, McpTaskSupport, McpTaskTerminalError, McpTestHarness,
McpTestResult, McpTestSSEFrame, McpToolContext, McpToolDef, McpToolExecution, McpToolHandler, McpToolRegistry, McpToolResult, MemoryAuthorizationCodeStore,
MemoryClientStore, MemoryMcpSessionStore, MemoryMcpStreamStore, MemoryMcpTaskStore, MemoryMicroVMSessionRegistry, MemoryRateLimitStore,
MemoryRouteRefreshBrokerStore, MemoryTransactionStore, MICROVM_AWS_LAMBDA_PROVIDER_ID, MICROVM_CONTRACT_NAME, MICROVM_CONTRACT_VERSION,
MICROVM_CONTRACT_VERSION_M16, MICROVM_CONTROLLER_AUTH_DEFAULT_DENY, MICROVM_DEFAULT_SESSION_PROVIDER_ID, MICROVM_ENV_EGRESS_NETWORK_CONNECTOR_REFS,
MICROVM_ENV_EXECUTION_ROLE_ARN, MICROVM_ENV_IMAGE_REF, MICROVM_ENV_INGRESS_NETWORK_CONNECTOR_REFS, MICROVM_ENV_LOGGING, MICROVM_ENV_NETWORK_CONNECTOR_REFS,
MICROVM_ERROR_CONTROLLER_COMMAND_FAILED, MICROVM_ERROR_CONTROLLER_INCOMPLETE, MICROVM_ERROR_FORBIDDEN_FIELD, MICROVM_ERROR_INVALID_CONTRACT,
MICROVM_ERROR_INVALID_CONTROLLER_REQUEST, MICROVM_ERROR_INVALID_LIFECYCLE_EVENT, MICROVM_ERROR_LIFECYCLE_BYPASS, MICROVM_ERROR_LIFECYCLE_HOOK_FAILED,
MICROVM_ERROR_LIFECYCLE_INCOMPLETE, MICROVM_ERROR_OPERATION_CONTRACT_INCOMPLETE, MICROVM_ERROR_PROVIDER_OPERATION_FAILED,
MICROVM_ERROR_PROVIDER_OPERATION_UNSUPPORTED, MICROVM_ERROR_PROVIDER_REQUEST_INVALID, MICROVM_ERROR_PROVIDER_STATE_MAPPING_INCOMPLETE,
MICROVM_ERROR_RAW_SDK_ESCAPE_HATCH, MICROVM_ERROR_REAL_LIFECYCLE_INCOMPLETE, MICROVM_ERROR_ROUTE_CONTRACT_INCOMPLETE, MICROVM_ERROR_SESSION_OWNER_MISMATCH,
MICROVM_ERROR_SESSION_REGISTRY_INCOMPLETE, MICROVM_ERROR_TENANT_BINDING_VIOLATION, MICROVM_ERROR_TOKEN_SAFETY_VIOLATION,
MICROVM_ERROR_UNAUTHENTICATED_CONTROLLER, microvm_session_from_registry_record, microvm_session_key, microvm_session_record_to_registry_record,
microvm_session_registry_model_definition, MICROVM_SESSION_REGISTRY_MODEL_NAME, microvm_session_registry_partition_key, microvm_session_registry_sort_key,
MICROVM_SESSION_REGISTRY_TABLE_ENV, microvm_session_registry_table_name, MICROVM_SESSION_REGISTRY_TABLE_NAME,
microvm_session_token_metadata_from_provider_token, MicroVMAuthContext, MicroVMClientCall, MicroVMCommand, MicroVMController, MicroVMControllerAuthContract,
MicroVMControllerCommandContract, MicroVMControllerContract, MicroVMControllerDeploymentDefaults, MicroVMControllerEnvelopeContract,
MicroVMControllerInvokeRequest, MicroVMControllerRequest, MicroVMControllerResponse, MicroVMCreateSessionInput, MicroVMEscapeHatches,
MicroVMLifecycleAdapter, MicroVMLifecycleContract, MicroVMLifecycleEvent, MicroVMLifecycleHandler, MicroVMLifecycleHook, MicroVMLifecycleHookSpec,
MicroVMLifecycleResult, MicroVMLifecycleState, MicroVMLifecycleTransition, MicroVMProviderCall, MicroVMProviderCloudWatchLogging, MicroVMProviderIdlePolicy,
MicroVMProviderInvokeInput, MicroVMProviderInvokeOutput, MicroVMProviderListInput, MicroVMProviderListOutput, MicroVMProviderLogging,
MicroVMProviderPortScope, MicroVMProviderRunInput, MicroVMProviderSession, MicroVMProviderSessionBinding, MicroVMProviderSessionInput, MicroVMProviderToken,
MicroVMProviderTokenInput, MicroVMRealController, MicroVMRegistryClient, MicroVMSafeError, MicroVMSessionCommandInput, MicroVMSessionListInput,
MicroVMSessionQueryInput, MicroVMSessionReconstructionHook, MicroVMSessionReconstructionRequest, MicroVMSessionRecord, MicroVMSessionRegistryContract,
MicroVMSessionRegistryRecord, MicroVMSessionSpec, MicroVMSessionStatus, MicroVMSessionTokenMetadata, min_length, MIN_REFRESH_BUDGET_SECONDS,
MIN_REFRESH_REUSE_RATE_CEILING, min_value, MultiWindowStrategy, NAMESPACE_MCP_PATTERN, new_autheory_provider, new_authorization_server_metadata, new_error,
new_job_ledger_error, new_jwks_validator, new_memory_bearer_token_validator, new_pkce_code_verifier, new_protected_resource_metadata,
new_static_test_provider, NoOpLogger, normalize_callback_path, normalize_dynamodb_stream_record, normalize_eventbridge_scheduled_workload,
normalize_eventbridge_workload_envelope, normalize_stage, normalize_top_k, OAuthBearerError, ObjectRef, ObjectStore,
OBJECTSTORE_ERROR_INVALID_ENCRYPTION_CONFIG, OBJECTSTORE_ERROR_INVALID_GET_LIMIT, OBJECTSTORE_ERROR_INVALID_PRESIGN_PUT, OBJECTSTORE_ERROR_INVALID_REF,
OBJECTSTORE_ERROR_INVALID_STORE_CONFIG, OBJECTSTORE_ERROR_NOT_FOUND, OBJECTSTORE_ERROR_OBJECT_TOO_LARGE, OBJECTSTORE_ERROR_UNSUPPORTED_OPERATION,
ObjectStoreCall, ObjectStoreDeleteInput, ObjectStoreError, ObjectStoreGetInput, ObjectStoreGetOutput, ObjectStoreOperation, ObjectStorePresignPutInput,
ObjectStorePresignPutOutput, ObjectStorePutInput, ObjectStoreUploadGranter, ObservabilityHooks, one_of, OpenAPIAuthSchemes, OpenAPIFieldSpec,
OpenAPIRequestSpec, OpenAPIResponseSpec, OpenAPIRouteSpec, OpenAPISpec, OpenAPIValidationRule, OPERATION_AUTH_TOKEN, OPERATION_GET, OPERATION_INVOKE,
OPERATION_LIST, OPERATION_RESUME, OPERATION_RUN, OPERATION_SHELL_AUTH_TOKEN, OPERATION_SHELL_TOKEN, OPERATION_SUSPEND, OPERATION_TERMINATE, optional,
ORIGIN_REACHABILITIES, origin_url, original_host, original_uri, PARAM_AGENT_ID, PARAM_CLIENT_NAMESPACE, PARAM_PARTNER_ID, parse_mcp_path,
parse_mcp_test_sse_frames, parse_object_ref, PARTNER_AGENT_MCP_PATTERN, PARTNER_NAMESPACE_MCP_PATTERN, path, pattern, payment_xml_patterns,
pkce_challenge_s256, pkce_verify_s256, PolicyDecision, PrincipalAuthHook, PrincipalKind, ProfileLogger, ProfileLoggerOptions,
protected_resource_metadata_handler, protected_resource_path_for_resource_path, protected_resource_path_from_mcp_path, PROTECTED_RESOURCE_PREFIX,
protected_resource_www_authenticate, ProtectedResourceMetadata, Provider, ProviderError, ProviderMetadata, public, PutVectorsInput, query, QueryHit,
QueryVectorsInput, rapid_connect_xml_patterns, rate_limit_table_name, RateLimitBucketKey, RateLimitEntry, RateLimiter, RateLimiterError, RateLimitKey,
RateLimitResult, RateLimitStore, RateLimitStrategy, RateLimitWindow, RealClock, RealIdGenerator, reconstruct_microvm_session_record,
ReconstructingMicroVMSessionRegistry, REFRESH_CHAIN_ROOT_GENERATION, REFRESH_REUSE_RATE_OPERATION, REFRESH_REUSE_RATE_WINDOW_SECONDS, REFRESH_SWEEP_DEFERRED,
REFRESH_SWEEP_NO_LIVE_HEAD, REFRESH_SWEEP_REVOKED_FAMILY, REFRESH_SWEEP_ROTATED, REFRESH_SWEEP_TERMINAL_VERDICT, RefreshRequest, RefreshSweepConfig,
RefreshSweeper, RefreshSweepResult, register_controller_routes, register_mcp_facade, register_mcp_facade_secure, register_microvm_controller_routes,
report_kinesis_put_records_failures, Request, REQUEST_ID_SOURCE_DEFAULT, REQUEST_ID_SOURCE_SERVER, require_bearer_token_middleware,
require_eventbridge_workload_envelope, RequireBearerTokenOptions, required, required_forbidden_microvm_operation_fields, resource_indicator_matches,
resource_metadata_url_from_mcp_endpoint, resource_name, resource_path_from_protected_resource_path, Response, rfc9728_resource_metadata_url,
RootDiscoveryConfig, ROUTE_REFRESH_EVENT_GRACE_SERVED, ROUTE_REFRESH_EVENT_ISSUED, ROUTE_REFRESH_EVENT_LOCK_ACQUIRED, ROUTE_REFRESH_EVENT_REFRESHED,
ROUTE_REFRESH_EVENT_REUSE, ROUTE_REFRESH_EVENT_STATE_FAILURE, ROUTE_REFRESH_EVENT_UPSTREAM_REAUTH_REQUIRED, ROUTE_REFRESH_EVENT_VALIDATION_REJECTED,
ROUTE_REFRESH_EXPIRY_SIGNAL_ABSENT, ROUTE_REFRESH_EXPIRY_SIGNAL_EXPIRED, ROUTE_REFRESH_MAX_HANDLE_TTL_SECONDS, ROUTE_REFRESH_MIN_HANDLE_TTL_SECONDS,
ROUTE_REFRESH_OUTCOME_ACCESS_TOKEN_ONLY, ROUTE_REFRESH_OUTCOME_BINDING_REJECTED, ROUTE_REFRESH_OUTCOME_RATE_LIMITED, ROUTE_REFRESH_OUTCOME_REVOKED_FAMILY,
ROUTE_REFRESH_OUTCOME_REVOKED_WALK, ROUTE_REFRESH_REASON_ACCESS_TOKEN_ONLY, ROUTE_REFRESH_REASON_ALREADY_SERVED, ROUTE_REFRESH_REASON_BINDING_REJECTED,
ROUTE_REFRESH_REASON_CLIENT_MISMATCH, ROUTE_REFRESH_REASON_CLIENT_REJECTED, ROUTE_REFRESH_REASON_FAMILY_REVOKE_FAILED,
ROUTE_REFRESH_REASON_FAMILY_REVOKE_UNAVAILABLE, ROUTE_REFRESH_REASON_HANDLE_MALFORMED, ROUTE_REFRESH_REASON_LINEAGE_VERIFIED,
ROUTE_REFRESH_REASON_LOCK_CONTENTION, ROUTE_REFRESH_REASON_RECORD_ABSENT, ROUTE_REFRESH_REASON_RECORD_EXPIRED, ROUTE_REFRESH_REASON_RECORD_REVOKED,
ROUTE_REFRESH_REASON_RECOVERY_PENDING, ROUTE_REFRESH_REASON_RESOURCE_MISMATCH, ROUTE_REFRESH_REASON_REWRITE_FAILURE, ROUTE_REFRESH_REASON_STORE_FAILURE,
ROUTE_REFRESH_REASON_SUCCESSOR_BODY, ROUTE_REFRESH_REASON_UPSTREAM_REJECTED, RouteInventory, RouteRefreshBrokerFamilyStore,
RouteRefreshBrokerHandleTTLReporter, RouteRefreshBrokerRecord, RouteRefreshBrokerSeeder, RouteRefreshBrokerStore, RouteRefreshEvent, RouteRefreshPolicy,
run_store_conformance, S3_ENCRYPTION_BUCKET_DEFAULT, S3_ENCRYPTION_KMS, S3_ENCRYPTION_S3_MANAGED, S3EncryptionConfig, S3EncryptionMode, S3ObjectStoreConfig,
S3VectorStore, S3VectorStoreConfig, safe_json_for_html, sanitize_error_envelope, sanitize_field_value, sanitize_fields, sanitize_json, sanitize_json_value,
sanitize_log_string, sanitize_xml, SecureApp, SecureOpenAPISpec, SecurePrincipal, SecurePrincipalResolver, SecureRoute, SemanticIndex, SemanticIndexConfig,
SemanticRecord, sequence_mcp_id_generator, set_keys, set_logger, SlidingWindowStrategy, SourceProvenance, sse, sse_event_stream, SSEEvent, StageGlobalRoute,
STATE_FAILED, STATE_IMAGE_PREPARED, STATE_IMAGE_PREPARING, STATE_READINESS_PROBING, STATE_READY, STATE_REQUESTED, STATE_RESUMING, STATE_RUNNING,
STATE_STARTED, STATE_STARTING, STATE_STOPPED, STATE_STOPPING, STATE_SUSPENDED, STATE_SUSPENDING, STATE_TEARING_DOWN, STATE_TERMINATED, STATE_TERMINATING,
STATE_VALIDATED, STATE_VALIDATING, StaticTestProvider, StaticTestProviderOptions, stepfunctions_task_token, StoreError, Stores, StreamResult,
StructuredLogger, supported_endpoint_templates, supported_issuer_modes, supported_oauth_discovery_templates, supported_oauth_facade_templates,
supported_stage_global_routes, TableTheoryMicroVMSessionRegistry, TestEnv, text, timeout_middleware, TimeoutConfig, TimeWindow, TitanEmbedder,
TitanEmbedderConfig, TokenClaims, TokenExpectations, TokenSet, TransactionRecord, TransactionStore, TRANSPORT_POSTURES, unix_seconds,
unsupported_object_store_operation, URL_MODE_PUBLIC_BASE_URL, URL_MODE_REQUEST_HOST, UsageStats, UsageWindow, validate_dimension,
validate_dynamic_client_registration_request, validate_endpoint_path, validate_logging_profile, validate_microvm_controller_contract,
validate_microvm_controller_request, validate_microvm_escape_hatches, validate_microvm_lifecycle_contract, validate_microvm_operation_contract,
validate_microvm_provider_invoke_input, validate_microvm_provider_list_input, validate_microvm_provider_run_input, validate_microvm_provider_session,
validate_microvm_provider_session_input, validate_microvm_provider_token, validate_microvm_provider_token_input, validate_microvm_real_lifecycle_contract,
validate_microvm_session_record, validate_microvm_session_registry_contract, validate_microvm_session_registry_record, validate_microvm_session_status,
validate_microvm_session_token_metadata, validate_object_ref, validate_or_raise, validate_pkce_code_verifier, validate_presign_put_input,
validate_required_metadata, validate_value, validate_vector, validation_error, VALIDATION_RULE_ENUM, VALIDATION_RULE_MAX, VALIDATION_RULE_MAX_LENGTH,
VALIDATION_RULE_MIN, VALIDATION_RULE_MIN_LENGTH, VALIDATION_RULE_PATTERN, VALIDATION_RULE_REQUIRED, ValidationFieldError, ValidationRule, vary, VectorRecord,
VectorStore, VECTORSTORE_ERROR_DIMENSION_MISMATCH, VECTORSTORE_ERROR_EMBEDDING_FAILED, VECTORSTORE_ERROR_INVALID_CONFIG, VECTORSTORE_ERROR_INVALID_INPUT,
VECTORSTORE_ERROR_INVALID_VECTOR, VECTORSTORE_ERROR_NOT_FOUND, VECTORSTORE_ERROR_UNSUPPORTED_OPERATION, VectorStoreCall, VectorStoreError, WSGIApp, WebSocketCall,
WebSocketContext, well_formed_client_request_id, WindowConfig, WindowLimit, wrap_error, wrap_job_ledger_error,
compile_visibility_policy,
dash_stem,
HOSTED_NAMESPACE_MAX,
hosted_pin_lead,
KEEPER_ACTIONS_GROUP,
KEEPER_ACTIONS_STREAM,
KEEPER_ALLOWED_NO_EVENTS,
keeper_decision,
KEEPER_EVENTS,
KEEPER_NOT_SHARED,
log_group_name,
LOG_SOURCE_PREFIX,
log_source_prefix,
naming_scope,
NAMING_SCOPE_ACCOUNT,
NAMING_SCOPE_ACCOUNT_REGION,
NAMING_SCOPE_NOT_UNIQUE,
namespaced_context,
path_stem,
physical_resource_name,
RESOURCE_NAME_RULES,
RESOURCE_NAMING_CONTRACT,
ROLE_POLICY_MAX,
s3_account_regional_suffix,
shorten_resource_name,
source_visible,
synth_check,
UNKNOWN_NAMING_SCOPE,
validate_hosted_namespace,
validate_naming_context,
validate_visibility_selector,
visibility_manifest,
visibility_preview,
visibility_rule_version,
visibility_selector_arns,
visibility_selector_matches
```
</details>
<!-- apptheory-api-docs:py:end -->
