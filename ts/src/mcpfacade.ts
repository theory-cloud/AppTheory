import { Buffer } from "node:buffer";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";

import type { SSMClient as AwsSsmClient } from "@aws-sdk/client-ssm";

import type { App, AuthPosture, SecureRoute } from "./app.js";
import { Authenticated, createApp, Public, SecureApp } from "./app.js";
import type { Context, Handler, RouteGuard } from "./context.js";
import { AppTheoryError } from "./errors.js";
import {
  CONTRACT_VERSION,
  ISSUER_MODE_FAMILY,
  ISSUER_MODE_ROUTE,
  PARAM_AGENT_ID,
  PARAM_CLIENT_NAMESPACE,
  PARAM_PARTNER_ID,
  authorizationServerPathForResourcePath,
  callbackPathForConfiguredPath,
  mcpPath,
  oauthAuthorizationServerPath,
  oauthAuthorizationServerSuffixPath,
  oauthAuthorizePath,
  oauthRegisterPath,
  oauthTokenPath,
  parseMcpPath,
  resourcePathFromProtectedResourcePath,
  supportedEndpointTemplates,
  supportedIssuerModes,
  supportedOAuthDiscoveryTemplates,
  supportedOAuthFacadeTemplates,
  type EndpointKind,
  type EndpointPath,
  type IssuerMode,
  type OAuthDiscoveryTemplate,
  type OAuthFacadeTemplate,
} from "./mcproutes.js";
import {
  authorizationServerMetadataHandler,
  BrokerExpiredError,
  BrokerFamilyMismatchError,
  BrokerFamilyStateUnavailableError,
  BrokerLegacyLineageUnsupportedError,
  BrokerLockedError,
  BrokerNotFoundError,
  BrokerFamilyExistsError,
  BrokerRevokedError,
  BrokerSuccessorExistsError,
  BrokerVersionConflictError,
  canonicalizeIssuerURL,
  canonicalResourceURL,
  hashKey,
  newPKCECodeVerifier,
  pkceChallengeS256,
  pkceVerifyS256,
  protectedResourceMetadataHandler,
  ProviderError,
  requireBearerTokenGuard,
  REFUSAL_REASON_UNCLASSIFIED,
  type AuthorizationCodeRecord,
  type AuthorizationServerMetadata,
  type ClientRecord,
  type ProtectedResourceMetadata,
  type Provider,
  type ProviderErrorClass,
  type RefusalHook,
  type RequireBearerTokenOptions,
  type RouteRefreshBrokerHandleTTLReporter,
  type RouteRefreshBrokerRecord,
  type RouteRefreshBrokerTransactionalFamilyStore,
  type Stores,
  type TokenClaims,
  type TokenSet,
  type TransactionRecord,
  type UpstreamFetchTimeoutReporter,
  TransactionCapacityExceededError,
} from "./oauth/index.js";
import { originURL } from "./response.js";
import type { Headers, Response } from "./types.js";

/**
 * URL mode selects the source of absolute URLs in facade metadata documents.
 *
 * `public_base_url` uses `publicBaseURL`, fixed at registration time, for a
 * front door or CDN that owns the public origin. `request_host` derives the
 * origin from each normalized request for direct API Gateway custom-domain and
 * test deployments.
 */
export type UrlMode = "public_base_url" | "request_host";

export const URL_MODE_PUBLIC_BASE_URL: UrlMode = "public_base_url";
export const URL_MODE_REQUEST_HOST: UrlMode = "request_host";

/**
 * Transport posture for the MCP transport routes.
 *
 * `iam` and `jwt` are enforced by the gateway; `runtime-bearer` validates an
 * RFC 9728 bearer token in the runtime; `none-public` is the explicit public
 * posture and is never a default.
 */
export type McpTransportPosture =
  "iam" | "jwt" | "runtime-bearer" | "none-public";

export const TRANSPORT_POSTURES: readonly McpTransportPosture[] = [
  "iam",
  "jwt",
  "runtime-bearer",
  "none-public",
];

/**
 * The declared direct-origin posture of the front door that fronts this facade.
 *
 * The value mirrors the CDK construct's `AppTheoryMcpOriginReachability`
 * decision, so one application-owned constant can feed both the construct prop
 * and this config. Only `fronted` changes runtime behavior: `disabled` and
 * `locked` are enforced at the edge, where the construct proves them, and are
 * recorded here so the runtime can refuse a contradictory front-door
 * declaration instead of silently ignoring it.
 */
export type McpOriginReachability = "disabled" | "locked" | "fronted";

export const ORIGIN_REACHABILITIES: readonly McpOriginReachability[] = [
  "disabled",
  "locked",
  "fronted",
];

/**
 * Declares the app-owned front-door header this runtime verifies on every
 * derived route under `originReachability: "fronted"`.
 *
 * The front door (for example an application-owned CloudFront distribution
 * whose origin is the execute-api hostname) injects `headerName: secretValue`
 * on every origin request. Three copies of that value must come from one
 * application-owned constant — the CDK construct prop (digest only), the
 * distribution's origin custom-header configuration, and this config — because
 * the runtime shares routes with the construct, never configuration environment
 * variables.
 */
export interface FrontDoorVerification {
  /**
   * The origin request header the front door injects. 1 to 64 characters of
   * `[A-Za-z0-9-]`, and never a request header that rewrites the origin
   * contract.
   */
  headerName: string;
  /**
   * The literal header value. 32 to 128 characters of `[A-Za-z0-9._~-]`. It is
   * compared in constant time on every request and never appears in a response.
   * Mutually exclusive with {@link FrontDoorVerification.secretParameterName}.
   */
  secretValue?: string;
  /**
   * The well-known, stage-qualified SSM parameter that holds the header value,
   * mutually exclusive with {@link FrontDoorVerification.secretValue}.
   *
   * A fully qualified name from `/`, at most 1011 characters and fifteen levels,
   * in the `[A-Za-z0-9_.-/]` alphabet a CloudFormation `ssm` dynamic reference
   * accepts, and never in the reserved `aws`/`ssm` hierarchy. The value is read
   * lazily in the request path — never by a background timer — cached for
   * {@link FacadeConfig.frontDoorSecretTTLSeconds}, and re-read on a
   * verification mismatch, so a rotation takes effect without a redeploy. An
   * unreadable parameter refuses every derived route with `403 app.forbidden`.
   */
  secretParameterName?: string;
}

/**
 * Reads a front-door secret parameter by name.
 *
 * The default reads AWS Systems Manager Parameter Store with decryption enabled,
 * created lazily on the first request in the execution environment. Supply one
 * to serve the same well-known name from another source — the local runner's
 * credential-free parameter store, for example — and to keep unit tests free of
 * AWS calls.
 */
export type FrontDoorSecretReader = (parameterName: string) => Promise<string>;

/** Default parameter cache lifetime in one execution environment. */
export const DEFAULT_FRONT_DOOR_SECRET_TTL_SECONDS = 300;

/** Largest accepted parameter cache lifetime. */
export const MAX_FRONT_DOOR_SECRET_TTL_SECONDS = 3600;

/**
 * Lower bound between mismatch-triggered parameter reads. A rotated value is
 * picked up within this window, and a caller that sends bogus headers cannot
 * drive one Parameter Store read per request.
 */
const FRONT_DOOR_SECRET_REFRESH_FLOOR_MS = 1000;

/**
 * Returns an application-owned handler for one endpoint kind. Factories run
 * during facade registration, never during request handling.
 */
export type HandlerFactory = (kind: EndpointKind) => Handler;

/** RFC 8414 capability lists advertised by the facade. */
export interface FacadeCapabilities {
  responseTypes?: string[];
  grantTypes?: string[];
  tokenEndpointAuthMethods?: string[];
  codeChallengeMethods?: string[];
}

/** The fully resolved capability lists used when a field is not overridden. */
export interface ResolvedCapabilities {
  responseTypes: string[];
  grantTypes: string[];
  tokenEndpointAuthMethods: string[];
  codeChallengeMethods: string[];
}

/** The golden-path OAuth capabilities. */
export function defaultCapabilities(): ResolvedCapabilities {
  return {
    responseTypes: ["code"],
    grantTypes: ["authorization_code", "refresh_token"],
    tokenEndpointAuthMethods: ["none"],
    codeChallengeMethods: ["S256"],
  };
}

/**
 * Configures the optional, unscoped authorization-server discovery document.
 * Every endpoint is fixed at registration time and belongs to the upstream
 * authorization server.
 */
export interface RootDiscoveryConfig {
  issuerURL: string;
  authorizationEndpointURL: string;
  tokenEndpointURL: string;
  registrationEndpointURL: string;
  jwksURI: string;
  scopes: string[];
}

/**
 * The encoded static policy of the brokered route refresh handle (DESIGN §8.4).
 * It is a `FacadeConfig` field, never an environment variable, and it is
 * required whenever the framework-owned front channel is configured: a missing
 * or zero value is a registration error, not a silent fallback.
 *
 * - `handleTTLSeconds` is the local lifetime of a route refresh handle, in
 *   seconds, and must lie in `[60, 2592000]`. The store applies it; a broker
 *   store that reports its own lifetime through
 *   `routeRefreshBrokerHandleTTLSeconds()` must agree with it.
 * - `graceWindowSeconds` is the lost-response replay window measured from the
 *   winning rotation. Absent or zero selects `DEFAULT_REFRESH_GRACE_WINDOW_SECONDS`;
 *   inside the window the rotated handle replays the full stored successor body.
 *   At and beyond the window the family is revoked with no token material.
 * - `reuseRateCeiling` is retained for configuration compatibility and must lie
 *   in `[9, 120]`; no refresh path uses it now that the beyond-grace serve was
 *   removed.
 * - `refreshBudgetSeconds` is the encoded time budget of one upstream refresh
 *   call. Absent selects `DEFAULT_REFRESH_BUDGET_SECONDS`; it must lie in
 *   `[MIN_REFRESH_BUDGET_SECONDS, MAX_REFRESH_BUDGET_SECONDS]`, where the
 *   ceiling keeps the budget inside the broker lock TTL it has to outlive. It is
 *   a configuration field, never an environment variable.
 */
export interface RouteRefreshPolicy {
  handleTTLSeconds: number;
  graceWindowSeconds?: number;
  reuseRateCeiling: number;
  refreshBudgetSeconds?: number;
}

/** Configures the complete route-algebra MCP OAuth facade. */
export interface FacadeConfig {
  /** Absolute HTTPS issuer advertised by both metadata families in family mode. */
  issuerURL: string;
  /** Absolute HTTPS key-set URL advertised by both metadata families. */
  jwksURI: string;
  /** Optional RFC 8414 registration-endpoint override; defaults to issuer + /register. */
  registrationEndpointURL?: string;
  /** Per-route issuer/resource derivation; defaults to family. */
  issuerMode?: IssuerMode;
  urlMode: UrlMode;
  publicBaseURL?: string;
  /** Optional stage-global upstream callback path override. */
  upstreamCallbackPath?: string;
  /** Required in request-host mode; the normalized authority must exact-match. */
  allowedHostnames?: string[];
  /** A non-empty scope set is required for every contract endpoint kind. */
  scopes: Partial<Record<EndpointKind, string[]>>;
  /** Selectively overrides {@link defaultCapabilities}. */
  capabilities?: FacadeCapabilities;
  /** Serves every POST, GET, and DELETE MCP endpoint pattern. */
  mcpHandler: Handler;
  /** All-or-none with tokenHandler; AppTheory mounts only the derived paths. */
  authorizeHandler?: HandlerFactory;
  tokenHandler?: HandlerFactory;
  /** Mounts the derived registration path per kind; absent mounts none. */
  registerHandler?: HandlerFactory;
  /** Mounts the single stage-global upstream callback; absent mounts none. */
  callbackHandler?: Handler;
  /** Optionally installs one static root authorization-server discovery route. */
  rootAuthorizationServer?: RootDiscoveryConfig;
  /** How the MCP transport routes are authorized; defaults to iam. */
  transportPosture?: McpTransportPosture;
  /** Valid only with runtime-bearer; refused under every other posture. */
  requireBearerToken?: RequireBearerTokenOptions;

  /**
   * Records the direct-origin posture the CDK construct declared, so one
   * application-owned constant can feed both surfaces. Omitted leaves the
   * posture unrecorded; `disabled` and `locked` are edge-enforced and add no
   * runtime check. `fronted` requires {@link FacadeConfig.frontDoorVerification}
   * and refuses every derived route whose front-door header is absent or wrong.
   */
  originReachability?: McpOriginReachability;

  /**
   * The app-owned front-door header this runtime verifies on every derived
   * route (transport and OAuth facade paths) under `originReachability:
   * "fronted"`. Registration fails closed when `fronted` is declared without
   * it, and it is rejected under every other posture: an undeclared or
   * unenforced front door would be a silent no-op.
   */
  frontDoorVerification?: FrontDoorVerification;

  /**
   * Reads {@link FrontDoorVerification.secretParameterName}. Omitted selects AWS
   * Systems Manager Parameter Store, created lazily on the first request in the
   * execution environment. Consulted by the parameter form only.
   */
  frontDoorSecretReader?: FrontDoorSecretReader;

  /**
   * How long a parameter value is reused before it is read again, bounded to
   * `(0, 3600]` seconds. Defaults to
   * {@link DEFAULT_FRONT_DOOR_SECRET_TTL_SECONDS}. A verification mismatch also
   * refreshes the value, so the first request carrying a rotated value is
   * admitted. Parameter form only.
   */
  frontDoorSecretTTLSeconds?: number;

  /**
   * Anchors the framework-owned front channel (DESIGN §8). When it is set,
   * AppTheory owns `/authorize`, the stage-global upstream callback, and the
   * `/token` authorization_code grant, and the rest of the front-channel field
   * set below is required. An absent provider leaves the front channel
   * unowned: an application either supplies its own
   * `authorizeHandler`/`tokenHandler` pair and `callbackHandler`, or registers
   * no OAuth surface at all. Setting any other front-channel field without
   * `provider` is a registration error.
   */
  provider?: Provider;
  /**
   * The five facade store SPIs the front channel persists through (DESIGN §7):
   * transaction, authorization code, client, route-refresh broker, and rate
   * limit. All five are required when `provider` is set. Each store owns its
   * own TTL (DESIGN §7 TTL column), so no TTL is configured here.
   *
   * The framework's in-memory reference stores are non-durable and do not
   * encrypt: they exist for deterministic tests and local development only. A
   * durable store implementation MUST encrypt the Encrypted* record fields at
   * rest (for example with persistence-layer encryption), because the facade
   * hands the store upstream material, including the upstream-minted access
   * token, exactly as the provider returned it and relies on the store to
   * protect it (DESIGN §7).
   */
  stores?: Stores;
  /**
   * The facade's own OAuth client registration at the upstream provider
   * (DESIGN §8.1): the upstream authorize request carries it and the
   * server-side upstream code exchange presents it. It is also the expected
   * azp/client_id of an upstream access token the facade validates
   * (DESIGN §5.2, §6), so a token minted for another client is refused.
   */
  upstreamClientID?: string;
  /**
   * The expected upstream issuer: the RFC 9207 `iss` value the upstream
   * callback pins before consuming the transaction or exchanging the code
   * (DESIGN §8.2) and the issuer the provider's `discovery` call must verify
   * before any published endpoint is trusted (DESIGN §5.2, §6). It must be an
   * absolute HTTPS URL with no query or fragment, normalized like `issuerURL`,
   * and it is distinct from the client-facing issuer.
   */
  upstreamIssuer?: string;
  /**
   * Scope values the facade adds to every upstream authorize request but never
   * requires from the MCP client, for example the `offline_access` lifecycle
   * scope that lets the upstream issue refresh material (FRAMEWORK_VS_POLICY
   * row 7). Absent adds none. Values are validated like `scopes`: trimmed,
   * non-empty, and well-formed Unicode.
   */
  lifecycleScopes?: string[];
  /**
   * Supplies the opaque provider hints for one authorize request (DESIGN §6):
   * it receives the request context and returns the hint map, for example the
   * `account_id` hint. A hint carries no authority — the provider derives
   * authentication account context from its own validated binding, not from
   * the hint (DESIGN §6). An absent function contributes no hints; a rejected
   * promise is a provider-call failure in the gateway class, so it maps to the
   * 502 upstream_error error page and never redirects (DESIGN §8.2).
   */
  providerHints?: (
    ctx: Context,
  ) => Record<string, string> | Promise<Record<string, string>>;
  /**
   * The static policy of the brokered route refresh handle. Required whenever
   * `provider` is set: a missing or zero policy is a registration error, not a
   * silent fallback.
   */
  routeRefreshPolicy?: RouteRefreshPolicy;
  /**
   * Optionally receives one schema-redacted route refresh broker event per
   * refresh state transition. The hook runs synchronously on the request path;
   * a throwing hook is contained, so telemetry can never fail a refresh. An
   * event carries hashes and route-derived identifiers only — never a token, a
   * handle, an authorization code, an ID token, or cookie material.
   */
  routeRefreshEvents?: RouteRefreshEventHook;
  /**
   * Optionally receives one structured, redacted event for every 400, 401,
   * 403, 404, and 405 the facade renders on its own routes (authorize,
   * callback, token, register, and the metadata documents), so a refusal a real
   * client hit is answerable from telemetry instead of being a bare status. The
   * MCP transport routes report through the MCP handler's own hook, so one
   * refusal is never reported twice. A throwing hook is contained.
   */
  refusalHook?: RefusalHook;
}

/** One endpoint-kind route family installed by the helper. */
export interface FacadeRoute {
  kind: EndpointKind;
  mcpPattern: string;
  mcpMethods: string[];
  protectedResourcePattern: string;
  discoveryCanonicalPattern: string;
  discoverySuffixPattern: string;
  authorizePattern: string;
  tokenPattern: string;
  registerPattern: string;
  /**
   * Reports whether transport authorization is attached to this route family
   * (false under the none-public posture). Mirrors the CDK construct's
   * authorizationRoutesAttached inventory field.
   */
  authorizationRoutesAttached: boolean;
}

/** A defensive snapshot of the installed facade surface. */
export interface RouteInventory {
  contractVersion: string;
  routes: FacadeRoute[];
  rootAuthorizationServerPattern: string;
  rootAuthorizationServerAttached: boolean;
  /** The stage-global upstream callback path. */
  callbackPattern: string;
  /** The resolved per-route issuer derivation mode. */
  issuerMode: IssuerMode;
}

const METADATA_VARY_HEADER =
  "Host, X-Forwarded-Host, X-AppTheory-Original-Host, X-FaceTheory-Original-Host, Forwarded, CloudFront-Forwarded-Proto, X-Forwarded-Proto";

const ERROR_PREFIX = "AppTheoryMcpFacade:";

const MCP_METHODS = ["POST", "GET", "DELETE"];

interface NormalizedConfig {
  issuerURL: string;
  jwksURI: string;
  registrationEndpointURL: string;
  issuerMode: IssuerMode;
  urlMode: UrlMode;
  publicBaseURL: string;
  upstreamCallbackPath: string;
  allowedHostnames: Set<string>;
  scopes: Record<EndpointKind, string[]>;
  capabilities: ResolvedCapabilities;
  mcpHandler: Handler;
  authorizeHandlers: Record<EndpointKind, Handler> | null;
  tokenHandlers: Record<EndpointKind, Handler> | null;
  registerHandlers: Record<EndpointKind, Handler> | null;
  callbackHandler: Handler | null;
  rootAuthorizationServer: AuthorizationServerMetadata | null;
  rootDiscoveryPath: string;
  transportPosture: McpTransportPosture;
  requireBearerToken: RequireBearerTokenOptions | undefined;
  originReachability: McpOriginReachability | "";
  frontDoorGuard: RouteGuard | null;
  frontChannel: FrontChannelConfig | null;
  refusalHook: RefusalHook | undefined;
}

/**
 * The validated front-channel field set of {@link FacadeConfig} (DESIGN §8):
 * the provider adapter and stores the front channel drives, the facade's own
 * upstream client, the expected upstream issuer, the injectable lifecycle
 * scopes, and the opaque provider-hint seam.
 */
interface FrontChannelConfig {
  provider: Provider;
  stores: Stores;
  upstreamClientID: string;
  upstreamIssuer: string;
  lifecycleScopes: string[];
  providerHints:
    | ((
        ctx: Context,
      ) => Record<string, string> | Promise<Record<string, string>>)
    | null;
  policy: NormalizedRouteRefreshPolicy;
  events: RouteRefreshEventHook | null;
}

/** The policy with every optional field resolved. */
interface NormalizedRouteRefreshPolicy {
  handleTTLSeconds: number;
  graceWindowSeconds: number;
  reuseRateCeiling: number;
  refreshBudgetSeconds: number;
}

interface RouteRegistration {
  method: string;
  pattern: string;
  handler: Handler;
  authRequired: boolean;
  // Route-level pre-middleware authorization guard. Every facade route that
  // requires runtime credential validation carries one so application
  // middleware cannot short-circuit it.
  guard?: RouteGuard | null;
  // The declared SecureApp authorization posture for this route, used only by
  // registerMcpFacadeSecure. The plain-App path ignores it and keeps expressing
  // its route security through `authRequired`.
  posture: AuthPosture;
}

/**
 * Thrown for a metadata request whose origin is missing, unsafe, or not
 * allowlisted. Rendered as HTTP 400 `{"error":"invalid_request_host"}`.
 */
class MetadataRequestError extends Error {
  constructor(message: string) {
    super(`${ERROR_PREFIX} ${message}`);
    this.name = "MetadataRequestError";
  }
}

/**
 * Installs the complete MCP OAuth facade described by the route-algebra
 * contract version and returns its route inventory. The helper owns
 * composition only: authorize and token routes are absent unless the
 * application supplies both handler factories.
 *
 * The whole plan is proven installable before the app receives its first facade
 * route, so a configuration the facade rejects, an invalid entry, or a
 * duplicate inside the plan adds no route at all. A collision with a route the
 * application already registered on this plain App is detected by the app's own
 * duplicate check while the plan is mounted: the plain App surface publishes no
 * route table, so the facade cannot pre-check that collision the way
 * {@link registerMcpFacadeSecure} can on a SecureApp.
 */
export function registerMcpFacade(
  app: App,
  config: FacadeConfig,
): RouteInventory {
  if (app === null || app === undefined) {
    throw new Error(`${ERROR_PREFIX} app is required`);
  }
  const normalized = normalizeConfig(config);
  const inventory = buildInventory(normalized);
  const registrations = buildRegistrations(normalized, inventory);
  registerRoutes(app, registrations);
  return cloneInventory(inventory);
}

/**
 * Installs the complete MCP OAuth facade on a closed-by-default
 * {@link SecureApp} and returns its route inventory.
 *
 * It is the SecureApp counterpart to {@link registerMcpFacade} and produces the
 * same route inventory and the same request-time behavior. The difference is
 * how each route's authority is declared: on the plain App surface the facade
 * expresses transport security with the `authRequired` route option, while here
 * every route must declare an explicit auth posture, so the facade declares the
 * posture each of its routes has always had.
 *
 * The SecureApp stays closed by default: this helper adds only the facade's own
 * routes, each with a declared posture, and it adds none of them when the plan
 * is rejected. The whole plan is proven installable before the app receives its
 * first facade route — every entry, and every collision with a route the app
 * already declares — so a thrown error means zero facade routes were added. A
 * route the application never declares remains undeliverable, and the
 * application's own SecurePrincipalResolver, tier, and PolicyHook keep
 * governing every non-facade route on the same app.
 */
export function registerMcpFacadeSecure(
  secureApp: SecureApp,
  config: FacadeConfig,
): RouteInventory {
  if (secureApp === null || secureApp === undefined) {
    throw new Error(`${ERROR_PREFIX} secure app is required`);
  }
  const normalized = normalizeConfig(config);
  const inventory = buildInventory(normalized);
  const registrations = buildRegistrations(normalized, inventory);
  preflightSecureRegistrations(secureApp, registrations);
  registerSecureRoutes(secureApp, registrations);
  return cloneInventory(inventory);
}

function normalizeConfig(config: FacadeConfig): NormalizedConfig {
  if (config === null || config === undefined) {
    throw new Error(`${ERROR_PREFIX} config is required`);
  }
  if (config.mcpHandler === undefined || config.mcpHandler === null) {
    throw new Error(`${ERROR_PREFIX} MCP handler is required`);
  }
  const transportPosture = normalizeTransportPosture(
    config.transportPosture,
    config.requireBearerToken,
  );
  const { originReachability, frontDoorGuard } = normalizeFrontDoorVerification(
    config.originReachability,
    config.frontDoorVerification,
    config.frontDoorSecretReader,
    config.frontDoorSecretTTLSeconds,
  );
  const normalized = normalizeDerivedConfig(config);
  normalized.transportPosture = transportPosture;
  normalized.requireBearerToken = config.requireBearerToken;
  normalized.originReachability = originReachability;
  normalized.frontDoorGuard = frontDoorGuard;
  normalized.refusalHook = config.refusalHook;
  normalized.mcpHandler = config.mcpHandler;
  normalized.callbackHandler = config.callbackHandler ?? null;

  const frontChannel = normalizeFrontChannel(config);
  normalized.frontChannel = frontChannel;

  validatePostureSurfaceConfig(
    transportPosture,
    normalized.authorizeHandlers,
    normalized.registerHandlers,
    normalized.callbackHandler,
    normalized.rootAuthorizationServer,
    frontChannel !== null,
  );
  return normalized;
}

function normalizeDerivedConfig(config: FacadeConfig): NormalizedConfig {
  const issuerURL = normalizeHTTPSURL(config.issuerURL, true);
  if (issuerURL === null) {
    throw new Error(
      `${ERROR_PREFIX} issuer URL must be an absolute HTTPS URL without query or fragment`,
    );
  }
  const jwksURI = normalizeHTTPSURL(config.jwksURI, false);
  if (jwksURI === null) {
    throw new Error(
      `${ERROR_PREFIX} JWKS URI must be an absolute HTTPS URL without fragment`,
    );
  }
  let registrationEndpointURL = config.registrationEndpointURL ?? "";
  if (registrationEndpointURL.trim() === "") {
    const derived = absoluteURLForPath(issuerURL, "/register");
    if (derived === null) {
      throw new Error(
        `${ERROR_PREFIX} registration endpoint URL must be an absolute HTTPS URL without fragment`,
      );
    }
    registrationEndpointURL = derived;
  } else {
    const normalized = normalizeHTTPSURL(registrationEndpointURL, false);
    if (normalized === null) {
      throw new Error(
        `${ERROR_PREFIX} registration endpoint URL must be an absolute HTTPS URL without fragment`,
      );
    }
    registrationEndpointURL = normalized;
  }

  const { publicBaseURL, allowedHostnames } = normalizeURLMode(config);

  const issuerMode = normalizeIssuerMode(config.issuerMode);
  const upstreamCallbackPath = resolveCallbackPath(config.upstreamCallbackPath);

  const scopes = normalizeScopes(config.scopes);
  const capabilities = normalizeCapabilities(config.capabilities);

  const { authorizeHandlers, tokenHandlers } = buildApplicationHandlers(
    config.authorizeHandler,
    config.tokenHandler,
  );
  const registerHandlers = buildRegisterHandlers(config.registerHandler);

  const { rootAuthorizationServer, rootDiscoveryPath } =
    normalizeRootDiscoveryConfig(config.rootAuthorizationServer);

  return {
    issuerURL,
    jwksURI,
    registrationEndpointURL,
    issuerMode,
    urlMode: config.urlMode,
    publicBaseURL,
    refusalHook: config.refusalHook,
    upstreamCallbackPath,
    allowedHostnames,
    scopes,
    capabilities,
    mcpHandler: config.mcpHandler,
    authorizeHandlers,
    tokenHandlers,
    registerHandlers,
    callbackHandler: config.callbackHandler ?? null,
    rootAuthorizationServer,
    rootDiscoveryPath,
    transportPosture: "iam",
    requireBearerToken: undefined,
    originReachability: "",
    frontDoorGuard: null,
    frontChannel: null,
  };
}

function normalizeIssuerMode(mode: IssuerMode | undefined): IssuerMode {
  if (mode === undefined || mode === null || String(mode) === "") {
    return ISSUER_MODE_FAMILY;
  }
  if (!supportedIssuerModes().includes(mode)) {
    throw new Error(
      `${ERROR_PREFIX} IssuerMode ${JSON.stringify(mode)} must be one of family, route`,
    );
  }
  return mode;
}

function resolveCallbackPath(configured: string | undefined): string {
  try {
    return callbackPathForConfiguredPath(configured ?? "");
  } catch (err) {
    throw new Error(
      `${ERROR_PREFIX} upstream callback path must be an absolute path without query or fragment`,
      { cause: err },
    );
  }
}

/**
 * The posture-derived inventory is authoritative: none-public attaches no OAuth
 * surface, so configuring any of it is a registration error rather than a
 * silently dropped route.
 */
function validatePostureSurfaceConfig(
  posture: McpTransportPosture,
  authorizeHandlers: Record<EndpointKind, Handler> | null,
  registerHandlers: Record<EndpointKind, Handler> | null,
  callbackHandler: Handler | null,
  rootAuthorizationServer: AuthorizationServerMetadata | null,
  frontChannel: boolean,
): void {
  if (posture !== "none-public") {
    return;
  }
  if (authorizeHandlers !== null) {
    throw new Error(
      `${ERROR_PREFIX} TransportPosture none-public registers no OAuth surface; authorize/token handlers must not be configured`,
    );
  }
  if (registerHandlers !== null) {
    throw new Error(
      `${ERROR_PREFIX} TransportPosture none-public registers no OAuth surface; RegisterHandler must not be configured`,
    );
  }
  if (callbackHandler !== null) {
    throw new Error(
      `${ERROR_PREFIX} TransportPosture none-public registers no OAuth surface; CallbackHandler must not be configured`,
    );
  }
  if (frontChannel) {
    throw new Error(
      `${ERROR_PREFIX} TransportPosture none-public registers no OAuth surface; the front-channel field set must not be configured`,
    );
  }
  if (rootAuthorizationServer !== null) {
    throw new Error(
      `${ERROR_PREFIX} TransportPosture none-public cannot enable RootAuthorizationServer`,
    );
  }
}

/**
 * Validates the framework-owned front-channel field set of `FacadeConfig`
 * (DESIGN §8) and returns it. The set is declared by `provider`: when it is
 * set, every other required front-channel field must be present and the
 * application-owned handler factories that would otherwise claim the same
 * routes must be absent. A null result means the front channel is not declared:
 * the application either owns the OAuth surface through its handler factories
 * or registers none. Nothing here mounts a route; it resolves the set that
 * mounting will later use.
 */
function normalizeFrontChannel(
  config: FacadeConfig,
): FrontChannelConfig | null {
  if (config.provider === undefined || config.provider === null) {
    const name = frontChannelFieldOutsideProvider(config);
    if (name !== null) {
      throw new Error(
        `${ERROR_PREFIX} ${name} is set without Provider; the front-channel field set is anchored by Provider`,
      );
    }
    return null;
  }
  const upstreamIssuer = normalizeHTTPSURL(config.upstreamIssuer ?? "", true);
  if (upstreamIssuer === null) {
    throw new Error(
      `${ERROR_PREFIX} front channel upstream issuer must be an absolute HTTPS URL without query or fragment`,
    );
  }
  if (!validUpstreamClientID(config.upstreamClientID ?? "")) {
    throw new Error(
      `${ERROR_PREFIX} front channel upstream client id is required and must be well-formed`,
    );
  }
  const lifecycleScopes = config.lifecycleScopes ?? [];
  if (lifecycleScopes.length > 0) {
    try {
      normalizeNonEmptyList("lifecycle scope", lifecycleScopes);
    } catch (err) {
      throw new Error(`${ERROR_PREFIX} ${errorMessage(err)}`, { cause: err });
    }
  }
  validateFrontChannelStores(config.stores);
  const policy = normalizeRouteRefreshPolicy(config.routeRefreshPolicy);
  validateRouteRefreshPolicyStore(policy, config.stores);
  validateRouteRefreshBudgetTransport(policy, config.provider);
  if (isPresent(config.authorizeHandler) || isPresent(config.tokenHandler)) {
    throw new Error(
      `${ERROR_PREFIX} Provider owns the authorize and token routes; AuthorizeHandler and TokenHandler must not be configured with a front channel`,
    );
  }
  if (isPresent(config.registerHandler)) {
    throw new Error(
      `${ERROR_PREFIX} Provider owns the register route; RegisterHandler must not be configured with a front channel`,
    );
  }
  if (isPresent(config.callbackHandler)) {
    throw new Error(
      `${ERROR_PREFIX} Provider owns the stage-global callback; CallbackHandler must not be configured with a front channel`,
    );
  }
  return {
    provider: config.provider,
    stores: config.stores as Stores,
    upstreamClientID: String(config.upstreamClientID ?? "").trim(),
    upstreamIssuer,
    lifecycleScopes: [...lifecycleScopes],
    providerHints: config.providerHints ?? null,
    policy,
    events: config.routeRefreshEvents ?? null,
  };
}

/**
 * Validates the route refresh policy and resolves its optional grace window.
 * Every failure is a registration error: the facade never substitutes a policy
 * for the operator's.
 */
