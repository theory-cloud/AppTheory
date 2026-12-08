from __future__ import annotations

import copy
import datetime as dt
import json as jsonlib
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any, Protocol

from apptheory.aws_events import AppSyncResolverEvent
from apptheory.clock import Clock, RealClock
from apptheory.errors import AppError
from apptheory.ids import IdGenerator, RealIdGenerator
from apptheory.request import Request
from apptheory.secure_types import SecurePrincipal, clone_secure_principal
from apptheory.source_provenance import SourceProvenance, normalize_source_provenance, unknown_source_provenance


@dataclass(slots=True)
class AppSyncContext:
    """Metadata from an AppSync Lambda resolver event exposed to AppTheory handlers."""

    field_name: str
    parent_type_name: str
    arguments: dict[str, Any]
    identity: dict[str, Any]
    source: dict[str, Any]
    variables: dict[str, Any]
    stash: dict[str, Any]
    prev: Any | None
    request_headers: dict[str, str]
    raw_event: AppSyncResolverEvent | dict[str, Any]

    def __init__(
        self,
        *,
        field_name: str = "",
        parent_type_name: str = "",
        arguments: dict[str, Any] | None = None,
        identity: dict[str, Any] | None = None,
        source: dict[str, Any] | None = None,
        variables: dict[str, Any] | None = None,
        stash: dict[str, Any] | None = None,
        prev: Any | None = None,
        request_headers: dict[str, str] | None = None,
        raw_event: AppSyncResolverEvent | dict[str, Any] | None = None,
    ) -> None:
        self.field_name = str(field_name or "").strip()
        self.parent_type_name = str(parent_type_name or "").strip()
        self.arguments = dict(arguments or {})
        self.identity = dict(identity or {})
        self.source = dict(source or {})
        self.variables = dict(variables or {})
        self.stash = dict(stash or {})
        self.prev = prev
        self.request_headers = {
            str(key): str(value) for key, value in dict(request_headers or {}).items() if str(key).strip()
        }
        self.raw_event = dict(raw_event or {})


