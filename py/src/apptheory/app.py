from __future__ import annotations

import asyncio
import datetime as dt
import inspect
import json
import os
from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass, field
from typing import Any, TypeVar, cast

from apptheory._refusal import REFUSAL_METRIC_NAME, bounded_refusal_label
from apptheory.aws_events import AppSyncResolverEvent
from apptheory.aws_http import (
    alb_target_group_response_from_response,
    apigw_proxy_response_from_response,
    apigw_v2_response_from_response,
    lambda_function_url_response_from_response,
    request_from_alb_target_group,
    request_from_apigw_proxy,
    request_from_apigw_v2,
    request_from_lambda_function_url,
)
from apptheory.cache import vary
from apptheory.clock import Clock, RealClock
from apptheory.context import AppSyncContext, Context, EventContext, WebSocketClientFactory, WebSocketContext
from apptheory.errors import (
    HTTP_ERROR_FORMAT_NESTED,
    AppError,
    AppTheoryError,
    error_response,
    error_response_with_format,
    error_response_with_request_id_and_format,
    error_response_with_request_id_trace_id_and_format,
    normalize_http_error_format,
    response_for_error,
    response_for_error_with_format,
    response_for_error_with_request_id_and_format,
    response_for_error_with_request_id_trace_id_and_format,
    status_for_error_code,
)
from apptheory.event_workloads import normalize_dynamodb_stream_record, normalize_eventbridge_workload_envelope
from apptheory.ids import IdGenerator, RealIdGenerator
from apptheory.request import Request, normalize_request, normalize_request_with_max_bytes
from apptheory.request_id_source import (
    REQUEST_ID_SOURCE_DEFAULT,
    REQUEST_ID_SOURCE_SERVER,
    normalize_request_id_source,
    well_formed_client_request_id,
)
from apptheory.response import Response, normalize_response
from apptheory.router import Match, Router
from apptheory.secure_openapi import (
    SecureOpenAPISpec,
    generate_secure_openapi,
    generate_secure_openapi_json,
)
from apptheory.secure_types import (
    AuthPosture,
    AuthPostureKind,
    PrincipalKind,
    SecurePrincipalResolver,
    SecureRoute,
    clone_secure_principal,
    decode_auth_posture,
    normalize_secure_principal,
)
from apptheory.trace_context import extract_trace_id_from_headers
from apptheory.util import canonicalize_headers, clone_query

T = TypeVar("T")

_EVENT_WORKLOAD_FAILED_MESSAGE = "apptheory: event workload failed"
_EVENT_TRIGGER_EVENTBRIDGE = "eventbridge"
_EVENT_TRIGGER_DYNAMODB_STREAM = "dynamodb_stream"


def _resolve[T](value: T | Awaitable[T]) -> T:
    if not inspect.isawaitable(value):
        return value

    async def _await_any(awaitable: Awaitable[T]) -> T:
        return await awaitable

    try:
        return asyncio.run(_await_any(value))
    except RuntimeError as exc:  # pragma: no cover
        raise RuntimeError(
            "apptheory: cannot resolve awaitable from sync code while an event loop is running; "
            "call App.serve()/handle_lambda() from a synchronous entrypoint"
        ) from exc


Handler = Callable[[Context], Response | Awaitable[Response]]
NextHandler = Callable[[Context], Response]
Middleware = Callable[[Context, NextHandler], Response | Awaitable[Response]]
RouteGuard = Callable[[Context], Response | Awaitable[Response | None] | None]
AuthHook = Callable[[Context], str | Awaitable[str]]
PrincipalAuthHook = Callable[[Context], "AuthPrincipal | Awaitable[AuthPrincipal | None] | None"]


@dataclass(slots=True)
class AuthPrincipal:
    """Richer auth state resolved for a request by a principal-aware auth hook."""

    identity: str = ""
    scopes: list[str] = field(default_factory=list)
    claims: dict[str, Any] = field(default_factory=dict)


PolicyHook = Callable[[Context], "PolicyDecision | Awaitable[PolicyDecision | None] | None"]
EventHandler = Callable[[EventContext, dict[str, Any]], object | Awaitable[object]]
EventMiddleware = Callable[[EventContext, dict[str, Any], Callable[[], object]], object | Awaitable[object]]
SQSHandler = Callable[[EventContext, dict[str, Any]], Awaitable[None] | None]
KinesisHandler = Callable[[EventContext, dict[str, Any]], Awaitable[None] | None]
SNSHandler = Callable[[EventContext, dict[str, Any]], object | Awaitable[object]]
DynamoDBStreamHandler = Callable[[EventContext, dict[str, Any]], Awaitable[None] | None]
EventBridgeHandler = Callable[[EventContext, dict[str, Any]], object | Awaitable[object]]
WebSocketHandler = Callable[[Context], Response | Awaitable[Response]]


def _is_lambda_function_url_domain(value: Any) -> bool:
    """Return whether a provider requestContext domainName is a Lambda Function URL endpoint.

    Function URL payloads carry a top-level ``routeKey`` just like API Gateway v2, so routeKey
    presence alone is not a safe discriminator; the provider-assigned
    ``<url-id>.lambda-url.<region>.on.aws`` domain is.
    """
    host = str(value or "").strip().lower()
    return ".lambda-url." in host and host.endswith(".on.aws")


def _canonical_route_key(method: str, path: str) -> tuple[str, str, str]:
    method_value = str(method or "").strip().upper()
    if not method_value:
        raise ValueError("apptheory: route method is empty")
    path_value = str(path or "").strip().split("?", 1)[0].strip() or "/"
    if not path_value.startswith("/"):
        path_value = f"/{path_value}"
    raw_segments = [] if path_value == "/" else path_value[1:].split("/")
    canonical: list[str] = []
    for index, raw in enumerate(raw_segments):
        segment = str(raw or "").strip()
        if not segment:
            raise ValueError("apptheory: invalid route pattern")
        if segment.startswith(":") and len(segment) > 1:
            segment = "{" + segment[1:] + "}"
        if segment.startswith("{") and segment.endswith("}"):
            name = segment[1:-1].strip()
            proxy = name.endswith("+")
            if proxy:
                name = name[:-1].strip()
            if not name or "{" in name or "}" in name or (proxy and index != len(raw_segments) - 1):
                raise ValueError("apptheory: invalid route pattern")
            canonical.append("{" + name + ("+" if proxy else "") + "}")
            continue
        if "{" in segment or "}" in segment:
            raise ValueError("apptheory: invalid route pattern")
        canonical.append(segment)
    canonical_path = "/" + "/".join(canonical) if canonical else "/"
    return method_value, canonical_path, f"{method_value} {canonical_path}"


@dataclass(slots=True)
class EventBridgeSelector:
    """Selector used to match EventBridge events by rule, source, or detail type."""

    rule_name: str = ""
    source: str = ""
    detail_type: str = ""


def event_bridge_rule(rule_name: str) -> EventBridgeSelector:
    """Create an EventBridge selector for a specific rule name."""
    return EventBridgeSelector(rule_name=str(rule_name or "").strip())


def event_bridge_pattern(source: str, detail_type: str) -> EventBridgeSelector:
    """Create an EventBridge selector for source and detail-type matching."""
    return EventBridgeSelector(source=str(source or "").strip(), detail_type=str(detail_type or "").strip())


@dataclass(slots=True)
class Limits:
    """Request and response byte guardrails for the runtime."""

    max_request_bytes: int = 0
    max_response_bytes: int = 0


@dataclass(slots=True)
class CORSConfig:
    """CORS policy applied by P1 and P2 HTTP response finalization.

    ``allow_methods`` is the exact set of HTTP methods the preflight answer
    declares in ``Access-Control-Allow-Methods``. The runtime never echoes
    ``Access-Control-Request-Method``: the preflight answer is the declared set,
    so a method the stage did not name is not admitted. It fails closed when no
    method is declared -- an omitted (``None``) and an explicit empty set behave
    identically and answer no method at all (no ``Access-Control-Allow-Methods``
    header), rather than falling back to an echo of whatever the caller asked
    for.
    """

    allowed_origins: list[str] | None = None
    allow_credentials: bool = False
    allow_headers: list[str] | None = None
    allow_methods: list[str] | None = None


@dataclass(slots=True)
class LogRecord:
    """Portable P2 request log record emitted by observability hooks."""

    level: str
    event: str
    request_id: str
    tenant_id: str
    method: str
    path: str
    status: int
    error_code: str
    duration_ms: int = 0
    trace_id: str = ""
    trigger: str = ""
    correlation_id: str = ""
    source: str = ""
    detail_type: str = ""
    table_name: str = ""
    event_id: str = ""
    event_name: str = ""


@dataclass(slots=True)
class MetricRecord:
    """Portable P2 metric record emitted by observability hooks."""

    name: str
    value: int
    tags: dict[str, str]
    duration_ms: int = 0


@dataclass(slots=True)
class SpanRecord:
    """Portable P2 span-shaped record emitted by observability hooks."""

    name: str
    attributes: dict[str, str]


@dataclass(slots=True)
class ObservabilityHooks:
    """Callbacks that receive AppTheory P2 log, metric, and span records."""

    log: Callable[[LogRecord], None] | None = None
    metric: Callable[[MetricRecord], None] | None = None
    span: Callable[[SpanRecord], None] | None = None


@dataclass(slots=True)
class PolicyDecision:
    """Decision returned by a P2 policy hook to fail a request closed."""

    code: str
    message: str
    headers: dict[str, Any]

    def __init__(self, *, code: str, message: str, headers: dict[str, Any] | None = None) -> None:
        self.code = str(code)
        self.message = str(message)
        self.headers = dict(headers or {})


@dataclass(slots=True)
class _EventObservation:
    trigger: str
    request_id: str
    correlation_id: str
    source: str = ""
    detail_type: str = ""
    table_name: str = ""
    event_id: str = ""
    event_name: str = ""


@dataclass(slots=True)
class _SecureWebSocketRoute:
    handler: WebSocketHandler
    posture: str
    scopes: list[str]
    posture_present: bool = True