function normalizeRouteRefreshPolicy(
  policy: RouteRefreshPolicy | undefined,
): NormalizedRouteRefreshPolicy {
  const handleTTLSeconds = policy?.handleTTLSeconds;
  if (
    typeof handleTTLSeconds !== "number" ||
    !Number.isFinite(handleTTLSeconds) ||
    handleTTLSeconds <= 0
  ) {
    throw new Error(
      `${ERROR_PREFIX} route refresh policy handle TTL is required and must be positive`,
    );
  }
  if (
    !Number.isInteger(handleTTLSeconds) ||
    handleTTLSeconds < MIN_ROUTE_REFRESH_HANDLE_TTL_SECONDS ||
    handleTTLSeconds > MAX_ROUTE_REFRESH_HANDLE_TTL_SECONDS
  ) {
    throw new Error(
      `${ERROR_PREFIX} route refresh policy handle TTL must be within [${MIN_ROUTE_REFRESH_HANDLE_TTL_SECONDS}s, ${MAX_ROUTE_REFRESH_HANDLE_TTL_SECONDS}s]`,
    );
  }
  let graceWindowSeconds = 0;
  if (policy?.graceWindowSeconds !== undefined) {
    const grace = policy.graceWindowSeconds;
    if (
      typeof grace !== "number" ||
      !Number.isFinite(grace) ||
      grace < 0 ||
      grace > MAX_REFRESH_GRACE_WINDOW_SECONDS
    ) {
      throw new Error(
        `${ERROR_PREFIX} route refresh policy grace window must be within (0, ${MAX_REFRESH_GRACE_WINDOW_SECONDS}s]`,
      );
    }
    graceWindowSeconds = grace;
  }
  if (graceWindowSeconds === 0) {
    graceWindowSeconds = DEFAULT_REFRESH_GRACE_WINDOW_SECONDS;
  }
  const reuseRateCeiling = policy?.reuseRateCeiling;
  if (
    typeof reuseRateCeiling !== "number" ||
    !Number.isFinite(reuseRateCeiling) ||
    reuseRateCeiling <= 0
  ) {
    throw new Error(
      `${ERROR_PREFIX} route refresh policy reuse rate ceiling is required and must be positive`,
    );
  }
  if (
    !Number.isInteger(reuseRateCeiling) ||
    reuseRateCeiling < MIN_REFRESH_REUSE_RATE_CEILING ||
    reuseRateCeiling > MAX_REFRESH_REUSE_RATE_CEILING
  ) {
    throw new Error(
      `${ERROR_PREFIX} route refresh policy reuse rate ceiling must be within [${MIN_REFRESH_REUSE_RATE_CEILING}, ${MAX_REFRESH_REUSE_RATE_CEILING}] per family per hour`,
    );
  }
  let refreshBudgetSeconds = policy?.refreshBudgetSeconds ?? 0;
  if (refreshBudgetSeconds === 0) {
    refreshBudgetSeconds = DEFAULT_REFRESH_BUDGET_SECONDS;
  }
  if (
    typeof refreshBudgetSeconds !== "number" ||
    !Number.isFinite(refreshBudgetSeconds) ||
    refreshBudgetSeconds < MIN_REFRESH_BUDGET_SECONDS ||
    refreshBudgetSeconds > MAX_REFRESH_BUDGET_SECONDS
  ) {
    throw new Error(
      `${ERROR_PREFIX} route refresh policy refresh budget must be within [${MIN_REFRESH_BUDGET_SECONDS}s, ${MAX_REFRESH_BUDGET_SECONDS}s]`,
    );
  }
  return {
    handleTTLSeconds,
    graceWindowSeconds,
    reuseRateCeiling,
    refreshBudgetSeconds,
  };
}

/**
 * Refuses a broker store that reports a local handle lifetime different from
 * the configured policy. A store that does not report one is accepted: its
 * lifetime is the application's own wiring, and registration still fails closed
 * on a missing policy.
 */
function validateRouteRefreshPolicyStore(
  policy: NormalizedRouteRefreshPolicy,
  stores: Stores | undefined,
): void {
  const reporter = (stores ?? {}).routeRefreshBroker as
    Partial<RouteRefreshBrokerHandleTTLReporter> | undefined;
  if (typeof reporter?.routeRefreshBrokerHandleTTLSeconds !== "function") {
    return;
  }
  const reported = reporter.routeRefreshBrokerHandleTTLSeconds();
  if (!Number.isFinite(reported) || reported !== policy.handleTTLSeconds) {
    throw new Error(
      `${ERROR_PREFIX} route refresh policy handle TTL ${policy.handleTTLSeconds}s does not match the broker store's local lifetime ${reported}s`,
    );
  }
}

/**
 * Refuses a refresh budget the configured provider's transport cannot honor.
 *
 * The facade applies `refreshBudgetSeconds` as the deadline of the upstream
 * refresh call, but a provider that bounds its own transport below that budget
 * ends the call first, so an encoded budget would be a claim the deployment
 * quietly contradicts: the upstream call dies at the transport's bound and never
 * reaches the deadline the deployment configured (issue #1283: a 12 s budget with
 * every upstream timeout firing at 10.0 s). The facade does not reach into a
 * provider's transport -- that bound is the provider's own wiring, and rewriting
 * it would change every other call the adapter makes -- so the misconfiguration
 * is refused at registration with both values named. A budget at or below the
 * reported bound is accepted, and the budget stays the binding deadline.
 *
 * A provider that does not report a bound (`UpstreamFetchTimeoutReporter`)
 * states nothing to check; its own transport is then the whole story.
 */
function validateRouteRefreshBudgetTransport(
  policy: NormalizedRouteRefreshPolicy,
  provider: Provider,
): void {
  const reporter = provider as Partial<UpstreamFetchTimeoutReporter>;
  if (typeof reporter.upstreamFetchTimeoutSeconds !== "function") {
    return;
  }
  const bound = reporter.upstreamFetchTimeoutSeconds();
  if (
    typeof bound !== "number" ||
    !Number.isFinite(bound) ||
    bound <= 0 ||
    policy.refreshBudgetSeconds <= bound
  ) {
    return;
  }
  throw new Error(
    `${ERROR_PREFIX} route refresh policy refresh budget ${policy.refreshBudgetSeconds}s exceeds the provider's upstream fetch timeout ${bound}s, which would end the refresh call first: raise the provider's fetch timeout to at least ${policy.refreshBudgetSeconds}s or lower the refresh budget to at most ${bound}s`,
  );
}

/**
 * Reports whether any route refresh policy field is set, so a policy supplied
 * without `provider` fails as part of the anchored field set instead of being
 * ignored.
 */
function routeRefreshPolicyDeclared(
  policy: RouteRefreshPolicy | undefined,
): boolean {
  if (policy === undefined || policy === null) return false;
  return (
    policy.handleTTLSeconds !== undefined ||
    policy.graceWindowSeconds !== undefined ||
    policy.reuseRateCeiling !== undefined
  );
}

/**
 * Reports the first front-channel field that is set while `provider` is
 * absent, so a partially configured front channel fails closed instead of
 * half-registering.
 */
function frontChannelFieldOutsideProvider(config: FacadeConfig): string | null {
  if (frontChannelStoreIsDeclared(config.stores)) {
    return "Stores";
  }
  if (String(config.upstreamClientID ?? "").trim() !== "") {
    return "UpstreamClientID";
  }
  if (String(config.upstreamIssuer ?? "").trim() !== "") {
    return "UpstreamIssuer";
  }
  if ((config.lifecycleScopes ?? []).length > 0) {
    return "LifecycleScopes";
  }
  if (isPresent(config.providerHints)) {
    return "ProviderHints";
  }
  if (routeRefreshPolicyDeclared(config.routeRefreshPolicy)) {
    return "RouteRefreshPolicy";
  }
  if (isPresent(config.routeRefreshEvents)) {
    return "RouteRefreshEvents";
  }
  return null;
}

function frontChannelStoreIsDeclared(stores: Stores | undefined): boolean {
  const bundle = (stores ?? {}) as Partial<Stores>;
  return (
    isPresent(bundle.transaction) ||
    isPresent(bundle.authorizationCode) ||
    isPresent(bundle.client) ||
    isPresent(bundle.routeRefreshBroker) ||
    isPresent(bundle.rateLimit)
  );
}

/**
 * Requires every one of the five store SPIs DESIGN §7 defines: a facade missing
 * a store cannot persist the state its mechanics depend on, so it fails closed
 * rather than degrading.
 */
function validateFrontChannelStores(stores: Stores | undefined): void {
  const bundle = (stores ?? {}) as Partial<Stores>;
  const missing = (
    [
      ["Transaction", bundle.transaction],
      ["AuthorizationCode", bundle.authorizationCode],
      ["Client", bundle.client],
      ["RouteRefreshBroker", bundle.routeRefreshBroker],
      ["RateLimit", bundle.rateLimit],
    ] as Array<[string, unknown]>
  )
    .filter(([, value]) => !isPresent(value))
    .map(([name]) => name);
  if (missing.length > 0) {
    throw new Error(
      `${ERROR_PREFIX} front channel requires all five stores; missing ${missing.join(", ")}`,
    );
  }
  const missingFamily = missingTransactionalFamilyMethods(
    bundle.routeRefreshBroker,
  );
  if (missingFamily.length > 0) {
    throw new Error(
      `${ERROR_PREFIX} front channel requires a transactional refresh-family broker store; route refresh broker is missing ${missingFamily.join(", ")}`,
    );
  }
}

/**
 * Reports the transactional family methods a broker store lacks. Registration
 * checks each method separately so a partially duck-typed store is refused
 * eagerly and the error names exactly what must be added; the old optional
 * listFamily/revokeFamily pair alone is not sufficient.
 */
function missingTransactionalFamilyMethods(broker: unknown): string[] {
  const value = (broker ??
    {}) as Partial<RouteRefreshBrokerTransactionalFamilyStore>;
  const missing: string[] = [];
  if (typeof value.createFamily !== "function") missing.push("createFamily");
  if (typeof value.rotateFamily !== "function") missing.push("rotateFamily");
  if (typeof value.listFamily !== "function") missing.push("listFamily");
  if (typeof value.revokeFamily !== "function") missing.push("revokeFamily");
  return missing;
}

/**
 * Reports whether an upstream client id is usable: a non-empty, well-formed
 * value. It is a registration identifier, not a secret.
 */
function validUpstreamClientID(clientID: string): boolean {
  const value = String(clientID ?? "").trim();
  return (
    value !== "" && !hasUnpairedSurrogate(value) && !value.includes("\u0000")
  );
}

function isPresent(value: unknown): boolean {
  return value !== undefined && value !== null;
}

function normalizeTransportPosture(
  posture: McpTransportPosture | undefined,
  requireBearerToken: RequireBearerTokenOptions | undefined,
): McpTransportPosture {
  const resolved = posture ?? "iam";
  if (!TRANSPORT_POSTURES.includes(resolved)) {
    throw new Error(
      `${ERROR_PREFIX} TransportPosture ${JSON.stringify(resolved)} must be one of iam, jwt, runtime-bearer, none-public`,
    );
  }
  if (resolved === "runtime-bearer") {
    if (requireBearerToken === undefined || requireBearerToken === null) {
      throw new Error(
        `${ERROR_PREFIX} TransportPosture runtime-bearer requires RequireBearerToken`,
      );
    }
    return resolved;
  }
  if (requireBearerToken !== undefined && requireBearerToken !== null) {
    if (resolved === "none-public") {
      throw new Error(
        `${ERROR_PREFIX} TransportPosture none-public cannot be combined with RequireBearerToken`,
      );
    }
    throw new Error(
      `${ERROR_PREFIX} RequireBearerToken is only valid with TransportPosture runtime-bearer`,
    );
  }
  return resolved;
}

/**
 * Resolves the declared origin posture and the front-door verification into the
 * request-time guard.
 *
 * An empty posture stays valid (an application that does not share the
 * construct's posture record keeps its current behavior), but `fronted` without
 * the verification config fails registration: a declared front door the runtime
 * does not enforce would be a silent no-op.
 */
function normalizeFrontDoorVerification(
  posture: McpOriginReachability | undefined,
  verification: FrontDoorVerification | undefined,
  reader: FrontDoorSecretReader | undefined,
  ttlSeconds: number | undefined,
): {
  originReachability: McpOriginReachability | "";
  frontDoorGuard: RouteGuard | null;
} {
  const resolved = posture ?? "";
  if (resolved !== "") {
    if (!ORIGIN_REACHABILITIES.includes(resolved)) {
      throw new Error(
        `${ERROR_PREFIX} OriginReachability must be disabled, locked, or fronted`,
      );
    }
    if (resolved !== "fronted") {
      if (isPresent(verification)) {
        throw new Error(
          `${ERROR_PREFIX} FrontDoorVerification is only valid with OriginReachability fronted`,
        );
      }
      return { originReachability: resolved, frontDoorGuard: null };
    }
    if (!isPresent(verification)) {
      throw new Error(
        `${ERROR_PREFIX} OriginReachability fronted requires FrontDoorVerification`,
      );
    }
    return {
      originReachability: resolved,
      frontDoorGuard: frontDoorGuard(
        verification as FrontDoorVerification,
        reader,
        ttlSeconds,
      ),
    };
  }
  if (isPresent(verification)) {
    throw new Error(
      `${ERROR_PREFIX} FrontDoorVerification is only valid with OriginReachability fronted`,
    );
  }
  return { originReachability: "", frontDoorGuard: null };
}

const FRONT_DOOR_HEADER_NAME = /^[A-Za-z0-9-]{1,64}$/;
const FRONT_DOOR_SECRET = /^[A-Za-z0-9._~-]{32,128}$/;
const FRONT_DOOR_PARAMETER_NAME = /^\/[A-Za-z0-9_.\-/]+$/;
const FRONT_DOOR_PARAMETER_MAX_LENGTH = 1011;
const FRONT_DOOR_PARAMETER_MAX_LEVELS = 15;

const RESERVED_FRONT_DOOR_HEADERS = new Set([
  "authorization",
  "connection",
  "content-length",
  "cookie",
  "host",
  "transfer-encoding",
  "www-authenticate",
  "x-forwarded-for",
]);

/**
 * Validates the front-door declaration and returns the guard that refuses every
 * request whose front-door header is absent or wrong.
 */
function frontDoorGuard(
  verification: FrontDoorVerification,
  reader: FrontDoorSecretReader | undefined,
  ttlSeconds: number | undefined,
): RouteGuard {
  const headerName = String(verification.headerName ?? "")
    .trim()
    .toLowerCase();
  if (!FRONT_DOOR_HEADER_NAME.test(headerName)) {
    throw new Error(
      `${ERROR_PREFIX} FrontDoorVerification header name must be 1 to 64 characters of [A-Za-z0-9-]`,
    );
  }
  if (
    RESERVED_FRONT_DOOR_HEADERS.has(headerName) ||
    headerName.startsWith("x-amz-") ||
    headerName.startsWith("x-amzn-") ||
    headerName.startsWith("cloudfront-")
  ) {
    throw new Error(
      `${ERROR_PREFIX} FrontDoorVerification header name must be a request header the front door can set`,
    );
  }
  const hasLiteral = verification.secretValue !== undefined;
  const hasParameter = verification.secretParameterName !== undefined;
  if (hasLiteral === hasParameter) {
    throw new Error(
      `${ERROR_PREFIX} FrontDoorVerification requires exactly one of secretValue and secretParameterName`,
    );
  }
  if (hasLiteral) {
    const secretValue = String(verification.secretValue ?? "");
    if (!FRONT_DOOR_SECRET.test(secretValue)) {
      throw new Error(
        `${ERROR_PREFIX} FrontDoorVerification secret value must be 32 to 128 characters of [A-Za-z0-9._~-]`,
      );
    }
    const expected = Buffer.from(secretValue, "utf8");
    return (ctx: Context): null => {
      const presented = Buffer.from(
        firstHeaderValue(ctx.request?.headers, headerName),
        "utf8",
      );
      if (!frontDoorSecretMatches(presented, expected)) {
        throw new AppTheoryError("app.forbidden", "forbidden", {
          statusCode: 403,
        });
      }
      return null;
    };
  }
  const parameterName = String(verification.secretParameterName ?? "");
  validateFrontDoorParameterName(parameterName);
  const cache = new FrontDoorSecretCache(
    reader ?? defaultFrontDoorSecretReader,
    parameterName,
    normalizeFrontDoorSecretTTLSeconds(ttlSeconds) * 1000,
  );
  return async (ctx: Context): Promise<null> => {
    const presented = Buffer.from(
      firstHeaderValue(ctx.request?.headers, headerName),
      "utf8",
    );
    // Fail closed: an unreadable, empty, or malformed parameter refuses the
    // request with the same 403 a direct-origin request gets.
    let expected: string;
    try {
      expected = await cache.secret(false);
    } catch {
      throw frontDoorRefusal();
    }
    if (frontDoorSecretMatches(presented, Buffer.from(expected, "utf8"))) {
      return null;
    }
    try {
      expected = await cache.secret(true);
    } catch {
      throw frontDoorRefusal();
    }
    if (frontDoorSecretMatches(presented, Buffer.from(expected, "utf8"))) {
      return null;
    }
    throw frontDoorRefusal();
  };
}

/** The fail-closed answer to a request that did not arrive through the front door. */
function frontDoorRefusal(): AppTheoryError {
  return new AppTheoryError("app.forbidden", "forbidden", { statusCode: 403 });
}

/** Constant-time comparison of a presented header value and the expected value. */
function frontDoorSecretMatches(presented: Buffer, expected: Buffer): boolean {
  return (
    presented.length === expected.length && timingSafeEqual(presented, expected)
  );
}

/**
 * Validate a well-known front-door parameter name against both contracts it
 * must satisfy: Parameter Store's naming limits and the CloudFormation dynamic
 * reference alphabet the distribution header renders.
 *
 * https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/dynamic-references-ssm.html
 * https://docs.aws.amazon.com/systems-manager/latest/APIReference/API_PutParameter.html
 */
function validateFrontDoorParameterName(name: string): void {
  if (
    name.length === 0 ||
    name.length > FRONT_DOOR_PARAMETER_MAX_LENGTH ||
    !FRONT_DOOR_PARAMETER_NAME.test(name) ||
    name.endsWith("/") ||
    name.includes("//")
  ) {
    throw new Error(
      `${ERROR_PREFIX} FrontDoorVerification secretParameterName must be a fully qualified SSM parameter name from '/', at most 1011 characters, of [A-Za-z0-9_.-/] with no empty segment`,
    );
  }
  const levels = name.split("/").filter((segment) => segment.length > 0);
  const first = levels[0]?.toLowerCase();
  if (levels.length === 0 || levels.length > FRONT_DOOR_PARAMETER_MAX_LEVELS) {
    throw new Error(
      `${ERROR_PREFIX} FrontDoorVerification secretParameterName must have between one and fifteen hierarchy levels`,
    );
  }
  if (first === "aws" || first === "ssm") {
    throw new Error(
      `${ERROR_PREFIX} FrontDoorVerification secretParameterName must not use the reserved aws or ssm hierarchy`,
    );
  }
}

/** Resolve and bound the parameter cache lifetime. */
function normalizeFrontDoorSecretTTLSeconds(
  ttlSeconds: number | undefined,
): number {
  if (ttlSeconds === undefined) {
    return DEFAULT_FRONT_DOOR_SECRET_TTL_SECONDS;
  }
  if (
    !Number.isFinite(ttlSeconds) ||
    ttlSeconds <= 0 ||
    ttlSeconds > MAX_FRONT_DOOR_SECRET_TTL_SECONDS
  ) {
    throw new Error(
      `${ERROR_PREFIX} FrontDoorVerification frontDoorSecretTTLSeconds must be greater than zero and at most ${MAX_FRONT_DOOR_SECRET_TTL_SECONDS}`,
    );
  }
  return ttlSeconds;
}

/**
 * One execution environment's view of a front-door parameter.
 *
 * Reads happen in the request path and are single-flighted, so concurrent
 * requests coalesce onto one call and no timer or background task outlives the
 * invocation.
 */
class FrontDoorSecretCache {
  private value: string | null = null;
  private fetchedAt = 0;
  private lastReadAt = 0;
  private lastError: unknown = null;
  private inflight: Promise<string> | null = null;

  constructor(
    private readonly read: FrontDoorSecretReader,
    private readonly name: string,
    private readonly ttlMs: number,
  ) {}

  /**
   * The cached value while fresh, otherwise a read; `force` is floored.
   *
   * The floor bounds the failure path too: once a read leaves the cache without a
   * value (read error, empty value, or a value outside the documented alphabet),
   * further requests inside the floor rethrow the recorded refusal instead of
   * driving another Parameter Store call. The route stays closed either way.
   */
  async secret(force: boolean): Promise<string> {
    const now = Date.now();
    if (!force && this.value !== null && now - this.fetchedAt < this.ttlMs) {
      return this.value;
    }
    if (
      force &&
      this.value !== null &&
      now - this.lastReadAt < FRONT_DOOR_SECRET_REFRESH_FLOOR_MS
    ) {
      return this.value;
    }
    if (this.inflight !== null) {
      return this.inflight;
    }
    if (
      this.value === null &&
      this.lastReadAt !== 0 &&
      now - this.lastReadAt < FRONT_DOOR_SECRET_REFRESH_FLOOR_MS
    ) {
      throw this.lastError ?? frontDoorRefusal();
    }
    this.lastReadAt = now;
    this.inflight = this.load();
    try {
      return await this.inflight;
    } catch (error) {
      this.lastError = error;
      throw error;
    } finally {
      this.inflight = null;
    }
  }

  private async load(): Promise<string> {
    const value = await this.read(this.name);
    if (typeof value !== "string" || !FRONT_DOOR_SECRET.test(value)) {
      throw new Error(
        `${ERROR_PREFIX} FrontDoorVerification secret parameter value must be 32 to 128 characters of [A-Za-z0-9._~-]`,
      );
    }
    this.value = value;
    this.fetchedAt = Date.now();
    this.lastError = null;
    return value;
  }
}

/**
 * Read the parameter from Systems Manager Parameter Store with decryption
 * enabled, so the same runtime serves a String or SecureString parameter. The
 * client is created on the first request inside the execution environment and
 * the SDK is loaded lazily, so an application that uses the literal form never
 * pays for it.
 */
let frontDoorSsmClient: AwsSsmClient | undefined;

async function defaultFrontDoorSecretReader(
  parameterName: string,
): Promise<string> {
  const { GetParameterCommand, SSMClient } =
    await import("@aws-sdk/client-ssm");
  frontDoorSsmClient ??= new SSMClient({});
  const output = await frontDoorSsmClient.send(
    new GetParameterCommand({ Name: parameterName, WithDecryption: true }),
  );
  const value = output.Parameter?.Value;
  if (typeof value !== "string" || value === "") {
    throw new Error(
      `${ERROR_PREFIX} FrontDoorVerification secret parameter returned an empty value`,
    );
  }
  return value;
}

/** The first value of a case-insensitively matched request header. */
function firstHeaderValue(headers: Headers | undefined, name: string): string {
  if (!headers) return "";
  const key = name.trim().toLowerCase();
  for (const [rawKey, values] of Object.entries(headers)) {
    if (String(rawKey).trim().toLowerCase() !== key) continue;
    return String((values ?? [])[0] ?? "");
  }
  return "";
}

/**
 * Composes two pre-middleware guards: the first refusal wins, and a request
 * both guards admit continues to the handler.
 */
function composeRouteGuards(
  first: RouteGuard | null,
  second: RouteGuard | null,
): RouteGuard | null {
  if (!first) return second;
  if (!second) return first;
  return async (ctx: Context) => (await first(ctx)) ?? (await second(ctx));
}

function buildInventory(config: NormalizedConfig): RouteInventory {
  const authorizationRoutesAttached = config.transportPosture !== "none-public";
  const endpoints = supportedEndpointTemplates();
  const facades = indexFacadeTemplates(supportedOAuthFacadeTemplates());
  const discovery = indexDiscoveryTemplates(supportedOAuthDiscoveryTemplates());
  if (
    endpoints.length !== facades.size ||
    endpoints.length !== discovery.size
  ) {
    throw new Error(
      `${ERROR_PREFIX} incomplete ${CONTRACT_VERSION} route template inventory`,
    );
  }

  const inventory: RouteInventory = {
    contractVersion: CONTRACT_VERSION,
    routes: [],
    rootAuthorizationServerPattern: authorizationServerPathForResourcePath("/"),
    rootAuthorizationServerAttached:
      config.rootAuthorizationServer !== null && authorizationRoutesAttached,
    callbackPattern: config.upstreamCallbackPath,
    issuerMode: config.issuerMode,
  };
  for (const endpoint of endpoints) {
    const facade = facades.get(endpoint.kind);
    const discoveryTemplate = discovery.get(endpoint.kind);
    if (facade === undefined || discoveryTemplate === undefined) {
      throw new Error(
        `${ERROR_PREFIX} incomplete ${CONTRACT_VERSION} routes for endpoint kind ${JSON.stringify(endpoint.kind)}`,
      );
    }
    inventory.routes.push({
      kind: endpoint.kind,
      mcpPattern: endpoint.mcpPattern,
      mcpMethods: [...MCP_METHODS],
      protectedResourcePattern: endpoint.protectedResourcePath,
      discoveryCanonicalPattern: discoveryTemplate.canonicalPattern,
      discoverySuffixPattern: discoveryTemplate.suffixPattern,
      authorizePattern: facade.authorizePattern,
      tokenPattern: facade.tokenPattern,
      registerPattern: facade.registerPattern,
      authorizationRoutesAttached,
    });
  }
  return inventory;
}

function normalizeURLMode(config: FacadeConfig): {
  publicBaseURL: string;
  allowedHostnames: Set<string>;
} {
  if (config.urlMode === URL_MODE_PUBLIC_BASE_URL) {
    const publicBaseURL = normalizePublicBaseURL(config.publicBaseURL ?? "");
    if (publicBaseURL === null) {
      throw new Error(
        `${ERROR_PREFIX} public base URL mode requires an absolute HTTPS URL or loopback HTTP URL without a path, query, or fragment`,
      );
    }
    if ((config.allowedHostnames ?? []).length !== 0) {
      throw new Error(
        `${ERROR_PREFIX} public base URL mode cannot configure allowed hostnames`,
      );
    }
    return { publicBaseURL, allowedHostnames: new Set<string>() };
  }
  if (config.urlMode === URL_MODE_REQUEST_HOST) {
    if ((config.publicBaseURL ?? "").trim() !== "") {
      throw new Error(
        `${ERROR_PREFIX} request-host mode cannot also configure a public base URL`,
      );
    }
    return {
      publicBaseURL: "",
      allowedHostnames: normalizeAllowedHostnames(config.allowedHostnames),
    };
  }
  throw new Error(
    `${ERROR_PREFIX} URL mode must be public_base_url or request_host`,
  );
}

function buildRegistrations(
  config: NormalizedConfig,
  inventory: RouteInventory,
): RouteRegistration[] {
  const registrations: RouteRegistration[] = [];
  const authRequired =
    config.transportPosture === "iam" || config.transportPosture === "jwt";
  const transportPosture = transportPostureDeclaration(config);
  const transportGuard =
    config.requireBearerToken !== undefined
      ? requireBearerTokenGuard(config.requireBearerToken)
      : null;
  // Every other facade route is public by contract: clients must reach the
  // RFC 9728 metadata before they hold a token, /authorize and /token are the
  // unauthenticated client-facing protocol surface (PKCE and the single-use
  // code are the authority there), RFC 7591 registration admits public clients
  // only, and the upstream callback pins state and iss.
  const surfacePosture = Public();
  for (const route of inventory.routes) {
    const mcpHandler = checkedMCPHandler(route.kind, config.mcpHandler);
    registrations.push(
      {
        method: "POST",
        pattern: route.mcpPattern,
        handler: mcpHandler,
        authRequired,
        guard: transportGuard,
        posture: transportPosture,
      },
      {
        method: "GET",
        pattern: route.mcpPattern,
        handler: mcpHandler,
        authRequired,
        guard: transportGuard,
        posture: transportPosture,
      },
      {
        method: "DELETE",
        pattern: route.mcpPattern,
        handler: mcpHandler,
        authRequired,
        guard: transportGuard,
        posture: transportPosture,
      },
    );

    // The OAuth surface follows the posture-derived inventory, not mere handler
    // presence: under the none-public posture nothing OAuth-surface registers.
    if (!route.authorizationRoutesAttached) {
      continue;
    }
    registrations.push({
      method: "GET",
      pattern: route.protectedResourcePattern,
      handler: observeFacadeRefusal(
        config.refusalHook,
        protectedResourceHandler(config, route.kind),
      ),
      authRequired: false,
      posture: surfacePosture,
    });

    const discoveryHandler = observeFacadeRefusal(
      config.refusalHook,
      authorizationServerHandler(config, route.kind),
    );
    registrations.push(
      {
        method: "GET",
        pattern: route.discoveryCanonicalPattern,
        handler: discoveryHandler,
        authRequired: false,
        posture: surfacePosture,
      },
      {
        method: "GET",
        pattern: route.discoverySuffixPattern,
        handler: discoveryHandler,
        authRequired: false,
        posture: surfacePosture,
      },
    );

    if (config.authorizeHandlers !== null && config.tokenHandlers !== null) {
      registrations.push(
        {
          method: "GET",
          pattern: route.authorizePattern,
          handler: checkedOAuthFacadeHandler(
            route.kind,
            true,
            config.refusalHook,
            config.authorizeHandlers[route.kind],
          ),
          authRequired: false,
          posture: surfacePosture,
        },
        {
          method: "POST",
          pattern: route.tokenPattern,
          handler: checkedOAuthFacadeHandler(
            route.kind,
            false,
            config.refusalHook,
            config.tokenHandlers[route.kind],
          ),
          authRequired: false,
          posture: surfacePosture,
        },
      );
    }
    if (config.frontChannel !== null) {
      registrations.push(
        {
          method: "GET",
          pattern: route.authorizePattern,
          handler: checkedOAuthFacadeHandler(
            route.kind,
            true,
            config.refusalHook,
            authorizeHandlerFor(config, route.kind),
          ),
          authRequired: false,
          posture: surfacePosture,
        },
        {
          method: "POST",
          pattern: route.tokenPattern,
          handler: checkedOAuthFacadeHandler(
            route.kind,
            false,
            config.refusalHook,
            tokenHandlerFor(config, route.kind),
          ),
          authRequired: false,
          posture: surfacePosture,
        },
        // The RFC 7591 registration route is part of the front channel, so it
        // follows the same posture-derived mount: it is never reached under the
        // none-public posture, where nothing of the OAuth surface registers.
        {
          method: "POST",
          pattern: route.registerPattern,
          handler: checkedRegisterHandler(
            route.kind,
            config.refusalHook,
            registerHandlerFor(config, route.kind),
          ),
          authRequired: false,
          posture: surfacePosture,
        },
      );
    }
    if (config.registerHandlers !== null) {
      registrations.push({
        method: "POST",
        pattern: route.registerPattern,
        handler: checkedRegisterHandler(
          route.kind,
          config.refusalHook,
          config.registerHandlers[route.kind],
        ),
        authRequired: false,
        posture: surfacePosture,
      });
    }
  }
  if (inventory.rootAuthorizationServerAttached) {
    if (
      config.rootAuthorizationServer === null ||
      config.rootDiscoveryPath !== inventory.rootAuthorizationServerPattern
    ) {
      throw new Error(
        `${ERROR_PREFIX} root authorization-server inventory is inconsistent`,
      );
    }
    registrations.push({
      method: "GET",
      pattern: inventory.rootAuthorizationServerPattern,
      handler: withMetadataHeaders(
        authorizationServerMetadataHandler(config.rootAuthorizationServer),
      ),
      authRequired: false,
      posture: surfacePosture,
    });
  }
  // The callback route is wrapped like every other facade route: its refusals are
  // the ones a real client hits most often (a replayed state, a mismatched iss,
  // a revoked handle), so leaving it unwrapped was the one 4xx on the facade
  // surface with no telemetry at all. The event carries the status and a closed
  // reason slug only -- never a code, a state, or a token from the query string.
  if (inventory.callbackPattern !== "" && config.callbackHandler !== null) {
    registrations.push({
      method: "GET",
      pattern: inventory.callbackPattern,
      handler: observeFacadeRefusal(config.refusalHook, config.callbackHandler),
      authRequired: false,
      posture: surfacePosture,
    });
  }
  if (inventory.callbackPattern !== "" && config.frontChannel !== null) {
    registrations.push({
      method: "GET",
      pattern: inventory.callbackPattern,
      handler: observeFacadeRefusal(
        config.refusalHook,
        callbackHandlerFor(config),
      ),
      authRequired: false,
      posture: surfacePosture,
    });
  }
  if (config.frontDoorGuard) {
    // The front-door check covers every derived route in the construct's
    // inventory (transport and OAuth facade), and it runs before the transport
    // credential guard: a request that did not arrive through the declared front
    // door is refused before any other admission work.
    for (const registration of registrations) {
      registration.guard = composeRouteGuards(
        config.frontDoorGuard,
        registration.guard ?? null,
      );
    }
  }
  validateRouteRegistrations(registrations);
  return registrations;
}

function validateRouteRegistrations(registrations: RouteRegistration[]): void {
  const probe = createApp({ tier: "p0" });
  validateRegistrationEntries(registrations, (registration) => {
    probe.handle(
      registration.method,
      registration.pattern,
      registration.handler,
      {
        authRequired: registration.authRequired,
      },
    );
  });
}

/**
 * Proves the whole plan before the caller's {@link SecureApp} receives any
 * route, so a plan the registrar rejects is all-or-nothing: a thrown error
 * means no facade route was added.
 *
 * It is the SecureApp counterpart to {@link validateRouteRegistrations} and runs
 * the same two checks, both before the first mount:
 *
 * 1. the plan is installed on a throwaway tier-P0 SecureApp, so an invalid
 *    entry, a duplicate inside the plan, or a pattern or posture the secure
 *    surface refuses fails with the caller's app untouched; and
 * 2. every planned route is compared with the routes the caller's SecureApp
 *    already declares on any surface that shares the router, so a collision
 *    with an application route is reported before the first mount too.
 *
 * The SecureApp surface publishes its declared routes ({@link SecureApp.routes}),
 * so both failure classes can be pre-checked. The plain App surface publishes no
 * route table, so {@link registerMcpFacade} can pre-check the plan only.
 */