@dataclass(slots=True)
class Context:
    """Request-scoped context passed to HTTP, AppSync, and WebSocket route handlers."""

    request: Request
    params: dict[str, str]
    clock: Clock
    id_generator: IdGenerator
    ctx: Any | None
    request_id: str
    trace_id: str
    tenant_id: str
    # The caller-supplied tenant extracted before authentication, if any.
    #
    # This value is untrusted and must never be used for authorization. It is
    # provided so pre-auth hooks (for example the P2 PolicyHook) can inspect the
    # requested tenant without being handed the authoritative ``tenant_id``.
    requested_tenant_id: str
    auth_identity: str
    # The well-formed, client-supplied ``x-request-id`` header value, or an empty
    # string when the header is absent or malformed.
    #
    # The value is client-supplied and untrusted. Use it for identity and
    # correlation only -- never for authorization. It is available in both
    # request-ID source modes; in the server-issued mode it is exposed here and
    # nowhere else.
    client_request_id: str
    remaining_ms: int
    middleware_trace: list[str]
    websocket: WebSocketContext | None
    appsync: AppSyncContext | None
    _values: dict[str, Any]
    _secure_principal: SecurePrincipal | None
    # TenantBound reports that TenantID was derived from the verified principal's
    # configured tenant claim rather than a caller-supplied header/query value.
    tenant_bound: bool
    # TenantBindingRequired reports that the app is configured with a
    # principal-aware resolver, so surfaces that bind tenant to identity must
    # require a claim-derived tenant. False in legacy mode.
    tenant_binding_required: bool
    # The verified principal's claims, as resolved by the app's principal-aware
    # resolver. Empty when the app has no principal-aware resolver or the request
    # was not authenticated. Surfaces that bind identity to a claim read it from
    # here, never from a caller-supplied header, body field or query value.
    principal_claims: dict[str, Any]

    def __init__(
        self,
        *,
        request: Request,
        params: dict[str, str] | None = None,
        clock: Clock | None = None,
        id_generator: IdGenerator | None = None,
        ctx: Any | None = None,
        request_id: str = "",
        trace_id: str = "",
        tenant_id: str = "",
        requested_tenant_id: str = "",
        auth_identity: str = "",
        client_request_id: str = "",
        remaining_ms: int = 0,
        middleware_trace: list[str] | None = None,
        websocket: WebSocketContext | None = None,
        appsync: AppSyncContext | None = None,
        tenant_bound: bool = False,
        tenant_binding_required: bool = False,
        principal_claims: dict[str, Any] | None = None,
    ) -> None:
        self.request = request
        self.params = params or {}
        self.clock = clock or RealClock()
        self.id_generator = id_generator or RealIdGenerator()
        self.ctx = ctx
        self.request_id = str(request_id)
        self.trace_id = str(trace_id or getattr(request, "trace_id", "") or "")
        self.tenant_id = str(tenant_id)
        self.requested_tenant_id = str(requested_tenant_id)
        self.auth_identity = str(auth_identity)
        self.client_request_id = str(client_request_id or "")
        self.remaining_ms = int(remaining_ms or 0)
        self.middleware_trace = middleware_trace if middleware_trace is not None else []
        self.websocket = websocket
        self.appsync = appsync
        self._values = {}
        self._secure_principal = None
        self.tenant_bound = bool(tenant_bound)
        self.tenant_binding_required = bool(tenant_binding_required)
        self.principal_claims = dict(principal_claims or {})

    def now(self) -> dt.datetime:
        """Return the request clock time using the configured clock."""
        return self.clock.now()

    def new_id(self) -> str:
        """Return a deterministic or production ID from the configured generator."""
        return self.id_generator.new_id()

    def param(self, name: str) -> str:
        """Return a route parameter by name, or an empty string when absent."""
        return self.params.get(name, "")

    def set(self, key: str, value: Any) -> None:
        """Store request-scoped middleware state by key."""
        name = str(key or "").strip()
        if not name:
            return
        self._values[name] = value

    def get(self, key: str, default: Any | None = None) -> Any:
        """Return request-scoped middleware state by key."""
        name = str(key or "").strip()
        if not name:
            return default
        return self._values.get(name, default)

    def policy_hook_view(self) -> Context:
        """Return a shallow policy-hook view with the authoritative tenant cleared.

        The view shares request-scoped state but clears ``tenant_id`` so a
        pre-auth PolicyHook cannot mistake a caller-supplied tenant for the
        verified one. The untrusted caller value remains available as
        ``requested_tenant_id``.
        """
        view = copy.copy(self)
        view.tenant_id = ""
        return view

    def source_provenance(self) -> SourceProvenance:
        """Return normalized source-provenance metadata for the request."""
        if self is None:
            return unknown_source_provenance()
        return normalize_source_provenance(self.request.source_provenance)

    def source_ip(self) -> str:
        """Return the canonical source IP when the provider supplied one."""
        return self.source_provenance().source_ip

    def trace_context_id(self) -> str:
        """Return the extracted trace ID for correlation, if present."""
        return str(self.trace_id or "").strip()

    def as_websocket(self) -> WebSocketContext | None:
        """Return WebSocket trigger metadata for WebSocket routes."""
        return self.websocket

    def as_appsync(self) -> AppSyncContext | None:
        """Return AppSync resolver metadata for AppSync routes."""
        return self.appsync

    def secure_principal(self) -> SecurePrincipal | None:
        """Return a defensive deep copy of the resolved secure principal."""
        return clone_secure_principal(self._secure_principal)

    def json_value(self) -> Any:
        """Decode the request body as JSON after validating the content type."""
        if not _has_json_content_type(self.request.headers):
            raise AppError("app.bad_request", "invalid json")
        if not self.request.body:
            return None
        try:
            return jsonlib.loads(self.request.body.decode("utf-8"))
        except Exception:  # noqa: BLE001
            raise AppError("app.bad_request", "invalid json") from None


@dataclass(slots=True)
class EventContext:
    """Context passed to non-HTTP event workload handlers."""

    clock: Clock
    id_generator: IdGenerator
    ctx: Any | None
    request_id: str
    remaining_ms: int
    _values: dict[str, Any]

    def __init__(
        self,
        *,
        clock: Clock | None = None,
        id_generator: IdGenerator | None = None,
        ctx: Any | None = None,
        request_id: str = "",
        remaining_ms: int = 0,
    ) -> None:
        self.clock = clock or RealClock()
        self.id_generator = id_generator or RealIdGenerator()
        self.ctx = ctx
        self.request_id = str(request_id)
        self.remaining_ms = int(remaining_ms or 0)
        self._values = {}

    def now(self) -> dt.datetime:
        """Return the event clock time using the configured clock."""
        return self.clock.now()

    def new_id(self) -> str:
        """Return a deterministic or production ID from the configured generator."""
        return self.id_generator.new_id()

    def set(self, key: str, value: Any) -> None:
        """Store event-scoped middleware state by key."""
        name = str(key or "").strip()
        if not name:
            return
        self._values[name] = value

    def get(self, key: str, default: Any | None = None) -> Any:
        """Return event-scoped middleware state by key."""
        name = str(key or "").strip()
        if not name:
            return default
        return self._values.get(name, default)