@dataclass(slots=True)
class App:
    """Contract-first application container.

    Deprecated for new HTTP, AppSync, and WebSocket applications; use SecureApp.
    Existing App behavior remains frozen for compatibility.
    """

    _router: Router
    _clock: Clock
    _id_generator: IdGenerator
    _tier: str
    _http_error_format: str
    _request_id_source: str
    _limits: Limits
    _cors: CORSConfig
    _auth_hook: AuthHook | None
    _auth_principal_hook: PrincipalAuthHook | None
    _tenant_claim: str
    _observability: ObservabilityHooks
    _policy_hook: PolicyHook | None
    _sqs_routes: list[tuple[str, SQSHandler]]
    _kinesis_routes: list[tuple[str, KinesisHandler]]
    _sns_routes: list[tuple[str, SNSHandler]]
    _eventbridge_routes: list[tuple[EventBridgeSelector, EventBridgeHandler]]
    _dynamodb_routes: list[tuple[str, DynamoDBStreamHandler]]
    _ws_routes: dict[str, WebSocketHandler | _SecureWebSocketRoute]
    _websocket_enabled: bool
    _websocket_client_factory: WebSocketClientFactory | None
    _middlewares: list[Middleware]
    _event_middlewares: list[EventMiddleware]
    _secure: bool
    _secure_principal_resolver: SecurePrincipalResolver | None
    _secure_routes: list[SecureRoute]

    def __init__(
        self,
        *,
        clock: Clock | None = None,
        id_generator: IdGenerator | None = None,
        tier: str = "p2",
        http_error_format: str = HTTP_ERROR_FORMAT_NESTED,
        request_id_source: str = REQUEST_ID_SOURCE_DEFAULT,
        limits: Limits | None = None,
        cors: CORSConfig | None = None,
        auth_hook: AuthHook | None = None,
        auth_principal_hook: PrincipalAuthHook | None = None,
        tenant_claim: str = "",
        observability: ObservabilityHooks | None = None,
        policy_hook: PolicyHook | None = None,
        websocket_client_factory: WebSocketClientFactory | None = None,
    ) -> None:
        self._router = Router()
        self._clock = clock or RealClock()
        self._id_generator = id_generator or RealIdGenerator()
        tier_value = str(tier or "").strip().lower()
        if tier_value not in {"p0", "p1", "p2"}:
            tier_value = "p2"
        self._tier = tier_value
        self._http_error_format = normalize_http_error_format(http_error_format)
        self._request_id_source = normalize_request_id_source(request_id_source)
        self._limits = limits or Limits()
        self._cors = _normalize_cors_config(cors)
        self._auth_hook = auth_hook
        self._auth_principal_hook = auth_principal_hook
        self._tenant_claim = str(tenant_claim or "").strip()
        self._observability = observability or ObservabilityHooks()
        self._policy_hook = policy_hook
        self._sqs_routes = []
        self._kinesis_routes = []
        self._sns_routes = []
        self._eventbridge_routes = []
        self._dynamodb_routes = []
        self._ws_routes = {}
        self._websocket_enabled = True
        self._websocket_client_factory = websocket_client_factory or _default_websocket_client_factory
        self._middlewares = []
        self._event_middlewares = []
        self._secure = False
        self._secure_principal_resolver = None
        self._secure_routes = []

    def handle(
        self,
        method: str,
        pattern: str,
        handler: Handler,
        *,
        auth_required: bool = False,
        guard: RouteGuard | None = None,
    ) -> App:
        """Register a handler for an HTTP method and route pattern."""
        self._router.add(method, pattern, handler, auth_required=auth_required, guard=guard)
        return self

    def _register_secure_route(
        self,
        method: str,
        pattern: str,
        handler: Handler,
        posture: AuthPosture,
        *,
        surface: str,
        appsync_parent_type: str = "",
        appsync_field: str = "",
        guard: RouteGuard | None = None,
    ) -> None:
        if not self._secure:
            raise RuntimeError("apptheory: secure core is required")
        kind, scopes = decode_auth_posture(posture)
        canonical_method, canonical_path, _ = _canonical_route_key(method, pattern)
        self._router.add_secure(
            canonical_method,
            canonical_path,
            handler,
            surface=surface,
            posture=kind.value,
            scopes=scopes,
            guard=guard,
        )
        self._secure_routes.append(
            SecureRoute(
                surface=surface,
                method=canonical_method,
                path=canonical_path,
                posture=kind.value,
                scopes=list(scopes),
                appsync_parent_type=appsync_parent_type,
                appsync_field=appsync_field,
            )
        )

    def _register_secure_appsync(
        self,
        parent_type_name: str,
        field_name: str,
        handler: Handler,
        posture: AuthPosture,
    ) -> None:
        parent = str(parent_type_name or "").strip()
        field_name = str(field_name or "").strip()
        if not parent or not field_name:
            raise ValueError("apptheory: appsync parent type and field are required")
        method = "GET" if parent in {"Query", "Subscription"} else "POST"
        self._register_secure_route(
            method,
            f"/{field_name}",
            handler,
            posture,
            surface="appsync",
            appsync_parent_type=parent,
            appsync_field=field_name,
        )

    def _register_secure_websocket(
        self,
        route_key: str,
        handler: WebSocketHandler,
        posture: AuthPosture,
    ) -> None:
        if not self._secure:
            raise RuntimeError("apptheory: secure core is required")
        key = str(route_key or "").strip()
        if not key or handler is None:
            raise ValueError("apptheory: invalid websocket route")
        if key in self._ws_routes:
            raise ValueError("apptheory: duplicate websocket route")
        kind, scopes = decode_auth_posture(posture)
        self._ws_routes[key] = _SecureWebSocketRoute(handler=handler, posture=kind.value, scopes=list(scopes))
        self._websocket_enabled = True
        self._secure_routes.append(
            SecureRoute(
                surface="websocket",
                method="",
                path="",
                posture=kind.value,
                scopes=list(scopes),
                websocket_route_key=key,
            )
        )

    def handle_strict(
        self,
        method: str,
        pattern: str,
        handler: Handler,
        *,
        auth_required: bool = False,
        guard: RouteGuard | None = None,
    ) -> App:
        """Register a route and raise registration errors.

        Fluent registration fails closed with a startup raise. The Strict variants
        are the supported error-returning registration API for callers that
        register conditionally and want to log the failure and continue: they
        raise the same canonical AppTheoryError the fluent path raises.
        """
        self._router.add_strict(method, pattern, handler, auth_required=auth_required, guard=guard)
        return self

    def get(self, pattern: str, handler: Handler) -> App:
        """Register a GET route handler."""
        return self.handle("GET", pattern, handler)

    def post(self, pattern: str, handler: Handler) -> App:
        """Register a POST route handler."""
        return self.handle("POST", pattern, handler)

    def put(self, pattern: str, handler: Handler) -> App:
        """Register a PUT route handler."""
        return self.handle("PUT", pattern, handler)

    def patch(self, pattern: str, handler: Handler) -> App:
        """Register a PATCH route handler."""
        return self.handle("PATCH", pattern, handler)

    def options(self, pattern: str, handler: Handler) -> App:
        """Register an OPTIONS route handler."""
        return self.handle("OPTIONS", pattern, handler)

    def delete(self, pattern: str, handler: Handler) -> App:
        """Register a DELETE route handler."""
        return self.handle("DELETE", pattern, handler)

    def sqs(self, queue_name: str, handler: SQSHandler) -> App:
        """Register an SQS queue handler by queue name."""
        name = str(queue_name or "").strip()
        if not name:
            return self
        self._sqs_routes.append((name, handler))
        return self

    def kinesis(self, stream_name: str, handler: KinesisHandler) -> App:
        """Register a Kinesis stream handler by stream name."""
        name = str(stream_name or "").strip()
        if not name:
            return self
        self._kinesis_routes.append((name, handler))
        return self

    def sns(self, topic_name: str, handler: SNSHandler) -> App:
        """Register an SNS topic handler by topic name."""
        name = str(topic_name or "").strip()
        if not name:
            return self
        self._sns_routes.append((name, handler))
        return self

    def event_bridge(self, selector: EventBridgeSelector, handler: EventBridgeHandler) -> App:
        """Register an EventBridge handler for a selector."""
        if selector is None:
            return self
        sel = EventBridgeSelector(
            rule_name=str(selector.rule_name or "").strip(),
            source=str(selector.source or "").strip(),
            detail_type=str(selector.detail_type or "").strip(),
        )
        if not sel.rule_name and not sel.source and not sel.detail_type:
            return self
        self._eventbridge_routes.append((sel, handler))
        return self

    def dynamodb(self, table_name: str, handler: DynamoDBStreamHandler) -> App:
        """Register a DynamoDB Streams handler by table name."""
        name = str(table_name or "").strip()
        if not name:
            return self
        self._dynamodb_routes.append((name, handler))
        return self

    def websocket(self, route_key: str, handler: WebSocketHandler) -> App:
        """Register a WebSocket route handler by route key."""
        key = str(route_key or "").strip()
        if not key:
            return self
        self._ws_routes[key] = handler
        return self

    def use(self, middleware: Middleware) -> App:
        """Append HTTP middleware around route handlers."""
        if middleware is None:
            return self
        self._middlewares.append(middleware)
        return self

    def use_events(self, middleware: EventMiddleware) -> App:
        """Append event middleware around event workload handlers."""
        if middleware is None:
            return self
        self._event_middlewares.append(middleware)
        return self

    def _apply_middlewares(self, handler: Handler) -> Handler:
        wrapped = handler
        for middleware in reversed(self._middlewares):
            if middleware is None:
                continue

            def apply_one(next_handler: Handler, mw: Middleware = middleware) -> Handler:
                def _wrapped(ctx: Context) -> Response | Awaitable[Response]:
                    def next_sync(inner_ctx: Context) -> Response:
                        return _resolve(next_handler(inner_ctx))

                    return mw(ctx, next_sync)

                return _wrapped

            wrapped = apply_one(wrapped)
        return wrapped

    def _run_route_guard(self, match: Match, request_ctx: Context) -> Response | None:
        """Run a route's pre-middleware guards in registration order.

        Each guard is a single callable in this runtime; the first response
        ends the chain before any application middleware runs.
        """
        guard = match.guard
        if guard is None:
            return None
        return _resolve(guard(request_ctx))

    def _apply_event_middlewares(self, handler: EventHandler) -> EventHandler:
        wrapped = handler
        for middleware in reversed(self._event_middlewares):
            if middleware is None:
                continue

            def apply_one(next_handler: EventHandler, mw: EventMiddleware = middleware) -> EventHandler:
                def _wrapped(ctx: EventContext, event: dict[str, Any]) -> Any:
                    return mw(ctx, event, lambda: _resolve(next_handler(ctx, event)))

                return _wrapped

            wrapped = apply_one(wrapped)
        return wrapped

    def get_http_error_format(self) -> str:
        """Return the configured HTTP error-envelope format."""
        return self._http_error_format

    def _http_error_response(
        self,
        code: str,
        message: str,
        *,
        headers: dict[str, Any] | None = None,
    ) -> Response:
        return error_response_with_format(self._http_error_format, code, message, headers=headers)

    def _http_error_response_with_request_id(
        self,
        code: str,
        message: str,
        *,
        headers: dict[str, Any] | None = None,
        request_id: str = "",
    ) -> Response:
        return error_response_with_request_id_and_format(
            self._http_error_format,
            code,
            message,
            headers=headers,
            request_id=request_id,
        )

    def _http_error_response_with_request_id_trace_id(
        self,
        code: str,
        message: str,
        *,
        headers: dict[str, Any] | None = None,
        request_id: str = "",
        trace_id: str = "",
    ) -> Response:
        return error_response_with_request_id_trace_id_and_format(
            self._http_error_format,
            code,
            message,
            headers=headers,
            request_id=request_id,
            trace_id=trace_id,
        )

    def _response_for_http_error(self, exc: Exception) -> Response:
        return response_for_error_with_format(self._http_error_format, exc)

    def _response_for_http_error_with_request_id(self, exc: Exception, request_id: str) -> Response:
        return response_for_error_with_request_id_and_format(self._http_error_format, exc, request_id)

    def _response_for_http_error_with_request_id_trace_id(
        self,
        exc: Exception,
        request_id: str,
        trace_id: str,
    ) -> Response:
        return response_for_error_with_request_id_trace_id_and_format(
            self._http_error_format,
            exc,
            request_id,
            trace_id,
        )

    def _canonicalize_secure_error_response(self, response: Response) -> Response:
        if not self._secure:
            return response
        try:
            payload = json.loads(bytes(response.body).decode("utf-8"))
        except (TypeError, ValueError, UnicodeDecodeError):
            return response
        response.body = json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")
        return response

    def serve(self, request: Request, ctx: Any | None = None) -> Response:
        """Serve a normalized AppTheory request and return a normalized response."""
        return self._serve(request, ctx)

    def _serve(  # noqa: C901
        self,
        request: Request,
        ctx: Any | None = None,
        context_configurer: Callable[[Context], None] | None = None,
        appsync: AppSyncContext | None = None,
        error_responder: Callable[[Exception, Request, str], Response] | None = None,
        fallback_request_id: str = "",
        surface: str = "",
    ) -> Response:
        def respond_to_error(
            exc: Exception,
            error_request: Request,
            request_id: str,
            trace_id: str = "",
        ) -> Response:
            if error_responder is not None:
                return self._canonicalize_secure_error_response(error_responder(exc, error_request, request_id))
            if request_id:
                resolved_trace_id = str(trace_id or "").strip() or str(getattr(error_request, "trace_id", "") or "")
                return self._canonicalize_secure_error_response(
                    self._response_for_http_error_with_request_id_trace_id(exc, request_id, resolved_trace_id)
                )
            return self._canonicalize_secure_error_response(self._response_for_http_error(exc))

        if self._tier == "p1":
            return self._serve_portable(
                request,
                ctx,
                tier=self._tier,
                context_configurer=context_configurer,
                appsync=appsync,
                error_responder=error_responder,
                fallback_request_id=fallback_request_id,
                surface=surface,
            )
        if self._tier == "p2":
            return self._serve_portable(
                request,
                ctx,
                tier=self._tier,
                context_configurer=context_configurer,
                appsync=appsync,
                error_responder=error_responder,
                fallback_request_id=fallback_request_id,
                surface=surface,
            )

        try:
            normalized = normalize_request(request)
        except Exception as exc:  # noqa: BLE001
            return respond_to_error(exc, request, fallback_request_id)

        match, allowed = self._router.match(
            normalized.method,
            normalized.path,
            surface=(surface or "http") if self._secure else "",
        )
        if match is None:
            if error_responder is not None:
                if allowed:
                    return respond_to_error(
                        AppError("app.method_not_allowed", "method not allowed"),
                        normalized,
                        fallback_request_id,
                    )
                return respond_to_error(
                    AppError("app.not_found", "not found"),
                    normalized,
                    fallback_request_id,
                )
            if allowed:
                return self._canonicalize_secure_error_response(
                    self._http_error_response(
                        "app.method_not_allowed",
                        "method not allowed",
                        headers={"allow": [self._router.format_allow_header(allowed)]},
                    )
                )
            return self._canonicalize_secure_error_response(self._http_error_response("app.not_found", "not found"))

        request_ctx = Context(
            request=normalized,
            params=match.params,
            clock=self._clock,
            id_generator=self._id_generator,
            ctx=ctx,
            trace_id=normalized.trace_id,
            tenant_binding_required=self._tenant_binding_required(),
            appsync=appsync,
        )
        if context_configurer is not None:
            context_configurer(request_ctx)

        try:
            if self._secure:
                self._secure_gate(
                    request_ctx,
                    posture=match.secure_posture,
                    scopes=match.secure_scopes,
                    posture_present=match.posture_present,
                )
            guard_resp = self._run_route_guard(match, request_ctx)
            if guard_resp is None:
                handler = self._apply_middlewares(match.handler)
                resp = _resolve(handler(request_ctx))
            else:
                resp = guard_resp
        except Exception as exc:  # noqa: BLE001
            return respond_to_error(exc, normalized, fallback_request_id)

        if resp is None:
            return respond_to_error(
                AppError("app.internal", "internal error"),
                normalized,
                fallback_request_id,
            )

        try:
            return normalize_response(resp)
        except Exception as exc:  # noqa: BLE001
            return respond_to_error(exc, normalized, fallback_request_id)

    def _policy_check(
        self,
        request_ctx: Context,
        request_id: str,
        *,
        tier: str,
        trace_id: str = "",
        error_responder: Callable[[Exception, Request, str], Response] | None = None,
    ) -> tuple[Response, str] | None:
        if tier != "p2" or self._policy_hook is None:
            return None

        try:
            decision = _resolve(self._policy_hook(request_ctx.policy_hook_view()))
        except Exception as exc:  # noqa: BLE001
            error_code = exc.code if isinstance(exc, (AppError, AppTheoryError)) else "app.internal"
            if error_responder is not None:
                return error_responder(exc, request_ctx.request, request_id), error_code
            return self._response_for_http_error_with_request_id_trace_id(exc, request_id, trace_id), error_code

        if decision is None or not str(getattr(decision, "code", "")).strip():
            return None

        code = str(decision.code).strip()
        message = str(getattr(decision, "message", "")).strip() or _default_policy_message(code)
        if error_responder is not None:
            return error_responder(AppError(code, message), request_ctx.request, request_id), code
        resp = self._http_error_response_with_request_id_trace_id(
            code,
            message,
            headers=decision.headers,
            request_id=request_id,
            trace_id=trace_id,
        )
        return resp, code

    def _auth_check(
        self,
        request_ctx: Context,
        *,
        auth_required: bool,
        request_id: str,
        trace: list[str],
        trace_id: str = "",
        error_responder: Callable[[Exception, Request, str], Response] | None = None,
    ) -> tuple[Response, str] | None:
        if not auth_required:
            return None

        trace.append("auth")
        if self._auth_hook is None and self._auth_principal_hook is None:
            if error_responder is not None:
                return (
                    error_responder(AppError("app.unauthorized", "unauthorized"), request_ctx.request, request_id),
                    "app.unauthorized",
                )
            resp = self._http_error_response_with_request_id_trace_id(
                "app.unauthorized",
                "unauthorized",
                request_id=request_id,
                trace_id=trace_id,
            )
            return resp, "app.unauthorized"

        try:
            principal = self._authenticate(request_ctx)
        except Exception as exc:  # noqa: BLE001
            error_code = exc.code if isinstance(exc, (AppError, AppTheoryError)) else "app.internal"
            if error_responder is not None:
                return error_responder(exc, request_ctx.request, request_id), error_code
            return self._response_for_http_error_with_request_id_trace_id(exc, request_id, trace_id), error_code

        if principal is None or not str(principal.identity or "").strip():
            if error_responder is not None:
                return (
                    error_responder(AppError("app.unauthorized", "unauthorized"), request_ctx.request, request_id),
                    "app.unauthorized",
                )
            resp = self._http_error_response_with_request_id_trace_id(
                "app.unauthorized",
                "unauthorized",
                request_id=request_id,
                trace_id=trace_id,
            )
            return resp, "app.unauthorized"

        request_ctx.auth_identity = str(principal.identity).strip()
        self._bind_verified_principal(request_ctx, principal.claims)
        return None

    def _authenticate(self, request_ctx: Context) -> AuthPrincipal | None:
        if self._auth_principal_hook is not None:
            resolved = _resolve(self._auth_principal_hook(request_ctx))
            if resolved is None:
                return None
            identity = str(getattr(resolved, "identity", "") or "").strip()
            if not identity:
                return None
            scopes_value = getattr(resolved, "scopes", None) or []
            claims_value = getattr(resolved, "claims", None) or {}
            return AuthPrincipal(
                identity=identity,
                scopes=[str(scope) for scope in list(scopes_value)],
                claims=dict(claims_value),
            )
        if self._auth_hook is None:
            return None
        identity = str(_resolve(self._auth_hook(request_ctx)) or "").strip()
        if not identity:
            return None
        return AuthPrincipal(identity=identity)

    def _tenant_binding_required(self) -> bool:
        return self._auth_principal_hook is not None or self._secure_principal_resolver is not None

    def _bind_verified_principal(self, request_ctx: Context, claims: dict[str, Any] | None) -> None:
        """Publish the verified principal's claims, then bind the configured tenant claim.

        Surfaces that bind identity (tenant, namespace) read the claim from here rather
        than from the request.
        """
        request_ctx.principal_claims = dict(claims or {})
        self._bind_verified_tenant(request_ctx, claims)

    def _bind_verified_tenant(self, request_ctx: Context, claims: dict[str, Any] | None) -> None:
        claim = self._tenant_claim
        if not claim:
            return
        value = dict(claims or {}).get(claim)
        if not isinstance(value, str):
            return
        text = value.strip()
        if not text:
            return
        request_ctx.tenant_id = text
        request_ctx.tenant_bound = True

    def _secure_gate(
        self,
        request_ctx: Context,
        *,
        posture: str,
        scopes: list[str] | None,
        posture_present: bool,
    ) -> None:
        if not posture_present:
            raise AppError("app.internal", "internal error")
        try:
            kind = AuthPostureKind(str(posture))
        except ValueError:
            raise AppError("app.internal", "internal error") from None
        if kind == AuthPostureKind.PUBLIC:
            return
        request_ctx.middleware_trace.append("auth")
        resolved = None
        if self._secure_principal_resolver is not None:
            resolved = _resolve(self._secure_principal_resolver(request_ctx))
        principal, invalid_kind = normalize_secure_principal(resolved)
        if invalid_kind:
            raise AppError("app.unauthorized", "unauthorized")
        if principal is None or not principal.identity:
            if kind == AuthPostureKind.OPTIONAL:
                return
            raise AppError("app.unauthorized", "unauthorized")
        request_ctx._secure_principal = clone_secure_principal(principal)
        request_ctx.auth_identity = principal.identity
        self._bind_verified_principal(request_ctx, principal.claims)
        required_scopes = list(scopes or [])
        if kind == AuthPostureKind.AUTHENTICATED and any(scope not in principal.scopes for scope in required_scopes):
            raise AppError("app.forbidden", "forbidden")
        if kind == AuthPostureKind.AUTHENTICATED_ANY_OF and not any(
            scope in principal.scopes for scope in required_scopes
        ):
            raise AppError("app.forbidden", "forbidden")
        if kind == AuthPostureKind.INTERNAL_ONLY and str(principal.kind) != PrincipalKind.INTERNAL.value:
            raise AppError("app.forbidden", "forbidden")

    def _serve_portable(  # noqa: C901
        self,
        request: Request,
        ctx: Any | None,
        *,
        tier: str,
        context_configurer: Callable[[Context], None] | None = None,
        appsync: AppSyncContext | None = None,
        error_responder: Callable[[Exception, Request, str], Response] | None = None,
        fallback_request_id: str = "",
        surface: str = "",
    ) -> Response:
        def respond_to_error(
            exc: Exception,
            error_request: Request,
            request_id: str,
            trace_id: str = "",
        ) -> Response:
            if error_responder is not None:
                return self._canonicalize_secure_error_response(error_responder(exc, error_request, request_id))
            resolved_trace_id = str(trace_id or "").strip() or str(getattr(error_request, "trace_id", "") or "")
            return self._canonicalize_secure_error_response(
                self._response_for_http_error_with_request_id_trace_id(exc, request_id, resolved_trace_id)
            )

        started_at = self._clock.now()
        pre_headers = canonicalize_headers(request.headers)
        pre_query = clone_query(request.query)
        trace_id = extract_trace_id_from_headers(pre_headers)

        method = str(request.method or "").strip().upper()
        path = str(request.path or "").strip() or "/"
        route = _UNMATCHED_ROUTE_TEMPLATE

        # The client x-request-id is honored as the request ID only when it is
        # well-formed and the app is in the default source mode. A malformed
        # value is ignored as if the header were absent, so it can never reach
        # the response header, the error envelope, the handler context, or the
        # logs.
        client_request_id = well_formed_client_request_id(_first_header_value(pre_headers, "x-request-id"))
        request_id = ""
        if self._request_id_source != REQUEST_ID_SOURCE_SERVER:
            request_id = client_request_id
        request_id = request_id or str(fallback_request_id or "").strip() or self._id_generator.new_id()
        origin = _first_header_value(pre_headers, "origin")
        tenant_id = _extract_tenant_id(pre_headers, pre_query)
        remaining_ms = _remaining_ms(ctx)

        trace = ["request_id", "recovery", "logging"]
        if origin:
            trace.append("cors")

        def finish(resp: Response, error_code: str = "") -> Response:
            out = _finalize_p1_response(resp, request_id, origin, self._cors)
            if tier == "p2":
                self._record_observability(
                    method,
                    path,
                    route,
                    request_id,
                    tenant_id,
                    trace_id,
                    out.status,
                    error_code,
                    _duration_ms(started_at, self._clock.now()),
                )
            return out

        if _is_cors_preflight(request.method, pre_headers):
            # The preflight answer is the stage's declared method set. It is
            # cache-safe -- independent of Access-Control-Request-Method -- so
            # vary: origin alone is sufficient and the requested method is never
            # echoed. A stage that declares no method answers no method.
            allow_methods = _cors_allow_methods_value(self._cors)
            resp = Response(
                status=204,
                headers=({"access-control-allow-methods": [allow_methods]} if allow_methods else {}),
                cookies=[],
                body=b"",
                is_base64=False,
            )
            return finish(normalize_response(resp))

        try:
            normalized = normalize_request_with_max_bytes(request, self._limits.max_request_bytes)
        except Exception as exc:  # noqa: BLE001
            error_code = exc.code if isinstance(exc, (AppError, AppTheoryError)) else "app.internal"
            return finish(respond_to_error(exc, request, request_id, trace_id), error_code)

        method = normalized.method
        path = normalized.path
        trace_id = normalized.trace_id
        tenant_id = _extract_tenant_id(normalized.headers, normalized.query)

        if self._limits.max_request_bytes > 0 and len(normalized.body) > self._limits.max_request_bytes:
            if error_responder is not None:
                return finish(
                    respond_to_error(
                        AppError("app.too_large", "request too large"),
                        normalized,
                        request_id,
                        trace_id,
                    ),
                    "app.too_large",
                )
            return finish(
                self._http_error_response_with_request_id_trace_id(
                    "app.too_large",
                    "request too large",
                    request_id=request_id,
                    trace_id=trace_id,
                ),
                "app.too_large",
            )

        match, allowed = self._router.match(
            normalized.method,
            normalized.path,
            surface=(surface or "http") if self._secure else "",
        )
        if match is None:
            if error_responder is not None:
                if allowed:
                    return finish(
                        respond_to_error(
                            AppError("app.method_not_allowed", "method not allowed"),
                            normalized,
                            request_id,
                            trace_id,
                        ),
                        "app.method_not_allowed",
                    )
                return finish(
                    respond_to_error(AppError("app.not_found", "not found"), normalized, request_id, trace_id),
                    "app.not_found",
                )
            if allowed:
                return finish(
                    self._canonicalize_secure_error_response(
                        self._http_error_response_with_request_id_trace_id(
                            "app.method_not_allowed",
                            "method not allowed",
                            headers={"allow": [self._router.format_allow_header(allowed)]},
                            request_id=request_id,
                            trace_id=trace_id,
                        )
                    ),
                    "app.method_not_allowed",
                )
            return finish(
                self._canonicalize_secure_error_response(
                    self._http_error_response_with_request_id_trace_id(
                        "app.not_found",
                        "not found",
                        request_id=request_id,
                        trace_id=trace_id,
                    )
                ),
                "app.not_found",
            )

        route = match.pattern

        request_ctx = Context(
            request=normalized,
            params=match.params,
            clock=self._clock,
            id_generator=self._id_generator,
            ctx=ctx,
            request_id=request_id,
            trace_id=trace_id,
            tenant_id=tenant_id,
            requested_tenant_id=tenant_id,
            auth_identity="",
            client_request_id=client_request_id,
            remaining_ms=remaining_ms,
            middleware_trace=trace,
            tenant_binding_required=self._tenant_binding_required(),
            appsync=appsync,
        )
        if context_configurer is not None:
            context_configurer(request_ctx)

        policy_outcome = self._policy_check(
            request_ctx,
            request_id,
            tier=tier,
            trace_id=trace_id,
            error_responder=error_responder,
        )
        if policy_outcome is not None:
            resp, error_code = policy_outcome
            return finish(resp, error_code)

        if self._secure:
            try:
                self._secure_gate(
                    request_ctx,
                    posture=match.secure_posture,
                    scopes=match.secure_scopes,
                    posture_present=match.posture_present,
                )
            except Exception as exc:  # noqa: BLE001
                error_code = exc.code if isinstance(exc, (AppError, AppTheoryError)) else "app.internal"
                return finish(respond_to_error(exc, normalized, request_id, trace_id), error_code)
        else:
            auth_outcome = self._auth_check(
                request_ctx,
                auth_required=match.auth_required,
                request_id=request_id,
                trace=trace,
                trace_id=trace_id,
                error_responder=error_responder,
            )
            if auth_outcome is not None:
                resp, error_code = auth_outcome
                return finish(resp, error_code)

        # Authentication rebinds the tenant to the verified claim. Log the tenant
        # the request was actually authorized under, not the caller-supplied value.
        tenant_id = request_ctx.tenant_id

        try:
            guard_resp = self._run_route_guard(match, request_ctx)
            if guard_resp is not None:
                guard_resp = normalize_response(guard_resp)
        except Exception as exc:  # noqa: BLE001
            error_code = exc.code if isinstance(exc, (AppError, AppTheoryError)) else "app.internal"
            return finish(respond_to_error(exc, normalized, request_id, trace_id), error_code)
        if guard_resp is not None:
            return finish(guard_resp, "")

        trace.append("handler")

        handler = self._apply_middlewares(match.handler)
        try:
            resp = _resolve(handler(request_ctx))
        except Exception as exc:  # noqa: BLE001
            error_code = exc.code if isinstance(exc, (AppError, AppTheoryError)) else "app.internal"
            return finish(respond_to_error(exc, normalized, request_id, trace_id), error_code)

        if resp is None:
            return finish(
                respond_to_error(AppError("app.internal", "internal error"), normalized, request_id, trace_id),
                "app.internal",
            )

        try:
            resp = normalize_response(resp)
        except Exception as exc:  # noqa: BLE001
            error_code = exc.code if isinstance(exc, (AppError, AppTheoryError)) else "app.internal"
            return finish(respond_to_error(exc, normalized, request_id, trace_id), error_code)

        if self._limits.max_response_bytes > 0 and len(resp.body) > self._limits.max_response_bytes:
            if error_responder is not None:
                return finish(
                    respond_to_error(
                        AppError("app.too_large", "response too large"),
                        normalized,
                        request_id,
                        trace_id,
                    ),
                    "app.too_large",
                )
            return finish(
                self._http_error_response_with_request_id_trace_id(
                    "app.too_large",
                    "response too large",
                    request_id=request_id,
                    trace_id=trace_id,
                ),
                "app.too_large",
            )

        if self._limits.max_response_bytes > 0 and resp.body_stream is not None:
            resp.body_stream = _limit_response_stream(
                resp.body_stream,
                len(resp.body),
                self._limits.max_response_bytes,
            )

        return finish(resp)

    def record_refusal(self, operation: str, reason: str) -> None:
        """Record one structured refusal outcome.

        The operation that refused and the low-cardinality reason code together
        answer "which operation refused, and why" for the failure mode where an
        operation is refused before it does any work -- a producer refused for
        writing outside its type prefix or into an unknown namespace, a consumer
        refused for a stale sequence. Such refusals are correct behavior, so they
        are not errors and do not belong in the error envelope, but a spike in
        them is an incident. Recording them as one bounded metric is what lets a
        deployment alarm on the refusal rate without alarming on ordinary 4xx
        traffic; the CDK ``AppTheoryRefusalAlarm`` construct alarms on it.

        The signature deliberately accepts no tenant, request, record, or
        resource identifier: a refusal metric dimensions only on the operation
        and the reason, so an application cannot mint unbounded CloudWatch metric
        series (and billing) from per-tenant or per-id labels. Both labels are
        bounded here as well: an empty label becomes ``unspecified``, and a label
        longer than 64 characters or carrying a character outside
        ``[a-z0-9_.:-]`` becomes ``invalid`` rather than being emitted verbatim.
        Bounding a label never hides a refusal from an alarm, because ``invalid``
        is itself an alarmable dimension value.

        Recording is a no-op when no metric hook is configured, which is the same
        posture as the framework's other observability records: the P2 default
        wires the hook to the EMF sink, and a lower tier records nothing.
        """
        metric = self._observability.metric
        if metric is None:
            return
        metric(
            MetricRecord(
                name=REFUSAL_METRIC_NAME,
                value=1,
                duration_ms=0,
                tags={
                    "operation": bounded_refusal_label(operation),
                    "reason": bounded_refusal_label(reason),
                },
            )
        )

    def _record_observability(
        self,
        method: str,
        path: str,
        route: str,
        request_id: str,
        tenant_id: str,
        trace_id: str,
        status: int,
        error_code: str,
        duration_ms: int,
    ) -> None:
        observed_duration_ms = max(0, int(duration_ms))

        level = "info"
        if status >= 500:
            level = "error"
        elif status >= 400:
            level = "warn"

        if self._observability.log is not None:
            self._observability.log(
                LogRecord(
                    level=level,
                    event="request.completed",
                    request_id=request_id,
                    tenant_id=tenant_id,
                    method=method,
                    path=path,
                    status=int(status),
                    error_code=error_code,
                    duration_ms=observed_duration_ms,
                    trace_id=str(trace_id or "").strip(),
                )
            )

        if self._observability.metric is not None:
            self._observability.metric(
                MetricRecord(
                    name="apptheory.request",
                    value=1,
                    duration_ms=observed_duration_ms,
                    tags={
                        "method": method,
                        "path": path,
                        # route and status_class are the bounded metric
                        # dimensions: the concrete path and raw status stay on the
                        # log and span records, while a first-party metric sink
                        # dimensions only on these finite values so
                        # attacker-selected paths (or tenant hints) cannot mint
                        # unbounded CloudWatch metric series.
                        "route": _route_template_or_unmatched(route),
                        "status": str(int(status)),
                        "status_class": _status_class(status),
                        "error_code": error_code,
                        "tenant_id": tenant_id,
                    },
                )
            )

        if self._observability.span is not None:
            attrs = {
                "http.method": method,
                "http.route": path,
                "http.status_code": str(int(status)),
                "request.id": request_id,
                "tenant.id": tenant_id,
                "error.code": error_code,
            }
            resolved_trace_id = str(trace_id or "").strip()
            if resolved_trace_id:
                attrs["trace.id"] = resolved_trace_id
            self._observability.span(
                SpanRecord(
                    name=f"http {method} {path}",
                    attributes=attrs,
                )
            )

    def _record_adapter_decode_error(
        self, method: str, path: str, exc: Exception, status: int, started_at: dt.datetime
    ) -> None:
        """Route an adapter-level request decode failure through observability.

        The portable path records observability only after a request decodes
        successfully, so a decode failure (for example an invalid query string
        in an HTTP API v2 or Function URL event) previously produced an error
        response with no Log/Metric/Span record. The hook fires for the same P2
        tier that the portable path observes, using the error's code, the
        response status, and the real duration measured from the adapter entry
        timestamp.
        """
        if self._tier != "p2":
            return
        error_code = exc.code if isinstance(exc, (AppError, AppTheoryError)) else "app.internal"
        self._record_observability(
            method,
            path,
            _UNMATCHED_ROUTE_TEMPLATE,
            "",
            "",
            "",
            status,
            error_code,
            _duration_ms(started_at, self._clock.now()),
        )

    def serve_apigw_v2(self, event: dict[str, Any], ctx: Any | None = None) -> dict[str, Any]:
        """Serve an API Gateway HTTP API v2 event."""
        started_at = self._clock.now()
        try:
            request = request_from_apigw_v2(event)
        except Exception as exc:  # noqa: BLE001
            resp = self._response_for_http_error(exc)
            request_context_http = ((event or {}).get("requestContext") or {}).get("http") or {}
            self._record_adapter_decode_error(
                str(request_context_http.get("method") or ""),
                str(request_context_http.get("path") or "/"),
                exc,
                resp.status,
                started_at,
            )
            return apigw_v2_response_from_response(resp)

        resp = self.serve(request, ctx)
        return apigw_v2_response_from_response(resp)

    def serve_lambda_function_url(self, event: dict[str, Any], ctx: Any | None = None) -> dict[str, Any]:
        """Serve a Lambda Function URL event."""
        started_at = self._clock.now()
        try:
            request = request_from_lambda_function_url(event)
        except Exception as exc:  # noqa: BLE001
            resp = self._response_for_http_error(exc)
            request_context_http = ((event or {}).get("requestContext") or {}).get("http") or {}
            self._record_adapter_decode_error(
                str(request_context_http.get("method") or ""),
                str(request_context_http.get("path") or "/"),
                exc,
                resp.status,
                started_at,
            )
            return lambda_function_url_response_from_response(resp)

        resp = self.serve(request, ctx)
        return lambda_function_url_response_from_response(resp)

    def serve_apigw_proxy(self, event: dict[str, Any], ctx: Any | None = None) -> dict[str, Any]:
        """Serve an API Gateway REST proxy event."""
        try:
            request = request_from_apigw_proxy(event)
        except Exception as exc:  # noqa: BLE001
            return apigw_proxy_response_from_response(self._response_for_http_error(exc))

        resp = self.serve(request, ctx)
        return apigw_proxy_response_from_response(resp)

    def serve_alb(self, event: dict[str, Any], ctx: Any | None = None) -> dict[str, Any]:
        """Serve an ALB target group event."""
        try:
            request = request_from_alb_target_group(event)
        except Exception as exc:  # noqa: BLE001
            return alb_target_group_response_from_response(self._response_for_http_error(exc))

        resp = self.serve(request, ctx)
        return alb_target_group_response_from_response(resp)

    def serve_appsync(self, event: AppSyncResolverEvent, ctx: Any | None = None) -> Any:
        """Serve an AppSync direct Lambda resolver event."""
        started_at = self._clock.now()
        fallback_request_id = _appsync_request_id_from_ctx(ctx)
        request_metadata = _appsync_request_from_event(event)
        try:
            request = _request_from_appsync_event(event)
        except Exception as exc:  # noqa: BLE001
            resp = _appsync_error_response(exc, request_metadata, fallback_request_id)
            if isinstance(event, dict):
                event_info = (event or {}).get("info") or {}
            else:
                event_info = getattr(event, "info", None) or {}
            parent_type = str(event_info.get("parentTypeName") or "") if isinstance(event_info, dict) else ""
            field_name = str(event_info.get("fieldName") or "") if isinstance(event_info, dict) else ""
            self._record_adapter_decode_error(
                parent_type,
                f"/{field_name}" if field_name else "/",
                exc,
                resp.status,
                started_at,
            )
            return _appsync_payload_from_response(resp)

        resp: Response | None = None
        try:
            resp = self._serve(
                request,
                ctx,
                lambda request_ctx: _apply_appsync_context_values(request_ctx, event),
                _appsync_context_from_event(event),
                lambda exc, error_request, request_id: _appsync_error_response(exc, error_request, request_id),
                fallback_request_id,
                "appsync",
            )
            return _appsync_payload_from_response(resp)
        except Exception as exc:  # noqa: BLE001
            return _appsync_payload_from_response(
                _appsync_error_response(
                    exc,
                    request_metadata,
                    _appsync_request_id_from_response(resp, fallback_request_id),
                )
            )

    def serve_websocket(self, event: dict[str, Any], ctx: Any | None = None) -> dict[str, Any]:
        """Serve an API Gateway WebSocket event."""
        started_at = self._clock.now()
        try:
            request = _request_from_websocket_event(event)
        except Exception as exc:  # noqa: BLE001
            resp = response_for_error(exc)
            # The decode-observability method dimension is the WebSocket route
            # key (matching TS and Go): the route key identifies the failing
            # surface, while the HTTP method of a WebSocket handshake is always
            # GET and carries no information.
            if isinstance(event, dict):
                request_context = (event or {}).get("requestContext") or {}
                event_path = (event or {}).get("path") or "/"
            else:
                request_context = getattr(event, "requestContext", None) or {}
                event_path = getattr(event, "path", "") or "/"
            if not isinstance(request_context, dict):
                request_context = {}
            self._record_adapter_decode_error(
                str(request_context.get("routeKey") or ""),
                str(event_path),
                exc,
                resp.status,
                started_at,
            )
            return apigw_proxy_response_from_response(resp)

        try:
            normalized = normalize_request(request)
        except Exception as exc:  # noqa: BLE001
            return apigw_proxy_response_from_response(response_for_error(exc))

        request_context = event.get("requestContext") or {}
        if not isinstance(request_context, dict):
            request_context = {}

        route_key = str(request_context.get("routeKey") or "").strip()
        registered = self._ws_routes.get(route_key)
        if registered is None:
            return apigw_proxy_response_from_response(error_response("app.not_found", "not found"))
        handler = registered.handler if isinstance(registered, _SecureWebSocketRoute) else registered

        request_id = str(request_context.get("requestId") or "").strip()
        if not request_id:
            request_id = self._id_generator.new_id()

        tenant_id = _extract_tenant_id(normalized.headers, normalized.query)
        remaining_ms = _remaining_ms(ctx)

        domain_name = str(request_context.get("domainName") or "").strip()
        stage = str(request_context.get("stage") or "").strip()
        management_endpoint = _websocket_management_endpoint(domain_name, stage, str(event.get("path") or ""))

        ws_ctx = WebSocketContext(
            clock=self._clock,
            id_generator=self._id_generator,
            ctx=ctx,
            request_id=request_id,
            remaining_ms=remaining_ms,
            connection_id=str(request_context.get("connectionId") or "").strip(),
            route_key=route_key,
            domain_name=domain_name,
            stage=stage,
            event_type=str(request_context.get("eventType") or "").strip(),
            management_endpoint=management_endpoint,
            body=normalized.body,
            client_factory=self._websocket_client_factory,
        )

        request_ctx = Context(
            request=normalized,
            params={},
            clock=self._clock,
            id_generator=self._id_generator,
            ctx=ctx,
            request_id=request_id,
            trace_id=normalized.trace_id,
            tenant_id=tenant_id,
            auth_identity="",
            remaining_ms=remaining_ms,
            middleware_trace=[],
            tenant_binding_required=self._tenant_binding_required(),
            websocket=ws_ctx,
        )

        try:
            if self._secure:
                secure_route = registered if isinstance(registered, _SecureWebSocketRoute) else None
                self._secure_gate(
                    request_ctx,
                    posture=secure_route.posture if secure_route is not None else "",
                    scopes=secure_route.scopes if secure_route is not None else [],
                    posture_present=bool(secure_route and secure_route.posture_present),
                )
            handler = self._apply_middlewares(handler)
            resp = _resolve(handler(request_ctx))
        except Exception as exc:  # noqa: BLE001
            if not self._secure or self._tier == "p0":
                return apigw_proxy_response_from_response(response_for_error(exc))
            return apigw_proxy_response_from_response(
                response_for_error_with_request_id_and_format(self._http_error_format, exc, request_id)
            )

        # A dual-body response (non-empty buffered body + body_stream) is
        # divergent across adapters, so the normalizer fails closed on the
        # ambiguous shape. Route that failure through the same error handling
        # as a raised handler error so the WS serve path never lets the
        # ValueError escape (aligned with Go and TS).
        try:
            return apigw_proxy_response_from_response(normalize_response(resp))
        except Exception as exc:  # noqa: BLE001
            if not self._secure or self._tier == "p0":
                return apigw_proxy_response_from_response(response_for_error(exc))
            return apigw_proxy_response_from_response(
                response_for_error_with_request_id_and_format(self._http_error_format, exc, request_id)
            )

    def _event_context(self, ctx: Any | None) -> EventContext:
        request_id = ""
        if ctx is not None:
            request_id = str(getattr(ctx, "aws_request_id", "") or getattr(ctx, "awsRequestId", "") or "").strip()
        if not request_id:
            request_id = self._id_generator.new_id()
        return EventContext(
            clock=self._clock,
            id_generator=self._id_generator,
            ctx=ctx,
            request_id=request_id,
            remaining_ms=_remaining_ms(ctx),
        )

    def _sqs_handler_for_event(self, event: dict[str, Any]) -> SQSHandler | None:
        records = event.get("Records") or []
        if not isinstance(records, list) or not records:
            return None
        first = records[0] if isinstance(records[0], dict) else {}
        queue_name = _sqs_queue_name_from_arn(str(first.get("eventSourceARN") or ""))
        if not queue_name:
            return None
        for name, handler in self._sqs_routes:
            if name == queue_name:
                return handler
        return None

    def serve_sqs(self, event: dict[str, Any], ctx: Any | None = None) -> dict[str, Any]:
        """Serve an SQS event with partial-batch failure output."""
        records = event.get("Records") or []
        if not isinstance(records, list):
            records = []

        handler = self._sqs_handler_for_event(event)
        if handler is None:
            failures = []
            for record in records:
                if not isinstance(record, dict):
                    continue
                msg_id = str(record.get("messageId") or "").strip()
                if msg_id:
                    failures.append({"itemIdentifier": msg_id})
            return {"batchItemFailures": failures}

        evt_ctx = self._event_context(ctx)
        wrapped = self._apply_event_middlewares(handler)
        failures = []
        for record in records:
            if not isinstance(record, dict):
                continue
            try:
                _resolve(wrapped(evt_ctx, record))
            except Exception:  # noqa: BLE001
                msg_id = str(record.get("messageId") or "").strip()
                if msg_id:
                    failures.append({"itemIdentifier": msg_id})

        return {"batchItemFailures": failures}

    def _eventbridge_handler_for_event(self, event: dict[str, Any]) -> EventBridgeHandler | None:
        source = str(event.get("source") or "").strip()
        detail_type = str(event.get("detail-type") or event.get("detailType") or "").strip()
        resources = event.get("resources") or []

        for selector, handler in self._eventbridge_routes:
            if selector.rule_name:
                if isinstance(resources, list):
                    for resource in resources:
                        if _eventbridge_rule_name_from_arn(str(resource or "")) == selector.rule_name:
                            return handler
                continue

            if selector.source and selector.source != source:
                continue
            if selector.detail_type and selector.detail_type != detail_type:
                continue
            return handler

        return None

    def serve_eventbridge(self, event: dict[str, Any], ctx: Any | None = None) -> Any:
        """Serve an EventBridge event through registered selectors."""
        handler = self._eventbridge_handler_for_event(event)
        if handler is None:
            return None
        evt_ctx = self._event_context(ctx)
        observation = _eventbridge_observation(evt_ctx, event)
        wrapped = self._apply_event_middlewares(handler)
        try:
            output = _resolve(wrapped(evt_ctx, event))
        except Exception as exc:  # noqa: BLE001
            _record_event_observability(self._observability, observation, "error", "app.internal")
            raise _sanitize_event_workload_error(exc) from None
        _record_event_observability(self._observability, observation, "success", "")
        return output

    def _dynamodb_handler_for_event(self, event: dict[str, Any]) -> DynamoDBStreamHandler | None:
        records = event.get("Records") or []
        if not isinstance(records, list) or not records:
            return None
        first = records[0] if isinstance(records[0], dict) else {}
        table_name = _dynamodb_table_name_from_stream_arn(str(first.get("eventSourceARN") or ""))
        if not table_name:
            return None
        for name, handler in self._dynamodb_routes:
            if name == table_name:
                return handler
        return None

    def serve_dynamodb_stream(self, event: dict[str, Any], ctx: Any | None = None) -> dict[str, Any]:
        """Serve a DynamoDB Streams event with partial-batch failure output."""
        records = event.get("Records") or []
        if not isinstance(records, list):
            records = []

        handler = self._dynamodb_handler_for_event(event)
        evt_ctx = self._event_context(ctx)
        wrapped = self._apply_event_middlewares(handler) if handler is not None else None
        failures = []
        for record in records:
            if not isinstance(record, dict):
                continue
            record_error: Exception | None = None
            try:
                if handler is None or wrapped is None:
                    raise _event_workload_failed_error()
                _resolve(wrapped(evt_ctx, record))
            except Exception as exc:  # noqa: BLE001
                record_error = exc

            observation = _dynamodb_stream_observation(evt_ctx, record)
            if record_error is not None:
                sequence_number = _dynamodb_stream_sequence_number(record)
                if sequence_number:
                    failures.append({"itemIdentifier": sequence_number})
                _record_event_observability(self._observability, observation, "error", "app.internal")
                continue
            _record_event_observability(self._observability, observation, "success", "")

        return {"batchItemFailures": failures}

    def _kinesis_handler_for_event(self, event: dict[str, Any]) -> KinesisHandler | None:
        records = event.get("Records") or []
        if not isinstance(records, list) or not records:
            return None
        first = records[0] if isinstance(records[0], dict) else {}
        stream_name = _kinesis_stream_name_from_arn(str(first.get("eventSourceARN") or ""))
        if not stream_name:
            return None
        for name, handler in self._kinesis_routes:
            if name == stream_name:
                return handler
        return None

    def serve_kinesis(self, event: dict[str, Any], ctx: Any | None = None) -> dict[str, Any]:
        """Serve a Kinesis event with partial-batch failure output."""
        records = event.get("Records") or []
        if not isinstance(records, list):
            records = []

        handler = self._kinesis_handler_for_event(event)
        if handler is None:
            failures = []
            for record in records:
                if not isinstance(record, dict):
                    continue
                sequence_number = _kinesis_sequence_number(record)
                if sequence_number:
                    failures.append({"itemIdentifier": sequence_number})
            return {"batchItemFailures": failures}

        evt_ctx = self._event_context(ctx)
        wrapped = self._apply_event_middlewares(handler)
        failures = []
        for record in records:
            if not isinstance(record, dict):
                continue
            try:
                _resolve(wrapped(evt_ctx, record))
            except Exception:  # noqa: BLE001
                sequence_number = _kinesis_sequence_number(record)
                if sequence_number:
                    failures.append({"itemIdentifier": sequence_number})

        return {"batchItemFailures": failures}

    def _sns_handler_for_event(self, event: dict[str, Any]) -> SNSHandler | None:
        records = event.get("Records") or []
        if not isinstance(records, list) or not records:
            return None
        first = records[0] if isinstance(records[0], dict) else {}
        sns: dict[str, Any] = cast(dict[str, Any], first.get("Sns")) if isinstance(first.get("Sns"), dict) else {}
        topic_name = _sns_topic_name_from_arn(str(sns.get("TopicArn") or ""))
        if not topic_name:
            return None
        for name, handler in self._sns_routes:
            if name == topic_name:
                return handler
        return None

    def serve_sns(self, event: dict[str, Any], ctx: Any | None = None) -> Any:
        """Serve an SNS event through the registered topic handler."""
        records = event.get("Records") or []
        if not isinstance(records, list):
            records = []

        handler = self._sns_handler_for_event(event)
        if handler is None:
            raise RuntimeError("apptheory: unrecognized sns topic")

        evt_ctx = self._event_context(ctx)
        wrapped = self._apply_event_middlewares(handler)
        outputs: list[Any] = []
        for record in records:
            if not isinstance(record, dict):
                continue
            try:
                outputs.append(_resolve(wrapped(evt_ctx, record)))
            except Exception as exc:  # noqa: BLE001
                # A panicking / raising user callback must not take down the
                # SNS adapter path with an arbitrary error; map it to the
                # established event-workload failure shape (same as the
                # EventBridge adapter).
                raise _sanitize_event_workload_error(exc) from None

        return outputs

    def handle_lambda(self, event: Any, ctx: Any | None = None) -> Any:
        """Detect and dispatch a supported Lambda event shape through one entrypoint."""
        if not isinstance(event, dict):
            raise RuntimeError("apptheory: unknown event type")

        records = event.get("Records") or []
        if isinstance(records, list) and records:
            first = records[0] if isinstance(records[0], dict) else {}
            source = str(first.get("eventSource") or first.get("EventSource") or "").strip()
            if source == "aws:sqs":
                return self.serve_sqs(event, ctx=ctx)
            if source == "aws:dynamodb":
                return self.serve_dynamodb_stream(event, ctx=ctx)
            if source == "aws:kinesis":
                return self.serve_kinesis(event, ctx=ctx)
            if source == "aws:sns":
                return self.serve_sns(event, ctx=ctx)

        if "detail-type" in event or "detailType" in event:
            return self.serve_eventbridge(event, ctx=ctx)
        if _is_appsync_event(event):
            return self.serve_appsync(cast(AppSyncResolverEvent, event), ctx=ctx)

        if "requestContext" in event:
            request_context = event.get("requestContext") or {}
            if isinstance(request_context, dict) and request_context.get("connectionId") and self._websocket_enabled:
                return self.serve_websocket(event, ctx=ctx)
            if isinstance(request_context, dict) and "http" in request_context:
                if "routeKey" in event and not _is_lambda_function_url_domain(request_context.get("domainName")):
                    return self.serve_apigw_v2(event, ctx=ctx)
                return self.serve_lambda_function_url(event, ctx=ctx)
            if (
                isinstance(request_context, dict)
                and isinstance(request_context.get("elb"), dict)
                and str((request_context.get("elb") or {}).get("targetGroupArn") or "").strip()
            ):
                return self.serve_alb(event, ctx=ctx)
            if "httpMethod" in event:
                return self.serve_apigw_proxy(event, ctx=ctx)

        raise RuntimeError("apptheory: unknown event type")

    def is_lambda(self) -> bool:
        """Return whether standard AWS Lambda environment markers are present."""
        return any(
            os.getenv(name)
            for name in (
                "AWS_LAMBDA_FUNCTION_NAME",
                "AWS_LAMBDA_RUNTIME_API",
                "LAMBDA_TASK_ROOT",
                "AWS_EXECUTION_ENV",
            )
        )