function preflightSecureRegistrations(
  secureApp: SecureApp,
  registrations: RouteRegistration[],
): void {
  const probe = new SecureApp({ tier: "p0" });
  validateRegistrationEntries(registrations, (registration) => {
    handleSecureRoute(probe, registration);
  });

  const declared = new Set<string>();
  for (const route of secureApp.routes()) {
    const key = sharedRouterRouteKey(route);
    if (key !== null) {
      declared.add(key);
    }
  }
  for (const planned of probe.routes()) {
    const key = sharedRouterRouteKey(planned);
    if (key === null) {
      continue;
    }
    if (declared.has(key)) {
      throw new Error(
        `${ERROR_PREFIX} route ${key} is already registered on the secure app`,
      );
    }
  }
}

/**
 * Returns the exact key the shared router's duplicate check compares for one
 * declared route, or null when that route is not on the shared router.
 *
 * That check is surface-agnostic: it compares the canonical method and path of
 * every route the router owns, whichever surface declared it, and
 * {@link SecureApp.appSyncField} mounts on that same router (GET /<field> for
 * Query and Subscription, POST /<field> for Mutation). {@link SecureApp.routes}
 * reports the same canonical method and path for both surfaces, so the HTTP and
 * AppSync surfaces key identically here and an AppSync field that occupies a
 * planned route's key is caught before the first mount.
 *
 * The WebSocket surface is the one exception. Its route keys live in their own
 * table with their own duplicate check, keyed by route key; it declares neither
 * a method nor a path, and it never reaches the router, so it cannot occupy a
 * router key. Returning null for it is what stops this comparison from
 * inventing a collision out of that empty method and path.
 */
function sharedRouterRouteKey(route: SecureRoute): string | null {
  if (route.surface === "websocket") {
    return null;
  }
  return `${route.method} ${route.path}`;
}

/**
 * Applies the surface-independent inventory checks: every entry must name a
 * method, pattern, and handler, must not duplicate another entry, and must be
 * acceptable to install.
 */
function validateRegistrationEntries(
  registrations: RouteRegistration[],
  install: (registration: RouteRegistration) => void,
): void {
  const seen = new Set<string>();
  for (const registration of registrations) {
    const method = registration.method.trim().toUpperCase();
    const key = `${method} ${registration.pattern}`;
    if (
      method === "" ||
      registration.pattern === "" ||
      registration.handler === undefined ||
      registration.handler === null
    ) {
      throw new Error(
        `${ERROR_PREFIX} invalid route inventory entry ${JSON.stringify(key)}`,
      );
    }
    if (seen.has(key)) {
      throw new Error(`${ERROR_PREFIX} duplicate route inventory entry ${key}`);
    }
    seen.add(key);
    try {
      install(registration);
    } catch (err) {
      throw new Error(
        `${ERROR_PREFIX} invalid or duplicate route inventory entry ${key}: ${errorMessage(err)}`,
        { cause: err },
      );
    }
  }
}

function registerRoutes(app: App, registrations: RouteRegistration[]): void {
  for (const registration of registrations) {
    try {
      app.handle(
        registration.method,
        registration.pattern,
        registration.handler,
        {
          authRequired: registration.authRequired,
          ...(registration.guard ? { guard: registration.guard } : {}),
        },
      );
    } catch (err) {
      throw new Error(
        `${ERROR_PREFIX} register ${registration.method} ${registration.pattern}: ${errorMessage(err)}`,
        { cause: err },
      );
    }
  }
}

function registerSecureRoutes(
  secureApp: SecureApp,
  registrations: RouteRegistration[],
): void {
  for (const registration of registrations) {
    try {
      handleSecureRoute(secureApp, registration);
    } catch (err) {
      throw new Error(
        `${ERROR_PREFIX} register ${registration.method} ${registration.pattern}: ${errorMessage(err)}`,
        { cause: err },
      );
    }
  }
}

/**
 * Declares one posture-bearing route on a SecureApp. It is the single place the
 * facade mounts on a secure surface, shared by the throwaway probe in
 * preflightSecureRegistrations and by registerSecureRoutes on the caller's
 * app, so the preflight and the real mount cannot diverge.
 *
 * SecureApp.handle throws on a duplicate or invalid route exactly as App.handle
 * does, so a route the caller's app already owns fails the whole registration
 * rather than being silently shadowed or re-declared.
 */
function handleSecureRoute(
  secureApp: SecureApp,
  registration: RouteRegistration,
): void {
  secureApp.handle(
    registration.method,
    registration.pattern,
    registration.handler,
    registration.posture,
    registration.guard ? { guard: registration.guard } : {},
  );
}

/**
 * Returns the declared SecureApp auth posture for the three MCP transport
 * routes. It is the SecureApp counterpart of the `authRequired` route option
 * the plain path derives from the same postures.
 *
 * `iam` and `jwt` are gateway-fronted postures whose plain-App expression is
 * `authRequired`, which requires a resolved principal. The SecureApp
 * counterpart of that requirement is `Authenticated()`, so the application's own
 * SecurePrincipalResolver remains the authority for the transport route.
 *
 * `runtime-bearer` declares Public because the RFC 9728 bearer guard enforces
 * the request before application middleware and fails closed; the declared
 * posture itself performs no principal resolution. `none-public` is
 * deliberately public by contract.
 */
function transportPostureDeclaration(config: NormalizedConfig): AuthPosture {
  if (config.transportPosture === "iam" || config.transportPosture === "jwt") {
    return Authenticated();
  }
  return Public();
}

function indexFacadeTemplates(
  templates: OAuthFacadeTemplate[],
): Map<EndpointKind, OAuthFacadeTemplate> {
  const indexed = new Map<EndpointKind, OAuthFacadeTemplate>();
  for (const template of templates) {
    indexed.set(template.kind, template);
  }
  return indexed;
}

function indexDiscoveryTemplates(
  templates: OAuthDiscoveryTemplate[],
): Map<EndpointKind, OAuthDiscoveryTemplate> {
  const indexed = new Map<EndpointKind, OAuthDiscoveryTemplate>();
  for (const template of templates) {
    indexed.set(template.kind, template);
  }
  return indexed;
}

function buildApplicationHandlers(
  authorizeFactory: HandlerFactory | undefined,
  tokenFactory: HandlerFactory | undefined,
): {
  authorizeHandlers: Record<EndpointKind, Handler> | null;
  tokenHandlers: Record<EndpointKind, Handler> | null;
} {
  if (
    (authorizeFactory === undefined || authorizeFactory === null) &&
    (tokenFactory === undefined || tokenFactory === null)
  ) {
    return { authorizeHandlers: null, tokenHandlers: null };
  }
  if (
    authorizeFactory === undefined ||
    authorizeFactory === null ||
    tokenFactory === undefined ||
    tokenFactory === null
  ) {
    throw new Error(
      `${ERROR_PREFIX} authorize and token handler factories must be configured together`,
    );
  }
  const authorizeHandlers = {} as Record<EndpointKind, Handler>;
  const tokenHandlers = {} as Record<EndpointKind, Handler>;
  for (const template of supportedEndpointTemplates()) {
    const authorize = authorizeFactory(template.kind);
    const token = tokenFactory(template.kind);
    if (
      authorize === undefined ||
      authorize === null ||
      token === undefined ||
      token === null
    ) {
      throw new Error(
        `${ERROR_PREFIX} application handler factory returned nil for endpoint kind ${JSON.stringify(template.kind)}`,
      );
    }
    authorizeHandlers[template.kind] = authorize;
    tokenHandlers[template.kind] = token;
  }
  return { authorizeHandlers, tokenHandlers };
}

function buildRegisterHandlers(
  factory: HandlerFactory | undefined,
): Record<EndpointKind, Handler> | null {
  if (factory === undefined || factory === null) {
    return null;
  }
  const handlers = {} as Record<EndpointKind, Handler>;
  for (const template of supportedEndpointTemplates()) {
    const handler = factory(template.kind);
    if (handler === undefined || handler === null) {
      throw new Error(
        `${ERROR_PREFIX} register handler factory returned nil for endpoint kind ${JSON.stringify(template.kind)}`,
      );
    }
    handlers[template.kind] = handler;
  }
  return handlers;
}

function normalizeAllowedHostnames(
  configured: string[] | undefined,
): Set<string> {
  if ((configured ?? []).length === 0) {
    throw new Error(
      `${ERROR_PREFIX} request-host mode requires at least one allowed hostname`,
    );
  }
  const normalized = new Set<string>();
  for (const raw of configured ?? []) {
    const hostname = normalizeAllowedHostname(raw);
    if (hostname === null) {
      throw new Error(
        `${ERROR_PREFIX} allowed hostname ${JSON.stringify(raw)} must be a hostname or hostname:port`,
      );
    }
    normalized.add(hostname);
  }
  return normalized;
}

function normalizeRootDiscoveryConfig(
  config: RootDiscoveryConfig | undefined,
): {
  rootAuthorizationServer: AuthorizationServerMetadata | null;
  rootDiscoveryPath: string;
} {
  if (config === undefined || config === null) {
    return { rootAuthorizationServer: null, rootDiscoveryPath: "" };
  }
  const issuer = normalizeHTTPSURL(config.issuerURL, true);
  if (issuer === null) {
    throw new Error(
      `${ERROR_PREFIX} root discovery issuer URL must be an absolute HTTPS URL without query or fragment`,
    );
  }
  const authorize = normalizeHTTPSURL(config.authorizationEndpointURL, false);
  if (authorize === null) {
    throw new Error(
      `${ERROR_PREFIX} root discovery authorization endpoint URL must be an absolute HTTPS URL without fragment`,
    );
  }
  const token = normalizeHTTPSURL(config.tokenEndpointURL, false);
  if (token === null) {
    throw new Error(
      `${ERROR_PREFIX} root discovery token endpoint URL must be an absolute HTTPS URL without fragment`,
    );
  }
  const registration = normalizeHTTPSURL(config.registrationEndpointURL, false);
  if (registration === null) {
    throw new Error(
      `${ERROR_PREFIX} root discovery registration endpoint URL must be an absolute HTTPS URL without fragment`,
    );
  }
  const jwks = normalizeHTTPSURL(config.jwksURI, false);
  if (jwks === null) {
    throw new Error(
      `${ERROR_PREFIX} root discovery JWKS URI must be an absolute HTTPS URL without fragment`,
    );
  }
  const scopes = normalizeNonEmptyList("root discovery scope", config.scopes);
  const capabilities = defaultCapabilities();
  return {
    rootAuthorizationServer: {
      issuer,
      authorization_endpoint: authorize,
      token_endpoint: token,
      registration_endpoint: registration,
      jwks_uri: jwks,
      response_types_supported: capabilities.responseTypes,
      grant_types_supported: capabilities.grantTypes,
      token_endpoint_auth_methods_supported:
        capabilities.tokenEndpointAuthMethods,
      code_challenge_methods_supported: capabilities.codeChallengeMethods,
      scopes_supported: scopes,
    },
    rootDiscoveryPath: authorizationServerPathForResourcePath("/"),
  };
}

function normalizeScopes(
  configured: Partial<Record<EndpointKind, string[]>>,
): Record<EndpointKind, string[]> {
  const templates = supportedEndpointTemplates();
  const supported = new Set(templates.map((template) => template.kind));
  for (const kind of Object.keys(configured ?? {})) {
    if (!supported.has(kind as EndpointKind)) {
      throw new Error(
        `${ERROR_PREFIX} scopes configured for unsupported endpoint kind ${JSON.stringify(kind)}`,
      );
    }
  }

  const normalized = {} as Record<EndpointKind, string[]>;
  for (const template of templates) {
    const scopes = configured?.[template.kind];
    if (scopes === undefined) {
      throw new Error(
        `${ERROR_PREFIX} scopes are required for endpoint kind ${JSON.stringify(template.kind)}`,
      );
    }
    try {
      normalized[template.kind] = normalizeNonEmptyList("scope", scopes);
    } catch (err) {
      throw new Error(
        `${ERROR_PREFIX} endpoint kind ${JSON.stringify(template.kind)}: ${errorMessage(err)}`,
        { cause: err },
      );
    }
  }
  return normalized;
}

function normalizeCapabilities(
  configured: FacadeCapabilities | undefined,
): ResolvedCapabilities {
  const defaults = defaultCapabilities();
  const opts = configured ?? {};
  return {
    responseTypes: normalizeNonEmptyList(
      "response type",
      opts.responseTypes ?? defaults.responseTypes,
    ),
    grantTypes: normalizeNonEmptyList(
      "grant type",
      opts.grantTypes ?? defaults.grantTypes,
    ),
    tokenEndpointAuthMethods: normalizeNonEmptyList(
      "token endpoint auth method",
      opts.tokenEndpointAuthMethods ?? defaults.tokenEndpointAuthMethods,
    ),
    codeChallengeMethods: normalizeNonEmptyList(
      "code challenge method",
      opts.codeChallengeMethods ?? defaults.codeChallengeMethods,
    ),
  };
}

/**
 * True when the value holds an unpaired UTF-16 surrogate, i.e. a value that is
 * not well-formed Unicode and cannot be encoded as well-formed UTF-8.
 */
function hasUnpairedSurrogate(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) {
        return true;
      }
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

/**
 * Trims each value, rejects an empty value, de-duplicates preserving order, and
 * requires at least one value.
 */
function normalizeNonEmptyList(label: string, values: string[]): string[] {
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const raw of values ?? []) {
    const value = String(raw ?? "").trim();
    if (value === "") {
      throw new Error(`${label} values cannot be empty`);
    }
    if (hasUnpairedSurrogate(value)) {
      throw new Error(`${label} values must be well-formed Unicode`);
    }
    if (seen.has(value)) {
      continue;
    }
    seen.add(value);
    normalized.push(value);
  }
  if (normalized.length === 0) {
    throw new Error(`at least one ${label} is required`);
  }
  return normalized;
}

const REFUSAL_STATUSES = new Set([400, 401, 403, 404, 405]);

/**
 * Wraps one facade route handler so every 400, 401, 403, 404, and 405 it renders
 * produces exactly one structured refusal event. The MCP transport routes are
 * not wrapped here: they report through the MCP handler's own hook.
 */
function observeFacadeRefusal(
  hook: RefusalHook | undefined,
  next: Handler,
): Handler {
  if (!hook) return next;
  return async (ctx) => {
    const response = await next(ctx);
    try {
      if (response && REFUSAL_STATUSES.has(response.status)) {
        const code = facadeResponseErrorCode(response);
        hook(ctx, {
          at: typeof ctx.now === "function" ? ctx.now() : new Date(),
          class: "facade",
          reason: code === "" ? REFUSAL_REASON_UNCLASSIFIED : code,
          status: response.status,
          method: ctx.request.method,
          path: ctx.request.path,
          ...(code === "" ? {} : { errorCode: code }),
          ...(responseChallenge(response.headers) === ""
            ? {}
            : { challenge: responseChallenge(response.headers) }),
        });
      }
    } catch {
      return response;
    }
    return response;
  };
}

/** Reads the client-facing error code from either facade error body shape. */
function facadeResponseErrorCode(response: Response): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(response.body ?? "").toString("utf8"));
  } catch {
    return "";
  }
  const envelope = parsed as { error?: unknown };
  if (typeof envelope.error === "string") return envelope.error.trim();
  if (envelope.error && typeof envelope.error === "object") {
    const code = (envelope.error as { code?: unknown }).code;
    if (typeof code === "string") return code.trim();
  }
  return "";
}

/** Names the WWW-Authenticate form a refusal carried. */
function responseChallenge(headers: Headers | undefined): string {
  for (const [name, values] of Object.entries(headers ?? {})) {
    if (name.trim().toLowerCase() !== "www-authenticate") continue;
    const challenge = String((values ?? [])[0] ?? "");
    if (challenge.includes("insufficient_scope")) return "insufficient_scope";
    if (challenge.includes("resource_metadata")) return "resource_metadata";
    return "bare";
  }
  return "";
}

function checkedMCPHandler(kind: EndpointKind, next: Handler): Handler {
  return (ctx) => {
    let endpoint: EndpointPath;
    try {
      endpoint = endpointFromMCPRequest(ctx);
    } catch {
      throw new Error(
        `${ERROR_PREFIX} request path does not identify endpoint kind ${JSON.stringify(kind)}`,
      );
    }
    if (endpoint.kind !== kind) {
      throw new Error(
        `${ERROR_PREFIX} request path does not identify endpoint kind ${JSON.stringify(kind)}`,
      );
    }
    return next(ctx);
  };
}

function checkedOAuthFacadeHandler(
  kind: EndpointKind,
  authorize: boolean,
  hook: RefusalHook | undefined,
  next: Handler,
): Handler {
  next = observeFacadeRefusal(hook, next);
  return (ctx) => {
    const endpoint = endpointFromRouteParams(ctx, kind);
    const expectedPath = authorize
      ? oauthAuthorizePath(endpoint)
      : oauthTokenPath(endpoint);
    if (ctx.request.path !== expectedPath) {
      throw new Error(
        `${ERROR_PREFIX} request path is not an OAuth facade path for endpoint kind ${JSON.stringify(kind)}`,
      );
    }
    return next(ctx);
  };
}

function checkedRegisterHandler(
  kind: EndpointKind,
  hook: RefusalHook | undefined,
  next: Handler,
): Handler {
  next = observeFacadeRefusal(hook, next);
  return (ctx) => {
    const endpoint = endpointFromRouteParams(ctx, kind);
    const expectedPath = oauthRegisterPath(endpoint);
    if (ctx.request.path !== expectedPath) {
      throw new Error(
        `${ERROR_PREFIX} request path is not a registration path for endpoint kind ${JSON.stringify(kind)}`,
      );
    }
    return next(ctx);
  };
}

function protectedResourceHandler(
  config: NormalizedConfig,
  kind: EndpointKind,
): Handler {
  return serveMetadata((ctx) => {
    const endpoint = endpointFromProtectedResourceRequest(ctx);
    if (endpoint.kind !== kind) {
      throw new Error(
        `${ERROR_PREFIX} protected-resource path does not identify endpoint kind ${JSON.stringify(kind)}`,
      );
    }
    const resourceURL = buildAbsoluteURL(config, ctx, mcpPath(endpoint));
    const authorizationServers =
      config.issuerMode === ISSUER_MODE_ROUTE
        ? [resourceURL]
        : [config.issuerURL];
    const metadata: ProtectedResourceMetadata = {
      resource: resourceURL,
      authorization_servers: authorizationServers,
    };
    if (config.jwksURI) {
      metadata.jwks_uri = config.jwksURI;
    }
    const scopes = config.scopes[kind];
    if (scopes.length > 0) {
      metadata.scopes_supported = [...scopes];
    }
    return withMetadataHeaders(protectedResourceMetadataHandler(metadata))(ctx);
  });
}

function authorizationServerHandler(
  config: NormalizedConfig,
  kind: EndpointKind,
): Handler {
  return serveMetadata((ctx) => {
    const endpoint = endpointFromDiscoveryRequest(ctx, kind);
    const authorizeURL = buildAbsoluteURL(
      config,
      ctx,
      oauthAuthorizePath(endpoint),
    );
    const tokenURL = buildAbsoluteURL(config, ctx, oauthTokenPath(endpoint));
    const { issuer, registrationEndpoint } = routedIssuerAndRegistration(
      config,
      ctx,
      endpoint,
    );
    const metadata: AuthorizationServerMetadata = {
      issuer,
      authorization_endpoint: authorizeURL,
      token_endpoint: tokenURL,
      ...(registrationEndpoint === null
        ? {}
        : { registration_endpoint: registrationEndpoint }),
      jwks_uri: config.jwksURI,
      response_types_supported: [...config.capabilities.responseTypes],
      grant_types_supported: [...config.capabilities.grantTypes],
      token_endpoint_auth_methods_supported: [
        ...config.capabilities.tokenEndpointAuthMethods,
      ],
      code_challenge_methods_supported: [
        ...config.capabilities.codeChallengeMethods,
      ],
      scopes_supported: [...config.scopes[kind]],
      // The member follows front-channel ownership: it is advertised only while
      // the framework-owned front channel serves the authorization responses,
      // because only then does the facade send RFC 9207 `iss` on the client
      // callback, on success and on error redirects alike. An application-owned
      // AuthorizeHandler/TokenHandler pair (no front channel) leaves it absent,
      // as do the root discovery document, whose fixed endpoints belong to the
      // upstream authorization server, and the generic builder, which serves no
      // front channel.
      ...(config.frontChannel === null
        ? {}
        : { authorization_response_iss_parameter_supported: true }),
    };
    return withMetadataHeaders(authorizationServerMetadataHandler(metadata))(
      ctx,
    );
  });
}

/**
 * Wraps a metadata handler so a request-origin failure is rendered as its HTTP
 * 400 response instead of propagating as an internal error.
 */
function serveMetadata(
  build: (ctx: Context) => Response | Promise<Response>,
): Handler {
  return async (ctx) => {
    try {
      return await build(ctx);
    } catch (err) {
      const response = metadataRequestFailure(err);
      if (response !== null) {
        return response;
      }
      throw err;
    }
  };
}

/**
 * Reports whether the registration loop mounts the RFC 7591 /register route:
 * the front channel owns it, and an explicit register handler mounts it on its
 * own.
 */
function registrationRouteMounted(config: NormalizedConfig): boolean {
  return config.frontChannel !== null || config.registerHandlers !== null;
}

/**
 * Returns the issuer and registration endpoint the routed RFC 8414 document
 * advertises. In route issuer mode the route URL is the issuer and the
 * registration endpoint is the route's own derived /register path. The
 * registration member is advertised exactly when the /register route is mounted,
 * so a facade that mounts no register route omits it instead of advertising a
 * URL that 404s; `null` means the document carries no member.
 */
function routedIssuerAndRegistration(
  config: NormalizedConfig,
  ctx: Context,
  endpoint: EndpointPath,
): { issuer: string; registrationEndpoint: string | null } {
  const mounted = registrationRouteMounted(config);
  if (config.issuerMode !== ISSUER_MODE_ROUTE) {
    return {
      issuer: config.issuerURL,
      registrationEndpoint: mounted ? config.registrationEndpointURL : null,
    };
  }
  return {
    issuer: buildAbsoluteURL(config, ctx, mcpPath(endpoint)),
    registrationEndpoint: mounted
      ? buildAbsoluteURL(config, ctx, oauthRegisterPath(endpoint))
      : null,
  };
}

function endpointFromMCPRequest(ctx: Context): EndpointPath {
  if (ctx === null || ctx === undefined) {
    throw new Error(`${ERROR_PREFIX} request context is required`);
  }
  return parseMcpPath(ctx.request.path);
}

function endpointFromProtectedResourceRequest(ctx: Context): EndpointPath {
  if (ctx === null || ctx === undefined) {
    throw new Error(`${ERROR_PREFIX} request context is required`);
  }
  const resourcePath = resourcePathFromProtectedResourcePath(ctx.request.path);
  return parseMcpPath(resourcePath);
}

function endpointFromDiscoveryRequest(
  ctx: Context,
  kind: EndpointKind,
): EndpointPath {
  const endpoint = endpointFromRouteParams(ctx, kind);
  const canonicalPath = oauthAuthorizationServerPath(endpoint);
  const suffixPath = oauthAuthorizationServerSuffixPath(endpoint);
  if (ctx.request.path !== canonicalPath && ctx.request.path !== suffixPath) {
    throw new Error(
      `${ERROR_PREFIX} request path is not a discovery path for endpoint kind ${JSON.stringify(kind)}`,
    );
  }
  return endpoint;
}

function endpointFromRouteParams(
  ctx: Context,
  kind: EndpointKind,
): EndpointPath {
  if (ctx === null || ctx === undefined) {
    throw new Error(`${ERROR_PREFIX} request context is required`);
  }
  const candidate: EndpointPath = {
    kind,
    clientNamespace: ctx.param(PARAM_CLIENT_NAMESPACE),
    partnerId: ctx.param(PARAM_PARTNER_ID),
    agentId: ctx.param(PARAM_AGENT_ID),
  };
  return parseMcpPath(mcpPath(candidate));
}

function buildAbsoluteURL(
  config: NormalizedConfig,
  ctx: Context,
  routePath: string,
): string {
  let baseURL = config.publicBaseURL;
  if (config.urlMode === URL_MODE_REQUEST_HOST) {
    if (ctx === null || ctx === undefined) {
      throw new MetadataRequestError(
        "request context is required for request-host URL mode",
      );
    }
    const normalized = normalizeRequestOrigin(originURL(ctx.request.headers));
    if (normalized === null) {
      throw new MetadataRequestError("request host is missing or unsafe");
    }
    baseURL = normalized;
    const origin = parseAbsoluteURL(baseURL);
    if (origin === null) {
      throw new Error(`${ERROR_PREFIX} normalized request origin is invalid`);
    }
    if (!config.allowedHostnames.has(requestHostAllowlistKey(origin))) {
      throw new MetadataRequestError("request host is not allowlisted");
    }
  }
  const absolute = absoluteURLForPath(baseURL, routePath);
  if (absolute === null) {
    throw new Error(
      `${ERROR_PREFIX} cannot build absolute URL for route path ${JSON.stringify(routePath)}`,
    );
  }
  return absolute;
}

/** Renders a metadata request-origin failure as its HTTP 400 response. */
function metadataRequestFailure(err: unknown): Response | null {
  if (!(err instanceof MetadataRequestError)) {
    return null;
  }
  return {
    status: 400,
    headers: {
      "cache-control": ["no-store"],
      "content-type": ["application/json; charset=utf-8"],
      vary: [METADATA_VARY_HEADER],
    },
    cookies: [],
    body: Buffer.from('{"error":"invalid_request_host"}', "utf8"),
    isBase64: false,
  };
}

function withMetadataHeaders(next: Handler): Handler {
  return async (ctx) => {
    const response = await next(ctx);
    return {
      ...response,
      headers: {
        ...response.headers,
        "cache-control": ["no-store"],
        vary: [METADATA_VARY_HEADER],
      },
    };
  };
}

// ---------------------------------------------------------------------------
// URL helpers (mirroring the Go facade's url normalization)
// ---------------------------------------------------------------------------

interface ParsedURL {
  scheme: string;
  /** Host without userinfo, as given (trailing dot and case preserved). */
  host: string;
  /** Hostname without brackets, as given. */
  hostname: string;
  /**
   * Decoded host as a byte string (one code unit per byte), mirroring Go's
   * decoded `url.URL.Host`. Re-encoding goes through {@link encodeHostBytes}.
   */
  decodedHost: string;
  /** Decoded hostname as a byte string, mirroring Go's decoded `url.URL.Hostname()`. */
  decodedHostname: string;
  port: string;
  /**
   * Percent-decoded path as a byte string: every code unit is one decoded byte
   * (0-255), mirroring Go's decoded `url.URL.Path`. Re-encoding goes through
   * {@link encodePathBytes}, never through the input text.
   */
  path: string;
  /** Raw query including the leading "?", as given. */
  search: string;
  /** Raw fragment including the leading "#", or "" for an absent/empty fragment. */
  hash: string;
  hasUser: boolean;
}

/** UTF-8 bytes that `encodePath` leaves unescaped, matching Go's `net/url`. */
const PATH_LITERAL_BYTES = (() => {
  const table = new Uint8Array(256);
  const literals = "-._~$&+,/:;=@";
  for (let code = 0; code < 256; code += 1) {
    const isAlphanumeric =
      (code >= 0x30 && code <= 0x39) ||
      (code >= 0x41 && code <= 0x5a) ||
      (code >= 0x61 && code <= 0x7a);
    table[code] = isAlphanumeric ? 1 : 0;
  }
  for (const ch of literals) {
    table[ch.charCodeAt(0)] = 1;
  }
  return table;
})();

/** ASCII bytes `net/url` accepts unescaped in a reg-name host. */
const HOST_LITERAL_BYTES = (() => {
  const table = new Uint8Array(256);
  const literals = "!$&'()*+,;=:[]<>\"-._~";
  for (let code = 0; code < 256; code += 1) {
    const isAlphanumeric =
      (code >= 0x30 && code <= 0x39) ||
      (code >= 0x41 && code <= 0x5a) ||
      (code >= 0x61 && code <= 0x7a);
    table[code] = isAlphanumeric ? 1 : 0;
  }
  for (const ch of literals) {
    table[ch.charCodeAt(0)] = 1;
  }
  return table;
})();

const HEX_PAIR = /^[0-9A-Fa-f]{2}$/;

/** True when the text carries a C0 control byte or DEL, which `net/url` rejects. */
function containsControlByte(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
}

/**
 * Mirrors Go's `url.Parse` host validation (`unescape(host, encodeHost)`): a
 * malformed percent escape, or an ASCII byte outside the reg-name set, fails
 * the whole parse. Bytes above 0x7f and the redundant `%25` escape pass.
 */
function validHostBytes(host: string): boolean {
  let index = 0;
  while (index < host.length) {
    if (host[index] === "%") {
      if (index + 2 >= host.length) {
        return false;
      }
      const hex = host.slice(index + 1, index + 3);
      if (!HEX_PAIR.test(hex)) {
        return false;
      }
      if (
        Number.parseInt(hex, 16) < 0x80 &&
        host.slice(index, index + 3) !== "%25"
      ) {
        return false;
      }
      index += 3;
      continue;
    }
    const code = host.charCodeAt(index);
    if (code < 0x80 && HOST_LITERAL_BYTES[code] !== 1) {
      return false;
    }
    index += 1;
  }
  return true;
}

/**
 * Percent-decodes a raw path into a byte string (one code unit per byte),
 * mirroring Go's `url.Parse`, which fails the whole parse on a malformed escape
 * such as `%zz`. Returns null on a malformed escape.
 */
function decodePathBytes(rawPath: string): string | null {
  let decoded = "";
  let segment = "";
  let index = 0;
  while (index < rawPath.length) {
    const ch = rawPath[index] ?? "";
    if (ch !== "%") {
      segment += ch;
      index += 1;
      continue;
    }
    if (index + 2 >= rawPath.length) {
      return null;
    }
    const hex = rawPath.slice(index + 1, index + 3);
    if (!HEX_PAIR.test(hex)) {
      return null;
    }
    if (segment !== "") {
      decoded += utf8ByteString(segment);
      segment = "";
    }
    decoded += String.fromCharCode(Number.parseInt(hex, 16));
    index += 3;
  }
  if (segment !== "") {
    decoded += utf8ByteString(segment);
  }
  return decoded;
}

/** Re-encodes UTF-8 text as a byte string (one code unit per byte). */
function utf8ByteString(text: string): string {
  let out = "";
  for (const byte of Buffer.from(text, "utf8")) {
    out += String.fromCharCode(byte);
  }
  return out;
}

const STRICT_UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

/** UTF-8 lead-byte widths; 0 marks a byte that can never start a sequence. */
const UTF8_SEQUENCE_LENGTH = (() => {
  const table = new Uint8Array(256);
  for (let code = 0x00; code < 0x80; code += 1) {
    table[code] = 1;
  }
  for (let code = 0xc2; code <= 0xdf; code += 1) {
    table[code] = 2;
  }
  for (let code = 0xe0; code <= 0xef; code += 1) {
    table[code] = 3;
  }
  for (let code = 0xf0; code <= 0xf4; code += 1) {
    table[code] = 4;
  }
  return table;
})();

/**
 * Decodes a byte string the way Go's `for range` does: a valid UTF-8 sequence
 * becomes its rune, and every invalid byte becomes U+FFFD on its own.
 */
function decodeUtf8Lenient(value: string): string {
  let out = "";
  let index = 0;
  while (index < value.length) {
    const byte = value.charCodeAt(index);
    if (byte < 0x80) {
      out += value[index];
      index += 1;
      continue;
    }
    const size = UTF8_SEQUENCE_LENGTH[byte] ?? 0;
    if (size > 1 && index + size <= value.length) {
      const chunk = value.slice(index, index + size);
      try {
        out += STRICT_UTF8_DECODER.decode(Buffer.from(chunk, "latin1"));
        index += size;
        continue;
      } catch {
        // Fall through to the single replacement character.
      }
    }
    out += "\ufffd";
    index += 1;
  }
  return out;
}

/**
 * Lowercases a decoded host byte string the way Go's `strings.ToLower` does,
 * including its U+FFFD substitution for bytes that are not valid UTF-8.
 */
function lowercaseHostBytes(value: string): string {
  return utf8ByteString(decodeUtf8Lenient(value).toLowerCase());
}

/**
 * Percent-decodes a raw host into a byte string, mirroring Go's
 * `unescape(host, encodeHost)`. The caller has already checked the escapes with
 * {@link validHostBytes}.
 */
function decodeHostBytes(host: string): string {
  return decodePathBytes(host) ?? "";
}

/**
 * Escapes a byte-string host with Go's `encodeHost` rule: literal host bytes
 * pass, and everything else (including a literal percent and UTF-8 bytes) is
 * re-encoded with uppercase hex.
 */
function encodeHostBytes(host: string): string {
  let out = "";
  for (let index = 0; index < host.length; index += 1) {
    const code = host.charCodeAt(index);
    if (code < 0x80 && HOST_LITERAL_BYTES[code] === 1) {
      out += host[index];
    } else {
      out += `%${code.toString(16).toUpperCase().padStart(2, "0")}`;
    }
  }
  return out;
}

