"""MCP OAuth facade route registrar.

Python port of the Go ``runtime/mcpfacade`` package and the verified
TypeScript port in ``ts/src/mcpfacade.ts``. The helper owns composition only:
every OAuth behavior (authorize, token, registration, callback) stays
application-owned and is mounted through handler factories.

Registration fails closed before any route is added: the configuration, the
transport-posture pairing, the derived route inventory, and the route
registrations are all validated first, so a rejected configuration leaves the
target app untouched.
"""

from __future__ import annotations

import base64
import contextlib
import hmac
import ipaddress
import json as jsonlib
import re
import secrets
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass, field, replace
from datetime import datetime, timedelta
from typing import Any, cast
from urllib.parse import quote_plus

from apptheory.app import App, Handler, RouteGuard, SecureApp, _resolve, create_app
from apptheory.cloudfront import origin_url
from apptheory.context import Context
from apptheory.errors import AppTheoryError
from apptheory.mcproutes import (
    CONTRACT_VERSION,
    ISSUER_MODE_FAMILY,
    ISSUER_MODE_ROUTE,
    PARAM_AGENT_ID,
    PARAM_CLIENT_NAMESPACE,
    PARAM_PARTNER_ID,
    EndpointPath,
    authorization_server_path_for_resource_path,
    callback_path_for_configured_path,
    parse_mcp_path,
    resource_path_from_protected_resource_path,
    supported_endpoint_templates,
    supported_issuer_modes,
    supported_oauth_discovery_templates,
    supported_oauth_facade_templates,
)
from apptheory.oauth import (
    ERROR_INVALID_GRANT,
    ERROR_TEMPORARILY_UNAVAILABLE,
    ERROR_UPSTREAM,
    AuthorizationRequest,
    CodeExchangeRequest,
    Provider,
    ProviderError,
    RefreshRequest,
    RequireBearerTokenOptions,
    Stores,
    TokenExpectations,
    TokenSet,
    canonical_resource_url,
    canonicalize_issuer_url,
    new_pkce_code_verifier,
    pkce_challenge_s256,
    pkce_verify_s256,
    require_bearer_token_guard,
)
from apptheory.oauth.store import (
    STATUS_ACTIVE,
    STATUS_EXPIRED,
    STATUS_ISSUED,
    STATUS_REFRESHING,
    STATUS_REVOKED,
    AuthorizationCodeRecord,
    AuthorizationCodeStore,
    BrokerExpiredError,
    BrokerFamilyExistsError,
    BrokerFamilyMismatchError,
    BrokerFamilyStateUnavailableError,
    BrokerLegacyLineageUnsupportedError,
    BrokerLockedError,
    BrokerRevokedError,
    BrokerSuccessorExistsError,
    BrokerVersionConflictError,
    ClientRecord,
    ClientStore,
    RateLimitBucketKey,
    RateLimitStore,
    RouteRefreshBrokerRecord,
    RouteRefreshBrokerStore,
    RouteRefreshFamilyRotation,
    TransactionCapacityExceededError,
    TransactionRecord,
    TransactionStore,
    hash_key,
)
from apptheory.response import Response, normalize_response
from apptheory.secure_types import AuthPosture, SecureRoute, authenticated, public

_HTTPS_SCHEME = "https"
_HTTP_SCHEME = "http"

# URLMode selects the source of absolute URLs in facade metadata documents.
#
# URL_MODE_PUBLIC_BASE_URL uses FacadeConfig.public_base_url fixed at
# registration time; URL_MODE_REQUEST_HOST derives the origin from each
# normalized request.
URL_MODE_PUBLIC_BASE_URL = "public_base_url"
URL_MODE_REQUEST_HOST = "request_host"

# TRANSPORT_POSTURES is the closed transport-posture vocabulary.
TRANSPORT_POSTURES: tuple[str, ...] = ("iam", "jwt", "runtime-bearer", "none-public")

# ORIGIN_REACHABILITIES is the closed direct-origin posture vocabulary. It
# mirrors the CDK construct's AppTheoryMcpOriginReachability decision, so one
# application-owned constant can feed both the construct prop and this config.
# Only "fronted" changes runtime behavior: "disabled" and "locked" are enforced
# at the edge, where the construct proves them, and are recorded here so the
# runtime can refuse a contradictory front-door declaration.
ORIGIN_REACHABILITIES: tuple[str, ...] = ("disabled", "locked", "fronted")


@dataclass(slots=True)
class FrontDoorVerification:
    """The app-owned front-door header verified under ``origin_reachability="fronted"``.

    The front door (for example an application-owned CloudFront distribution
    whose origin is the execute-api hostname) injects ``header_name``:
    ``secret_value`` on every origin request. Three copies of that value must
    come from one application-owned constant — the CDK construct prop (digest
    only), the distribution's origin custom-header configuration, and this
    config — because the runtime shares routes with the construct, never
    configuration environment variables.
    """

    # ``header_name`` is the origin request header the front door injects. 1 to
    # 64 characters of ``[A-Za-z0-9-]``, and never a request header that rewrites
    # the origin contract.
    header_name: str
    # ``secret_value`` is the literal header value. 32 to 128 characters of
    # ``[A-Za-z0-9._~-]``. It is compared in constant time on every request and
    # never appears in a response. Mutually exclusive with
    # ``secret_parameter_name``.
    secret_value: str | None = None
    # ``secret_parameter_name`` is the well-known, stage-qualified SSM parameter
    # that holds the header value, mutually exclusive with ``secret_value``. A
    # fully qualified name from ``/``, at most 1011 characters and fifteen
    # levels, in the ``[A-Za-z0-9_.-/]`` alphabet a CloudFormation ``ssm``
    # dynamic reference accepts, and never in the reserved ``aws``/``ssm``
    # hierarchy. The value is read lazily in the request path -- never by a
    # background timer -- cached for ``front_door_secret_ttl_seconds``, and
    # re-read on a verification mismatch, so a rotation takes effect without a
    # redeploy. An unreadable parameter refuses every derived route with
    # ``403 app.forbidden``.
    secret_parameter_name: str | None = None


# DEFAULT_FRONT_DOOR_SECRET_TTL_SECONDS is how long a front-door secret read
# from Parameter Store is reused in one execution environment when
# ``FacadeConfig.front_door_secret_ttl_seconds`` is unset.
DEFAULT_FRONT_DOOR_SECRET_TTL_SECONDS = 300.0

# MAX_FRONT_DOOR_SECRET_TTL_SECONDS is the largest accepted cache lifetime. A
# longer cache would let a rotated-out value stay accepted for longer than the
# documented rotation window.
MAX_FRONT_DOOR_SECRET_TTL_SECONDS = 3600.0

# _FRONT_DOOR_SECRET_REFRESH_FLOOR_SECONDS bounds how often a mismatching request
# may force a Parameter Store read: a rotated value is picked up within this
# window, and a caller sending bogus headers cannot drive one read per request.
_FRONT_DOOR_SECRET_REFRESH_FLOOR_SECONDS = 1.0


class _FrontDoorSecretUnavailable(Exception):
    """A front-door parameter that cannot be read, or carries an unusable value."""


# METADATA_VARY_HEADER is the exact Vary header advertised by every facade
# metadata response, matching the Go and TypeScript runtimes.
METADATA_VARY_HEADER = (
    "Host, X-Forwarded-Host, X-AppTheory-Original-Host, X-FaceTheory-Original-Host, "
    "Forwarded, CloudFront-Forwarded-Proto, X-Forwarded-Proto"
)

_ERROR_PREFIX = "AppTheoryMcpFacade:"
_MCP_METHODS = ("POST", "GET", "DELETE")
# The surface ``SecureApp.websocket`` declares for its WebSocket routes: the one
# secure surface that is not on the shared router, so the secure preflight
# excludes it when it looks for a collision with a route the caller's app
# already declares. Every other surface SecureApp exposes — ``http`` and
# ``appsync`` — mounts on the shared router and is compared.
_SECURE_WEBSOCKET_SURFACE = "websocket"
_METADATA_REQUEST_BODY = b'{"error":"invalid_request_host"}'

# Status values the front channel writes into the store records it mints.
_FRONT_CHANNEL_TRANSACTION_STATUS_PENDING = "pending"

# Bounds every front-channel POST body before it is parsed. The bound is a
# framework default, deliberately not a FacadeConfig field or an environment
# variable, so no adopter can widen the door; it applies to the raw request
# bytes and a body strictly larger than it fails closed with invalid_request.
# The token endpoint consumes it today and the DCR JSON body will inherit the
# same bound, so the name stays endpoint-neutral.
_FRONT_CHANNEL_MAX_REQUEST_BODY_BYTES = 16384

# The hex digits Go's url.QueryUnescape accepts inside a %XX escape.
_HEX_DIGITS = frozenset("0123456789abcdefABCDEF")

# _FACADE_ERROR_DESCRIPTIONS is the closed, fixed client-facing error vocabulary
# of the front channel (DESIGN section 8). Every rejection of one error code
# carries the same description, so the response never distinguishes an unknown
# key from a used one (THREAT_MODEL cross-cutting: no oracle).
_FACADE_ERROR_DESCRIPTIONS: dict[str, str] = {
    "invalid_client": "the client is not registered",
    "invalid_request": "the request is missing or has an invalid parameter",
    "invalid_target": "the resource is not the resource this route authorizes",
    "invalid_grant": "the grant is invalid, expired, or already used",
    "invalid_scope": "the requested scope is not exactly the granted scope set",
    "unsupported_grant_type": "the grant type is not supported",
    "upstream_error": "the upstream authorization server could not complete the request",
    "temporarily_unavailable": "the token endpoint is temporarily unavailable",
}

# The brokered refresh framework defaults (DESIGN section 8.4 mechanic 4,
# THREAT_MODEL T6, operator ruling R3). Every value below is a framework
# constant: deliberately not an environment variable, so no adopter can widen
# the door and Go, TypeScript, and Python can only agree on one number set. The
# handle lifetime, grace window, and reuse rate ceiling are the configured
# :class:`RouteRefreshPolicy`, not constants.
#
# _FRONT_CHANNEL_MAX_REFRESH_HANDLE_BYTES bounds the presented route handle in
# bytes, checked before any other work. The framework mints a handle as 32 random
# bytes (43 base64url characters), so 512 is far above every legitimate handle
# while still bounding an unauthenticated caller's payload.
_FRONT_CHANNEL_MAX_REFRESH_HANDLE_BYTES = 512

# ROUTE_REFRESH_MIN_HANDLE_TTL_SECONDS is the shortest accepted handle lifetime.
# A shorter local policy defeats the lazy-refresh client the mechanism exists
# for, and is far below every upstream access-token lifetime the facade is known
# to front.
ROUTE_REFRESH_MIN_HANDLE_TTL_SECONDS = 60

# ROUTE_REFRESH_MAX_HANDLE_TTL_SECONDS is the longest accepted handle lifetime:
# thirty days, equal to the verified upstream refresh-family inactivity default.
# A ceiling above it would violate the design's min-of rule (route handle
# lifetime <= upstream refresh-token lifetime).
ROUTE_REFRESH_MAX_HANDLE_TTL_SECONDS = 30 * 24 * 60 * 60

# DEFAULT_REFRESH_GRACE_WINDOW_SECONDS is the lost-response replay window a
# policy that does not state one selects. It is the pinned maximum, widened from
# the original thirty seconds, so a lazy client that retries a dropped rotation
# response inside two minutes recovers without a second upstream call.
DEFAULT_REFRESH_GRACE_WINDOW_SECONDS = 120

# MAX_REFRESH_GRACE_WINDOW_SECONDS is the hard bound on the lossless replay
# carve-out.
MAX_REFRESH_GRACE_WINDOW_SECONDS = 120

# MIN_REFRESH_REUSE_RATE_CEILING is the smallest accepted per-family hourly
# budget of beyond-grace access-token-only serves. The documented referent for
# the floor is the benign dual-session cadence: two sessions rotating about four
# times an hour produce roughly eight presentations, so a ceiling at or below
# eight would throttle the race it protects.
MIN_REFRESH_REUSE_RATE_CEILING = 9

# MAX_REFRESH_REUSE_RATE_CEILING caps the configured budget so no deployment can
# turn the throttle into an unbounded access-token harvest path.
MAX_REFRESH_REUSE_RATE_CEILING = 120

# DEFAULT_REFRESH_BUDGET_SECONDS is the upstream refresh-call budget a policy
# that does not state one selects. It is the hardened upstream HTTP deadline the
# adapter already used, so an unchanged configuration keeps exactly that bound.
DEFAULT_REFRESH_BUDGET_SECONDS = 10

# MIN_REFRESH_BUDGET_SECONDS is the shortest accepted upstream refresh budget.
MIN_REFRESH_BUDGET_SECONDS = 1

# REFRESH_BUDGET_LOCK_MARGIN_SECONDS is the headroom the budget must leave inside
# the broker lock TTL so the winner can still commit its rotation before the lock
# it holds expires.
REFRESH_BUDGET_LOCK_MARGIN_SECONDS = 3

# MAX_REFRESH_BUDGET_SECONDS is the longest accepted upstream refresh budget: the
# reference broker lock TTL (15 s) less the commit margin.
MAX_REFRESH_BUDGET_SECONDS = 15 - REFRESH_BUDGET_LOCK_MARGIN_SECONDS

# REFRESH_REUSE_RATE_WINDOW_SECONDS is the fixed window of the per-family reuse
# budget.
REFRESH_REUSE_RATE_WINDOW_SECONDS = 3600

# REFRESH_REUSE_RATE_OPERATION is the rate-limit operation the reuse budget is
# counted under.
REFRESH_REUSE_RATE_OPERATION = "route_refresh_reuse_depth1"

# REFRESH_CHAIN_ROOT_GENERATION is the generation of a handle the facade mints
# as the root of a new refresh family. Every successor records the presented
# generation plus one, so depth relative to the head is arithmetic.
REFRESH_CHAIN_ROOT_GENERATION = 1

# _REFRESH_COALESCE_WAIT_CAP_SECONDS bounds how long a caller that lost the
# refresh lock race waits for the winner's rotation before being told to retry.
# It is the operational backpressure bound of ruling R2 and is deliberately
# shorter than the broker's lock TTL (``UTC_NOW_LOCK_TTL_SECONDS``, 15 s), so a
# waiter can never outlive the lock it is waiting on and steal it.
_REFRESH_COALESCE_WAIT_CAP_SECONDS = 3.0

# The shortest remaining access-token lifetime a replayed grace body may report.
# A stored body whose access token has less than this left is never replayed: the
# facade rotates a fresh one instead. It exists because the defect this policy
# replaces handed a client an access token 300 ms before the resource refused it,
# and a credential the facade issues must be accepted for at least the lifetime
# it reports.
_REFRESH_CREDENTIAL_FLOOR_SECONDS = 5.0

# How many stored successor links the legacy migration follows before giving up.
# A v6.4.0-era chain can be long, and the walk only ever follows server-written
# bodies, so the bound is a corruption guard rather than a security decision.
_LEGACY_LINEAGE_WALK_LIMIT = 64

# _REFRESH_COALESCE_POLL_INTERVAL_SECONDS is how often a waiter re-reads the
# broker record while the lock is held, and how long a version-conflict retry
# waits before re-reading. It is the granularity of the wait, not a security
# decision, and it only has to be small enough that a completed rotation is
# observed well inside the wait cap; crucially it also separates every retry of
# the loop, so a store that keeps returning a stale version cannot turn the
# bounded wait into a tight spin.
_REFRESH_COALESCE_POLL_INTERVAL_SECONDS = 0.05

# _REFRESH_REVOKE_CHAIN_LIMIT bounds the reuse-detection revoke walk of ruling
# R1.4: the walk follows the successor handle each revoked record names, so the
# limit is what keeps a crafted or cyclic stored value from looping. The real
# chain of one facade-opened grant is one link.
_REFRESH_REVOKE_CHAIN_LIMIT = 8

# _REFRESH_RETRY_AFTER_SECONDS is the fixed Retry-After the refresh 503 class
# carries. Unlike the registration endpoint there is no rate-limit window to
# derive a delay from: the caller was refused either because another caller holds
# the in-flight lock or because a store could not answer, and both are worth
# exactly one second of backoff.
_REFRESH_RETRY_AFTER_SECONDS = 1

# The RFC 7636 S256 challenge alphabet (base64url) and the one length the shape
# check accepts.
_S256_CHALLENGE_ALPHABET = frozenset("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_")
_S256_CHALLENGE_LENGTH = 43

# RFC 8252 section 7.3 loopback hosts whose ephemeral port may vary.
_LOOPBACK_HOSTS = frozenset(("127.0.0.1", "::1", "localhost"))

# RFC 7591 DCR framework defaults (DESIGN section 8.3 / THREAT_MODEL T5). They
# are constants, so no adopter can widen the public registration door with a
# FacadeConfig field or an environment variable: every POST /register decision
# is bounded by these fixed values.
#
# _DCR_RATE_LIMIT is the per-route registration budget of one rate-limit window.
# It is deliberately small: a legitimate client registers once, so a caller that
# needs more is abusing the endpoint. The window matches the reference store's
# own default window. _DCR_MAX_REDIRECT_URIS bounds the redirect URI list one
# client may register: a metadata-list bound, not a redirect policy, because each
# entry still has to pass the https-or-loopback rule. _DCR_MAX_CLIENT_NAME_BYTES
# and _DCR_MAX_SCOPE_BYTES bound the two free-text metadata members in UTF-8
# bytes; both are stored for display only and never parsed.
_DCR_RATE_LIMIT = 10
_DCR_RATE_LIMIT_WINDOW_SECONDS = 60
_DCR_MAX_REDIRECT_URIS = 10
_DCR_MAX_CLIENT_NAME_BYTES = 256
_DCR_MAX_SCOPE_BYTES = 1024

# Registration vocabulary. These are the only metadata values the framework
# accepts, so a port cannot widen them by accident. The two names ruff reads as
# credentials are RFC 7591 metadata values, never secrets.
_DCR_TOKEN_ENDPOINT_AUTH_METHOD_NONE = "none"  # noqa: S105
_DCR_GRANT_TYPE_AUTHORIZATION_CODE = "authorization_code"
_DCR_GRANT_TYPE_REFRESH_TOKEN = "refresh_token"  # noqa: S105
_DCR_RESPONSE_TYPE_CODE = "code"

# _DCR_MEMBERS are the RFC 7591 request members the facade reads. Every other
# JSON member of the body is ignored, exactly as RFC 7591 requires: a client that
# sends a member the facade does not understand still registers.
_DCR_MEMBERS = (
    "redirect_uris",
    "token_endpoint_auth_method",
    "grant_types",
    "response_types",
    "client_name",
    "scope",
)
# _DCR_LIST_MEMBERS are the members that decode as a JSON array of strings.
_DCR_LIST_MEMBERS = ("redirect_uris", "grant_types", "response_types")

# _DCR_OPERATION names the rate-limit operation bucket of the registration
# endpoint in the (identifier, resource, operation) rate-limit key.
_DCR_OPERATION = "dcr"

# _DCR_ANONYMOUS_IDENTIFIER is the shared rate-limit bucket identifier used when
# the runtime exposes no provider-derived source IP. An unidentifiable caller gets
# one shared per-route bucket rather than an unmetered one, which is the stricter
# fail-closed choice (THREAT_MODEL T5). It mirrors the transport middleware's
# anonymous identifier.
_DCR_ANONYMOUS_IDENTIFIER = "anonymous"

# _DCR_ERROR_DESCRIPTIONS is the closed, fixed client-facing error vocabulary of
# the registration endpoint (RFC 7591 section 3.2.2 plus the RFC 6749
# temporary-failure class). Every rejection of one error code carries the same
# description, so the response never distinguishes which metadata member failed
# and cannot be used as an oracle. It is deliberately separate from
# _FACADE_ERROR_DESCRIPTIONS: a client that sees one of these codes knows the
# failure came from registration, not from a token request.
_DCR_ERROR_DESCRIPTIONS: dict[str, str] = {
    "invalid_client_metadata": "the client metadata is missing or has an invalid value",
    "invalid_redirect_uri": "the redirect URI is not allowed for a public client",
    "temporarily_unavailable": "the registration endpoint is temporarily unavailable",
}

# HandlerFactory returns an application-owned handler for one endpoint kind.
# Factories run during facade registration, never during request handling.
HandlerFactory = Callable[[str], Handler]


@dataclass(slots=True)
class FacadeCapabilities:
    """RFC 8414 capability lists advertised by the facade.

    ``None`` fields use :func:`default_capabilities`; a configured field
    replaces the default.
    """

    response_types: list[str] | None = None
    grant_types: list[str] | None = None
    token_endpoint_auth_methods: list[str] | None = None
    code_challenge_methods: list[str] | None = None


def default_capabilities() -> FacadeCapabilities:
    """Return the golden-path OAuth capabilities: code responses,
    authorization-code and refresh-token grants, public clients, and S256 PKCE.
    """
    return FacadeCapabilities(
        response_types=["code"],
        grant_types=["authorization_code", "refresh_token"],
        token_endpoint_auth_methods=["none"],
        code_challenge_methods=["S256"],
    )


@dataclass(frozen=True, slots=True)
class RouteRefreshPolicy:
    """The encoded static policy of the brokered route refresh handle.

    It is a :class:`FacadeConfig` field, never an environment variable, and it
    is required whenever the framework-owned front channel is configured: a
    missing or zero value is a registration error, not a silent fallback.

    ``handle_ttl_seconds`` is the local lifetime of a route refresh handle. It
    must lie in ``[ROUTE_REFRESH_MIN_HANDLE_TTL_SECONDS,
    ROUTE_REFRESH_MAX_HANDLE_TTL_SECONDS]``. The store applies it; a broker
    store that reports its own lifetime through
    ``route_refresh_broker_handle_ttl_seconds()`` must agree with it, so a
    deployment cannot declare a long ceiling while its store keeps a short one.

    ``grace_window_seconds`` is the lost-response replay window measured from
    the winning rotation. ``None`` or 0 selects
    ``DEFAULT_REFRESH_GRACE_WINDOW_SECONDS``. Inside the window the rotated
    (previous) handle replays the full stored successor body, including its
    handle material, because that is the lost-response recovery path. The window
    is bounded by ``MAX_REFRESH_GRACE_WINDOW_SECONDS``, and it is exclusive at
    its end: a presentation at exactly ``grace_expires_at`` is beyond grace.

    ``reuse_rate_ceiling`` is retained for configuration compatibility and must
    lie in ``[MIN_REFRESH_REUSE_RATE_CEILING,
    MAX_REFRESH_REUSE_RATE_CEILING]``; no refresh path uses it now that the
    beyond-grace serve was removed.

    ``refresh_budget_seconds`` is the encoded time budget of one upstream
    refresh call. ``None`` or 0 selects ``DEFAULT_REFRESH_BUDGET_SECONDS``; it
    must lie in ``[MIN_REFRESH_BUDGET_SECONDS, MAX_REFRESH_BUDGET_SECONDS]``,
    where the ceiling keeps the budget inside the broker lock TTL it has to
    outlive. It is a configuration field, never an environment variable.
    """

    handle_ttl_seconds: int
    reuse_rate_ceiling: int
    grace_window_seconds: int | None = None
    refresh_budget_seconds: int | None = None


# RouteRefreshEventClass is the closed class vocabulary of the route refresh
# broker telemetry the framework emits: broker issuance, local validation
# rejections, refresh lock acquisition, coalesced service from a stored grace
# response, successful refresh, reuse classification, upstream rejection
# attribution, and broker state failures.
ROUTE_REFRESH_EVENT_ISSUED = "issued"
ROUTE_REFRESH_EVENT_VALIDATION_REJECTED = "validation_rejected"
ROUTE_REFRESH_EVENT_LOCK_ACQUIRED = "lock_acquired"
ROUTE_REFRESH_EVENT_GRACE_SERVED = "grace_served"
ROUTE_REFRESH_EVENT_REFRESHED = "refreshed"
ROUTE_REFRESH_EVENT_REUSE = "reuse"
ROUTE_REFRESH_EVENT_UPSTREAM_REAUTH_REQUIRED = "upstream_reauth_required"
ROUTE_REFRESH_EVENT_STATE_FAILURE = "state_failure"

# Reuse outcomes. They are deliberately distinct from the client-facing
# response, which is the same uniform invalid_grant for every terminal outcome.
ROUTE_REFRESH_OUTCOME_ACCESS_TOKEN_ONLY = "access_token_only"  # noqa: S105 - a telemetry outcome, not a credential
ROUTE_REFRESH_OUTCOME_REVOKED_FAMILY = "revoked_family"
ROUTE_REFRESH_OUTCOME_REVOKED_WALK = "revoked_walk"
ROUTE_REFRESH_OUTCOME_RATE_LIMITED = "rate_limited"
ROUTE_REFRESH_OUTCOME_BINDING_REJECTED = "binding_rejected"
# A stale predecessor presentation served by rotating the family's live head.
# Additive: the client receives fresh credentials and the family is not revoked.
ROUTE_REFRESH_OUTCOME_ROTATED_FROM_HEAD = "rotated_from_head"

# Failure reasons, carried by a validation-rejected or state-failure event.
ROUTE_REFRESH_REASON_HANDLE_MALFORMED = "handle_malformed"
ROUTE_REFRESH_REASON_CLIENT_REJECTED = "client_rejected"
ROUTE_REFRESH_REASON_RECORD_ABSENT = "record_absent"
ROUTE_REFRESH_REASON_RECORD_EXPIRED = "record_expired"
ROUTE_REFRESH_REASON_RECORD_REVOKED = "record_revoked"
ROUTE_REFRESH_REASON_CLIENT_MISMATCH = "client_mismatch"
ROUTE_REFRESH_REASON_RESOURCE_MISMATCH = "resource_mismatch"
ROUTE_REFRESH_REASON_BINDING_REJECTED = "binding_rejected"
ROUTE_REFRESH_REASON_LOCK_CONTENTION = "lock_contention"
ROUTE_REFRESH_REASON_STORE_FAILURE = "store_failure"
ROUTE_REFRESH_REASON_REWRITE_FAILURE = "rewrite_failure"
ROUTE_REFRESH_REASON_FAMILY_REVOKE_UNAVAILABLE = "family_revoke_unavailable"
ROUTE_REFRESH_REASON_FAMILY_REVOKE_FAILED = "family_revoke_failed"
ROUTE_REFRESH_REASON_ALREADY_SERVED = "already_served"
ROUTE_REFRESH_REASON_ROTATED_REUSE = "rotated_reuse"
ROUTE_REFRESH_REASON_LEGACY_LINEAGE = "legacy_lineage_unsupported"
ROUTE_REFRESH_REASON_FAMILY_STATE_UNAVAILABLE = "family_state_unavailable"
# A rotated-away handle presented beyond its grace window. Ordinary client
# behaviour -- a restart with a stale stored copy, a second process on one login,
# a lost response -- produces exactly this presentation, so it is served and
# never treated as theft.
ROUTE_REFRESH_REASON_STALE_PREDECESSOR = "stale_predecessor"
# A family whose live head aged out, leaving no member that can rotate.
# A presentation resolved by the post-timeout lineage check: the family's live head
# had already moved past the presented record, so the head was rotated for the
# client and the stale material was never presented again.
ROUTE_REFRESH_REASON_LINEAGE_VERIFIED = "lineage_verified"
# An upstream contract-terminal verdict that is still ambiguous because a rotation
# attempt of the same record is unconfirmed inside the ambiguity horizon. The
# family is kept and the client is told to retry.
ROUTE_REFRESH_REASON_RECOVERY_PENDING = "recovery_pending"
ROUTE_REFRESH_REASON_FAMILY_HEAD_ABSENT = "family_head_absent"
# A family-less pre-policy record migrated in code onto a fresh family.
ROUTE_REFRESH_REASON_LEGACY_LINEAGE_ADOPTED = "legacy_lineage_adopted"
ROUTE_REFRESH_REASON_UPSTREAM_REJECTED = "upstream_rejected"
ROUTE_REFRESH_REASON_SUCCESSOR_BODY = "successor_body"
ROUTE_REFRESH_REASON_ACCESS_TOKEN_ONLY = "access_token_only"  # noqa: S105 - a telemetry reason, not a credential

# Expiry signals. The store distinguishes an aged-out handle from one that never
# existed; the client-facing body does not.
ROUTE_REFRESH_EXPIRY_SIGNAL_ABSENT = "absent"
ROUTE_REFRESH_EXPIRY_SIGNAL_EXPIRED = "expired"


@dataclass(slots=True)
class RouteRefreshEvent:
    """One schema-redacted route refresh broker telemetry event.

    Every identifier is a hash or a route-derived value; the event never carries
    an authorization code, an access token, an upstream refresh token, a route
    refresh handle, an ID token, a cookie, or provider session material.

    ``event_class`` is the class vocabulary above. The field is named
    ``event_class`` rather than ``class`` because ``class`` is a Python keyword.
    ``at`` is the framework clock instant the event describes.
    """

    event_class: str = ""
    reason: str = ""
    outcome: str = ""
    error_code: str = ""
    at: datetime | None = None
    issuer: str = ""
    stage: str = ""
    canonical_resource: str = ""
    client_namespace: str = ""
    endpoint_kind: str = ""
    partner_id: str = ""
    agent_id: str = ""
    client_id_hash: str = ""
    subject_id_hash: str = ""
    handle_hash: str = ""
    family_hash: str = ""
    successor_handle_hash: str = ""
    upstream_refresh_token_hash: str = ""
    previous_upstream_refresh_token_hash: str = ""
    scope_fingerprint: str = ""
    status_from: str = ""
    status_to: str = ""
    chain_generation: int = 0
    chain_depth: int = 0
    expiry_signal: str = ""
    upstream_class: str = ""
    revoked_records: int = 0


@dataclass(slots=True)
class RootDiscoveryConfig:
    """Configures the optional, unscoped authorization-server discovery document.

    Every endpoint is fixed at registration time and belongs to the upstream
    authorization server.
    """

    issuer_url: str = ""
    authorization_endpoint_url: str = ""
    token_endpoint_url: str = ""
    registration_endpoint_url: str = ""
    jwks_uri: str = ""
    scopes: list[str] = field(default_factory=list)


# Refusal refusals. Every 400, 401, 403, 404, and 405 the facade renders carries
# one structured, redacted event naming why.
REFUSAL_REASON_UNCLASSIFIED = "unclassified"
REFUSAL_REASON_MISSING_CREDENTIAL = "missing_credential"
REFUSAL_REASON_INVALID_CREDENTIAL = "invalid_credential"
REFUSAL_REASON_EXPIRED_CREDENTIAL = "expired_credential"
REFUSAL_REASON_AUDIENCE_MISMATCH = "audience_mismatch"
REFUSAL_REASON_INSUFFICIENT_SCOPE = "insufficient_scope"


@dataclass(slots=True)
class RefusalEvent:
    """One schema-redacted refusal.

    It carries the status, a closed reason slug (or the client-facing error code
    for a facade refusal), the request method and path (never the query string),
    and the challenge shape. It never carries a bearer token, an authorization
    code, a refresh handle, a cookie, or a request body.
    """

    at: datetime
    event_class: str
    reason: str
    status: int
    method: str
    path: str
    error_code: str = ""
    challenge: str = ""