class SecureApp:
    """Closed-by-default AppTheory HTTP, AppSync, and WebSocket facade."""

    def __init__(
        self,
        *,
        clock: Clock | None = None,
        id_generator: IdGenerator | None = None,
        tier: str = "p2",
        http_error_format: str = HTTP_ERROR_FORMAT_NESTED,
        request_id_source: str = REQUEST_ID_SOURCE_DEFAULT,
        limits: Limits | None = None,
        cors: CORSConfig | None = None,
        principal_resolver: SecurePrincipalResolver | None = None,
        tenant_claim: str = "",
        observability: ObservabilityHooks | None = None,
        policy_hook: PolicyHook | None = None,
        websocket_support: bool = False,
        websocket_client_factory: WebSocketClientFactory | None = None,
    ) -> None:
        tier_value = str(tier or "").strip().lower()
        if tier_value not in {"p0", "p1", "p2"}:
            raise ValueError("apptheory: invalid secure configuration")
        if principal_resolver is not None and not callable(principal_resolver):
            raise ValueError("apptheory: invalid secure configuration")
        if websocket_client_factory is not None and not callable(websocket_client_factory):
            raise ValueError("apptheory: invalid secure configuration")
        self.__core = App(
            clock=clock,
            id_generator=id_generator,
            tier=tier_value,
            http_error_format=http_error_format,
            request_id_source=request_id_source,
            limits=limits,
            cors=cors,
            observability=observability,
            policy_hook=policy_hook,
            websocket_client_factory=websocket_client_factory,
        )
        self.__core._secure = True
        self.__core._secure_principal_resolver = principal_resolver
        self.__core._tenant_claim = str(tenant_claim or "").strip()
        self.__core._secure_routes = []
        self.__core._websocket_enabled = bool(websocket_support)

    def record_refusal(self, operation: str, reason: str) -> None:
        """Record one structured refusal outcome through this app's hooks.

        The secure facade exposes the recorder so a closed-by-default application
        does not have to leave the secure surface to record a refusal: it
        delegates to the core app, so the secure path and the core path cannot
        disagree about the record or its bounded labels.
        """
        self.__core.record_refusal(operation, reason)

    def handle(
        self,
        method: str,
        pattern: str,
        handler: Handler,
        posture: AuthPosture,
        *,
        guard: RouteGuard | None = None,
    ) -> SecureApp:
        self.__core._register_secure_route(method, pattern, handler, posture, surface="http", guard=guard)
        return self

    def get(
        self,
        pattern: str,
        handler: Handler,
        posture: AuthPosture,
        *,
        guard: RouteGuard | None = None,
    ) -> SecureApp:
        return self.handle("GET", pattern, handler, posture, guard=guard)

    def post(
        self,
        pattern: str,
        handler: Handler,
        posture: AuthPosture,
        *,
        guard: RouteGuard | None = None,
    ) -> SecureApp:
        return self.handle("POST", pattern, handler, posture, guard=guard)

    def put(
        self,
        pattern: str,
        handler: Handler,
        posture: AuthPosture,
        *,
        guard: RouteGuard | None = None,
    ) -> SecureApp:
        return self.handle("PUT", pattern, handler, posture, guard=guard)

    def patch(
        self,
        pattern: str,
        handler: Handler,
        posture: AuthPosture,
        *,
        guard: RouteGuard | None = None,
    ) -> SecureApp:
        return self.handle("PATCH", pattern, handler, posture, guard=guard)

    def options(
        self,
        pattern: str,
        handler: Handler,
        posture: AuthPosture,
        *,
        guard: RouteGuard | None = None,
    ) -> SecureApp:
        return self.handle("OPTIONS", pattern, handler, posture, guard=guard)

    def delete(
        self,
        pattern: str,
        handler: Handler,
        posture: AuthPosture,
        *,
        guard: RouteGuard | None = None,
    ) -> SecureApp:
        return self.handle("DELETE", pattern, handler, posture, guard=guard)

    def appsync_field(
        self,
        parent_type_name: str,
        field_name: str,
        handler: Handler,
        posture: AuthPosture,
    ) -> SecureApp:
        self.__core._register_secure_appsync(parent_type_name, field_name, handler, posture)
        return self

    def websocket(self, route_key: str, handler: WebSocketHandler, posture: AuthPosture) -> SecureApp:
        self.__core._register_secure_websocket(route_key, handler, posture)
        return self

    def routes(self) -> list[SecureRoute]:
        return [
            SecureRoute(
                surface=route.surface,
                method=route.method,
                path=route.path,
                posture=route.posture,
                scopes=list(route.scopes),
                appsync_parent_type=route.appsync_parent_type,
                appsync_field=route.appsync_field,
                websocket_route_key=route.websocket_route_key,
            )
            for route in self.__core._secure_routes
        ]

    def generate_openapi(self, spec: SecureOpenAPISpec | Mapping[str, Any]) -> dict[str, Any]:
        return generate_secure_openapi(self.routes(), spec)

    def generate_openapi_json(self, spec: SecureOpenAPISpec | Mapping[str, Any]) -> str:
        return generate_secure_openapi_json(self.routes(), spec)

    def use(self, middleware: Middleware) -> SecureApp:
        self.__core.use(middleware)
        return self

    def use_events(self, middleware: EventMiddleware) -> SecureApp:
        self.__core.use_events(middleware)
        return self

    def sqs(self, queue_name: str, handler: SQSHandler) -> SecureApp:
        self.__core.sqs(queue_name, handler)
        return self

    def sns(self, topic_name: str, handler: SNSHandler) -> SecureApp:
        self.__core.sns(topic_name, handler)
        return self

    def kinesis(self, stream_name: str, handler: KinesisHandler) -> SecureApp:
        self.__core.kinesis(stream_name, handler)
        return self

    def event_bridge(self, selector: EventBridgeSelector, handler: EventBridgeHandler) -> SecureApp:
        self.__core.event_bridge(selector, handler)
        return self

    def dynamodb(self, table_name: str, handler: DynamoDBStreamHandler) -> SecureApp:
        self.__core.dynamodb(table_name, handler)
        return self

    def serve(self, request: Request, ctx: Any | None = None) -> Response:
        return self.__core.serve(request, ctx)

    def serve_alb(self, event: dict[str, Any], ctx: Any | None = None) -> dict[str, Any]:
        return self.__core.serve_alb(event, ctx)

    def serve_apigw_proxy(self, event: dict[str, Any], ctx: Any | None = None) -> dict[str, Any]:
        return self.__core.serve_apigw_proxy(event, ctx)

    def serve_apigw_v2(self, event: dict[str, Any], ctx: Any | None = None) -> dict[str, Any]:
        return self.__core.serve_apigw_v2(event, ctx)

    def serve_lambda_function_url(self, event: dict[str, Any], ctx: Any | None = None) -> dict[str, Any]:
        return self.__core.serve_lambda_function_url(event, ctx)

    def serve_appsync(self, event: AppSyncResolverEvent, ctx: Any | None = None) -> Any:
        return self.__core.serve_appsync(event, ctx)

    def serve_websocket(self, event: dict[str, Any], ctx: Any | None = None) -> dict[str, Any]:
        return self.__core.serve_websocket(event, ctx)

    def serve_dynamodb_stream(self, event: dict[str, Any], ctx: Any | None = None) -> dict[str, Any]:
        return self.__core.serve_dynamodb_stream(event, ctx)

    def serve_eventbridge(self, event: dict[str, Any], ctx: Any | None = None) -> Any:
        return self.__core.serve_eventbridge(event, ctx)

    def serve_kinesis(self, event: dict[str, Any], ctx: Any | None = None) -> dict[str, Any]:
        return self.__core.serve_kinesis(event, ctx)

    def serve_sns(self, event: dict[str, Any], ctx: Any | None = None) -> Any:
        return self.__core.serve_sns(event, ctx)

    def serve_sqs(self, event: dict[str, Any], ctx: Any | None = None) -> dict[str, Any]:
        return self.__core.serve_sqs(event, ctx)

    def handle_lambda(self, event: Any, ctx: Any | None = None) -> Any:
        return self.__core.handle_lambda(event, ctx)

    def is_lambda(self) -> bool:
        return self.__core.is_lambda()