const HEX_DIGIT = /^[0-9A-Fa-f]$/;
const DECIMAL_FIELD = /^[0-9]{1,3}$/;

/** Mirrors Go's `parseIPv4Fields` for the dotted quad embedded in an IPv6 literal. */
function validIPv4Quad(text: string): boolean {
  const parts = text.split(".");
  if (parts.length !== 4) {
    return false;
  }
  for (const part of parts) {
    if (!DECIMAL_FIELD.test(part)) {
      return false;
    }
    if (part.length > 1 && part[0] === "0") {
      return false;
    }
    if (Number.parseInt(part, 10) > 255) {
      return false;
    }
  }
  return true;
}

/**
 * True when `text` is a bare IPv6 literal, mirroring `netip.ParseAddr` for the
 * addresses RFC 3986 allows between square brackets.
 */
function validIPv6Address(text: string): boolean {
  if (text === "") {
    return false;
  }
  let remainder = text;
  let ellipsis = -1;
  if (remainder.length >= 2 && remainder[0] === ":" && remainder[1] === ":") {
    ellipsis = 0;
    remainder = remainder.slice(2);
    if (remainder === "") {
      return true;
    }
  }
  let bits = 0;
  while (bits < 16) {
    let digits = 0;
    while (
      digits < remainder.length &&
      HEX_DIGIT.test(remainder[digits] ?? "")
    ) {
      digits += 1;
    }
    if (digits === 0 || digits > 4) {
      return false;
    }
    if (digits < remainder.length && remainder[digits] === ".") {
      // A dotted quad may only replace the final two 16-bit fields.
      if (ellipsis < 0 && bits !== 12) {
        return false;
      }
      if (bits + 4 > 16) {
        return false;
      }
      if (!validIPv4Quad(remainder)) {
        return false;
      }
      remainder = "";
      bits += 4;
      break;
    }
    bits += 2;
    remainder = remainder.slice(digits);
    if (remainder === "") {
      break;
    }
    if (remainder[0] !== ":" || remainder.length === 1) {
      return false;
    }
    remainder = remainder.slice(1);
    if (remainder[0] === ":") {
      if (ellipsis >= 0) {
        return false;
      }
      ellipsis = bits;
      remainder = remainder.slice(1);
      if (remainder === "") {
        break;
      }
    }
  }
  if (remainder !== "") {
    return false;
  }
  if (bits < 16) {
    return ellipsis >= 0;
  }
  return ellipsis < 0;
}

/**
 * Mirrors `net/url`'s IP-literal rule: the text between brackets must be an
 * IPv6 address, optionally with a `%25`-escaped zone identifier.
 */
function validBracketedHostname(raw: string): boolean {
  const zone = raw.indexOf("%25");
  if (zone < 0) {
    return validIPv6Address(raw);
  }
  return raw.slice(zone + 3) !== "" && validIPv6Address(raw.slice(0, zone));
}

/** Escapes a byte-string path with Go's `encodePath` rule (uppercase hex). */
function encodePathBytes(path: string): string {
  let out = "";
  for (let index = 0; index < path.length; index += 1) {
    const code = path.charCodeAt(index);
    if (code < 256 && PATH_LITERAL_BYTES[code] === 1) {
      out += path[index];
    } else {
      out += `%${code.toString(16).toUpperCase().padStart(2, "0")}`;
    }
  }
  return out;
}

/**
 * A minimal absolute-URL parser mirroring the Go facade's `url.Parse` usage.
 * An empty authority (for example `https:///token`) yields an empty host and is
 * rejected by {@link parseAbsoluteURL}.
 */
function parseURL(raw: string): ParsedURL | null {
  const trimmed = String(raw ?? "").trim();
  if (trimmed === "") {
    return null;
  }
  if (containsControlByte(trimmed)) {
    return null;
  }
  const schemeMatch = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(trimmed);
  if (schemeMatch === null) {
    return null;
  }
  const scheme = (schemeMatch[1] ?? "").toLowerCase();
  let rest = trimmed.slice(schemeMatch[0].length);

  let authority = "";
  if (rest.startsWith("//")) {
    rest = rest.slice(2);
    let end = rest.length;
    for (let index = 0; index < rest.length; index += 1) {
      const ch = rest[index];
      if (ch === "/" || ch === "?" || ch === "#") {
        end = index;
        break;
      }
    }
    authority = rest.slice(0, end);
    rest = rest.slice(end);
  }

  let hostport = authority;
  const at = authority.lastIndexOf("@");
  if (at >= 0) {
    hostport = authority.slice(at + 1);
  }

  let hostname = hostport;
  let port = "";
  // Go's parseHost rejects any host whose last "[" is not the leading byte, so a
  // stray "[" outside a bracketed IP literal fails the whole parse. A stray "]"
  // is an ordinary reg-name byte and still passes.
  const openBracket = hostport.lastIndexOf("[");
  if (openBracket > 0) {
    return null;
  }
  const bracketed = openBracket === 0;
  if (bracketed) {
    const close = hostport.indexOf("]");
    if (close < 0) {
      return null;
    }
    hostname = hostport.slice(1, close);
    const after = hostport.slice(close + 1);
    if (after !== "") {
      if (!after.startsWith(":")) {
        return null;
      }
      port = after.slice(1);
    }
  } else {
    const colon = hostport.indexOf(":");
    if (colon >= 0) {
      hostname = hostport.slice(0, colon);
      port = hostport.slice(colon + 1);
    }
  }
  if (port !== "" && !/^\d+$/.test(port)) {
    return null;
  }
  if (hostport !== "" && !validHostBytes(hostport)) {
    return null;
  }
  if (bracketed && !validBracketedHostname(hostname)) {
    return null;
  }

  let rawPath = rest;
  let hash = "";
  const hashIndex = rawPath.indexOf("#");
  if (hashIndex >= 0) {
    const fragment = rawPath.slice(hashIndex + 1);
    hash = fragment === "" ? "" : rawPath.slice(hashIndex);
    rawPath = rawPath.slice(0, hashIndex);
  }
  let search = "";
  const queryIndex = rawPath.indexOf("?");
  if (queryIndex >= 0) {
    search = rawPath.slice(queryIndex);
    rawPath = rawPath.slice(0, queryIndex);
  }
  const path = decodePathBytes(rawPath);
  if (path === null) {
    return null;
  }

  return {
    scheme,
    host: hostport,
    hostname,
    decodedHost: decodeHostBytes(hostport),
    decodedHostname: decodeHostBytes(hostname),
    port,
    path,
    search,
    hash,
    // Go's parseAuthority treats the authority as carrying userinfo whenever it
    // holds an "@", so an empty userinfo ("https://@host/") is userinfo too.
    hasUser: at >= 0,
  };
}

/** Mirrors the Go helper: a scheme, an authority, and no userinfo. */
function parseAbsoluteURL(raw: string): ParsedURL | null {
  const u = parseURL(raw);
  if (u === null) {
    return null;
  }
  if (u.scheme === "" || u.hostname === "" || u.hasUser || u.host === "") {
    return null;
  }
  return u;
}

/**
 * Canonicalizes a decoded hostname: Go lowercases the decoded host and drops
 * one trailing root dot, then re-brackets an IPv6 literal.
 */
function canonicalHostname(decodedHostname: string): string {
  let lower = lowercaseHostBytes(decodedHostname);
  if (lower.endsWith(".")) {
    lower = lower.slice(0, -1);
  }
  if (lower.includes(":")) {
    return `[${lower}]`;
  }
  return lower;
}

/**
 * The allowlist key for a normalized request origin.
 *
 * The allowlist is stored as decoded, canonicalized authorities (see
 * {@link normalizeAllowedHostname}), so the request authority must be
 * canonicalized the same way before the lookup: Go compares the decoded request
 * host against the decoded allowlist set, while a raw comparison would reject
 * every allowed hostname whose raw form differs from its canonical form
 * (non-ASCII, percent-escaped, or an IPv6 zone). {@link normalizeRequestOrigin}
 * has already lowercased the authority and stripped the request scheme's own
 * default port, so only the decoded bytes need canonicalizing here.
 */
function requestHostAllowlistKey(u: ParsedURL): string {
  const hostname = canonicalHostname(u.decodedHostname);
  if (hostname === "") {
    return "";
  }
  if (u.port === "") {
    return hostname;
  }
  return joinHostPort(hostname.replace(/^\[/, "").replace(/\]$/, ""), u.port);
}

function canonicalAuthority(u: ParsedURL): string {
  const hostname = canonicalHostname(u.decodedHostname);
  if (hostname === "") {
    return "";
  }
  let port = u.port;
  if (
    (u.scheme === "https" && port === "443") ||
    (u.scheme === "http" && port === "80")
  ) {
    port = "";
  }
  if (port !== "") {
    return joinHostPort(hostname.replace(/^\[/, "").replace(/\]$/, ""), port);
  }
  return hostname;
}

function joinHostPort(host: string, port: string): string {
  if (host.includes(":")) {
    return `[${host}]:${port}`;
  }
  return `${host}:${port}`;
}

function normalizeHTTPSURL(raw: string, issuer: boolean): string | null {
  const u = parseAbsoluteURL(raw);
  if (u === null || u.scheme !== "https" || u.hash !== "") {
    return null;
  }
  if (issuer && u.search !== "") {
    return null;
  }
  const authority = canonicalAuthority(u);
  if (authority === "") {
    return null;
  }
  // Go clears RawPath and re-serializes the decoded path, so `%41` becomes `A`.
  const decodedPath = issuer ? trimTrailingSlashes(u.path) : u.path;
  const path = encodePathBytes(decodedPath);
  const query = issuer ? "" : u.search;
  // Go re-escapes the decoded host, so `%c3%a9` becomes `%C3%A9`.
  return `${u.scheme}://${encodeHostBytes(authority)}${path}${query}`;
}

function normalizePublicBaseURL(raw: string): string | null {
  return normalizeRequestOrigin(raw);
}

function normalizeAllowedHostname(raw: string): string | null {
  const value = String(raw ?? "").trim();
  if (value === "" || value.includes("/") || /[?#@]/.test(value)) {
    return null;
  }
  const u = parseURL(`https://${value}`);
  if (
    u === null ||
    u.hostname === "" ||
    u.hasUser ||
    u.search !== "" ||
    u.hash !== ""
  ) {
    return null;
  }
  const port = u.port;
  if (port === "80" || port === "443") {
    const hostname = canonicalHostname(u.decodedHostname);
    return hostname === "" ? null : hostname;
  }
  const authority = canonicalAuthority(u);
  return authority === "" ? null : authority;
}

function absoluteURLForPath(baseURL: string, routePath: string): string | null {
  const u = parseAbsoluteURL(baseURL);
  if (u === null || !routePath.startsWith("/")) {
    return null;
  }
  // Go keeps the parsed authority's text and re-encodes it from its decoded bytes.
  const path = encodePathBytes(
    trimTrailingSlashes(u.path) + utf8ByteString(routePath),
  );
  return `${u.scheme}://${encodeHostBytes(u.decodedHost)}${path}`;
}

/** Removes every trailing "/" without a backtracking regex (ReDoS-safe). */
function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  return value.slice(0, end);
}

/**
 * Validates and canonicalizes a request-derived origin. Accepts HTTPS, plus
 * HTTP only for loopback hosts, and removes scheme-default ports.
 */
export function normalizeRequestOrigin(raw: string): string | null {
  const u = parseAbsoluteURL(raw);
  if (
    u === null ||
    u.hasUser ||
    u.hostname === "" ||
    u.search !== "" ||
    u.hash !== ""
  ) {
    return null;
  }
  if (u.path !== "" && u.path !== "/") {
    return null;
  }
  if (!isAllowedDiscoveryScheme(u.scheme, u.hostname)) {
    return null;
  }
  const authority = canonicalizeRequestOriginAuthority(u);
  if (authority === "") {
    return null;
  }
  return `${u.scheme}://${authority}`;
}

function canonicalizeRequestOriginAuthority(u: ParsedURL): string {
  const hostname = u.hostname.toLowerCase().replace(/\.$/, "");
  if (hostname === "") {
    return "";
  }
  let port = u.port;
  if (port === defaultPortForScheme(u.scheme)) {
    port = "";
  }
  if (port !== "") {
    return joinHostPort(hostname, port);
  }
  if (hostname.includes(":")) {
    return `[${hostname}]`;
  }
  return hostname;
}

function defaultPortForScheme(scheme: string): string {
  if (scheme === "https") {
    return "443";
  }
  if (scheme === "http") {
    return "80";
  }
  return "";
}

function isLoopbackHostname(host: string): boolean {
  const value = host.trim().toLowerCase();
  if (value === "localhost") {
    return true;
  }
  const family = isIP(value);
  if (family === 4) {
    const octets = value.split(".");
    return octets.length === 4 && Number(octets[0]) === 127;
  }
  if (family === 6) {
    if (value === "::1") {
      return true;
    }
    // Parse the expanded all-zero form (0:0:0:0:0:0:0:1) and the IPv4-mapped
    // forms, including the expanded ::ffff:127.0.0.1 spelling. A lexical
    // prefix check would accept DNS names such as 127.attacker.example.
    const expandedLoopback = /^(?:0{1,4}:){7}1$/;
    if (expandedLoopback.test(value)) {
      return true;
    }
    const mapped =
      /^(?:::ffff:|(?:0{1,4}:){5}ffff:)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
    const match = mapped.exec(value);
    if (match !== null) {
      return Number(match[1]) === 127;
    }
    const hexMapped =
      /^(?:::ffff:|(?:0{1,4}:){5}ffff:)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/;
    const hexMatch = hexMapped.exec(value);
    if (hexMatch !== null) {
      return parseInt(hexMatch[1] ?? "", 16) >> 8 === 127;
    }
  }
  return false;
}

function isAllowedDiscoveryScheme(scheme: string, hostname: string): boolean {
  return (
    scheme === "https" || (scheme === "http" && isLoopbackHostname(hostname))
  );
}