@dataclass(slots=True)
class FacadeConfig:
    """Configures the complete route-algebra MCP OAuth facade."""

    issuer_url: str = ""
    jwks_uri: str = ""
    registration_endpoint_url: str = ""
    issuer_mode: str = ""
    url_mode: str = ""
    public_base_url: str = ""
    upstream_callback_path: str = ""
    allowed_hostnames: list[str] = field(default_factory=list)
    scopes: dict[str, list[str]] = field(default_factory=dict)
    capabilities: FacadeCapabilities | None = None
    mcp_handler: Handler | None = None
    authorize_handler: HandlerFactory | None = None
    token_handler: HandlerFactory | None = None
    register_handler: HandlerFactory | None = None
    callback_handler: Handler | None = None
    root_authorization_server: RootDiscoveryConfig | None = None
    transport_posture: str = "iam"
    require_bearer_token: RequireBearerTokenOptions | None = None
    # ``origin_reachability`` records the direct-origin posture the CDK construct
    # declared, so one application-owned constant can feed both surfaces. An
    # empty value leaves the posture unrecorded; ``disabled`` and ``locked`` are
    # edge-enforced and add no runtime check. ``fronted`` requires
    # ``front_door_verification`` and refuses every derived route whose
    # front-door header is absent or wrong.
    origin_reachability: str = ""
    # ``front_door_verification`` is the app-owned front-door header this runtime
    # verifies on every derived route (transport and OAuth facade paths) under
    # ``origin_reachability="fronted"``. Registration fails closed when fronted
    # is declared without it, and it is rejected under every other posture: an
    # undeclared or unenforced front door would be a silent no-op.
    front_door_verification: FrontDoorVerification | None = None
    # ``front_door_secret_reader`` reads
    # ``front_door_verification.secret_parameter_name``. ``None`` selects AWS
    # Systems Manager Parameter Store through boto3, created on the first
    # request in the execution environment. It is consulted by the parameter
    # form only; supply one to serve the same well-known name from another
    # source (the local runner, for example) or to keep unit tests offline.
    front_door_secret_reader: Callable[[str], str] | None = None
    # ``front_door_secret_ttl_seconds`` bounds how long a parameter value is
    # reused before it is read again, in ``(0, 3600]`` seconds. Defaults to
    # ``DEFAULT_FRONT_DOOR_SECRET_TTL_SECONDS``. A verification mismatch also
    # refreshes the value, so the first request carrying a rotated value is
    # admitted. Parameter form only.
    front_door_secret_ttl_seconds: float | None = None
    # ``provider`` anchors the framework-owned front channel (DESIGN section 8).
    # When it is set, AppTheory owns ``/authorize``, the stage-global upstream
    # callback, and the ``/token`` authorization_code grant, and the rest of the
    # front-channel field set below is required. A ``None`` provider leaves the
    # front channel unowned: an application either supplies its own
    # ``authorize_handler``/``token_handler`` pair and ``callback_handler``, or
    # registers no OAuth surface at all. Setting any other front-channel field
    # without ``provider`` is a registration error.
    provider: Provider | None = None
    # ``stores`` supplies the five facade store SPIs the front channel persists
    # through (DESIGN section 7): transaction, authorization code, client,
    # route-refresh broker, and rate limit. All five are required when
    # ``provider`` is set. Each store owns its own TTL (DESIGN section 7 TTL
    # column), so no TTL is configured here.
    stores: Stores | None = None
    # ``upstream_client_id`` is the facade's own OAuth client registration at
    # the upstream provider (DESIGN section 8.1): the upstream authorize request
    # carries it and the server-side upstream code exchange presents it. It is
    # also the expected azp/client_id of an upstream access token the facade
    # validates (DESIGN section 5.2, section 6), so a token minted for another
    # client is refused.
    upstream_client_id: str = ""
    # ``upstream_issuer`` is the expected upstream issuer: the RFC 9207 ``iss``
    # value the upstream callback pins before consuming the transaction or
    # exchanging the code (DESIGN section 8.2) and the issuer the provider's
    # ``discovery`` call must verify before any published endpoint is trusted
    # (DESIGN section 5.2, section 6). It must be an absolute HTTPS URL with no
    # query or fragment, normalized like ``issuer_url``, and it is distinct from
    # the client-facing issuer.
    upstream_issuer: str = ""
    # ``lifecycle_scopes`` are scope values the facade adds to every upstream
    # authorize request but never requires from the MCP client, for example the
    # ``offline_access`` lifecycle scope that lets the upstream issue refresh
    # material (FRAMEWORK_VS_POLICY row 7). ``None`` adds none. Values are
    # validated like ``scopes``: trimmed, non-empty, and well-formed Unicode.
    lifecycle_scopes: list[str] | None = None
    # ``provider_hints`` supplies the opaque provider hints for one authorize
    # request (DESIGN section 6): it receives the request context and returns
    # the hint map, for example the ``account_id`` hint. A hint carries no
    # authority: the provider derives authentication account context from its
    # own validated binding, not from the hint (DESIGN section 6). An error is a
    # provider-call failure in the gateway class, so it maps to the 502
    # ``upstream_error`` error page and never redirects (DESIGN section 8.2).
    provider_hints: Callable[[Context], dict[str, str]] | None = None
    # ``route_refresh_policy`` is the encoded static policy of the brokered route
    # refresh handle (DESIGN section 8.4). It is required whenever ``provider``
    # is set: a missing or zero value is a registration error, not a silent
    # fallback. A broker store that reports its own local handle lifetime must
    # agree with ``handle_ttl_seconds``.
    route_refresh_policy: RouteRefreshPolicy | None = None
    # ``route_refresh_events`` optionally receives one schema-redacted
    # :class:`RouteRefreshEvent` per route refresh state transition. The hook
    # runs synchronously on the request path and is contained: an exception it
    # raises never fails a refresh.
    route_refresh_events: Callable[[RouteRefreshEvent], None] | None = None
    # ``refusal_hook`` optionally receives one structured, redacted event for
    # every 400, 401, 403, 404, and 405 the facade renders on its own routes
    # (authorize, callback, token, register, and the metadata documents), so a
    # refusal a real client hit is answerable from telemetry instead of being a
    # bare status. The MCP transport routes report through the MCP handler's own
    # hook, so one refusal is never reported twice. A raising hook is contained.
    refusal_hook: Callable[[RefusalEvent], None] | None = None


@dataclass(slots=True)
class FacadeRoute:
    """One endpoint-kind route family installed by the helper."""

    kind: str
    mcp_pattern: str
    mcp_methods: list[str]
    protected_resource_pattern: str
    discovery_canonical_pattern: str
    discovery_suffix_pattern: str
    authorize_pattern: str
    token_pattern: str
    register_pattern: str
    authorization_routes_attached: bool


@dataclass(slots=True)
class RouteInventory:
    """A defensive snapshot of the installed facade surface."""

    contract_version: str
    routes: list[FacadeRoute]
    root_authorization_server_pattern: str
    root_authorization_server_attached: bool
    callback_pattern: str
    issuer_mode: str


@dataclass(slots=True)
class _FrontChannelStores:
    """The five store SPIs the front channel drives, each narrowed to non-None.

    The front channel validates the full set at registration, so it drives them
    without per-call None checks.
    """

    transaction: TransactionStore
    authorization_code: AuthorizationCodeStore
    client: ClientStore
    route_refresh_broker: RouteRefreshBrokerStore
    rate_limit: RateLimitStore


@dataclass(slots=True)
class _FrontChannelConfig:
    """The validated front-channel field set of :class:`FacadeConfig`
    (DESIGN section 8): the provider adapter and stores the front channel drives,
    the facade's own upstream client, the expected upstream issuer, the
    injectable lifecycle scopes, the opaque provider-hint seam, the validated
    route refresh policy, and the optional telemetry hook.
    """

    provider: Provider
    stores: _FrontChannelStores
    upstream_client_id: str
    upstream_issuer: str
    lifecycle_scopes: list[str]
    provider_hints: Callable[[Context], dict[str, str]] | None
    policy: RouteRefreshPolicy
    events: Callable[[RouteRefreshEvent], None] | None


@dataclass(slots=True)
class _NormalizedConfig:
    issuer_url: str
    jwks_uri: str
    registration_endpoint_url: str
    issuer_mode: str
    url_mode: str
    public_base_url: str
    upstream_callback_path: str
    allowed_hostnames: set[str]
    scopes: dict[str, list[str]]
    capabilities: FacadeCapabilities
    mcp_handler: Handler
    authorize_handlers: dict[str, Handler] | None
    token_handlers: dict[str, Handler] | None
    register_handlers: dict[str, Handler] | None
    callback_handler: Handler | None
    root_authorization_server: dict[str, Any] | None
    root_discovery_path: str
    transport_posture: str
    require_bearer_token: RequireBearerTokenOptions | None
    origin_reachability: str = ""
    front_door_guard: RouteGuard | None = None
    front_channel: _FrontChannelConfig | None = None
    refusal_hook: Callable[[RefusalEvent], None] | None = None


@dataclass(slots=True)
class _RouteRegistration:
    method: str
    pattern: str
    handler: Handler
    auth_required: bool
    # ``guard`` is the route-level pre-middleware authorization guard. Every
    # facade route that requires runtime credential validation carries one so
    # application middleware cannot short-circuit it.
    guard: RouteGuard | None = None
    # ``posture`` is the declared SecureApp authorization posture, used only by
    # the SecureApp registrar. The plain-App path never reads it; a registration
    # built outside :func:`_build_registrations` declares none, and the SecureApp
    # surface then refuses it rather than guessing an authority.
    posture: AuthPosture | None = None


class _MetadataRequestError(Exception):
    """A metadata request whose origin is missing, unsafe, or not allowlisted.

    Rendered as HTTP 400 ``{"error":"invalid_request_host"}`` rather than the app
    error envelope.
    """

    def __init__(self, message: str) -> None:
        super().__init__(f"{_ERROR_PREFIX} {message}")


def register_mcp_facade(app: App | None, config: FacadeConfig) -> RouteInventory:
    """Install the complete MCP OAuth facade and return its route inventory.

    The helper owns composition only: authorize and token routes are absent
    unless the application supplies both handler factories. The whole plan is
    proven installable before the app receives its first facade route, so a
    configuration the facade rejects, an invalid entry, or a duplicate inside the
    plan adds no route at all. The plain ``App`` surface publishes no route
    table, so a collision with a route the application already registered on this
    plain App is reported by the app's own duplicate check while the plan is
    mounted rather than pre-checked; :func:`register_mcp_facade_secure` can
    pre-check that collision on a SecureApp.
    """
    if app is None:
        raise ValueError(f"{_ERROR_PREFIX} app is required")
    normalized = _normalize_config(config)
    inventory = _build_inventory(normalized)
    registrations = _build_registrations(normalized, inventory)
    _register_routes(app, registrations)
    return _clone_inventory(inventory)


def register_mcp_facade_secure(secure_app: SecureApp | None, config: FacadeConfig) -> RouteInventory:
    """Install the complete MCP OAuth facade on a closed-by-default
    :class:`SecureApp` and return its route inventory.

    It is the SecureApp counterpart to :func:`register_mcp_facade` and produces
    the same route inventory and the same request-time behavior; only the way
    each route's authority is declared differs, because every SecureApp route
    must state an auth posture. The SecureApp stays closed by default: this
    helper adds only the facade's own routes, each with a declared posture, and
    it adds none of them when the plan is rejected. The whole plan is proven
    installable before the app receives its first facade route — every entry, and
    every collision with a route the app already declares — so a raised error
    means zero facade routes were added. A route the application never declares
    remains undeliverable, and the application's own principal resolver, tier,
    and policy hook keep governing every non-facade route on the same app.
    """
    if secure_app is None:
        raise ValueError(f"{_ERROR_PREFIX} secure app is required")
    normalized = _normalize_config(config)
    inventory = _build_inventory(normalized)
    registrations = _build_registrations(normalized, inventory)
    _preflight_secure_registrations(secure_app, registrations)
    _register_secure_routes(secure_app, registrations)
    return _clone_inventory(inventory)


def _normalize_config(config: FacadeConfig | None) -> _NormalizedConfig:
    if config is None:
        raise ValueError(f"{_ERROR_PREFIX} config is required")
    mcp_handler = config.mcp_handler
    if mcp_handler is None:
        raise ValueError(f"{_ERROR_PREFIX} MCP handler is required")
    transport_posture = _normalize_transport_posture(config.transport_posture, config.require_bearer_token)
    origin_reachability, front_door_guard = _normalize_origin_reachability(
        config.origin_reachability,
        config.front_door_verification,
        config.front_door_secret_reader,
        config.front_door_secret_ttl_seconds,
    )
    normalized = _normalize_derived_config(config, mcp_handler)
    normalized.transport_posture = transport_posture
    normalized.require_bearer_token = config.require_bearer_token
    normalized.origin_reachability = origin_reachability
    normalized.front_door_guard = front_door_guard
    normalized.callback_handler = config.callback_handler
    normalized.front_channel = _normalize_front_channel(config)
    _validate_posture_surface_config(
        transport_posture,
        normalized.authorize_handlers,
        normalized.register_handlers,
        normalized.callback_handler,
        normalized.root_authorization_server,
        normalized.front_channel is not None,
    )
    return normalized


def _normalize_derived_config(config: FacadeConfig, mcp_handler: Handler) -> _NormalizedConfig:
    issuer_url = _normalize_https_url(config.issuer_url, True)
    if issuer_url is None:
        raise ValueError(f"{_ERROR_PREFIX} issuer URL must be an absolute HTTPS URL without query or fragment")
    jwks_uri = _normalize_https_url(config.jwks_uri, False)
    if jwks_uri is None:
        raise ValueError(f"{_ERROR_PREFIX} JWKS URI must be an absolute HTTPS URL without fragment")

    registration_endpoint_url = config.registration_endpoint_url or ""
    if registration_endpoint_url.strip() == "":
        derived = _absolute_url_for_path(issuer_url, "/register")
        if derived is None:
            raise ValueError(
                f"{_ERROR_PREFIX} registration endpoint URL must be an absolute HTTPS URL without fragment"
            )
        registration_endpoint_url = derived
    else:
        normalized_registration = _normalize_https_url(registration_endpoint_url, False)
        if normalized_registration is None:
            raise ValueError(
                f"{_ERROR_PREFIX} registration endpoint URL must be an absolute HTTPS URL without fragment"
            )
        registration_endpoint_url = normalized_registration

    public_base_url, allowed_hostnames = _normalize_url_mode(config)
    issuer_mode = _normalize_issuer_mode(config.issuer_mode)
    upstream_callback_path = _resolve_callback_path(config.upstream_callback_path)
    scopes = _normalize_scopes(config.scopes)
    capabilities = _normalize_capabilities(config.capabilities)
    authorize_handlers, token_handlers = _build_application_handlers(config.authorize_handler, config.token_handler)
    register_handlers = _build_register_handlers(config.register_handler)
    root_authorization_server, root_discovery_path = _normalize_root_discovery_config(config.root_authorization_server)

    return _NormalizedConfig(
        issuer_url=issuer_url,
        jwks_uri=jwks_uri,
        registration_endpoint_url=registration_endpoint_url,
        issuer_mode=issuer_mode,
        url_mode=config.url_mode,
        public_base_url=public_base_url,
        upstream_callback_path=upstream_callback_path,
        allowed_hostnames=allowed_hostnames,
        scopes=scopes,
        capabilities=capabilities,
        mcp_handler=mcp_handler,
        authorize_handlers=authorize_handlers,
        token_handlers=token_handlers,
        register_handlers=register_handlers,
        callback_handler=config.callback_handler,
        root_authorization_server=root_authorization_server,
        root_discovery_path=root_discovery_path,
        transport_posture="iam",
        require_bearer_token=None,
        refusal_hook=config.refusal_hook,
    )


def _normalize_issuer_mode(mode: str | None) -> str:
    if not mode:
        return ISSUER_MODE_FAMILY
    if mode not in supported_issuer_modes():
        raise ValueError(f"{_ERROR_PREFIX} IssuerMode {_quote(mode)} must be one of family, route")
    return mode


def _resolve_callback_path(configured: str | None) -> str:
    try:
        return callback_path_for_configured_path(configured or "")
    except ValueError as err:
        raise ValueError(
            f"{_ERROR_PREFIX} upstream callback path must be an absolute path without query or fragment"
        ) from err


def _validate_posture_surface_config(
    posture: str,
    authorize_handlers: dict[str, Handler] | None,
    register_handlers: dict[str, Handler] | None,
    callback_handler: Handler | None,
    root_authorization_server: dict[str, Any] | None,
    front_channel: bool,
) -> None:
    """Make the posture-derived inventory authoritative.

    The none-public posture attaches no OAuth surface, so configuring any of it
    is a registration error rather than a silently dropped route.
    """
    if posture != "none-public":
        return
    if authorize_handlers is not None:
        raise ValueError(
            f"{_ERROR_PREFIX} TransportPosture none-public registers no OAuth surface; "
            "authorize/token handlers must not be configured"
        )
    if register_handlers is not None:
        raise ValueError(
            f"{_ERROR_PREFIX} TransportPosture none-public registers no OAuth surface; "
            "RegisterHandler must not be configured"
        )
    if callback_handler is not None:
        raise ValueError(
            f"{_ERROR_PREFIX} TransportPosture none-public registers no OAuth surface; "
            "CallbackHandler must not be configured"
        )
    if front_channel:
        raise ValueError(
            f"{_ERROR_PREFIX} TransportPosture none-public registers no OAuth surface; "
            "the front-channel field set must not be configured"
        )
    if root_authorization_server is not None:
        raise ValueError(f"{_ERROR_PREFIX} TransportPosture none-public cannot enable RootAuthorizationServer")


# The route refresh policy's registration errors mirror the Go package's
# ``mcpfacade:`` wording, so a cross-runtime operator sees one message.
_POLICY_ERROR_PREFIX = "mcpfacade:"


def _route_refresh_policy_declared(policy: RouteRefreshPolicy | None) -> bool:
    """Reports whether any policy field is set, so a policy supplied without
    ``provider`` fails as part of the anchored field set instead of being
    ignored. A zero-valued policy is indistinguishable from an absent one,
    exactly as Go's zero-value struct is."""
    if policy is None:
        return False
    return bool(
        policy.handle_ttl_seconds
        or policy.grace_window_seconds
        or policy.reuse_rate_ceiling
        or policy.refresh_budget_seconds
    )


def _policy_setting_is_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _normalize_route_refresh_policy(policy: RouteRefreshPolicy | None) -> RouteRefreshPolicy:
    """Validates the policy and resolves its optional fields. Every failure is a
    registration error: the facade never substitutes a policy for the
    operator's."""
    if policy is None:
        raise ValueError(f"{_POLICY_ERROR_PREFIX} route refresh policy handle TTL is required and must be positive")
    ttl = policy.handle_ttl_seconds
    if not _policy_setting_is_int(ttl) or ttl <= 0:
        raise ValueError(f"{_POLICY_ERROR_PREFIX} route refresh policy handle TTL is required and must be positive")
    if ttl < ROUTE_REFRESH_MIN_HANDLE_TTL_SECONDS or ttl > ROUTE_REFRESH_MAX_HANDLE_TTL_SECONDS:
        raise ValueError(
            f"{_POLICY_ERROR_PREFIX} route refresh policy handle TTL must be within "
            f"[{ROUTE_REFRESH_MIN_HANDLE_TTL_SECONDS}s, {ROUTE_REFRESH_MAX_HANDLE_TTL_SECONDS}s]"
        )
    grace = policy.grace_window_seconds
    if grace is None or grace == 0:
        grace = DEFAULT_REFRESH_GRACE_WINDOW_SECONDS
    elif not _policy_setting_is_int(grace) or grace < 0 or grace > MAX_REFRESH_GRACE_WINDOW_SECONDS:
        raise ValueError(
            f"{_POLICY_ERROR_PREFIX} route refresh policy grace window must be within "
            f"(0, {MAX_REFRESH_GRACE_WINDOW_SECONDS}s]"
        )
    ceiling = policy.reuse_rate_ceiling
    if not _policy_setting_is_int(ceiling) or ceiling <= 0:
        raise ValueError(
            f"{_POLICY_ERROR_PREFIX} route refresh policy reuse rate ceiling is required and must be positive"
        )
    if ceiling < MIN_REFRESH_REUSE_RATE_CEILING or ceiling > MAX_REFRESH_REUSE_RATE_CEILING:
        raise ValueError(
            f"{_POLICY_ERROR_PREFIX} route refresh policy reuse rate ceiling must be within "
            f"[{MIN_REFRESH_REUSE_RATE_CEILING}, {MAX_REFRESH_REUSE_RATE_CEILING}] per family per hour"
        )
    budget = policy.refresh_budget_seconds
    if budget is None or budget == 0:
        budget = DEFAULT_REFRESH_BUDGET_SECONDS
    elif (
        not _policy_setting_is_int(budget) or budget < MIN_REFRESH_BUDGET_SECONDS or budget > MAX_REFRESH_BUDGET_SECONDS
    ):
        raise ValueError(
            f"{_POLICY_ERROR_PREFIX} route refresh policy refresh budget must be within "
            f"[{MIN_REFRESH_BUDGET_SECONDS}s, {MAX_REFRESH_BUDGET_SECONDS}s]"
        )
    return RouteRefreshPolicy(
        handle_ttl_seconds=ttl,
        reuse_rate_ceiling=ceiling,
        grace_window_seconds=grace,
        refresh_budget_seconds=budget,
    )


def _validate_route_refresh_policy_store(policy: RouteRefreshPolicy, stores: _FrontChannelStores) -> None:
    """Refuses a store that reports a local handle lifetime different from the
    configured ceiling. A store that does not report one is accepted: its
    lifetime is the application's own wiring, and the configuration still fails
    closed on absence."""
    reporter = getattr(stores.route_refresh_broker, "route_refresh_broker_handle_ttl_seconds", None)
    if not callable(reporter):
        return
    reported = float(cast("Any", reporter)())
    if reported != float(policy.handle_ttl_seconds):
        raise ValueError(
            f"{_POLICY_ERROR_PREFIX} route refresh policy handle TTL {policy.handle_ttl_seconds}s "
            f"does not match the broker store's local lifetime {reported:g}s"
        )


def _validate_route_refresh_budget_transport(policy: RouteRefreshPolicy, provider: Any) -> None:
    """Refuses a refresh budget the configured provider's transport cannot honor.

    The facade applies ``refresh_budget_seconds`` as the deadline of the upstream
    refresh call, but a provider that bounds its own transport below that budget
    ends the call first, so an encoded budget would be a claim the deployment
    quietly contradicts: the upstream call dies at the transport's bound and
    never reaches the deadline the deployment configured (issue #1283: a 12 s
    budget with every upstream timeout firing at 10.0 s). The facade never
    reaches into a provider's transport -- that bound is the provider's own
    wiring, and rewriting it would change every other call the adapter makes --
    so the misconfiguration is refused at registration with both values named. A
    budget at or below the reported bound is accepted, and the budget stays the
    binding deadline.

    A provider that does not report a bound (``UpstreamFetchTimeoutReporter``)
    states nothing to check, and neither does one that reports the bound as
    unknown: a caller-injected transport the adapter does not re-time is the
    caller's own wiring, so the caller owns the bound and registration accepts
    the budget rather than naming a bound the call is not held to. In both cases
    the provider's own transport is the whole story.
    """
    reporter = getattr(provider, "upstream_fetch_timeout_seconds", None)
    if not callable(reporter):
        return
    try:
        reported = cast("Any", reporter)()
    except TypeError:
        return
    if reported is None:
        # Unknown: the adapter cannot state the bound its transport enforces.
        return
    try:
        bound = float(reported)
    except (TypeError, ValueError):
        return
    budget = policy.refresh_budget_seconds
    if budget is None or bound <= 0 or float(budget) <= bound:
        return
    raise ValueError(
        f"{_POLICY_ERROR_PREFIX} route refresh policy refresh budget {budget}s exceeds the provider's "
        f"upstream fetch timeout {bound:g}s, which would end the refresh call first: raise the provider's "
        f"fetch timeout to at least {budget}s or lower the refresh budget to at most {bound:g}s"
    )


def _normalize_front_channel(config: FacadeConfig) -> _FrontChannelConfig | None:
    """Validate the framework-owned front-channel field set of ``FacadeConfig``
    (DESIGN section 8) and return it.

    The set is declared by ``provider``: when it is set, every other required
    front-channel field must be present and the application-owned handler
    factories that would otherwise claim the same routes must be absent. A
    ``None`` result means the front channel is not declared: the application
    either owns the OAuth surface through its handler factories or registers
    none.
    """
    if config.provider is None:
        name = _front_channel_field_outside_provider(config)
        if name is not None:
            raise ValueError(
                f"{_ERROR_PREFIX} {name} is set without Provider; the front-channel field set is anchored by Provider"
            )
        return None
    upstream_issuer = _normalize_https_url(config.upstream_issuer or "", True)
    if upstream_issuer is None:
        raise ValueError(
            f"{_ERROR_PREFIX} front channel upstream issuer must be an absolute HTTPS URL without query or fragment"
        )
    if not _valid_upstream_client_id(config.upstream_client_id or ""):
        raise ValueError(f"{_ERROR_PREFIX} front channel upstream client id is required and must be well-formed")
    if config.lifecycle_scopes:
        try:
            _normalize_non_empty_list("lifecycle scope", config.lifecycle_scopes)
        except ValueError as err:
            raise ValueError(f"{_ERROR_PREFIX} {err}") from err
    stores = _require_front_channel_stores(config.stores)
    policy = _normalize_route_refresh_policy(config.route_refresh_policy)
    _validate_route_refresh_policy_store(policy, stores)
    _validate_route_refresh_budget_transport(policy, config.provider)
    if config.authorize_handler is not None or config.token_handler is not None:
        raise ValueError(
            f"{_ERROR_PREFIX} Provider owns the authorize and token routes; "
            "AuthorizeHandler and TokenHandler must not be configured with a front channel"
        )
    if config.register_handler is not None:
        raise ValueError(
            f"{_ERROR_PREFIX} Provider owns the register route; "
            "RegisterHandler must not be configured with a front channel"
        )
    if config.callback_handler is not None:
        raise ValueError(
            f"{_ERROR_PREFIX} Provider owns the stage-global callback; "
            "CallbackHandler must not be configured with a front channel"
        )
    return _FrontChannelConfig(
        provider=config.provider,
        stores=stores,
        upstream_client_id=(config.upstream_client_id or "").strip(),
        upstream_issuer=upstream_issuer,
        lifecycle_scopes=list(config.lifecycle_scopes or []),
        provider_hints=config.provider_hints,
        policy=policy,
        events=config.route_refresh_events,
    )


def _front_channel_field_outside_provider(config: FacadeConfig) -> str | None:
    """Return the first front-channel field set while ``provider`` is absent, so
    a partially configured front channel fails closed instead of half-registering.
    """
    if _front_channel_store_is_declared(config.stores):
        return "Stores"
    if (config.upstream_client_id or "").strip() != "":
        return "UpstreamClientID"
    if (config.upstream_issuer or "").strip() != "":
        return "UpstreamIssuer"
    if config.lifecycle_scopes:
        return "LifecycleScopes"
    if config.provider_hints is not None:
        return "ProviderHints"
    if _route_refresh_policy_declared(config.route_refresh_policy):
        return "RouteRefreshPolicy"
    if config.route_refresh_events is not None:
        return "RouteRefreshEvents"
    return None


def _front_channel_store_is_declared(stores: Stores | None) -> bool:
    if stores is None:
        return False
    return (
        stores.transaction is not None
        or stores.authorization_code is not None
        or stores.client is not None
        or stores.route_refresh_broker is not None
        or stores.rate_limit is not None
    )


def _require_front_channel_stores(stores: Stores | None) -> _FrontChannelStores:
    """Require every one of the five store SPIs DESIGN section 7 defines: a
    facade missing a store cannot persist the state its mechanics depend on, so
    it fails closed rather than degrading.
    """
    if stores is None:
        raise ValueError(
            f"{_ERROR_PREFIX} front channel requires all five stores; "
            "missing Transaction, AuthorizationCode, Client, RouteRefreshBroker, RateLimit"
        )
    missing = [
        name
        for name, value in (
            ("Transaction", stores.transaction),
            ("AuthorizationCode", stores.authorization_code),
            ("Client", stores.client),
            ("RouteRefreshBroker", stores.route_refresh_broker),
            ("RateLimit", stores.rate_limit),
        )
        if value is None
    ]
    if missing:
        raise ValueError(f"{_ERROR_PREFIX} front channel requires all five stores; missing {', '.join(missing)}")
    missing_family = [
        method
        for method in ("create_family", "rotate_family", "list_family", "revoke_family")
        if not callable(getattr(stores.route_refresh_broker, method, None))
    ]
    if missing_family:
        raise ValueError(
            f"{_ERROR_PREFIX} front channel requires a transactional refresh-family broker store; "
            f"route refresh broker is missing {', '.join(missing_family)}"
        )
    # Every field is proven non-None by the missing-store check above; the casts
    # carry that proof, which a list comprehension cannot express.
    return _FrontChannelStores(
        transaction=cast("TransactionStore", stores.transaction),
        authorization_code=cast("AuthorizationCodeStore", stores.authorization_code),
        client=cast("ClientStore", stores.client),
        route_refresh_broker=cast("RouteRefreshBrokerStore", stores.route_refresh_broker),
        rate_limit=cast("RateLimitStore", stores.rate_limit),
    )


def _valid_upstream_client_id(client_id: str) -> bool:
    """Report whether an upstream client id is usable: a non-empty,
    well-formed value. It is a registration identifier, not a secret.
    """
    value = (client_id or "").strip()
    if value == "" or "\x00" in value:
        return False
    try:
        value.encode("utf-8")
    except UnicodeEncodeError:
        return False
    return True


def _normalize_transport_posture(posture: str | None, require_bearer_token: RequireBearerTokenOptions | None) -> str:
    resolved = posture if posture else "iam"
    if resolved not in TRANSPORT_POSTURES:
        raise ValueError(
            f"{_ERROR_PREFIX} TransportPosture {_quote(resolved)} must be one of iam, jwt, runtime-bearer, none-public"
        )
    if resolved == "runtime-bearer":
        if require_bearer_token is None:
            raise ValueError(f"{_ERROR_PREFIX} TransportPosture runtime-bearer requires RequireBearerToken")
        return resolved
    if require_bearer_token is not None:
        if resolved == "none-public":
            raise ValueError(f"{_ERROR_PREFIX} TransportPosture none-public cannot be combined with RequireBearerToken")
        raise ValueError(f"{_ERROR_PREFIX} RequireBearerToken is only valid with TransportPosture runtime-bearer")
    return resolved


def _normalize_origin_reachability(
    posture: str | None,
    verification: FrontDoorVerification | None,
    reader: Callable[[str], str] | None = None,
    ttl_seconds: float | None = None,
) -> tuple[str, RouteGuard | None]:
    """Resolves the declared origin posture and front-door verification into a guard.

    An empty posture stays valid (an application that does not share the
    construct's posture record keeps its current behavior), but ``fronted``
    without the verification config fails registration: a declared front door
    the runtime does not enforce would be a silent no-op.
    """
    resolved = posture or ""
    if resolved != "":
        if resolved not in ORIGIN_REACHABILITIES:
            raise ValueError(f"{_ERROR_PREFIX} OriginReachability must be disabled, locked, or fronted")
        if resolved != "fronted":
            if verification is not None:
                raise ValueError(f"{_ERROR_PREFIX} FrontDoorVerification is only valid with OriginReachability fronted")
            return resolved, None
        if verification is None:
            raise ValueError(f"{_ERROR_PREFIX} OriginReachability fronted requires FrontDoorVerification")
        return resolved, _front_door_guard(verification, reader, ttl_seconds)
    if verification is not None:
        raise ValueError(f"{_ERROR_PREFIX} FrontDoorVerification is only valid with OriginReachability fronted")
    return "", None


_FRONT_DOOR_HEADER_NAME = re.compile(r"^[A-Za-z0-9-]{1,64}$")
_FRONT_DOOR_SECRET = re.compile(r"^[A-Za-z0-9._~-]{32,128}\Z")