def create_app(
    *,
    clock: Clock | None = None,
    id_generator: IdGenerator | None = None,
    tier: str = "p2",
    http_error_format: str = HTTP_ERROR_FORMAT_NESTED,
    request_id_source: str = REQUEST_ID_SOURCE_DEFAULT,
    limits: Limits | None = None,
    cors: CORSConfig | None = None,
    auth_hook: AuthHook | None = None,
    auth_principal_hook: PrincipalAuthHook | None = None,
    tenant_claim: str = "",
    observability: ObservabilityHooks | None = None,
    policy_hook: PolicyHook | None = None,
    websocket_client_factory: WebSocketClientFactory | None = None,
) -> App:
    """Create an AppTheory application with the provided runtime options."""
    return App(
        clock=clock,
        id_generator=id_generator,
        tier=tier,
        http_error_format=http_error_format,
        request_id_source=request_id_source,
        limits=limits,
        cors=cors,
        auth_hook=auth_hook,
        auth_principal_hook=auth_principal_hook,
        tenant_claim=tenant_claim,
        observability=observability,
        policy_hook=policy_hook,
        websocket_client_factory=websocket_client_factory,
    )


def _default_websocket_client_factory(endpoint: str, _ctx: Any | None):
    from apptheory.streamer import Client

    return Client(endpoint)