function cloneInventory(inventory: RouteInventory): RouteInventory {
  return {
    contractVersion: inventory.contractVersion,
    routes: inventory.routes.map((route) => ({
      ...route,
      mcpMethods: [...route.mcpMethods],
    })),
    rootAuthorizationServerPattern: inventory.rootAuthorizationServerPattern,
    rootAuthorizationServerAttached: inventory.rootAuthorizationServerAttached,
    callbackPattern: inventory.callbackPattern,
    issuerMode: inventory.issuerMode,
  };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ---------------------------------------------------------------------------
// Framework-owned OAuth front channel (DESIGN §8)
// ---------------------------------------------------------------------------

/** The store status values the front channel writes into its records. */
const FRONT_CHANNEL_TRANSACTION_STATUS_PENDING = "pending";
const FRONT_CHANNEL_CODE_STATUS_ISSUED = "issued";

/**
 * Bounds every front-channel POST body before it is parsed. The bound is a
 * framework default, deliberately not a FacadeConfig field or an environment
 * variable, so no adopter can widen the door; it applies to the raw request
 * bytes and a body strictly larger than it fails closed with invalid_request.
 * The token endpoint consumes it today and the DCR JSON body will inherit the
 * same bound, so the name stays endpoint-neutral.
 */
const FRONT_CHANNEL_MAX_REQUEST_BODY_BYTES = 16384;

/**
 * The closed, fixed client-facing error vocabulary of the front channel
 * (DESIGN §8). Every rejection of one error code carries the same description,
 * so the response never distinguishes an unknown key from a used one
 * (THREAT_MODEL cross-cutting: no oracle).
 */
const FRONT_CHANNEL_ERROR_DESCRIPTIONS: Record<string, string> = {
  invalid_client: "the client is not registered",
  invalid_request: "the request is missing or has an invalid parameter",
  invalid_target: "the resource is not the resource this route authorizes",
  invalid_grant: "the grant is invalid, expired, or already used",
  invalid_scope: "the requested scope is not exactly the granted scope set",
  unsupported_grant_type: "the grant type is not supported",
  upstream_error:
    "the upstream authorization server could not complete the request",
  temporarily_unavailable: "the token endpoint is temporarily unavailable",
};

/** One resolved absolute-URL read a front-channel leg may render as a failure. */
interface RouteResolution {
  value: string;
  failure: Response | null;
}

function newOpaqueToken(): string {
  return randomBytes(32).toString("base64url");
}

/**
 * Builds the framework-owned per-kind OAuth handlers and the one stage-global
 * callback. They are only built when the front-channel field set is declared.
 */
function authorizeHandlerFor(
  config: NormalizedConfig,
  kind: EndpointKind,
): Handler {
  return (ctx) => handleAuthorize(config, kind, ctx);
}

function tokenHandlerFor(
  config: NormalizedConfig,
  kind: EndpointKind,
): Handler {
  return (ctx) => handleToken(config, kind, ctx);
}

/**
 * Builds the framework-owned per-kind RFC 7591 registration handler. It is only
 * called when the front-channel field set is declared, so the route is mounted
 * exactly when the facade owns the OAuth surface.
 */
function registerHandlerFor(
  config: NormalizedConfig,
  kind: EndpointKind,
): Handler {
  return (ctx) => handleRegister(config, kind, ctx);
}

function callbackHandlerFor(config: NormalizedConfig): Handler {
  return (ctx) => handleCallback(config, ctx);
}

/**
 * Terminates the client-facing front channel (DESIGN §8.1): it validates the
 * registered client and its exact redirect URI before any redirect, requires
 * S256 PKCE, records a single-use transaction, and sends the browser upstream
 * with the facade's own client, callback, PKCE verifier, fresh state, resource,
 * hints, and clamped scope set.
 */
async function handleAuthorize(
  config: NormalizedConfig,
  kind: EndpointKind,
  ctx: Context,
): Promise<Response> {
  const front = config.frontChannel;
  if (front === null) {
    throw new Error(`${ERROR_PREFIX} front channel is not configured`);
  }
  const endpoint = endpointFromRouteParams(ctx, kind);
  const resourceResolution = frontChannelRouteResource(config, ctx, endpoint);
  if (resourceResolution.failure !== null) {
    return resourceResolution.failure;
  }
  const resource = resourceResolution.value;
  const issuerResolution = frontChannelRouteIssuer(config, ctx, endpoint);
  if (issuerResolution.failure !== null) {
    return issuerResolution.failure;
  }
  const issuer = issuerResolution.value;

  // Validation order (DESIGN §8.1): client, redirect URI, response_type, S256
  // PKCE, state, resource, scope. Errors raised before the redirect URI is
  // validated render an error page and never redirect.
  const clientID = firstQueryValue(ctx.request.query, "client_id");
  if (clientID.trim() === "") {
    return facadeErrorPage(400, "invalid_request");
  }
  const client = await front.stores.client.get(hashKey(clientID));
  if (client === null) {
    return facadeErrorPage(400, "invalid_client");
  }
  // The advertising route resource is the comparison value of the bound-route
  // check: it was resolved above with frontChannelRouteResource, the same helper
  // the registration handler bound the client record with.
  if (clientBoundRouteRefused(client, resource)) {
    return facadeErrorPage(400, "invalid_client");
  }

  const redirectURI = firstQueryValue(ctx.request.query, "redirect_uri");
  if (!registeredRedirectURI(client.redirectUris, redirectURI)) {
    // Open-redirect defense: an unmatched redirect URI never redirects.
    return facadeErrorPage(400, "invalid_request");
  }
  const clientState = firstQueryValue(ctx.request.query, "state");
  if (firstQueryValue(ctx.request.query, "response_type") !== "code") {
    return facadeClientErrorRedirect(
      redirectURI,
      issuer,
      clientState,
      "invalid_request",
    );
  }
  const challenge = firstQueryValue(ctx.request.query, "code_challenge");
  if (
    firstQueryValue(ctx.request.query, "code_challenge_method") !== "S256" ||
    !validS256Challenge(challenge)
  ) {
    return facadeClientErrorRedirect(
      redirectURI,
      issuer,
      clientState,
      "invalid_request",
    );
  }
  const requestedResource = firstQueryValue(
    ctx.request.query,
    "resource",
  ).trim();
  if (
    requestedResource !== "" &&
    canonicalResourceURL(requestedResource) !== resource
  ) {
    return facadeClientErrorRedirect(
      redirectURI,
      issuer,
      clientState,
      "invalid_target",
    );
  }
  const clamped = clampRequestedScopes(
    ctx.request.query["scope"] ?? [],
    config.scopes[kind],
  );
  if (!clamped.ok) {
    return facadeClientErrorRedirect(
      redirectURI,
      issuer,
      clientState,
      "invalid_request",
    );
  }
  const scopes = clamped.value;
  const upstreamScopes = [...scopes, ...front.lifecycleScopes];

  let hints: Record<string, string> | null = null;
  if (front.providerHints !== null) {
    try {
      hints = await front.providerHints(ctx);
    } catch {
      // A provider-call failure on the authorize leg is the same gateway-class
      // 502 upstream_error page as the callback's; 400 stays the facade's own
      // client-caused vocabulary (DESIGN §8.2).
      return facadeUpstreamErrorPage();
    }
  }

  const upstreamState = newOpaqueToken();
  const codeVerifier = newPKCECodeVerifier();
  const upstreamChallenge = pkceChallengeS256(codeVerifier);
  const callbackResolution = frontChannelCallbackURL(config, ctx);
  if (callbackResolution.failure !== null) {
    return callbackResolution.failure;
  }

  const transaction: TransactionRecord = {
    stateHash: hashKey(upstreamState),
    clientIdHash: hashKey(clientID),
    clientId: clientID,
    redirectUri: redirectURI,
    codeChallenge: challenge,
    codeChallengeMethod: "S256",
    clientState,
    encryptedUpstreamCodeVerifier: codeVerifier,
    scopes: [...scopes],
    canonicalResource: resource,
    endpointKind: String(kind),
    clientNamespace: endpoint.clientNamespace,
    partnerId: endpoint.partnerId ?? "",
    agentId: endpoint.agentId ?? "",
    status: FRONT_CHANNEL_TRANSACTION_STATUS_PENDING,
    version: 0,
  };
  try {
    await front.stores.transaction.put(transaction);
  } catch (error) {
    // The store's outstanding-transaction bound is a bounded, retryable refusal
    // of this caller, not an internal failure: answering 500 would report a
    // capacity decision as a bug, and redirecting would pretend a transaction was
    // stored. Nothing is stored when this refusal is raised.
    if (error instanceof TransactionCapacityExceededError) {
      return facadeErrorPage(503, "temporarily_unavailable");
    }
    throw error;
  }

  let upstreamURL: string;
  try {
    upstreamURL = await front.provider.authorizationUrl({
      upstreamClientId: front.upstreamClientID,
      callbackUrl: callbackResolution.value,
      codeChallenge: upstreamChallenge,
      codeChallengeMethod: "S256",
      state: upstreamState,
      resource,
      scopes: upstreamScopes,
      ...(hints !== null ? { hints } : {}),
    });
  } catch {
    // A provider-call failure on the authorize leg is the same gateway-class
    // 502 upstream_error page as the callback's (DESIGN §8.2).
    return facadeUpstreamErrorPage();
  }
  return facadeUpstreamRedirect(upstreamURL);
}

/**
 * Completes the upstream leg (DESIGN §8.2). It verifies the upstream RFC 9207
 * `iss` before consuming the transaction or exchanging the code, so an absent
 * or mismatched `iss` fails closed without touching state; any provider failure
 * after that is the distinct 502 upstream_error class, never the facade's own
 * 400.
 */
async function handleCallback(
  config: NormalizedConfig,
  ctx: Context,
): Promise<Response> {
  const front = config.frontChannel;
  if (front === null) {
    throw new Error(`${ERROR_PREFIX} front channel is not configured`);
  }
  const expectedIssuer = canonicalizeIssuerURL(front.upstreamIssuer);
  if (expectedIssuer === null) {
    throw new Error(
      `${ERROR_PREFIX} front channel upstream issuer is not canonicalizable`,
    );
  }
  const claimedIssuer = canonicalizeIssuerURL(
    firstQueryValue(ctx.request.query, "iss"),
  );
  if (claimedIssuer === null || claimedIssuer !== expectedIssuer) {
    return facadeErrorPage(400, "invalid_request");
  }
  const code = firstQueryValue(ctx.request.query, "code").trim();
  const state = firstQueryValue(ctx.request.query, "state").trim();
  if (code === "" || state === "") {
    return facadeErrorPage(400, "invalid_request");
  }

  const transaction = await front.stores.transaction.consume(hashKey(state));
  if (transaction === null || transaction.status === "expired") {
    // An unminted, replayed, and expired state are one response class: the
    // transaction store burns on first consume, so they are indistinguishable
    // and stay indistinguishable on purpose (T10).
    return facadeErrorPage(400, "invalid_request");
  }

  const callbackResolution = frontChannelCallbackURL(config, ctx);
  if (callbackResolution.failure !== null) {
    return callbackResolution.failure;
  }
  let tokenSet: TokenSet;
  try {
    tokenSet = await front.provider.exchangeCode({
      code,
      upstreamClientId: front.upstreamClientID,
      callbackUrl: callbackResolution.value,
      codeVerifier: transaction.encryptedUpstreamCodeVerifier,
    });
  } catch {
    return facadeUpstreamErrorPage();
  }
  let claims: TokenClaims;
  try {
    claims = await front.provider.validateAccessToken(tokenSet.accessToken, {
      expectedIssuer: front.upstreamIssuer,
      expectedAudience: transaction.canonicalResource,
      allowedAuthorizedParties: [front.upstreamClientID],
    });
  } catch {
    return facadeUpstreamErrorPage();
  }

  const handle = newOpaqueToken();
  const familyStore = front.stores
    .routeRefreshBroker as Partial<RouteRefreshBrokerTransactionalFamilyStore>;
  if (
    typeof familyStore.createFamily !== "function" ||
    typeof familyStore.rotateFamily !== "function"
  ) {
    throw new Error(
      `${ERROR_PREFIX} route refresh broker store lacks the transactional family capability`,
    );
  }
  const broker: RouteRefreshBrokerRecord = {
    handleHash: hashKey(handle),
    issuer: front.upstreamIssuer,
    stage: "",
    canonicalResource: transaction.canonicalResource,
    clientNamespace: transaction.clientNamespace,
    endpointKind: transaction.endpointKind,
    partnerId: transaction.partnerId,
    agentId: transaction.agentId,
    clientIdHash: transaction.clientIdHash,
    subjectIdHash: hashKey(claims.subject),
    scopes: [...transaction.scopes],
    scopeFingerprint: facadeScopeFingerprint(transaction.scopes),
    encryptedUpstreamRefreshToken: tokenSet.refreshToken ?? "",
    upstreamRefreshTokenHash: hashKey(tokenSet.refreshToken ?? ""),
    upstreamClientId: front.upstreamClientID,
    status: "issued",
    version: 0,
    chainGeneration: REFRESH_CHAIN_ROOT_GENERATION,
    familyHash: hashKey(handle),
  };
  const stored = await familyStore.createFamily(broker);
  const issuedEvent = routeRefreshEventFor(
    ROUTE_REFRESH_EVENT_ISSUED,
    ctx.now(),
    stored,
  );
  issuedEvent.statusTo = "issued";
  emitRouteRefresh(front, issuedEvent);

  const facadeCode = newOpaqueToken();
  const codeRecord: AuthorizationCodeRecord = {
    codeHash: hashKey(facadeCode),
    clientIdHash: transaction.clientIdHash,
    clientId: transaction.clientId,
    redirectUri: transaction.redirectUri,
    codeChallenge: transaction.codeChallenge,
    codeChallengeMethod: transaction.codeChallengeMethod,
    scopes: [...transaction.scopes],
    canonicalResource: transaction.canonicalResource,
    endpointKind: transaction.endpointKind,
    clientNamespace: transaction.clientNamespace,
    partnerId: transaction.partnerId,
    agentId: transaction.agentId,
    routeRefreshHandleHash: broker.handleHash,
    encryptedRouteRefreshHandle: handle,
    encryptedTokenResponse: JSON.stringify(tokenSet),
    status: FRONT_CHANNEL_CODE_STATUS_ISSUED,
    version: 0,
  };
  await front.stores.authorizationCode.put(codeRecord);

  const issuerResolution = frontChannelRouteIssuer(
    config,
    ctx,
    endpointPathFromRecord(transaction),
  );
  if (issuerResolution.failure !== null) {
    return issuerResolution.failure;
  }
  const values = new Map<string, string>();
  values.set("code", facadeCode);
  values.set("iss", issuerResolution.value);
  if (transaction.clientState !== "") {
    values.set("state", transaction.clientState);
  }
  return facadeClientRedirect(transaction.redirectUri, values);
}

/**
 * Serves the token endpoint (DESIGN §8.4). It owns the authorization_code grant
 * and the brokered refresh grant; the refresh grant's mechanics live below the
 * code grant.
 */
async function handleToken(
  config: NormalizedConfig,
  kind: EndpointKind,
  ctx: Context,
): Promise<Response> {
  const front = config.frontChannel;
  if (front === null) {
    throw new Error(`${ERROR_PREFIX} front channel is not configured`);
  }
  const body = Buffer.from(ctx.request.body);
  if (body.byteLength > FRONT_CHANNEL_MAX_REQUEST_BODY_BYTES) {
    return facadeErrorPage(400, "invalid_request");
  }
  const form = parseFormQuery(body.toString("utf8"));
  if (form === null) {
    return facadeErrorPage(400, "invalid_request");
  }
  const grantType = formGet(form, "grant_type");
  if (grantType === "") {
    return facadeErrorPage(400, "invalid_request");
  }
  if (grantType === "authorization_code") {
    return await handleAuthorizationCodeGrant(config, kind, ctx, form);
  }
  if (grantType === "refresh_token") {
    return await handleRefreshTokenGrant(config, kind, ctx, form);
  }
  return facadeErrorPage(400, "unsupported_grant_type");
}

async function handleAuthorizationCodeGrant(
  config: NormalizedConfig,
  kind: EndpointKind,
  ctx: Context,
  form: Map<string, string[]>,
): Promise<Response> {
  const front = config.frontChannel;
  if (front === null) {
    throw new Error(`${ERROR_PREFIX} front channel is not configured`);
  }
  const code = formGet(form, "code").trim();
  const redirectURI = formGet(form, "redirect_uri");
  const verifier = formGet(form, "code_verifier");
  if (code === "" || redirectURI.trim() === "" || verifier.trim() === "") {
    return facadeErrorPage(400, "invalid_request");
  }
  const clientResolution = await tokenClient(config, kind, ctx, form);
  if (clientResolution.failure !== null) {
    return clientResolution.failure;
  }
  const clientID = clientResolution.value;

  const consumeResult = await front.stores.authorizationCode.consume(
    hashKey(code),
  );
  if (consumeResult === null) {
    return facadeErrorPage(400, "invalid_grant");
  }
  if (consumeResult.replayed) {
    // T2: a replayed code revokes the broker record it minted, so the refresh
    // handle from that authorization dies with the replay.
    const replayRecord = consumeResult.record;
    if (replayRecord !== null && replayRecord.routeRefreshHandleHash !== "") {
      try {
        await front.stores.routeRefreshBroker.revoke(
          replayRecord.routeRefreshHandleHash,
        );
      } catch (err) {
        if (
          !(err instanceof BrokerNotFoundError) &&
          !(err instanceof BrokerExpiredError)
        ) {
          throw err;
        }
      }
    }
    return facadeErrorPage(400, "invalid_grant");
  }
  const record = consumeResult.record;
  if (consumeResult.expired || record === null) {
    return facadeErrorPage(400, "invalid_grant");
  }

  if (
    record.clientId !== clientID ||
    record.redirectUri !== redirectURI ||
    record.endpointKind !== String(kind) ||
    record.codeChallengeMethod !== "S256"
  ) {
    return facadeErrorPage(400, "invalid_grant");
  }
  let verified: boolean;
  try {
    verified = pkceVerifyS256(verifier, record.codeChallenge);
  } catch {
    verified = false;
  }
  if (!verified) {
    return facadeErrorPage(400, "invalid_grant");
  }
  const resource = formGet(form, "resource").trim();
  if (
    resource !== "" &&
    canonicalResourceURL(resource) !== record.canonicalResource
  ) {
    return facadeErrorPage(400, "invalid_target");
  }

  let tokenSet: TokenSet;
  try {
    tokenSet = JSON.parse(record.encryptedTokenResponse) as TokenSet;
  } catch (err) {
    throw new Error(
      `${ERROR_PREFIX} facade code record does not carry a token response: ${errorMessage(err)}`,
      { cause: err },
    );
  }
  const payload: Record<string, unknown> = {
    access_token: tokenSet.accessToken,
    token_type: tokenSet.tokenType ?? "",
  };
  if (
    typeof tokenSet.expiresIn === "number" &&
    Number.isFinite(tokenSet.expiresIn) &&
    tokenSet.expiresIn !== 0
  ) {
    payload["expires_in"] = tokenSet.expiresIn;
  }
  if (tokenSet.scope !== undefined && tokenSet.scope !== "") {
    payload["scope"] = tokenSet.scope;
  }
  if (record.encryptedRouteRefreshHandle !== "") {
    payload["refresh_token"] = record.encryptedRouteRefreshHandle;
  }
  return {
    status: 200,
    headers: {
      "content-type": ["application/json; charset=utf-8"],
      "cache-control": ["no-store"],
      pragma: ["no-cache"],
    },
    cookies: [],
    body: Buffer.from(JSON.stringify(payload), "utf8"),
    isBase64: false,
  };
}

/**
 * Authenticates the public client at the token endpoint: the client id must be
 * registered, its record must claim the public auth method, and a record the
 * registration handler bound to an advertising route must be presented at that
 * same route (DESIGN §8.3, THREAT_MODEL T5). A missing client id, an unknown
 * client, and a route-mismatched client are the same invalid_client response, so
 * the response is not an oracle. The route resource is resolved before the store
 * read, so an unresolvable request host fails closed for every client rather
 * than only for a registered one.
 */
async function tokenClient(
  config: NormalizedConfig,
  kind: EndpointKind,
  ctx: Context,
  form: Map<string, string[]>,
): Promise<{ value: string; failure: Response | null }> {
  const front = config.frontChannel;
  if (front === null) {
    throw new Error(`${ERROR_PREFIX} front channel is not configured`);
  }
  const clientID = formGet(form, "client_id").trim();
  if (clientID === "") {
    return { value: "", failure: facadeErrorPage(400, "invalid_client") };
  }
  const endpoint = endpointFromRouteParams(ctx, kind);
  const resourceResolution = frontChannelRouteResource(config, ctx, endpoint);
  if (resourceResolution.failure !== null) {
    return { value: "", failure: resourceResolution.failure };
  }
  const client = await front.stores.client.get(hashKey(clientID));
  if (client === null) {
    return { value: "", failure: facadeErrorPage(400, "invalid_client") };
  }
  // Only public clients are registered through the facade; a client record
  // that claims another authentication method fails closed.
  const method = (client.tokenEndpointAuthMethod ?? "").trim();
  if (method !== "" && method !== "none") {
    return { value: "", failure: facadeErrorPage(400, "invalid_client") };
  }
  if (clientBoundRouteRefused(client, resourceResolution.value)) {
    return { value: "", failure: facadeErrorPage(400, "invalid_client") };
  }
  return { value: clientID, failure: null };
}

// ---------------------------------------------------------------------------
// Brokered refresh grant (DESIGN §8.4 mechanic 4, THREAT_MODEL T6, ruling R3)
// ---------------------------------------------------------------------------

/**
 * Brokered refresh framework defaults. Every value is a framework constant:
 * deliberately not a FacadeConfig field and not an environment variable, so no
 * adopter can widen the door and Go, TypeScript, and Python can only agree on one
 * number set. Each value is pinned by a test (the TypeScript tests are external,
 * so they pin the values at the boundaries these numbers produce rather than by
 * reading them).
 */

/**
 * Bounds the presented route handle in bytes, checked before any other work. The
 * framework mints a handle as 32 random bytes (43 base64url characters), so 512
 * is far above every legitimate handle while still bounding an unauthenticated
 * caller's payload.
 */
const FRONT_CHANNEL_MAX_REFRESH_HANDLE_BYTES = 512;

/** The handle lifetime floor of the route refresh policy, in seconds. */
export const MIN_ROUTE_REFRESH_HANDLE_TTL_SECONDS = 60;

/** The handle lifetime ceiling of the route refresh policy, in seconds: 30 days. */
export const MAX_ROUTE_REFRESH_HANDLE_TTL_SECONDS = 2_592_000;

/**
 * The lost-response replay window a policy that does not state one selects. It
 * is the pinned maximum, so a lazy client that retries a dropped rotation
 * response inside two minutes recovers without a second upstream call.
 */
export const DEFAULT_REFRESH_GRACE_WINDOW_SECONDS = 120;

/** The hard bound on the lossless replay carve-out. */
export const MAX_REFRESH_GRACE_WINDOW_SECONDS = 120;

/**
 * The smallest accepted value of the retained reuse-rate ceiling. The field no
 * longer gates a token serve; the floor and cap keep every existing
 * configuration valid.
 */
export const MIN_REFRESH_REUSE_RATE_CEILING = 9;

/** The retained reuse-rate ceiling's upper bound. */
export const MAX_REFRESH_REUSE_RATE_CEILING = 120;

/**
 * The upstream refresh-call budget a policy that does not state one selects. It
 * is the hardened upstream HTTP deadline the adapter already used, so an
 * unchanged configuration keeps exactly the bound it had.
 */
export const DEFAULT_REFRESH_BUDGET_SECONDS = 10;

/** The shortest accepted upstream refresh budget. */
export const MIN_REFRESH_BUDGET_SECONDS = 1;

/** The headroom the budget must leave inside the broker lock TTL. */
const REFRESH_BUDGET_LOCK_MARGIN_SECONDS = 3;

/**
 * The longest accepted upstream refresh budget: the reference broker lock TTL
 * (15 s) less the commit margin, so the winner can still commit its rotation
 * before the lock it holds expires.
 */
export const MAX_REFRESH_BUDGET_SECONDS =
  15 - REFRESH_BUDGET_LOCK_MARGIN_SECONDS;

/**
 * The generation of a handle the facade mints as the root of a new refresh
 * family. Every successor records the presented generation plus one, so depth
 * relative to the head is arithmetic.
 */
export const REFRESH_CHAIN_ROOT_GENERATION = 1;

/**
 * Bounds how long a caller that lost the refresh lock race waits for the winner's
 * rotation before being told to retry. It is the operational backpressure bound
 * of ruling R2 and is deliberately shorter than the broker's lock TTL
 * (DefaultRouteRefreshLockTTL, 15 s), so a waiter can never outlive the lock it
 * is waiting on and steal it. It is measured with REAL elapsed time, never the
 * framework clock, because the wait has to terminate even when the clock is
 * frozen.
 */
const REFRESH_COALESCE_WAIT_CAP_MS = 3_000;

/**
 * The shortest remaining access-token lifetime a replayed grace body may
 * report. A stored body whose access token has less than this left is never
 * replayed: the facade rotates a fresh one instead. It exists because the defect
 * this policy replaces handed a client an access token 300 ms before the
 * resource refused it, and a credential the facade issues must be accepted for
 * at least the lifetime it reports.
 */
const REFRESH_CREDENTIAL_FLOOR_MS = 5_000;

/**
 * How many stored successor links the legacy migration follows before giving up.
 * A v6.4.0-era chain can be long, and the walk only ever follows server-written
 * bodies, so the bound is a corruption guard rather than a security decision.
 */
const LEGACY_LINEAGE_WALK_LIMIT = 64;

/**
 * How often a waiter re-reads the broker record while the lock is held, and how
 * long a version-conflict retry waits before re-reading. It is the granularity of
 * the wait, not a security decision, and it only has to be small enough that a
 * completed rotation is observed well inside the wait cap; crucially it also
 * separates every retry of the loop, so a store that keeps returning a stale
 * version cannot turn the bounded wait into a tight spin.
 */
const REFRESH_COALESCE_POLL_INTERVAL_MS = 50;

/**
 * The fixed Retry-After the refresh 503 class carries. Unlike the registration
 * endpoint there is no rate-limit window to derive a delay from: the caller was
 * refused either because another caller holds the in-flight lock or because a
 * store could not answer, and both are worth exactly one second of backoff.
 */
const REFRESH_RETRY_AFTER_SECONDS = 1;

/**
 * The closed class vocabulary of the route refresh broker telemetry the facade
 * emits: broker issuance, local validation rejections, refresh lock
 * acquisition, coalesced service from a stored grace response, successful
 * refresh, reuse classification, upstream rejection attribution, and broker
 * state failures.
 */
export const ROUTE_REFRESH_EVENT_ISSUED = "issued" as const;
export const ROUTE_REFRESH_EVENT_VALIDATION_REJECTED =
  "validation_rejected" as const;
export const ROUTE_REFRESH_EVENT_LOCK_ACQUIRED = "lock_acquired" as const;
export const ROUTE_REFRESH_EVENT_GRACE_SERVED = "grace_served" as const;
export const ROUTE_REFRESH_EVENT_REFRESHED = "refreshed" as const;
export const ROUTE_REFRESH_EVENT_REUSE = "reuse" as const;
export const ROUTE_REFRESH_EVENT_UPSTREAM_REAUTH_REQUIRED =
  "upstream_reauth_required" as const;
export const ROUTE_REFRESH_EVENT_STATE_FAILURE = "state_failure" as const;

/** The reuse outcomes of a {@link ROUTE_REFRESH_EVENT_REUSE} event. */
/** Retained for telemetry compatibility; the beyond-grace serve was removed. */
export const ROUTE_REFRESH_OUTCOME_ACCESS_TOKEN_ONLY =
  "access_token_only" as const;
export const ROUTE_REFRESH_OUTCOME_REVOKED_FAMILY = "revoked_family" as const;
/** Retained for telemetry compatibility; the bounded walk was removed. */
export const ROUTE_REFRESH_OUTCOME_REVOKED_WALK = "revoked_walk" as const;
/** Retained for telemetry compatibility; the reuse budget no longer gates a serve. */
export const ROUTE_REFRESH_OUTCOME_RATE_LIMITED = "rate_limited" as const;
export const ROUTE_REFRESH_OUTCOME_BINDING_REJECTED =
  "binding_rejected" as const;
/**
 * A stale predecessor presentation served by rotating the family's live head.
 * Additive: the client receives fresh credentials and the family is not revoked.
 */
export const ROUTE_REFRESH_OUTCOME_ROTATED_FROM_HEAD =
  "rotated_from_head" as const;

/** The failure or trigger reasons of a validation or state event. */
export const ROUTE_REFRESH_REASON_HANDLE_MALFORMED =
  "handle_malformed" as const;
export const ROUTE_REFRESH_REASON_CLIENT_REJECTED = "client_rejected" as const;
export const ROUTE_REFRESH_REASON_RECORD_ABSENT = "record_absent" as const;
export const ROUTE_REFRESH_REASON_RECORD_EXPIRED = "record_expired" as const;
export const ROUTE_REFRESH_REASON_RECORD_REVOKED = "record_revoked" as const;
export const ROUTE_REFRESH_REASON_CLIENT_MISMATCH = "client_mismatch" as const;
export const ROUTE_REFRESH_REASON_RESOURCE_MISMATCH =
  "resource_mismatch" as const;
export const ROUTE_REFRESH_REASON_BINDING_REJECTED =
  "binding_rejected" as const;
export const ROUTE_REFRESH_REASON_LOCK_CONTENTION = "lock_contention" as const;
export const ROUTE_REFRESH_REASON_STORE_FAILURE = "store_failure" as const;
export const ROUTE_REFRESH_REASON_REWRITE_FAILURE = "rewrite_failure" as const;
export const ROUTE_REFRESH_REASON_FAMILY_REVOKE_UNAVAILABLE =
  "family_revoke_unavailable" as const;
export const ROUTE_REFRESH_REASON_FAMILY_REVOKE_FAILED =
  "family_revoke_failed" as const;
/** Retained for telemetry compatibility; a beyond-grace presentation reports stale_predecessor and is served. */
export const ROUTE_REFRESH_REASON_ALREADY_SERVED = "already_served" as const;
export const ROUTE_REFRESH_REASON_UPSTREAM_REJECTED =
  "upstream_rejected" as const;
export const ROUTE_REFRESH_REASON_SUCCESSOR_BODY = "successor_body" as const;
/** Retained for telemetry compatibility; no token is served beyond grace. */
export const ROUTE_REFRESH_REASON_ACCESS_TOKEN_ONLY =
  "access_token_only" as const;
export const ROUTE_REFRESH_REASON_ROTATED_REUSE = "rotated_reuse" as const;
export const ROUTE_REFRESH_REASON_LEGACY_LINEAGE =
  "legacy_lineage_unsupported" as const;
export const ROUTE_REFRESH_REASON_FAMILY_STATE_UNAVAILABLE =
  "family_state_unavailable" as const;
/**
 * A rotated-away handle presented beyond its grace window. Ordinary client
 * behaviour - a restart with a stale stored copy, a second process on one login,
 * a lost response - produces exactly this presentation, so it is served and
 * never treated as theft.
 */
export const ROUTE_REFRESH_REASON_STALE_PREDECESSOR =
  "stale_predecessor" as const;
/** A family whose live head aged out, leaving no member that can rotate. */
export const ROUTE_REFRESH_REASON_FAMILY_HEAD_ABSENT =
  "family_head_absent" as const;
/**
 * A presentation resolved by the post-timeout lineage check: the family's live
 * head had already moved past the presented record, so the head was rotated for
 * the client and the stale material was never presented again.
 */
export const ROUTE_REFRESH_REASON_LINEAGE_VERIFIED =
  "lineage_verified" as const;
/**
 * An upstream contract-terminal verdict that is still ambiguous because a
 * rotation attempt of the same record is unconfirmed inside the ambiguity
 * horizon. The family is kept and the client is told to retry.
 */
export const ROUTE_REFRESH_REASON_RECOVERY_PENDING =
  "recovery_pending" as const;
/** A family-less pre-policy record migrated in code onto a fresh family. */
export const ROUTE_REFRESH_REASON_LEGACY_LINEAGE_ADOPTED =
  "legacy_lineage_adopted" as const;

/** The store's absent-versus-expired signal; the client body stays uniform. */
export const ROUTE_REFRESH_EXPIRY_SIGNAL_ABSENT = "absent" as const;
export const ROUTE_REFRESH_EXPIRY_SIGNAL_EXPIRED = "expired" as const;

export type RouteRefreshEventClass =
  | typeof ROUTE_REFRESH_EVENT_ISSUED
  | typeof ROUTE_REFRESH_EVENT_VALIDATION_REJECTED
  | typeof ROUTE_REFRESH_EVENT_LOCK_ACQUIRED
  | typeof ROUTE_REFRESH_EVENT_GRACE_SERVED
  | typeof ROUTE_REFRESH_EVENT_REFRESHED
  | typeof ROUTE_REFRESH_EVENT_REUSE
  | typeof ROUTE_REFRESH_EVENT_UPSTREAM_REAUTH_REQUIRED
  | typeof ROUTE_REFRESH_EVENT_STATE_FAILURE;

/**
 * One schema-redacted route refresh broker telemetry event. Every identifier is
 * a hash or a route-derived value; the event never carries an authorization
 * code, an access token, an upstream refresh token, a route refresh handle, an
 * ID token, a cookie, or provider session material.
 */
export interface RouteRefreshEvent {
  class: RouteRefreshEventClass;
  reason?: string;
  outcome?: string;
  errorCode?: string;
  at: Date;
  issuer?: string;
  stage?: string;
  canonicalResource?: string;
  clientNamespace?: string;
  endpointKind?: string;
  partnerId?: string;
  agentId?: string;
  clientIdHash?: string;
  subjectIdHash?: string;
  handleHash?: string;
  familyHash?: string;
  successorHandleHash?: string;
  upstreamRefreshTokenHash?: string;
  previousUpstreamRefreshTokenHash?: string;
  scopeFingerprint?: string;
  statusFrom?: string;
  statusTo?: string;
  /** The presented record's family generation, 0 for a pre-policy record. */
  chainGeneration?: number;
  /** The classified distance from the presented handle to the head, capped at 2. */
  chainDepth?: number;
  /** `absent` or `expired` for a record-state rejection. */
  expirySignal?: string;
  /** The provider error class for upstream attribution. */
  upstreamClass?: string;
  /** How many records a family or walk revocation handled. */
  revokedRecords?: number;
}

/**
 * Receives one route refresh broker event. It runs synchronously on the request
 * path, after the state transition it describes has been decided; a throwing
 * hook is contained so telemetry can never fail a refresh.
 */
export type RouteRefreshEventHook = (event: RouteRefreshEvent) => void;

/**
 * Delivers one event to the configured hook. An absent hook is a no-op, and a
 * throwing hook is contained: telemetry must never fail a refresh.
 */
function emitRouteRefresh(
  front: FrontChannelConfig | null,
  event: RouteRefreshEvent,
): void {
  const hook = front?.events ?? null;
  if (hook === null) return;
  try {
    hook(event);
  } catch {
    // A telemetry failure is not a refresh failure.
  }
}

/** Copies the identity fields every event carries from a broker record. */
function routeRefreshEventFor(
  eventClass: RouteRefreshEventClass,
  at: Date,
  record: RouteRefreshBrokerRecord | null,
): RouteRefreshEvent {
  const event: RouteRefreshEvent = { class: eventClass, at };
  if (record === null) return event;
  event.issuer = record.issuer;
  event.stage = record.stage;
  event.canonicalResource = record.canonicalResource;
  event.clientNamespace = record.clientNamespace;
  event.endpointKind = record.endpointKind;
  event.partnerId = record.partnerId;
  event.agentId = record.agentId;
  event.clientIdHash = record.clientIdHash;
  event.subjectIdHash = record.subjectIdHash;
  event.handleHash = record.handleHash;
  event.familyHash = record.familyHash ?? "";
  event.scopeFingerprint = record.scopeFingerprint;
  event.chainGeneration = record.chainGeneration ?? 0;
  event.statusFrom = record.status;
  return event;
}

/** Reports a local validation rejection the request has no record identity for. */
function emitValidationRejected(
  front: FrontChannelConfig | null,
  ctx: Context,
  reason: string,
  errorCode: string,
): void {
  emitRouteRefresh(front, {
    class: ROUTE_REFRESH_EVENT_VALIDATION_REJECTED,
    reason,
    errorCode,
    at: ctx.now(),
  });
}

/**
 * Reports a record-state rejection, including the store's internal
 * absent-versus-expired signal. The client-facing body stays the uniform
 * `invalid_grant`.
 */
function emitRecordStateRejection(
  front: FrontChannelConfig | null,
  ctx: Context,
  record: RouteRefreshBrokerRecord | null,
  reason: string,
  expirySignal: string,
): void {
  const event = routeRefreshEventFor(
    ROUTE_REFRESH_EVENT_VALIDATION_REJECTED,
    ctx.now(),
    record,
  );
  event.reason = reason;
  event.errorCode = "invalid_grant";
  event.expirySignal = expirySignal;
  emitRouteRefresh(front, event);
}

/** Reports a store, lock, rewrite, or upstream failure that rendered 503. */
function emitStateFailure(
  front: FrontChannelConfig | null,
  ctx: Context,
  record: RouteRefreshBrokerRecord | null,
  reason: string,
  upstreamClass = "",
): void {
  const event = routeRefreshEventFor(
    ROUTE_REFRESH_EVENT_STATE_FAILURE,
    ctx.now(),
    record,
  );
  event.reason = reason;
  if (upstreamClass !== "") event.upstreamClass = upstreamClass;
  emitRouteRefresh(front, event);
}

/**
 * Serves the brokered refresh half of the token endpoint (DESIGN §8.4 mechanic
 * 4, journey step 9). The client presents the framework-minted opaque route
 * handle the code exchange returned as refresh_token; the broker record that
 * handle is keyed by is the only place upstream refresh material lives, and
 * neither that material nor an upstream id_token can reach the client.
 *
 * Validation order is ruling R1: cheap local checks first, and neither the lock
 * nor the upstream call happens until the request is known valid. Concurrency is
 * ruling R2: exactly one upstream refresh call per rotation however many callers
 * present the same handle, a bounded wait for a caller that loses the lock race,
 * and a thirty-second grace window in which the rotated (previous) handle
 * replays the successor tokens byte-for-byte. Ruling R4 binds the request's scope
 * and resource, and a handle is additionally bound to the route it was minted for
 * (DESIGN §7: the broker record binds resource, so a handle is a route handle).
 */
async function handleRefreshTokenGrant(
  config: NormalizedConfig,
  kind: EndpointKind,
  ctx: Context,
  form: Map<string, string[]>,
): Promise<Response> {
  const front = config.frontChannel;
  if (front === null) {
    throw new Error(`${ERROR_PREFIX} front channel is not configured`);
  }
  // R1.1: bound the handle before anything else is read. The bound applies to
  // the presented bytes, so an oversized value costs the facade one comparison.
  const handle = formGet(form, "refresh_token");
  if (
    handle.trim() === "" ||
    Buffer.byteLength(handle, "utf8") > FRONT_CHANNEL_MAX_REFRESH_HANDLE_BYTES
  ) {
    emitValidationRejected(
      front,
      ctx,
      ROUTE_REFRESH_REASON_HANDLE_MALFORMED,
      "invalid_request",
    );
    return facadeErrorPage(400, "invalid_request");
  }
  // R1.2: identify the registered client through the existing token-client
  // check, which already performs the R1.1 client_id requirement (a missing or
  // empty client_id is its own first refusal), the DCR bound-route enforcement,
  // and the public-auth-method check. Its failure is returned verbatim.
  const clientResolution = await tokenClient(config, kind, ctx, form);
  if (clientResolution.failure !== null) {
    emitValidationRejected(
      front,
      ctx,
      ROUTE_REFRESH_REASON_CLIENT_REJECTED,
      "invalid_client",
    );
    return clientResolution.failure;
  }
  const clientID = clientResolution.value;
  // R1.5 (ruling R4): the bound resource a handle may be redeemed for is the
  // advertising route resource of the request being served — the same
  // derivation the record was bound with at authorize — so a handle minted for
  // one route cannot be redeemed at another. The parameter check of ruling R4
  // alone is not enough, because a request that omits `resource` is served as if
  // it asked for the bound resource; comparing the served route closes that.
  const endpoint = endpointFromRouteParams(ctx, kind);
  const routeResolution = frontChannelRouteResource(config, ctx, endpoint);
  if (routeResolution.failure !== null) {
    return routeResolution.failure;
  }
  const routeResource = routeResolution.value;
  // R2: the coalesce wait budget is measured with REAL elapsed time (Date.now),
  // never the framework clock, because the wait has to terminate even when the
  // framework clock is frozen or moved by a caller: it is an operational
  // backpressure bound, not a security decision. Grace, record lifetime, and
  // rotation timestamps all use the injected framework clock (ctx.now()), which
  // is what makes them deterministic and testable.
  const start = Date.now();
  for (;;) {
    const resolved = await resolveRefreshRecord(
      config,
      ctx,
      form,
      clientID,
      handle,
      routeResource,
    );
    if (resolved.response !== null) {
      return resolved.response;
    }
    let presented = resolved.record;
    if (presented === null) {
      throw new Error(`${ERROR_PREFIX} refresh record resolution is empty`);
    }
    // A record minted before the family policy carries no family identity. It is
    // migrated in code rather than refused: the client that holds it has a live
    // upstream grant, and demanding a manual re-login would be a break, not a
    // migration.
    if ((presented.familyHash ?? "") === "") {
      const adoption = await adoptLegacyLineage(config, ctx, presented);
      if (adoption.response !== null) {
        return adoption.response;
      }
      if (adoption.record === null) {
        if (Date.now() - start >= REFRESH_COALESCE_WAIT_CAP_MS) {
          return facadeTemporarilyUnavailablePage();
        }
        await sleep(REFRESH_COALESCE_POLL_INTERVAL_MS);
        continue;
      }
      presented = adoption.record;
    }
    // A presented record that carries a grace deadline was rotated away. The
    // live grace replay was already served inside resolveRefreshRecord, so this
    // is a stale predecessor: rotate the family's head, not the predecessor, so
    // the upstream is never presented material that has already been rotated.
    let stale = presented.graceExpiresAt !== undefined;
    let lineageVerified = false;
    let target = presented;
    // R2 post-timeout lineage-verify. A record that carries an unconfirmed
    // rotation attempt may already have had its upstream material consumed by the
    // attempt whose response never arrived. Before presenting anything, verify the
    // family's lineage: if the live head has moved on, the successor already
    // exists and the stale material is never presented again — the head is rotated
    // for the client instead.
    if (!stale && presented.rotationUnconfirmedAt !== undefined) {
      const head = await refreshFamilyHead(config, ctx, presented);
      if (head.response !== null) {
        return head.response;
      }
      if (head.record === null) {
        throw new Error(
          `${ERROR_PREFIX} refresh family head resolution is empty`,
        );
      }
      if (head.record.handleHash !== presented.handleHash) {
        target = head.record;
        stale = true;
        lineageVerified = true;
      }
    }
    if (stale && !lineageVerified) {
      const head = await refreshFamilyHead(config, ctx, presented);
      if (head.response !== null) {
        return head.response;
      }
      if (head.record === null) {
        throw new Error(
          `${ERROR_PREFIX} refresh family head resolution is empty`,
        );
      }
      target = head.record;
    }
    let locked: RouteRefreshBrokerRecord;
    try {
      locked = await front.stores.routeRefreshBroker.acquireLock(
        target.handleHash,
        newOpaqueToken(),
        target.version,
      );
    } catch (err) {
      const outcome = refreshLockFailure(err, Date.now() - start);
      if (outcome.response !== null) {
        return outcome.response;
      }
      if (outcome.wait) {
        await sleep(REFRESH_COALESCE_POLL_INTERVAL_MS);
      }
      continue;
    }
    const lockEvent = routeRefreshEventFor(
      ROUTE_REFRESH_EVENT_LOCK_ACQUIRED,
      ctx.now(),
      target,
    );
    lockEvent.statusTo = "refreshing";
    emitRouteRefresh(front, lockEvent);
    if (stale) {
      return await rotateStalePredecessor(
        config,
        ctx,
        presented,
        locked,
        lineageVerified,
      );
    }
    return await rotateRefreshGrant(config, ctx, target, locked);
  }
}

/**
 * Classifies a failed lock acquisition (ruling R2's lock section) and returns the
 * response that ends the request, or null to retry — waiting one poll interval
 * first when the returned bool is true. A held lock and a stale version are both
 * retried until the coalesce cap, because the record may already carry the
 * winner's completed rotation by the next read; both wait the poll interval
 * before re-reading, so the retry is a bounded, yielding wait rather than a spin.
 * A revoked or missing record is the same invalid_grant every unusable handle
 * gets; and any other store failure is the retryable class, because a store that
 * cannot answer the lock must not become an unlimited refresh path.
 */
function refreshLockFailure(
  err: unknown,
  elapsedMs: number,
): { response: Response | null; wait: boolean } {
  const capped = elapsedMs >= REFRESH_COALESCE_WAIT_CAP_MS;
  if (err instanceof BrokerLockedError) {
    return capped
      ? { response: facadeTemporarilyUnavailablePage(), wait: false }
      : { response: null, wait: true };
  }
  if (err instanceof BrokerVersionConflictError) {
    return capped
      ? { response: facadeTemporarilyUnavailablePage(), wait: false }
      : { response: null, wait: true };
  }
  if (
    err instanceof BrokerRevokedError ||
    err instanceof BrokerNotFoundError ||
    err instanceof BrokerExpiredError ||
    err instanceof BrokerLegacyLineageUnsupportedError
  ) {
    return { response: facadeErrorPage(400, "invalid_grant"), wait: false };
  }
  return { response: facadeTemporarilyUnavailablePage(), wait: false };
}

/** The outcome of applying validation steps 3 to 6 of ruling R1 to a handle. */
interface RefreshRecordResolution {
  /** The record whose lock may be acquired, when the request may proceed. */
  record: RouteRefreshBrokerRecord | null;
  /** The response that ends the request here, when it may not. */
  response: Response | null;
}

/**
 * Applies validation steps 3 to 6 of ruling R1 to the presented handle and
 * returns the record whose lock may be acquired. A non-null response ends the
 * request here, without a lock and without an upstream call.
 */
async function resolveRefreshRecord(
  config: NormalizedConfig,
  ctx: Context,
  form: Map<string, string[]>,
  clientID: string,
  handle: string,
  routeResource: string,
): Promise<RefreshRecordResolution> {
  const front = config.frontChannel;
  if (front === null) {
    throw new Error(`${ERROR_PREFIX} front channel is not configured`);
  }
  // R1.3: read the record the handle is keyed by. A missing record, a record
  // whose local lifetime policy elapsed, a revoked record, a record bound to
  // another client, and a record bound to another route ALL render the SAME
  // invalid_grant body, so the response is never an oracle for which of the
  // five failed — in particular, a handle redeemed at the wrong route is
  // indistinguishable from a handle that does not exist, which is what keeps
  // the route binding from becoming a handle-existence oracle. The store's
  // expired and absent signals remain distinguishable only in telemetry. A
  // store that cannot answer is the retryable class.
  let record: RouteRefreshBrokerRecord | null;
  try {
    record = await front.stores.routeRefreshBroker.get(hashKey(handle));
  } catch (err) {
    if (err instanceof BrokerExpiredError) {
      emitRecordStateRejection(
        front,
        ctx,
        null,
        ROUTE_REFRESH_REASON_RECORD_EXPIRED,
        ROUTE_REFRESH_EXPIRY_SIGNAL_EXPIRED,
      );
      return { record: null, response: facadeErrorPage(400, "invalid_grant") };
    }
    if (err instanceof BrokerRevokedError) {
      emitRecordStateRejection(
        front,
        ctx,
        null,
        ROUTE_REFRESH_REASON_RECORD_REVOKED,
        "",
      );
      return { record: null, response: facadeErrorPage(400, "invalid_grant") };
    }
    if (err instanceof BrokerLegacyLineageUnsupportedError) {
      emitRecordStateRejection(
        front,
        ctx,
        null,
        ROUTE_REFRESH_REASON_LEGACY_LINEAGE,
        "",
      );
      return { record: null, response: facadeErrorPage(400, "invalid_grant") };
    }
    if (
      err instanceof BrokerFamilyStateUnavailableError ||
      err instanceof BrokerFamilyMismatchError
    ) {
      emitStateFailure(
        front,
        ctx,
        null,
        ROUTE_REFRESH_REASON_FAMILY_STATE_UNAVAILABLE,
      );
      return { record: null, response: facadeTemporarilyUnavailablePage() };
    }
    emitStateFailure(front, ctx, null, ROUTE_REFRESH_REASON_STORE_FAILURE);
    return { record: null, response: facadeTemporarilyUnavailablePage() };
  }
  if (record === null) {
    emitRecordStateRejection(
      front,
      ctx,
      null,
      ROUTE_REFRESH_REASON_RECORD_ABSENT,
      ROUTE_REFRESH_EXPIRY_SIGNAL_ABSENT,
    );
    return { record: null, response: facadeErrorPage(400, "invalid_grant") };
  }
  if (record.clientIdHash !== hashKey(clientID)) {
    emitRecordStateRejection(
      front,
      ctx,
      record,
      ROUTE_REFRESH_REASON_CLIENT_MISMATCH,
      "",
    );
    return { record: null, response: facadeErrorPage(400, "invalid_grant") };
  }
  if (record.canonicalResource !== routeResource) {
    emitRecordStateRejection(
      front,
      ctx,
      record,
      ROUTE_REFRESH_REASON_RESOURCE_MISMATCH,
      "",
    );
    return { record: null, response: facadeErrorPage(400, "invalid_grant") };
  }
  if (record.status === "revoked") {
    emitRecordStateRejection(
      front,
      ctx,
      record,
      ROUTE_REFRESH_REASON_RECORD_REVOKED,
      "",
    );
    return { record: null, response: facadeErrorPage(400, "invalid_grant") };
  }
  // A family-less record predates the family policy. It is not refused: the
  // caller migrates it in code so a client that upgraded keeps working with no
  // manual data operation. A family-marked record with a generation below the
  // root is corrupt and fails closed before the lock and any upstream call.
  if (
    (record.familyHash ?? "") !== "" &&
    (record.chainGeneration ?? 0) < REFRESH_CHAIN_ROOT_GENERATION
  ) {
    emitRecordStateRejection(
      front,
      ctx,
      record,
      ROUTE_REFRESH_REASON_FAMILY_STATE_UNAVAILABLE,
      "",
    );
    return { record: null, response: facadeErrorPage(400, "invalid_grant") };
  }
  // R1.4 reuse: a record that carries a grace deadline was rotated away. A live
  // window is served below; a closed one, or a stored body that is no longer
  // replayable, is returned to the caller as a stale predecessor and served by
  // rotating the family's live head.
  // R1.5 (ruling R4): scope and resource are validated on EVERY refresh
  // request, including one that will be answered from the grace window, so a
  // request that asks for something other than what the record grants is
  // refused rather than silently served.
  const bindingFailure = refreshRequestBindingFailure(form, record);
  if (bindingFailure.response !== null) {
    emitValidationRejected(
      front,
      ctx,
      ROUTE_REFRESH_REASON_BINDING_REJECTED,
      bindingFailure.errorCode,
    );
    return { record: null, response: bindingFailure.response };
  }
  // R1.6 grace: the rotation completed inside the window, so the successor
  // response is replayed. The body carries the same access token and handle;
  // only expires_in is recomputed to the lifetime the credential has left.
  const grace = refreshGraceResponse(
    record,
    ctx.now(),
    front.policy.graceWindowSeconds,
  );
  if (grace.served) {
    const event = routeRefreshEventFor(
      ROUTE_REFRESH_EVENT_GRACE_SERVED,
      ctx.now(),
      record,
    );
    event.reason = ROUTE_REFRESH_REASON_SUCCESSOR_BODY;
    emitRouteRefresh(front, event);
    return { record: null, response: grace.response };
  }
  return { record, response: null };
}

/**
 * Applies ruling R4 to one refresh request: a present resource member must
 * canonicalize to the bound resource and a present scope member must fingerprint
 * to exactly the granted scope set. Presence — not emptiness — is what triggers a
 * check, so an absent member takes the recorded value (allowed), while a present
 * but empty scope is the empty set and is therefore refused like any other
 * non-exact set. A requesting-wider-or-subset mode is deliberately not built.
 */
function refreshRequestBindingFailure(
  form: Map<string, string[]>,
  record: RouteRefreshBrokerRecord,
): { response: Response | null; errorCode: string } {
  const resource = formPresentValue(form, "resource");
  if (resource.present) {
    if (canonicalResourceURL(resource.value) !== record.canonicalResource) {
      return {
        response: facadeErrorPage(400, "invalid_target"),
        errorCode: "invalid_target",
      };
    }
  }
  const scope = formPresentValue(form, "scope");
  if (scope.present) {
    if (
      facadeScopeFingerprint(facadeRequestedScopes(scope.value)) !==
      record.scopeFingerprint
    ) {
      return {
        response: facadeErrorPage(400, "invalid_scope"),
        errorCode: "invalid_scope",
      };
    }
  }
  return { response: null, errorCode: "" };
}

/**
 * Splits a scope member into the token set R4 fingerprints. `scope` is read the
 * way Go's `strings.Fields` reads it: whitespace runs separate tokens and empty
 * tokens are dropped, so an empty member is the empty set.
 */
function facadeRequestedScopes(raw: string): string[] {
  return raw.split(/\s+/u).filter((value) => value !== "");
}

/**
 * Reports whether the form carries the member at all, and returns its first
 * value. A form Map cannot distinguish an absent member from a present empty one
 * through a plain get, and ruling R4 needs exactly that distinction.
 */
function formPresentValue(
  form: Map<string, string[]>,
  name: string,
): { value: string; present: boolean } {
  const values = form.get(name);
  if (values === undefined || values.length === 0) {
    return { value: "", present: false };
  }
  return { value: values[0] ?? "", present: true };
}

/**
 * Renders the stored successor response when the rotation is still inside its
 * grace window (ruling R1.6). The body carries the same access token and the
 * same successor handle the winning caller received, so a lost response
 * recovers without a second upstream call. Only `expires_in` is recomputed,
 * because a replayed credential must be accepted by the resource for at least
 * the lifetime the response states; a stored body whose access token has less
 * than the credential floor left is not replayed at all, and the caller rotates
 * a fresh one instead.
 */
function refreshGraceResponse(
  record: RouteRefreshBrokerRecord,
  now: Date,
  graceWindowSeconds: number,
): { response: Response | null; served: boolean } {
  const graceExpiresAt = record.graceExpiresAt;
  if (
    graceExpiresAt === undefined ||
    !(now.getTime() < graceExpiresAt.getTime())
  ) {
    return { response: null, served: false };
  }
  const stored = record.encryptedGraceRefreshResponse ?? "";
  if (stored === "") {
    return { response: facadeTemporarilyUnavailablePage(), served: true };
  }
  const body = Buffer.from(stored, "utf8");
  const expiresAt =
    record.graceAccessTokenExpiresAt ??
    new Date(
      graceExpiresAt.getTime() -
        graceWindowSeconds * 1000 +
        storedAccessTokenLifetimeSeconds(body) * 1000,
    );
  const remainingMS = expiresAt.getTime() - now.getTime();
  if (remainingMS < REFRESH_CREDENTIAL_FLOOR_MS) {
    return { response: null, served: false };
  }
  const replayed = replayTokenBody(body, remainingMS);
  if (replayed === null) {
    return { response: null, served: false };
  }
  return { response: refreshTokenPage(replayed), served: true };
}

/** The access-token lifetime a stored successor body states, or zero. */
function storedAccessTokenLifetimeSeconds(body: Buffer): number {
  try {
    const parsed = JSON.parse(body.toString("utf8")) as {
      expires_in?: unknown;
    };
    const value = parsed.expires_in;
    if (typeof value === "number" && Number.isFinite(value) && value > 0) {
      return value;
    }
  } catch {
    return 0;
  }
  return 0;
}

/**
 * Rewrites a stored successor body's `expires_in` to what the credential has
 * left, so a replay never advertises a lifetime the access token does not have.
 * The access token, its type, the scope, and the successor handle are unchanged.
 */
function replayTokenBody(body: Buffer, remainingMS: number): Buffer | null {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(body.toString("utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
  parsed["expires_in"] = Math.max(1, Math.floor(remainingMS / 1000));
  return Buffer.from(JSON.stringify(parsed), "utf8");
}

/**
 * Performs one persisted rotation. The lock is held on the presented live head
 * when this is called; nothing is minted unless every write landed.
 */
async function performRefreshRotation(
  config: NormalizedConfig,
  ctx: Context,
  presented: RouteRefreshBrokerRecord,
  locked: RouteRefreshBrokerRecord,
): Promise<{ rotation: PersistedRotation | null; response: Response | null }> {
  const front = config.frontChannel;
  if (front === null) {
    throw new Error(`${ERROR_PREFIX} front channel is not configured`);
  }
  // The rotation intent is persisted before any upstream material is presented,
  // so a process that loses the answer leaves evidence a later attempt can verify
  // lineage against. A failed write releases the lock and answers transiently
  // without calling the upstream.
  const attempted = await takeRotationIntent(front, ctx, presented, locked);
  if (attempted.response !== null) {
    return { rotation: null, response: attempted.response };
  }
  locked = attempted.record ?? locked;
  // The ONE upstream refresh call of this rotation is made under the lock, with
  // the client that owns the recorded material, bounded by the encoded budget.
  let upstream: TokenSet;
  try {
    upstream = await refreshUpstream(front, locked);
  } catch (err) {
    return {
      rotation: null,
      response: await failedRefreshGrant(config, ctx, presented, locked, err),
    };
  }
  const handle = newOpaqueToken();
  const successor = successorBrokerRecord(presented, handle, upstream);
  // The successor response body is the token response the client receives and
  // the body the grace path replays. It carries the upstream access token
  // byte-for-byte and the framework's own handle, and never an id_token or any
  // upstream refresh material.
  const body = Buffer.from(
    JSON.stringify(successorTokenPayload(upstream, handle)),
    "utf8",
  );
  const familyStore = front.stores
    .routeRefreshBroker as Partial<RouteRefreshBrokerTransactionalFamilyStore>;
  if (typeof familyStore.rotateFamily !== "function") {
    throw new Error(
      `${ERROR_PREFIX} route refresh broker store lacks the transactional family capability`,
    );
  }
  const rotation: PersistedRotation = {
    body,
    successor,
    graceExpiresAt: new Date(
      ctx.now().getTime() + front.policy.graceWindowSeconds * 1000,
    ),
    accessExpiresAt: new Date(
      ctx.now().getTime() + accessTokenLifetimeMilliseconds(upstream),
    ),
  };
  // One atomic transaction creates the successor and updates the presented
  // record's grace response/status. There is deliberately no separate successor
  // put followed by a predecessor compare-and-swap: a crash between the two
  // would leave a minted successor nothing can revoke.
  try {
    await familyStore.rotateFamily({
      presentedHandleHash: locked.handleHash,
      lockOwner: locked.refreshLockOwner ?? "",
      expectedVersion: locked.version,
      successor,
      graceRefreshResponse: body.toString("utf8"),
      graceExpiresAt: rotation.graceExpiresAt,
      graceAccessTokenExpiresAt: rotation.accessExpiresAt,
    });
  } catch (err) {
    if (err instanceof BrokerRevokedError) {
      const event = routeRefreshEventFor(
        ROUTE_REFRESH_EVENT_REUSE,
        ctx.now(),
        presented,
      );
      event.reason = ROUTE_REFRESH_REASON_RECORD_REVOKED;
      event.errorCode = "invalid_grant";
      event.statusTo = "revoked";
      emitRouteRefresh(front, event);
      return {
        rotation: null,
        response: facadeErrorPage(400, "invalid_grant"),
      };
    }
    if (err instanceof BrokerLegacyLineageUnsupportedError) {
      emitStateFailure(
        front,
        ctx,
        presented,
        ROUTE_REFRESH_REASON_LEGACY_LINEAGE,
      );
      return {
        rotation: null,
        response: facadeErrorPage(400, "invalid_grant"),
      };
    }
    if (
      err instanceof BrokerFamilyStateUnavailableError ||
      err instanceof BrokerFamilyMismatchError
    ) {
      await releaseRefreshLock(front, presented, locked);
      emitStateFailure(
        front,
        ctx,
        presented,
        ROUTE_REFRESH_REASON_FAMILY_STATE_UNAVAILABLE,
      );
      return { rotation: null, response: facadeTemporarilyUnavailablePage() };
    }
    await releaseRefreshLock(front, presented, locked);
    emitStateFailure(
      front,
      ctx,
      presented,
      ROUTE_REFRESH_REASON_REWRITE_FAILURE,
    );
    return { rotation: null, response: facadeTemporarilyUnavailablePage() };
  }
  const event = routeRefreshEventFor(
    ROUTE_REFRESH_EVENT_REFRESHED,
    ctx.now(),
    presented,
  );
  event.statusFrom = "refreshing";
  event.statusTo = "active";
  event.successorHandleHash = successor.handleHash;
  event.familyHash = successor.familyHash ?? "";
  event.chainGeneration = successor.chainGeneration ?? 0;
  event.previousUpstreamRefreshTokenHash = presented.upstreamRefreshTokenHash;
  event.upstreamRefreshTokenHash = successor.upstreamRefreshTokenHash;
  emitRouteRefresh(front, event);
  return { rotation, response: null };
}

/** One persisted rotation: the body, the successor, and the deadlines it set. */
interface PersistedRotation {
  body: Buffer;
  successor: RouteRefreshBrokerRecord;
  graceExpiresAt: Date;
  accessExpiresAt: Date;
}

/** The lifetime a token set states, in milliseconds; unknown is zero. */
function accessTokenLifetimeMilliseconds(tokenSet: TokenSet): number {
  const expiresIn = tokenSet.expiresIn ?? 0;
  if (!Number.isFinite(expiresIn) || expiresIn <= 0) {
    return 0;
  }
  return expiresIn * 1000;
}

/** Serves the live head's rotation to the caller (the ordinary path). */
async function rotateRefreshGrant(
  config: NormalizedConfig,
  ctx: Context,
  presented: RouteRefreshBrokerRecord,
  locked: RouteRefreshBrokerRecord,
): Promise<Response> {
  const result = await performRefreshRotation(config, ctx, presented, locked);
  if (result.response !== null) {
    return result.response;
  }
  if (result.rotation === null) {
    throw new Error(`${ERROR_PREFIX} refresh rotation is empty`);
  }
  return refreshTokenPage(result.rotation.body);
}

/**
 * Serves a rotated-away handle whose grace window has closed. It rotates the
 * family's live head - never the predecessor, whose recorded material the
 * upstream has already rotated - and hands the client fresh credentials. The
 * presented record is re-armed with the new body and a fresh grace window (best
 * effort), so a retry storm inside one window is served from the stored body
 * instead of buying another upstream rotation; the family is never revoked.
 */
async function rotateStalePredecessor(
  config: NormalizedConfig,
  ctx: Context,
  presented: RouteRefreshBrokerRecord,
  locked: RouteRefreshBrokerRecord,
  lineageVerified = false,
): Promise<Response> {
  const front = config.frontChannel;
  if (front === null) {
    throw new Error(`${ERROR_PREFIX} front channel is not configured`);
  }
  const result = await performRefreshRotation(config, ctx, locked, locked);
  if (result.response !== null) {
    return result.response;
  }
  if (result.rotation === null) {
    throw new Error(`${ERROR_PREFIX} refresh rotation is empty`);
  }
  await rearmStalePredecessor(front, presented, result.rotation);
  const event = routeRefreshEventFor(
    ROUTE_REFRESH_EVENT_REUSE,
    ctx.now(),
    presented,
  );
  event.reason = lineageVerified
    ? ROUTE_REFRESH_REASON_LINEAGE_VERIFIED
    : ROUTE_REFRESH_REASON_STALE_PREDECESSOR;
  event.outcome = ROUTE_REFRESH_OUTCOME_ROTATED_FROM_HEAD;
  event.successorHandleHash = result.rotation.successor.handleHash;
  event.familyHash = result.rotation.successor.familyHash ?? "";
  event.statusTo = "active";
  emitRouteRefresh(front, event);
  return refreshTokenPage(result.rotation.body);
}

/**
 * Stores the rotation's body and deadlines on the presented predecessor so a
 * repeat presentation inside the grace window replays it. Best effort: a failed
 * compare-and-swap only means the next presentation rotates again.
 */
async function rearmStalePredecessor(
  front: FrontChannelConfig,
  presented: RouteRefreshBrokerRecord,
  rotation: PersistedRotation,
): Promise<void> {
  const current = await front.stores.routeRefreshBroker.get(
    presented.handleHash,
  );
  if (current === null) {
    return;
  }
  const updated: RouteRefreshBrokerRecord = {
    ...structuredClone(current),
    encryptedGraceRefreshResponse: rotation.body.toString("utf8"),
    graceExpiresAt: rotation.graceExpiresAt,
    graceAccessTokenExpiresAt: rotation.accessExpiresAt,
  };
  try {
    await front.stores.routeRefreshBroker.compareAndSwap(
      updated,
      current.version,
    );
  } catch {
    return;
  }
}

/**
 * Resolves the live head of the family a rotated-away handle belongs to: the
 * highest-generation member with no grace deadline, and therefore the only one
 * whose recorded upstream material is current. A family with no live head cannot
 * rotate, so the handle is terminal.
 */
async function refreshFamilyHead(
  config: NormalizedConfig,
  ctx: Context,
  presented: RouteRefreshBrokerRecord,
): Promise<{
  record: RouteRefreshBrokerRecord | null;
  response: Response | null;
}> {
  const front = config.frontChannel;
  if (front === null) {
    throw new Error(`${ERROR_PREFIX} front channel is not configured`);
  }
  const store = front.stores
    .routeRefreshBroker as Partial<RouteRefreshBrokerTransactionalFamilyStore>;
  if (typeof store.listFamily !== "function") {
    emitStateFailure(
      front,
      ctx,
      presented,
      ROUTE_REFRESH_REASON_FAMILY_STATE_UNAVAILABLE,
    );
    return { record: null, response: facadeTemporarilyUnavailablePage() };
  }
  let members: RouteRefreshBrokerRecord[];
  try {
    members = await store.listFamily(presented.familyHash ?? "");
  } catch {
    emitStateFailure(
      front,
      ctx,
      presented,
      ROUTE_REFRESH_REASON_FAMILY_STATE_UNAVAILABLE,
    );
    return { record: null, response: facadeTemporarilyUnavailablePage() };
  }
  const head = liveFamilyHead(members);
  if (head === null) {
    const event = routeRefreshEventFor(
      ROUTE_REFRESH_EVENT_REUSE,
      ctx.now(),
      presented,
    );
    event.reason = ROUTE_REFRESH_REASON_FAMILY_HEAD_ABSENT;
    event.errorCode = "invalid_grant";
    emitRouteRefresh(front, event);
    return { record: null, response: facadeErrorPage(400, "invalid_grant") };
  }
  return { record: head, response: null };
}

/**
 * Selects the record whose upstream material is current: the highest-generation
 * member that is neither revoked nor rotated away. Ties are broken by handle hash
 * so every caller resolves the same head.
 */
function liveFamilyHead(
  records: RouteRefreshBrokerRecord[],
): RouteRefreshBrokerRecord | null {
  let head: RouteRefreshBrokerRecord | null = null;
  for (const candidate of records) {
    if (candidate.status === "revoked") continue;
    if (candidate.graceExpiresAt !== undefined) continue;
    if ((candidate.chainGeneration ?? 0) < REFRESH_CHAIN_ROOT_GENERATION)
      continue;
    if (
      head === null ||
      (candidate.chainGeneration ?? 0) > (head.chainGeneration ?? 0) ||
      ((candidate.chainGeneration ?? 0) === (head.chainGeneration ?? 0) &&
        candidate.handleHash > head.handleHash)
    ) {
      head = candidate;
    }
  }
  return head;
}

/** What one upstream invalid_grant is evidence about, from the store's view. */
type TerminalRefreshEvidence = "unverified" | "superseded" | "live_head";

/**
 * Renders the one upstream verdict class that may be family-terminal, and only on
 * corroborated evidence: the verdict is about the family's current live head and
 * no rotation attempt of that record is unconfirmed inside the facade's ambiguity
 * horizon. Every other shape stays transient — an unconfirmed attempt (a timeout,
 * a lost response, the 16:00Z class), a verdict about superseded material, or a
 * family the facade cannot read. Latency, a lost response, an informed serve-off
 * state, and client naivety must never kill a family (contract R1/R5/R7).
 */
async function failedTerminalRefreshGrant(
  config: NormalizedConfig,
  ctx: Context,
  presented: RouteRefreshBrokerRecord,
  locked: RouteRefreshBrokerRecord,
): Promise<Response> {
  const front = config.frontChannel;
  if (front === null) {
    throw new Error(`${ERROR_PREFIX} front channel is not configured`);
  }
  const errorClass: ProviderErrorClass = "invalid_grant";
  if (refreshVerdictAmbiguous(front, presented, ctx.now())) {
    await releaseRefreshLock(front, presented, locked);
    const event = routeRefreshEventFor(
      ROUTE_REFRESH_EVENT_STATE_FAILURE,
      ctx.now(),
      presented,
    );
    event.reason = ROUTE_REFRESH_REASON_RECOVERY_PENDING;
    event.upstreamClass = errorClass;
    event.errorCode = "temporarily_unavailable";
    emitRouteRefresh(front, event);
    return facadeTemporarilyUnavailablePage();
  }
  const evidence = await terminalRefreshEvidence(front, presented);
  if (evidence === "superseded") {
    if (presented.status === "revoked") {
      // Already tombstoned: every presentation is the same terminal answer and no
      // second revocation is emitted.
      return facadeErrorPage(400, "invalid_grant");
    }
    await releaseRefreshLock(front, presented, locked);
    const event = routeRefreshEventFor(
      ROUTE_REFRESH_EVENT_STATE_FAILURE,
      ctx.now(),
      presented,
    );
    event.reason = ROUTE_REFRESH_REASON_LINEAGE_VERIFIED;
    event.upstreamClass = errorClass;
    event.errorCode = "temporarily_unavailable";
    emitRouteRefresh(front, event);
    return facadeTemporarilyUnavailablePage();
  }
  if (evidence === "unverified") {
    await releaseRefreshLock(front, presented, locked);
    emitStateFailure(
      front,
      ctx,
      presented,
      ROUTE_REFRESH_REASON_FAMILY_STATE_UNAVAILABLE,
      errorClass,
    );
    return facadeTemporarilyUnavailablePage();
  }
  if (!(await revokeFamilyForRecord(front, presented))) {
    // The grant is dead upstream but could not be revoked here, so the client is
    // not told the handle is invalid while it is still live.
    emitStateFailure(
      front,
      ctx,
      presented,
      ROUTE_REFRESH_REASON_STORE_FAILURE,
      errorClass,
    );
    return facadeTemporarilyUnavailablePage();
  }
  const event = routeRefreshEventFor(
    ROUTE_REFRESH_EVENT_UPSTREAM_REAUTH_REQUIRED,
    ctx.now(),
    presented,
  );
  event.reason = ROUTE_REFRESH_REASON_UPSTREAM_REJECTED;
  event.upstreamClass = errorClass;
  event.errorCode = "invalid_grant";
  event.statusTo = "revoked";
  emitRouteRefresh(front, event);
  return facadeErrorPage(400, "invalid_grant");
}

/**
 * Reports whether the record carries an unconfirmed rotation attempt still inside
 * the facade's ambiguity horizon. The horizon is the configured grace window: the
 * facade's own recovery-attempt window, in which the upstream's walk can still
 * serve replaced material and an invalid_grant cannot be told apart from a lost
 * response. The marker's earliest instant is never moved forward, so retries
 * cannot extend the horizon.
 */
function refreshVerdictAmbiguous(
  front: FrontChannelConfig,
  record: RouteRefreshBrokerRecord,
  now: Date,
): boolean {
  const marker = record.rotationUnconfirmedAt;
  if (marker === undefined) {
    return false;
  }
  return (
    now.getTime() <= marker.getTime() + front.policy.graceWindowSeconds * 1000
  );
}

/**
 * Classifies what an upstream verdict about the presented material is evidence
 * of, from the family's live head. A family-less record cannot be family-revoked;
 * it is treated as its own live head so the caller's revocation fails closed on
 * the legacy path instead of revoking something.
 */
async function terminalRefreshEvidence(
  front: FrontChannelConfig,
  presented: RouteRefreshBrokerRecord,
): Promise<TerminalRefreshEvidence> {
  if ((presented.familyHash ?? "") === "") {
    return "live_head";
  }
  const familyStore = front.stores
    .routeRefreshBroker as Partial<RouteRefreshBrokerTransactionalFamilyStore>;
  if (typeof familyStore.listFamily !== "function") {
    return "unverified";
  }
  let family: RouteRefreshBrokerRecord[];
  try {
    family = await familyStore.listFamily(presented.familyHash ?? "");
  } catch {
    return "unverified";
  }
  const head = liveFamilyHead(family);
  if (head === null) {
    return "superseded";
  }
  if (
    head.handleHash === presented.handleHash &&
    head.upstreamRefreshTokenHash === presented.upstreamRefreshTokenHash
  ) {
    return "live_head";
  }
  return "superseded";
}

/**
 * Persists, in the store, that this record's upstream material is about to be
 * presented, and returns the locked record at its new version. It is the
 * read-side twin of persist-before-ack: the facade never presents material it has
 * not recorded an attempt for, so a process that loses the answer leaves evidence
 * a later attempt can verify lineage against. A failed write releases the lock and
 * answers transiently without calling the upstream.
 */
async function takeRotationIntent(
  front: FrontChannelConfig,
  ctx: Context,
  presented: RouteRefreshBrokerRecord,
  locked: RouteRefreshBrokerRecord,
): Promise<{
  record: RouteRefreshBrokerRecord | null;
  response: Response | null;
}> {
  const attempt = await takeRotationIntentAt(front, locked, ctx.now());
  if (attempt.error === null) {
    return { record: attempt.record, response: null };
  }
  await releaseRefreshLock(front, presented, locked);
  emitStateFailure(front, ctx, presented, ROUTE_REFRESH_REASON_REWRITE_FAILURE);
  return { record: null, response: facadeTemporarilyUnavailablePage() };
}

/**
 * takeRotationIntent for a caller without a request context (the sweeper). An
 * already-set marker is preserved, so the ambiguity horizon stays anchored to the
 * first lost attempt and retries cannot extend it.
 */
async function takeRotationIntentAt(
  front: FrontChannelConfig,
  locked: RouteRefreshBrokerRecord,
  now: Date,
): Promise<{ record: RouteRefreshBrokerRecord; error: unknown | null }> {
  if (locked.rotationUnconfirmedAt !== undefined) {
    return { record: locked, error: null };
  }
  try {
    const stored = await front.stores.routeRefreshBroker.compareAndSwap(
      { ...locked, rotationUnconfirmedAt: now },
      locked.version,
    );
    return { record: stored, error: null };
  } catch (err) {
    return { record: locked, error: err };
  }
}

/**
 * Makes the ONE upstream refresh call of a rotation under the encoded budget. The
 * facade stops waiting at the budget and reports the retryable class, so an
 * adapter that ignores its own default still cannot make the request path outlive
 * the policy the deployment chose.
 */
async function refreshUpstream(
  front: FrontChannelConfig,
  record: RouteRefreshBrokerRecord,
): Promise<TokenSet> {
  const budgetMs = front.policy.refreshBudgetSeconds * 1000;
  let expire: (error: Error) => void = () => {};
  const expired = new Promise<never>((_resolve, reject) => {
    expire = reject;
  });
  const timer = setTimeout(() => {
    expire(new ProviderError("temporarily_unavailable", "refresh"));
  }, budgetMs);
  timer.unref?.();
  try {
    return await Promise.race([
      front.provider.refresh({
        refreshMaterial: record.encryptedUpstreamRefreshToken,
        upstreamClientId: record.upstreamClientId,
      }),
      expired,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Maps a failed upstream refresh call and unwinds the lock (ruling R1 step 7's
 * failure section). A terminal provider failure means the recorded upstream
 * material is dead, so the presented record is revoked and the client is told
 * invalid_grant. Every other failure releases the lock and reports its typed
 * response; a failure to release leaves the lock to expire and never becomes a
 * success.
 */
async function failedRefreshGrant(
  config: NormalizedConfig,
  ctx: Context,
  presented: RouteRefreshBrokerRecord,
  locked: RouteRefreshBrokerRecord,
  upstreamErr: unknown,
): Promise<Response> {
  const front = config.frontChannel;
  if (front === null) {
    throw new Error(`${ERROR_PREFIX} front channel is not configured`);
  }
  const errorClass: ProviderErrorClass =
    upstreamErr instanceof ProviderError
      ? upstreamErr.errorClass
      : "temporarily_unavailable";
  if (errorClass === "invalid_grant") {
    return await failedTerminalRefreshGrant(config, ctx, presented, locked);
  }
  if (errorClass === "upstream_error") {
    await releaseRefreshLock(front, presented, locked);
    const event = routeRefreshEventFor(
      ROUTE_REFRESH_EVENT_STATE_FAILURE,
      ctx.now(),
      presented,
    );
    event.reason = ROUTE_REFRESH_REASON_UPSTREAM_REJECTED;
    event.upstreamClass = errorClass;
    event.errorCode = "upstream_error";
    emitRouteRefresh(front, event);
    return facadeUpstreamErrorPage();
  }
  // temporarily_unavailable, reauth_required (a stale-or-replaced signal is
  // recovery-available under the rotation-recovery contract), and any provider
  // failure the adapter did not classify: transient by default, so the lock is
  // released, the unconfirmed-attempt marker is left in place, and the caller is
  // told to retry.
  await releaseRefreshLock(front, presented, locked);
  const event = routeRefreshEventFor(
    ROUTE_REFRESH_EVENT_STATE_FAILURE,
    ctx.now(),
    presented,
  );
  event.reason = ROUTE_REFRESH_REASON_UPSTREAM_REJECTED;
  event.upstreamClass = errorClass;
  event.errorCode = "temporarily_unavailable";
  emitRouteRefresh(front, event);
  return facadeTemporarilyUnavailablePage();
}

/**
 * Migrates a family-less record - a handle minted before the family policy,
 * including a v6.4.0-era lineage - onto a fresh refresh family in code, with no
 * manual data operation. It follows the stored successor links to the lineage's
 * live head (the only record whose upstream material is current), then mints a
 * generation-1 family root from that material and returns its token response. A
 * sibling migration that already adopted the lineage is detected by finding a
 * family-marked record at the end of the walk.
 *
 * A null record and a null response mean "retry the loop": another process holds
 * the head's lock, or a concurrent migration won the family-create race.
 */
async function adoptLegacyLineage(
  config: NormalizedConfig,
  ctx: Context,
  presented: RouteRefreshBrokerRecord,
): Promise<{
  record: RouteRefreshBrokerRecord | null;
  response: Response | null;
}> {
  const front = config.frontChannel;
  if (front === null) {
    throw new Error(`${ERROR_PREFIX} front channel is not configured`);
  }
  const head = await legacyLineageHead(front, presented);
  if (head === null) {
    const event = routeRefreshEventFor(
      ROUTE_REFRESH_EVENT_STATE_FAILURE,
      ctx.now(),
      presented,
    );
    event.reason = ROUTE_REFRESH_REASON_LEGACY_LINEAGE;
    event.errorCode = "invalid_grant";
    emitRouteRefresh(front, event);
    return { record: null, response: facadeErrorPage(400, "invalid_grant") };
  }
  if ((head.familyHash ?? "") !== "") {
    return { record: head, response: null };
  }
  if (head.status === "revoked") {
    emitRecordStateRejection(
      front,
      ctx,
      head,
      ROUTE_REFRESH_REASON_RECORD_REVOKED,
      "",
    );
    return { record: null, response: facadeErrorPage(400, "invalid_grant") };
  }
  const broker = front.stores.routeRefreshBroker;
  let locked: RouteRefreshBrokerRecord;
  try {
    locked = await broker.acquireLock(
      head.handleHash,
      newOpaqueToken(),
      head.version,
    );
  } catch (err) {
    if (
      err instanceof BrokerLockedError ||
      err instanceof BrokerVersionConflictError
    ) {
      return { record: null, response: null };
    }
    if (
      err instanceof BrokerRevokedError ||
      err instanceof BrokerNotFoundError ||
      err instanceof BrokerExpiredError
    ) {
      emitRecordStateRejection(
        front,
        ctx,
        head,
        ROUTE_REFRESH_REASON_RECORD_EXPIRED,
        "",
      );
      return { record: null, response: facadeErrorPage(400, "invalid_grant") };
    }
    emitStateFailure(front, ctx, head, ROUTE_REFRESH_REASON_STORE_FAILURE);
    return { record: null, response: facadeTemporarilyUnavailablePage() };
  }
  const lockEvent = routeRefreshEventFor(
    ROUTE_REFRESH_EVENT_LOCK_ACQUIRED,
    ctx.now(),
    locked,
  );
  lockEvent.statusTo = "refreshing";
  emitRouteRefresh(front, lockEvent);
  const attempted = await takeRotationIntent(front, ctx, head, locked);
  if (attempted.response !== null) {
    return { record: null, response: attempted.response };
  }
  locked = attempted.record ?? locked;
  let upstream: TokenSet;
  try {
    upstream = await refreshUpstream(front, locked);
  } catch (err) {
    return failedLegacyAdoption(config, ctx, head, locked, err);
  }
  const handle = newOpaqueToken();
  const material =
    (upstream.refreshToken ?? "").trim() === ""
      ? locked.encryptedUpstreamRefreshToken
      : (upstream.refreshToken ?? "");
  const root: RouteRefreshBrokerRecord = {
    handleHash: hashKey(handle),
    issuer: head.issuer,
    stage: head.stage,
    canonicalResource: head.canonicalResource,
    clientNamespace: head.clientNamespace,
    endpointKind: head.endpointKind,
    partnerId: head.partnerId,
    agentId: head.agentId,
    clientIdHash: head.clientIdHash,
    subjectIdHash: head.subjectIdHash,
    scopes: [...head.scopes],
    scopeFingerprint: head.scopeFingerprint,
    encryptedUpstreamRefreshToken: material,
    upstreamRefreshTokenHash: hashKey(material),
    upstreamClientId: head.upstreamClientId,
    status: "issued",
    version: 0,
    chainGeneration: REFRESH_CHAIN_ROOT_GENERATION,
    familyHash: hashKey(handle),
  };
  const body = Buffer.from(
    JSON.stringify(successorTokenPayload(upstream, handle)),
    "utf8",
  );
  const familyStore =
    broker as Partial<RouteRefreshBrokerTransactionalFamilyStore>;
  if (typeof familyStore.createFamily !== "function") {
    await releaseRefreshLock(front, head, locked);
    throw new Error(
      `${ERROR_PREFIX} route refresh broker store lacks the transactional family capability`,
    );
  }
  let stored: RouteRefreshBrokerRecord;
  try {
    stored = await familyStore.createFamily(root);
  } catch (err) {
    await releaseRefreshLock(front, head, locked);
    if (
      err instanceof BrokerFamilyExistsError ||
      err instanceof BrokerSuccessorExistsError
    ) {
      return { record: null, response: null };
    }
    emitStateFailure(front, ctx, head, ROUTE_REFRESH_REASON_REWRITE_FAILURE);
    return { record: null, response: facadeTemporarilyUnavailablePage() };
  }
  await markLegacyHeadAdopted(front, ctx, head, body, upstream);
  const issued = routeRefreshEventFor(
    ROUTE_REFRESH_EVENT_ISSUED,
    ctx.now(),
    stored,
  );
  issued.statusTo = "issued";
  emitRouteRefresh(front, issued);
  const event = routeRefreshEventFor(
    ROUTE_REFRESH_EVENT_REFRESHED,
    ctx.now(),
    head,
  );
  event.reason = ROUTE_REFRESH_REASON_LEGACY_LINEAGE_ADOPTED;
  event.statusFrom = "active";
  event.statusTo = "active";
  event.successorHandleHash = stored.handleHash;
  event.familyHash = stored.familyHash ?? "";
  event.chainGeneration = stored.chainGeneration ?? 0;
  event.previousUpstreamRefreshTokenHash = head.upstreamRefreshTokenHash;
  event.upstreamRefreshTokenHash = stored.upstreamRefreshTokenHash;
  emitRouteRefresh(front, event);
  return { record: null, response: refreshTokenPage(body) };
}

/** Maps a failed upstream refresh during migration onto the retryable classes. */
async function failedLegacyAdoption(
  config: NormalizedConfig,
  ctx: Context,
  head: RouteRefreshBrokerRecord,
  locked: RouteRefreshBrokerRecord,
  upstreamErr: unknown,
): Promise<{ record: null; response: Response }> {
  const front = config.frontChannel;
  if (front === null) {
    throw new Error(`${ERROR_PREFIX} front channel is not configured`);
  }
  const errorClass: ProviderErrorClass =
    upstreamErr instanceof ProviderError
      ? upstreamErr.errorClass
      : "temporarily_unavailable";
  if (errorClass === "invalid_grant") {
    if (refreshVerdictAmbiguous(front, head, ctx.now())) {
      await releaseRefreshLock(front, head, locked);
      const ambiguous = routeRefreshEventFor(
        ROUTE_REFRESH_EVENT_STATE_FAILURE,
        ctx.now(),
        head,
      );
      ambiguous.reason = ROUTE_REFRESH_REASON_RECOVERY_PENDING;
      ambiguous.upstreamClass = errorClass;
      ambiguous.errorCode = "temporarily_unavailable";
      emitRouteRefresh(front, ambiguous);
      return { record: null, response: facadeTemporarilyUnavailablePage() };
    }
    await releaseRefreshLock(front, head, locked);
    try {
      await front.stores.routeRefreshBroker.revoke(head.handleHash);
    } catch {
      emitStateFailure(
        front,
        ctx,
        head,
        ROUTE_REFRESH_REASON_STORE_FAILURE,
        errorClass,
      );
      return { record: null, response: facadeTemporarilyUnavailablePage() };
    }
    const event = routeRefreshEventFor(
      ROUTE_REFRESH_EVENT_UPSTREAM_REAUTH_REQUIRED,
      ctx.now(),
      head,
    );
    event.reason = ROUTE_REFRESH_REASON_UPSTREAM_REJECTED;
    event.upstreamClass = errorClass;
    event.errorCode = "invalid_grant";
    event.statusTo = "revoked";
    emitRouteRefresh(front, event);
    return { record: null, response: facadeErrorPage(400, "invalid_grant") };
  }
  await releaseRefreshLock(front, head, locked);
  const event = routeRefreshEventFor(
    ROUTE_REFRESH_EVENT_STATE_FAILURE,
    ctx.now(),
    head,
  );
  event.reason = ROUTE_REFRESH_REASON_UPSTREAM_REJECTED;
  event.upstreamClass = errorClass;
  event.errorCode =
    errorClass === "upstream_error"
      ? "upstream_error"
      : "temporarily_unavailable";
  emitRouteRefresh(front, event);
  return {
    record: null,
    response:
      errorClass === "upstream_error"
        ? facadeUpstreamErrorPage()
        : facadeTemporarilyUnavailablePage(),
  };
}

/**
 * Follows the stored successor links of a family-less lineage to the only record
 * whose upstream material can still be refreshed. A family-marked record ends
 * the walk successfully; a missing link, a cycle, a revoked member, or the walk
 * limit fails the migration rather than guessing which material is current.
 */
async function legacyLineageHead(
  front: FrontChannelConfig,
  presented: RouteRefreshBrokerRecord,
): Promise<RouteRefreshBrokerRecord | null> {
  let current: RouteRefreshBrokerRecord | null = presented;
  const visited = new Set<string>();
  for (let step = 0; step < LEGACY_LINEAGE_WALK_LIMIT; step += 1) {
    if (current === null || visited.has(current.handleHash)) {
      return null;
    }
    visited.add(current.handleHash);
    if ((current.familyHash ?? "") !== "") {
      return current;
    }
    if (current.status === "revoked") {
      return null;
    }
    if (current.graceExpiresAt === undefined) {
      return current;
    }
    const successorHandle = legacySuccessorHandle(
      current.encryptedGraceRefreshResponse ?? "",
    );
    if (successorHandle === null) {
      return null;
    }
    current = await front.stores.routeRefreshBroker.get(
      hashKey(successorHandle),
    );
  }
  return null;
}

/** Reads the successor handle a pre-policy rotation stored in its grace body. */
function legacySuccessorHandle(body: string): string | null {
  if (body.trim() === "") {
    return null;
  }
  try {
    const parsed = JSON.parse(body) as { refresh_token?: unknown };
    const handle =
      typeof parsed.refresh_token === "string"
        ? parsed.refresh_token.trim()
        : "";
    if (
      handle === "" ||
      Buffer.byteLength(handle, "utf8") > FRONT_CHANNEL_MAX_REFRESH_HANDLE_BYTES
    ) {
      return null;
    }
    return handle;
  } catch {
    return null;
  }
}

/**
 * Records the new family root in the legacy head's grace body, so a sibling walk
 * lands on the family instead of minting a second one. Best effort.
 */
async function markLegacyHeadAdopted(
  front: FrontChannelConfig,
  ctx: Context,
  head: RouteRefreshBrokerRecord,
  body: Buffer,
  upstream: TokenSet,
): Promise<void> {
  const current = await front.stores.routeRefreshBroker.get(head.handleHash);
  if (current === null) {
    return;
  }
  const updated: RouteRefreshBrokerRecord = {
    ...structuredClone(current),
    encryptedGraceRefreshResponse: body.toString("utf8"),
    graceExpiresAt: new Date(
      ctx.now().getTime() + front.policy.graceWindowSeconds * 1000,
    ),
    graceAccessTokenExpiresAt: new Date(
      ctx.now().getTime() + accessTokenLifetimeMilliseconds(upstream),
    ),
    status: "active",
  };
  delete updated.refreshLockOwner;
  delete updated.refreshLockExpiresAt;
  // The adoption consumed the material and stored the family root, so the
  // rotation intent is resolved here too.
  delete updated.rotationUnconfirmedAt;
  try {
    await front.stores.routeRefreshBroker.compareAndSwap(
      updated,
      current.version,
    );
  } catch {
    return;
  }
}

/**
 * Revokes the family of a record whose upstream material is terminally dead and
 * reports whether the revocation landed. A family-less record cannot be revoked
 * safely and is reported as a failure rather than a success.
 */
async function revokeFamilyForRecord(
  front: FrontChannelConfig,
  record: RouteRefreshBrokerRecord,
): Promise<boolean> {
  if ((record.familyHash ?? "") === "") return false;
  const familyStore = front.stores
    .routeRefreshBroker as Partial<RouteRefreshBrokerTransactionalFamilyStore>;
  if (typeof familyStore.revokeFamily !== "function") return false;
  try {
    await familyStore.revokeFamily(record.familyHash ?? "");
    return true;
  } catch {
    return false;
  }
}

async function releaseRefreshLock(
  front: FrontChannelConfig,
  presented: RouteRefreshBrokerRecord,
  locked: RouteRefreshBrokerRecord,
): Promise<void> {
  const released: RouteRefreshBrokerRecord = {
    ...structuredClone(locked),
    status: presented.status,
  };
  delete released.refreshLockOwner;
  delete released.refreshLockExpiresAt;
  try {
    await front.stores.routeRefreshBroker.compareAndSwap(
      released,
      locked.version,
    );
  } catch {
    return;
  }
}

/**
 * Builds the record the rotated handle is stored under. It carries the identity
 * of the presented record unchanged — issuer, stage, resource, namespace,
 * endpoint kind, partner, agent, client, subject, scopes, and the upstream client
 * — so a handle is never rebound to new identity, and it takes the freshly
 * rotated upstream refresh material when the upstream issued one. An upstream
 * that rotates nothing leaves the previous material valid (RFC 6749 §6), so the
 * presented material is carried forward.
 */
function successorBrokerRecord(
  presented: RouteRefreshBrokerRecord,
  handle: string,
  upstream: TokenSet,
): RouteRefreshBrokerRecord {
  const rotated = upstream.refreshToken ?? "";
  const material =
    rotated.trim() === "" ? presented.encryptedUpstreamRefreshToken : rotated;
  return {
    handleHash: hashKey(handle),
    issuer: presented.issuer,
    stage: presented.stage,
    canonicalResource: presented.canonicalResource,
    clientNamespace: presented.clientNamespace,
    endpointKind: presented.endpointKind,
    partnerId: presented.partnerId,
    agentId: presented.agentId,
    clientIdHash: presented.clientIdHash,
    subjectIdHash: presented.subjectIdHash,
    scopes: [...presented.scopes],
    scopeFingerprint: presented.scopeFingerprint,
    encryptedUpstreamRefreshToken: material,
    upstreamRefreshTokenHash: hashKey(material),
    upstreamClientId: presented.upstreamClientId,
    status: "issued",
    version: 0,
    chainGeneration: (presented.chainGeneration ?? 0) + 1,
    familyHash: presented.familyHash ?? "",
  };
}

/**
 * Renders the refresh success payload: the same shape the code-exchange token
 * response uses, with the upstream access token byte-for-byte unmodified and the
 * framework's successor handle as refresh_token. No id_token and no upstream
 * refresh material is ever part of it.
 */
function successorTokenPayload(
  upstream: TokenSet,
  handle: string,
): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    access_token: upstream.accessToken,
    token_type: upstream.tokenType ?? "",
  };
  if (
    typeof upstream.expiresIn === "number" &&
    Number.isFinite(upstream.expiresIn) &&
    upstream.expiresIn !== 0
  ) {
    payload["expires_in"] = upstream.expiresIn;
  }
  if (upstream.scope !== undefined && upstream.scope !== "") {
    payload["scope"] = upstream.scope;
  }
  payload["refresh_token"] = handle;
  return payload;
}

/**
 * Renders one refresh success with the fixed non-cacheable header set the code
 * exchange uses, so the grace replay is byte-identical in status, headers, and
 * body to the response the winning caller received.
 */
function refreshTokenPage(body: Buffer): Response {
  return {
    status: 200,
    headers: {
      "content-type": ["application/json; charset=utf-8"],
      "cache-control": ["no-store"],
      pragma: ["no-cache"],
    },
    cookies: [],
    body,
    isBase64: false,
  };
}

/**
 * The token endpoint's retryable failure class (RFC 6749 §5.2
 * temporarily_unavailable): lock contention beyond the coalesce wait cap, a store
 * or lock failure, and a transient provider failure. It mirrors the registration
 * endpoint's page, with a fixed one-second Retry-After because there is no window
 * to derive a delay from here.
 */
function facadeTemporarilyUnavailablePage(): Response {
  const response = facadeErrorPage(503, "temporarily_unavailable");
  response.headers["retry-after"] = [String(REFRESH_RETRY_AFTER_SECONDS)];
  return response;
}

/** Waits one coalesce poll interval on real time. */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * DCR framework defaults (DESIGN §8.3 / THREAT_MODEL T5). They are constants, so
 * no adopter can widen the public registration door with a FacadeConfig field or
 * an environment variable: every POST /register decision is bounded by these
 * fixed values.
 */
const DCR_RATE_LIMIT = 10;
const DCR_RATE_LIMIT_WINDOW_SECONDS = 60;
const DCR_MAX_REDIRECT_URIS = 10;
const DCR_MAX_CLIENT_NAME_BYTES = 256;
const DCR_MAX_SCOPE_BYTES = 1024;

/** Registration vocabulary: the only metadata values the facade accepts. */
const DCR_TOKEN_ENDPOINT_AUTH_METHOD_NONE = "none";
const DCR_GRANT_TYPE_AUTHORIZATION_CODE = "authorization_code";
const DCR_GRANT_TYPE_REFRESH_TOKEN = "refresh_token";
const DCR_RESPONSE_TYPE_CODE = "code";

/**
 * The RFC 7591 request members the facade reads. Every other JSON member of the
 * body is ignored, exactly as RFC 7591 requires: a client that sends a member
 * the facade does not understand still registers.
 */
const DCR_MEMBERS: readonly string[] = [
  "redirect_uris",
  "token_endpoint_auth_method",
  "grant_types",
  "response_types",
  "client_name",
  "scope",
];

/** The rate-limit operation bucket of the registration endpoint. */
const DCR_OPERATION = "dcr";

/**
 * The shared rate-limit bucket identifier used when the runtime exposes no
 * provider-derived source IP. An unidentifiable caller gets one shared per-route
 * bucket rather than an unmetered one, which is the stricter fail-closed choice
 * (THREAT_MODEL T5).
 */
const DCR_ANONYMOUS_IDENTIFIER = "anonymous";

/**
 * The closed client-facing error codes of the registration endpoint (RFC 7591
 * §3.2.2 plus the RFC 6749 temporary-failure class). Registration never reuses
 * the OAuth grant error vocabulary: a client that sees one of these codes knows
 * the failure came from registration, not from a token request.
 */
const DCR_ERROR_INVALID_CLIENT_METADATA = "invalid_client_metadata";
const DCR_ERROR_INVALID_REDIRECT_URI = "invalid_redirect_uri";
const DCR_ERROR_TEMPORARILY_UNAVAILABLE = "temporarily_unavailable";

/**
 * The closed, fixed client-facing error vocabulary of the registration
 * endpoint. Every rejection of one error code carries the same description, so
 * the response never distinguishes which metadata member failed and cannot be
 * used as an oracle (THREAT_MODEL cross-cutting: no oracle).
 */
const DCR_ERROR_DESCRIPTIONS: Record<string, string> = {
  [DCR_ERROR_INVALID_CLIENT_METADATA]:
    "the client metadata is missing or has an invalid value",
  [DCR_ERROR_INVALID_REDIRECT_URI]:
    "the redirect URI is not allowed for a public client",
  [DCR_ERROR_TEMPORARILY_UNAVAILABLE]:
    "the registration endpoint is temporarily unavailable",
};

/**
 * The JSON registration request (RFC 7591 §2). Only these members are read and
 * every other member is ignored. The list members are nullable so an absent
 * member (a missing required list, or a list that defaults) is distinguishable
 * from a present but empty one (an invalid list).
 */
interface DCRClientRequest {
  redirectUris: string[] | null;
  tokenEndpointAuthMethod: string;
  grantTypes: string[] | null;
  responseTypes: string[] | null;
  clientName: string;
  scope: string;
}

/** The validated, normalized metadata the facade stores and echoes back. */
interface DCRClientRegistration {
  redirectUris: string[];
  grantTypes: string[];
  responseTypes: string[];
}

/**
 * Serves the derived POST /register route (DESIGN §8.3): RFC 7591 dynamic client
 * registration of one public client, bound to the advertising route. It fails
 * closed at every step, in this fixed order: the raw body bound, the per-route
 * rate limit, the JSON parse, the metadata validation, and the store write. A
 * request refused at any step gets one of the fixed error codes and never a
 * distinguishing detail.
 */
async function handleRegister(
  config: NormalizedConfig,
  kind: EndpointKind,
  ctx: Context,
): Promise<Response> {
  const front = config.frontChannel;
  if (front === null) {
    throw new Error(`${ERROR_PREFIX} front channel is not configured`);
  }
  const body = Buffer.from(ctx.request.body);
  if (body.byteLength > FRONT_CHANNEL_MAX_REQUEST_BODY_BYTES) {
    // Bound the raw body before it is parsed, so an oversized body costs the
    // facade nothing more than this comparison.
    return dcrErrorPage(400, DCR_ERROR_INVALID_CLIENT_METADATA);
  }
  const rateLimited = await registerRateLimit(front, ctx, kind);
  if (rateLimited !== null) {
    return rateLimited;
  }
  const request = parseDCRRequest(body);
  if (request === null) {
    return dcrErrorPage(400, DCR_ERROR_INVALID_CLIENT_METADATA);
  }
  const validated = validateDCRRequest(request);
  if (validated.failure !== null) {
    return validated.failure;
  }
  const endpoint = endpointFromRouteParams(ctx, kind);
  const resourceResolution = frontChannelRouteResource(config, ctx, endpoint);
  if (resourceResolution.failure !== null) {
    return resourceResolution.failure;
  }
  const persisted = await persistRegisteredClient(
    front,
    ctx,
    validated.value,
    resourceResolution.value,
  );
  if (persisted.failure !== null) {
    return persisted.failure;
  }
  return dcrClientResponse(ctx, persisted.clientID, validated.value);
}

/**
 * Spends one attempt in the per-route registration bucket before any other work
 * (THREAT_MODEL T5). The store error and the over-budget outcome map to the same
 * 429 response: a rate-limit store that cannot answer must not become an
 * unlimited registration path, so an error fails closed rather than open. A null
 * result means the attempt is within budget.
 */
async function registerRateLimit(
  front: FrontChannelConfig,
  ctx: Context,
  kind: EndpointKind,
): Promise<Response | null> {
  try {
    const result = await front.stores.rateLimit.checkAndIncrement({
      identifier: dcrRateLimitIdentifier(ctx),
      resource: String(kind),
      operation: DCR_OPERATION,
      limit: DCR_RATE_LIMIT,
      windowSeconds: DCR_RATE_LIMIT_WINDOW_SECONDS,
    });
    if (!result.allowed) {
      return dcrUnavailablePage(ctx, result.resetAt);
    }
  } catch {
    return dcrUnavailablePage(ctx, null);
  }
  return null;
}

/**
 * Keys the registration bucket by the provider-derived source IP when the
 * runtime exposes one, and falls back to one shared per-route bucket otherwise.
 * The source IP comes from trusted provider request context only, never from a
 * client-controlled forwarding header.
 */
function dcrRateLimitIdentifier(ctx: Context): string {
  const ip = ctx.sourceIP().trim();
  return ip === "" ? DCR_ANONYMOUS_IDENTIFIER : ip;
}

/**
 * Decodes the JSON body. Unknown members are ignored, which is the RFC 7591
 * behavior the facade relies on: a member it does not understand must not fail
 * the registration. A malformed body, an empty body, or a known member of the
 * wrong JSON type is one invalid_client_metadata response, so the decode fails
 * closed the way a typed decoder would.
 */
function parseDCRRequest(body: Buffer): DCRClientRequest | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.toString("utf8"));
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    // An empty or non-object body is one invalid_client_metadata response; a
    // JSON null decodes to no members at all, which the redirect-URI rule
    // refuses with the same code.
    return null;
  }
  const members = new Map<string, unknown>();
  for (const [rawKey, value] of Object.entries(parsed)) {
    const member = dcrMemberName(rawKey);
    if (member !== null) {
      members.set(member, value);
    }
  }
  const memberValue = (name: string): unknown =>
    members.has(name) ? members.get(name) : undefined;
  const redirectUris = dcrStringList(memberValue("redirect_uris"));
  const grantTypes = dcrStringList(memberValue("grant_types"));
  const responseTypes = dcrStringList(memberValue("response_types"));
  const tokenEndpointAuthMethod = dcrStringMember(
    memberValue("token_endpoint_auth_method"),
  );
  const clientName = dcrStringMember(memberValue("client_name"));
  const scope = dcrStringMember(memberValue("scope"));
  if (
    redirectUris === undefined ||
    grantTypes === undefined ||
    responseTypes === undefined ||
    tokenEndpointAuthMethod === null ||
    clientName === null ||
    scope === null
  ) {
    return null;
  }
  return {
    redirectUris,
    tokenEndpointAuthMethod,
    grantTypes,
    responseTypes,
    clientName,
    scope,
  };
}

/**
 * Maps one JSON member name to the request member it names, or null when it
 * names none. The fold mirrors the Go decoder: an exact name wins, and an ASCII
 * case-insensitive match identifies the same member otherwise.
 */
function dcrMemberName(key: string): string | null {
  if (DCR_MEMBERS.includes(key)) {
    return key;
  }
  const folded = key.replace(/[A-Z]/gu, (char) => char.toLowerCase());
  return DCR_MEMBERS.includes(folded) ? folded : null;
}

/**
 * Reads one optional string-list member. An absent member and an explicit JSON
 * null are both "absent"; a present member must be an array of strings, because
 * the decoder rejects any other shape as a parse failure.
 */
function dcrStringList(value: unknown): string[] | null | undefined {
  if (value === undefined || value === null) {
    return null;
  }
  if (!Array.isArray(value)) {
    return undefined;
  }
  const list: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") {
      return undefined;
    }
    list.push(entry);
  }
  return list;
}