# ``\Z`` rather than ``$``: Python's ``$`` also matches before a trailing
# newline, which accepts a name the CDK, Go and TypeScript surfaces reject.
_FRONT_DOOR_PARAMETER_NAME = re.compile(r"^/[A-Za-z0-9_.\-/]+\Z")
_FRONT_DOOR_PARAMETER_MAX_LENGTH = 1011
_FRONT_DOOR_PARAMETER_MAX_LEVELS = 15

_RESERVED_FRONT_DOOR_HEADERS = frozenset(
    {
        "authorization",
        "connection",
        "content-length",
        "cookie",
        "host",
        "transfer-encoding",
        "www-authenticate",
        "x-forwarded-for",
    }
)


def _front_door_guard(
    verification: FrontDoorVerification,
    reader: Callable[[str], str] | None = None,
    ttl_seconds: float | None = None,
) -> RouteGuard:
    """Validates the front-door declaration and returns its fail-closed guard.

    The literal form compares the configured value. The parameter form reads the
    well-known parameter lazily in the request path, so no thread and no timer
    outlives an invocation, and fails closed: an unreadable, empty, or malformed
    parameter refuses the request with the same 403 a direct-origin request gets.
    """
    header_name = str(verification.header_name or "").strip().lower()
    if not _FRONT_DOOR_HEADER_NAME.match(header_name):
        raise ValueError(
            f"{_ERROR_PREFIX} FrontDoorVerification header name must be 1 to 64 characters of [A-Za-z0-9-]"
        )
    if header_name in _RESERVED_FRONT_DOOR_HEADERS or header_name.startswith(("x-amz-", "x-amzn-", "cloudfront-")):
        raise ValueError(
            f"{_ERROR_PREFIX} FrontDoorVerification header name must be a request header the front door can set"
        )
    has_literal = verification.secret_value is not None
    has_parameter = verification.secret_parameter_name is not None
    if has_literal == has_parameter:
        raise ValueError(
            f"{_ERROR_PREFIX} FrontDoorVerification requires exactly one of secret_value and secret_parameter_name"
        )
    if has_literal:
        secret_value = str(verification.secret_value or "")
        if not _FRONT_DOOR_SECRET.match(secret_value):
            raise ValueError(
                f"{_ERROR_PREFIX} FrontDoorVerification secret value must be 32 to 128 characters of [A-Za-z0-9._~-]"
            )
        expected = secret_value.encode("utf-8")

        def literal_guard(ctx: Context) -> Response | None:
            presented = _first_header_value(ctx.request.headers, header_name)
            if not hmac.compare_digest(presented.encode("utf-8"), expected):
                raise _front_door_refusal()
            return None

        return literal_guard

    parameter_name = str(verification.secret_parameter_name or "")
    _validate_front_door_parameter_name(parameter_name)
    cache = _FrontDoorSecretCache(
        reader or _default_front_door_secret_reader,
        parameter_name,
        _normalize_front_door_secret_ttl_seconds(ttl_seconds),
    )

    def parameter_guard(ctx: Context) -> Response | None:
        presented = _first_header_value(ctx.request.headers, header_name).encode("utf-8")
        try:
            expected = cache.secret(force=False)
        except _FrontDoorSecretUnavailable:
            raise _front_door_refusal() from None
        if hmac.compare_digest(presented, expected.encode("utf-8")):
            return None
        try:
            expected = cache.secret(force=True)
        except _FrontDoorSecretUnavailable:
            raise _front_door_refusal() from None
        if hmac.compare_digest(presented, expected.encode("utf-8")):
            return None
        raise _front_door_refusal()

    return parameter_guard


def _front_door_refusal() -> AppTheoryError:
    """The fail-closed answer to a request that did not arrive through the front door."""
    return AppTheoryError("app.forbidden", "forbidden", status_code=403)


def _validate_front_door_parameter_name(name: str) -> None:
    """Validate a well-known front-door parameter name.

    The name must satisfy both contracts: Parameter Store's naming limits and the
    CloudFormation dynamic reference alphabet the distribution header renders.

    https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/dynamic-references-ssm.html
    https://docs.aws.amazon.com/systems-manager/latest/APIReference/API_PutParameter.html
    """
    if (
        not name
        or len(name) > _FRONT_DOOR_PARAMETER_MAX_LENGTH
        or not _FRONT_DOOR_PARAMETER_NAME.match(name)
        or name.endswith("/")
        or "//" in name
    ):
        raise ValueError(
            f"{_ERROR_PREFIX} FrontDoorVerification secret_parameter_name must be a fully qualified SSM "
            "parameter name from '/', at most 1011 characters, of [A-Za-z0-9_.-/] with no empty segment"
        )
    levels = [segment for segment in name.split("/") if segment]
    if not levels or len(levels) > _FRONT_DOOR_PARAMETER_MAX_LEVELS:
        raise ValueError(
            f"{_ERROR_PREFIX} FrontDoorVerification secret_parameter_name must have between one and fifteen "
            "hierarchy levels"
        )
    if levels[0].lower() in ("aws", "ssm"):
        raise ValueError(
            f"{_ERROR_PREFIX} FrontDoorVerification secret_parameter_name must not use the reserved aws or ssm "
            "hierarchy"
        )


def _normalize_front_door_secret_ttl_seconds(ttl_seconds: float | None) -> float:
    """Resolve and bound the parameter cache lifetime."""
    if ttl_seconds is None:
        return DEFAULT_FRONT_DOOR_SECRET_TTL_SECONDS
    if not (0 < ttl_seconds <= MAX_FRONT_DOOR_SECRET_TTL_SECONDS):
        raise ValueError(
            f"{_ERROR_PREFIX} FrontDoorVerification front_door_secret_ttl_seconds must be greater than zero "
            f"and at most {MAX_FRONT_DOOR_SECRET_TTL_SECONDS:g}"
        )
    return float(ttl_seconds)


class _FrontDoorSecretCache:
    """One execution environment's view of a front-door parameter.

    Reads happen in the request path under a lock, so concurrent requests
    coalesce onto one call and no timer or background thread outlives the
    invocation.
    """

    def __init__(self, read: Callable[[str], str], name: str, ttl_seconds: float) -> None:
        self._read = read
        self._name = name
        self._ttl_seconds = ttl_seconds
        self._lock = threading.Lock()
        self._value = ""
        self._fetched_at = 0.0
        self._last_read_at = 0.0
        self._last_error: BaseException | None = None

    def secret(self, *, force: bool) -> str:
        """The cached value while fresh, otherwise a read; ``force`` is floored.

        The floor bounds the failure path too: once a read leaves the cache
        without a value (read error, empty value, or a value outside the
        documented alphabet), further requests inside the floor re-raise the
        refusal instead of driving another Parameter Store call. The route stays
        closed either way.
        """
        with self._lock:
            now = time.monotonic()
            if not force and self._value and now - self._fetched_at < self._ttl_seconds:
                return self._value
            if force and self._value and now - self._last_read_at < _FRONT_DOOR_SECRET_REFRESH_FLOOR_SECONDS:
                return self._value
            if (
                not self._value
                and self._last_read_at > 0.0
                and now - self._last_read_at < _FRONT_DOOR_SECRET_REFRESH_FLOOR_SECONDS
            ):
                raise _FrontDoorSecretUnavailable() from self._last_error
            self._last_read_at = now
            try:
                value = self._read(self._name)
            except Exception as exc:
                self._value = ""
                self._last_error = exc
                raise _FrontDoorSecretUnavailable() from exc
            if not isinstance(value, str) or not _FRONT_DOOR_SECRET.match(value):
                self._value = ""
                self._last_error = None
                raise _FrontDoorSecretUnavailable()
            self._value = value
            self._fetched_at = now
            self._last_error = None
            return value


# _front_door_ssm_client_instance is the boto3 SSM client for this execution
# environment, created on the first parameter read.
#
# The guard makes creation one-shot across overlapping requests. botocore
# documents client creation as not thread-safe, so two concurrent first reads in
# a Web Function could otherwise build two clients (one leaking its socket pool,
# or observing a half-registered component set).
_front_door_ssm_client_instance: Any = None
_front_door_ssm_client_lock = threading.Lock()


def _front_door_ssm_client() -> Any:
    global _front_door_ssm_client_instance
    with _front_door_ssm_client_lock:
        if _front_door_ssm_client_instance is None:
            try:
                import boto3  # type: ignore[import-not-found]
            except ImportError as exc:
                raise RuntimeError("apptheory: boto3 is required to read a front-door secret parameter") from exc
            _front_door_ssm_client_instance = boto3.client("ssm")
        return _front_door_ssm_client_instance


def _default_front_door_secret_reader(parameter_name: str) -> str:
    """Read the parameter from Parameter Store with decryption enabled."""
    output = _front_door_ssm_client().get_parameter(Name=parameter_name, WithDecryption=True)
    value = (output or {}).get("Parameter", {}).get("Value")
    if not isinstance(value, str) or value == "":
        raise RuntimeError("apptheory: the front-door secret parameter returned an empty value")
    return value


def _first_header_value(headers: Any, name: str) -> str:
    if not headers:
        return ""
    key = name.strip().lower()
    for raw_key, values in headers.items():
        if str(raw_key).strip().lower() != key:
            continue
        return str((values or [""])[0])
    return ""


def _compose_route_guards(first: RouteGuard | None, second: RouteGuard | None) -> RouteGuard | None:
    """Composes two pre-middleware guards: the first refusal wins."""
    if first is None:
        return second
    if second is None:
        return first

    def guard(ctx: Context) -> Response | None:
        denied = _resolve(first(ctx))
        if denied is not None:
            return denied
        return _resolve(second(ctx))

    return guard


def _build_inventory(config: _NormalizedConfig) -> RouteInventory:
    authorization_routes_attached = config.transport_posture != "none-public"
    endpoints = supported_endpoint_templates()
    facades = _index_by_kind(supported_oauth_facade_templates())
    discovery = _index_by_kind(supported_oauth_discovery_templates())
    if len(endpoints) != len(facades) or len(endpoints) != len(discovery):
        raise ValueError(f"{_ERROR_PREFIX} incomplete {CONTRACT_VERSION} route template inventory")

    routes: list[FacadeRoute] = []
    for endpoint in endpoints:
        facade = facades.get(endpoint["kind"])
        discovery_template = discovery.get(endpoint["kind"])
        if facade is None or discovery_template is None:
            raise ValueError(
                f"{_ERROR_PREFIX} incomplete {CONTRACT_VERSION} routes for endpoint kind {_quote(endpoint['kind'])}"
            )
        routes.append(
            FacadeRoute(
                kind=endpoint["kind"],
                mcp_pattern=endpoint["mcp_pattern"],
                mcp_methods=list(_MCP_METHODS),
                protected_resource_pattern=endpoint["protected_resource_path"],
                discovery_canonical_pattern=discovery_template["canonical_pattern"],
                discovery_suffix_pattern=discovery_template["suffix_pattern"],
                authorize_pattern=facade["authorize_pattern"],
                token_pattern=facade["token_pattern"],
                register_pattern=facade["register_pattern"],
                authorization_routes_attached=authorization_routes_attached,
            )
        )
    return RouteInventory(
        contract_version=CONTRACT_VERSION,
        routes=routes,
        root_authorization_server_pattern=authorization_server_path_for_resource_path("/"),
        root_authorization_server_attached=config.root_authorization_server is not None
        and authorization_routes_attached,
        callback_pattern=config.upstream_callback_path,
        issuer_mode=config.issuer_mode,
    )


def _normalize_url_mode(config: FacadeConfig) -> tuple[str, set[str]]:
    if config.url_mode == URL_MODE_PUBLIC_BASE_URL:
        public_base_url = _normalize_public_base_url(config.public_base_url or "")
        if public_base_url is None:
            raise ValueError(
                f"{_ERROR_PREFIX} public base URL mode requires an absolute HTTPS URL or loopback HTTP URL "
                "without a path, query, or fragment"
            )
        if len(config.allowed_hostnames or []) != 0:
            raise ValueError(f"{_ERROR_PREFIX} public base URL mode cannot configure allowed hostnames")
        return public_base_url, set()
    if config.url_mode == URL_MODE_REQUEST_HOST:
        if (config.public_base_url or "").strip() != "":
            raise ValueError(f"{_ERROR_PREFIX} request-host mode cannot also configure a public base URL")
        return "", _normalize_allowed_hostnames(config.allowed_hostnames)
    raise ValueError(f"{_ERROR_PREFIX} URL mode must be public_base_url or request_host")


def _transport_posture_declaration(config: _NormalizedConfig) -> AuthPosture:
    """Return the SecureApp auth posture the facade declares for the three MCP
    transport routes.

    IAM and JWT are gateway-fronted postures whose plain-App expression is the
    RequireAuth route option, which requires a resolved principal; the SecureApp
    counterpart of that requirement is ``authenticated()``, so the application's
    own principal resolver stays the authority for the transport route.
    Runtime-bearer declares ``public()`` because the RFC 9728 bearer guard runs
    as route metadata before application middleware and fails closed; the
    declared posture itself performs no principal resolution. None-public is
    deliberately public by contract.
    """
    if config.transport_posture in ("iam", "jwt"):
        return authenticated()
    return public()


def _build_registrations(config: _NormalizedConfig, inventory: RouteInventory) -> list[_RouteRegistration]:
    registrations: list[_RouteRegistration] = []
    auth_required = config.transport_posture in ("iam", "jwt")
    transport_posture = _transport_posture_declaration(config)
    transport_guard = (
        require_bearer_token_guard(config.require_bearer_token) if config.require_bearer_token is not None else None
    )
    # Every other facade route is public by contract: a client must reach the
    # RFC 9728 metadata before it holds a token, /authorize and /token are the
    # unauthenticated client-facing protocol surface (PKCE and the single-use code
    # are the authority there), RFC 7591 registration admits public clients only,
    # and the upstream callback pins state and iss.
    surface_posture = public()
    for route in inventory.routes:
        handler = _checked_mcp_handler(route.kind, config.mcp_handler)
        registrations.append(
            _RouteRegistration(
                "POST", route.mcp_pattern, handler, auth_required, guard=transport_guard, posture=transport_posture
            )
        )
        registrations.append(
            _RouteRegistration(
                "GET", route.mcp_pattern, handler, auth_required, guard=transport_guard, posture=transport_posture
            )
        )
        registrations.append(
            _RouteRegistration(
                "DELETE", route.mcp_pattern, handler, auth_required, guard=transport_guard, posture=transport_posture
            )
        )
        # The OAuth surface follows the posture-derived inventory, not mere
        # handler presence: under the none-public posture nothing OAuth-surface
        # registers, so the runtime surface cannot disagree with the CDK
        # construct's authorizationRoutesAttached inventory field.
        if not route.authorization_routes_attached:
            continue
        registrations.append(
            _RouteRegistration(
                "GET",
                route.protected_resource_pattern,
                _observe_facade_refusal(config.refusal_hook, _protected_resource_handler(config, route.kind)),
                False,
                posture=surface_posture,
            )
        )

        discovery_handler = _observe_facade_refusal(
            config.refusal_hook,
            _authorization_server_handler(config, route.kind),
        )
        registrations.append(
            _RouteRegistration(
                "GET", route.discovery_canonical_pattern, discovery_handler, False, posture=surface_posture
            )
        )
        registrations.append(
            _RouteRegistration("GET", route.discovery_suffix_pattern, discovery_handler, False, posture=surface_posture)
        )

        if config.authorize_handlers is not None and config.token_handlers is not None:
            registrations.append(
                _RouteRegistration(
                    "GET",
                    route.authorize_pattern,
                    _checked_oauth_facade_handler(
                        route.kind,
                        True,
                        config.refusal_hook,
                        config.authorize_handlers[route.kind],
                    ),
                    False,
                    posture=surface_posture,
                )
            )
            registrations.append(
                _RouteRegistration(
                    "POST",
                    route.token_pattern,
                    _checked_oauth_facade_handler(
                        route.kind,
                        False,
                        config.refusal_hook,
                        config.token_handlers[route.kind],
                    ),
                    False,
                    posture=surface_posture,
                )
            )
        if config.front_channel is not None:
            authorize_handler = _front_channel_authorize_handler(config, route.kind)
            token_handler = _front_channel_token_handler(config, route.kind)
            registrations.append(
                _RouteRegistration(
                    "GET",
                    route.authorize_pattern,
                    _checked_oauth_facade_handler(route.kind, True, config.refusal_hook, authorize_handler),
                    False,
                    posture=surface_posture,
                )
            )
            registrations.append(
                _RouteRegistration(
                    "POST",
                    route.token_pattern,
                    _checked_oauth_facade_handler(route.kind, False, config.refusal_hook, token_handler),
                    False,
                    posture=surface_posture,
                )
            )
            # The RFC 7591 registration route is part of the front channel, so it
            # follows the same posture-derived mount: it is never reached under
            # the none-public posture, where nothing of the OAuth surface
            # registers.
            registrations.append(
                _RouteRegistration(
                    "POST",
                    route.register_pattern,
                    _checked_register_handler(
                        route.kind,
                        config.refusal_hook,
                        _front_channel_register_handler(config, route.kind),
                    ),
                    False,
                    posture=surface_posture,
                )
            )
        if config.register_handlers is not None:
            registrations.append(
                _RouteRegistration(
                    "POST",
                    route.register_pattern,
                    _checked_register_handler(route.kind, config.refusal_hook, config.register_handlers[route.kind]),
                    False,
                    posture=surface_posture,
                )
            )

    if inventory.root_authorization_server_attached:
        if (
            config.root_authorization_server is None
            or config.root_discovery_path != inventory.root_authorization_server_pattern
        ):
            raise ValueError(f"{_ERROR_PREFIX} root authorization-server inventory is inconsistent")
        root_document = config.root_authorization_server
        registrations.append(
            _RouteRegistration(
                "GET",
                inventory.root_authorization_server_pattern,
                _with_metadata_headers(lambda _ctx, _document=root_document: _metadata_response(_document)),
                False,
                posture=surface_posture,
            )
        )
    # The callback route is wrapped like every other facade route: its refusals
    # are the ones a real client hits most often (a replayed state, a mismatched
    # iss, a revoked handle), so leaving it unwrapped was the one 4xx on the
    # facade surface with no telemetry at all. The event carries the status and a
    # closed reason slug only -- never a code, a state, or a token from the query
    # string.
    if inventory.callback_pattern != "" and config.callback_handler is not None:
        registrations.append(
            _RouteRegistration(
                "GET",
                inventory.callback_pattern,
                _observe_facade_refusal(config.refusal_hook, config.callback_handler),
                False,
                posture=surface_posture,
            )
        )
    if inventory.callback_pattern != "" and config.front_channel is not None:
        registrations.append(
            _RouteRegistration(
                "GET",
                inventory.callback_pattern,
                _observe_facade_refusal(config.refusal_hook, _front_channel_callback_handler(config)),
                False,
                posture=surface_posture,
            )
        )

    _validate_route_registrations(registrations)
    if config.front_door_guard is not None:
        # The front-door check covers every derived route in the construct's
        # inventory (transport and OAuth facade), and it runs before the
        # transport credential guard: a request that did not arrive through the
        # declared front door is refused before any other admission work.
        for registration in registrations:
            registration.guard = _compose_route_guards(config.front_door_guard, registration.guard)
    return registrations


def _validate_route_registrations(registrations: list[_RouteRegistration]) -> None:
    probe = create_app(tier="p0")
    _validate_registration_entries(
        registrations,
        lambda method, registration: probe.handle(
            method,
            registration.pattern,
            registration.handler,
            auth_required=registration.auth_required,
        ),
    )


def _preflight_secure_registrations(secure_app: SecureApp, registrations: list[_RouteRegistration]) -> None:
    """The SecureApp counterpart to :func:`_validate_route_registrations`: it
    proves the whole plan before the caller's app receives any route, so a plan
    the registrar rejects is all-or-nothing.

    It runs the same two checks, both before the first mount: the plan is
    installed on a throwaway tier-P0 SecureApp, so an invalid entry, a duplicate
    inside the plan, or a pattern or posture the surface refuses fails with the
    caller's app untouched; then every planned route is compared with the routes
    the caller's SecureApp already declares on any surface that shares the
    router, so a collision with an application route is reported before the
    first mount too. The SecureApp surface publishes
    its declared routes, so both failure classes can be pre-checked; the plain
    ``App`` surface publishes no route table, so :func:`register_mcp_facade` can
    pre-check the plan only.
    """
    probe = SecureApp(tier="p0")

    def install(method: str, registration: _RouteRegistration) -> None:
        probe.handle(
            method,
            registration.pattern,
            registration.handler,
            _declared_posture(registration),
        )

    _validate_registration_entries(registrations, install)

    declared: set[str] = set()
    for route in secure_app.routes():
        key = _shared_router_route_key(route)
        if key is not None:
            declared.add(key)
    for planned in probe.routes():
        key = _shared_router_route_key(planned)
        if key is None:
            continue
        if key in declared:
            raise ValueError(f"{_ERROR_PREFIX} route {key} is already registered on the secure app")


def _shared_router_route_key(route: SecureRoute) -> str | None:
    """Return the exact key the shared router's duplicate check compares for one
    declared route, or ``None`` when that route is not on the shared router.

    That check is surface-agnostic: it compares the canonical method and path of
    every route the router owns, whichever surface declared it, and
    :meth:`SecureApp.appsync_field` mounts on that same router (``GET /<field>``
    for ``Query`` and ``Subscription``, ``POST /<field>`` for ``Mutation``).
    :meth:`SecureApp.routes` reports the same canonical method and path for both
    surfaces, so the ``http`` and ``appsync`` surfaces key identically here and
    an AppSync field that occupies a planned route's key is caught before the
    first mount.

    The ``websocket`` surface is the one exception. Its route keys live in their
    own table with their own duplicate check, keyed by route key; it declares
    neither a method nor a path, and it never reaches the router, so it cannot
    occupy a router key. Returning ``None`` for it is what stops this comparison
    from inventing a collision out of that empty method and path.
    """
    if route.surface == _SECURE_WEBSOCKET_SURFACE:
        return None
    return f"{route.method} {route.path}"


def _declared_posture(registration: _RouteRegistration) -> AuthPosture:
    """Return the posture a registration declares, refusing one that declares
    none: the closed-by-default surface never guesses an authority for a route,
    so a route reaches it only with a posture an adopter stated.
    """
    posture = registration.posture
    if posture is None:
        raise ValueError(f"{_ERROR_PREFIX} route {registration.method} {registration.pattern} declares no auth posture")
    return posture


def _validate_registration_entries(
    registrations: list[_RouteRegistration],
    install: Callable[[str, _RouteRegistration], object],
) -> None:
    """Apply the surface-independent inventory checks: every entry must name a
    method, pattern, and handler, must not duplicate another entry, and must be
    acceptable to install.
    """
    seen: set[str] = set()
    for registration in registrations:
        method = str(registration.method or "").strip().upper()
        key = f"{method} {registration.pattern}"
        if method == "" or registration.pattern == "" or registration.handler is None:
            raise ValueError(f"{_ERROR_PREFIX} invalid route inventory entry {_quote(key)}")
        if key in seen:
            raise ValueError(f"{_ERROR_PREFIX} duplicate route inventory entry {key}")
        seen.add(key)
        try:
            install(method, registration)
        except Exception as err:
            raise ValueError(f"{_ERROR_PREFIX} invalid or duplicate route inventory entry {key}: {err}") from err


def _register_routes(app: App, registrations: list[_RouteRegistration]) -> None:
    for registration in registrations:
        try:
            app.handle(
                registration.method,
                registration.pattern,
                registration.handler,
                auth_required=registration.auth_required,
                guard=registration.guard,
            )
        except Exception as err:
            raise ValueError(f"{_ERROR_PREFIX} register {registration.method} {registration.pattern}: {err}") from err


def _register_secure_routes(secure_app: SecureApp, registrations: list[_RouteRegistration]) -> None:
    for registration in registrations:
        try:
            secure_app.handle(
                registration.method,
                registration.pattern,
                registration.handler,
                _declared_posture(registration),
                guard=registration.guard,
            )
        except Exception as err:
            raise ValueError(f"{_ERROR_PREFIX} register {registration.method} {registration.pattern}: {err}") from err


def _index_by_kind(templates: list[dict[str, str]]) -> dict[str, dict[str, str]]:
    return {template["kind"]: template for template in templates}


def _build_application_handlers(
    authorize_factory: HandlerFactory | None,
    token_factory: HandlerFactory | None,
) -> tuple[dict[str, Handler] | None, dict[str, Handler] | None]:
    if authorize_factory is None and token_factory is None:
        return None, None
    if authorize_factory is None or token_factory is None:
        raise ValueError(f"{_ERROR_PREFIX} authorize and token handler factories must be configured together")
    authorize_handlers: dict[str, Handler] = {}
    token_handlers: dict[str, Handler] = {}
    for template in supported_endpoint_templates():
        kind = template["kind"]
        authorize = authorize_factory(kind)
        token = token_factory(kind)
        if authorize is None or token is None:
            raise ValueError(
                f"{_ERROR_PREFIX} application handler factory returned nil for endpoint kind {_quote(kind)}"
            )
        authorize_handlers[kind] = authorize
        token_handlers[kind] = token
    return authorize_handlers, token_handlers


def _build_register_handlers(factory: HandlerFactory | None) -> dict[str, Handler] | None:
    if factory is None:
        return None
    handlers: dict[str, Handler] = {}
    for template in supported_endpoint_templates():
        kind = template["kind"]
        handler = factory(kind)
        if handler is None:
            raise ValueError(f"{_ERROR_PREFIX} register handler factory returned nil for endpoint kind {_quote(kind)}")
        handlers[kind] = handler
    return handlers


def _normalize_allowed_hostnames(configured: list[str] | None) -> set[str]:
    values = list(configured or [])
    if not values:
        raise ValueError(f"{_ERROR_PREFIX} request-host mode requires at least one allowed hostname")
    normalized: set[str] = set()
    for raw in values:
        hostname = _normalize_allowed_hostname(raw)
        if hostname is None:
            raise ValueError(f"{_ERROR_PREFIX} allowed hostname {_quote(raw)} must be a hostname or hostname:port")
        normalized.add(hostname)
    return normalized


def _normalize_root_discovery_config(
    config: RootDiscoveryConfig | None,
) -> tuple[dict[str, Any] | None, str]:
    if config is None:
        return None, ""
    issuer = _normalize_https_url(config.issuer_url, True)
    if issuer is None:
        raise ValueError(
            f"{_ERROR_PREFIX} root discovery issuer URL must be an absolute HTTPS URL without query or fragment"
        )
    authorize = _normalize_https_url(config.authorization_endpoint_url, False)
    if authorize is None:
        raise ValueError(
            f"{_ERROR_PREFIX} root discovery authorization endpoint URL must be an absolute HTTPS URL without fragment"
        )
    token_endpoint = _normalize_https_url(config.token_endpoint_url, False)
    if token_endpoint is None:
        raise ValueError(
            f"{_ERROR_PREFIX} root discovery token endpoint URL must be an absolute HTTPS URL without fragment"
        )
    registration = _normalize_https_url(config.registration_endpoint_url, False)
    if registration is None:
        raise ValueError(
            f"{_ERROR_PREFIX} root discovery registration endpoint URL must be an absolute HTTPS URL without fragment"
        )
    jwks = _normalize_https_url(config.jwks_uri, False)
    if jwks is None:
        raise ValueError(f"{_ERROR_PREFIX} root discovery JWKS URI must be an absolute HTTPS URL without fragment")
    try:
        scopes = _normalize_non_empty_list("root discovery scope", config.scopes)
    except ValueError as err:
        raise ValueError(f"{_ERROR_PREFIX} {err}") from err
    capabilities = default_capabilities()
    document: dict[str, Any] = {
        "issuer": issuer,
        "authorization_endpoint": authorize,
        "token_endpoint": token_endpoint,
        "registration_endpoint": registration,
        "jwks_uri": jwks,
        "response_types_supported": list(capabilities.response_types or []),
        "grant_types_supported": list(capabilities.grant_types or []),
        "token_endpoint_auth_methods_supported": list(capabilities.token_endpoint_auth_methods or []),
        "code_challenge_methods_supported": list(capabilities.code_challenge_methods or []),
        "scopes_supported": scopes,
    }
    return document, authorization_server_path_for_resource_path("/")


def _normalize_scopes(configured: dict[str, list[str]] | None) -> dict[str, list[str]]:
    configured = dict(configured or {})
    templates = supported_endpoint_templates()
    supported = {template["kind"] for template in templates}
    for kind in configured:
        if kind not in supported:
            raise ValueError(f"{_ERROR_PREFIX} scopes configured for unsupported endpoint kind {_quote(kind)}")

    normalized: dict[str, list[str]] = {}
    for template in templates:
        kind = template["kind"]
        if kind not in configured:
            raise ValueError(f"{_ERROR_PREFIX} scopes are required for endpoint kind {_quote(kind)}")
        try:
            normalized[kind] = _normalize_non_empty_list("scope", configured[kind])
        except ValueError as err:
            raise ValueError(f"{_ERROR_PREFIX} endpoint kind {_quote(kind)}: {err}") from err
    return normalized


def _normalize_capabilities(configured: FacadeCapabilities | None) -> FacadeCapabilities:
    defaults = default_capabilities()
    specs: tuple[tuple[str, str, list[str]], ...] = (
        ("response type", "response_types", defaults.response_types or []),
        ("grant type", "grant_types", defaults.grant_types or []),
        ("token endpoint auth method", "token_endpoint_auth_methods", defaults.token_endpoint_auth_methods or []),
        ("code challenge method", "code_challenge_methods", defaults.code_challenge_methods or []),
    )
    resolved: dict[str, list[str]] = {}
    for label, attribute, fallback in specs:
        value = getattr(configured, attribute) if configured is not None else None
        if value is None:
            value = fallback
        try:
            resolved[attribute] = _normalize_non_empty_list(label, value)
        except ValueError as err:
            raise ValueError(f"{_ERROR_PREFIX} {err}") from err
    return FacadeCapabilities(**resolved)


def _normalize_non_empty_list(label: str, values: list[str] | None) -> list[str]:
    """Trim each value, reject an empty value, de-duplicate preserving order,
    and require at least one value.
    """
    seen: set[str] = set()
    normalized: list[str] = []
    for raw in values or []:
        value = str(raw or "").strip()
        if value == "":
            raise ValueError(f"{label} values cannot be empty")
        try:
            value.encode("utf-8")
        except UnicodeEncodeError as err:
            raise ValueError(f"{label} values must be well-formed Unicode") from err
        if value in seen:
            continue
        seen.add(value)
        normalized.append(value)
    if not normalized:
        raise ValueError(f"at least one {label} is required")
    return normalized


_REFUSAL_STATUSES = frozenset({400, 401, 403, 404, 405})


def _observe_facade_refusal(
    hook: Callable[[RefusalEvent], None] | None,
    next_handler: Handler,
) -> Handler:
    """Wraps one facade route handler so every 400, 401, 403, 404, and 405 it
    renders produces exactly one structured refusal event. The MCP transport
    routes are not wrapped here: they report through the MCP handler's own hook.
    """
    if hook is None:
        return next_handler

    def handler(ctx: Context) -> Response:
        response = _resolve(next_handler(ctx))
        try:
            if response is not None and response.status in _REFUSAL_STATUSES:
                code = _facade_response_error_code(response)
                hook(
                    RefusalEvent(
                        at=ctx.now(),
                        event_class="facade",
                        reason=code or REFUSAL_REASON_UNCLASSIFIED,
                        status=response.status,
                        method=ctx.request.method,
                        path=ctx.request.path,
                        error_code=code,
                        challenge=_response_challenge(response.headers),
                    )
                )
        except Exception:  # noqa: BLE001 - telemetry can never fail a request
            return response
        return response

    return handler