def _request_from_websocket_event(event: dict[str, Any]) -> Request:
    headers = event.get("headers") or {}
    if not isinstance(headers, dict):
        headers = {}

    multi = event.get("multiValueQueryStringParameters")
    single = event.get("queryStringParameters")
    query: dict[str, list[str]] = {}
    if isinstance(multi, dict):
        for key, values in multi.items():
            if values is None:
                continue
            if isinstance(values, list):
                query[str(key)] = [str(v) for v in values]
            else:
                query[str(key)] = [str(values)]
    elif isinstance(single, dict):
        for key, value in single.items():
            query[str(key)] = [str(value)]

    return Request(
        method=str(event.get("httpMethod") or "").strip().upper(),
        path=str(event.get("path") or "/"),
        query=query,
        headers=headers,
        body=str(event.get("body") or ""),
        is_base64=bool(event.get("isBase64Encoded")),
    )


def _request_from_appsync_event(event: AppSyncResolverEvent | dict[str, Any]) -> Request:
    if not isinstance(event, dict):
        raise AppError("app.bad_request", "invalid appsync event")

    info = event.get("info") or {}
    if not isinstance(info, dict):
        info = {}

    field_name = str(info.get("fieldName") or "").strip()
    parent_type_name = str(info.get("parentTypeName") or "").strip()
    if not field_name or not parent_type_name:
        raise AppError("app.bad_request", "invalid appsync event")

    request_info = event.get("request") or {}
    if not isinstance(request_info, dict):
        request_info = {}
    headers = request_info.get("headers") or {}
    if not isinstance(headers, dict):
        headers = {}
    normalized_headers = {str(key): str(value) for key, value in headers.items() if str(key).strip()}
    if "content-type" not in {str(key).strip().lower() for key in normalized_headers}:
        normalized_headers["content-type"] = "application/json; charset=utf-8"

    arguments = event.get("arguments")
    if arguments is None:
        body = b""
    elif isinstance(arguments, dict):
        body = json.dumps(arguments, ensure_ascii=False, sort_keys=True).encode("utf-8") if arguments else b""
    else:
        raise AppError("app.bad_request", "invalid appsync event")

    return Request(
        method=_appsync_method(parent_type_name),
        path=f"/{field_name}",
        headers=normalized_headers,
        body=body,
        is_base64=False,
    )