/**
 * Reads one optional string member. An absent member and an explicit JSON null
 * both decode to the empty string; any other type is a parse failure.
 */
function dcrStringMember(value: unknown): string | null {
  if (value === undefined || value === null) {
    return "";
  }
  return typeof value === "string" ? value : null;
}

/**
 * Applies the DESIGN §8.3 metadata rules to a parsed request and returns the
 * normalized metadata the facade stores. Each rule reports the fixed code of its
 * class, never which member failed.
 */
function validateDCRRequest(request: DCRClientRequest): {
  value: DCRClientRegistration;
  failure: Response | null;
} {
  const empty: DCRClientRegistration = {
    redirectUris: [],
    grantTypes: [],
    responseTypes: [],
  };
  const redirects = validatedDCRRedirectURIs(request.redirectUris);
  if (redirects.failure !== null) {
    return { value: empty, failure: redirects.failure };
  }
  if (!validDCRTokenEndpointAuthMethod(request.tokenEndpointAuthMethod)) {
    return {
      value: empty,
      failure: dcrErrorPage(400, DCR_ERROR_INVALID_CLIENT_METADATA),
    };
  }
  const grants = normalizedDCRGrantTypes(request.grantTypes);
  if (grants.failure !== null) {
    return { value: empty, failure: grants.failure };
  }
  const responses = normalizedDCRResponseTypes(request.responseTypes);
  if (responses.failure !== null) {
    return { value: empty, failure: responses.failure };
  }
  if (
    Buffer.byteLength(request.clientName, "utf8") > DCR_MAX_CLIENT_NAME_BYTES ||
    Buffer.byteLength(request.scope, "utf8") > DCR_MAX_SCOPE_BYTES
  ) {
    return {
      value: empty,
      failure: dcrErrorPage(400, DCR_ERROR_INVALID_CLIENT_METADATA),
    };
  }
  return {
    value: {
      redirectUris: redirects.value,
      grantTypes: grants.value,
      responseTypes: responses.value,
    },
    failure: null,
  };
}