def _facade_response_error_code(response: Response) -> str:
    """Reads the client-facing error code from either facade error body shape."""
    try:
        payload = jsonlib.loads(bytes(response.body or b"").decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        return ""
    if not isinstance(payload, dict):
        return ""
    error = payload.get("error")
    if isinstance(error, str):
        return error.strip()
    if isinstance(error, dict):
        code = error.get("code")
        if isinstance(code, str):
            return code.strip()
    return ""


def _response_challenge(headers: dict[str, list[str]] | None) -> str:
    """Names the WWW-Authenticate form a refusal carried."""
    for name, values in (headers or {}).items():
        if str(name).strip().lower() != "www-authenticate":
            continue
        challenge = str((values or [""])[0])
        if "insufficient_scope" in challenge:
            return "insufficient_scope"
        if "resource_metadata" in challenge:
            return "resource_metadata"
        return "bare"
    return ""


def _checked_mcp_handler(kind: str, next_handler: Handler) -> Handler:
    def handler(ctx: Context) -> Response:
        try:
            endpoint = _endpoint_from_mcp_request(ctx)
        except Exception:  # noqa: BLE001
            raise ValueError(f"{_ERROR_PREFIX} request path does not identify endpoint kind {_quote(kind)}") from None
        if endpoint.kind != kind:
            raise ValueError(f"{_ERROR_PREFIX} request path does not identify endpoint kind {_quote(kind)}")
        return _resolve(next_handler(ctx))

    return handler


def _checked_oauth_facade_handler(
    kind: str,
    authorize: bool,
    hook: Callable[[RefusalEvent], None] | None,
    next_handler: Handler,
) -> Handler:
    next_handler = _observe_facade_refusal(hook, next_handler)

    def handler(ctx: Context) -> Response:
        endpoint = _endpoint_from_route_params(ctx, kind)
        expected_path = endpoint.oauth_authorize_path() if authorize else endpoint.oauth_token_path()
        if ctx.request.path != expected_path:
            raise ValueError(
                f"{_ERROR_PREFIX} request path is not an OAuth facade path for endpoint kind {_quote(kind)}"
            )
        return _resolve(next_handler(ctx))

    return handler


def _checked_register_handler(
    kind: str,
    hook: Callable[[RefusalEvent], None] | None,
    next_handler: Handler,
) -> Handler:
    next_handler = _observe_facade_refusal(hook, next_handler)

    def handler(ctx: Context) -> Response:
        endpoint = _endpoint_from_route_params(ctx, kind)
        expected_path = endpoint.oauth_register_path()
        if ctx.request.path != expected_path:
            raise ValueError(
                f"{_ERROR_PREFIX} request path is not a registration path for endpoint kind {_quote(kind)}"
            )
        return _resolve(next_handler(ctx))

    return handler


def _protected_resource_handler(config: _NormalizedConfig, kind: str) -> Handler:
    def build(ctx: Context) -> Response:
        endpoint = _endpoint_from_protected_resource_request(ctx)
        if endpoint.kind != kind:
            raise ValueError(f"{_ERROR_PREFIX} protected-resource path does not identify endpoint kind {_quote(kind)}")
        resource_url = _build_absolute_url(config, ctx, endpoint.mcp_path())
        authorization_servers = [resource_url] if config.issuer_mode == ISSUER_MODE_ROUTE else [config.issuer_url]
        document: dict[str, Any] = {
            "resource": resource_url,
            "authorization_servers": list(authorization_servers),
        }
        if config.jwks_uri:
            document["jwks_uri"] = config.jwks_uri
        scopes = config.scopes[kind]
        if scopes:
            document["scopes_supported"] = list(scopes)
        return _with_metadata_headers(lambda _ctx, _document=document: _metadata_response(_document))(ctx)

    return _serve_metadata(build)


def _authorization_server_handler(config: _NormalizedConfig, kind: str) -> Handler:
    def build(ctx: Context) -> Response:
        endpoint = _endpoint_from_discovery_request(ctx, kind)
        authorize_url = _build_absolute_url(config, ctx, endpoint.oauth_authorize_path())
        token_url = _build_absolute_url(config, ctx, endpoint.oauth_token_path())
        issuer, registration_endpoint = _routed_issuer_and_registration(config, ctx, endpoint)
        document: dict[str, Any] = {
            "issuer": issuer,
            "authorization_endpoint": authorize_url,
            "token_endpoint": token_url,
            # The member sits between token_endpoint and jwks_uri in Go's struct
            # order, so it is spliced in positionally and omitted entirely when
            # no register route is mounted.
            **({"registration_endpoint": registration_endpoint} if registration_endpoint is not None else {}),
            "jwks_uri": config.jwks_uri,
            "response_types_supported": list(config.capabilities.response_types or []),
            "grant_types_supported": list(config.capabilities.grant_types or []),
            "token_endpoint_auth_methods_supported": list(config.capabilities.token_endpoint_auth_methods or []),
            "code_challenge_methods_supported": list(config.capabilities.code_challenge_methods or []),
            "scopes_supported": list(config.scopes[kind]),
            # The member follows front-channel ownership: it is advertised only
            # while the framework-owned front channel serves the authorization
            # responses, because only then does the facade send RFC 9207 `iss`
            # on the client callback, on success and on error redirects alike.
            # An application-owned AuthorizeHandler/TokenHandler pair (no front
            # channel) leaves it absent, as do the root discovery document and
            # the generic builder, neither of which serves the front channel.
            **({"authorization_response_iss_parameter_supported": True} if config.front_channel is not None else {}),
        }
        return _with_metadata_headers(lambda _ctx, _document=document: _metadata_response(_document))(ctx)

    return _serve_metadata(build)


def _serve_metadata(build: Callable[[Context], Response]) -> Handler:
    """Render a metadata request-origin failure as its HTTP 400 response."""

    def handler(ctx: Context) -> Response:
        try:
            return build(ctx)
        except Exception as err:
            response = _metadata_request_failure(err)
            if response is not None:
                return response
            raise

    return handler


def _registration_route_mounted(config: _NormalizedConfig) -> bool:
    """Report whether the registration loop mounts the RFC 7591 /register route.

    The front channel owns the route, and an explicit register handler mounts it
    on its own.
    """
    return config.front_channel is not None or config.register_handlers is not None


def _routed_issuer_and_registration(
    config: _NormalizedConfig, ctx: Context, endpoint: EndpointPath
) -> tuple[str, str | None]:
    """Return the issuer and registration endpoint the routed RFC 8414 document
    advertises.

    In route issuer mode the route URL is the issuer and the registration
    endpoint is the route's own derived /register path, so the advertised URL
    and the mounted route cannot drift. The registration member is advertised
    exactly when the /register route is mounted, so a facade that mounts no
    register route omits it instead of advertising a URL that 404s; ``None``
    means the document carries no member.
    """
    mounted = _registration_route_mounted(config)
    if config.issuer_mode != ISSUER_MODE_ROUTE:
        return config.issuer_url, config.registration_endpoint_url if mounted else None
    return (
        _build_absolute_url(config, ctx, endpoint.mcp_path()),
        _build_absolute_url(config, ctx, endpoint.oauth_register_path()) if mounted else None,
    )


def _endpoint_from_mcp_request(ctx: Context | None) -> EndpointPath:
    if ctx is None:
        raise ValueError(f"{_ERROR_PREFIX} request context is required")
    return parse_mcp_path(ctx.request.path)


def _endpoint_from_protected_resource_request(ctx: Context | None) -> EndpointPath:
    if ctx is None:
        raise ValueError(f"{_ERROR_PREFIX} request context is required")
    resource_path = resource_path_from_protected_resource_path(ctx.request.path)
    return parse_mcp_path(resource_path)


def _endpoint_from_discovery_request(ctx: Context | None, kind: str) -> EndpointPath:
    if ctx is None:
        raise ValueError(f"{_ERROR_PREFIX} request context is required")
    endpoint = _endpoint_from_route_params(ctx, kind)
    canonical_path = endpoint.oauth_authorization_server_path()
    suffix_path = endpoint.oauth_authorization_server_suffix_path()
    if ctx.request.path != canonical_path and ctx.request.path != suffix_path:
        raise ValueError(f"{_ERROR_PREFIX} request path is not a discovery path for endpoint kind {_quote(kind)}")
    return endpoint


def _endpoint_from_route_params(ctx: Context | None, kind: str) -> EndpointPath:
    if ctx is None:
        raise ValueError(f"{_ERROR_PREFIX} request context is required")
    candidate = EndpointPath(
        kind=kind,
        client_namespace=ctx.param(PARAM_CLIENT_NAMESPACE),
        partner_id=ctx.param(PARAM_PARTNER_ID),
        agent_id=ctx.param(PARAM_AGENT_ID),
    )
    return parse_mcp_path(candidate.mcp_path())


def _build_absolute_url(config: _NormalizedConfig, ctx: Context | None, route_path: str) -> str:
    base_url = config.public_base_url
    if config.url_mode == URL_MODE_REQUEST_HOST:
        if ctx is None:
            raise _MetadataRequestError("request context is required for request-host URL mode")
        normalized = normalize_request_origin(origin_url(ctx.request.headers))
        if normalized is None:
            raise _MetadataRequestError("request host is missing or unsafe")
        base_url = normalized
        origin = _parse_absolute_url(base_url)
        if origin is None:
            raise ValueError(f"{_ERROR_PREFIX} normalized request origin is invalid")
        if _request_host_allowlist_key(origin) not in config.allowed_hostnames:
            raise _MetadataRequestError("request host is not allowlisted")
    absolute = _absolute_url_for_path(base_url, route_path)
    if absolute is None:
        raise ValueError(f"{_ERROR_PREFIX} cannot build absolute URL for route path {_quote(route_path)}")
    return absolute


def _metadata_request_failure(err: Exception) -> Response | None:
    if not isinstance(err, _MetadataRequestError):
        return None
    return normalize_response(
        Response(
            status=400,
            headers={
                "cache-control": ["no-store"],
                "content-type": ["application/json; charset=utf-8"],
                "vary": [METADATA_VARY_HEADER],
            },
            cookies=[],
            body=_METADATA_REQUEST_BODY,
            is_base64=False,
        )
    )


def _require_metadata_failure(err: _MetadataRequestError) -> Response:
    failure = _metadata_request_failure(err)
    if failure is None:
        raise err
    return failure


def _metadata_response(document: dict[str, Any]) -> Response:
    # Go marshals the document with json.Marshal, which emits compact JSON in
    # struct-field order. The framework ``json()`` helper sorts keys and would
    # not match, so the ordered document is serialized here verbatim.
    serialized = jsonlib.dumps(document, ensure_ascii=False, separators=(",", ":"))
    # Go's encoding/json HTML-escapes these characters, so replace them here to
    # keep the metadata document bytes identical across the Go/TS/Py runtimes.
    serialized = (
        serialized.replace("&", "\\u0026")
        .replace("<", "\\u003c")
        .replace(">", "\\u003e")
        .replace("\u2028", "\\u2028")
        .replace("\u2029", "\\u2029")
    )
    body = serialized.encode("utf-8")
    return normalize_response(
        Response(
            status=200,
            headers={"content-type": ["application/json; charset=utf-8"]},
            cookies=[],
            body=body,
            is_base64=False,
        )
    )


def _with_metadata_headers(next_handler: Callable[[Context], Response]) -> Callable[[Context], Response]:
    def handler(ctx: Context) -> Response:
        response = next_handler(ctx)
        if response is None:
            return response
        headers = response.headers if response.headers is not None else {}
        headers["cache-control"] = ["no-store"]
        headers["vary"] = [METADATA_VARY_HEADER]
        response.headers = headers
        return response

    return handler


# ---------------------------------------------------------------------------
# Framework-owned front channel (DESIGN section 8)
# ---------------------------------------------------------------------------


def _front_channel_authorize_handler(config: _NormalizedConfig, kind: str) -> Handler:
    def handler(ctx: Context) -> Response:
        return _handle_authorize(config, kind, ctx)

    return handler


def _front_channel_token_handler(config: _NormalizedConfig, kind: str) -> Handler:
    def handler(ctx: Context) -> Response:
        return _handle_token(config, kind, ctx)

    return handler


def _front_channel_register_handler(config: _NormalizedConfig, kind: str) -> Handler:
    """Build the framework-owned per-kind RFC 7591 registration handler. It is
    only called when the front-channel field set is declared, so the route is
    mounted exactly when the facade owns the OAuth surface.
    """

    def handler(ctx: Context) -> Response:
        return _handle_register(config, kind, ctx)

    return handler


def _front_channel_callback_handler(config: _NormalizedConfig) -> Handler:
    def handler(ctx: Context) -> Response:
        return _handle_callback(config, ctx)

    return handler


def _handle_authorize(config: _NormalizedConfig, kind: str, ctx: Context) -> Response:
    """Terminate the client-facing front channel (DESIGN section 8.1): validate
    the registered client and its exact redirect URI before any redirect, require
    S256 PKCE, record a single-use transaction, and send the browser upstream with
    the facade's own client, callback, PKCE verifier, fresh state, resource,
    hints, and clamped scope set.
    """
    try:
        return _handle_authorize_inner(config, kind, ctx)
    except _MetadataRequestError as err:
        return _require_metadata_failure(err)


def _handle_authorize_inner(config: _NormalizedConfig, kind: str, ctx: Context) -> Response:
    front = config.front_channel
    if front is None:
        raise ValueError(f"{_ERROR_PREFIX} front channel is not configured")
    endpoint = _endpoint_from_route_params(ctx, kind)
    resource = _build_absolute_url(config, ctx, endpoint.mcp_path())
    issuer = _front_channel_route_issuer(config, ctx, endpoint)

    # Validation order (DESIGN section 8.1): client, redirect URI, response_type,
    # S256 PKCE, state, resource, scope. Errors raised before the redirect URI is
    # validated render an error page and never redirect.
    client_id = _first_query_value(ctx.request.query, "client_id")
    if client_id.strip() == "":
        return _facade_error_page(400, "invalid_request")
    client = front.stores.client.get(hash_key(client_id))
    if client is None:
        return _facade_error_page(400, "invalid_client")
    # The advertising route resource is the comparison value of the bound-route
    # check: it was resolved above with _build_absolute_url over the route MCP
    # path, the same derivation the registration handler bound the client record
    # with.
    if _client_bound_route_refused(client, resource):
        return _facade_error_page(400, "invalid_client")

    redirect_uri = _first_query_value(ctx.request.query, "redirect_uri")
    if not _registered_redirect_uri(client.redirect_uris, redirect_uri):
        # Open-redirect defense: an unmatched redirect URI never redirects.
        return _facade_error_page(400, "invalid_request")
    client_state = _first_query_value(ctx.request.query, "state")
    if _first_query_value(ctx.request.query, "response_type") != "code":
        return _facade_client_error_redirect(redirect_uri, issuer, client_state, "invalid_request")
    challenge = _first_query_value(ctx.request.query, "code_challenge")
    if _first_query_value(ctx.request.query, "code_challenge_method") != "S256" or not _valid_s256_challenge(challenge):
        return _facade_client_error_redirect(redirect_uri, issuer, client_state, "invalid_request")
    requested_resource = _first_query_value(ctx.request.query, "resource").strip()
    if requested_resource != "" and canonical_resource_url(requested_resource) != resource:
        return _facade_client_error_redirect(redirect_uri, issuer, client_state, "invalid_target")
    scopes, ok = _clamp_requested_scopes(ctx.request.query.get("scope") or [], config.scopes[kind])
    if not ok:
        return _facade_client_error_redirect(redirect_uri, issuer, client_state, "invalid_request")
    upstream_scopes = [*scopes, *front.lifecycle_scopes]

    hints: dict[str, str] = {}
    if front.provider_hints is not None:
        try:
            hints = dict(front.provider_hints(ctx) or {})
        except Exception:  # noqa: BLE001 - a provider-call failure is the gateway-class 502 that never redirects
            return _facade_upstream_error_page()

    upstream_state = _new_opaque_token()
    code_verifier = new_pkce_code_verifier()
    upstream_challenge = pkce_challenge_s256(code_verifier)
    callback_url = _build_absolute_url(config, ctx, config.upstream_callback_path)

    transaction = TransactionRecord(
        state_hash=hash_key(upstream_state),
        client_id_hash=hash_key(client_id),
        client_id=client_id,
        redirect_uri=redirect_uri,
        code_challenge=challenge,
        code_challenge_method="S256",
        client_state=client_state,
        encrypted_upstream_code_verifier=code_verifier,
        scopes=list(scopes),
        canonical_resource=resource,
        endpoint_kind=kind,
        client_namespace=endpoint.client_namespace,
        partner_id=endpoint.partner_id,
        agent_id=endpoint.agent_id,
        status=_FRONT_CHANNEL_TRANSACTION_STATUS_PENDING,
    )
    try:
        front.stores.transaction.put(transaction)
    except TransactionCapacityExceededError:
        # The store's outstanding-transaction bound is a bounded, retryable refusal
        # of this caller, not an internal failure: answering 500 would report a
        # capacity decision as a bug, and redirecting would pretend a transaction
        # was stored. Nothing is stored when this refusal is raised.
        return _facade_error_page(503, "temporarily_unavailable")

    try:
        upstream_url = front.provider.authorization_url(
            AuthorizationRequest(
                upstream_client_id=front.upstream_client_id,
                callback_url=callback_url,
                code_challenge=upstream_challenge,
                code_challenge_method="S256",
                state=upstream_state,
                resource=resource,
                scopes=upstream_scopes,
                hints=hints,
            )
        )
    except Exception:  # noqa: BLE001 - provider failure is the distinct 502 class
        return _facade_upstream_error_page()
    return _facade_upstream_redirect(upstream_url)


def _handle_callback(config: _NormalizedConfig, ctx: Context) -> Response:
    """Complete the upstream leg (DESIGN section 8.2): verify the upstream
    RFC 9207 ``iss`` before consuming the transaction or exchanging the code, so
    an absent or mismatched ``iss`` fails closed without touching state. Any
    provider failure after that is the distinct 502 ``upstream_error`` class,
    never the facade's own 400.
    """
    try:
        return _handle_callback_inner(config, ctx)
    except _MetadataRequestError as err:
        return _require_metadata_failure(err)


def _handle_callback_inner(config: _NormalizedConfig, ctx: Context) -> Response:
    front = config.front_channel
    if front is None:
        raise ValueError(f"{_ERROR_PREFIX} front channel is not configured")
    expected_issuer = canonicalize_issuer_url(front.upstream_issuer)
    if expected_issuer is None:
        raise ValueError(f"{_ERROR_PREFIX} front channel upstream issuer is not canonicalizable")
    claimed_issuer = canonicalize_issuer_url(_first_query_value(ctx.request.query, "iss"))
    if claimed_issuer is None or claimed_issuer != expected_issuer:
        return _facade_error_page(400, "invalid_request")
    code = _first_query_value(ctx.request.query, "code").strip()
    state = _first_query_value(ctx.request.query, "state").strip()
    if code == "" or state == "":
        return _facade_error_page(400, "invalid_request")

    transaction = front.stores.transaction.consume(hash_key(state))
    if transaction is None or transaction.status == STATUS_EXPIRED:
        # An unminted, replayed, and expired state are one response class: the
        # transaction store burns on first consume, so they are indistinguishable
        # and stay indistinguishable on purpose (T10).
        return _facade_error_page(400, "invalid_request")

    callback_url = _build_absolute_url(config, ctx, config.upstream_callback_path)
    try:
        token_set = front.provider.exchange_code(
            CodeExchangeRequest(
                code=code,
                upstream_client_id=front.upstream_client_id,
                callback_url=callback_url,
                code_verifier=transaction.encrypted_upstream_code_verifier,
            )
        )
    except Exception:  # noqa: BLE001 - provider failure is the distinct 502 class
        return _facade_upstream_error_page()
    try:
        claims = front.provider.validate_access_token(
            token_set.access_token,
            TokenExpectations(
                expected_issuer=front.upstream_issuer,
                expected_audience=transaction.canonical_resource,
                allowed_authorized_parties=[front.upstream_client_id],
            ),
        )
    except Exception:  # noqa: BLE001 - provider failure is the distinct 502 class
        return _facade_upstream_error_page()

    handle = _new_opaque_token()
    broker_store = front.stores.route_refresh_broker
    create_family = getattr(broker_store, "create_family", None)
    if not callable(create_family):
        raise ValueError(f"{_ERROR_PREFIX} route refresh broker store lacks the transactional family capability")
    broker = RouteRefreshBrokerRecord(
        handle_hash=hash_key(handle),
        issuer=front.upstream_issuer,
        canonical_resource=transaction.canonical_resource,
        client_namespace=transaction.client_namespace,
        endpoint_kind=transaction.endpoint_kind,
        partner_id=transaction.partner_id,
        agent_id=transaction.agent_id,
        client_id_hash=transaction.client_id_hash,
        subject_id_hash=hash_key(claims.subject),
        scopes=list(transaction.scopes),
        scope_fingerprint=_facade_scope_fingerprint(transaction.scopes),
        encrypted_upstream_refresh_token=token_set.refresh_token,
        upstream_refresh_token_hash=hash_key(token_set.refresh_token),
        upstream_client_id=front.upstream_client_id,
        status=STATUS_ISSUED,
        chain_generation=REFRESH_CHAIN_ROOT_GENERATION,
        family_hash=hash_key(handle),
    )
    stored_broker = cast("Any", create_family)(broker)
    event = _event_from_record(stored_broker)
    event.event_class = ROUTE_REFRESH_EVENT_ISSUED
    event.status_to = STATUS_ISSUED
    event.at = ctx.now()
    _emit_route_refresh(front, event)

    facade_code = _new_opaque_token()
    code_record = AuthorizationCodeRecord(
        code_hash=hash_key(facade_code),
        client_id_hash=transaction.client_id_hash,
        client_id=transaction.client_id,
        redirect_uri=transaction.redirect_uri,
        code_challenge=transaction.code_challenge,
        code_challenge_method=transaction.code_challenge_method,
        scopes=list(transaction.scopes),
        canonical_resource=transaction.canonical_resource,
        endpoint_kind=transaction.endpoint_kind,
        client_namespace=transaction.client_namespace,
        partner_id=transaction.partner_id,
        agent_id=transaction.agent_id,
        route_refresh_handle_hash=broker.handle_hash,
        encrypted_route_refresh_handle=handle,
        encrypted_token_response=_encode_token_set(token_set),
        status=STATUS_ISSUED,
    )
    front.stores.authorization_code.put(code_record)

    issuer = _front_channel_route_issuer(
        config,
        ctx,
        EndpointPath(
            kind=transaction.endpoint_kind,
            client_namespace=transaction.client_namespace,
            partner_id=transaction.partner_id,
            agent_id=transaction.agent_id,
        ),
    )
    values: dict[str, list[str]] = {"code": [facade_code], "iss": [issuer]}
    if transaction.client_state != "":
        values["state"] = [transaction.client_state]
    return _facade_client_redirect(transaction.redirect_uri, values)


def _handle_token(config: _NormalizedConfig, kind: str, ctx: Context) -> Response:
    """Serve the token endpoint (DESIGN section 8.4). It owns the
    authorization_code grant and the brokered refresh grant; the refresh grant's
    mechanics live in the block below.
    """
    front = config.front_channel
    if front is None:
        raise ValueError(f"{_ERROR_PREFIX} front channel is not configured")
    try:
        form = _parse_form(ctx.request.body)
    except (UnicodeDecodeError, ValueError):
        return _facade_error_page(400, "invalid_request")
    grant_type = _first_form_value(form, "grant_type")
    if grant_type == "":
        return _facade_error_page(400, "invalid_request")
    if grant_type == "authorization_code":
        try:
            return _handle_authorization_code_grant(config, kind, ctx, form)
        except _MetadataRequestError as err:
            return _require_metadata_failure(err)
    if grant_type == "refresh_token":
        try:
            return _handle_refresh_token_grant(config, kind, ctx, form)
        except _MetadataRequestError as err:
            return _require_metadata_failure(err)
    return _facade_error_page(400, "unsupported_grant_type")


def _handle_authorization_code_grant(
    config: _NormalizedConfig,
    kind: str,
    ctx: Context,
    form: dict[str, list[str]],
) -> Response:
    front = config.front_channel
    if front is None:
        raise ValueError(f"{_ERROR_PREFIX} front channel is not configured")
    code = _first_form_value(form, "code").strip()
    redirect_uri = _first_form_value(form, "redirect_uri")
    verifier = _first_form_value(form, "code_verifier")
    if code == "" or redirect_uri.strip() == "" or verifier.strip() == "":
        return _facade_error_page(400, "invalid_request")
    client_id, failure = _token_client(config, kind, ctx, form)
    if failure is not None:
        return failure
    return _redeem_authorization_code(front, kind, form, code, redirect_uri, verifier, client_id)


def _token_client(
    config: _NormalizedConfig,
    kind: str,
    ctx: Context,
    form: dict[str, list[str]],
) -> tuple[str, Response | None]:
    """Authenticate the public client at the token endpoint: the client id must
    be registered, its record must claim the public auth method, and a record the
    registration handler bound to an advertising route must be presented at that
    same route (DESIGN section 8.3, THREAT_MODEL T5). A missing client id, an
    unknown client, and a route-mismatched client are the same ``invalid_client``
    response, so the response is not an oracle. The route resource is resolved
    before the store read, so an unresolvable request host fails closed for every
    client rather than only for a registered one.
    """
    front = config.front_channel
    if front is None:
        raise ValueError(f"{_ERROR_PREFIX} front channel is not configured")
    client_id = _first_form_value(form, "client_id").strip()
    if client_id == "":
        return "", _facade_error_page(400, "invalid_client")
    endpoint = _endpoint_from_route_params(ctx, kind)
    route_resource = _build_absolute_url(config, ctx, endpoint.mcp_path())
    client = front.stores.client.get(hash_key(client_id))
    if client is None:
        return "", _facade_error_page(400, "invalid_client")
    # Only public clients are registered through the facade; a client record
    # that claims another authentication method fails closed.
    method = str(client.token_endpoint_auth_method or "").strip()
    if method != "" and method != "none":
        return "", _facade_error_page(400, "invalid_client")
    if _client_bound_route_refused(client, route_resource):
        return "", _facade_error_page(400, "invalid_client")
    return client_id, None


def _redeem_authorization_code(
    front: _FrontChannelConfig,
    kind: str,
    form: dict[str, list[str]],
    code: str,
    redirect_uri: str,
    verifier: str,
    client_id: str,
) -> Response:
    result = front.stores.authorization_code.consume(hash_key(code))
    if result is None:
        return _facade_error_page(400, "invalid_grant")
    if result.replayed:
        # T2: a replayed code revokes the broker record it minted, so the
        # refresh handle from that authorization dies with the replay.
        _revoke_replayed_broker(front, result.record)
        return _facade_error_page(400, "invalid_grant")
    if result.expired or result.record is None:
        return _facade_error_page(400, "invalid_grant")
    record = result.record
    if not _code_record_binding_matches(record, client_id, redirect_uri, kind):
        return _facade_error_page(400, "invalid_grant")
    if not _verifier_matches(verifier, record.code_challenge):
        return _facade_error_page(400, "invalid_grant")
    if not _requested_resource_matches(record, _first_form_value(form, "resource")):
        return _facade_error_page(400, "invalid_target")
    token_set = _decode_token_response(record.encrypted_token_response)
    return _facade_token_response(token_set, record.encrypted_route_refresh_handle)


def _revoke_replayed_broker(front: _FrontChannelConfig, record: AuthorizationCodeRecord | None) -> None:
    if record is None or not record.route_refresh_handle_hash:
        return
    with contextlib.suppress(KeyError, BrokerExpiredError):
        front.stores.route_refresh_broker.revoke(record.route_refresh_handle_hash)


def _code_record_binding_matches(record: AuthorizationCodeRecord, client_id: str, redirect_uri: str, kind: str) -> bool:
    return (
        record.client_id == client_id
        and record.redirect_uri == redirect_uri
        and record.endpoint_kind == kind
        and record.code_challenge_method == "S256"
    )


def _verifier_matches(verifier: str, challenge: str) -> bool:
    try:
        return pkce_verify_s256(verifier, challenge)
    except ValueError:
        return False


def _requested_resource_matches(record: AuthorizationCodeRecord, requested: str) -> bool:
    value = requested.strip()
    return value == "" or canonical_resource_url(value) == record.canonical_resource


def _decode_token_response(value: str) -> dict[str, Any]:
    try:
        token_set = jsonlib.loads(value)
    except ValueError as err:
        raise ValueError(f"{_ERROR_PREFIX} facade code record does not carry a token response: {err}") from err
    if not isinstance(token_set, dict):
        raise ValueError(f"{_ERROR_PREFIX} facade code record does not carry a token response")
    return token_set


# ---------------------------------------------------------------------------
# Brokered refresh grant (DESIGN section 8.4 mechanic 4)
# ---------------------------------------------------------------------------


def _event_from_record(record: RouteRefreshBrokerRecord | None) -> RouteRefreshEvent:
    """Copies the identity fields every route refresh event carries from a
    broker record."""
    if record is None:
        return RouteRefreshEvent()
    return RouteRefreshEvent(
        issuer=record.issuer,
        stage=record.stage,
        canonical_resource=record.canonical_resource,
        client_namespace=record.client_namespace,
        endpoint_kind=record.endpoint_kind,
        partner_id=record.partner_id,
        agent_id=record.agent_id,
        client_id_hash=record.client_id_hash,
        subject_id_hash=record.subject_id_hash,
        handle_hash=record.handle_hash,
        family_hash=record.family_hash,
        scope_fingerprint=record.scope_fingerprint,
        chain_generation=record.chain_generation,
        status_from=record.status,
    )


def _emit_route_refresh(front: _FrontChannelConfig, event: RouteRefreshEvent) -> None:
    """Delivers one event to the configured hook. An absent hook is a no-op and
    a hook that raises is contained, so telemetry can never fail a refresh."""
    hook = front.events
    if hook is None:
        return
    with contextlib.suppress(Exception):
        hook(event)


def _emit_validation_rejected(
    front: _FrontChannelConfig,
    ctx: Context,
    reason: str,
    error_code: str,
) -> None:
    """Reports a local validation rejection the request had no record identity
    to attribute yet."""
    _emit_route_refresh(
        front,
        RouteRefreshEvent(
            event_class=ROUTE_REFRESH_EVENT_VALIDATION_REJECTED,
            reason=reason,
            error_code=error_code,
            at=ctx.now(),
        ),
    )


def _emit_record_state_rejection(
    front: _FrontChannelConfig,
    ctx: Context,
    record: RouteRefreshBrokerRecord | None,
    reason: str,
    expiry_signal: str,
) -> None:
    """Reports a record-state rejection, including the store's internal
    absent-versus-expired signal. The client-facing body stays the uniform
    ``invalid_grant``."""
    event = _event_from_record(record)
    event.event_class = ROUTE_REFRESH_EVENT_VALIDATION_REJECTED
    event.reason = reason
    event.error_code = "invalid_grant"
    event.expiry_signal = expiry_signal
    event.at = ctx.now()
    _emit_route_refresh(front, event)


def _emit_state_failure(
    front: _FrontChannelConfig,
    ctx: Context,
    record: RouteRefreshBrokerRecord | None,
    reason: str,
    upstream_class: str = "",
    *,
    chain_depth: int = 0,
    error_code: str = "",
) -> None:
    """Reports a store, lock, rewrite, or upstream failure that rendered the
    retryable class."""
    event = _event_from_record(record)
    event.event_class = ROUTE_REFRESH_EVENT_STATE_FAILURE
    event.reason = reason
    event.upstream_class = upstream_class
    event.chain_depth = chain_depth
    event.error_code = error_code
    event.at = ctx.now()
    _emit_route_refresh(front, event)


def _handle_refresh_token_grant(  # noqa: C901 - the validation order is the security contract
    config: _NormalizedConfig,
    kind: str,
    ctx: Context,
    form: dict[str, list[str]],
) -> Response:
    """Serve the brokered refresh half of the token endpoint (DESIGN section 8.4
    mechanic 4, journey step 9). The client presents the framework-minted opaque
    route handle the code exchange returned as ``refresh_token``; the broker
    record that handle is keyed by is the only place upstream refresh material
    lives, and neither that material nor an upstream ``id_token`` can reach the
    client.

    Validation order is ruling R1: cheap local checks first, and neither the lock
    nor the upstream call happens until the request is known valid. Concurrency
    is ruling R2: exactly one upstream refresh call per rotation however many
    callers present the same handle, a bounded wait for a caller that loses the
    lock race, and a configured grace window in which the rotated (previous)
    handle replays the successor tokens byte-for-byte. Beyond grace the chain
    generation classifies the presentation, and no beyond-grace serve ever
    carries handle material. Ruling R4 binds the request's scope and resource,
    and a handle is additionally bound to the route it was minted for (DESIGN
    section 7: the broker record binds resource, so a handle is a route handle).
    """
    front = config.front_channel
    if front is None:
        raise ValueError(f"{_ERROR_PREFIX} front channel is not configured")
    # R1.1: bound the handle before anything else is read. The bound applies to
    # the presented bytes, so an oversized value costs the facade one comparison.
    handle = _first_form_value(form, "refresh_token")
    if handle.strip() == "" or _utf8_byte_length(handle) > _FRONT_CHANNEL_MAX_REFRESH_HANDLE_BYTES:
        _emit_validation_rejected(front, ctx, ROUTE_REFRESH_REASON_HANDLE_MALFORMED, "invalid_request")
        return _facade_error_page(400, "invalid_request")
    # R1.2: identify the registered client through the existing token-client
    # check, which already performs the R1.1 client_id requirement (a missing or
    # empty client_id is its own first refusal), the DCR bound-route enforcement,
    # and the public-auth-method check. Its failure is returned verbatim.
    client_id, failure = _token_client(config, kind, ctx, form)
    if failure is not None:
        _emit_validation_rejected(front, ctx, ROUTE_REFRESH_REASON_CLIENT_REJECTED, "invalid_client")
        return failure
    # R1.5 (ruling R4): the bound resource a handle may be redeemed for is the
    # advertising route resource of the request being served — the same
    # derivation the record was bound with at authorize — so a handle minted for
    # one route cannot be redeemed at another. The parameter check of ruling R4
    # alone is not enough, because a request that omits ``resource`` is served as
    # if it asked for the bound resource; comparing the served route closes that.
    endpoint = _endpoint_from_route_params(ctx, kind)
    route_resource = _build_absolute_url(config, ctx, endpoint.mcp_path())
    # R2: the coalesce wait budget is measured with REAL elapsed time
    # (``time.monotonic``), never the framework clock, because the wait has to
    # terminate even when the framework clock is frozen or moved by a caller: it
    # is an operational backpressure bound, not a security decision. Grace,
    # record lifetime, and rotation timestamps all use the injected framework
    # clock (``ctx.now()``), which is what makes them deterministic and testable.
    start = time.monotonic()
    while True:
        record, response = _resolve_refresh_record(front, ctx, form, client_id, handle, route_resource)
        if response is not None:
            return response
        if record is None:  # pragma: no cover - _resolve_refresh_record always pairs one with the other
            return _facade_temporarily_unavailable_page()
        # A record minted before the family policy carries no family identity. It
        # is migrated in code rather than refused: the client that holds it has a
        # live upstream grant, and demanding a manual re-login would be a break,
        # not a migration.
        if record.family_hash == "":
            effective, served = _adopt_legacy_lineage(config, ctx, record)
            if served is not None:
                return served
            if effective is None:
                if time.monotonic() - start >= _REFRESH_COALESCE_WAIT_CAP_SECONDS:
                    return _facade_temporarily_unavailable_page()
                time.sleep(_REFRESH_COALESCE_POLL_INTERVAL_SECONDS)
                continue
            record = effective
        # A presented record that carries a grace deadline was rotated away. The
        # live grace replay was already served inside _resolve_refresh_record, so
        # this is a stale predecessor: rotate the family's head, not the
        # predecessor, so the upstream is never presented material that has
        # already been rotated (an upstream that detects reuse would otherwise
        # revoke the grant on ordinary client behaviour).
        stale = record.grace_expires_at is not None
        lineage_verified = False
        target = record
        # R2 post-timeout lineage-verify. A record that carries an unconfirmed
        # rotation attempt may already have had its upstream material consumed by
        # the attempt whose response never arrived. Before presenting anything,
        # verify the family's lineage: if the live head has moved on, the successor
        # already exists and the stale material is never presented again — the head
        # is rotated for the client instead.
        if not stale and record.rotation_unconfirmed_at is not None:
            head, failure = _refresh_family_head(config, ctx, record)
            if failure is not None:
                return failure
            if head is None:  # pragma: no cover - _refresh_family_head pairs one with the other
                return _facade_temporarily_unavailable_page()
            if head.handle_hash != record.handle_hash:
                target = head
                stale = True
                lineage_verified = True
        if stale and not lineage_verified:
            head, failure = _refresh_family_head(config, ctx, record)
            if failure is not None:
                return failure
            if head is None:  # pragma: no cover - _refresh_family_head pairs one with the other
                return _facade_temporarily_unavailable_page()
            target = head
        lock_owner = _new_opaque_token()
        try:
            locked = front.stores.route_refresh_broker.acquire_lock(target.handle_hash, lock_owner, target.version)
        except Exception as err:  # noqa: BLE001 - classified by _refresh_lock_failure
            failure, wait = _refresh_lock_failure(err, time.monotonic() - start)
            if failure is not None:
                return failure
            if wait:
                time.sleep(_REFRESH_COALESCE_POLL_INTERVAL_SECONDS)
            continue
        event = _event_from_record(target)
        event.event_class = ROUTE_REFRESH_EVENT_LOCK_ACQUIRED
        event.status_to = STATUS_REFRESHING
        event.at = ctx.now()
        _emit_route_refresh(front, event)
        if stale:
            return _rotate_stale_predecessor(config, ctx, record, locked, lineage_verified)
        return _rotate_refresh_grant(config, ctx, target, locked)


def _refresh_lock_failure(err: Exception, elapsed: float) -> tuple[Response | None, bool]:
    """Classifies a failed lock acquisition (ruling R2's lock section) and
    returns the response that ends the request, or ``None`` to retry — waiting one
    poll interval first when the returned bool is true. A held lock and a stale
    version are both retried until the coalesce cap, because the record may
    already carry the winner's completed rotation by the next read; both wait the
    poll interval before re-reading, so the retry is a bounded, yielding wait
    rather than a spin. A revoked, expired, or missing record is the same
    ``invalid_grant`` every unusable handle gets; and any other store failure is
    the retryable class, because a store that cannot answer the lock must not
    become an unlimited refresh path.
    """
    capped = elapsed >= _REFRESH_COALESCE_WAIT_CAP_SECONDS
    if isinstance(err, BrokerLockedError):
        if capped:
            return _facade_temporarily_unavailable_page(), False
        return None, True
    if isinstance(err, BrokerVersionConflictError):
        if capped:
            return _facade_temporarily_unavailable_page(), False
        return None, True
    if isinstance(
        err,
        (
            BrokerRevokedError,
            BrokerExpiredError,
            BrokerLegacyLineageUnsupportedError,
            KeyError,
        ),
    ):
        return _facade_error_page(400, "invalid_grant"), False
    return _facade_temporarily_unavailable_page(), False


def _resolve_refresh_record(
    front: _FrontChannelConfig,
    ctx: Context,
    form: dict[str, list[str]],
    client_id: str,
    handle: str,
    route_resource: str,
) -> tuple[RouteRefreshBrokerRecord | None, Response | None]:
    """Applies validation steps 3 to 6 of ruling R1 to the presented handle and
    returns the record whose lock may be acquired. A non-``None`` response ends
    the request here, without a lock and without an upstream call. A returned
    record with a grace deadline has been rotated away and its grace window has
    closed: the caller classifies that presentation.
    """
    # R1.3: read the record the handle is keyed by. A missing record, a record
    # whose local lifetime policy elapsed, a revoked record, a record bound to
    # another client, and a record bound to another route ALL render the SAME
    # invalid_grant body, so the response is never an oracle for which of the
    # five failed -- in particular, a handle redeemed at the wrong route is
    # indistinguishable from a handle that does not exist, which is what keeps
    # the route binding from becoming a handle-existence oracle. The store's
    # expired and absent signals remain distinguishable only in telemetry. A
    # store that cannot answer is the retryable class.
    try:
        record = front.stores.route_refresh_broker.get(hash_key(handle))
    except BrokerExpiredError:
        _emit_record_state_rejection(
            front, ctx, None, ROUTE_REFRESH_REASON_RECORD_EXPIRED, ROUTE_REFRESH_EXPIRY_SIGNAL_EXPIRED
        )
        return None, _facade_error_page(400, "invalid_grant")
    except BrokerRevokedError:
        _emit_record_state_rejection(front, ctx, None, ROUTE_REFRESH_REASON_RECORD_REVOKED, "")
        return None, _facade_error_page(400, "invalid_grant")
    except BrokerLegacyLineageUnsupportedError:
        _emit_record_state_rejection(front, ctx, None, ROUTE_REFRESH_REASON_LEGACY_LINEAGE, "")
        return None, _facade_error_page(400, "invalid_grant")
    except (BrokerFamilyStateUnavailableError, BrokerFamilyMismatchError):
        _emit_state_failure(front, ctx, None, ROUTE_REFRESH_REASON_FAMILY_STATE_UNAVAILABLE)
        return None, _facade_temporarily_unavailable_page()
    except Exception:  # noqa: BLE001 - a store that cannot answer is the retryable class
        _emit_state_failure(front, ctx, None, ROUTE_REFRESH_REASON_STORE_FAILURE)
        return None, _facade_temporarily_unavailable_page()
    if record is None:
        _emit_record_state_rejection(
            front, ctx, None, ROUTE_REFRESH_REASON_RECORD_ABSENT, ROUTE_REFRESH_EXPIRY_SIGNAL_ABSENT
        )
        return None, _facade_error_page(400, "invalid_grant")
    if record.client_id_hash != hash_key(client_id):
        _emit_record_state_rejection(front, ctx, record, ROUTE_REFRESH_REASON_CLIENT_MISMATCH, "")
        return None, _facade_error_page(400, "invalid_grant")
    if record.canonical_resource != route_resource:
        _emit_record_state_rejection(front, ctx, record, ROUTE_REFRESH_REASON_RESOURCE_MISMATCH, "")
        return None, _facade_error_page(400, "invalid_grant")
    if record.status == STATUS_REVOKED:
        _emit_record_state_rejection(front, ctx, record, ROUTE_REFRESH_REASON_RECORD_REVOKED, "")
        return None, _facade_error_page(400, "invalid_grant")
    # A family-less record predates the family policy. It is not refused: the
    # caller migrates it in code so a client that upgraded keeps working with no
    # manual data operation. A family-marked record with a generation below the
    # root is corrupt and fails closed before the lock and any upstream call.
    if record.family_hash != "" and record.chain_generation < REFRESH_CHAIN_ROOT_GENERATION:
        _emit_record_state_rejection(front, ctx, record, ROUTE_REFRESH_REASON_FAMILY_STATE_UNAVAILABLE, "")
        return None, _facade_error_page(400, "invalid_grant")
    # R1.4 reuse: a record that carries a grace deadline was rotated away. A live
    # window is served below; a closed one, or a stored body that is no longer
    # replayable, is returned to the caller as a stale predecessor and served by
    # rotating the family's live head.
    now = ctx.now()
    # R1.5 (ruling R4): scope and resource are validated on EVERY refresh
    # request, including one that will be answered from the grace window, so a
    # request that asks for something other than what the record grants is
    # refused rather than silently served.
    failure, failure_code = _refresh_request_binding_failure(form, record)
    if failure is not None:
        _emit_validation_rejected(front, ctx, ROUTE_REFRESH_REASON_BINDING_REJECTED, failure_code)
        return None, failure
    # R1.6 grace: the rotation completed inside the window, so the successor
    # response is replayed. The body carries the same access token and handle;
    # only expires_in is recomputed to the lifetime the credential has left.
    replay = _refresh_grace_response(record, now, front.policy.grace_window_seconds or 0)
    if replay is not None:
        event = _event_from_record(record)
        event.event_class = ROUTE_REFRESH_EVENT_GRACE_SERVED
        event.reason = ROUTE_REFRESH_REASON_SUCCESSOR_BODY
        event.at = now
        _emit_route_refresh(front, event)
        return None, replay
    return record, None


def _refresh_request_binding_failure(
    form: dict[str, list[str]],
    record: RouteRefreshBrokerRecord,
) -> tuple[Response | None, str]:
    """Applies ruling R4 to one refresh request: a present ``resource`` member
    must canonicalize to the bound resource and a present ``scope`` member must
    fingerprint to exactly the granted scope set. Presence — not emptiness — is
    what triggers a check, so an absent member takes the recorded value
    (allowed), while a present but empty scope is the empty set and is therefore
    refused like any other non-exact set. A requesting-wider-or-subset mode is
    deliberately not built. The second return value is the client-facing error
    code for telemetry, empty when the binding holds.
    """
    resource_present, resource = _present_form_value(form, "resource")
    if resource_present and canonical_resource_url(resource) != record.canonical_resource:
        return _facade_error_page(400, "invalid_target"), "invalid_target"
    scope_present, scope = _present_form_value(form, "scope")
    if scope_present and _facade_scope_fingerprint(scope.split()) != record.scope_fingerprint:
        return _facade_error_page(400, "invalid_scope"), "invalid_scope"
    return None, ""


def _present_form_value(form: dict[str, list[str]], name: str) -> tuple[bool, str]:
    """Reports whether the form carries the member at all, and returns its first
    value. ``dict.get`` cannot distinguish an absent member from a present empty
    one here, and ruling R4 needs exactly that distinction.
    """
    values = form.get(name)
    if not values:
        return False, ""
    return True, str(values[0])


def _refresh_grace_response(
    record: RouteRefreshBrokerRecord,
    now: datetime,
    grace_window_seconds: int,
) -> Response | None:
    """Renders the stored successor response when the rotation is still inside
    its grace window (ruling R1.6). The body carries the same access token and
    the same successor handle the winning caller received, so a lost response
    recovers without a second upstream call. Only ``expires_in`` is recomputed,
    because a replayed credential must be accepted by the resource for at least
    the lifetime the response states; a stored body whose access token has less
    than the credential floor left is not replayed at all, and the caller rotates
    a fresh one instead.
    """
    if record.grace_expires_at is None or now >= record.grace_expires_at:
        return None
    if record.encrypted_grace_refresh_response == "":
        return _facade_temporarily_unavailable_page()
    body = record.encrypted_grace_refresh_response.encode("utf-8")
    expires_at = record.grace_access_token_expires_at
    if expires_at is None:
        # A record written before the field existed: the rotation instant is the
        # grace deadline minus the window, and the stored body states the access
        # token's lifetime. An unknown lifetime is zero, which refuses the replay.
        expires_at = (
            record.grace_expires_at
            - timedelta(seconds=grace_window_seconds)
            + timedelta(seconds=_stored_access_token_lifetime_seconds(body))
        )
    remaining = (expires_at - now).total_seconds()
    if remaining < _REFRESH_CREDENTIAL_FLOOR_SECONDS:
        return None
    replayed = _replay_token_body(body, remaining)
    if replayed is None:
        return None
    return _refresh_token_page(replayed)


def _stored_access_token_lifetime_seconds(body: bytes) -> float:
    """The access-token lifetime a stored successor body states, or zero."""
    try:
        payload = jsonlib.loads(body.decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        return 0.0
    if not isinstance(payload, dict):
        return 0.0
    value = payload.get("expires_in")
    if isinstance(value, int | float) and not isinstance(value, bool) and value > 0:
        return float(value)
    return 0.0


def _replay_token_body(body: bytes, remaining_seconds: float) -> bytes | None:
    """Rewrites a stored successor body's ``expires_in`` to what the credential
    has left, so a replay never advertises a lifetime the access token does not
    have. The access token, its type, the scope, and the handle are unchanged.
    """
    try:
        payload = jsonlib.loads(body.decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        return None
    if not isinstance(payload, dict):
        return None
    payload["expires_in"] = max(1, int(remaining_seconds))
    return jsonlib.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")


def _perform_refresh_rotation(
    config: _NormalizedConfig,
    ctx: Context,
    presented: RouteRefreshBrokerRecord,
    locked: RouteRefreshBrokerRecord,
) -> tuple[_PersistedRotation | None, Response | None]:
    """Performs one persisted rotation under the held lock. Nothing is minted
    unless every write landed."""
    front = config.front_channel
    if front is None:
        raise ValueError(f"{_ERROR_PREFIX} front channel is not configured")
    # The rotation intent is persisted before any upstream material is presented,
    # so a process that loses the answer leaves evidence a later attempt can verify
    # lineage against. A failed write releases the lock and answers transiently
    # without calling the upstream.
    attempted, intent_failure = _take_rotation_intent(front, ctx, presented, locked)
    if intent_failure is not None:
        return None, intent_failure
    if attempted is not None:
        locked = attempted
    # The ONE upstream refresh call of this rotation is made under the lock, with
    # the client that owns the recorded material, bounded by the encoded budget.
    try:
        upstream = _refresh_upstream(front, locked)
    except Exception as err:  # noqa: BLE001 - mapped and unwound by _failed_refresh_grant
        return None, _failed_refresh_grant(config, ctx, presented, locked, err)
    handle = _new_opaque_token()
    successor = _successor_broker_record(presented, handle, upstream)
    # The successor response body is the token response the client receives and
    # the body the grace path replays. It carries the upstream access token
    # byte-for-byte and the framework's own handle, and never an id_token or any
    # upstream refresh material.
    body = _successor_token_body(upstream, handle)
    rotate_family = getattr(front.stores.route_refresh_broker, "rotate_family", None)
    if not callable(rotate_family):
        raise ValueError(f"{_ERROR_PREFIX} route refresh broker store lacks the transactional family capability")
    rotation = _PersistedRotation(
        body=body,
        successor=successor,
        grace_expires_at=ctx.now() + timedelta(seconds=front.policy.grace_window_seconds or 0),
        access_expires_at=ctx.now() + timedelta(seconds=_access_token_lifetime_seconds(upstream)),
    )
    # One atomic transaction creates the successor and updates the presented
    # record's grace response/status. There is deliberately no separate successor
    # put followed by a predecessor compare-and-swap: a crash between the two
    # would leave a minted successor nothing can revoke.
    try:
        cast("Any", rotate_family)(
            RouteRefreshFamilyRotation(
                presented_handle_hash=locked.handle_hash,
                lock_owner=locked.refresh_lock_owner,
                expected_version=locked.version,
                successor=successor,
                grace_refresh_response=body.decode("utf-8"),
                grace_expires_at=rotation.grace_expires_at,
                grace_access_token_expires_at=rotation.access_expires_at,
            )
        )
    except BrokerRevokedError:
        event = _event_from_record(presented)
        event.event_class = ROUTE_REFRESH_EVENT_REUSE
        event.reason = ROUTE_REFRESH_REASON_RECORD_REVOKED
        event.error_code = "invalid_grant"
        event.status_to = STATUS_REVOKED
        event.at = ctx.now()
        _emit_route_refresh(front, event)
        return None, _facade_error_page(400, "invalid_grant")
    except BrokerLegacyLineageUnsupportedError:
        _emit_state_failure(front, ctx, presented, ROUTE_REFRESH_REASON_LEGACY_LINEAGE)
        return None, _facade_error_page(400, "invalid_grant")
    except (BrokerFamilyStateUnavailableError, BrokerFamilyMismatchError):
        _release_refresh_lock(front, presented, locked)
        _emit_state_failure(front, ctx, presented, ROUTE_REFRESH_REASON_FAMILY_STATE_UNAVAILABLE)
        return None, _facade_temporarily_unavailable_page()
    except Exception:  # noqa: BLE001 - a rotation that did not land is the retryable class
        _release_refresh_lock(front, presented, locked)
        _emit_state_failure(front, ctx, presented, ROUTE_REFRESH_REASON_REWRITE_FAILURE)
        return None, _facade_temporarily_unavailable_page()
    event = _event_from_record(presented)
    event.event_class = ROUTE_REFRESH_EVENT_REFRESHED
    event.status_from = STATUS_REFRESHING
    event.status_to = STATUS_ACTIVE
    event.successor_handle_hash = successor.handle_hash
    event.family_hash = successor.family_hash
    event.chain_generation = successor.chain_generation
    event.previous_upstream_refresh_token_hash = presented.upstream_refresh_token_hash
    event.upstream_refresh_token_hash = successor.upstream_refresh_token_hash
    event.at = ctx.now()
    _emit_route_refresh(front, event)
    return rotation, None


@dataclass(slots=True)
class _PersistedRotation:
    """One persisted rotation: the body, the successor, and its deadlines."""

    body: bytes
    successor: RouteRefreshBrokerRecord
    grace_expires_at: datetime
    access_expires_at: datetime


def _access_token_lifetime_seconds(token_set: TokenSet) -> float:
    """The lifetime a token set states, in seconds; unknown is zero."""
    expires_in = token_set.expires_in or 0
    if expires_in <= 0:
        return 0.0
    return float(expires_in)


def _rotate_refresh_grant(
    config: _NormalizedConfig,
    ctx: Context,
    presented: RouteRefreshBrokerRecord,
    locked: RouteRefreshBrokerRecord,
) -> Response:
    """Serves the live head's rotation to the caller (the ordinary path)."""
    rotation, failure = _perform_refresh_rotation(config, ctx, presented, locked)
    if failure is not None:
        return failure
    if rotation is None:  # pragma: no cover - the pair is always one or the other
        return _facade_temporarily_unavailable_page()
    return _refresh_token_page(rotation.body)


def _rotate_stale_predecessor(
    config: _NormalizedConfig,
    ctx: Context,
    presented: RouteRefreshBrokerRecord,
    locked: RouteRefreshBrokerRecord,
    lineage_verified: bool = False,
) -> Response:
    """Serves a rotated-away handle whose grace window has closed. It rotates the
    family's live head -- never the predecessor, whose recorded material the
    upstream has already rotated -- and hands the client fresh credentials. The
    presented record is re-armed with the new body and a fresh grace window (best
    effort), so a retry storm inside one window is served from the stored body
    instead of buying another upstream rotation; the family is never revoked.
    """
    front = config.front_channel
    if front is None:
        raise ValueError(f"{_ERROR_PREFIX} front channel is not configured")
    rotation, failure = _perform_refresh_rotation(config, ctx, locked, locked)
    if failure is not None:
        return failure
    if rotation is None:  # pragma: no cover - the pair is always one or the other
        return _facade_temporarily_unavailable_page()
    _rearm_stale_predecessor(front, presented, rotation)
    event = _event_from_record(presented)
    event.event_class = ROUTE_REFRESH_EVENT_REUSE
    event.reason = ROUTE_REFRESH_REASON_LINEAGE_VERIFIED if lineage_verified else ROUTE_REFRESH_REASON_STALE_PREDECESSOR
    event.outcome = ROUTE_REFRESH_OUTCOME_ROTATED_FROM_HEAD
    event.successor_handle_hash = rotation.successor.handle_hash
    event.family_hash = rotation.successor.family_hash
    event.status_to = STATUS_ACTIVE
    event.at = ctx.now()
    _emit_route_refresh(front, event)
    return _refresh_token_page(rotation.body)


def _rearm_stale_predecessor(
    front: _FrontChannelConfig,
    presented: RouteRefreshBrokerRecord,
    rotation: _PersistedRotation,
) -> None:
    """Stores the rotation's body and deadlines on the presented predecessor so a
    repeat presentation inside the grace window replays it. Best effort: a failed
    compare-and-swap only means the next presentation rotates again.
    """
    try:
        current = front.stores.route_refresh_broker.get(presented.handle_hash)
    except Exception:  # noqa: BLE001 - best effort
        return
    if current is None:
        return
    try:
        current.encrypted_grace_refresh_response = rotation.body.decode("utf-8")
        current.grace_expires_at = rotation.grace_expires_at
        current.grace_access_token_expires_at = rotation.access_expires_at
        front.stores.route_refresh_broker.compare_and_swap(current, current.version)
    except Exception:  # noqa: BLE001 - best effort
        return


def _refresh_family_head(
    config: _NormalizedConfig,
    ctx: Context,
    presented: RouteRefreshBrokerRecord,
) -> tuple[RouteRefreshBrokerRecord | None, Response | None]:
    """Resolves the live head of the family a rotated-away handle belongs to: the
    highest-generation member with no grace deadline, and therefore the only one
    whose recorded upstream material is current. A family with no live head
    cannot rotate, so the handle is terminal.
    """
    front = config.front_channel
    if front is None:
        raise ValueError(f"{_ERROR_PREFIX} front channel is not configured")
    list_family = getattr(front.stores.route_refresh_broker, "list_family", None)
    if not callable(list_family):
        _emit_state_failure(front, ctx, presented, ROUTE_REFRESH_REASON_FAMILY_STATE_UNAVAILABLE)
        return None, _facade_temporarily_unavailable_page()
    try:
        members = cast("Any", list_family)(presented.family_hash)
    except Exception:  # noqa: BLE001 - a store that cannot answer is the retryable class
        _emit_state_failure(front, ctx, presented, ROUTE_REFRESH_REASON_FAMILY_STATE_UNAVAILABLE)
        return None, _facade_temporarily_unavailable_page()
    head = _live_family_head(members)
    if head is None:
        event = _event_from_record(presented)
        event.event_class = ROUTE_REFRESH_EVENT_REUSE
        event.reason = ROUTE_REFRESH_REASON_FAMILY_HEAD_ABSENT
        event.error_code = "invalid_grant"
        event.at = ctx.now()
        _emit_route_refresh(front, event)
        return None, _facade_error_page(400, "invalid_grant")
    return head, None


# What one upstream invalid_grant is evidence about, from the family's live head.
_TERMINAL_REFRESH_UNVERIFIED = "unverified"
_TERMINAL_REFRESH_SUPERSEDED = "superseded"
_TERMINAL_REFRESH_LIVE_HEAD = "live_head"


def _failed_terminal_refresh_grant(
    config: _NormalizedConfig,
    ctx: Context,
    presented: RouteRefreshBrokerRecord,
    locked: RouteRefreshBrokerRecord,
    error_class: str,
) -> Response:
    """Renders the one upstream verdict class that may be family-terminal, and
    only on corroborated evidence: the verdict is about the family's current live
    head and no rotation attempt of that record is unconfirmed inside the facade's
    ambiguity horizon. Every other shape stays transient — an unconfirmed attempt
    (a timeout, a lost response, the 16:00Z class), a verdict about superseded
    material, or a family the facade cannot read. Latency, a lost response, an
    informed serve-off state, and client naivety must never kill a family
    (contract R1/R5/R7).
    """
    front = config.front_channel
    if front is None:
        raise ValueError(f"{_ERROR_PREFIX} front channel is not configured")
    # The ambiguity check reads the marker from ``presented``, the copy read before
    # the lock and before this attempt's intent was written, so the marker just
    # persisted for this attempt is deliberately invisible here. That is correct
    # only because the attempt in hand carries the upstream's own definitive
    # answer; the marker exists to make later attempts, which read it back from the
    # store, cautious.
    if _refresh_verdict_ambiguous(front, presented, ctx.now()):
        _release_refresh_lock(front, presented, locked)
        event = _event_from_record(presented)
        event.event_class = ROUTE_REFRESH_EVENT_STATE_FAILURE
        event.reason = ROUTE_REFRESH_REASON_RECOVERY_PENDING
        event.upstream_class = error_class
        event.error_code = "temporarily_unavailable"
        event.at = ctx.now()
        _emit_route_refresh(front, event)
        return _facade_temporarily_unavailable_page()
    evidence = _terminal_refresh_evidence(front, presented)
    if evidence == _TERMINAL_REFRESH_SUPERSEDED:
        if presented.status == STATUS_REVOKED:
            # Already tombstoned: every presentation is the same terminal answer and
            # no second revocation is emitted.
            return _facade_error_page(400, "invalid_grant")
        _release_refresh_lock(front, presented, locked)
        event = _event_from_record(presented)
        event.event_class = ROUTE_REFRESH_EVENT_STATE_FAILURE
        event.reason = ROUTE_REFRESH_REASON_LINEAGE_VERIFIED
        event.upstream_class = error_class
        event.error_code = "temporarily_unavailable"
        event.at = ctx.now()
        _emit_route_refresh(front, event)
        return _facade_temporarily_unavailable_page()
    if evidence != _TERMINAL_REFRESH_LIVE_HEAD:
        _release_refresh_lock(front, presented, locked)
        _emit_state_failure(front, ctx, presented, ROUTE_REFRESH_REASON_FAMILY_STATE_UNAVAILABLE, error_class)
        return _facade_temporarily_unavailable_page()
    if not _revoke_family_for_record(front, presented):
        # The grant is dead upstream but could not be revoked here, so the client is
        # not told the handle is invalid while it is still live.
        _emit_state_failure(front, ctx, presented, ROUTE_REFRESH_REASON_STORE_FAILURE, error_class)
        return _facade_temporarily_unavailable_page()
    event = _event_from_record(presented)
    event.event_class = ROUTE_REFRESH_EVENT_UPSTREAM_REAUTH_REQUIRED
    event.reason = ROUTE_REFRESH_REASON_UPSTREAM_REJECTED
    event.upstream_class = error_class
    event.error_code = "invalid_grant"
    event.status_to = STATUS_REVOKED
    event.at = ctx.now()
    _emit_route_refresh(front, event)
    return _facade_error_page(400, "invalid_grant")


def _refresh_verdict_ambiguous(
    front: _FrontChannelConfig,
    record: RouteRefreshBrokerRecord,
    now: datetime,
) -> bool:
    """Reports whether the record carries an unconfirmed rotation attempt still
    inside the facade's ambiguity horizon. The horizon is the configured grace
    window: the facade's own recovery-attempt window, in which the upstream's walk
    can still serve replaced material and an invalid_grant cannot be told apart
    from a lost response. The marker's earliest instant is never moved forward, so
    retries cannot extend the horizon.
    """
    marker = record.rotation_unconfirmed_at
    if marker is None:
        return False
    horizon = timedelta(seconds=front.policy.grace_window_seconds or 0)
    return now <= marker + horizon


def _terminal_refresh_evidence(
    front: _FrontChannelConfig,
    presented: RouteRefreshBrokerRecord,
) -> str:
    """Classifies what an upstream verdict about the presented material is
    evidence of, from the family's live head. A family-less record cannot be
    family-revoked; it is treated as its own live head so the caller's revocation
    fails closed on the legacy path instead of revoking something.
    """
    if presented.family_hash == "":
        return _TERMINAL_REFRESH_LIVE_HEAD
    list_family = getattr(front.stores.route_refresh_broker, "list_family", None)
    if not callable(list_family):
        return _TERMINAL_REFRESH_UNVERIFIED
    try:
        members = list(cast("Any", list_family)(presented.family_hash))
    except Exception:  # noqa: BLE001 - an unreadable family draws no terminal conclusion
        return _TERMINAL_REFRESH_UNVERIFIED
    head = _live_family_head(members)
    if head is None:
        return _TERMINAL_REFRESH_SUPERSEDED
    if (
        head.handle_hash == presented.handle_hash
        and head.upstream_refresh_token_hash == presented.upstream_refresh_token_hash
    ):
        return _TERMINAL_REFRESH_LIVE_HEAD
    return _TERMINAL_REFRESH_SUPERSEDED


def _live_family_head(members: Any) -> RouteRefreshBrokerRecord | None:
    """Selects the record whose upstream material is current: the
    highest-generation member that is neither revoked nor rotated away. Ties are
    broken by handle hash so every caller resolves the same head.
    """
    head: RouteRefreshBrokerRecord | None = None
    for candidate in members:
        if candidate is None or candidate.status == STATUS_REVOKED:
            continue
        if candidate.grace_expires_at is not None:
            continue
        if candidate.chain_generation < REFRESH_CHAIN_ROOT_GENERATION:
            continue
        if (
            head is None
            or candidate.chain_generation > head.chain_generation
            or (candidate.chain_generation == head.chain_generation and candidate.handle_hash > head.handle_hash)
        ):
            head = candidate
    return head


def _take_rotation_intent(
    front: _FrontChannelConfig,
    ctx: Context,
    presented: RouteRefreshBrokerRecord,
    locked: RouteRefreshBrokerRecord,
) -> tuple[RouteRefreshBrokerRecord | None, Response | None]:
    """Persists, in the store, that this record's upstream material is about to be
    presented, and returns the locked record at its new version. It is the
    read-side twin of persist-before-ack: the facade never presents material it
    has not recorded an attempt for, so a process that loses the answer leaves
    evidence a later attempt can verify lineage against. A failed write releases
    the lock and answers transiently without calling the upstream.
    """
    if locked.rotation_unconfirmed_at is not None:
        return locked, None
    updated = replace(locked, rotation_unconfirmed_at=ctx.now())
    try:
        stored = front.stores.route_refresh_broker.compare_and_swap(updated, locked.version)
    except Exception:  # noqa: BLE001 - a failed intent write is the retryable class
        _release_refresh_lock(front, presented, locked)
        _emit_state_failure(front, ctx, presented, ROUTE_REFRESH_REASON_REWRITE_FAILURE)
        return None, _facade_temporarily_unavailable_page()
    return stored, None


def _refresh_upstream(front: _FrontChannelConfig, record: RouteRefreshBrokerRecord) -> Any:
    """Makes the ONE upstream refresh call of a rotation under the encoded budget.

    Python's provider SPI is synchronous, so the facade cannot interrupt a call in
    flight; it refuses to act on an answer that outlived the budget instead. A late
    answer is therefore unconfirmed exactly like a timeout: the marker stays, the
    client is told to retry, and the next attempt verifies lineage. The adapter's
    own transport timeout remains the mechanism that bounds the wait itself.
    """
    budget = front.policy.refresh_budget_seconds or DEFAULT_REFRESH_BUDGET_SECONDS
    started = time.monotonic()
    upstream = front.provider.refresh(
        RefreshRequest(
            refresh_material=record.encrypted_upstream_refresh_token,
            upstream_client_id=record.upstream_client_id,
        )
    )
    if time.monotonic() - started > budget:
        raise ProviderError(ERROR_TEMPORARILY_UNAVAILABLE, "refresh")
    return upstream


def _failed_refresh_grant(
    config: _NormalizedConfig,
    ctx: Context,
    presented: RouteRefreshBrokerRecord,
    locked: RouteRefreshBrokerRecord,
    upstream_error: Exception,
) -> Response:
    """Maps a failed upstream refresh call and unwinds the lock (ruling R1 step
    7's failure section). Only one class may be family-terminal — an upstream
    ``invalid_grant`` — and even that one is revocable only after lineage
    verification (see ``_failed_terminal_refresh_grant``). Every other failure
    releases the lock and reports its typed response; a failure to release leaves
    the lock to expire and never becomes a success.
    """
    front = config.front_channel
    if front is None:
        raise ValueError(f"{_ERROR_PREFIX} front channel is not configured")
    error_class = ERROR_TEMPORARILY_UNAVAILABLE
    if isinstance(upstream_error, ProviderError):
        error_class = upstream_error.error_class
    if error_class == ERROR_INVALID_GRANT:
        return _failed_terminal_refresh_grant(config, ctx, presented, locked, error_class)
    if error_class == ERROR_UPSTREAM:
        _release_refresh_lock(front, presented, locked)
        _emit_state_failure(
            front,
            ctx,
            presented,
            ROUTE_REFRESH_REASON_UPSTREAM_REJECTED,
            error_class,
            error_code="upstream_error",
        )
        return _facade_upstream_error_page()
    # ERROR_TEMPORARILY_UNAVAILABLE, ERROR_REAUTH_REQUIRED (a stale-or-replaced
    # signal is recovery-available under the rotation-recovery contract), and any
    # provider failure the adapter did not classify: transient by default, so the
    # lock is released, the unconfirmed-attempt marker is left in place, and the
    # caller is told to retry.
    _release_refresh_lock(front, presented, locked)
    _emit_state_failure(
        front,
        ctx,
        presented,
        ROUTE_REFRESH_REASON_UPSTREAM_REJECTED,
        error_class,
        error_code="temporarily_unavailable",
    )
    return _facade_temporarily_unavailable_page()


def _adopt_legacy_lineage(
    config: _NormalizedConfig,
    ctx: Context,
    presented: RouteRefreshBrokerRecord,
) -> tuple[RouteRefreshBrokerRecord | None, Response | None]:
    """Migrates a family-less record -- a handle minted before the family policy,
    including a v6.4.0-era lineage -- onto a fresh refresh family in code, with no
    manual data operation. It follows the stored successor links to the lineage's
    live head (the only record whose upstream material is current), then mints a
    generation-1 family root from that material and returns its token response. A
    sibling migration that already adopted the lineage is detected by finding a
    family-marked record at the end of the walk.

    A ``None`` record and a ``None`` response mean "retry the loop": another
    process holds the head's lock, or a concurrent migration won the
    family-create race.
    """
    front = config.front_channel
    if front is None:
        raise ValueError(f"{_ERROR_PREFIX} front channel is not configured")
    head = _legacy_lineage_head(front, presented)
    if head is None:
        event = _event_from_record(presented)
        event.event_class = ROUTE_REFRESH_EVENT_STATE_FAILURE
        event.reason = ROUTE_REFRESH_REASON_LEGACY_LINEAGE
        event.error_code = "invalid_grant"
        event.at = ctx.now()
        _emit_route_refresh(front, event)
        return None, _facade_error_page(400, "invalid_grant")
    if head.family_hash != "":
        return head, None
    if head.status == STATUS_REVOKED:
        _emit_record_state_rejection(front, ctx, head, ROUTE_REFRESH_REASON_RECORD_REVOKED, "")
        return None, _facade_error_page(400, "invalid_grant")
    try:
        locked = front.stores.route_refresh_broker.acquire_lock(head.handle_hash, _new_opaque_token(), head.version)
    except (BrokerLockedError, BrokerVersionConflictError):
        return None, None
    except (BrokerRevokedError, BrokerExpiredError, KeyError):
        _emit_record_state_rejection(front, ctx, head, ROUTE_REFRESH_REASON_RECORD_EXPIRED, "")
        return None, _facade_error_page(400, "invalid_grant")
    except Exception:  # noqa: BLE001 - a store that cannot answer is the retryable class
        _emit_state_failure(front, ctx, head, ROUTE_REFRESH_REASON_STORE_FAILURE)
        return None, _facade_temporarily_unavailable_page()
    event = _event_from_record(locked)
    event.event_class = ROUTE_REFRESH_EVENT_LOCK_ACQUIRED
    event.status_to = STATUS_REFRESHING
    event.at = ctx.now()
    _emit_route_refresh(front, event)
    attempted, intent_failure = _take_rotation_intent(front, ctx, head, locked)
    if intent_failure is not None:
        return None, intent_failure
    if attempted is not None:
        locked = attempted
    try:
        upstream = _refresh_upstream(front, locked)
    except Exception as err:  # noqa: BLE001 - classified by _failed_legacy_adoption
        return _failed_legacy_adoption(config, ctx, head, locked, err)
    handle = _new_opaque_token()
    material = str(upstream.refresh_token or "").strip() or locked.encrypted_upstream_refresh_token
    root = RouteRefreshBrokerRecord(
        handle_hash=hash_key(handle),
        issuer=head.issuer,
        stage=head.stage,
        canonical_resource=head.canonical_resource,
        client_namespace=head.client_namespace,
        endpoint_kind=head.endpoint_kind,
        partner_id=head.partner_id,
        agent_id=head.agent_id,
        client_id_hash=head.client_id_hash,
        subject_id_hash=head.subject_id_hash,
        scopes=list(head.scopes),
        scope_fingerprint=head.scope_fingerprint,
        encrypted_upstream_refresh_token=material,
        upstream_refresh_token_hash=hash_key(material),
        upstream_client_id=head.upstream_client_id,
        status=STATUS_ISSUED,
        chain_generation=REFRESH_CHAIN_ROOT_GENERATION,
        family_hash=hash_key(handle),
    )
    body = _successor_token_body(upstream, handle)
    create_family = getattr(front.stores.route_refresh_broker, "create_family", None)
    if not callable(create_family):
        _release_refresh_lock(front, head, locked)
        raise ValueError(f"{_ERROR_PREFIX} route refresh broker store lacks the transactional family capability")
    try:
        stored = cast("Any", create_family)(root)
    except (BrokerFamilyExistsError, BrokerSuccessorExistsError):
        _release_refresh_lock(front, head, locked)
        return None, None
    except Exception:  # noqa: BLE001 - a family that did not land is the retryable class
        _release_refresh_lock(front, head, locked)
        _emit_state_failure(front, ctx, head, ROUTE_REFRESH_REASON_REWRITE_FAILURE)
        return None, _facade_temporarily_unavailable_page()
    _mark_legacy_head_adopted(front, ctx, head, body, upstream)
    issued = _event_from_record(stored)
    issued.event_class = ROUTE_REFRESH_EVENT_ISSUED
    issued.status_to = STATUS_ISSUED
    issued.at = ctx.now()
    _emit_route_refresh(front, issued)
    event = _event_from_record(head)
    event.event_class = ROUTE_REFRESH_EVENT_REFRESHED
    event.reason = ROUTE_REFRESH_REASON_LEGACY_LINEAGE_ADOPTED
    event.status_from = STATUS_ACTIVE
    event.status_to = STATUS_ACTIVE
    event.successor_handle_hash = stored.handle_hash
    event.family_hash = stored.family_hash
    event.chain_generation = stored.chain_generation
    event.previous_upstream_refresh_token_hash = head.upstream_refresh_token_hash
    event.upstream_refresh_token_hash = stored.upstream_refresh_token_hash
    event.at = ctx.now()
    _emit_route_refresh(front, event)
    return None, _refresh_token_page(body)


def _failed_legacy_adoption(
    config: _NormalizedConfig,
    ctx: Context,
    head: RouteRefreshBrokerRecord,
    locked: RouteRefreshBrokerRecord,
    upstream_error: Exception,
) -> tuple[None, Response]:
    """Maps a failed upstream refresh during migration onto the retryable classes.
    Only an upstream ``invalid_grant`` may revoke the legacy head — it can never be
    migrated — and only on corroborated evidence: an unconfirmed rotation attempt
    inside the ambiguity horizon keeps the head and answers transiently, exactly
    like the family path.
    """
    front = config.front_channel
    if front is None:
        raise ValueError(f"{_ERROR_PREFIX} front channel is not configured")
    error_class = ERROR_TEMPORARILY_UNAVAILABLE
    if isinstance(upstream_error, ProviderError):
        error_class = upstream_error.error_class
    if error_class == ERROR_INVALID_GRANT:
        if _refresh_verdict_ambiguous(front, head, ctx.now()):
            _release_refresh_lock(front, head, locked)
            event = _event_from_record(head)
            event.event_class = ROUTE_REFRESH_EVENT_STATE_FAILURE
            event.reason = ROUTE_REFRESH_REASON_RECOVERY_PENDING
            event.upstream_class = error_class
            event.error_code = "temporarily_unavailable"
            event.at = ctx.now()
            _emit_route_refresh(front, event)
            return None, _facade_temporarily_unavailable_page()
        _release_refresh_lock(front, head, locked)
        try:
            front.stores.route_refresh_broker.revoke(head.handle_hash)
        except Exception:  # noqa: BLE001 - reported as a failure, never a success
            _emit_state_failure(front, ctx, head, ROUTE_REFRESH_REASON_STORE_FAILURE, error_class)
            return None, _facade_temporarily_unavailable_page()
        event = _event_from_record(head)
        event.event_class = ROUTE_REFRESH_EVENT_UPSTREAM_REAUTH_REQUIRED
        event.reason = ROUTE_REFRESH_REASON_UPSTREAM_REJECTED
        event.upstream_class = error_class
        event.error_code = "invalid_grant"
        event.status_to = STATUS_REVOKED
        event.at = ctx.now()
        _emit_route_refresh(front, event)
        return None, _facade_error_page(400, "invalid_grant")
    _release_refresh_lock(front, head, locked)
    _emit_state_failure(
        front,
        ctx,
        head,
        ROUTE_REFRESH_REASON_UPSTREAM_REJECTED,
        error_class,
        error_code="upstream_error" if error_class == ERROR_UPSTREAM else "temporarily_unavailable",
    )
    if error_class == ERROR_UPSTREAM:
        return None, _facade_upstream_error_page()
    return None, _facade_temporarily_unavailable_page()


def _legacy_lineage_head(
    front: _FrontChannelConfig,
    presented: RouteRefreshBrokerRecord,
) -> RouteRefreshBrokerRecord | None:
    """Follows the stored successor links of a family-less lineage to the only
    record whose upstream material can still be refreshed. A family-marked record
    ends the walk successfully; a missing link, a cycle, a revoked member, or the
    walk limit fails the migration rather than guessing which material is current.
    """
    current: RouteRefreshBrokerRecord | None = presented
    visited: set[str] = set()
    for _ in range(_LEGACY_LINEAGE_WALK_LIMIT):
        if current is None or current.handle_hash in visited:
            return None
        visited.add(current.handle_hash)
        if current.family_hash != "":
            return current
        if current.status == STATUS_REVOKED:
            return None
        if current.grace_expires_at is None:
            return current
        successor_handle = _legacy_successor_handle(current.encrypted_grace_refresh_response)
        if successor_handle is None:
            return None
        try:
            current = front.stores.route_refresh_broker.get(hash_key(successor_handle))
        except Exception:  # noqa: BLE001 - an unfollowable link fails the migration
            return None
    return None


def _legacy_successor_handle(body: str) -> str | None:
    """Reads the successor handle a pre-policy rotation stored in its grace body."""
    if body.strip() == "":
        return None
    try:
        payload = jsonlib.loads(body)
    except ValueError:
        return None
    if not isinstance(payload, dict):
        return None
    handle = payload.get("refresh_token")
    if not isinstance(handle, str):
        return None
    handle = handle.strip()
    if handle == "" or _utf8_byte_length(handle) > _FRONT_CHANNEL_MAX_REFRESH_HANDLE_BYTES:
        return None
    return handle


def _mark_legacy_head_adopted(
    front: _FrontChannelConfig,
    ctx: Context,
    head: RouteRefreshBrokerRecord,
    body: bytes,
    upstream: TokenSet,
) -> None:
    """Records the new family root in the legacy head's grace body, so a sibling
    walk lands on the family instead of minting a second one. Best effort."""
    try:
        current = front.stores.route_refresh_broker.get(head.handle_hash)
    except Exception:  # noqa: BLE001 - best effort
        return
    if current is None:
        return
    now = ctx.now()
    try:
        current.encrypted_grace_refresh_response = body.decode("utf-8")
        current.grace_expires_at = now + timedelta(seconds=front.policy.grace_window_seconds or 0)
        current.grace_access_token_expires_at = now + timedelta(seconds=_access_token_lifetime_seconds(upstream))
        current.status = STATUS_ACTIVE
        current.refresh_lock_owner = ""
        current.refresh_lock_expires_at = None
        # The adoption consumed the material and stored the family root, so the
        # rotation intent is resolved here too.
        current.rotation_unconfirmed_at = None
        front.stores.route_refresh_broker.compare_and_swap(current, current.version)
    except Exception:  # noqa: BLE001 - best effort
        return


def _revoke_family_for_record(front: _FrontChannelConfig, record: RouteRefreshBrokerRecord) -> bool:
    """Revokes the family of a record whose upstream material is terminally dead
    and reports whether the revocation landed. A family-less record cannot be
    revoked safely and is reported as a failure."""
    if record.family_hash == "":
        return False
    revoke_family = getattr(front.stores.route_refresh_broker, "revoke_family", None)
    if not callable(revoke_family):
        return False
    try:
        cast("Any", revoke_family)(record.family_hash)
        return True
    except Exception:  # noqa: BLE001 - reported as a failure, never a success
        return False


def _release_refresh_lock(
    front: _FrontChannelConfig,
    presented: RouteRefreshBrokerRecord,
    locked: RouteRefreshBrokerRecord,
) -> None:
    """Returns a locked record to the status it had before the lock was taken,
    with the lock cleared, so a caller that failed for a transient reason can try
    again instead of waiting out the lock TTL. It is best effort: a failed release
    leaves the lock to expire, which delays the next attempt but never reports a
    success.
    """
    released = replace(
        locked,
        refresh_lock_owner="",
        refresh_lock_expires_at=None,
        status=presented.status,
    )
    with contextlib.suppress(Exception):
        front.stores.route_refresh_broker.compare_and_swap(released, locked.version)


def _successor_broker_record(
    presented: RouteRefreshBrokerRecord,
    handle: str,
    upstream: TokenSet,
) -> RouteRefreshBrokerRecord:
    """Builds the record the rotated handle is stored under. It carries the
    identity of the presented record unchanged — issuer, stage, resource,
    namespace, endpoint kind, partner, agent, client, subject, scopes, and the
    upstream client — so a handle is never rebound to new identity, and it takes
    the freshly rotated upstream refresh material when the upstream issued one.
    An upstream that rotates nothing leaves the previous material valid (RFC 6749
    section 6), so the presented material is carried forward.
    """
    material = str(upstream.refresh_token or "")
    if material.strip() == "":
        material = presented.encrypted_upstream_refresh_token
    return RouteRefreshBrokerRecord(
        handle_hash=hash_key(handle),
        issuer=presented.issuer,
        stage=presented.stage,
        canonical_resource=presented.canonical_resource,
        client_namespace=presented.client_namespace,
        endpoint_kind=presented.endpoint_kind,
        partner_id=presented.partner_id,
        agent_id=presented.agent_id,
        client_id_hash=presented.client_id_hash,
        subject_id_hash=presented.subject_id_hash,
        scopes=list(presented.scopes),
        scope_fingerprint=presented.scope_fingerprint,
        encrypted_upstream_refresh_token=material,
        upstream_refresh_token_hash=hash_key(material),
        upstream_client_id=presented.upstream_client_id,
        status=STATUS_ISSUED,
        chain_generation=presented.chain_generation + 1,
        family_hash=presented.family_hash,
    )


def _successor_token_body(upstream: TokenSet, handle: str) -> bytes:
    """Renders the refresh success body: the same payload shape
    ``_facade_token_response`` renders, with the upstream access token
    byte-for-byte unmodified and the framework's successor handle as
    ``refresh_token``. No ``id_token`` and no upstream refresh material is ever
    part of it.
    """
    payload = _facade_token_payload(
        access_token=str(upstream.access_token or ""),
        token_type=str(upstream.token_type or ""),
        expires_in=upstream.expires_in,
        scope=str(upstream.scope or ""),
        refresh_handle=handle,
    )
    return jsonlib.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")


def _refresh_token_page(body: bytes) -> Response:
    """Renders one refresh success with the fixed non-cacheable header set
    ``_facade_token_response`` uses, so the grace replay is byte-identical in
    status, headers, and body to the response the winning caller received.
    """
    return Response(
        status=200,
        headers={
            "content-type": ["application/json; charset=utf-8"],
            "cache-control": ["no-store"],
            "pragma": ["no-cache"],
        },
        cookies=[],
        body=body,
        is_base64=False,
    )


def _facade_temporarily_unavailable_page() -> Response:
    """The token endpoint's retryable failure class (RFC 6749 section 5.2
    ``temporarily_unavailable``): lock contention beyond the coalesce wait cap, a
    store or lock failure, and a transient provider failure. It mirrors the
    registration endpoint's page, with a fixed one-second ``Retry-After`` because
    there is no window to derive a delay from here.
    """
    response = _facade_error_page(503, "temporarily_unavailable")
    response.headers["retry-after"] = [str(_REFRESH_RETRY_AFTER_SECONDS)]
    return response


def _front_channel_route_issuer(config: _NormalizedConfig, ctx: Context, endpoint: EndpointPath) -> str:
    """The client-facing issuer: the route URL in route issuer mode and the
    configured family issuer otherwise (DESIGN section 3.3).
    """
    if config.issuer_mode != ISSUER_MODE_ROUTE:
        return config.issuer_url
    return _build_absolute_url(config, ctx, endpoint.mcp_path())


def _facade_token_response(token_set: dict[str, Any], refresh_handle: str) -> Response:
    # The token response the facade returns (DESIGN section 8.4): the upstream
    # access token byte-for-byte unmodified, the upstream token type, expiry, and
    # scope, and the framework-minted opaque refresh handle. It never carries an
    # id_token or any upstream refresh material.
    return _facade_json_response(
        200,
        _facade_token_payload(
            access_token=str(token_set.get("access_token") or ""),
            token_type=str(token_set.get("token_type") or ""),
            expires_in=token_set.get("expires_in"),
            scope=token_set.get("scope"),
            refresh_handle=refresh_handle,
        ),
    )


def _facade_token_payload(
    *,
    access_token: str,
    token_type: str,
    expires_in: Any,
    scope: Any,
    refresh_handle: str,
) -> dict[str, Any]:
    """The one token-response payload shape both the code exchange and the
    brokered refresh render, so a rotated handle and an exchanged handle are
    indistinguishable to the client. ``expires_in``, ``scope``, and
    ``refresh_token`` are the members Go's ``facadeTokenPayload`` marks
    ``omitempty``; ``access_token`` and ``token_type`` are always present, exactly
    as the unmarked Go fields are.
    """
    payload: dict[str, Any] = {"access_token": access_token, "token_type": token_type}
    if isinstance(expires_in, int) and not isinstance(expires_in, bool) and expires_in != 0:
        payload["expires_in"] = expires_in
    if isinstance(scope, str) and scope:
        payload["scope"] = scope
    if refresh_handle:
        payload["refresh_token"] = refresh_handle
    return payload


def _facade_error_page(status: int, code: str) -> Response:
    """Render a facade rejection that never redirects (DESIGN section
    8.1/8.2): the fixed error vocabulary, no upstream material, and no cacheable
    representation.
    """
    return _facade_json_response(
        status,
        {"error": code, "error_description": _FACADE_ERROR_DESCRIPTIONS.get(code, "")},
    )


def _facade_upstream_error_page() -> Response:
    """The gateway-class provider failure (DESIGN section 8.2): a distinct 502
    carrying ``upstream_error``, never the facade's 400 vocabulary.
    """
    return _facade_error_page(502, "upstream_error")


def _facade_client_error_redirect(redirect_uri: str, issuer: str, client_state: str, code: str) -> Response:
    """Send an authorization error back to the client's validated redirect URI,
    carrying the fixed error code, the client's own state, and the client-facing
    RFC 9207 ``iss`` (FRAMEWORK_VS_POLICY row 1).
    """
    values: dict[str, list[str]] = {"error": [code], "iss": [issuer]}
    description = _FACADE_ERROR_DESCRIPTIONS.get(code, "")
    if description:
        values["error_description"] = [description]
    if client_state:
        values["state"] = [client_state]
    return _facade_client_redirect(redirect_uri, values)


def _facade_client_redirect(target: str, values: dict[str, list[str]]) -> Response:
    """Append values to the client's redirect URI without rewriting the URI
    itself, so the redirect target stays byte-identical to the registered value.
    """
    location = target
    encoded = _encode_query(values)
    if encoded:
        separator = "&" if "?" in location else "?"
        location = location + separator + encoded
    return _facade_redirect(location)


def _facade_upstream_redirect(target: str) -> Response:
    """Send the browser to the upstream authorize URL."""
    return _facade_redirect(target)


def _facade_redirect(location: str) -> Response:
    return Response(
        status=302,
        headers={"location": [location], "cache-control": ["no-store"], "pragma": ["no-cache"]},
        cookies=[],
        body=b"",
        is_base64=False,
    )


def _facade_json_response(status: int, payload: dict[str, Any]) -> Response:
    body = jsonlib.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    return Response(
        status=status,
        headers={
            "content-type": ["application/json; charset=utf-8"],
            "cache-control": ["no-store"],
            "pragma": ["no-cache"],
        },
        cookies=[],
        body=body,
        is_base64=False,
    )


def _encode_query(values: dict[str, list[str]]) -> str:
    """Mirror Go's ``url.Values.Encode``: keys sorted, ``quote_plus`` escaping."""
    parts: list[str] = []
    for key in sorted(values):
        encoded_key = quote_plus(str(key))
        parts.extend(f"{encoded_key}={quote_plus(str(value))}" for value in values[key])
    return "&".join(parts)


def _encode_token_set(token_set: Any) -> str:
    return jsonlib.dumps(
        {
            "access_token": token_set.access_token,
            "refresh_token": token_set.refresh_token,
            "token_type": token_set.token_type,
            "expires_in": int(token_set.expires_in or 0),
            "scope": token_set.scope,
            "id_token": token_set.id_token,
        },
        ensure_ascii=False,
        separators=(",", ":"),
    )


def _new_opaque_token() -> str:
    """A URL-safe opaque token for authorization codes and refresh handles."""
    return base64.urlsafe_b64encode(secrets.token_bytes(32)).decode("ascii").rstrip("=")


def _parse_form(body: Any) -> dict[str, list[str]]:
    """Parse an ``application/x-www-form-urlencoded`` body the way Go's
    ``url.ParseQuery`` does, so a body the Go and TypeScript front channels
    refuse cannot slip through here: segments are split on ``&`` and empty ones
    are skipped, a literal ``;`` anywhere in a segment fails the whole parse,
    each segment splits on its first ``=``, and both sides are unescaped with
    ``QueryUnescape`` semantics. A malformed or truncated ``%`` escape, an
    over-bound body, or invalid UTF-8 raises ``ValueError`` /
    ``UnicodeDecodeError`` and the caller answers ``400 invalid_request``.
    Repeated keys keep every value in order, so the first occurrence is
    ``form[name][0]`` just as Go's ``values.Get`` returns it.
    """
    if body is None:
        body = b""
    raw = body if isinstance(body, bytes) else str(body).encode("utf-8")
    if len(raw) > _FRONT_CHANNEL_MAX_REQUEST_BODY_BYTES:
        raise ValueError("front channel request body exceeds the framework bound")
    form: dict[str, list[str]] = {}
    for segment in raw.decode("utf-8").split("&"):
        if segment == "":
            continue
        if ";" in segment:
            raise ValueError("invalid semicolon separator in query")
        raw_key, _, raw_value = segment.partition("=")
        key = _query_unescape(raw_key)
        value = _query_unescape(raw_value)
        form.setdefault(key, []).append(value)
    return form


def _query_unescape(value: str) -> str:
    """Percent-decode one form component the way Go's ``QueryUnescape`` does:
    ``+`` is a space and a malformed ``%`` escape is an error. The result is a
    code-unit string (one code point per decoded byte), mirroring the byte
    string the TypeScript front channel builds, so an ASCII form value
    round-trips Go's raw-byte semantics.
    """
    out: list[str] = []
    index = 0
    while index < len(value):
        char = value[index]
        if char == "%":
            if index + 2 >= len(value):
                raise ValueError(f"invalid URL escape {value[index : index + 3]!r}")
            hex_pair = value[index + 1 : index + 3]
            if any(digit not in _HEX_DIGITS for digit in hex_pair):
                raise ValueError(f"invalid URL escape {value[index : index + 3]!r}")
            out.append(chr(int(hex_pair, 16)))
            index += 3
            continue
        out.append(" " if char == "+" else char)
        index += 1
    return "".join(out)


def _first_query_value(query: dict[str, list[str]], name: str) -> str:
    values = query.get(name) or []
    return str(values[0]) if values else ""


def _first_form_value(form: dict[str, list[str]], name: str) -> str:
    values = form.get(name) or []
    return str(values[0]) if values else ""


def _client_bound_route_refused(client, route_resource: str) -> bool:
    """Report whether a client the registration handler bound to one advertising
    route is being presented at another (DESIGN section 8.3, THREAT_MODEL T5).

    The bound route is the route resource the registration handler derived, so the
    comparison is exact and no route can be reached by a generalized or prefix
    match. A record that carries no bound route was pre-registered by the
    application and is never refused. Both callers render a refused record with
    the same invalid_client response an unknown client gets, so the response is
    never an oracle for which route a client registered at and never names a
    route.
    """
    bound_route = str(client.bound_route or "").strip()
    return bound_route != "" and bound_route != route_resource


def _registered_redirect_uri(registered: list[str] | None, requested: str) -> bool:
    """Report whether the request redirect URI matches one of the client's
    registered URIs exactly, allowing RFC 8252 section 7.3 loopback port
    flexibility only.
    """
    if requested is None or requested.strip() == "":
        return False
    for candidate in registered or []:
        if candidate == requested:
            return True
        if _loopback_redirect_match(candidate, requested):
            return True
    return False


def _loopback_redirect_match(registered: str, requested: str) -> bool:
    """Allow the ephemeral-port form of RFC 8252 section 7.3: a loopback
    redirect URI matches on scheme, host, path, query and fragment while the port
    alone is free to differ -- or to be absent on either side -- because a native
    client obtains its loopback port from the OS at request time. The port is
    therefore the only component excluded from the comparison, so the match never
    widens beyond the client's own registered loopback redirect: the host must be
    the same loopback host and the scheme/path/query/fragment must match exactly
    (DESIGN section 8.1, "loopback port flexibility only").
    """
    registered_url = _parse_absolute_url(registered)
    if registered_url is None:
        return False
    requested_url = _parse_absolute_url(requested)
    if requested_url is None:
        return False
    if not _front_channel_loopback_host(registered_url.decoded_hostname) or not _front_channel_loopback_host(
        requested_url.decoded_hostname
    ):
        return False
    return (
        registered_url.decoded_hostname.lower() == requested_url.decoded_hostname.lower()
        and registered_url.scheme == requested_url.scheme
        and registered_url.path == requested_url.path
        and registered_url.search == requested_url.search
        and registered_url.hash == requested_url.hash
    )


def _front_channel_loopback_host(hostname: str) -> bool:
    return str(hostname or "").lower() in _LOOPBACK_HOSTS


def _valid_s256_challenge(challenge: str) -> bool:
    """Report whether a PKCE challenge is the RFC 7636 S256 shape: 43 base64url
    characters.
    """
    value = str(challenge or "")
    if len(value) != _S256_CHALLENGE_LENGTH:
        return False
    return all(character in _S256_CHALLENGE_ALPHABET for character in value)


def _clamp_requested_scopes(requested: list[str], allowed: list[str]) -> tuple[list[str], bool]:
    """Clamp a client request to the route scope set: an absent request takes
    the route set, a present one is intersected with it in route order, and a
    request that survives to nothing fails closed instead of silently broadening
    to the route set.
    """
    if not requested:
        return list(allowed), True
    wanted: set[str] = set()
    for raw in requested:
        wanted.update(str(raw).split())
    clamped = [value for value in allowed if value in wanted]
    if not clamped:
        return [], False
    return clamped, True


def _facade_scope_fingerprint(scopes: list[str]) -> str:
    return hash_key(" ".join(sorted(str(scope) for scope in scopes or [])))


# ---------------------------------------------------------------------------
# RFC 7591 dynamic client registration (DESIGN section 8.3)
# ---------------------------------------------------------------------------


@dataclass(slots=True)
class _DcrClientRequest:
    """The JSON registration request (RFC 7591 section 2).

    ``redirect_uris``, ``grant_types``, and ``response_types`` are ``None`` when
    the member is absent, so an absent member (a missing required list, or a list
    that defaults) is distinguishable from a present but empty one (an invalid
    list).
    """

    redirect_uris: list[str] | None = None
    token_endpoint_auth_method: str = ""
    grant_types: list[str] | None = None
    response_types: list[str] | None = None
    client_name: str = ""
    scope: str = ""


@dataclass(slots=True)
class _DcrClientRegistration:
    """The validated, normalized metadata the facade stores and echoes back. It
    carries no secret: these are public clients.
    """

    redirect_uris: list[str]
    grant_types: list[str]
    response_types: list[str]


def _handle_register(config: _NormalizedConfig, kind: str, ctx: Context) -> Response:
    """Serve the derived POST /register route (DESIGN section 8.3): RFC 7591
    dynamic client registration of one public client, bound to the advertising
    route. It fails closed at every step, in this fixed order: the raw body
    bound, the per-route rate limit, the JSON parse, the metadata validation, and
    the store write. A request that is refused at any step gets one of the three
    fixed registration error codes and never a distinguishing detail.
    """
    try:
        return _handle_register_inner(config, kind, ctx)
    except _MetadataRequestError as err:
        return _require_metadata_failure(err)


def _handle_register_inner(config: _NormalizedConfig, kind: str, ctx: Context) -> Response:
    front = config.front_channel
    if front is None:
        raise ValueError(f"{_ERROR_PREFIX} front channel is not configured")
    body = _request_body_bytes(ctx.request.body)
    if len(body) > _FRONT_CHANNEL_MAX_REQUEST_BODY_BYTES:
        # Bound the raw body before it is parsed, so an oversized body costs the
        # facade nothing more than this comparison.
        return _dcr_invalid_client_metadata()
    failure = _dcr_register_rate_limit(front, kind, ctx)
    if failure is not None:
        return failure
    request, failure = _parse_dcr_request(body)
    if request is None:
        return _dcr_failure(failure, _dcr_invalid_client_metadata())
    registration, failure = _validate_dcr_request(request)
    if registration is None:
        return _dcr_failure(failure, _dcr_invalid_client_metadata())
    endpoint = _endpoint_from_route_params(ctx, kind)
    # The resource the client is bound to is the same route resource the
    # authorize handler computes for this endpoint kind, so the advertised route
    # and the persisted binding cannot drift.
    resource = _build_absolute_url(config, ctx, endpoint.mcp_path())
    client_id, failure = _persist_registered_client(front, registration, resource)
    if client_id is None:
        return _dcr_failure(failure, _dcr_unavailable_page(0))
    return _dcr_client_response(ctx, client_id, registration)


def _dcr_failure(failure: Response | None, fallback: Response) -> Response:
    """Return the failure a DCR step reported, or a fixed fail-closed response.

    Every DCR step that reports no value reports a failure with it, so the
    fallback is unreachable by contract; it exists so a missing value narrows for
    the type checker and a step that ever broke that contract would still deny
    rather than proceed.
    """
    return failure if failure is not None else fallback


def _dcr_register_rate_limit(front: _FrontChannelConfig, kind: str, ctx: Context) -> Response | None:
    """Spend one attempt in the per-route registration bucket before any other
    work (THREAT_MODEL T5). The store error and the over-budget outcome map to
    the same 429 response: a rate-limit store that cannot answer must not become
    an unlimited registration path, so an error fails closed rather than open. A
    ``None`` result means the attempt is within budget.
    """
    try:
        result = front.stores.rate_limit.check_and_increment(
            RateLimitBucketKey(
                identifier=_dcr_rate_limit_identifier(ctx),
                resource=str(kind),
                operation=_DCR_OPERATION,
                limit=_DCR_RATE_LIMIT,
                window_seconds=_DCR_RATE_LIMIT_WINDOW_SECONDS,
            )
        )
    except Exception:  # noqa: BLE001 - an answering failure is the same 429 class
        return _dcr_unavailable_page(0)
    if not result.allowed:
        return _dcr_unavailable_page(result.retry_after_seconds)
    return None


def _dcr_rate_limit_identifier(ctx: Context) -> str:
    """Key the registration bucket by the provider-derived source IP when the
    runtime exposes one, and fall back to one shared per-route bucket otherwise.
    The source IP comes from trusted provider request context only
    (``ctx.source_ip()``), never from a client-controlled forwarding header.
    """
    ip = ctx.source_ip().strip()
    return ip if ip != "" else _DCR_ANONYMOUS_IDENTIFIER


def _parse_dcr_request(body: bytes) -> tuple[_DcrClientRequest | None, Response | None]:
    """Decode the JSON body. Unknown members are ignored, which is the RFC 7591
    behavior the facade relies on: a member it does not understand must not fail
    the registration. Every malformed body -- including an empty one -- is one
    ``invalid_client_metadata`` response, as is a known member of the wrong JSON
    type, so the decode fails closed the way a typed decoder would.
    """
    try:
        decoded = jsonlib.loads(body, parse_constant=_reject_dcr_json_constant)
    except ValueError:
        return None, _dcr_invalid_client_metadata()
    if not isinstance(decoded, dict):
        return None, _dcr_invalid_client_metadata()
    members: dict[str, Any] = {}
    for raw_key, value in decoded.items():
        member = _dcr_member_name(str(raw_key))
        if member is not None:
            members[member] = value
    request = _DcrClientRequest()
    for member in _DCR_MEMBERS:
        if member not in members:
            continue
        value = members[member]
        if value is None:
            # A JSON null leaves the field at its zero value, so a null member
            # reads as absent: a null redirect_uris is missing metadata, not an
            # empty list.
            continue
        if member in _DCR_LIST_MEMBERS:
            if not isinstance(value, list) or any(not isinstance(item, str) for item in value):
                return None, _dcr_invalid_client_metadata()
            setattr(request, member, list(value))
            continue
        if not isinstance(value, str):
            return None, _dcr_invalid_client_metadata()
        setattr(request, member, value)
    return request, None


def _dcr_member_name(key: str) -> str | None:
    """Map one JSON member name to the request member it names, or ``None`` when
    it names none. The fold mirrors the Go decoder: an exact name wins, and an
    ASCII case-insensitive match identifies the same member otherwise.
    """
    if key in _DCR_MEMBERS:
        return key
    folded = "".join(chr(ord(char) + 32) if "A" <= char <= "Z" else char for char in key)
    return folded if folded in _DCR_MEMBERS else None


def _reject_dcr_json_constant(name: str) -> Any:
    """Reject the JSON ``NaN``/``Infinity`` literals Python's decoder accepts but
    Go's does not, so a body the Go facade refuses at parse time is refused here.
    """
    raise ValueError(f"invalid JSON constant {name}")


def _validate_dcr_request(
    request: _DcrClientRequest,
) -> tuple[_DcrClientRegistration | None, Response | None]:
    """Apply the DESIGN section 8.3 metadata rules to a parsed request and return
    the normalized metadata the facade stores. Each rule reports the fixed code of
    its class, never which member failed.
    """
    redirects, failure = _validated_dcr_redirect_uris(request.redirect_uris)
    if redirects is None:
        return None, _dcr_failure(failure, _dcr_invalid_client_metadata())
    if not _valid_dcr_token_endpoint_auth_method(request.token_endpoint_auth_method):
        return None, _dcr_invalid_client_metadata()
    grants, failure = _normalized_dcr_grant_types(request.grant_types)
    if grants is None:
        return None, _dcr_failure(failure, _dcr_invalid_client_metadata())
    responses, failure = _normalized_dcr_response_types(request.response_types)
    if responses is None:
        return None, _dcr_failure(failure, _dcr_invalid_client_metadata())
    if _utf8_byte_length(request.client_name) > _DCR_MAX_CLIENT_NAME_BYTES:
        return None, _dcr_invalid_client_metadata()
    if _utf8_byte_length(request.scope) > _DCR_MAX_SCOPE_BYTES:
        return None, _dcr_invalid_client_metadata()
    return _DcrClientRegistration(redirect_uris=redirects, grant_types=grants, response_types=responses), None


def _validated_dcr_redirect_uris(raw: list[str] | None) -> tuple[list[str] | None, Response | None]:
    """Enforce the redirect URI rule: the member is required, so an absent one is
    missing metadata (``invalid_client_metadata``); once present it must hold at
    least one and at most ``_DCR_MAX_REDIRECT_URIS`` entries, and every entry must
    be an absolute URL with no fragment that is either https on any host or http
    on a loopback host (RFC 8252 section 7.2/7.3, THREAT_MODEL T5). Any violation
    of the list value itself is ``invalid_redirect_uri``. Each accepted entry is
    returned byte-identical, so the stored value is the one the client presented:
    DCR redirect rule v0.1 refuses whitespace anywhere rather than accepting a
    trimmed form, and nothing decodes, folds or normalizes the text between the
    admission and the store.
    """
    if raw is None:
        return None, _dcr_invalid_client_metadata()
    if len(raw) == 0 or len(raw) > _DCR_MAX_REDIRECT_URIS:
        return None, _dcr_invalid_redirect_uri()
    validated: list[str] = []
    for candidate in raw:
        redirect_uri = _valid_dcr_redirect_uri(candidate)
        if redirect_uri is None:
            return None, _dcr_invalid_redirect_uri()
        validated.append(redirect_uri)
    return validated, None


# The dynamic-client-registration redirect-URI rule, in the framework's own byte
# grammar.
#
# This is the framework's implementation of Factory's paired contract
# ``contracts/dcr-redirect-rule/v0.1`` (vendored verbatim under
# ``contract-tests/conformance/dcr-redirect-rule-v0.1``). The rule exists because
# three implementations of the identical admission had drifted: the provider's
# rule and the facade admission admitted the whole 127.0.0.0/8 range and
# IPv4-mapped loopback spellings, while this runtime admitted only ``127.0.0.1``,
# ``::1`` and ``localhost``.
#
# The rule is its own grammar: it does not parse the URI with ``urllib``, does
# not trim it with an idiom, and does not case-fold it with a Unicode fold. The
# only two operations performed on text are an ASCII fold (A-Z to a-z, every
# other code point unchanged) and exact comparison, because the parsers disagree
# with each other -- and with themselves across releases -- on the same bytes.
DCR_APPLICATION_TYPE_WEB = "web"
DCR_APPLICATION_TYPE_NATIVE = "native"

# The contract's fifteen reason codes: the rule that decided a redirect-URI
# admission and the reason it gives. Every refusal and every admission carries
# exactly one.
_DCR_REASON_APPLICATION_TYPE_UNKNOWN = "application_type_unknown"
_DCR_REASON_EMPTY = "empty"
_DCR_REASON_WHITESPACE_PRESENT = "whitespace_present"
_DCR_REASON_FRAGMENT_PRESENT = "fragment_present"
_DCR_REASON_CONTROL_CHARACTER = "control_character"
_DCR_REASON_NON_ASCII = "non_ascii"
_DCR_REASON_MALFORMED_ESCAPE = "malformed_escape"
_DCR_REASON_NOT_ABSOLUTE = "not_absolute"
_DCR_REASON_SCHEME_NOT_ALLOWED = "scheme_not_allowed"
_DCR_REASON_USERINFO_PRESENT = "userinfo_present"
_DCR_REASON_AUTHORITY_NOT_CANONICAL = "authority_not_canonical"
_DCR_REASON_HOST_NOT_LOOPBACK = "host_not_loopback"
_DCR_REASON_NOT_ALLOWLISTED = "not_allowlisted"
_DCR_REASON_NATIVE_LOOPBACK = "native_loopback"
_DCR_REASON_ALLOWLISTED_WEB = "allowlisted_web"

DCR_REDIRECT_REASON_CODES = (
    _DCR_REASON_APPLICATION_TYPE_UNKNOWN,
    _DCR_REASON_EMPTY,
    _DCR_REASON_WHITESPACE_PRESENT,
    _DCR_REASON_FRAGMENT_PRESENT,
    _DCR_REASON_CONTROL_CHARACTER,
    _DCR_REASON_NON_ASCII,
    _DCR_REASON_MALFORMED_ESCAPE,
    _DCR_REASON_NOT_ABSOLUTE,
    _DCR_REASON_SCHEME_NOT_ALLOWED,
    _DCR_REASON_USERINFO_PRESENT,
    _DCR_REASON_AUTHORITY_NOT_CANONICAL,
    _DCR_REASON_HOST_NOT_LOOPBACK,
    _DCR_REASON_NOT_ALLOWLISTED,
    _DCR_REASON_NATIVE_LOOPBACK,
    _DCR_REASON_ALLOWLISTED_WEB,
)

# The contract's closed loopback set: exactly three canonical spellings,
# compared as text after an ASCII fold. Not the rest of 127.0.0.0/8; not an
# IPv4-mapped form; not the same address in another spelling; not a name that
# merely starts like an address.
_DCR_REDIRECT_LOOPBACK_HOSTS = frozenset(("127.0.0.1", "::1", "localhost"))

_DCR_ASCII_WHITESPACE = frozenset("\t\n\v\f\r ")
_DCR_DIGITS = frozenset("0123456789")
_DCR_HEX_DIGITS = frozenset("0123456789abcdefABCDEF")
_DCR_IP_LITERAL_SHAPE = frozenset("0123456789abcdefABCDEF:.")


@dataclass(frozen=True)
class DCRRedirectVerdict:
    """The rule's decision for one redirect URI.

    ``admitted`` says whether the URI is admitted and ``reason`` names the one
    reason code that decided it.
    """

    admitted: bool
    reason: str


def _dcr_redirect_refuse(reason: str) -> DCRRedirectVerdict:
    return DCRRedirectVerdict(admitted=False, reason=reason)


def _dcr_redirect_admit(reason: str) -> DCRRedirectVerdict:
    return DCRRedirectVerdict(admitted=True, reason=reason)


def _dcr_redirect_ascii_fold(text: str) -> str:
    """The contract's only case operation: A-Z to a-z, everything else unchanged.

    A Unicode fold would read ``localho\u017ft`` as ``localhost``, which is why this
    rule does not use one.
    """
    return "".join(chr(ord(ch) + 32) if "A" <= ch <= "Z" else ch for ch in text)


def _dcr_redirect_split_authority(redirect_uri: str) -> tuple[str | None, str | None, str | None]:
    """R9: the scheme's shape, ``//`` after the colon, and the authority's extent."""
    colon = redirect_uri.find(":")
    if colon < 0 or not _dcr_redirect_scheme_shape(redirect_uri[:colon]):
        return None, None, _DCR_REASON_NOT_ABSOLUTE
    scheme = _dcr_redirect_ascii_fold(redirect_uri[:colon])
    if scheme not in (_HTTP_SCHEME, _HTTPS_SCHEME):
        return None, None, _DCR_REASON_SCHEME_NOT_ALLOWED
    after = redirect_uri[colon + 1 :]
    if not after.startswith("//"):
        return None, None, _DCR_REASON_NOT_ABSOLUTE
    rest = after[2:]
    end = len(rest)
    for index, ch in enumerate(rest):
        if ch == "/" or ch == "?":
            end = index
            break
    return scheme, rest[:end], None


def _dcr_redirect_scheme_shape(text: str) -> bool:
    """A scheme's shape: a letter, then letters, digits, ``+``, ``-`` or ``.``."""
    if text == "":
        return False
    for index, ch in enumerate(text):
        if ("A" <= ch <= "Z") or ("a" <= ch <= "z"):
            continue
        if index > 0 and (ch in _DCR_DIGITS or ch in "+-."):
            continue
        return False
    return True


def _dcr_redirect_authority_host(authority: str) -> tuple[str | None, str | None]:
    """R10: the authority's shape, with the tail and the port judged before the host.

    An ``@`` anywhere is a userinfo component, and a ``%`` or a ``\\`` anywhere is
    not canonical -- the authority is compared as text and never decoded. A host
    in brackets is the text between ``[`` and the first ``]``, and it must be an
    IP literal's text (hexadecimal digits, ``:`` and ``.``, with at least one
    ``:``), followed by nothing, by ``:`` and digits, or by ``:`` alone. Otherwise
    a trailing ``:`` and digits -- or ``:`` alone -- is the port and the host is
    what precedes it, carrying no ``:``, ``[`` or ``]``.
    """
    if authority == "":
        return None, _DCR_REASON_NOT_ABSOLUTE
    if "@" in authority:
        return None, _DCR_REASON_USERINFO_PRESENT
    if "%" in authority or "\\" in authority:
        return None, _DCR_REASON_AUTHORITY_NOT_CANONICAL
    if authority.startswith("["):
        close = authority.find("]")
        if close < 0:
            return None, _DCR_REASON_AUTHORITY_NOT_CANONICAL
        host = authority[1:close]
        tail = authority[close + 1 :]
        if tail != "" and (tail[0] != ":" or any(ch not in _DCR_DIGITS for ch in tail[1:])):
            return None, _DCR_REASON_AUTHORITY_NOT_CANONICAL
        if host == "":
            return None, _DCR_REASON_NOT_ABSOLUTE
        if ":" not in host or any(ch not in _DCR_IP_LITERAL_SHAPE for ch in host):
            return None, _DCR_REASON_AUTHORITY_NOT_CANONICAL
        return host, None
    host = authority
    colon = authority.rfind(":")
    if colon >= 0:
        if any(ch not in _DCR_DIGITS for ch in authority[colon + 1 :]):
            return None, _DCR_REASON_AUTHORITY_NOT_CANONICAL
        host = authority[:colon]
    if ":" in host or "[" in host or "]" in host:
        return None, _DCR_REASON_AUTHORITY_NOT_CANONICAL
    if host == "":
        return None, _DCR_REASON_NOT_ABSOLUTE
    return host, None


def _parse_dcr_redirect_uri(redirect_uri: str) -> tuple[str | None, str | None, str | None]:
    """Rules R3 to R10 -- every rule that judges the value's own bytes.

    R3 to R8 are whole-value rules in the contract's order, so the first refusal
    names one cause and never a compound one. R9 reads the scheme's shape and
    requires ``//``; R10 reads the authority's shape.
    """
    if redirect_uri == "":
        return None, None, _DCR_REASON_EMPTY
    if any(ch in _DCR_ASCII_WHITESPACE for ch in redirect_uri):
        return None, None, _DCR_REASON_WHITESPACE_PRESENT
    if "#" in redirect_uri:
        return None, None, _DCR_REASON_FRAGMENT_PRESENT
    for ch in redirect_uri:
        if ord(ch) < 0x20 or ord(ch) == 0x7F:
            return None, None, _DCR_REASON_CONTROL_CHARACTER
    for ch in redirect_uri:
        if ord(ch) > 0x7E:
            return None, None, _DCR_REASON_NON_ASCII
    for index, ch in enumerate(redirect_uri):
        if ch == "%" and not (
            index + 2 < len(redirect_uri)
            and redirect_uri[index + 1] in _DCR_HEX_DIGITS
            and redirect_uri[index + 2] in _DCR_HEX_DIGITS
        ):
            return None, None, _DCR_REASON_MALFORMED_ESCAPE
    scheme, authority, problem = _dcr_redirect_split_authority(redirect_uri)
    if problem is not None:
        return None, None, problem
    host, problem = _dcr_redirect_authority_host(authority or "")
    if problem is not None:
        return None, None, problem
    return scheme, host, None


def judge_dcr_redirect_uri(
    redirect_uri: str,
    application_type: str | None,
    https_allowlist: list[str] | tuple[str, ...] | frozenset[str],
) -> DCRRedirectVerdict:
    """Apply DCR redirect rule v0.1 to one redirect URI.

    ``application_type`` is the client's ``application_type`` member as sent:
    ``None`` is the member absent (the contract's ``omitted`` branch, the union
    of the two rules), and the literal string the client sent otherwise -- so a
    client that sends ``" native "`` or ``"omitted"`` is refused as
    ``application_type_unknown``, exactly as the contract requires.

    ``https_allowlist`` is the deployment's closed https allowlist (contract
    R11). It is an input to the rule, not a constant of it: the contract governs
    how a member is matched -- exact, byte-for-byte -- and never which members a
    deployment admits. An empty allowlist admits no web client.

    The rules are applied in the contract's order and the first one that applies
    decides: R2 the application type as sent, R3 empty, R4 whitespace anywhere,
    R5 any ``#``, R6 the other control code points, R7 any code point above
    U+007E, R8 a malformed percent-escape anywhere, R9 an absolute http or https
    URI with ``//``, R10 the authority's shape, R11 the branch.
    """
    value = str(redirect_uri)
    if application_type is not None and application_type not in (
        DCR_APPLICATION_TYPE_WEB,
        DCR_APPLICATION_TYPE_NATIVE,
    ):
        return _dcr_redirect_refuse(_DCR_REASON_APPLICATION_TYPE_UNKNOWN)

    scheme, host, problem = _parse_dcr_redirect_uri(value)
    if problem is not None:
        return _dcr_redirect_refuse(problem)

    loopback = scheme == _HTTP_SCHEME and _dcr_redirect_ascii_fold(host or "") in _DCR_REDIRECT_LOOPBACK_HOSTS
    allowlisted = scheme == _HTTPS_SCHEME and value in https_allowlist

    if application_type is None:
        # The member absent: the union of the two rules, never a widening of
        # either.
        if allowlisted:
            return _dcr_redirect_admit(_DCR_REASON_ALLOWLISTED_WEB)
        if loopback:
            return _dcr_redirect_admit(_DCR_REASON_NATIVE_LOOPBACK)
        if scheme == _HTTP_SCHEME:
            return _dcr_redirect_refuse(_DCR_REASON_HOST_NOT_LOOPBACK)
        return _dcr_redirect_refuse(_DCR_REASON_NOT_ALLOWLISTED)
    if application_type == DCR_APPLICATION_TYPE_NATIVE:
        # The native type: the loopback rule only. Nothing else admits a native
        # client -- not the allowlist, not an https loopback.
        if loopback:
            return _dcr_redirect_admit(_DCR_REASON_NATIVE_LOOPBACK)
        if scheme == _HTTP_SCHEME:
            return _dcr_redirect_refuse(_DCR_REASON_HOST_NOT_LOOPBACK)
        return _dcr_redirect_refuse(_DCR_REASON_SCHEME_NOT_ALLOWED)
    # The web type: the allowlist only, exact and byte-for-byte.
    if allowlisted:
        return _dcr_redirect_admit(_DCR_REASON_ALLOWLISTED_WEB)
    return _dcr_redirect_refuse(_DCR_REASON_NOT_ALLOWLISTED)


def _valid_dcr_redirect_uri(raw: str) -> str | None:
    """Return one redirect URI byte-identically when it passes the facade's
    admission shape check, and ``None`` otherwise.

    The check is DCR redirect rule v0.1's grammar (``_parse_dcr_redirect_uri`` --
    R3 to R10 of ``contracts/dcr-redirect-rule/v0.1``, vendored under
    ``contract-tests/conformance/dcr-redirect-rule-v0.1``) rather than a language
    parser: the value is never trimmed, never decoded, never folded by Unicode,
    and a value with whitespace anywhere is refused instead of accepted in a
    trimmed form. The branch is the contract's native one for http -- exactly the
    three canonical loopback spellings, compared as text -- and the https branch
    admits any host, which is the shape check the contract names as this
    runtime's: the web branch's closed https allowlist (R11) is the admission's
    rule, judged in front of this runtime. The classic RFC 7591 validator in the
    ``oauth`` surface (``validate_dynamic_client_registration_request``, which
    trims each value and matches a policy allowlist) answers a different question
    and is not this admission's rule.
    """
    candidate = str(raw)
    scheme, host, problem = _parse_dcr_redirect_uri(candidate)
    if problem is not None:
        return None
    if scheme == _HTTPS_SCHEME:
        return candidate
    if scheme == _HTTP_SCHEME and _dcr_redirect_ascii_fold(host or "") in _DCR_REDIRECT_LOOPBACK_HOSTS:
        return candidate
    return None


def _valid_dcr_token_endpoint_auth_method(raw: str) -> bool:
    """Enforce the public-client-only rule: the member is absent, empty, or
    exactly ``none``. Any other method -- a confidential one the facade cannot
    honor -- is refused rather than silently downgraded.
    """
    method = str(raw or "").strip()
    return method == "" or method == _DCR_TOKEN_ENDPOINT_AUTH_METHOD_NONE


def _normalized_dcr_grant_types(raw: list[str] | None) -> tuple[list[str] | None, Response | None]:
    """Enforce the grant type list: when the member is present, every value must
    be ``authorization_code`` or ``refresh_token`` and the list must include
    ``authorization_code``, because the facade only serves the
    authorization_code grant today. The result is trimmed and deduplicated in
    request order. An absent member means the RFC 7591 default,
    ``["authorization_code"]``.
    """
    if raw is None:
        return [_DCR_GRANT_TYPE_AUTHORIZATION_CODE], None
    normalized: list[str] = []
    seen: set[str] = set()
    includes_authorization_code = False
    for value in raw:
        value = str(value or "").strip()
        if value == _DCR_GRANT_TYPE_AUTHORIZATION_CODE:
            includes_authorization_code = True
        elif value != _DCR_GRANT_TYPE_REFRESH_TOKEN:
            return None, _dcr_invalid_client_metadata()
        if value in seen:
            continue
        seen.add(value)
        normalized.append(value)
    if not includes_authorization_code:
        return None, _dcr_invalid_client_metadata()
    return normalized, None


def _normalized_dcr_response_types(raw: list[str] | None) -> tuple[list[str] | None, Response | None]:
    """Enforce the response type list: when the member is present, it must be
    non-empty and every value must be ``code``, so the normalized list is exactly
    ``["code"]``. An absent member means the same default.
    """
    if raw is None:
        return [_DCR_RESPONSE_TYPE_CODE], None
    if len(raw) == 0:
        return None, _dcr_invalid_client_metadata()
    for value in raw:
        if str(value or "").strip() != _DCR_RESPONSE_TYPE_CODE:
            return None, _dcr_invalid_client_metadata()
    return [_DCR_RESPONSE_TYPE_CODE], None


def _persist_registered_client(
    front: _FrontChannelConfig,
    registration: _DcrClientRegistration,
    bound_route: str,
) -> tuple[str | None, Response | None]:
    """Mint the server-assigned client id and store the record, hash-keyed and
    bound to the advertising route, so a client registered at one route can never
    be redeemed at another. The id is 32 random bytes (256 bits, well above the
    128-bit floor of DESIGN section 8.3). A store failure is the 429 class and
    never returns an id that was not persisted.
    """
    client_id = _new_opaque_token()
    record = ClientRecord(
        client_id_hash=hash_key(client_id),
        client_id=client_id,
        redirect_uris=list(registration.redirect_uris),
        token_endpoint_auth_method=_DCR_TOKEN_ENDPOINT_AUTH_METHOD_NONE,
        grant_types=list(registration.grant_types),
        response_types=list(registration.response_types),
        bound_route=bound_route,
    )
    try:
        front.stores.client.put(record)
    except Exception:  # noqa: BLE001 - a store that cannot persist fails closed
        return None, _dcr_unavailable_page(0)
    return client_id, None


def _dcr_client_response(
    ctx: Context,
    client_id: str | None,
    registration: _DcrClientRegistration,
) -> Response:
    """Render the 201 registration response: the server-assigned client id, its
    issue time, the validated metadata echoed back, and no secret of any kind.
    The body is bounded by the request bounds, so it cannot echo the request body
    or any error detail.
    """
    return _facade_json_response(
        201,
        {
            "client_id": str(client_id or ""),
            "client_id_issued_at": int(ctx.now().timestamp()),
            "redirect_uris": list(registration.redirect_uris),
            "token_endpoint_auth_method": _DCR_TOKEN_ENDPOINT_AUTH_METHOD_NONE,
            "grant_types": list(registration.grant_types),
            "response_types": list(registration.response_types),
        },
    )


def _dcr_invalid_client_metadata() -> Response:
    return _dcr_error_page(400, "invalid_client_metadata")


def _dcr_invalid_redirect_uri() -> Response:
    return _dcr_error_page(400, "invalid_redirect_uri")


def _dcr_unavailable_page(retry_after_seconds: Any) -> Response:
    """Render the registration 429 class: ``temporarily_unavailable`` with a
    ``retry-after`` of at least one second. The delay comes from the rate-limit
    store when it reported one and from the framework window otherwise. A
    registration store failure takes this same page, so a caller that cannot be
    served is told to come back rather than being left to guess.
    """
    response = _dcr_error_page(429, "temporarily_unavailable")
    response.headers["retry-after"] = [str(_dcr_retry_after_seconds(retry_after_seconds))]
    return response


def _dcr_retry_after_seconds(value: Any) -> int:
    """The whole seconds a client should wait: at least one second, and the
    framework window when no reset instant is known.
    """
    try:
        seconds = int(value)
    except (TypeError, ValueError):
        seconds = 0
    return seconds if seconds >= 1 else _DCR_RATE_LIMIT_WINDOW_SECONDS


def _dcr_error_page(status: int, code: str) -> Response:
    """Render a registration rejection: the closed registration error vocabulary,
    the fixed description of that code, and no cacheable representation.
    """
    return _facade_json_response(
        status,
        {"error": code, "error_description": _DCR_ERROR_DESCRIPTIONS.get(code, "")},
    )


def _request_body_bytes(body: Any) -> bytes:
    """The raw request bytes a body bound is measured against."""
    if body is None:
        return b""
    if isinstance(body, bytes):
        return body
    if isinstance(body, bytearray):
        return bytes(body)
    return str(body).encode("utf-8")


def _utf8_byte_length(value: Any) -> int:
    """The UTF-8 byte length of a metadata string, the way Go measures a Go
    string with ``len``. A lone surrogate counts the three bytes of the U+FFFD
    the Go decoder substitutes for it.
    """
    return len(str(value or "").encode("utf-8", "surrogatepass"))


# ---------------------------------------------------------------------------
# URL helpers (mirroring the Go facade's url normalization)
# ---------------------------------------------------------------------------


@dataclass(slots=True)
class _ParsedURL:
    scheme: str
    host: str  # host without userinfo, as given (trailing dot and case preserved)
    hostname: str  # host without brackets, as given
    # Host and hostname percent-decoded into byte strings (one Latin-1 code
    # point per decoded byte), mirroring Go's decoded ``url.URL.Host`` and
    # ``url.URL.Hostname()``. Re-encoding goes through ``_encode_host_bytes``.
    decoded_host: str
    decoded_hostname: str
    port: str
    # Percent-decoded path as a byte string (one Latin-1 code point per decoded
    # byte), mirroring Go's decoded ``url.URL.Path``. Re-encoding goes through
    # ``_encode_path_bytes``, never through the input text.
    path: str
    search: str  # raw query including the leading "?", as given
    hash: str  # raw fragment including the leading "#", or "" when empty/absent
    has_user: bool


_SCHEME_PATTERN = re.compile(r"^([A-Za-z][A-Za-z0-9+.-]*):")
_PORT_PATTERN = re.compile(r"^\d+$")
_HEX_PAIR_PATTERN = re.compile(r"^[0-9A-Fa-f]{2}$")
_HEX_DIGIT_PATTERN = re.compile(r"[0-9A-Fa-f]")
_DECIMAL_FIELD_PATTERN = re.compile(r"^[0-9]{1,3}$")


# UTF-8 bytes that Go's ``net/url`` ``encodePath`` leaves unescaped.
_PATH_LITERAL_BYTES = frozenset(
    (
        *range(0x30, 0x3A),
        *range(0x41, 0x5B),
        *range(0x61, 0x7B),
        *(ord(char) for char in "-._~$&+,/:;=@"),
    )
)

# ASCII bytes that Go's ``net/url`` leaves unescaped in a reg-name host.
_HOST_LITERAL_BYTES = frozenset(
    (
        *range(0x30, 0x3A),
        *range(0x41, 0x5B),
        *range(0x61, 0x7B),
        *(ord(char) for char in "!$&'()*+,;=:[]<>\"-._~"),
    )
)


def _contains_control_byte(value: str) -> bool:
    """True when the text carries a C0 control byte or DEL, which Go's ``net/url`` rejects."""
    return any(ord(char) < 0x20 or ord(char) == 0x7F for char in value)


def _valid_host_bytes(host: str) -> bool:
    """Mirror Go's ``url.Parse`` host validation (``unescape(host, encodeHost)``).

    A malformed percent escape, or an ASCII byte outside the reg-name set, fails
    the whole parse. Bytes above 0x7f and the redundant ``%25`` escape pass.
    """
    index = 0
    length = len(host)
    while index < length:
        if host[index] == "%":
            if index + 2 >= length:
                return False
            hex_digits = host[index + 1 : index + 3]
            if _HEX_PAIR_PATTERN.match(hex_digits) is None:
                return False
            if int(hex_digits, 16) < 0x80 and host[index : index + 3] != "%25":
                return False
            index += 3
            continue
        code = ord(host[index])
        if code < 0x80 and code not in _HOST_LITERAL_BYTES:
            return False
        index += 1
    return True


def _decode_path_bytes(raw_path: str) -> str | None:
    """Percent-decode a raw path into a byte string, or None on a bad escape.

    Mirrors Go's ``url.Parse``, which fails the whole parse on a malformed
    escape such as ``%zz``.
    """
    decoded = bytearray()
    segment: list[str] = []
    index = 0
    while index < len(raw_path):
        char = raw_path[index]
        if char != "%":
            segment.append(char)
            index += 1
            continue
        hex_digits = raw_path[index + 1 : index + 3]
        if len(hex_digits) != 2 or _HEX_PAIR_PATTERN.match(hex_digits) is None:
            return None
        if segment:
            decoded.extend("".join(segment).encode("utf-8"))
            segment = []
        decoded.append(int(hex_digits, 16))
        index += 3
    if segment:
        decoded.extend("".join(segment).encode("utf-8"))
    return decoded.decode("latin-1")


def _encode_path_bytes(path: str) -> str:
    """Escape a byte-string path with Go's ``encodePath`` rule (uppercase hex)."""
    encoded: list[str] = []
    for byte in path.encode("latin-1"):
        if byte in _PATH_LITERAL_BYTES:
            encoded.append(chr(byte))
        else:
            encoded.append(f"%{byte:02X}")
    return "".join(encoded)


def _utf8_sequence_length(byte: int) -> int:
    """Width of a UTF-8 lead byte, or 0 when the byte cannot start a sequence."""
    if byte < 0x80:
        return 1
    if 0xC2 <= byte <= 0xDF:
        return 2
    if 0xE0 <= byte <= 0xEF:
        return 3
    if 0xF0 <= byte <= 0xF4:
        return 4
    return 0


def _decode_utf8_lenient(value: str) -> str:
    """Decode a byte string the way Go's ``for range`` does.

    A valid UTF-8 sequence becomes its rune; every invalid byte becomes one
    U+FFFD, which is what ``strings.ToLower`` then sees.
    """
    raw = value.encode("latin-1")
    out: list[str] = []
    index = 0
    while index < len(raw):
        byte = raw[index]
        if byte < 0x80:
            out.append(chr(byte))
            index += 1
            continue
        size = _utf8_sequence_length(byte)
        if size > 1 and index + size <= len(raw):
            try:
                out.append(raw[index : index + size].decode("utf-8"))
                index += size
                continue
            except UnicodeDecodeError:
                pass
        out.append("\ufffd")
        index += 1
    return "".join(out)


def _lowercase_host_bytes(value: str) -> str:
    """Lowercase a decoded host byte string the way Go's ``strings.ToLower`` does."""
    return _decode_utf8_lenient(value).lower().encode("utf-8").decode("latin-1")


def _decode_host_bytes(host: str) -> str:
    """Percent-decode a raw host into a byte string, mirroring Go's ``unescape(host, encodeHost)``.

    The caller has already checked the escapes with :func:`_valid_host_bytes`.
    """
    decoded = _decode_path_bytes(host)
    return "" if decoded is None else decoded


def _encode_host_bytes(host: str) -> str:
    """Escape a byte-string host with Go's ``encodeHost`` rule (uppercase hex).

    Literal host bytes pass through; a literal percent and every UTF-8 byte are
    re-encoded, so ``%c3%a9`` becomes ``%C3%A9``.
    """
    encoded: list[str] = []
    for byte in host.encode("latin-1"):
        if byte < 0x80 and byte in _HOST_LITERAL_BYTES:
            encoded.append(chr(byte))
        else:
            encoded.append(f"%{byte:02X}")
    return "".join(encoded)


def _split_path_search_hash(rest: str) -> tuple[str, str, str] | None:
    """Split a path from its raw query and fragment, decoding the path bytes.

    Returns ``(path, search, hash_value)`` where ``search`` and ``hash_value``
    keep their leading delimiters, or None when the path carries a malformed
    percent escape. A bare trailing "#" is an empty fragment, matching Go.
    """
    hash_value = ""
    hash_index = rest.find("#")
    if hash_index >= 0:
        fragment = rest[hash_index + 1 :]
        hash_value = "" if fragment == "" else rest[hash_index:]
        rest = rest[:hash_index]
    search = ""
    query_index = rest.find("?")
    if query_index >= 0:
        search = rest[query_index:]
        rest = rest[:query_index]
    path = _decode_path_bytes(rest)
    if path is None:
        return None
    return path, search, hash_value


def _valid_ipv4_quad(text: str) -> bool:
    """Mirror Go's ``parseIPv4Fields`` for the dotted quad embedded in an IPv6 literal."""
    parts = text.split(".")
    if len(parts) != 4:
        return False
    for part in parts:
        if _DECIMAL_FIELD_PATTERN.match(part) is None:
            return False
        if len(part) > 1 and part.startswith("0"):
            return False
        if int(part) > 255:
            return False
    return True


def _ipv6_group_length(text: str) -> int:
    """Number of leading hex digits, or 0 when the text does not start with one."""
    digits = 0
    while digits < len(text) and _HEX_DIGIT_PATTERN.match(text[digits]) is not None:
        digits += 1
    return digits


def _valid_ipv6_embedded_ipv4(remainder: str, bits: int, ellipsis: int) -> bool:
    """Validate the dotted quad that replaces the final two 16-bit fields."""
    if ellipsis < 0 and bits != 12:
        return False
    if bits + 4 > 16:
        return False
    return _valid_ipv4_quad(remainder)


def _ipv6_address_is_complete(bits: int, remainder: str, ellipsis: int) -> bool:
    """Mirror the tail of netip's parser: no leftover text, and ``::`` expands to a zero field."""
    if remainder != "":
        return False
    if bits < 16:
        return ellipsis >= 0
    return ellipsis < 0


def _valid_ipv6_address(text: str) -> bool:
    """True when ``text`` is a bare IPv6 literal, mirroring ``netip.ParseAddr``.

    This is the address grammar RFC 3986 allows between square brackets; a zone
    identifier is stripped by the caller.
    """
    if text == "":
        return False
    remainder = text
    ellipsis = -1
    if remainder.startswith("::"):
        ellipsis = 0
        remainder = remainder[2:]
    bits = 0
    while bits < 16 and remainder != "":
        digits = _ipv6_group_length(remainder)
        if digits == 0 or digits > 4:
            return False
        if digits < len(remainder) and remainder[digits] == ".":
            if not _valid_ipv6_embedded_ipv4(remainder, bits, ellipsis):
                return False
            bits += 4
            remainder = ""
            break
        bits += 2
        remainder = remainder[digits:]
        if remainder == "":
            break
        if remainder[0] != ":":
            return False
        remainder = remainder[1:]
        if remainder == "":
            return False
        if remainder[0] != ":":
            continue
        if ellipsis >= 0:
            return False
        ellipsis = bits
        remainder = remainder[1:]
    return _ipv6_address_is_complete(bits, remainder, ellipsis)


def _valid_bracketed_hostname(raw: str) -> bool:
    """Mirror ``net/url``'s IP-literal rule.

    The text between square brackets must be an IPv6 address, optionally with a
    ``%25``-escaped zone identifier.
    """
    zone = raw.find("%25")
    if zone < 0:
        return _valid_ipv6_address(raw)
    return raw[zone + 3 :] != "" and _valid_ipv6_address(raw[:zone])


def _split_host_port(hostport: str) -> tuple[str, str] | None:
    """Split a host authority into ``(hostname, port)``, mirroring Go's host parse.

    Rejects a malformed IPv6 authority, a bracketed host that does not hold an
    IPv6 literal, a non-numeric port, and any host byte Go's ``net/url`` would
    reject (see :func:`_valid_host_bytes`).
    """
    hostname = hostport
    port = ""
    # Go's parseHost rejects any host whose last "[" is not the leading byte, so
    # a stray "[" outside a bracketed IP literal fails the whole parse. A stray
    # "]" is an ordinary reg-name byte and still passes.
    open_bracket = hostport.rfind("[")
    if open_bracket > 0:
        return None
    bracketed = open_bracket == 0
    if bracketed:
        close = hostport.find("]")
        if close < 0:
            return None
        hostname = hostport[1:close]
        after = hostport[close + 1 :]
        if after != "":
            if not after.startswith(":"):
                return None
            port = after[1:]
    else:
        colon = hostport.find(":")
        if colon >= 0:
            hostname = hostport[:colon]
            port = hostport[colon + 1 :]
    if port != "" and _PORT_PATTERN.match(port) is None:
        return None
    if not _valid_host_bytes(hostport):
        return None
    if bracketed and not _valid_bracketed_hostname(hostname):
        return None
    return hostname, port


def _parse_url(raw: str) -> _ParsedURL | None:
    """A minimal absolute-URL parser mirroring the Go facade's url.Parse usage.

    An empty authority (for example ``https:///token``) yields an empty host and
    is rejected by :func:`_parse_absolute_url`.
    """
    trimmed = str(raw or "").strip()
    if trimmed == "":
        return None
    if _contains_control_byte(trimmed):
        return None
    scheme_match = _SCHEME_PATTERN.match(trimmed)
    if scheme_match is None:
        return None
    scheme = scheme_match.group(1).lower()
    rest = trimmed[scheme_match.end() :]

    authority = ""
    if rest.startswith("//"):
        rest = rest[2:]
        end = len(rest)
        for index, char in enumerate(rest):
            if char in "/?#":
                end = index
                break
        authority = rest[:end]
        rest = rest[end:]

    hostport = authority
    at_index = authority.rfind("@")
    if at_index >= 0:
        hostport = authority[at_index + 1 :]
    split_host = _split_host_port(hostport)
    if split_host is None:
        return None
    hostname, port = split_host

    split = _split_path_search_hash(rest)
    if split is None:
        return None
    path, search, hash_value = split

    return _ParsedURL(
        scheme=scheme,
        host=hostport,
        hostname=hostname,
        decoded_host=_decode_host_bytes(hostport),
        decoded_hostname=_decode_host_bytes(hostname),
        port=port,
        path=path,
        search=search,
        hash=hash_value,
        # Go's parseAuthority treats the authority as carrying userinfo whenever
        # it holds an "@", so an empty userinfo ("https://@host/") is userinfo too.
        has_user=at_index >= 0,
    )


def _parse_absolute_url(raw: str) -> _ParsedURL | None:
    """Mirror the Go helper: a scheme, an authority, and no userinfo."""
    parsed = _parse_url(raw)
    if parsed is None:
        return None
    if parsed.scheme == "" or parsed.hostname == "" or parsed.has_user or parsed.host == "":
        return None
    return parsed


def _canonical_hostname(decoded_hostname: str) -> str:
    """Canonicalize a decoded hostname.

    Go lowercases the decoded host and drops one trailing root dot, then
    re-brackets an IPv6 literal.
    """
    lowered = _lowercase_host_bytes(decoded_hostname)
    if lowered.endswith("."):
        lowered = lowered[:-1]
    if ":" in lowered:
        return f"[{lowered}]"
    return lowered


def _canonical_authority(parsed: _ParsedURL) -> str:
    hostname = _canonical_hostname(parsed.decoded_hostname)
    if hostname == "":
        return ""
    port = parsed.port
    if (parsed.scheme == _HTTPS_SCHEME and port == "443") or (parsed.scheme == _HTTP_SCHEME and port == "80"):
        port = ""
    if port != "":
        return _join_host_port(hostname.removeprefix("[").removesuffix("]"), port)
    return hostname


def _join_host_port(host: str, port: str) -> str:
    if ":" in host:
        return f"[{host}]:{port}"
    return f"{host}:{port}"


def _request_host_allowlist_key(parsed: _ParsedURL) -> str:
    """The allowlist key for a normalized request origin.

    The allowlist is stored as decoded, canonicalized authorities (see
    :func:`_normalize_allowed_hostname`), so the request authority must be
    canonicalized the same way before the lookup: Go compares the decoded request
    host against the decoded allowlist set, while a raw comparison would reject
    every allowed hostname whose raw form differs from its canonical form
    (non-ASCII, percent-escaped, or an IPv6 zone). :func:`normalize_request_origin`
    has already lowercased the authority and stripped the request scheme's own
    default port, so only the decoded bytes need canonicalizing here.
    """
    hostname = _canonical_hostname(parsed.decoded_hostname)
    if hostname == "":
        return ""
    if parsed.port == "":
        return hostname
    return _join_host_port(hostname.removeprefix("[").removesuffix("]"), parsed.port)


def _normalize_https_url(raw: str, issuer: bool) -> str | None:
    parsed = _parse_absolute_url(raw)
    if parsed is None or parsed.scheme != _HTTPS_SCHEME or parsed.hash != "":
        return None
    if issuer and parsed.search != "":
        return None
    authority = _canonical_authority(parsed)
    if authority == "":
        return None
    # Go clears RawPath and re-serializes the decoded path, so ``%41`` becomes ``A``.
    decoded_path = parsed.path.rstrip("/") if issuer else parsed.path
    path = _encode_path_bytes(decoded_path)
    query = "" if issuer else parsed.search
    # Go re-escapes the decoded host, so ``%c3%a9`` becomes ``%C3%A9``.
    return f"{parsed.scheme}://{_encode_host_bytes(authority)}{path}{query}"


def _normalize_public_base_url(raw: str) -> str | None:
    return normalize_request_origin(raw)


def _normalize_allowed_hostname(raw: str) -> str | None:
    value = str(raw or "").strip()
    if value == "" or "/" in value or any(char in value for char in "?#@"):
        return None
    parsed = _parse_url(f"https://{value}")
    if parsed is None or parsed.hostname == "" or parsed.has_user or parsed.search != "" or parsed.hash != "":
        return None
    port = parsed.port
    if port in ("80", "443"):
        hostname = _canonical_hostname(parsed.decoded_hostname)
        return hostname or None
    authority = _canonical_authority(parsed)
    return authority or None


def _absolute_url_for_path(base_url: str, route_path: str) -> str | None:
    parsed = _parse_absolute_url(base_url)
    if parsed is None or not route_path.startswith("/"):
        return None
    # Go keeps the parsed authority's text and re-encodes it from its decoded bytes.
    decoded_path = parsed.path.rstrip("/") + route_path.encode("utf-8").decode("latin-1")
    path = _encode_path_bytes(decoded_path)
    return f"{parsed.scheme}://{_encode_host_bytes(parsed.decoded_host)}{path}"


def normalize_request_origin(raw: str) -> str | None:
    """Validate and canonicalize a request-derived origin.

    Accepts HTTPS, plus HTTP only for loopback hosts, and removes
    scheme-default ports.
    """
    parsed = _parse_absolute_url(raw)
    if parsed is None or parsed.has_user or parsed.hostname == "" or parsed.search != "" or parsed.hash != "":
        return None
    if parsed.path not in ("", "/"):
        return None
    if not _is_allowed_discovery_scheme(parsed.scheme, parsed.hostname):
        return None
    authority = _canonicalize_request_origin_authority(parsed)
    if authority == "":
        return None
    return f"{parsed.scheme}://{authority}"


def _canonicalize_request_origin_authority(parsed: _ParsedURL) -> str:
    hostname = parsed.hostname.lower()
    if hostname.endswith("."):
        hostname = hostname[:-1]
    if hostname == "":
        return ""
    port = parsed.port
    if port == _default_port_for_scheme(parsed.scheme):
        port = ""
    if port != "":
        return _join_host_port(hostname, port)
    if ":" in hostname:
        return f"[{hostname}]"
    return hostname


def _default_port_for_scheme(scheme: str) -> str:
    if scheme == _HTTPS_SCHEME:
        return "443"
    if scheme == _HTTP_SCHEME:
        return "80"
    return ""


def _is_loopback_hostname(host: str) -> bool:
    """Report whether a hostname is loopback under parsed-IP semantics.

    The exact hostname ``localhost`` is accepted. Otherwise the hostname must
    parse as an IP literal: any address in 127.0.0.0/8, IPv6 ``::1`` in any
    spelling, or an IPv4-mapped IPv6 address whose mapped IPv4 address is
    loopback. A lexical ``127.`` prefix is deliberately not enough, because it
    would accept DNS names such as ``127.attacker.example``.
    """
    value = str(host or "").strip().lower()
    if value == "localhost":
        return True
    try:
        address = ipaddress.ip_address(value)
    except ValueError:
        return False
    if isinstance(address, ipaddress.IPv4Address):
        return address.is_loopback
    if address.is_loopback:
        return True
    mapped = address.ipv4_mapped
    return mapped is not None and mapped.is_loopback


def _is_allowed_discovery_scheme(scheme: str, hostname: str) -> bool:
    return scheme == _HTTPS_SCHEME or (scheme == _HTTP_SCHEME and _is_loopback_hostname(hostname))


def _clone_inventory(inventory: RouteInventory) -> RouteInventory:
    return RouteInventory(
        contract_version=inventory.contract_version,
        routes=[
            FacadeRoute(
                kind=route.kind,
                mcp_pattern=route.mcp_pattern,
                mcp_methods=list(route.mcp_methods),
                protected_resource_pattern=route.protected_resource_pattern,
                discovery_canonical_pattern=route.discovery_canonical_pattern,
                discovery_suffix_pattern=route.discovery_suffix_pattern,
                authorize_pattern=route.authorize_pattern,
                token_pattern=route.token_pattern,
                register_pattern=route.register_pattern,
                authorization_routes_attached=route.authorization_routes_attached,
            )
            for route in inventory.routes
        ],
        root_authorization_server_pattern=inventory.root_authorization_server_pattern,
        root_authorization_server_attached=inventory.root_authorization_server_attached,
        callback_pattern=inventory.callback_pattern,
        issuer_mode=inventory.issuer_mode,
    )


def _quote(value: Any) -> str:
    return jsonlib.dumps(str(value))


@dataclass(frozen=True, slots=True)
class RefreshSweepConfig:
    """Configures a :class:`RefreshSweeper`.

    The provider, the broker store, and the route refresh policy are exactly the
    ones the facade was registered with; the sweeper refuses an incomplete set
    rather than degrading.
    """

    provider: Provider
    stores: Stores | None
    policy: RouteRefreshPolicy
    # Optionally receives the same schema-redacted route refresh telemetry.
    events: Callable[[RouteRefreshEvent], None] | None = None
    # The sweeper's event hook. A rotation reports lock_acquired and refreshed;
    # every deferral reports state_failure with the deferred reason the result
    # carries, including a family the sweeper could not read. It never reports a
    # reuse or revocation class.

    # The sweeper's clock for the stored deadlines and event instants.
    now: Callable[[], datetime] | None = None


# The closed result vocabulary of one ``RefreshSweeper.sweep_family`` call.
REFRESH_SWEEP_ROTATED = "rotated"
REFRESH_SWEEP_DEFERRED = "deferred"
REFRESH_SWEEP_TERMINAL_VERDICT = "terminal_verdict"
REFRESH_SWEEP_REVOKED_FAMILY = "revoked_family"
REFRESH_SWEEP_NO_LIVE_HEAD = "no_live_head"


@dataclass(slots=True)
class RefreshSweepResult:
    """One sweep result. It carries hashes and a generation only: never a handle,
    an access token, or upstream material."""

    outcome: str
    family_hash: str
    presented_handle_hash: str = ""
    successor_handle_hash: str = ""
    chain_generation: int = 0
    deferred_reason: str = ""
    upstream_class: str = ""


def _emit_sweep_state_failure(front: _FrontChannelConfig, at: datetime, reason: str) -> None:
    """Reports one sweep deferral. Every deferred tick emits exactly one
    ``state_failure`` event carrying the deferred reason, including a family the
    sweeper could not read: a silent deferral is indistinguishable from a sweep
    that never ran, so an alarm or soak that counts route refresh events alone
    could not see an inert sweeper (issue #1283). A deferral that resolved no
    record invents no identity for it."""
    event = _event_from_record(None)
    event.event_class = ROUTE_REFRESH_EVENT_STATE_FAILURE
    event.reason = reason
    event.at = at
    _emit_route_refresh(front, event)


class RefreshSweeper:
    """Rotates the live head of one refresh family out of band, so a scheduled
    trigger (a worker function, a cron entry, a batch invocation) keeps
    credentials fresh without reimplementing the facade's rotation. It is the
    exported sweep entrypoint of the rotation-recovery contract's facade rule
    (theorycloud_refresh_rotation_recovery.v0.1 R7): the same store SPI, the same
    lock, the same rotation transaction, and the same encoded policy the request
    path uses.

    The caller decides which families are due: a scheduler that owns the
    access-token expiry knows it better than the broker record.

    Concurrency contract
    --------------------
    A sweep-driven rotation is an ordinary rotation competitor, never a second
    authority over the family:

    1. Exclusive lock. The sweep takes the same per-record lock the request path
       takes (``acquire_lock`` with the version it read) before any upstream call.
       A held lock, a lock the sweep cannot take, or a version that moved since
       the head was read resolves to ``deferred``: no upstream call, no state
       change, no family effect. The caller retries on its next tick.
    2. Exactly one winner. The rotation commits through the same
       ``rotate_family`` transaction, which re-checks the lock owner, the expected
       version, the family and generation bindings, and successor uniqueness. A
       loser (the request path rotated first, the lock expired, the family was
       revoked) gets a typed transient result and never mints a successor: nothing
       is minted unless every write landed.
    3. The loser keeps working. A request-path presentation racing a committed
       sweep rotation finds its handle grace-marked and is served the stored
       successor body, or — past the grace window — has the family's new live head
       rotated for it. A sweep racing a committed request-path rotation defers and
       reads the new head on its next tick. Neither order is family-affecting.
    4. The sweep never revokes. Continuity maintenance is not a revocation trigger
       (contract R5). A contract-terminal upstream verdict observed by the sweep
       releases the lock and returns ``terminal_verdict``, leaving the family
       intact: revocation and its receipt stay on the request path, where the
       client-facing verdict is rendered and lineage is verified.
    5. It is bounded. The upstream call carries the same encoded
       ``refresh_budget_seconds`` as the request path, which stays below the
       broker lock TTL, so a sweep can never outlive the lock it holds.
    """

    def __init__(self, config: RefreshSweepConfig) -> None:
        if config.provider is None:
            raise ValueError(f"{_ERROR_PREFIX} refresh sweeper requires a provider")
        stores = _require_front_channel_stores(config.stores)
        policy = _normalize_route_refresh_policy(config.policy)
        _validate_route_refresh_budget_transport(policy, config.provider)
        self._front = _FrontChannelConfig(
            provider=config.provider,
            stores=stores,
            upstream_client_id="",
            upstream_issuer="",
            lifecycle_scopes=[],
            provider_hints=None,
            policy=policy,
            events=config.events,
        )
        self._now = config.now or (lambda: datetime.now().astimezone())

    def sweep_family(self, family_hash: str) -> RefreshSweepResult:
        """Rotates the live head of one family. Never revokes; see the class
        documentation."""
        trimmed = (family_hash or "").strip()
        if trimmed == "":
            raise ValueError(f"{_ERROR_PREFIX} refresh sweep requires a family hash")
        front = self._front
        now = self._now()
        result = RefreshSweepResult(outcome=REFRESH_SWEEP_DEFERRED, family_hash=trimmed)
        list_family = getattr(front.stores.route_refresh_broker, "list_family", None)
        if not callable(list_family):
            result.deferred_reason = ROUTE_REFRESH_REASON_FAMILY_STATE_UNAVAILABLE
            _emit_sweep_state_failure(front, now, ROUTE_REFRESH_REASON_FAMILY_STATE_UNAVAILABLE)
            return result
        try:
            members = list(cast("Any", list_family)(trimmed))
        except Exception:  # noqa: BLE001 - an unreadable family is a deferred tick
            result.deferred_reason = ROUTE_REFRESH_REASON_FAMILY_STATE_UNAVAILABLE
            _emit_sweep_state_failure(front, now, ROUTE_REFRESH_REASON_FAMILY_STATE_UNAVAILABLE)
            return result
        head = _live_family_head(members)
        if head is None:
            result.outcome = (
                REFRESH_SWEEP_NO_LIVE_HEAD
                if any(member is not None and member.status != STATUS_REVOKED for member in members)
                else REFRESH_SWEEP_REVOKED_FAMILY
            )
            return result
        result.presented_handle_hash = head.handle_hash
        result.chain_generation = head.chain_generation
        try:
            locked = front.stores.route_refresh_broker.acquire_lock(head.handle_hash, _new_opaque_token(), head.version)
        except Exception as err:  # noqa: BLE001 - classified below
            return self._deferred_lock(result, err, now)
        event = _event_from_record(head)
        event.event_class = ROUTE_REFRESH_EVENT_LOCK_ACQUIRED
        event.status_to = STATUS_REFRESHING
        event.at = now
        _emit_route_refresh(front, event)

        intent, intent_failure = _take_rotation_intent_at(front, head, locked, now)
        if intent_failure is not None:
            result.deferred_reason = ROUTE_REFRESH_REASON_REWRITE_FAILURE
            _emit_sweep_state_failure(front, now, ROUTE_REFRESH_REASON_REWRITE_FAILURE)
            return result
        if intent is not None:
            locked = intent
        try:
            upstream = _refresh_upstream(front, locked)
        except Exception as err:  # noqa: BLE001 - classified below
            error_class = err.error_class if isinstance(err, ProviderError) else ERROR_TEMPORARILY_UNAVAILABLE
            _release_refresh_lock(front, head, locked)
            result.upstream_class = error_class
            failure = _event_from_record(head)
            failure.event_class = ROUTE_REFRESH_EVENT_STATE_FAILURE
            failure.reason = ROUTE_REFRESH_REASON_UPSTREAM_REJECTED
            failure.upstream_class = error_class
            failure.at = now
            _emit_route_refresh(front, failure)
            if error_class == ERROR_INVALID_GRANT:
                # Contract-terminal verdict: reported, never acted on here.
                result.outcome = REFRESH_SWEEP_TERMINAL_VERDICT
                return result
            result.deferred_reason = ROUTE_REFRESH_REASON_UPSTREAM_REJECTED
            return result
        handle = _new_opaque_token()
        successor = _successor_broker_record(head, handle, upstream)
        body = _successor_token_body(upstream, handle)
        rotate_family = getattr(front.stores.route_refresh_broker, "rotate_family", None)
        if not callable(rotate_family):
            _release_refresh_lock(front, head, locked)
            result.deferred_reason = ROUTE_REFRESH_REASON_FAMILY_STATE_UNAVAILABLE
            _emit_sweep_state_failure(front, now, ROUTE_REFRESH_REASON_FAMILY_STATE_UNAVAILABLE)
            return result
        try:
            cast("Any", rotate_family)(
                RouteRefreshFamilyRotation(
                    presented_handle_hash=locked.handle_hash,
                    lock_owner=locked.refresh_lock_owner,
                    expected_version=locked.version,
                    successor=successor,
                    grace_refresh_response=body.decode("utf-8"),
                    grace_expires_at=now + timedelta(seconds=front.policy.grace_window_seconds or 0),
                    grace_access_token_expires_at=now + timedelta(seconds=_access_token_lifetime_seconds(upstream)),
                )
            )
        except Exception as err:  # noqa: BLE001 - classified below
            return self._deferred_rotation(result, head, locked, err, now)
        result.outcome = REFRESH_SWEEP_ROTATED
        result.successor_handle_hash = successor.handle_hash
        result.chain_generation = successor.chain_generation
        refreshed = _event_from_record(head)
        refreshed.event_class = ROUTE_REFRESH_EVENT_REFRESHED
        refreshed.status_from = STATUS_REFRESHING
        refreshed.status_to = STATUS_ACTIVE
        refreshed.successor_handle_hash = successor.handle_hash
        refreshed.family_hash = successor.family_hash
        refreshed.chain_generation = successor.chain_generation
        refreshed.previous_upstream_refresh_token_hash = head.upstream_refresh_token_hash
        refreshed.upstream_refresh_token_hash = successor.upstream_refresh_token_hash
        refreshed.at = now
        _emit_route_refresh(front, refreshed)
        return result

    def _deferred_lock(
        self,
        result: RefreshSweepResult,
        err: Exception,
        at: datetime,
    ) -> RefreshSweepResult:
        if isinstance(err, BrokerRevokedError):
            result.outcome = REFRESH_SWEEP_REVOKED_FAMILY
            return result
        if isinstance(err, (KeyError, BrokerExpiredError)):
            result.outcome = REFRESH_SWEEP_NO_LIVE_HEAD
            return result
        result.outcome = REFRESH_SWEEP_DEFERRED
        if isinstance(err, (BrokerLockedError, BrokerVersionConflictError)):
            result.deferred_reason = ROUTE_REFRESH_REASON_LOCK_CONTENTION
        elif isinstance(
            err,
            (BrokerFamilyStateUnavailableError, BrokerFamilyMismatchError, BrokerLegacyLineageUnsupportedError),
        ):
            result.deferred_reason = ROUTE_REFRESH_REASON_FAMILY_STATE_UNAVAILABLE
        else:
            result.deferred_reason = ROUTE_REFRESH_REASON_STORE_FAILURE
        _emit_sweep_state_failure(self._front, at, result.deferred_reason)
        return result

    def _deferred_rotation(
        self,
        result: RefreshSweepResult,
        head: RouteRefreshBrokerRecord,
        locked: RouteRefreshBrokerRecord,
        err: Exception,
        at: datetime,
    ) -> RefreshSweepResult:
        _release_refresh_lock(self._front, head, locked)
        if isinstance(err, BrokerRevokedError):
            result.outcome = REFRESH_SWEEP_REVOKED_FAMILY
            return result
        result.outcome = REFRESH_SWEEP_DEFERRED
        if isinstance(err, (BrokerLockedError, BrokerVersionConflictError, BrokerSuccessorExistsError)):
            result.deferred_reason = ROUTE_REFRESH_REASON_LOCK_CONTENTION
        elif isinstance(
            err,
            (BrokerFamilyStateUnavailableError, BrokerFamilyMismatchError, BrokerLegacyLineageUnsupportedError),
        ):
            result.deferred_reason = ROUTE_REFRESH_REASON_FAMILY_STATE_UNAVAILABLE
        else:
            result.deferred_reason = ROUTE_REFRESH_REASON_REWRITE_FAILURE
        _emit_sweep_state_failure(self._front, at, result.deferred_reason)
        return result


def _take_rotation_intent_at(
    front: _FrontChannelConfig,
    presented: RouteRefreshBrokerRecord,
    locked: RouteRefreshBrokerRecord,
    now: datetime,
) -> tuple[RouteRefreshBrokerRecord | None, Response | None]:
    """takeRotationIntent for a caller without a request context (the sweeper)."""
    if locked.rotation_unconfirmed_at is not None:
        return locked, None
    updated = replace(locked, rotation_unconfirmed_at=now)
    try:
        stored = front.stores.route_refresh_broker.compare_and_swap(updated, locked.version)
    except Exception:  # noqa: BLE001 - a failed intent write is the retryable class
        _release_refresh_lock(front, presented, locked)
        return None, _facade_temporarily_unavailable_page()
    return stored, None