def _is_appsync_event(event: Any) -> bool:
    if not isinstance(event, dict):
        return False
    if "arguments" not in event:
        return False

    info = event.get("info") or {}
    if not isinstance(info, dict):
        return False

    field_name = str(info.get("fieldName") or "").strip()
    parent_type_name = str(info.get("parentTypeName") or "").strip()
    return bool(field_name and parent_type_name)


def _apply_appsync_context_values(request_ctx: Context, event: AppSyncResolverEvent | dict[str, Any]) -> None:
    if not isinstance(event, dict):
        return

    request_ctx.appsync = _appsync_context_from_event(event)

    info = event.get("info") or {}
    if not isinstance(info, dict):
        info = {}

    request_info = event.get("request") or {}
    if not isinstance(request_info, dict):
        request_info = {}
    request_headers = request_info.get("headers") or {}
    if not isinstance(request_headers, dict):
        request_headers = {}

    request_ctx.set("apptheory.trigger_type", "appsync")
    request_ctx.set("apptheory.appsync.field_name", str(info.get("fieldName") or "").strip())
    request_ctx.set("apptheory.appsync.parent_type_name", str(info.get("parentTypeName") or "").strip())
    request_ctx.set("apptheory.appsync.arguments", event.get("arguments") or {})
    request_ctx.set("apptheory.appsync.identity", event.get("identity") or {})
    request_ctx.set("apptheory.appsync.source", event.get("source") or {})
    request_ctx.set("apptheory.appsync.variables", info.get("variables") or {})
    request_ctx.set("apptheory.appsync.prev", event.get("prev"))
    request_ctx.set("apptheory.appsync.stash", event.get("stash") or {})
    request_ctx.set(
        "apptheory.appsync.request_headers",
        {str(key): str(value) for key, value in request_headers.items() if str(key).strip()},
    )
    request_ctx.set("apptheory.appsync.raw_event", event)