/**
 * Enforces the redirect URI rule: the member is required, so an absent one is
 * missing metadata (invalid_client_metadata); once present it must hold at least
 * one and at most {@link DCR_MAX_REDIRECT_URIS} entries, and every entry must be
 * an absolute URL with no fragment that is either https on any host or http on a
 * loopback host (RFC 8252 §7.2/§7.3, THREAT_MODEL T5). Any violation of the list
 * value itself is invalid_redirect_uri. Each accepted entry is returned
 * byte-identical, so the stored value is the one the client presented: DCR
 * redirect rule v0.1 refuses whitespace anywhere rather than accepting a trimmed
 * form, and nothing decodes, folds or normalizes the text between the admission
 * and the store.
 */
function validatedDCRRedirectURIs(raw: string[] | null): {
  value: string[];
  failure: Response | null;
} {
  if (raw === null) {
    return {
      value: [],
      failure: dcrErrorPage(400, DCR_ERROR_INVALID_CLIENT_METADATA),
    };
  }
  if (raw.length === 0 || raw.length > DCR_MAX_REDIRECT_URIS) {
    return {
      value: [],
      failure: dcrErrorPage(400, DCR_ERROR_INVALID_REDIRECT_URI),
    };
  }
  const validated: string[] = [];
  for (const candidate of raw) {
    const redirectURI = validDCRRedirectURI(candidate);
    if (redirectURI === null) {
      return {
        value: [],
        failure: dcrErrorPage(400, DCR_ERROR_INVALID_REDIRECT_URI),
      };
    }
    validated.push(redirectURI);
  }
  return { value: validated, failure: null };
}

/**
 * The dynamic-client-registration redirect-URI rule, in the framework's own
 * byte grammar.
 *
 * This is the framework's implementation of Factory's paired contract
 * `contracts/dcr-redirect-rule/v0.1` (vendored verbatim under
 * `contract-tests/conformance/dcr-redirect-rule-v0.1`). The rule exists because
 * three implementations of the identical admission had drifted: the provider's
 * rule and the facade admission admitted the whole 127.0.0.0/8 range and
 * IPv4-mapped loopback spellings, while this runtime admitted only `127.0.0.1`,
 * `::1` and `localhost`, so the effective rule was the narrowest of three and
 * nobody had written down which one was true.
 *
 * The rule is its own grammar: it does not parse the URI with the language's
 * parser, does not trim it with an idiom, and does not case-fold it with a
 * Unicode fold. The only two operations performed on text are an ASCII fold
 * (A-Z to a-z, every other code point unchanged) and exact comparison, because
 * the parsers disagree with each other — and with themselves across releases —
 * on the same bytes.
 */
export const DCR_APPLICATION_TYPE_WEB = "web" as const;
export const DCR_APPLICATION_TYPE_NATIVE = "native" as const;

/**
 * The contract's fifteen reason codes: the rule that decided a redirect-URI
 * admission and the reason it gives. Every refusal and every admission carries
 * exactly one.
 */
export type DCRRedirectReason =
  | "application_type_unknown"
  | "empty"
  | "whitespace_present"
  | "fragment_present"
  | "control_character"
  | "non_ascii"
  | "malformed_escape"
  | "not_absolute"
  | "scheme_not_allowed"
  | "userinfo_present"
  | "authority_not_canonical"
  | "host_not_loopback"
  | "not_allowlisted"
  | "native_loopback"
  | "allowlisted_web";

/** The rule's decision for one redirect URI: whether it is admitted, and why. */
export interface DCRRedirectVerdict {
  admitted: boolean;
  reason: DCRRedirectReason;
}

/**
 * The contract's closed loopback set: exactly three canonical spellings,
 * compared as text after an ASCII fold. Not the rest of 127.0.0.0/8; not an
 * IPv4-mapped form; not the same address in another spelling; not a name that
 * merely starts like an address.
 */
const DCR_REDIRECT_LOOPBACK_HOSTS: readonly string[] = [
  "127.0.0.1",
  "::1",
  "localhost",
];

function dcrRedirectRefuse(reason: DCRRedirectReason): DCRRedirectVerdict {
  return { admitted: false, reason };
}

function dcrRedirectAdmit(reason: DCRRedirectReason): DCRRedirectVerdict {
  return { admitted: true, reason };
}

/** The grammar's reading of one redirect URI: scheme and host, or a refusal. */
interface DCRRedirectParts {
  scheme?: string;
  host?: string;
  reason?: DCRRedirectReason;
}

/**
 * Applies DCR redirect rule v0.1 to one redirect URI.
 *
 * `applicationType` is the client's `application_type` member as sent: `null`
 * is the member absent (the contract's `omitted` branch, the union of the two
 * rules), and the literal string the client sent otherwise — so a client that
 * sends `" native "` or `"omitted"` is refused as `application_type_unknown`,
 * exactly as the contract requires.
 *
 * `httpsAllowlist` is the deployment's closed https allowlist (contract R11). It
 * is an input to the rule, not a constant of it: the contract governs how a
 * member is matched — exact, byte-for-byte — and never which members a
 * deployment admits. An empty allowlist admits no web client.
 *
 * The rules are applied in the contract's order and the first one that applies
 * decides: R2 the application type as sent, R3 empty, R4 whitespace anywhere,
 * R5 any `#`, R6 the other control code points, R7 any code point above
 * U+007E, R8 a malformed percent-escape anywhere, R9 an absolute http or https
 * URI with `//`, R10 the authority's shape, R11 the branch.
 */
export function judgeDCRRedirectURI(
  redirectURI: string,
  applicationType: string | null,
  httpsAllowlist: readonly string[],
): DCRRedirectVerdict {
  // R2 — the application type is judged first, as sent.
  if (applicationType !== null) {
    if (
      applicationType !== DCR_APPLICATION_TYPE_WEB &&
      applicationType !== DCR_APPLICATION_TYPE_NATIVE
    ) {
      return dcrRedirectRefuse("application_type_unknown");
    }
  }

  const parts = parseDCRRedirectURI(String(redirectURI ?? ""));
  if (parts.reason !== undefined) {
    return dcrRedirectRefuse(parts.reason);
  }

  const scheme = parts.scheme ?? "";
  const host = parts.host ?? "";
  const loopback = scheme === "http" && dcrRedirectHostIsLoopback(host);
  const allowlisted =
    scheme === "https" && httpsAllowlist.includes(String(redirectURI));

  if (applicationType === null) {
    // The member absent: the union of the two rules, never a widening of either.
    if (allowlisted) {
      return dcrRedirectAdmit("allowlisted_web");
    }
    if (loopback) {
      return dcrRedirectAdmit("native_loopback");
    }
    if (scheme === "http") {
      return dcrRedirectRefuse("host_not_loopback");
    }
    return dcrRedirectRefuse("not_allowlisted");
  }
  if (applicationType === DCR_APPLICATION_TYPE_NATIVE) {
    // The native type: the loopback rule only. Nothing else admits a native
    // client — not the allowlist, not an https loopback.
    if (loopback) {
      return dcrRedirectAdmit("native_loopback");
    }
    if (scheme === "http") {
      return dcrRedirectRefuse("host_not_loopback");
    }
    return dcrRedirectRefuse("scheme_not_allowed");
  }
  // The web type: the allowlist only, exact and byte-for-byte.
  if (allowlisted) {
    return dcrRedirectAdmit("allowlisted_web");
  }
  return dcrRedirectRefuse("not_allowlisted");
}

/**
 * Applies rules R3 to R10 — every rule that judges the value's own bytes — and
 * returns the scheme and host the branch rules need. R3 to R8 are whole-value
 * rules in the contract's order; R9 reads the scheme's shape and requires
 * `//`; R10 reads the authority's shape with the tail and the port judged
 * before an empty host.
 */
function parseDCRRedirectURI(redirectURI: string): DCRRedirectParts {
  // R3 — the empty string.
  if (redirectURI === "") {
    return { reason: "empty" };
  }

  // R4 — no whitespace anywhere: the six ASCII whitespace code points.
  for (let index = 0; index < redirectURI.length; index += 1) {
    const unit = redirectURI.charCodeAt(index);
    if (
      unit === 0x09 ||
      unit === 0x0a ||
      unit === 0x0b ||
      unit === 0x0c ||
      unit === 0x0d ||
      unit === 0x20
    ) {
      return { reason: "whitespace_present" };
    }
  }

  // R5 — any `#`, the empty fragment marker included.
  if (redirectURI.includes("#")) {
    return { reason: "fragment_present" };
  }

  // R6 — no other control code point. R4 has already taken the six that are
  // whitespace, and a unit above U+007F is a non-ASCII code point (R7).
  for (let index = 0; index < redirectURI.length; index += 1) {
    const unit = redirectURI.charCodeAt(index);
    if (unit < 0x20 || unit === 0x7f) {
      return { reason: "control_character" };
    }
  }

  // R7 — no code point above U+007E: the rule reads ASCII only, before any
  // comparison, so a look-alike a Unicode fold would read as ASCII is refused
  // here.
  for (let index = 0; index < redirectURI.length; index += 1) {
    if (redirectURI.charCodeAt(index) > 0x7e) {
      return { reason: "non_ascii" };
    }
  }

  // R8 — every `%` starts a two-digit hexadecimal escape.
  for (let index = 0; index < redirectURI.length; index += 1) {
    if (redirectURI[index] !== "%") {
      continue;
    }
    if (
      index + 2 >= redirectURI.length ||
      !dcrRedirectHexDigit(redirectURI[index + 1]) ||
      !dcrRedirectHexDigit(redirectURI[index + 2])
    ) {
      return { reason: "malformed_escape" };
    }
  }

  const split = dcrRedirectSplitAuthority(redirectURI);
  if (split.reason !== undefined) {
    return split;
  }
  const host = dcrRedirectAuthorityHost(split.host ?? "");
  if (host.reason !== undefined) {
    return host;
  }
  return { scheme: split.scheme ?? "", host: host.host ?? "" };
}

/**
 * Applies R9: the text before the first `:` is the scheme when it has a scheme's
 * shape, the scheme ASCII-folded must be `http` or `https`, exactly `//` must
 * follow the colon, and the authority runs from there to the first `/`, `?` or
 * the end of the value.
 */
function dcrRedirectSplitAuthority(redirectURI: string): DCRRedirectParts {
  const colon = redirectURI.indexOf(":");
  if (colon < 0 || !dcrRedirectSchemeShape(redirectURI.slice(0, colon))) {
    return { reason: "not_absolute" };
  }
  const scheme = dcrRedirectASCIIFold(redirectURI.slice(0, colon));
  if (scheme !== "http" && scheme !== "https") {
    return { reason: "scheme_not_allowed" };
  }
  const after = redirectURI.slice(colon + 1);
  if (!after.startsWith("//")) {
    return { reason: "not_absolute" };
  }
  const rest = after.slice(2);
  let end = rest.length;
  for (let index = 0; index < rest.length; index += 1) {
    if (rest[index] === "/" || rest[index] === "?") {
      end = index;
      break;
    }
  }
  return { scheme, host: rest.slice(0, end) };
}

/**
 * Applies R10: the authority's shape.
 *
 * An `@` anywhere is a userinfo component, and a `%` or a `\` anywhere is not
 * canonical — the authority is compared as text and never decoded. A host in
 * brackets is the text between `[` and the first `]`, and it must be an IP
 * literal's text (hexadecimal digits, `:` and `.`, with at least one `:`),
 * followed by nothing, by `:` and digits, or by `:` alone. Otherwise a trailing
 * `:` and digits — or `:` alone — is the port and the host is what precedes it,
 * carrying no `:`, `[` or `]`. The shape of the tail and the port is judged
 * before the empty host.
 */
function dcrRedirectAuthorityHost(authority: string): DCRRedirectParts {
  if (authority === "") {
    return { reason: "not_absolute" };
  }
  if (authority.includes("@")) {
    return { reason: "userinfo_present" };
  }
  if (authority.includes("%") || authority.includes("\\")) {
    return { reason: "authority_not_canonical" };
  }

  if (authority.startsWith("[")) {
    const close = authority.indexOf("]");
    if (close < 0) {
      return { reason: "authority_not_canonical" };
    }
    const host = authority.slice(1, close);
    const tail = authority.slice(close + 1);
    if (tail !== "") {
      if (tail[0] !== ":" || !dcrRedirectAllDigits(tail.slice(1))) {
        return { reason: "authority_not_canonical" };
      }
    }
    if (host === "") {
      return { reason: "not_absolute" };
    }
    if (!host.includes(":") || !dcrRedirectIPLiteralShape(host)) {
      return { reason: "authority_not_canonical" };
    }
    return { host };
  }

  let host = authority;
  const colon = authority.lastIndexOf(":");
  if (colon >= 0) {
    if (!dcrRedirectAllDigits(authority.slice(colon + 1))) {
      return { reason: "authority_not_canonical" };
    }
    host = authority.slice(0, colon);
  }
  if (host.includes(":") || host.includes("[") || host.includes("]")) {
    return { reason: "authority_not_canonical" };
  }
  if (host === "") {
    return { reason: "not_absolute" };
  }
  return { host };
}

/** A scheme's shape: a letter, then letters, digits, `+`, `-` or `.`. */
function dcrRedirectSchemeShape(text: string): boolean {
  if (text === "") {
    return false;
  }
  for (let index = 0; index < text.length; index += 1) {
    const unit = text.charCodeAt(index);
    const isLetter =
      (unit >= 0x41 && unit <= 0x5a) || (unit >= 0x61 && unit <= 0x7a);
    if (isLetter) {
      continue;
    }
    const isTail =
      (unit >= 0x30 && unit <= 0x39) ||
      unit === 0x2b ||
      unit === 0x2d ||
      unit === 0x2e;
    if (index > 0 && isTail) {
      continue;
    }
    return false;
  }
  return true;
}