class WebSocketManagementClient(Protocol):
    """Protocol implemented by WebSocket management API clients."""

    def post_to_connection(self, connection_id: str, data: bytes) -> Any:
        """Send bytes to a WebSocket connection."""
        ...

    def get_connection(self, connection_id: str) -> Any:
        """Return metadata for a WebSocket connection."""
        ...

    def delete_connection(self, connection_id: str) -> Any:
        """Disconnect a WebSocket connection."""
        ...


# Factory that creates a management client for a WebSocket endpoint.
WebSocketClientFactory = Callable[[str, Any | None], WebSocketManagementClient]


@dataclass(slots=True)
class WebSocketContext:
    """WebSocket trigger metadata and connection-management helpers."""

    clock: Clock
    id_generator: IdGenerator
    ctx: Any | None
    request_id: str
    remaining_ms: int
    connection_id: str
    route_key: str
    domain_name: str
    stage: str
    event_type: str
    management_endpoint: str
    body: bytes
    client_factory: WebSocketClientFactory | None
    _client: WebSocketManagementClient | None
    _client_error: Exception | None

    def __init__(
        self,
        *,
        clock: Clock | None = None,
        id_generator: IdGenerator | None = None,
        ctx: Any | None = None,
        request_id: str = "",
        remaining_ms: int = 0,
        connection_id: str = "",
        route_key: str = "",
        domain_name: str = "",
        stage: str = "",
        event_type: str = "",
        management_endpoint: str = "",
        body: bytes | None = None,
        client_factory: WebSocketClientFactory | None = None,
    ) -> None:
        self.clock = clock or RealClock()
        self.id_generator = id_generator or RealIdGenerator()
        self.ctx = ctx
        self.request_id = str(request_id)
        self.remaining_ms = int(remaining_ms or 0)
        self.connection_id = str(connection_id or "").strip()
        self.route_key = str(route_key or "").strip()
        self.domain_name = str(domain_name or "").strip()
        self.stage = str(stage or "").strip()
        self.event_type = str(event_type or "").strip()
        self.management_endpoint = str(management_endpoint or "").strip()
        self.body = bytes(body or b"")
        self.client_factory = client_factory
        self._client = None
        self._client_error = None

    def now(self) -> dt.datetime:
        """Return the WebSocket request clock time using the configured clock."""
        return self.clock.now()

    def new_id(self) -> str:
        """Return a deterministic or production ID from the configured generator."""
        return self.id_generator.new_id()

    def _management_client(self) -> WebSocketManagementClient:
        if self._client is not None:
            return self._client
        if self._client_error is not None:
            raise self._client_error
        if self.client_factory is None:
            self._client_error = RuntimeError("apptheory: missing websocket client factory")
            raise self._client_error

        try:
            client = self.client_factory(self.management_endpoint, self.ctx)
        except Exception as exc:
            self._client_error = exc
            raise

        if client is None:
            self._client_error = RuntimeError("apptheory: websocket client factory returned None")
            raise self._client_error

        self._client = client
        return client

    def send_message(self, data: bytes) -> None:
        """Send bytes to the active WebSocket connection."""
        if not self.connection_id:
            raise RuntimeError("apptheory: websocket connection id is empty")
        client = self._management_client()
        client.post_to_connection(self.connection_id, bytes(data or b""))

    def send_json_message(self, value: Any) -> None:
        """Serialize a value as compact JSON and send it to the connection."""
        payload = jsonlib.dumps(value, separators=(",", ":"), ensure_ascii=False, sort_keys=True).encode("utf-8")
        self.send_message(payload)


def _has_json_content_type(headers: dict[str, Any]) -> bool:
    for value in headers.get("content-type", []):
        v = str(value).strip().lower()
        if v.startswith("application/json"):
            return True
    return False