def _appsync_context_from_event(event: AppSyncResolverEvent | dict[str, Any]) -> AppSyncContext:
    if not isinstance(event, dict):
        return AppSyncContext()

    info = event.get("info") or {}
    if not isinstance(info, dict):
        info = {}

    request_info = event.get("request") or {}
    if not isinstance(request_info, dict):
        request_info = {}
    request_headers = request_info.get("headers") or {}
    if not isinstance(request_headers, dict):
        request_headers = {}

    return AppSyncContext(
        field_name=str(info.get("fieldName") or "").strip(),
        parent_type_name=str(info.get("parentTypeName") or "").strip(),
        arguments=dict(event.get("arguments") or {}),
        identity=dict(event.get("identity") or {}),
        source=dict(event.get("source") or {}),
        variables=dict(info.get("variables") or {}),
        stash=dict(event.get("stash") or {}),
        prev=event.get("prev"),
        request_headers={str(key): str(value) for key, value in request_headers.items() if str(key).strip()},
        raw_event=dict(event),
    )


def _appsync_method(parent_type_name: str) -> str:
    parent = str(parent_type_name or "").strip()
    if parent in {"Query", "Subscription"}:
        return "GET"
    return "POST"


_APPSYNC_PROJECTION_MESSAGE = "unsupported appsync response"
_APPSYNC_PROJECTION_BINARY_REASON = "binary_body_unsupported"
_APPSYNC_PROJECTION_STREAM_REASON = "streaming_body_unsupported"
_APPSYNC_ERROR_TYPE_CLIENT = "CLIENT_ERROR"
_APPSYNC_ERROR_TYPE_SYSTEM = "SYSTEM_ERROR"


def _appsync_request_from_event(event: AppSyncResolverEvent) -> Request:
    info = event.get("info") or {}
    if not isinstance(info, dict):
        info = {}
    field_name = str(info.get("fieldName") or "").strip()
    parent_type_name = str(info.get("parentTypeName") or "").strip()
    if not field_name or not parent_type_name:
        return Request(method="", path="/", headers={}, body=b"", is_base64=False)
    return Request(
        method=_appsync_method(parent_type_name),
        path="/" + field_name,
        headers={},
        body=b"",
        is_base64=False,
    )


def _appsync_request_id_from_ctx(ctx: Any | None) -> str:
    return str(getattr(ctx, "aws_request_id", "") or getattr(ctx, "awsRequestId", "") or "").strip()


def _appsync_request_id_from_response(resp: Response | None, fallback_request_id: str) -> str:
    if resp is None:
        return str(fallback_request_id or "").strip()
    normalized = normalize_response(resp)
    return _first_header_value(normalized.headers, "x-request-id") or str(fallback_request_id or "").strip()


def _appsync_error_type_for_status(status: int) -> str:
    return _APPSYNC_ERROR_TYPE_CLIENT if 400 <= int(status) < 500 else _APPSYNC_ERROR_TYPE_SYSTEM


def _appsync_status_for_error(exc: Exception) -> int:
    if isinstance(exc, AppTheoryError):
        if exc.status_code and exc.status_code > 0:
            return int(exc.status_code)
        return status_for_error_code(exc.code)
    if isinstance(exc, AppError):
        return status_for_error_code(exc.code)
    return 500


def _appsync_portable_error_payload(
    *,
    code: str,
    message: str,
    status: int,
    details: dict[str, Any] | None,
    request_id: str,
    trace_id: str,
    timestamp: str,
    request: Request,
) -> dict[str, Any]:
    resolved_code = str(code or "").strip() or "app.internal"
    resolved_status = int(status) if int(status) > 0 else status_for_error_code(resolved_code)

    error_data: dict[str, Any] = {"status_code": resolved_status}
    resolved_request_id = str(request_id or "").strip()
    if resolved_request_id:
        error_data["request_id"] = resolved_request_id
    resolved_trace_id = str(trace_id or "").strip()
    if resolved_trace_id:
        error_data["trace_id"] = resolved_trace_id
    resolved_timestamp = str(timestamp or "").strip()
    if resolved_timestamp:
        error_data["timestamp"] = resolved_timestamp

    error_info: dict[str, Any] = {
        "code": resolved_code,
        "trigger_type": "appsync",
    }
    method = str(request.method or "").strip()
    if method:
        error_info["method"] = method
    path = str(request.path or "").strip()
    if path:
        error_info["path"] = path
    if details:
        error_info["details"] = dict(details)

    return {
        "pay_theory_error": True,
        "error_message": str(message or ""),
        "error_type": _appsync_error_type_for_status(resolved_status),
        "error_data": error_data,
        "error_info": error_info,
    }


def _appsync_error_payload(exc: Exception, request: Request, request_id: str) -> dict[str, Any]:
    if isinstance(exc, AppTheoryError):
        return _appsync_portable_error_payload(
            code=exc.code,
            message=exc.message,
            status=exc.status_code or status_for_error_code(exc.code),
            details=exc.details,
            request_id=str(exc.request_id or "").strip() or str(request_id or "").strip(),
            trace_id=str(exc.trace_id or "").strip(),
            timestamp=str(exc.timestamp or "").strip(),
            request=request,
        )
    if isinstance(exc, AppError):
        return _appsync_portable_error_payload(
            code=exc.code,
            message=exc.message,
            status=status_for_error_code(exc.code),
            details=None,
            request_id=str(request_id or "").strip(),
            trace_id="",
            timestamp="",
            request=request,
        )

    return {
        "pay_theory_error": True,
        "error_message": "internal error",
        "error_type": _APPSYNC_ERROR_TYPE_SYSTEM,
        "error_data": {},
        "error_info": {},
    }


def _appsync_error_response(exc: Exception, request: Request, request_id: str) -> Response:
    body = json.dumps(
        _appsync_error_payload(exc, request, request_id),
        ensure_ascii=False,
        sort_keys=True,
    ).encode("utf-8")
    return normalize_response(
        Response(
            status=_appsync_status_for_error(exc),
            headers={"content-type": ["application/json; charset=utf-8"]},
            cookies=[],
            body=body,
            is_base64=False,
        )
    )


def _appsync_payload_from_response(resp: Response) -> Any:
    normalized = normalize_response(resp)
    if normalized.is_base64:
        raise AppTheoryError(
            code="app.internal",
            message=_APPSYNC_PROJECTION_MESSAGE,
            status_code=500,
            details={"reason": _APPSYNC_PROJECTION_BINARY_REASON},
        )
    if normalized.body_stream is not None:
        raise AppTheoryError(
            code="app.internal",
            message=_APPSYNC_PROJECTION_MESSAGE,
            status_code=500,
            details={"reason": _APPSYNC_PROJECTION_STREAM_REASON},
        )
    if not normalized.body:
        return None

    content_type_values = normalized.headers.get("content-type", [])
    for value in content_type_values:
        if str(value).strip().lower().startswith("application/json"):
            try:
                return json.loads(normalized.body.decode("utf-8"))
            except Exception as exc:
                raise AppError("app.internal", "internal error") from exc

    first_content_type = str(content_type_values[0]).strip().lower() if content_type_values else ""
    if first_content_type.startswith("text/"):
        return normalized.body.decode("utf-8", errors="replace")
    return normalized.body.decode("utf-8", errors="replace")


def _websocket_management_endpoint(domain_name: str, stage: str, path: str = "") -> str:
    domain = str(domain_name or "").strip().strip("/")
    if not domain:
        return ""
    domain = domain.removeprefix("https://").removeprefix("http://").rstrip("/")
    if not domain:
        return ""

    host_lower = domain.lower()
    if ".execute-api." in host_lower:
        stage_value = str(stage or "").strip().strip("/")
        if not stage_value:
            return ""
        return "https://" + domain + "/" + stage_value

    base_path = str(path or "").strip().strip("/")
    if not base_path:
        return "https://" + domain
    return "https://" + domain + "/" + base_path


def _sqs_queue_name_from_arn(arn: str) -> str:
    value = str(arn or "").strip()
    if not value:
        return ""
    parts = value.split(":")
    return parts[-1] if parts else ""


def _kinesis_stream_name_from_arn(arn: str) -> str:
    value = str(arn or "").strip()
    if not value:
        return ""
    parts = value.split(":")
    last = parts[-1] if parts else ""
    if not last:
        return ""
    if "/" in last:
        return last.split("/", 1)[1].strip()
    return last.strip()


def _sns_topic_name_from_arn(arn: str) -> str:
    value = str(arn or "").strip()
    if not value:
        return ""
    parts = value.split(":")
    return parts[-1].strip() if parts else ""


def _eventbridge_rule_name_from_arn(arn: str) -> str:
    value = str(arn or "").strip()
    if not value:
        return ""

    marker = ":rule/"
    idx = value.find(marker)
    if idx >= 0:
        after = value[idx + len(marker) :].lstrip("/")
    else:
        marker = "rule/"
        idx = value.find(marker)
        if idx < 0:
            return ""
        after = value[idx + len(marker) :].lstrip("/")

    if not after:
        return ""
    return after.split("/", 1)[0]