/** An IP literal's text: hexadecimal digits, `:` and `.`. */
function dcrRedirectIPLiteralShape(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const unit = text.charCodeAt(index);
    const isHex =
      (unit >= 0x30 && unit <= 0x39) ||
      (unit >= 0x41 && unit <= 0x46) ||
      (unit >= 0x61 && unit <= 0x66);
    if (isHex || unit === 0x3a || unit === 0x2e) {
      continue;
    }
    return false;
  }
  return true;
}

/** Every unit is an ASCII decimal digit; an empty tail is all digits. */
function dcrRedirectAllDigits(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const unit = text.charCodeAt(index);
    if (unit < 0x30 || unit > 0x39) {
      return false;
    }
  }
  return true;
}

function dcrRedirectHexDigit(value: string | undefined): boolean {
  if (value === undefined) {
    return false;
  }
  const unit = value.charCodeAt(0);
  return (
    (unit >= 0x30 && unit <= 0x39) ||
    (unit >= 0x41 && unit <= 0x46) ||
    (unit >= 0x61 && unit <= 0x66)
  );
}

/**
 * The contract's only case operation: A-Z to a-z, every other code point
 * unchanged. A Unicode fold would read `localhoſt` as `localhost`, which is why
 * this rule does not use one.
 */
function dcrRedirectASCIIFold(text: string): string {
  let folded = "";
  for (let index = 0; index < text.length; index += 1) {
    const unit = text.charCodeAt(index);
    folded +=
      unit >= 0x41 && unit <= 0x5a
        ? String.fromCharCode(unit + 0x20)
        : text[index];
  }
  return folded;
}

/** The host text, ASCII-folded, is one of the three canonical loopback spellings. */
function dcrRedirectHostIsLoopback(host: string): boolean {
  return DCR_REDIRECT_LOOPBACK_HOSTS.includes(dcrRedirectASCIIFold(host));
}

/**
 * Reports whether one redirect URI passes the facade's admission shape check,
 * and returns it byte-identically.
 *
 * The check is DCR redirect rule v0.1's grammar ({@link parseDCRRedirectURI} —
 * R3 to R10 of `contracts/dcr-redirect-rule/v0.1`, vendored under
 * `contract-tests/conformance/dcr-redirect-rule-v0.1`) rather than a language
 * parser: the value is never trimmed, never decoded, never folded by Unicode,
 * and a value with whitespace anywhere is refused instead of accepted in a
 * trimmed form. The branch is the contract's native one for http — exactly the
 * three canonical loopback spellings, compared as text — and the https branch
 * admits any host, which is the shape check the contract names as this runtime's:
 * the web branch's closed https allowlist (R11) is the admission's rule, judged
 * in front of this runtime. The classic RFC 7591 validator in the `oauth` surface
 * (`validateDynamicClientRegistrationRequest`, which trims each value and matches
 * a policy allowlist) answers a different question and is not this admission's
 * rule.
 */
function validDCRRedirectURI(raw: string): string | null {
  const candidate = String(raw ?? "");
  const parts = parseDCRRedirectURI(candidate);
  if (parts.reason !== undefined) {
    return null;
  }
  if (parts.scheme === "https") {
    return candidate;
  }
  if (parts.scheme === "http" && dcrRedirectHostIsLoopback(parts.host ?? "")) {
    return candidate;
  }
  return null;
}

/**
 * Enforces the public-client-only rule: the member is absent, empty, or exactly
 * "none". Any other method — a confidential one the facade cannot honor — is
 * refused rather than silently downgraded.
 */
function validDCRTokenEndpointAuthMethod(raw: string): boolean {
  const method = String(raw ?? "").trim();
  return method === "" || method === DCR_TOKEN_ENDPOINT_AUTH_METHOD_NONE;
}

/**
 * Enforces the grant type list: when the member is present, every value must be
 * authorization_code or refresh_token and the list must include
 * authorization_code, because the facade only serves the authorization_code
 * grant today. The result is trimmed and deduplicated in request order. An
 * absent member means the RFC 7591 default, ["authorization_code"].
 */
function normalizedDCRGrantTypes(raw: string[] | null): {
  value: string[];
  failure: Response | null;
} {
  if (raw === null) {
    return {
      value: [DCR_GRANT_TYPE_AUTHORIZATION_CODE],
      failure: null,
    };
  }
  const normalized: string[] = [];
  const seen = new Set<string>();
  let includesAuthorizationCode = false;
  for (const entry of raw) {
    const value = entry.trim();
    if (value === DCR_GRANT_TYPE_AUTHORIZATION_CODE) {
      includesAuthorizationCode = true;
    } else if (value !== DCR_GRANT_TYPE_REFRESH_TOKEN) {
      return {
        value: [],
        failure: dcrErrorPage(400, DCR_ERROR_INVALID_CLIENT_METADATA),
      };
    }
    if (seen.has(value)) {
      continue;
    }
    seen.add(value);
    normalized.push(value);
  }
  if (!includesAuthorizationCode) {
    return {
      value: [],
      failure: dcrErrorPage(400, DCR_ERROR_INVALID_CLIENT_METADATA),
    };
  }
  return { value: normalized, failure: null };
}

/**
 * Enforces the response type list: when the member is present, it must be
 * non-empty and every value must be code, so the normalized list is exactly
 * ["code"]. An absent member means the same default.
 */
function normalizedDCRResponseTypes(raw: string[] | null): {
  value: string[];
  failure: Response | null;
} {
  if (raw === null) {
    return { value: [DCR_RESPONSE_TYPE_CODE], failure: null };
  }
  if (raw.length === 0) {
    return {
      value: [],
      failure: dcrErrorPage(400, DCR_ERROR_INVALID_CLIENT_METADATA),
    };
  }
  for (const entry of raw) {
    if (entry.trim() !== DCR_RESPONSE_TYPE_CODE) {
      return {
        value: [],
        failure: dcrErrorPage(400, DCR_ERROR_INVALID_CLIENT_METADATA),
      };
    }
  }
  return { value: [DCR_RESPONSE_TYPE_CODE], failure: null };
}

/**
 * Mints the server-assigned client id and stores the record, hash-keyed and
 * bound to the advertising route, so a client registered at one route can never
 * be redeemed at another. The id is 32 random bytes (256 bits, well above the
 * 128-bit floor of DESIGN §8.3). A store failure is the 429 class and never
 * returns an id that was not persisted.
 */
async function persistRegisteredClient(
  front: FrontChannelConfig,
  ctx: Context,
  registration: DCRClientRegistration,
  boundRoute: string,
): Promise<{ clientID: string; failure: Response | null }> {
  const clientID = newOpaqueToken();
  const record: ClientRecord = {
    clientIdHash: hashKey(clientID),
    clientId: clientID,
    redirectUris: [...registration.redirectUris],
    tokenEndpointAuthMethod: DCR_TOKEN_ENDPOINT_AUTH_METHOD_NONE,
    grantTypes: [...registration.grantTypes],
    responseTypes: [...registration.responseTypes],
    boundRoute,
    createdAt: new Date(0),
    version: 0,
  };
  try {
    await front.stores.client.put(record);
  } catch {
    return { clientID: "", failure: dcrUnavailablePage(ctx, null) };
  }
  return { clientID, failure: null };
}

/**
 * Renders the 201 registration response: the server-assigned client id, its
 * issue time, the validated metadata echoed back, and no secret of any kind. The
 * body is bounded by the request bounds, so it cannot echo the request body or
 * any error detail.
 */
function dcrClientResponse(
  ctx: Context,
  clientID: string,
  registration: DCRClientRegistration,
): Response {
  const payload = {
    client_id: clientID,
    client_id_issued_at: Math.floor(ctx.now().getTime() / 1000),
    redirect_uris: [...registration.redirectUris],
    token_endpoint_auth_method: DCR_TOKEN_ENDPOINT_AUTH_METHOD_NONE,
    grant_types: [...registration.grantTypes],
    response_types: [...registration.responseTypes],
  };
  return dcrResponse(201, Buffer.from(JSON.stringify(payload), "utf8"));
}

/**
 * Renders the registration 429 class: temporarily_unavailable with a Retry-After
 * of at least one second. The delay is derived from resetAt when the rate-limit
 * store reported one and from the framework window otherwise. A registration
 * store failure takes this same page, so a caller that cannot be served is told
 * to come back rather than being left to guess.
 */
function dcrUnavailablePage(ctx: Context, resetAt: Date | null): Response {
  const response = dcrErrorPage(429, DCR_ERROR_TEMPORARILY_UNAVAILABLE);
  response.headers["retry-after"] = [
    String(dcrRetryAfterSeconds(ctx, resetAt)),
  ];
  return response;
}

/**
 * Converts a reset instant to the whole seconds a client should wait: at least
 * one second, and the framework window when no reset instant is known.
 */
function dcrRetryAfterSeconds(ctx: Context, resetAt: Date | null): number {
  let delay = DCR_RATE_LIMIT_WINDOW_SECONDS * 1000;
  if (resetAt !== null) {
    delay = resetAt.getTime() - ctx.now().getTime();
  }
  const seconds = Math.ceil(delay / 1000);
  return seconds < 1 ? 1 : seconds;
}

/**
 * Renders a registration rejection: the closed registration error vocabulary,
 * the fixed description of that code, and no cacheable representation.
 */
function dcrErrorPage(status: number, code: string): Response {
  const body = Buffer.from(
    JSON.stringify({
      error: code,
      error_description: DCR_ERROR_DESCRIPTIONS[code] ?? "",
    }),
    "utf8",
  );
  return dcrResponse(status, body);
}

/**
 * Builds one registration response with the fixed non-cacheable header set
 * (DESIGN §8.3): no client, proxy, or browser may retain a registration response
 * body.
 */
function dcrResponse(status: number, body: Buffer): Response {
  return {
    status,
    headers: {
      "content-type": ["application/json; charset=utf-8"],
      "cache-control": ["no-store"],
      pragma: ["no-cache"],
    },
    cookies: [],
    body,
    isBase64: false,
  };
}

function frontChannelRouteResource(
  config: NormalizedConfig,
  ctx: Context,
  endpoint: EndpointPath,
): RouteResolution {
  try {
    return {
      value: buildAbsoluteURL(config, ctx, mcpPath(endpoint)),
      failure: null,
    };
  } catch (err) {
    const failure = metadataRequestFailure(err);
    if (failure !== null) {
      return { value: "", failure };
    }
    throw err;
  }
}

/**
 * The client-facing issuer: the route URL in route issuer mode and the
 * configured family issuer otherwise (DESIGN §3.3).
 */
function frontChannelRouteIssuer(
  config: NormalizedConfig,
  ctx: Context,
  endpoint: EndpointPath,
): RouteResolution {
  if (config.issuerMode !== ISSUER_MODE_ROUTE) {
    return { value: config.issuerURL, failure: null };
  }
  return frontChannelRouteResource(config, ctx, endpoint);
}

function frontChannelCallbackURL(
  config: NormalizedConfig,
  ctx: Context,
): RouteResolution {
  try {
    return {
      value: buildAbsoluteURL(config, ctx, config.upstreamCallbackPath),
      failure: null,
    };
  } catch (err) {
    const failure = metadataRequestFailure(err);
    if (failure !== null) {
      return { value: "", failure };
    }
    throw err;
  }
}

function endpointPathFromRecord(record: TransactionRecord): EndpointPath {
  return {
    kind: record.endpointKind as EndpointKind,
    clientNamespace: record.clientNamespace,
    partnerId: record.partnerId,
    agentId: record.agentId,
  };
}

/**
 * Reports whether the request redirect URI matches one of the client's
 * registered URIs exactly, allowing RFC 8252 §7.3 loopback port flexibility
 * only.
 */
function registeredRedirectURI(
  registered: string[],
  requested: string,
): boolean {
  if (requested.trim() === "") {
    return false;
  }
  for (const candidate of registered) {
    if (candidate === requested) {
      return true;
    }
    if (loopbackRedirectMatch(candidate, requested)) {
      return true;
    }
  }
  return false;
}

/**
 * Allows the ephemeral-port form of RFC 8252 §7.3: a loopback redirect URI
 * matches on scheme, host, path, query and fragment while the port alone is free
 * to differ — or to be absent on either side — because a native client obtains
 * its loopback port from the OS at request time. The port is therefore the only
 * component excluded from the comparison, so the match never widens beyond the
 * client's own registered loopback redirect: the host must be the same loopback
 * host and the scheme/path/query/fragment must match exactly (DESIGN §8.1,
 * "loopback port flexibility only").
 */
function loopbackRedirectMatch(registered: string, requested: string): boolean {
  const registeredURL = parseAbsoluteURL(registered);
  if (registeredURL === null) {
    return false;
  }
  const requestedURL = parseAbsoluteURL(requested);
  if (requestedURL === null) {
    return false;
  }
  if (
    !isLoopbackRedirectHost(registeredURL.decodedHostname) ||
    !isLoopbackRedirectHost(requestedURL.decodedHostname)
  ) {
    return false;
  }
  if (
    registeredURL.decodedHostname.toLowerCase() !==
    requestedURL.decodedHostname.toLowerCase()
  ) {
    return false;
  }
  if (
    registeredURL.scheme !== requestedURL.scheme ||
    registeredURL.path !== requestedURL.path
  ) {
    return false;
  }
  if (
    registeredURL.search !== requestedURL.search ||
    registeredURL.hash !== requestedURL.hash
  ) {
    return false;
  }
  return true;
}

function isLoopbackRedirectHost(hostname: string): boolean {
  const value = hostname.toLowerCase();
  return value === "127.0.0.1" || value === "::1" || value === "localhost";
}

/**
 * Reports whether a PKCE challenge is the RFC 7636 S256 shape: 43 base64url
 * characters.
 */
function validS256Challenge(challenge: string): boolean {
  if (challenge.length !== 43) {
    return false;
  }
  for (let index = 0; index < challenge.length; index += 1) {
    const code = challenge.charCodeAt(index);
    const base64url =
      (code >= 0x41 && code <= 0x5a) ||
      (code >= 0x61 && code <= 0x7a) ||
      (code >= 0x30 && code <= 0x39) ||
      code === 0x2d ||
      code === 0x5f;
    if (!base64url) {
      return false;
    }
  }
  return true;
}

/**
 * Clamps a client request to the route scope set: an absent request takes the
 * route set, a present one is intersected with it in route order, and a request
 * that survives to nothing fails closed instead of silently broadening to the
 * route set.
 */
function clampRequestedScopes(
  requested: string[],
  allowed: string[],
): { value: string[]; ok: boolean } {
  if (requested.length === 0) {
    return { value: [...allowed], ok: true };
  }
  const wanted = new Set<string>();
  for (const raw of requested) {
    for (const value of String(raw).split(/\s+/u)) {
      if (value !== "") {
        wanted.add(value);
      }
    }
  }
  const clamped = allowed.filter((value) => wanted.has(value));
  if (clamped.length === 0) {
    return { value: [], ok: false };
  }
  return { value: clamped, ok: true };
}

function facadeScopeFingerprint(scopes: string[]): string {
  return hashKey([...scopes].sort().join(" "));
}

/**
 * Reports whether a client the registration handler bound to one advertising
 * route is being presented at another (DESIGN §8.3, THREAT_MODEL T5). The bound
 * route is the route resource `frontChannelRouteResource` derives, so the
 * comparison is exact and no route can be reached by a generalized or prefix
 * match. A record that carries no bound route was pre-registered by the
 * application and is never refused. Both callers render a refused record with the
 * same invalid_client response an unknown client gets, so the response is never
 * an oracle for which route a client registered at and never names a route.
 */
function clientBoundRouteRefused(
  client: ClientRecord,
  routeResource: string,
): boolean {
  const boundRoute = (client.boundRoute ?? "").trim();
  return boundRoute !== "" && boundRoute !== routeResource;
}

/**
 * Renders a facade rejection that never redirects (DESIGN §8.1/§8.2): the fixed
 * error vocabulary, no upstream material, and no cacheable representation.
 */
function facadeErrorPage(status: number, code: string): Response {
  const body = Buffer.from(
    JSON.stringify({
      error: code,
      error_description: FRONT_CHANNEL_ERROR_DESCRIPTIONS[code] ?? "",
    }),
    "utf8",
  );
  return {
    status,
    headers: {
      "content-type": ["application/json; charset=utf-8"],
      "cache-control": ["no-store"],
      pragma: ["no-cache"],
    },
    cookies: [],
    body,
    isBase64: false,
  };
}

/**
 * The gateway-class provider failure (DESIGN §8.2): a distinct 502 carrying
 * upstream_error, never the facade's 400 vocabulary.
 */
function facadeUpstreamErrorPage(): Response {
  return facadeErrorPage(502, "upstream_error");
}

/**
 * Sends an authorization error back to the client's validated redirect URI,
 * carrying the fixed error code, the client's own state, and the client-facing
 * RFC 9207 iss (FRAMEWORK_VS_POLICY row 1).
 */
function facadeClientErrorRedirect(
  redirectURI: string,
  issuer: string,
  clientState: string,
  code: string,
): Response {
  const values = new Map<string, string>();
  values.set("error", code);
  values.set("iss", issuer);
  const description = FRONT_CHANNEL_ERROR_DESCRIPTIONS[code];
  if (description !== undefined && description !== "") {
    values.set("error_description", description);
  }
  if (clientState !== "") {
    values.set("state", clientState);
  }
  return facadeClientRedirect(redirectURI, values);
}

/**
 * Appends values to the client's redirect URI without rewriting the URI itself,
 * so the redirect target stays byte-identical to the registered value.
 */
function facadeClientRedirect(
  target: string,
  values: Map<string, string>,
): Response {
  let location = target;
  const encoded = encodeValues(values);
  if (encoded !== "") {
    const separator = location.includes("?") ? "&" : "?";
    location += `${separator}${encoded}`;
  }
  return {
    status: 302,
    headers: {
      location: [location],
      "cache-control": ["no-store"],
      pragma: ["no-cache"],
    },
    cookies: [],
    body: Buffer.alloc(0),
    isBase64: false,
  };
}

/** Sends the browser to the upstream authorize URL. */
function facadeUpstreamRedirect(target: string): Response {
  return {
    status: 302,
    headers: {
      location: [target],
      "cache-control": ["no-store"],
      pragma: ["no-cache"],
    },
    cookies: [],
    body: Buffer.alloc(0),
    isBase64: false,
  };
}

/** Encodes values the way Go's url.Values.Encode does: sorted by key. */
function encodeValues(values: Map<string, string>): string {
  const params = new URLSearchParams();
  for (const key of [...values.keys()].sort()) {
    params.set(key, values.get(key) ?? "");
  }
  return params.toString();
}

function firstQueryValue(
  query: Record<string, string[]>,
  name: string,
): string {
  const values = query[name];
  if (values === undefined || values.length === 0) {
    return "";
  }
  return values[0] ?? "";
}

/**
 * Parses a form-encoded body the way Go's url.ParseQuery does: an unescaped
 * ";" or a malformed percent escape fails the whole parse, so the facade can
 * answer invalid_request instead of reading a half-decoded form.
 */
function parseFormQuery(raw: string): Map<string, string[]> | null {
  const form = new Map<string, string[]>();
  if (raw === "") {
    return form;
  }
  for (const segment of raw.split("&")) {
    if (segment === "") {
      continue;
    }
    if (segment.includes(";")) {
      return null;
    }
    const separator = segment.indexOf("=");
    const rawKey = separator >= 0 ? segment.slice(0, separator) : segment;
    const rawValue = separator >= 0 ? segment.slice(separator + 1) : "";
    const key = queryUnescapeGo(rawKey);
    if (key === null) {
      return null;
    }
    const value = queryUnescapeGo(rawValue);
    if (value === null) {
      return null;
    }
    const values = form.get(key);
    if (values === undefined) {
      form.set(key, [value]);
    } else {
      values.push(value);
    }
  }
  return form;
}

function formGet(form: Map<string, string[]>, name: string): string {
  const values = form.get(name);
  if (values === undefined || values.length === 0) {
    return "";
  }
  return values[0] ?? "";
}

/**
 * Percent-decodes one form component the way Go's QueryUnescape does: "+" is a
 * space and a malformed "%" escape is an error. The result is a byte string
 * (one code unit per decoded byte), so it round-trips Go's raw-byte semantics.
 */
function queryUnescapeGo(value: string): string | null {
  let out = "";
  let index = 0;
  while (index < value.length) {
    const ch = value.charAt(index);
    if (ch === "%") {
      if (index + 2 >= value.length) {
        return null;
      }
      const hex = value.slice(index + 1, index + 3);
      if (!HEX_PAIR.test(hex)) {
        return null;
      }
      out += String.fromCharCode(Number.parseInt(hex, 16));
      index += 3;
      continue;
    }
    if (ch === "+") {
      out += " ";
      index += 1;
      continue;
    }
    out += ch;
    index += 1;
  }
  return out;
}

/**
 * Reports one sweep deferral. Every deferred tick emits exactly one
 * `state_failure` event carrying the deferred reason, including a family the
 * sweeper could not read: a silent deferral is indistinguishable from a sweep
 * that never ran, so an alarm or soak that counts route refresh events alone
 * could not see an inert sweeper (issue #1283). A deferral resolves no record,
 * so the event carries the reason and the instant only -- no handle or family
 * hash is invented for it.
 */
function emitSweepStateFailure(
  front: FrontChannelConfig,
  at: Date,
  reason: string,
): void {
  const event = routeRefreshEventFor(
    ROUTE_REFRESH_EVENT_STATE_FAILURE,
    at,
    null,
  );
  event.reason = reason;
  emitRouteRefresh(front, event);
}

/**
 * Rotates the live head of one refresh family out of band, so a scheduled
 * trigger (a worker function, a cron entry, a batch invocation) keeps
 * credentials fresh without reimplementing the facade's rotation. It is the
 * exported sweep entrypoint of the rotation-recovery contract's facade rule
 * (theorycloud_refresh_rotation_recovery.v0.1 R7): the same store SPI, the same
 * lock, the same rotation transaction, and the same encoded policy the request
 * path uses.
 *
 * The caller decides which families are due: a scheduler that owns the
 * access-token expiry knows it better than the broker record.
 *
 * # Concurrency contract
 *
 * A sweep-driven rotation is an ordinary rotation competitor, never a second
 * authority over the family:
 *
 * 1. Exclusive lock. The sweep takes the same per-record lock the request path
 *    takes (acquireLock with the version it read) before any upstream call. A
 *    held lock, a lock the sweep cannot take, or a version that moved since the
 *    head was read resolves to `deferred`: no upstream call, no state change, no
 *    family effect. The caller retries on its next tick.
 * 2. Exactly one winner. The rotation commits through the same rotateFamily
 *    transaction, which re-checks the lock owner, the expected version, the
 *    family and generation bindings, and successor uniqueness. A loser (the
 *    request path rotated first, the lock expired, the family was revoked) gets a
 *    typed transient result and never mints a successor: nothing is minted unless
 *    every write landed.
 * 3. The loser keeps working. A request-path presentation racing a committed
 *    sweep rotation finds its handle grace-marked and is served the stored
 *    successor body, or — past the grace window — has the family's new live head
 *    rotated for it. A sweep racing a committed request-path rotation defers and
 *    reads the new head on its next tick. Neither order is family-affecting.
 * 4. The sweep never revokes. Continuity maintenance is not a revocation trigger
 *    (contract R5). A contract-terminal upstream verdict observed by the sweep
 *    releases the lock and returns `terminal_verdict`, leaving the family intact:
 *    revocation and its receipt stay on the request path, where the client-facing
 *    verdict is rendered and lineage is verified.
 * 5. It is bounded. The upstream call carries the same encoded
 *    `refreshBudgetSeconds` as the request path, which stays below the broker lock
 *    TTL, so a sweep can never outlive the lock it holds.
 */
export class RefreshSweeper {
  private readonly front: FrontChannelConfig;
  private readonly now: () => Date;

  constructor(config: RefreshSweepConfig) {
    const policy = normalizeRouteRefreshPolicy(config.policy);
    validateFrontChannelStores(config.stores);
    validateRouteRefreshBudgetTransport(policy, config.provider);
    this.front = {
      provider: config.provider,
      stores: config.stores,
      upstreamClientID: "",
      upstreamIssuer: "",
      lifecycleScopes: [],
      providerHints: null,
      policy,
      events: config.events ?? null,
    };
    this.now = config.now ?? (() => new Date());
  }

  /** Rotates the live head of one family. Never revokes; see the class docs. */
  async sweepFamily(familyHash: string): Promise<RefreshSweepResult> {
    const trimmed = (familyHash ?? "").trim();
    if (trimmed === "") {
      throw new Error(`${ERROR_PREFIX} refresh sweep requires a family hash`);
    }
    const front = this.front;
    const now = this.now();
    const result: RefreshSweepResult = {
      outcome: "deferred",
      familyHash: trimmed,
    };
    const familyStore = front.stores
      .routeRefreshBroker as Partial<RouteRefreshBrokerTransactionalFamilyStore>;
    if (typeof familyStore.listFamily !== "function") {
      result.deferredReason = ROUTE_REFRESH_REASON_FAMILY_STATE_UNAVAILABLE;
      emitSweepStateFailure(
        front,
        now,
        ROUTE_REFRESH_REASON_FAMILY_STATE_UNAVAILABLE,
      );
      return result;
    }
    let members: RouteRefreshBrokerRecord[];
    try {
      members = await familyStore.listFamily(trimmed);
    } catch {
      result.deferredReason = ROUTE_REFRESH_REASON_FAMILY_STATE_UNAVAILABLE;
      emitSweepStateFailure(
        front,
        now,
        ROUTE_REFRESH_REASON_FAMILY_STATE_UNAVAILABLE,
      );
      return result;
    }
    const head = liveFamilyHead(members);
    if (head === null) {
      result.outcome = members.some((member) => member.status !== "revoked")
        ? "no_live_head"
        : "revoked_family";
      return result;
    }
    result.presentedHandleHash = head.handleHash;
    result.chainGeneration = head.chainGeneration ?? 0;

    let locked: RouteRefreshBrokerRecord;
    try {
      locked = await front.stores.routeRefreshBroker.acquireLock(
        head.handleHash,
        newOpaqueToken(),
        head.version,
      );
    } catch (err) {
      return this.deferredLock(result, err, now);
    }
    const lockEvent = routeRefreshEventFor(
      ROUTE_REFRESH_EVENT_LOCK_ACQUIRED,
      now,
      head,
    );
    lockEvent.statusTo = "refreshing";
    emitRouteRefresh(front, lockEvent);

    const attempted = await takeRotationIntentAt(front, locked, now);
    if (attempted.error !== null) {
      await releaseRefreshLock(front, head, locked);
      result.deferredReason = ROUTE_REFRESH_REASON_REWRITE_FAILURE;
      emitSweepStateFailure(front, now, ROUTE_REFRESH_REASON_REWRITE_FAILURE);
      return result;
    }
    const intent = attempted.record;
    let upstream: TokenSet;
    try {
      upstream = await refreshUpstream(front, intent);
    } catch (err) {
      const errorClass: ProviderErrorClass =
        err instanceof ProviderError
          ? err.errorClass
          : "temporarily_unavailable";
      await releaseRefreshLock(front, head, locked);
      result.upstreamClass = errorClass;
      const failure = routeRefreshEventFor(
        ROUTE_REFRESH_EVENT_STATE_FAILURE,
        now,
        head,
      );
      failure.reason = ROUTE_REFRESH_REASON_UPSTREAM_REJECTED;
      failure.upstreamClass = errorClass;
      emitRouteRefresh(front, failure);
      if (errorClass === "invalid_grant") {
        // Contract-terminal verdict: reported, never acted on here.
        result.outcome = "terminal_verdict";
        return result;
      }
      result.deferredReason = ROUTE_REFRESH_REASON_UPSTREAM_REJECTED;
      return result;
    }
    const handle = newOpaqueToken();
    const successor = successorBrokerRecord(head, handle, upstream);
    const body = Buffer.from(
      JSON.stringify(successorTokenPayload(upstream, handle)),
      "utf8",
    );
    const rotateFamily = familyStore.rotateFamily;
    if (typeof rotateFamily !== "function") {
      await releaseRefreshLock(front, head, locked);
      result.deferredReason = ROUTE_REFRESH_REASON_FAMILY_STATE_UNAVAILABLE;
      emitSweepStateFailure(
        front,
        now,
        ROUTE_REFRESH_REASON_FAMILY_STATE_UNAVAILABLE,
      );
      return result;
    }
    try {
      await rotateFamily.call(familyStore, {
        presentedHandleHash: intent.handleHash,
        lockOwner: intent.refreshLockOwner ?? "",
        expectedVersion: intent.version,
        successor,
        graceRefreshResponse: body.toString("utf8"),
        graceExpiresAt: new Date(
          now.getTime() + front.policy.graceWindowSeconds * 1000,
        ),
        graceAccessTokenExpiresAt: new Date(
          now.getTime() + accessTokenLifetimeMilliseconds(upstream),
        ),
      });
    } catch (err) {
      return this.deferredRotation(result, head, locked, err, now);
    }
    result.outcome = "rotated";
    result.successorHandleHash = successor.handleHash;
    result.chainGeneration = successor.chainGeneration ?? 0;
    const event = routeRefreshEventFor(
      ROUTE_REFRESH_EVENT_REFRESHED,
      now,
      head,
    );
    event.statusFrom = "refreshing";
    event.statusTo = "active";
    event.successorHandleHash = successor.handleHash;
    event.familyHash = successor.familyHash ?? "";
    event.chainGeneration = successor.chainGeneration ?? 0;
    event.previousUpstreamRefreshTokenHash = head.upstreamRefreshTokenHash;
    event.upstreamRefreshTokenHash = successor.upstreamRefreshTokenHash;
    emitRouteRefresh(front, event);
    return result;
  }

  private deferredLock(
    result: RefreshSweepResult,
    err: unknown,
    at: Date,
  ): RefreshSweepResult {
    if (err instanceof BrokerRevokedError) {
      result.outcome = "revoked_family";
      return result;
    }
    if (
      err instanceof BrokerNotFoundError ||
      err instanceof BrokerExpiredError
    ) {
      result.outcome = "no_live_head";
      return result;
    }
    result.outcome = "deferred";
    if (
      err instanceof BrokerLockedError ||
      err instanceof BrokerVersionConflictError
    ) {
      result.deferredReason = ROUTE_REFRESH_REASON_LOCK_CONTENTION;
    } else if (
      err instanceof BrokerFamilyStateUnavailableError ||
      err instanceof BrokerFamilyMismatchError ||
      err instanceof BrokerLegacyLineageUnsupportedError
    ) {
      result.deferredReason = ROUTE_REFRESH_REASON_FAMILY_STATE_UNAVAILABLE;
    } else {
      result.deferredReason = ROUTE_REFRESH_REASON_STORE_FAILURE;
    }
    emitSweepStateFailure(this.front, at, result.deferredReason);
    return result;
  }

  private async deferredRotation(
    result: RefreshSweepResult,
    head: RouteRefreshBrokerRecord,
    locked: RouteRefreshBrokerRecord,
    err: unknown,
    at: Date,
  ): Promise<RefreshSweepResult> {
    await releaseRefreshLock(this.front, head, locked);
    if (err instanceof BrokerRevokedError) {
      result.outcome = "revoked_family";
      return result;
    }
    result.outcome = "deferred";
    if (
      err instanceof BrokerLockedError ||
      err instanceof BrokerVersionConflictError ||
      err instanceof BrokerSuccessorExistsError
    ) {
      result.deferredReason = ROUTE_REFRESH_REASON_LOCK_CONTENTION;
    } else if (
      err instanceof BrokerFamilyStateUnavailableError ||
      err instanceof BrokerFamilyMismatchError ||
      err instanceof BrokerLegacyLineageUnsupportedError
    ) {
      result.deferredReason = ROUTE_REFRESH_REASON_FAMILY_STATE_UNAVAILABLE;
    } else {
      result.deferredReason = ROUTE_REFRESH_REASON_REWRITE_FAILURE;
    }
    emitSweepStateFailure(this.front, at, result.deferredReason);
    return result;
  }
}

/** Configures a {@link RefreshSweeper}. */
export interface RefreshSweepConfig {
  /** Makes the upstream refresh call. */
  provider: Provider;
  /** The broker store the rotation transacts through; needs the family capability. */
  stores: Stores;
  /** The encoded route refresh policy: grace window, upstream budget, handle TTL. */
  policy: RouteRefreshPolicy;
  /**
   * Optionally receives the same schema-redacted route refresh telemetry. A
   * rotation reports `lock_acquired` and `refreshed`; every deferral reports
   * `state_failure` with the `deferredReason` the result carries, including a
   * family the sweeper could not read. It never reports a reuse or revocation
   * class.
   */
  events?: RouteRefreshEventHook;
  /** The sweeper's clock for the stored deadlines and event instants. */
  now?: () => Date;
}

/** The closed result vocabulary of one `sweepFamily` call. */
export type RefreshSweepOutcome =
  | "rotated"
  | "deferred"
  | "terminal_verdict"
  | "revoked_family"
  | "no_live_head";

/** One sweep result. It carries hashes and a generation only. */
export interface RefreshSweepResult {
  outcome: RefreshSweepOutcome;
  familyHash: string;
  presentedHandleHash?: string;
  successorHandleHash?: string;
  chainGeneration?: number;
  deferredReason?: string;
  upstreamClass?: string;
}