def _dynamodb_table_name_from_stream_arn(arn: str) -> str:
    value = str(arn or "").strip()
    if not value:
        return ""
    marker = ":table/"
    idx = value.find(marker)
    if idx < 0:
        return ""
    after = value[idx + len(marker) :]
    stream_idx = after.find("/stream/")
    if stream_idx >= 0:
        return after[:stream_idx]
    return after.split("/", 1)[0]


def _first_header_value(headers: dict[str, list[str]], key: str) -> str:
    values = headers.get(str(key or "").strip().lower(), [])
    return values[0] if values else ""


def _extract_tenant_id(headers: dict[str, list[str]], query: dict[str, list[str]]) -> str:
    tenant = _first_header_value(headers, "x-tenant-id")
    if tenant:
        return tenant
    values = query.get("tenant", [])
    return values[0] if values else ""


# _UNMATCHED_ROUTE_TEMPLATE is the bounded route label recorded for a request
# that did not match a registered route template (an unknown path, a method
# mismatch, an adapter decode failure). It keeps the metric route dimension
# finite even though the concrete request path is attacker-controlled.
_UNMATCHED_ROUTE_TEMPLATE = "unmatched"


def _route_template_or_unmatched(route: str) -> str:
    resolved = str(route or "").strip()
    return resolved or _UNMATCHED_ROUTE_TEMPLATE


def _status_class(status: int) -> str:
    try:
        code = int(status)
    except (TypeError, ValueError):
        return "unknown"
    if 100 <= code < 200:
        return "1xx"
    if 200 <= code < 300:
        return "2xx"
    if 300 <= code < 400:
        return "3xx"
    if 400 <= code < 500:
        return "4xx"
    if 500 <= code < 600:
        return "5xx"
    return "unknown"


def _is_cors_preflight(method: str, headers: dict[str, list[str]]) -> bool:
    return str(method or "").strip().upper() == "OPTIONS" and bool(
        _first_header_value(headers, "access-control-request-method")
    )


def _normalize_cors_config(cors: CORSConfig | None) -> CORSConfig:
    if cors is None:
        return CORSConfig()

    allowed_origins: list[str] | None
    if cors.allowed_origins is None:
        allowed_origins = None
    else:
        allowed_origins = []
        for origin in cors.allowed_origins:
            trimmed = str(origin or "").strip()
            if not trimmed:
                continue
            if trimmed == "*":
                allowed_origins = ["*"]
                break
            allowed_origins.append(trimmed)

    allow_headers: list[str] | None
    if cors.allow_headers is None:
        allow_headers = None
    else:
        allow_headers = []
        for header in cors.allow_headers:
            trimmed = str(header or "").strip()
            if not trimmed:
                continue
            allow_headers.append(trimmed)

    allow_methods: list[str] | None
    if cors.allow_methods is None:
        allow_methods = None
    else:
        allow_methods = []
        seen_methods: set[str] = set()
        for method in cors.allow_methods:
            normalized_method = str(method or "").strip().upper()
            if not normalized_method:
                continue
            if normalized_method in seen_methods:
                continue
            seen_methods.add(normalized_method)
            allow_methods.append(normalized_method)

    return CORSConfig(
        allowed_origins=allowed_origins,
        allow_credentials=bool(cors.allow_credentials),
        allow_headers=allow_headers,
        allow_methods=allow_methods,
    )


def _cors_origin_allowed(origin: str, cors: CORSConfig) -> bool:
    origin_value = str(origin or "").strip()
    if not origin_value:
        return False

    if cors.allowed_origins is None:
        return not cors.allow_credentials
    if not cors.allowed_origins:
        return False

    return any(allowed == "*" or allowed == origin_value for allowed in cors.allowed_origins)


def _cors_allow_methods_value(cors: CORSConfig) -> str:
    """Return the exact declared method set, or "" when none is declared.

    It never consults the requested method: an undeclared method is not
    admitted.
    """

    methods = cors.allow_methods or []
    if not methods:
        return ""
    return ", ".join([str(m) for m in methods if str(m).strip()])


def _cors_allow_headers_value(cors: CORSConfig) -> str:
    if cors.allow_headers:
        return ", ".join([str(h) for h in cors.allow_headers if str(h).strip()])
    if cors.allow_credentials:
        return "Content-Type, Authorization"
    return ""


def _finalize_p1_response(resp: Response, request_id: str, origin: str, cors: CORSConfig) -> Response:
    headers = canonicalize_headers(resp.headers)
    if request_id:
        headers["x-request-id"] = [str(request_id)]
    if origin and _cors_origin_allowed(origin, cors):
        headers["access-control-allow-origin"] = [str(origin)]
        headers["vary"] = vary(headers.get("vary"), "origin")
        if cors.allow_credentials:
            headers["access-control-allow-credentials"] = ["true"]
        allow_headers = _cors_allow_headers_value(cors)
        if allow_headers:
            headers["access-control-allow-headers"] = [allow_headers]
    return normalize_response(
        Response(
            status=resp.status,
            headers=headers,
            cookies=resp.cookies,
            body=resp.body,
            is_base64=resp.is_base64,
            body_stream=resp.body_stream,
        )
    )


def _duration_ms(started_at: dt.datetime, finished_at: dt.datetime) -> int:
    delta = finished_at - started_at
    duration = int(delta.total_seconds() * 1000)
    return duration if duration > 0 else 0


def _remaining_ms(ctx: Any | None) -> int:
    if ctx is None:
        return 0
    get_remaining = getattr(ctx, "get_remaining_time_in_millis", None)
    if callable(get_remaining):
        try:
            value = int(cast(Callable[[], Any], get_remaining)())
        except Exception:  # noqa: BLE001
            return 0
        return value if value > 0 else 0

    if isinstance(ctx, dict) and "remaining_ms" in ctx:
        try:
            value = int(ctx.get("remaining_ms") or 0)
        except Exception:  # noqa: BLE001
            return 0
        return value if value > 0 else 0

    value = getattr(ctx, "remaining_ms", None)
    if value is None:
        return 0
    try:
        value_int = int(value)
    except Exception:  # noqa: BLE001
        return 0
    return value_int if value_int > 0 else 0


def _event_workload_failed_error() -> RuntimeError:
    return RuntimeError(_EVENT_WORKLOAD_FAILED_MESSAGE)


def _kinesis_sequence_number(record: dict[str, Any]) -> str:
    kinesis: dict[str, Any] = (
        cast(dict[str, Any], record.get("kinesis")) if isinstance(record.get("kinesis"), dict) else {}
    )
    return str(kinesis.get("sequenceNumber") or "").strip()


def _dynamodb_stream_sequence_number(record: dict[str, Any]) -> str:
    change: dict[str, Any] = (
        cast(dict[str, Any], record.get("dynamodb")) if isinstance(record.get("dynamodb"), dict) else {}
    )
    return str(change.get("SequenceNumber") or "").strip()


def _is_safe_event_error(exc: Exception) -> bool:
    return getattr(exc, "safe_event_error", False) is True


def _sanitize_event_workload_error(exc: Exception) -> Exception:
    if _is_safe_event_error(exc):
        return exc
    return _event_workload_failed_error()


def _eventbridge_observation(ctx: EventContext, event: dict[str, Any]) -> _EventObservation:
    envelope = normalize_eventbridge_workload_envelope(ctx, event)
    return _EventObservation(
        trigger=_EVENT_TRIGGER_EVENTBRIDGE,
        request_id=str(envelope.get("request_id") or "").strip(),
        correlation_id=str(envelope.get("correlation_id") or "").strip(),
        source=str(envelope.get("source") or "").strip(),
        detail_type=str(envelope.get("detail_type") or "").strip(),
    )


def _dynamodb_stream_observation(ctx: EventContext, record: dict[str, Any]) -> _EventObservation:
    summary = normalize_dynamodb_stream_record(record)
    event_id = str(summary.get("event_id") or "").strip()
    return _EventObservation(
        trigger=_EVENT_TRIGGER_DYNAMODB_STREAM,
        request_id=str(getattr(ctx, "request_id", "") or "").strip(),
        correlation_id=event_id,
        table_name=str(summary.get("table_name") or "").strip(),
        event_id=event_id,
        event_name=str(summary.get("event_name") or "").strip(),
    )


def _record_event_observability(
    hooks: ObservabilityHooks,
    observation: _EventObservation,
    outcome: str,
    error_code: str,
) -> None:
    level = "error" if error_code or outcome == "error" else "info"

    if hooks.log is not None:
        hooks.log(
            LogRecord(
                level=level,
                event="event.completed",
                request_id=observation.request_id,
                tenant_id="",
                method="",
                path="",
                status=0,
                error_code=error_code,
                duration_ms=0,
                trigger=observation.trigger,
                correlation_id=observation.correlation_id,
                source=observation.source,
                detail_type=observation.detail_type,
                table_name=observation.table_name,
                event_id=observation.event_id,
                event_name=observation.event_name,
            )
        )

    if hooks.metric is not None:
        hooks.metric(
            MetricRecord(
                name="apptheory.event",
                value=1,
                tags=_event_metric_tags(observation, outcome, error_code),
                duration_ms=0,
            )
        )

    if hooks.span is not None:
        hooks.span(
            SpanRecord(
                name=_event_span_name(observation),
                attributes=_event_span_attributes(observation, outcome, error_code),
            )
        )


def _event_metric_tags(observation: _EventObservation, outcome: str, error_code: str) -> dict[str, str]:
    tags = {
        "correlation_id": observation.correlation_id,
        "error_code": error_code,
        "outcome": outcome,
        "trigger": observation.trigger,
    }
    if observation.trigger == _EVENT_TRIGGER_EVENTBRIDGE:
        tags["detail_type"] = observation.detail_type
        tags["source"] = observation.source
    elif observation.trigger == _EVENT_TRIGGER_DYNAMODB_STREAM:
        tags["event_name"] = observation.event_name
        tags["table_name"] = observation.table_name
    return tags


def _event_span_name(observation: _EventObservation) -> str:
    if observation.trigger == _EVENT_TRIGGER_EVENTBRIDGE:
        return f"{_EVENT_TRIGGER_EVENTBRIDGE} {observation.source} {observation.detail_type}"
    if observation.trigger == _EVENT_TRIGGER_DYNAMODB_STREAM:
        return f"{_EVENT_TRIGGER_DYNAMODB_STREAM} {observation.table_name} {observation.event_name}"
    return observation.trigger


def _event_span_attributes(observation: _EventObservation, outcome: str, error_code: str) -> dict[str, str]:
    attrs = {
        "correlation.id": observation.correlation_id,
        "error.code": error_code,
        "outcome": outcome,
        "trigger": observation.trigger,
    }
    if observation.trigger == _EVENT_TRIGGER_EVENTBRIDGE:
        attrs["event.detail_type"] = observation.detail_type
        attrs["event.source"] = observation.source
    elif observation.trigger == _EVENT_TRIGGER_DYNAMODB_STREAM:
        attrs["dynamodb.event_id"] = observation.event_id
        attrs["dynamodb.event_name"] = observation.event_name
        attrs["dynamodb.table_name"] = observation.table_name
    return attrs


def _default_policy_message(code: str) -> str:
    match str(code or "").strip():
        case "app.rate_limited":
            return "rate limited"
        case "app.overloaded":
            return "overloaded"
        case _:
            return "internal error"


class _LimitedResponseStream:
    """Applies the response byte budget to a streamed body.

    The accounting runs in the consumer's own iteration, and close is forwarded to
    the wrapped stream: without that forwarding the limiter would hide the
    producer's close and an adapter giving up on a limited body (or a transport
    that stops reading it) could not release the producer.
    """

    __slots__ = ("_emitted", "_inner", "_max")

    def __init__(self, inner: Any, initial_bytes: int, max_response_bytes: int) -> None:
        self._inner = inner
        self._emitted = max(0, int(initial_bytes or 0))
        self._max = int(max_response_bytes)

    def __iter__(self) -> _LimitedResponseStream:
        return self

    def __next__(self) -> bytes:
        data = bytes(next(self._inner) or b"")
        if not data:
            return data
        if self._emitted + len(data) > self._max:
            raise AppError("app.too_large", "response too large")
        self._emitted += len(data)
        return data

    def close(self) -> None:
        close = getattr(self._inner, "close", None)
        if callable(close):
            close()


def _limit_response_stream(body_stream: Any, initial_bytes: int, max_response_bytes: int) -> Any:
    return _LimitedResponseStream(body_stream, initial_bytes, max_response_bytes)
