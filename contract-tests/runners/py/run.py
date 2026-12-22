#!/usr/bin/env python3

from __future__ import annotations

import argparse
import base64
import datetime as dt
import json
import os
import sys
import threading
import time
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlencode, urlparse, urlunparse

_APPTHEORY_RUNTIME: Any | None = None
CLOUDWATCH_LOGS_SUBSCRIPTION_HANDLER = "kinesis_require_cloudwatch_logs_subscription"
CLOUDWATCH_LOGS_SUBSCRIPTION_MISSING_HELPER = (
    "apptheory: cloudwatch logs subscription decoder helper missing"
)


@dataclass
class CanonicalRequest:
    method: str
    path: str
    query: dict[str, list[str]]
    headers: dict[str, list[str]]
    cookies: dict[str, str]
    body: bytes
    is_base64: bool
    path_params: dict[str, str]
    request_id: str
    tenant_id: str
    auth_identity: str
    remaining_ms: int
    middleware_trace: list[str]


@dataclass(frozen=True)
class CanonicalResponse:
    status: int
    headers: dict[str, list[str]]
    cookies: list[str]
    body: bytes
    is_base64: bool
    chunks: list[bytes] = field(default_factory=list)
    stream_error_code: str = ""


class AppError(Exception):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(f"{code}: {message}")
        self.code = code
        self.message = message


def stable_json(value: Any) -> str:
    return json.dumps(value, sort_keys=True, indent=2, ensure_ascii=False)


def diagnostic_reason(reason: str) -> str:
    text = str(reason or "").lower()
    if "mismatch" in text:
        return "reason: mismatch"
    if "missing" in text:
        return "reason: missing expected contract element"
    if "extra" in text:
        return "reason: unexpected contract element"
    if "error" in text:
        return "reason: error response mismatch"
    if "invalid" in text:
        return "reason: invalid contract value"
    return "reason: fixture assertion failed"


def redacted_diagnostic() -> str:
    return "<redacted; contract diagnostic value omitted>"


def list_fixture_files(fixtures_root: Path) -> list[Path]:
    if not fixtures_root.exists():
        return []
    files: list[Path] = []
    for tier_dir in sorted(path for path in fixtures_root.iterdir() if path.is_dir()):
        files.extend(sorted(tier_dir.glob("*.json")))
    return sorted(files)


def selected_fixture_id(fixture_id: str, fixture_filter: str) -> str:
    fixture_id = str(fixture_id or "").strip()
    fixture_filter = str(fixture_filter or "").strip()
    if fixture_id and fixture_filter and fixture_id != fixture_filter:
        raise RuntimeError(
            f"fixture id mismatch: --id {fixture_id!r} != --filter {fixture_filter!r}"
        )
    return fixture_id or fixture_filter


def filter_fixtures_by_id(
    fixtures: list[dict[str, Any]], fixture_id: str
) -> list[dict[str, Any]]:
    matches = [fixture for fixture in fixtures if fixture.get("id") == fixture_id]
    if len(matches) != 1:
        raise RuntimeError(f"fixture id {fixture_id!r} matched {len(matches)} fixtures")
    return matches


FIXTURE_RUNTIME_NAME = "py"


def resolve_fixture_expectation(fixture: dict[str, Any], file: Path) -> dict[str, Any]:
    """Select this runtime's entry from a per-runtime expectation block.

    A fixture that carries ``expect_by_runtime`` must name every runtime; a
    missing entry fails closed instead of falling back to a shared expectation.
    """

    by_runtime = fixture.get("expect_by_runtime")
    if by_runtime is None:
        return fixture
    if not isinstance(by_runtime, dict):
        raise RuntimeError(f"fixture {file} expect_by_runtime must be an object")
    expect = by_runtime.get(FIXTURE_RUNTIME_NAME)
    if expect is None:
        raise RuntimeError(
            f"fixture {file} expect_by_runtime has no {FIXTURE_RUNTIME_NAME!r} entry"
        )
    fixture["expect"] = expect
    return fixture


def load_fixtures(fixtures_root: Path) -> list[dict[str, Any]]:
    files = list_fixture_files(fixtures_root)
    if not files:
        raise RuntimeError("no fixtures found")
    fixtures: list[dict[str, Any]] = []
    for file in files:
        raw = file.read_text(encoding="utf-8")
        fixture = json.loads(raw)
        if not fixture.get("id"):
            raise RuntimeError(f"fixture {file} missing id")
        fixtures.append(resolve_fixture_expectation(fixture, file))
    return fixtures


def canonicalize_headers(headers: dict[str, Any] | None) -> dict[str, list[str]]:
    if not headers:
        return {}
    out: dict[str, list[str]] = {}
    for key in sorted(headers.keys()):
        lower = str(key).strip().lower()
        if not lower:
            continue
        value = headers[key]
        values = value if isinstance(value, list) else [value]
        out.setdefault(lower, []).extend([str(v) for v in values])
    return out


def decode_fixture_body(body: dict[str, Any] | None) -> bytes:
    if not body:
        return b""
    encoding = body.get("encoding")
    value = body.get("value", "")
    if encoding == "utf8":
        return str(value).encode("utf-8")
    if encoding == "base64":
        return base64.b64decode(str(value))
    raise RuntimeError(f"unknown body encoding {encoding!r}")


def parse_cookies(cookie_headers: list[str]) -> dict[str, str]:
    out: dict[str, str] = {}
    for header in cookie_headers:
        for part in str(header).split(";"):
            trimmed = part.strip()
            if not trimmed:
                continue
            if "=" not in trimmed:
                continue
            name, value = trimmed.split("=", 1)
            name = name.strip()
            if not name:
                continue
            out[name] = value.strip()
    return out


def canonicalize_request(
    req: dict[str, Any], ctx: dict[str, Any] | None
) -> CanonicalRequest:
    method = str(req.get("method", "")).strip().upper()
    path = str(req.get("path", "")).strip() or "/"
    if not path.startswith("/"):
        path = f"/{path}"

    headers = canonicalize_headers(req.get("headers"))

    body_bytes = decode_fixture_body(req.get("body"))
    is_base64 = bool(req.get("is_base64"))
    if is_base64:
        body_bytes = base64.b64decode(body_bytes.decode("utf-8"))

    cookies = parse_cookies(headers.get("cookie", []))

    return CanonicalRequest(
        method=method,
        path=path,
        query=req.get("query") or {},
        headers=headers,
        cookies=cookies,
        body=body_bytes,
        is_base64=is_base64,
        path_params={},
        request_id="",
        tenant_id="",
        auth_identity="",
        remaining_ms=int((ctx or {}).get("remaining_ms") or 0),
        middleware_trace=[],
    )


def split_path(path: str) -> list[str]:
    trimmed = path.strip().lstrip("/")
    if not trimmed:
        return []
    return trimmed.split("/")


def match_path(
    pattern_segments: list[str], path_segments: list[str]
) -> tuple[bool, dict[str, str]]:
    if len(pattern_segments) != len(path_segments):
        return False, {}
    params: dict[str, str] = {}
    for pattern, value in zip(pattern_segments, path_segments, strict=True):
        if not value:
            return False, {}
        if pattern.startswith("{") and pattern.endswith("}") and len(pattern) > 2:
            params[pattern[1:-1]] = value
            continue
        if pattern != value:
            return False, {}
    return True, params


def format_allow_header(methods: list[str]) -> str:
    uniq = sorted({m.strip().upper() for m in methods if m.strip()})
    return ", ".join(uniq)


def status_for_error(code: str) -> int:
    return {
        "app.bad_request": 400,
        "app.validation_failed": 400,
        "app.unauthorized": 401,
        "app.forbidden": 403,
        "app.not_found": 404,
        "app.method_not_allowed": 405,
        "app.conflict": 409,
        "app.too_large": 413,
        "app.rate_limited": 429,
        "app.overloaded": 503,
        "app.internal": 500,
    }.get(code, 500)


def app_error_response(
    code: str,
    message: str,
    extra_headers: dict[str, list[str]] | None = None,
    request_id: str = "",
) -> CanonicalResponse:
    headers = canonicalize_headers(extra_headers or {})
    headers["content-type"] = ["application/json; charset=utf-8"]
    error: dict[str, Any] = {"code": code, "message": message}
    if request_id:
        error["request_id"] = request_id
    body = json.dumps({"error": error}, separators=(",", ":")).encode("utf-8")
    return CanonicalResponse(
        status=status_for_error(code),
        headers=headers,
        cookies=[],
        body=body,
        is_base64=False,
    )


def is_json_content_type(headers: dict[str, list[str]]) -> bool:
    for value in headers.get("content-type", []):
        if str(value).strip().lower().startswith("application/json"):
            return True
    return False


def built_in_handler(name: str):
    if name == "static_pong":

        def handler(_req: CanonicalRequest) -> CanonicalResponse:
            return CanonicalResponse(
                status=200,
                headers={"content-type": ["text/plain; charset=utf-8"]},
                cookies=[],
                body=b"pong",
                is_base64=False,
            )

        return handler

    if name == "echo_path_params":

        def handler(req: CanonicalRequest) -> CanonicalResponse:
            body = json.dumps(
                {"params": req.path_params}, separators=(",", ":")
            ).encode("utf-8")
            return CanonicalResponse(
                status=200,
                headers={"content-type": ["application/json; charset=utf-8"]},
                cookies=[],
                body=body,
                is_base64=False,
            )

        return handler

    if name == "echo_request":

        def handler(req: CanonicalRequest) -> CanonicalResponse:
            body = json.dumps(
                {
                    "method": req.method,
                    "path": req.path,
                    "query": req.query,
                    "headers": req.headers,
                    "cookies": req.cookies,
                    "body_b64": base64.b64encode(req.body).decode("ascii"),
                    "is_base64": req.is_base64,
                },
                separators=(",", ":"),
            ).encode("utf-8")
            return CanonicalResponse(
                status=200,
                headers={"content-type": ["application/json; charset=utf-8"]},
                cookies=[],
                body=body,
                is_base64=False,
            )

        return handler

    if name == "echo_context":

        def handler(req: CanonicalRequest) -> CanonicalResponse:
            body = json.dumps(
                {
                    "request_id": req.request_id,
                    "tenant_id": req.tenant_id,
                    "auth_identity": req.auth_identity,
                    "remaining_ms": req.remaining_ms,
                },
                separators=(",", ":"),
            ).encode("utf-8")
            return CanonicalResponse(
                status=200,
                headers={"content-type": ["application/json; charset=utf-8"]},
                cookies=[],
                body=body,
                is_base64=False,
            )

        return handler

    if name == "echo_middleware_trace":

        def handler(req: CanonicalRequest) -> CanonicalResponse:
            body = json.dumps(
                {"trace": req.middleware_trace}, separators=(",", ":")
            ).encode("utf-8")
            return CanonicalResponse(
                status=200,
                headers={"content-type": ["application/json; charset=utf-8"]},
                cookies=[],
                body=body,
                is_base64=False,
            )

        return handler

    if name == "parse_json_echo":

        def handler(req: CanonicalRequest) -> CanonicalResponse:
            if not is_json_content_type(req.headers):
                raise AppError("app.bad_request", "invalid json")
            if len(req.body) == 0:
                body = b"null"
            else:
                try:
                    parsed = json.loads(req.body.decode("utf-8"))
                except Exception as exc:  # noqa: BLE001
                    raise AppError("app.bad_request", "invalid json") from exc
                body = json.dumps(parsed, separators=(",", ":")).encode("utf-8")

            return CanonicalResponse(
                status=200,
                headers={"content-type": ["application/json; charset=utf-8"]},
                cookies=[],
                body=body,
                is_base64=False,
            )

        return handler

    if name == "panic":

        def handler(_req: CanonicalRequest) -> CanonicalResponse:
            raise RuntimeError("boom")

        return handler

    if name == "binary_body":

        def handler(_req: CanonicalRequest) -> CanonicalResponse:
            return CanonicalResponse(
                status=200,
                headers={"content-type": ["application/octet-stream"]},
                cookies=[],
                body=bytes([0x00, 0x01, 0x02]),
                is_base64=True,
            )

        return handler

    if name == "unauthorized":

        def handler(_req: CanonicalRequest) -> CanonicalResponse:
            raise AppError("app.unauthorized", "unauthorized")

        return handler

    if name == "validation_failed":

        def handler(_req: CanonicalRequest) -> CanonicalResponse:
            raise AppError("app.validation_failed", "validation failed")

        return handler

    if name == "large_response":

        def handler(_req: CanonicalRequest) -> CanonicalResponse:
            return CanonicalResponse(
                status=200,
                headers={"content-type": ["text/plain; charset=utf-8"]},
                cookies=[],
                body=b"12345",
                is_base64=False,
            )

        return handler

    return None


def enable_p1_for_tier(tier: str) -> bool:
    return tier.strip().lower() in ("p1", "p2")


def enable_p2_for_tier(tier: str) -> bool:
    return tier.strip().lower() == "p2"


def first_header_value(headers: dict[str, list[str]], key: str) -> str:
    values = headers.get(key.strip().lower(), [])
    return values[0] if values else ""


def extract_tenant_id(
    headers: dict[str, list[str]], query: dict[str, list[str]]
) -> str:
    tenant = first_header_value(headers, "x-tenant-id")
    if tenant:
        return tenant
    values = query.get("tenant", [])
    return values[0] if values else ""


def is_cors_preflight(method: str, headers: dict[str, list[str]]) -> bool:
    return (
        method.strip().upper() == "OPTIONS"
        and first_header_value(headers, "access-control-request-method") != ""
    )


def finalize_response(
    resp: CanonicalResponse,
    enable_p1: bool,
    request_id: str,
    origin: str,
) -> CanonicalResponse:
    headers = canonicalize_headers(resp.headers)
    if enable_p1:
        if request_id:
            headers["x-request-id"] = [request_id]
        if origin:
            headers["access-control-allow-origin"] = [origin]
            headers["vary"] = ["origin"]
    return CanonicalResponse(
        status=resp.status,
        headers=headers,
        cookies=resp.cookies,
        body=resp.body,
        is_base64=resp.is_base64,
    )


class FixtureApp:
    def __init__(
        self, routes: list[dict[str, Any]], tier: str, limits: dict[str, Any]
    ) -> None:
        self.compiled = [
            {
                "method": str(r.get("method", "")).strip().upper(),
                "path": str(r.get("path", "")).strip(),
                "segments": split_path(str(r.get("path", ""))),
                "handler": str(r.get("handler", "")).strip(),
                "auth_required": bool(r.get("auth_required")),
            }
            for r in routes
        ]

        self.enable_p1 = enable_p1_for_tier(tier)
        self.enable_p2 = enable_p2_for_tier(tier)

        self.max_request_bytes = int(limits.get("max_request_bytes") or 0)
        self.max_response_bytes = int(limits.get("max_response_bytes") or 0)

        self.logs: list[dict[str, Any]] = []
        self.metrics: list[dict[str, Any]] = []
        self.spans: list[dict[str, Any]] = []
        self.emf_logs: list[str] = []

    def record_p2(
        self, req: CanonicalRequest, resp: CanonicalResponse, error_code: str
    ) -> None:
        if not self.enable_p2:
            return

        level = "info"
        if resp.status >= 500:
            level = "error"
        elif resp.status >= 400:
            level = "warn"

        self.logs = [
            {
                "level": level,
                "event": "request.completed",
                "request_id": req.request_id,
                "tenant_id": req.tenant_id,
                "method": req.method,
                "path": req.path,
                "status": resp.status,
                "error_code": error_code,
            }
        ]

        self.metrics = [
            {
                "name": "apptheory.request",
                "value": 1,
                "tags": {
                    "method": req.method,
                    "path": req.path,
                    "status": str(resp.status),
                    "error_code": error_code,
                    "tenant_id": req.tenant_id,
                },
            }
        ]

        self.spans = [
            {
                "name": f"http {req.method} {req.path}",
                "attributes": {
                    "http.method": req.method,
                    "http.route": req.path,
                    "http.status_code": str(resp.status),
                    "request.id": req.request_id,
                    "tenant.id": req.tenant_id,
                    "error.code": error_code,
                },
            }
        ]

    def finish(
        self,
        req: CanonicalRequest,
        resp: CanonicalResponse,
        request_id: str,
        origin: str,
        error_code: str,
    ) -> CanonicalResponse:
        out = finalize_response(resp, self.enable_p1, request_id, origin)
        self.record_p2(req, out, error_code)
        return out

    def handle(self, req: CanonicalRequest) -> CanonicalResponse:
        self.logs = []
        self.metrics = []
        self.spans = []

        request_id = ""
        origin = ""
        error_code = ""

        if self.enable_p1:
            request_id = (
                first_header_value(req.headers, "x-request-id") or "req_test_123"
            )
            req.request_id = request_id

            origin = first_header_value(req.headers, "origin")
            req.tenant_id = extract_tenant_id(req.headers, req.query)

            req.middleware_trace.extend(["request_id", "recovery", "logging"])
            if origin:
                req.middleware_trace.append("cors")

            if origin and is_cors_preflight(req.method, req.headers):
                allow = first_header_value(req.headers, "access-control-request-method")
                return self.finish(
                    req,
                    CanonicalResponse(
                        status=204,
                        headers={"access-control-allow-methods": [allow]},
                        cookies=[],
                        body=b"",
                        is_base64=False,
                    ),
                    request_id,
                    origin,
                    error_code,
                )

            if self.max_request_bytes > 0 and len(req.body) > self.max_request_bytes:
                error_code = "app.too_large"
                return self.finish(
                    req,
                    app_error_response(
                        "app.too_large", "request too large", request_id=request_id
                    ),
                    request_id,
                    origin,
                    error_code,
                )

            if self.enable_p2:
                if first_header_value(req.headers, "x-force-rate-limit"):
                    error_code = "app.rate_limited"
                    return self.finish(
                        req,
                        app_error_response(
                            "app.rate_limited",
                            "rate limited",
                            {"retry-after": ["1"]},
                            request_id=request_id,
                        ),
                        request_id,
                        origin,
                        error_code,
                    )
                if first_header_value(req.headers, "x-force-shed"):
                    error_code = "app.overloaded"
                    return self.finish(
                        req,
                        app_error_response(
                            "app.overloaded",
                            "overloaded",
                            {"retry-after": ["1"]},
                            request_id=request_id,
                        ),
                        request_id,
                        origin,
                        error_code,
                    )

        match = None
        allowed: list[str] = []
        for route in self.compiled:
            ok, params = match_path(route["segments"], split_path(req.path))
            if not ok:
                continue
            allowed.append(route["method"])
            if route["method"] == req.method:
                match = (route, params)
                break

        if match is None:
            if allowed:
                error_code = "app.method_not_allowed"
                return self.finish(
                    req,
                    app_error_response(
                        "app.method_not_allowed",
                        "method not allowed",
                        {"allow": [format_allow_header(allowed)]},
                        request_id=request_id,
                    ),
                    request_id,
                    origin,
                    error_code,
                )
            error_code = "app.not_found"
            return self.finish(
                req,
                app_error_response("app.not_found", "not found", request_id=request_id),
                request_id,
                origin,
                error_code,
            )

        route, params = match
        if self.enable_p1 and route.get("auth_required"):
            req.middleware_trace.append("auth")
            authz = first_header_value(req.headers, "authorization")
            if not authz.strip():
                error_code = "app.unauthorized"
                return self.finish(
                    req,
                    app_error_response(
                        "app.unauthorized", "unauthorized", request_id=request_id
                    ),
                    request_id,
                    origin,
                    error_code,
                )
            req.auth_identity = "authorized"
        if self.enable_p1:
            req.middleware_trace.append("handler")

        handler = built_in_handler(route["handler"])
        if handler is None:
            error_code = "app.internal"
            return self.finish(
                req,
                app_error_response(
                    "app.internal", "internal error", request_id=request_id
                ),
                request_id,
                origin,
                error_code,
            )

        try:
            req.path_params = params
            resp = handler(req)
            resp = CanonicalResponse(
                status=resp.status,
                headers=canonicalize_headers(resp.headers),
                cookies=resp.cookies,
                body=resp.body,
                is_base64=resp.is_base64,
            )
        except AppError as exc:
            error_code = exc.code
            return self.finish(
                req,
                app_error_response(exc.code, exc.message, request_id=request_id),
                request_id,
                origin,
                error_code,
            )
        except Exception:  # noqa: BLE001
            error_code = "app.internal"
            return self.finish(
                req,
                app_error_response(
                    "app.internal", "internal error", request_id=request_id
                ),
                request_id,
                origin,
                error_code,
            )

        if (
            self.enable_p1
            and self.max_response_bytes > 0
            and len(resp.body) > self.max_response_bytes
        ):
            error_code = "app.too_large"
            resp = app_error_response(
                "app.too_large", "response too large", request_id=request_id
            )

        return self.finish(req, resp, request_id, origin, error_code)


def new_fixture_app(
    routes: list[dict[str, Any]], tier: str, limits: dict[str, Any]
) -> FixtureApp:
    return FixtureApp(routes, tier, limits)


def compare_headers(
    expected: dict[str, Any] | None, actual: dict[str, Any] | None
) -> bool:
    return canonicalize_headers(expected) == canonicalize_headers(actual)


def is_logging_profile_contract_fixture(fixture: dict[str, Any]) -> bool:
    setup = fixture.get("setup", {}) or {}
    input_obj = fixture.get("input", {}) or {}
    expect_obj = fixture.get("expect", {}) or {}
    return (
        "logging_profile" in setup
        or "logging_event" in input_obj
        or "logging_profile_catalog" in input_obj
        or "profile_logs" in expect_obj
        or "profile_validation_errors" in expect_obj
        or "logging_profile_catalog" in expect_obj
    )


def compare_logging_profile_contract(
    fixture: dict[str, Any],
) -> tuple[bool, str, dict[str, Any], dict[str, Any], _DummyEffectsApp]:
    runtime = _load_apptheory_runtime()
    setup = fixture.get("setup", {}) or {}
    input_obj = fixture.get("input", {}) or {}
    expect_obj = fixture.get("expect", {}) or {}
    actual: dict[str, Any] = {
        "logging_profile_catalog": None,
        "profile_validation_errors": [],
        "profile_logs": [],
    }
    if "logging_profile_catalog" in expect_obj:
        actual["logging_profile_catalog"] = runtime.logging_profile_catalog()
        if actual["logging_profile_catalog"] == expect_obj.get(
            "logging_profile_catalog"
        ):
            return True, "", actual, expect_obj, _DummyEffectsApp()
        return (
            False,
            "logging_profile_catalog mismatch",
            actual,
            expect_obj,
            _DummyEffectsApp(),
        )
    if "profile_validation_errors" in expect_obj:
        actual["profile_validation_errors"] = decode_logging_profile_validation_errors(
            runtime,
            setup.get("logging_profile"),
        )
        if actual["profile_validation_errors"] == (
            expect_obj.get("profile_validation_errors") or []
        ):
            return True, "", actual, expect_obj, _DummyEffectsApp()
        return (
            False,
            "profile_validation_errors mismatch",
            actual,
            expect_obj,
            _DummyEffectsApp(),
        )
    if "profile_logs" in expect_obj:
        try:
            config = runtime.decode_logging_profile_json(
                json.dumps(setup.get("logging_profile") or {})
            )
            actual["profile_logs"] = [
                runtime.encode_logging_profile_event(
                    config,
                    setup.get("environment") or {},
                    input_obj.get("logging_event") or {},
                )
            ]
        except Exception as exc:  # noqa: BLE001
            return (
                False,
                f"profile_logs encode failed: {exc}",
                actual,
                expect_obj,
                _DummyEffectsApp(),
            )
        if actual["profile_logs"] == (expect_obj.get("profile_logs") or []):
            return True, "", actual, expect_obj, _DummyEffectsApp()
        return False, "profile_logs mismatch", actual, expect_obj, _DummyEffectsApp()
    return True, "", actual, expect_obj, _DummyEffectsApp()


def decode_logging_profile_validation_errors(runtime: Any, profile: Any) -> list[str]:
    try:
        runtime.decode_logging_profile_json(json.dumps(profile or {}))
    except Exception as exc:  # noqa: BLE001
        errors = getattr(exc, "errors", None)
        if isinstance(errors, list):
            return [str(error) for error in errors]
        return [str(exc)]
    return []


MICROVM_CONTRACT_NAME = "apptheory.lambda_microvm"
MICROVM_CONTRACT_VERSION = "m15.microvm/v1"
MICROVM_REQUIRED_LIFECYCLE_HOOKS = [
    "prepare_image",
    "start",
    "readiness",
    "stop",
    "teardown",
    "failure",
]
MICROVM_REQUIRED_LIFECYCLE_STATES = [
    "requested",
    "image_preparing",
    "image_prepared",
    "starting",
    "started",
    "readiness_probing",
    "ready",
    "stopping",
    "stopped",
    "tearing_down",
    "terminated",
    "failed",
]
MICROVM_REQUIRED_CONTROLLER_COMMANDS = ["create", "start", "stop", "status", "session"]
MICROVM_REQUIRED_ENVELOPE_FIELDS = [
    "command",
    "request_id",
    "tenant_id",
    "auth_context",
]
MICROVM_REQUIRED_SESSION_FIELDS = [
    "tenant_id",
    "namespace",
    "session_id",
    "state",
    "desired_state",
    "image_ref",
    "controller_id",
    "created_at",
    "updated_at",
    "expires_at",
    "generation",
    "last_command_id",
    "auth_subject",
]


def compare_microvm_contract_fixture(
    fixture: dict[str, Any],
) -> tuple[bool, str, dict[str, Any], dict[str, Any], _DummyEffectsApp]:
    actual = validate_microvm_contract_fixture(
        (fixture.get("setup") or {}).get("microvm_contract")
    )
    expected = (fixture.get("expect") or {}).get("microvm_contract_validation")
    if not isinstance(expected, dict):
        return (
            False,
            "missing expect.microvm_contract_validation",
            actual,
            {"microvm_contract_validation": None},
            _DummyEffectsApp(),
        )
    if actual == expected:
        return True, "", actual, expected, _DummyEffectsApp()
    return (
        False,
        "microvm_contract_validation mismatch",
        actual,
        expected,
        _DummyEffectsApp(),
    )


def validate_microvm_contract_fixture(contract: Any) -> dict[str, Any]:
    if not isinstance(contract, dict):
        return invalid_microvm_contract(
            "m15.microvm.invalid_contract",
            "apptheory: microvm contract fixture missing",
        )

    kind = str(contract.get("kind", "")).strip()
    version = str(contract.get("version", "")).strip()
    if (
        str(contract.get("contract", "")).strip() != MICROVM_CONTRACT_NAME
        or version != MICROVM_CONTRACT_VERSION
    ):
        return invalid_microvm_contract(
            "m15.microvm.invalid_contract",
            "apptheory: microvm contract must be named and versioned",
        )
    if kind not in {"lifecycle", "controller_session"}:
        return invalid_microvm_contract(
            "m15.microvm.invalid_contract",
            "apptheory: microvm contract kind is unsupported",
        )

    runtime = _load_apptheory_runtime()
    escape_hatches = contract.get("escape_hatches") or {}
    escape_hatch_error = validate_microvm_escape_hatches(
        runtime, kind, version, escape_hatches
    )
    if escape_hatch_error:
        return escape_hatch_error

    controller = contract.get("controller") or {}
    if kind == "controller_session" and not microvm_controller_auth_defaults_deny(
        controller.get("auth") or {}
    ):
        return {
            "valid": False,
            "kind": kind,
            "version": version,
            "error_code": "m15.microvm.unauthenticated_controller",
            "error_message": "apptheory: microvm controller must default to authenticated deny",
        }

    if kind == "lifecycle":
        err = validate_microvm_lifecycle(contract.get("lifecycle") or {})
        if err:
            return invalid_microvm_contract("m15.microvm.lifecycle_incomplete", err)
    else:
        err = validate_microvm_controller(runtime, controller)
        if err:
            return invalid_microvm_contract("m15.microvm.controller_incomplete", err)
        err = validate_microvm_session_registry(
            runtime, contract.get("session_registry") or {}
        )
        if err:
            return invalid_microvm_contract(
                "m15.microvm.session_registry_incomplete", err
            )

    return {"valid": True, "kind": kind, "version": version}


def invalid_microvm_contract(error_code: str, error_message: str) -> dict[str, Any]:
    return {"valid": False, "error_code": error_code, "error_message": error_message}


def microvm_controller_auth_defaults_deny(auth: dict[str, Any]) -> bool:
    return (
        auth.get("required") is True
        and str(auth.get("default", "")).strip().lower() == "deny"
    )


def validate_microvm_lifecycle(lifecycle: dict[str, Any]) -> str:
    runtime = _load_apptheory_runtime()
    try:
        runtime.validate_microvm_lifecycle_contract(lifecycle)
        handlers = {
            hook: (lambda _event: None) for hook in MICROVM_REQUIRED_LIFECYCLE_HOOKS
        }
        adapter = runtime.create_microvm_lifecycle_adapter(
            contract=lifecycle, handlers=handlers
        )
        state = "requested"
        for hook in ["prepare_image", "start", "readiness", "stop", "teardown"]:
            result = adapter.handle(
                {
                    "request_id": "m15-lifecycle-fixture",
                    "tenant_id": "tenant-fixture",
                    "namespace": "namespace-fixture",
                    "session_id": "session-fixture",
                    "hook": hook,
                    "state": state,
                }
            )
            if result.error:
                return result.error.message
            state = str(result.state or "")
        if state != "terminated":
            return f"apptheory: microvm lifecycle adapter terminated at {state}"

        failure = adapter.handle(
            {
                "request_id": "m15-lifecycle-fixture-failure",
                "tenant_id": "tenant-fixture",
                "namespace": "namespace-fixture",
                "session_id": "session-fixture",
                "hook": "failure",
                "state": "starting",
            }
        )
        if failure.error:
            return failure.error.message
        if failure.state != "failed":
            return f"apptheory: microvm lifecycle failure hook produced {failure.state}"
        return ""
    except Exception as exc:  # noqa: BLE001
        return str(exc)


def validate_microvm_escape_hatches(
    runtime: Any, kind: str, version: str, escape_hatches: dict[str, Any]
) -> dict[str, Any] | None:
    try:
        runtime.validate_microvm_escape_hatches(escape_hatches or {})
        return None
    except Exception as exc:  # noqa: BLE001
        return {
            "valid": False,
            "kind": kind,
            "version": version,
            "error_code": str(getattr(exc, "code", "m15.microvm.invalid_contract")),
            "error_message": str(getattr(exc, "message", str(exc))),
        }


def validate_microvm_controller(runtime: Any, controller: dict[str, Any]) -> str:
    try:
        runtime.validate_microvm_controller_contract(controller)
        exercise_microvm_controller(runtime)
        return ""
    except Exception as exc:  # noqa: BLE001
        return str(exc)


def exercise_microvm_controller(runtime: Any) -> None:
    client = runtime.create_fake_microvm_client(now=1.0)
    controller = runtime.create_microvm_controller(
        client,
        controller_id="controller-fixture",
        id_generator=lambda: "session-fixture",
    )
    create = controller.handle(
        runtime_controller_request(runtime.COMMAND_CREATE, "m15-create", "")
    )
    if create.error:
        raise create.error
    require_create_response(create)

    start = controller.handle(
        runtime_controller_request(
            runtime.COMMAND_START, "m15-start", create.session_id
        )
    )
    if start.error:
        raise start.error
    require_start_stop_response("start", start, create.session_id, "started")

    status = controller.handle(
        runtime_controller_request(
            runtime.COMMAND_STATUS, "m15-status", create.session_id
        )
    )
    if status.error:
        raise status.error
    require_status_response(status, create.session_id)

    session = controller.handle(
        runtime_controller_request(
            runtime.COMMAND_SESSION, "m15-session", create.session_id
        )
    )
    if session.error:
        raise session.error
    require_session_response(session, create.session_id)

    stop = controller.handle(
        runtime_controller_request(runtime.COMMAND_STOP, "m15-stop", create.session_id)
    )
    if stop.error:
        raise stop.error
    require_start_stop_response("stop", stop, create.session_id, "stopped")


def require_create_response(response: Any) -> None:
    if (
        not response.session_id
        or response.state != "requested"
        or not response.registry_version
    ):
        raise RuntimeError("apptheory: microvm controller create response incomplete")


def require_start_stop_response(
    name: str, response: Any, session_id: str, desired_state: str
) -> None:
    if (
        response.session_id != session_id
        or not response.state
        or response.desired_state != desired_state
    ):
        raise RuntimeError(f"apptheory: microvm controller {name} response incomplete")


def require_status_response(response: Any, session_id: str) -> None:
    if (
        response.session_id != session_id
        or not response.lifecycle_state
        or not response.last_transition
    ):
        raise RuntimeError("apptheory: microvm controller status response incomplete")


def require_session_response(response: Any, session_id: str) -> None:
    if (
        response.session_id != session_id
        or not response.tenant_id
        or not response.namespace
        or not response.registry_version
    ):
        raise RuntimeError("apptheory: microvm controller session response incomplete")


def runtime_controller_request(
    command: str, request_id: str, session_id: str
) -> dict[str, Any]:
    request: dict[str, Any] = {
        "command": command,
        "request_id": request_id,
        "tenant_id": "tenant-fixture",
        "namespace": "namespace-fixture",
        "auth_context": {
            "subject": "subject-fixture",
            "tenant_id": "tenant-fixture",
        },
        "session_id": session_id,
    }
    if command == "create":
        request["image_ref"] = "image-fixture"
        request["network_connector_ref"] = "network-fixture"
    return request


def validate_microvm_session_registry(runtime: Any, registry: dict[str, Any]) -> str:
    try:
        runtime.validate_microvm_session_registry_contract(registry)
        exercise_microvm_session_registry(runtime)
        return ""
    except Exception as exc:  # noqa: BLE001
        return str(exc)


def exercise_microvm_session_registry(runtime: Any) -> None:
    record = runtime.MicroVMSessionRecord(
        tenant_id="tenant-fixture",
        namespace="namespace-fixture",
        session_id="session-fixture",
        state="starting",
        desired_state="started",
        endpoint="https://microvm.example.test/session-fixture",
        microvm_id="microvm-fixture",
        provider_id="apptheory.microvm.registry",
        provider_microvm_id="session-fixture",
        provider_state="starting",
        aws_lifecycle_state="starting",
        image_ref="image-fixture",
        network_connector_ref="network-fixture",
        controller_id="controller-fixture",
        created_at=100.0,
        updated_at=160.0,
        last_observed_at=160.0,
        expires_at=3700.0,
        generation=3,
        last_action="start",
        last_command_id="m15-registry",
        auth_subject="subject-fixture",
        metadata={"safe": "ok"},
    )
    registry_record = runtime.microvm_session_record_to_registry_record(record)
    if (
        registry_record.pk
        != runtime.microvm_session_registry_partition_key(
            record.tenant_id, record.namespace
        )
        or registry_record.sk
        != runtime.microvm_session_registry_sort_key(record.session_id)
        or registry_record.ttl != int(record.expires_at)
        or registry_record.endpoint != record.endpoint
        or registry_record.microvm_id != record.microvm_id
        or registry_record.last_action != "start"
    ):
        raise RuntimeError(
            "apptheory: microvm session registry canonical record incomplete"
        )
    round_trip = runtime.microvm_session_from_registry_record(registry_record)
    if (
        round_trip.endpoint != record.endpoint
        or round_trip.microvm_id != record.microvm_id
        or round_trip.last_action != record.last_action
    ):
        raise RuntimeError("apptheory: microvm session registry round trip incomplete")
    # Dual-read migration surface: a canonical write must never carry the pre-M1 key, and the
    # collision witness the M1 fix closed must stay closed. The fallback + lazy re-write path needs a
    # raw pre-M1 item, which the contract runners cannot seed through the public registry surface, so
    # it is pinned by the per-runtime unit tests.
    if registry_record.pk == f"TENANT#{record.tenant_id}#NAMESPACE#{record.namespace}":
        raise RuntimeError(
            "apptheory: microvm session registry canonical write reused the pre-M1 partition key"
        )
    if runtime.microvm_session_registry_partition_key(
        "a", "b#NAMESPACE#c"
    ) == runtime.microvm_session_registry_partition_key("a#NAMESPACE#b", "c"):
        raise RuntimeError(
            "apptheory: microvm session registry partition key collision witness regressed"
        )
    store = runtime.create_memory_microvm_session_registry()
    stored = store.put(record)
    if stored.last_action != "start":
        raise RuntimeError("apptheory: microvm memory registry lost last action")
    client = runtime.create_microvm_registry_client(store, ttl_seconds=1800)
    created = client.create(
        runtime.MicroVMCreateSessionInput(
            request_id="m15-registry-create",
            tenant_id="tenant-fixture",
            namespace="namespace-fixture",
            session_id="session-registry-client",
            image_ref="image-fixture",
            network_connector_ref="network-fixture",
            session_spec=runtime.MicroVMSessionSpec(metadata={"safe": "ok"}),
            controller_id="controller-fixture",
            auth_subject="subject-fixture",
            now=100.0,
        )
    )
    if (
        created.last_action != "create"
        or created.expires_at - created.created_at != 1800
    ):
        raise RuntimeError(
            "apptheory: microvm registry client create record incomplete"
        )
    status = client.status(
        runtime.MicroVMSessionQueryInput(
            request_id="m15-registry-status",
            tenant_id=created.tenant_id,
            namespace=created.namespace,
            session_id=created.session_id,
            auth_subject=created.auth_subject,
        )
    )
    if status.last_action != "create" or status.registry_version != created.generation:
        raise RuntimeError("apptheory: microvm registry client status incomplete")


def missing_strings(required: list[str], got: Any) -> list[str]:
    values = got if isinstance(got, list) else []
    seen = {str(value).strip() for value in values if str(value).strip()}
    return sorted(value for value in required if value not in seen)


def compare_microvm_real_contract_fixture(
    fixture: dict[str, Any],
) -> tuple[bool, str, dict[str, Any], dict[str, Any], _DummyEffectsApp]:
    if "microvm_lifecycle_adapter" in (fixture.get("expect") or {}):
        return compare_microvm_real_lifecycle_adapter_fixture(fixture)
    if "microvm_controller_route" in (fixture.get("expect") or {}):
        return compare_microvm_controller_route_fixture(fixture)
    if "microvm_execution_role" in (fixture.get("expect") or {}):
        return compare_microvm_execution_role_fixture(fixture)
    if "microvm_runtime_logging" in (fixture.get("expect") or {}):
        return compare_microvm_runtime_logging_fixture(fixture)

    actual = validate_microvm_real_contract_fixture(
        (fixture.get("setup") or {}).get("microvm_contract")
    )
    expected = (fixture.get("expect") or {}).get("microvm_contract_validation")
    if not isinstance(expected, dict):
        return (
            False,
            "missing expect.microvm_contract_validation",
            actual,
            {"microvm_contract_validation": None},
            _DummyEffectsApp(),
        )
    if actual == expected:
        return True, "", actual, expected, _DummyEffectsApp()
    return (
        False,
        "microvm_contract_validation mismatch",
        actual,
        expected,
        _DummyEffectsApp(),
    )


def validate_microvm_real_contract_fixture(contract: Any) -> dict[str, Any]:
    if not isinstance(contract, dict):
        return invalid_microvm_contract(
            "m15.microvm.invalid_contract",
            "apptheory: microvm contract fixture missing",
        )

    kind = str(contract.get("kind", "")).strip()
    version = str(contract.get("version", "")).strip()
    if (
        str(contract.get("contract", "")).strip() != MICROVM_CONTRACT_NAME
        or version != "m16.microvm/v1"
    ):
        return invalid_microvm_contract(
            "m15.microvm.invalid_contract",
            "apptheory: microvm contract must be named and versioned",
        )
    if kind not in {"lifecycle", "operation"}:
        return invalid_microvm_contract(
            "m15.microvm.invalid_contract",
            "apptheory: microvm contract kind is unsupported",
        )

    runtime = _load_apptheory_microvm_runtime()
    escape_hatch_error = validate_microvm_escape_hatches(
        runtime, kind, version, contract.get("escape_hatches") or {}
    )
    if escape_hatch_error:
        return escape_hatch_error

    try:
        if kind == "lifecycle":
            runtime.validate_microvm_real_lifecycle_contract(
                contract.get("lifecycle") or {}
            )
        else:
            runtime.validate_microvm_operation_contract(
                contract.get("operation_contract") or {}
            )
    except Exception as exc:  # noqa: BLE001
        return {
            "valid": False,
            "kind": kind,
            "version": version,
            "error_code": str(
                getattr(exc, "code", "m16.microvm.operation_contract_incomplete")
            ),
            "error_message": str(getattr(exc, "message", str(exc))),
        }

    return {"valid": True, "kind": kind, "version": version}


def compare_microvm_real_lifecycle_adapter_fixture(
    fixture: dict[str, Any],
) -> tuple[bool, str, dict[str, Any], dict[str, Any], _DummyEffectsApp]:
    actual = validate_microvm_real_lifecycle_adapter_fixture(
        (fixture.get("setup") or {}).get("microvm_contract")
    )
    expected = (fixture.get("expect") or {}).get("microvm_lifecycle_adapter")
    if not isinstance(expected, dict):
        return (
            False,
            "missing expect.microvm_lifecycle_adapter",
            actual,
            {"microvm_lifecycle_adapter": None},
            _DummyEffectsApp(),
        )
    if actual == expected:
        return True, "", actual, expected, _DummyEffectsApp()
    return (
        False,
        "microvm_lifecycle_adapter mismatch",
        actual,
        expected,
        _DummyEffectsApp(),
    )


def validate_microvm_real_lifecycle_adapter_fixture(contract: Any) -> dict[str, Any]:
    if not isinstance(contract, dict):
        return invalid_microvm_lifecycle_adapter(
            "m15.microvm.invalid_contract",
            "apptheory: microvm contract fixture missing",
        )

    kind = str(contract.get("kind", "")).strip()
    version = str(contract.get("version", "")).strip()
    if (
        str(contract.get("contract", "")).strip() != MICROVM_CONTRACT_NAME
        or version != "m16.microvm/v1"
    ):
        return invalid_microvm_lifecycle_adapter(
            "m15.microvm.invalid_contract",
            "apptheory: microvm contract must be named and versioned",
        )
    if kind != "lifecycle":
        return invalid_microvm_lifecycle_adapter(
            "m15.microvm.invalid_contract",
            "apptheory: microvm lifecycle adapter requires lifecycle contract kind",
        )

    runtime = _load_apptheory_runtime()
    escape_hatch_error = validate_microvm_escape_hatches(
        runtime, kind, version, contract.get("escape_hatches") or {}
    )
    if escape_hatch_error:
        return invalid_microvm_lifecycle_adapter(
            str(escape_hatch_error.get("error_code", "")),
            str(escape_hatch_error.get("error_message", "")),
        )

    lifecycle = contract.get("lifecycle") or {}
    try:
        runtime.validate_microvm_real_lifecycle_contract(lifecycle)
    except Exception as exc:  # noqa: BLE001
        return microvm_lifecycle_adapter_from_error(
            exc, "m16.microvm.lifecycle_incomplete"
        )

    handler_states: list[str] = []

    def record_state(event: Any) -> None:
        handler_states.append(str(getattr(event, "state", "")))

    handlers = {hook: record_state for hook in microvm_real_lifecycle_fixture_hooks()}
    try:
        adapter = runtime.create_microvm_lifecycle_adapter(
            contract=lifecycle, handlers=handlers
        )
    except Exception as exc:  # noqa: BLE001
        return microvm_lifecycle_adapter_from_error(
            exc, "m16.microvm.lifecycle_incomplete"
        )

    state = "requested"
    for hook in ["validate", "run", "ready", "suspend", "resume", "terminate"]:
        result = adapter.handle(
            {
                "request_id": "m16-lifecycle-adapter-fixture",
                "tenant_id": "tenant-fixture",
                "namespace": "namespace-fixture",
                "session_id": "session-fixture",
                "hook": hook,
                "state": state,
            }
        )
        if result.error:
            return invalid_microvm_lifecycle_adapter(
                result.error.code, result.error.message
            )
        state = str(result.state or "")

    failure = adapter.handle(
        {
            "request_id": "m16-lifecycle-adapter-fixture-failure",
            "tenant_id": "tenant-fixture",
            "namespace": "namespace-fixture",
            "session_id": "session-fixture",
            "hook": "failure",
            "state": "running",
        }
    )
    if failure.error:
        return invalid_microvm_lifecycle_adapter(
            failure.error.code, failure.error.message
        )

    return {
        "valid": True,
        "version": version,
        "final_state": state,
        "failure_state": str(failure.state or ""),
        "handler_states": handler_states,
    }


def microvm_real_lifecycle_fixture_hooks() -> list[str]:
    return ["validate", "run", "ready", "suspend", "resume", "terminate", "failure"]


def invalid_microvm_lifecycle_adapter(
    error_code: str, error_message: str
) -> dict[str, Any]:
    return {"valid": False, "error_code": error_code, "error_message": error_message}


def microvm_lifecycle_adapter_from_error(
    exc: Exception, default_code: str
) -> dict[str, Any]:
    return invalid_microvm_lifecycle_adapter(
        str(getattr(exc, "code", default_code)),
        str(getattr(exc, "message", str(exc))),
    )


def compare_microvm_controller_route_fixture(
    fixture: dict[str, Any],
) -> tuple[bool, str, Any, dict[str, Any], _DummyEffectsApp]:
    runtime = _load_apptheory_runtime()
    setup = normalize_microvm_controller_route_setup(
        (fixture.get("setup") or {}).get("microvm_controller_route") or {}
    )
    expected = (fixture.get("expect") or {}).get("microvm_controller_route") or {}
    provider = runtime.create_fake_microvm_provider(now=1_700_000_000.0)
    registry = runtime.create_memory_microvm_session_registry()
    controller = runtime.create_real_microvm_controller(
        provider,
        registry,
        id_generator=lambda: setup["session_id"],
        clock=lambda: 1_700_000_000.0,
        deployment_defaults=setup["deployment_defaults"],
        logging={"disabled": True},
        namespace_claim=setup["namespace_claim"],
    )
    if setup["seed_session"]:
        seeded = controller.handle(microvm_controller_route_run_request(runtime, setup))
        if getattr(seeded, "error", None):
            return (
                False,
                f"seed microvm_controller_route session failed: {seeded.error.message}",
                _empty_route_response(runtime),
                expected,
                _DummyEffectsApp(),
            )

    kwargs: dict[str, Any] = {"tier": "p1"}
    if setup["authenticated"]:
        # The controller route surface binds every request to the verified principal, so
        # an authenticated fixture carries the tenant and namespace claims that authorize
        # it. A fixture that names no claim keeps the identity-only hook and is refused.
        if setup["tenant_claim"] and setup["principal_tenant_id"]:
            claims = {setup["tenant_claim"]: setup["principal_tenant_id"]}
            if setup["namespace_claim"] and setup["principal_namespace_id"]:
                claims[setup["namespace_claim"]] = setup["principal_namespace_id"]
            kwargs["auth_principal_hook"] = lambda _ctx, _claims=dict(claims): runtime.AuthPrincipal(
                identity="subject-1", claims=dict(_claims)
            )
            kwargs["tenant_claim"] = setup["tenant_claim"]
        else:
            kwargs["auth_hook"] = lambda _ctx: "subject-1"
    route_app = runtime.create_app(**kwargs)
    runtime.register_microvm_controller_routes(route_app, controller)

    req = canonicalize_request(
        (fixture.get("input") or {}).get("request") or {},
        (fixture.get("input") or {}).get("context") or {},
    )
    actual = route_app.serve(
        runtime.Request(
            method=req.method,
            path=req.path,
            query=req.query,
            headers=req.headers,
            cookies=req.cookies,
            body=req.body,
            is_base64=req.is_base64,
        )
    )

    ok, reason, _body = compare_microvm_controller_route_expected(expected, actual)
    if not ok:
        return False, reason, actual, expected, _DummyEffectsApp()

    if isinstance(expected.get("registry_token_metadata_count"), int):
        try:
            record = registry.get(
                (setup["tenant_id"], setup["namespace"], setup["session_id"])
            )
        except Exception as exc:  # noqa: BLE001
            return (
                False,
                f"read microvm_controller_route registry record failed: {exc}",
                actual,
                expected,
                _DummyEffectsApp(),
            )
        count = len(getattr(record, "token_metadata", []) or [])
        if count != expected["registry_token_metadata_count"]:
            return (
                False,
                f"registry_token_metadata_count: expected {expected['registry_token_metadata_count']}, got {count}",
                actual,
                expected,
                _DummyEffectsApp(),
            )
        record_text = stable_json(
            asdict(record) if hasattr(record, "__dataclass_fields__") else str(record)
        )
        for forbidden in expected.get("forbidden_body_substrings") or []:
            if forbidden and str(forbidden) in record_text:
                return (
                    False,
                    f"microvm_controller_route registry record contains forbidden substring {forbidden!r}",
                    actual,
                    expected,
                    _DummyEffectsApp(),
                )

    return True, "", actual, expected, _DummyEffectsApp()


def compare_microvm_execution_role_fixture(
    fixture: dict[str, Any],
) -> tuple[bool, str, dict[str, Any], dict[str, Any], _DummyEffectsApp]:
    runtime = _load_apptheory_runtime()
    setup = normalize_microvm_execution_role_setup(
        (fixture.get("setup") or {}).get("microvm_execution_role") or {}
    )
    expected = (fixture.get("expect") or {}).get("microvm_execution_role") or {}
    actual = run_microvm_execution_role_fixture(runtime, setup)
    if actual == expected:
        return True, "", actual, expected, _DummyEffectsApp()
    return (
        False,
        "microvm_execution_role mismatch",
        actual,
        expected,
        _DummyEffectsApp(),
    )


def run_microvm_execution_role_fixture(
    runtime: Any, setup: dict[str, Any]
) -> dict[str, Any]:
    env_key = "APPTHEORY_MICROVM_EXECUTION_ROLE_ARN"
    previous = os.environ.get(env_key)
    if setup["execution_role_arn"]:
        os.environ[env_key] = setup["execution_role_arn"]
    else:
        os.environ.pop(env_key, None)
    try:
        base_provider = runtime.create_fake_microvm_provider(now=1_700_000_000.0)
        provider = _ExecutionRoleRecordingProvider(base_provider)
        registry = runtime.create_memory_microvm_session_registry()
        controller = runtime.create_real_microvm_controller(
            provider,
            registry,
            id_generator=lambda: setup["session_id"],
            clock=lambda: 1_700_000_000.0,
            logging={"disabled": True},
        )
        response = controller.handle(
            microvm_controller_route_run_request(runtime, setup)
        )
        if getattr(response, "error", None):
            return {
                "valid": False,
                "error_code": str(response.error.code or ""),
                "error_message": str(response.error.message or ""),
            }
        return {
            "valid": True,
            "session_id": str(response.session_id or ""),
            "state": str(response.state or ""),
            "provider_execution_role_arn": provider.execution_role_arn,
        }
    except Exception as exc:  # noqa: BLE001
        return {
            "valid": False,
            "error_code": str(getattr(exc, "code", "")),
            "error_message": str(getattr(exc, "message", str(exc))),
        }
    finally:
        if previous is None:
            os.environ.pop(env_key, None)
        else:
            os.environ[env_key] = previous


class _ExecutionRoleRecordingProvider:
    def __init__(self, base_provider: Any) -> None:
        self._base_provider = base_provider
        self.execution_role_arn = ""

    def run(self, input_: Any) -> Any:
        if isinstance(input_, dict):
            self.execution_role_arn = str(input_.get("execution_role_arn") or "")
        else:
            self.execution_role_arn = str(
                getattr(input_, "execution_role_arn", "") or ""
            )
        return self._base_provider.run(input_)

    def __getattr__(self, name: str) -> Any:
        return getattr(self._base_provider, name)


def normalize_microvm_execution_role_setup(setup: dict[str, Any]) -> dict[str, Any]:
    tenant_id = str(setup.get("tenant_id") or "tenant-1").strip() or "tenant-1"
    namespace = str(setup.get("namespace") or "namespace-1").strip() or "namespace-1"
    session_id = (
        str(setup.get("session_id") or "fixture-session").strip() or "fixture-session"
    )
    return {
        "tenant_id": tenant_id,
        "namespace": namespace,
        "session_id": session_id,
        "execution_role_arn": str(setup.get("execution_role_arn") or "").strip(),
    }


def compare_microvm_runtime_logging_fixture(
    fixture: dict[str, Any],
) -> tuple[bool, str, dict[str, Any], dict[str, Any], _DummyEffectsApp]:
    runtime = _load_apptheory_runtime()
    setup = (fixture.get("setup") or {}).get("microvm_runtime_logging") or {}
    cases = setup.get("cases") if isinstance(setup.get("cases"), list) else []
    expected = (fixture.get("expect") or {}).get("microvm_runtime_logging") or {}
    actual = {
        "cases": [
            run_microvm_runtime_logging_case(
                runtime, case if isinstance(case, dict) else {}, index
            )
            for index, case in enumerate(cases)
        ]
    }
    if actual == expected:
        return True, "", actual, expected, _DummyEffectsApp()
    return (
        False,
        "microvm_runtime_logging mismatch",
        actual,
        expected,
        _DummyEffectsApp(),
    )


def run_microvm_runtime_logging_case(
    runtime: Any, fixture_case: dict[str, Any], index: int
) -> dict[str, Any]:
    logging_env = "APPTHEORY_MICROVM_LOGGING"
    role_env = "APPTHEORY_MICROVM_EXECUTION_ROLE_ARN"
    previous_logging = os.environ.get(logging_env)
    previous_role = os.environ.get(role_env)
    if "logging" in fixture_case:
        os.environ[logging_env] = json.dumps(
            fixture_case["logging"], separators=(",", ":")
        )
    else:
        os.environ.pop(logging_env, None)
    execution_role_arn = str(fixture_case.get("execution_role_arn") or "").strip()
    if execution_role_arn:
        os.environ[role_env] = execution_role_arn
    else:
        os.environ.pop(role_env, None)
    name = str(fixture_case.get("name") or "")
    try:
        base_provider = runtime.create_fake_microvm_provider(now=1_700_000_000.0)
        provider = _RuntimeLoggingRecordingProvider(base_provider)
        session_id = f"logging-session-{index + 1}"
        controller = runtime.create_real_microvm_controller(
            provider,
            runtime.create_memory_microvm_session_registry(),
            id_generator=lambda: session_id,
            clock=lambda: 1_700_000_000.0,
        )
        response = controller.handle(
            microvm_controller_route_run_request(
                runtime,
                {
                    "tenant_id": "tenant-1",
                    "namespace": "namespace-1",
                    "session_id": session_id,
                },
            )
        )
        if getattr(response, "error", None):
            return {
                "name": name,
                "valid": False,
                "error_code": str(response.error.code or ""),
                "error_message": str(response.error.message or ""),
            }
        return {
            "name": name,
            "valid": True,
            "session_id": str(response.session_id or ""),
            "state": str(response.state or ""),
            "provider_logging": provider.logging,
        }
    except Exception as exc:  # noqa: BLE001
        return {
            "name": name,
            "valid": False,
            "error_code": str(getattr(exc, "code", "")),
            "error_message": str(getattr(exc, "message", str(exc))),
        }
    finally:
        if previous_logging is None:
            os.environ.pop(logging_env, None)
        else:
            os.environ[logging_env] = previous_logging
        if previous_role is None:
            os.environ.pop(role_env, None)
        else:
            os.environ[role_env] = previous_role


class _RuntimeLoggingRecordingProvider:
    def __init__(self, base_provider: Any) -> None:
        self._base_provider = base_provider
        self.logging: dict[str, Any] = {}

    def run(self, input_: Any) -> Any:
        logging = getattr(input_, "logging", None)
        cloud_watch = getattr(logging, "cloud_watch", None)
        if cloud_watch is not None:
            self.logging = {
                "cloud_watch": {
                    **(
                        {"log_group": str(getattr(cloud_watch, "log_group", "") or "")}
                        if getattr(cloud_watch, "log_group", "")
                        else {}
                    ),
                    **(
                        {
                            "log_stream": str(
                                getattr(cloud_watch, "log_stream", "") or ""
                            )
                        }
                        if getattr(cloud_watch, "log_stream", "")
                        else {}
                    ),
                }
            }
        else:
            self.logging = {"disabled": bool(getattr(logging, "disabled", False))}
        return self._base_provider.run(input_)

    def __getattr__(self, name: str) -> Any:
        return getattr(self._base_provider, name)


def normalize_microvm_controller_route_setup(setup: dict[str, Any]) -> dict[str, Any]:
    tenant_id = str(setup.get("tenant_id") or "tenant-1").strip() or "tenant-1"
    namespace = str(setup.get("namespace") or "namespace-1").strip() or "namespace-1"
    session_id = (
        str(setup.get("session_id") or "fixture-session").strip() or "fixture-session"
    )
    return {
        "authenticated": setup.get("authenticated") is True,
        "seed_session": setup.get("seed_session") is True,
        "tenant_id": tenant_id,
        "namespace": namespace,
        "session_id": session_id,
        "tenant_claim": str(setup.get("tenant_claim") or "").strip(),
        "principal_tenant_id": str(setup.get("principal_tenant_id") or "").strip(),
        "namespace_claim": str(setup.get("namespace_claim") or "").strip(),
        "principal_namespace_id": str(setup.get("principal_namespace_id") or "").strip(),
        "deployment_defaults": normalize_microvm_deployment_defaults(
            setup.get("deployment_defaults") or {}
        ),
    }


def normalize_microvm_deployment_defaults(setup: dict[str, Any]) -> dict[str, Any]:
    return {
        "image_ref": str(setup.get("image_ref") or "").strip(),
        "network_connector_ref": str(setup.get("network_connector_ref") or "").strip(),
        "ingress_network_connector_refs": _string_list(
            setup.get("ingress_network_connector_refs") or []
        ),
        "egress_network_connector_refs": _string_list(
            setup.get("egress_network_connector_refs") or []
        ),
    }


def _string_list(values: Any) -> list[str]:
    if not isinstance(values, list):
        return []
    return [trimmed for value in values if (trimmed := str(value or "").strip())]


def microvm_controller_route_run_request(
    runtime: Any, setup: dict[str, Any]
) -> dict[str, Any]:
    return {
        "command": runtime.COMMAND_RUN,
        "request_id": "req-m16-route-seed",
        "tenant_id": setup["tenant_id"],
        "namespace": setup["namespace"],
        "auth_context": {
            "subject": "subject-1",
            "tenant_id": setup["tenant_id"],
            "namespace": setup["namespace"],
        },
        "image_ref": "image-ref",
        "image_version": "1",
        "network_connector_ref": "network-ref",
        "session_spec": {"metadata": {"safe": "ok"}},
    }


def compare_microvm_controller_route_expected(
    expected: dict[str, Any], actual: Any
) -> tuple[bool, str, dict[str, Any]]:
    if expected.get("status") != actual.status:
        return (
            False,
            f"status: expected {expected.get('status')}, got {actual.status}",
            {},
        )
    text = actual.body.decode("utf-8")
    for required in expected.get("body_contains") or []:
        if required and str(required) not in text:
            return (
                False,
                f"microvm_controller_route body missing substring {required!r}",
                {},
            )
    for forbidden in expected.get("forbidden_body_substrings") or []:
        if forbidden and str(forbidden) in text:
            return (
                False,
                f"microvm_controller_route body contains forbidden substring {forbidden!r}",
                {},
            )
    try:
        body = json.loads(text) if text.strip() else {}
    except Exception:  # noqa: BLE001
        return False, "microvm_controller_route response json mismatch", {}
    for expected_field in [
        "command",
        "tenant_id",
        "namespace",
        "session_id",
        "state",
        "token_type",
    ]:
        if expected.get(expected_field) and body.get(expected_field) != expected.get(
            expected_field
        ):
            return (
                False,
                f"{expected_field}: expected {expected.get(expected_field)!r}, got {body.get(expected_field)!r}",
                body,
            )
    if expected.get("scope") and body.get("scope", []) != expected.get("scope"):
        return (
            False,
            f"scope: expected {expected.get('scope')!r}, got {body.get('scope', [])!r}",
            body,
        )
    if expected.get("error_code") and microvm_controller_route_error_code(
        body
    ) != expected.get("error_code"):
        return (
            False,
            f"error_code: expected {expected.get('error_code')!r}, got {microvm_controller_route_error_code(body)!r}",
            body,
        )
    return True, "", body


def microvm_controller_route_error_code(body: dict[str, Any]) -> str:
    error = body.get("error")
    if not isinstance(error, dict):
        return ""
    return str(error.get("code") or "")


def _empty_route_response(runtime: Any) -> Any:
    return runtime.Response(status=0, headers={}, cookies=[], body=b"", is_base64=False)


def _load_apptheory_microvm_runtime() -> Any:
    repo_root = Path(__file__).resolve().parents[3]
    sys.path.insert(0, str(repo_root / "py" / "src"))
    import importlib

    return importlib.import_module("apptheory.microvm")


def expects_setup_error(fixture: dict[str, Any]) -> bool:
    expect_obj = fixture.get("expect", {}) or {}
    input_obj = fixture.get("input", {}) or {}
    return (
        "error" in expect_obj
        and "response" not in expect_obj
        and "output_json" not in expect_obj
        and not input_obj.get("request")
        and not input_obj.get("aws_event")
    )


def _route_handler_for_registration(
    runtime: Any, route: dict[str, Any], effects: Any | None = None
) -> Any | None:
    name = str(route.get("handler") or "").strip()
    if not name:
        return None
    handler = _built_in_apptheory_handler(runtime, name, effects)
    if handler is None:
        raise RuntimeError(f"unknown handler {name!r}")
    return handler


def compare_setup_error(
    fixture: dict[str, Any],
    actual_error: Exception | None,
) -> tuple[bool, str, CanonicalResponse, dict[str, Any], FixtureApp]:
    expected = (fixture.get("expect", {}) or {}).get("error") or {}
    if actual_error is None:
        return (
            False,
            "expected setup error, got none",
            None,
            expected,
            _DummyEffectsApp(),
        )

    actual = {
        "code": str(getattr(actual_error, "code", "") or "").strip(),
        "message": str(getattr(actual_error, "message", "") or str(actual_error)),
        "status_code": int(getattr(actual_error, "status_code", 0) or 0),
    }
    expected_code = str(expected.get("code") or "").strip()
    if expected_code and actual["code"] != expected_code:
        return False, "setup error code mismatch", actual, expected, _DummyEffectsApp()
    expected_status_code = int(expected.get("status_code") or 0)
    if expected_status_code and actual["status_code"] != expected_status_code:
        return (
            False,
            "setup error status_code mismatch",
            actual,
            expected,
            _DummyEffectsApp(),
        )
    expected_message = str(expected.get("message") or "")
    if expected_message and expected_message not in actual["message"]:
        return (
            False,
            "setup error message mismatch",
            actual,
            expected,
            _DummyEffectsApp(),
        )
    return True, "", {}, expected, _DummyEffectsApp()


class _MCPFixedIdGenerator:
    def __init__(self, id: str) -> None:
        self.id = str(id)

    def new_id(self) -> str:
        return self.id


class _MCPSequenceIdGenerator:
    def __init__(self, ids: list[str], fallback: str) -> None:
        self.ids = [str(v) for v in ids]
        self.fallback = str(fallback)
        self.next = 0

    def new_id(self) -> str:
        if self.next < len(self.ids):
            value = self.ids[self.next].strip()
            self.next += 1
            if value:
                return value
        else:
            self.next += 1
        return f"{self.fallback}-{self.next}"


def _mcp_iso_from_unix_ms(ms: Any, fallback: str = "1970-01-01T00:00:00Z") -> str:
    try:
        value = int(ms or 0)
    except Exception:  # noqa: BLE001
        value = 0
    if value <= 0:
        return fallback
    seconds, millis = divmod(value, 1000)
    return (
        dt.datetime.fromtimestamp(seconds, tz=dt.UTC)
        .replace(microsecond=millis * 1000)
        .isoformat(timespec="milliseconds")
        .replace("+00:00", "Z")
        .replace(".000Z", "Z")
    )


def _mcp_time_from_unix_ms(ms: Any, fallback: dt.datetime) -> dt.datetime:
    try:
        value = int(ms or 0)
    except Exception:  # noqa: BLE001
        value = 0
    if value <= 0:
        return fallback
    seconds, millis = divmod(value, 1000)
    return dt.datetime.fromtimestamp(seconds, tz=dt.UTC).replace(
        microsecond=millis * 1000
    )


class _FixtureMCPTaskStore:
    def __init__(self, runtime: Any, config: dict[str, Any]) -> None:
        self.runtime = runtime
        self.sessions: dict[str, dict[str, Any]] = {}
        self.create_time = _mcp_iso_from_unix_ms(
            config.get("clock_unix_ms"), "2026-03-03T12:00:00Z"
        )
        self.update_time = _mcp_iso_from_unix_ms(
            config.get("update_clock_unix_ms"), "2026-03-03T12:00:01Z"
        )

    def _clone(self, value: Any) -> Any:
        return json.loads(json.dumps(_mcp_public_json(value), separators=(",", ":")))

    def _record(self, session_id: str, task_id: str) -> dict[str, Any] | None:
        return self.sessions.get(str(session_id or "").strip(), {}).get(
            str(task_id or "").strip()
        )

    def create(self, task: Any) -> Any:
        record = self._clone(task)
        record["sessionId"] = str(
            record.get("sessionId") or record.get("session_id") or ""
        ).strip()
        task_obj = record.setdefault("task", {})
        task_obj["taskId"] = str(
            task_obj.get("taskId") or task_obj.get("task_id") or ""
        ).strip()
        if not record["sessionId"]:
            raise RuntimeError("missing session id")
        if not task_obj["taskId"]:
            raise RuntimeError("missing task id")
        task_obj["createdAt"] = self.create_time
        task_obj["lastUpdatedAt"] = self.create_time
        session = self.sessions.setdefault(record["sessionId"], {})
        if task_obj["taskId"] in session:
            raise RuntimeError("task already exists")
        session[task_obj["taskId"]] = self._clone(record)
        return self.runtime.McpTaskRecord(
            session_id=record["sessionId"],
            method=record.get("method", ""),
            tool_name=record.get("toolName", ""),
            task=self.runtime.McpTask(
                task_id=task_obj["taskId"],
                status=task_obj.get("status", "working"),
                created_at=task_obj.get("createdAt", ""),
                last_updated_at=task_obj.get("lastUpdatedAt", ""),
                ttl=int(task_obj.get("ttl") or 0),
                poll_interval=task_obj.get("pollInterval"),
            ),
            result=record.get("result"),
            error=record.get("error"),
        )

    def get(self, lookup: Any) -> Any:
        record = self._record(
            getattr(lookup, "session_id", "") or getattr(lookup, "sessionId", ""),
            getattr(lookup, "task_id", "") or getattr(lookup, "taskId", ""),
        )
        if record is None:
            raise self.runtime.McpTaskNotFoundError()
        return self.create_record_from_json(record)

    def update(self, task: Any) -> Any:
        record = self._clone(task)
        session_id = str(
            record.get("sessionId") or record.get("session_id") or ""
        ).strip()
        task_obj = record.setdefault("task", {})
        task_id = str(task_obj.get("taskId") or task_obj.get("task_id") or "").strip()
        existing = self._record(session_id, task_id)
        if existing is None:
            raise self.runtime.McpTaskNotFoundError()
        if str(existing.get("task", {}).get("status") or "") in {
            "completed",
            "failed",
            "canceled",
        }:
            raise self.runtime.McpTaskTerminalError()
        task_obj["createdAt"] = existing.get("task", {}).get("createdAt", "")
        task_obj["lastUpdatedAt"] = self.update_time
        normalized = {
            "sessionId": session_id,
            "method": record.get("method", ""),
            "toolName": record.get("toolName") or record.get("tool_name") or "",
            "task": task_obj,
        }
        if "result" in record:
            normalized["result"] = record["result"]
        if record.get("error") is not None:
            normalized["error"] = record["error"]
        self.sessions[session_id][task_id] = self._clone(normalized)
        return self.create_record_from_json(normalized)

    def list(self, request: Any) -> Any:
        session_id = str(
            getattr(request, "session_id", "")
            or getattr(request, "sessionId", "")
            or (request.get("session_id") if isinstance(request, dict) else "")
            or (request.get("sessionId") if isinstance(request, dict) else "")
            or ""
        ).strip()
        session = self.sessions.get(session_id)
        if not session:
            return self.runtime.McpTaskListResult(tasks=[])
        limit = int(
            getattr(request, "limit", 0)
            or (request.get("limit") if isinstance(request, dict) else 0)
            or 0
        )
        records = sorted(
            session.values(),
            key=lambda r: (
                str(r.get("task", {}).get("createdAt") or ""),
                str(r.get("task", {}).get("taskId") or ""),
            ),
        )
        if limit <= 0 or limit > len(records):
            limit = len(records)
        return self.runtime.McpTaskListResult(
            tasks=[
                self.create_task_from_json(record.get("task", {}))
                for record in records[:limit]
            ]
        )

    def cancel(self, lookup: Any) -> Any:
        session_id = str(
            getattr(lookup, "session_id", "")
            or getattr(lookup, "sessionId", "")
            or (lookup.get("session_id") if isinstance(lookup, dict) else "")
            or (lookup.get("sessionId") if isinstance(lookup, dict) else "")
            or ""
        ).strip()
        task_id = str(
            getattr(lookup, "task_id", "")
            or getattr(lookup, "taskId", "")
            or (lookup.get("task_id") if isinstance(lookup, dict) else "")
            or (lookup.get("taskId") if isinstance(lookup, dict) else "")
            or ""
        ).strip()
        record = self._record(session_id, task_id)
        if record is None:
            raise self.runtime.McpTaskNotFoundError()
        if str(record.get("task", {}).get("status") or "") in {
            "completed",
            "failed",
            "canceled",
        }:
            raise self.runtime.McpTaskTerminalError()
        record["task"]["status"] = "canceled"
        record["task"]["statusMessage"] = "task canceled"
        record["task"]["lastUpdatedAt"] = self.update_time
        record["error"] = {"code": -32000, "message": "task canceled"}
        return self.create_record_from_json(record)

    def delete_session(self, session_id: str) -> None:
        self.sessions.pop(str(session_id or "").strip(), None)

    def create_task_from_json(self, task: dict[str, Any]) -> Any:
        return self.runtime.McpTask(
            task_id=str(task.get("taskId") or ""),
            status=str(task.get("status") or "working"),
            status_message=str(task.get("statusMessage") or ""),
            created_at=str(task.get("createdAt") or ""),
            last_updated_at=str(task.get("lastUpdatedAt") or ""),
            ttl=int(task.get("ttl") or 0),
            poll_interval=task.get("pollInterval"),
        )

    def create_record_from_json(self, record: dict[str, Any]) -> Any:
        return self.runtime.McpTaskRecord(
            session_id=str(record.get("sessionId") or ""),
            method=str(record.get("method") or ""),
            tool_name=str(record.get("toolName") or ""),
            task=self.create_task_from_json(record.get("task") or {}),
            result=record.get("result"),
            error=record.get("error"),
        )


def _mcp_public_json(value: Any) -> Any:
    if isinstance(value, (str, int, float, bool)) or value is None:
        return value
    if isinstance(value, bytes):
        return value.decode("utf-8")
    if isinstance(value, list):
        return [_mcp_public_json(v) for v in value]
    if isinstance(value, dict):
        return {
            _mcp_json_key(k): _mcp_public_json(v)
            for k, v in value.items()
            if v is not None and v != ""
        }
    if hasattr(value, "__dataclass_fields__"):
        out: dict[str, Any] = {}
        mapping = {
            "session_id": "sessionId",
            "tool_name": "toolName",
            "task_id": "taskId",
            "status_message": "statusMessage",
            "created_at": "createdAt",
            "last_updated_at": "lastUpdatedAt",
            "poll_interval": "pollInterval",
            "next_cursor": "nextCursor",
            "is_error": "isError",
            "structured_content": "structuredContent",
        }
        for name in getattr(value, "__dataclass_fields__", {}):
            raw = getattr(value, name)
            if raw is None or raw == "":
                continue
            out[mapping.get(name, name)] = _mcp_public_json(raw)
        return out
    if hasattr(value, "__dict__"):
        return _mcp_public_json(vars(value))
    return value


def _mcp_json_key(key: Any) -> str:
    mapping = {
        "session_id": "sessionId",
        "tool_name": "toolName",
        "task_id": "taskId",
        "status_message": "statusMessage",
        "created_at": "createdAt",
        "last_updated_at": "lastUpdatedAt",
        "poll_interval": "pollInterval",
        "next_cursor": "nextCursor",
        "is_error": "isError",
        "structured_content": "structuredContent",
    }
    return mapping.get(str(key), str(key))


def _fixture_mcp_message_arg(args: Any) -> str:
    payload = args if isinstance(args, dict) else {}
    message = str(payload.get("message") or "").strip()
    if not message:
        raise RuntimeError("missing message")
    return message


def _fixture_mcp_tool_handler(name: str):
    resolved = str(name or "").strip()
    if resolved == "echo_text":
        return lambda args, _context: {
            "content": [{"type": "text", "text": _fixture_mcp_message_arg(args)}]
        }
    if resolved == "fail_error":

        def fail(_args: Any, _context: Any) -> Any:
            raise RuntimeError("fixture tool failed")

        return fail
    if resolved == "task_echo":

        def task_echo(args: Any, _context: Any) -> dict[str, Any]:
            message = _fixture_mcp_message_arg(args)
            return {
                "content": [{"type": "text", "text": message}],
                "structuredContent": {"message": message},
            }

        return task_echo
    if resolved == "input_required":

        def input_required(args: Any, context: Any) -> dict[str, Any]:
            message = _fixture_mcp_message_arg(args)
            if str(
                getattr(context, "request_state", "")
            ) == f"confirm-{message}" and "confirmation" in dict(
                getattr(context, "input_responses", {}) or {}
            ):
                return {"content": [{"type": "text", "text": f"confirmed {message}"}]}
            return {
                "content": [],
                "resultType": "input_required",
                "inputRequests": {
                    "confirmation": {
                        "method": "elicitation/create",
                        "params": {
                            "message": f"Confirm {message}",
                            "requestedSchema": {
                                "type": "object",
                                "properties": {"confirmed": {"type": "boolean"}},
                                "required": ["confirmed"],
                            },
                        },
                    }
                },
                "requestState": f"confirm-{message}",
            }

        return input_required
    if resolved == "input_required_extension":

        def input_required_extension(args: Any, _context: Any) -> dict[str, Any]:
            message = _fixture_mcp_message_arg(args)
            return {
                "content": [],
                "resultType": "input_required",
                "inputRequests": {
                    "approval": {
                        "method": "com.example/review/approve",
                        "params": {"message": f"Review {message}"},
                    }
                },
                "requestState": f"review-{message}",
            }

        return input_required_extension
    raise RuntimeError(f"unknown mcp tool handler {name!r}")


def _fixture_mcp_streaming_tool_handler(name: str):
    resolved = str(name or "").strip()
    if resolved == "stream_progress":

        def stream_progress(args: Any, emit: Any, _context: Any) -> dict[str, Any]:
            message = _fixture_mcp_message_arg(args)
            emit({"data": {"seq": 1, "total": 2, "message": "half"}})
            emit({"data": {"seq": 2, "total": 2, "message": "done"}})
            return {"content": [{"type": "text", "text": message}]}

        return stream_progress
    raise RuntimeError(f"unknown mcp streaming tool handler {name!r}")


def _register_fixture_mcp_tool(server: Any, tool: dict[str, Any]) -> None:
    definition: dict[str, Any] = {
        "name": str(tool.get("name") or ""),
        "inputSchema": tool.get("input_schema") or {},
    }
    if tool.get("title"):
        definition["title"] = str(tool.get("title"))
    if tool.get("description"):
        definition["description"] = str(tool.get("description"))
    if "output_schema" in tool:
        definition["outputSchema"] = tool.get("output_schema")
    if tool.get("task_support"):
        definition["execution"] = {"taskSupport": str(tool.get("task_support"))}
    if tool.get("streaming"):
        server.registry().register_streaming_tool(
            definition,
            _fixture_mcp_streaming_tool_handler(str(tool.get("handler") or "")),
        )
        return
    server.registry().register_tool(
        definition, _fixture_mcp_tool_handler(str(tool.get("handler") or ""))
    )


def _register_fixture_mcp_resource(server: Any, resource: dict[str, Any]) -> None:
    contents = []
    for content in resource.get("contents") or []:
        item = {"uri": str(content.get("uri") or "")}
        if content.get("mime_type"):
            item["mimeType"] = str(content.get("mime_type"))
        if content.get("text"):
            item["text"] = str(content.get("text"))
        if content.get("blob"):
            item["blob"] = str(content.get("blob"))
        contents.append(item)
    definition = {
        "uri": str(resource.get("uri") or ""),
        "name": str(resource.get("name") or ""),
    }
    if resource.get("title"):
        definition["title"] = str(resource.get("title"))
    if resource.get("description"):
        definition["description"] = str(resource.get("description"))
    if resource.get("mime_type"):
        definition["mimeType"] = str(resource.get("mime_type"))
    if resource.get("size"):
        definition["size"] = int(resource.get("size") or 0)
    server.resources().register_resource(
        definition, lambda _ctx, values=contents: [dict(v) for v in values]
    )


def _register_fixture_mcp_resource_template(
    server: Any, template: dict[str, Any]
) -> None:
    definition = {
        "uriTemplate": str(template.get("uri_template") or ""),
        "name": str(template.get("name") or ""),
    }
    if template.get("title"):
        definition["title"] = str(template.get("title"))
    if template.get("description"):
        definition["description"] = str(template.get("description"))
    if template.get("mime_type"):
        definition["mimeType"] = str(template.get("mime_type"))
    server.resources().register_resource_template(definition)


def _fixture_mcp_prompt_handler(name: str):
    if str(name or "").strip() == "render_greeting":

        def render(args: Any) -> dict[str, Any]:
            payload = args if isinstance(args, dict) else {}
            name_arg = str(payload.get("name") or "").strip() or "friend"
            return {
                "description": "Rendered greeting",
                "messages": [
                    {
                        "role": "user",
                        "content": {"type": "text", "text": f"Hello, {name_arg}."},
                    }
                ],
            }

        return render
    raise RuntimeError(f"unknown mcp prompt handler {name!r}")


def _register_fixture_mcp_prompt(server: Any, prompt: dict[str, Any]) -> None:
    definition = {"name": str(prompt.get("name") or "")}
    if prompt.get("title"):
        definition["title"] = str(prompt.get("title"))
    if prompt.get("description"):
        definition["description"] = str(prompt.get("description"))
    definition["arguments"] = []
    for arg in prompt.get("arguments") or []:
        out = {"name": str(arg.get("name") or "")}
        if arg.get("title"):
            out["title"] = str(arg.get("title"))
        if arg.get("description"):
            out["description"] = str(arg.get("description"))
        if arg.get("required"):
            out["required"] = True
        definition["arguments"].append(out)
    server.prompts().register_prompt(
        definition, _fixture_mcp_prompt_handler(str(prompt.get("handler") or ""))
    )


def _new_fixture_mcp_server(runtime: Any, setup: dict[str, Any]) -> Any:
    server_config = setup.get("server") or {}
    id_generator = _MCPSequenceIdGenerator(setup.get("id_sequence") or [], "mcp-id")
    stream_id_generator = _MCPSequenceIdGenerator(
        setup.get("stream_id_sequence") or [], "mcp-stream"
    )
    session_seed = []
    for seed in (setup.get("session_store") or {}).get("seed") or []:
        session_seed.append(
            runtime.McpSession(
                id=str(seed.get("id") or ""),
                created_at=_mcp_iso_from_unix_ms(seed.get("created_unix_ms")),
                expires_at=_mcp_iso_from_unix_ms(seed.get("expires_unix_ms"), ""),
                data=dict(seed.get("data") or {}),
            )
        )
    fixed_clock = runtime.ManualClock(dt.datetime.fromtimestamp(1700000000, tz=dt.UTC))
    options: dict[str, Any] = {
        "id_generator": id_generator,
        "clock": fixed_clock,
        "session_store": runtime.MemoryMcpSessionStore(
            clock=fixed_clock, seed=session_seed
        ),
        "stream_store": runtime.MemoryMcpStreamStore(id_generator=stream_id_generator),
    }
    if server_config.get("extension_capabilities"):
        options["extension_capabilities"] = server_config["extension_capabilities"]
    if "include_server_info_metadata" in server_config:
        options["include_server_info_metadata"] = bool(
            server_config["include_server_info_metadata"]
        )
    if "initial_session_listener_enabled" in server_config:
        options["initial_session_listener_enabled"] = bool(
            server_config["initial_session_listener_enabled"]
        )
    if "declined_get_validation_first" in server_config:
        options["declined_get_validation_first"] = bool(
            server_config["declined_get_validation_first"]
        )
    if server_config.get("cacheable_results"):
        options["cacheable_results"] = server_config["cacheable_results"]
    task_runtime = setup.get("task_runtime") or {}
    if task_runtime.get("enabled"):
        task_clock = runtime.ManualClock(
            _mcp_time_from_unix_ms(
                task_runtime.get("clock_unix_ms"),
                dt.datetime(2026, 3, 3, 12, 0, tzinfo=dt.UTC),
            )
        )
        options["clock"] = task_clock
        options["task_runtime"] = runtime.McpTaskRuntimeOptions(
            store=_FixtureMCPTaskStore(runtime, task_runtime),
            default_ttl_ms=int(task_runtime.get("default_ttl_ms") or 0),
            max_ttl_ms=int(task_runtime.get("max_ttl_ms") or 0),
            poll_interval_ms=int(task_runtime.get("poll_interval_ms") or 0),
            list_limit=int(task_runtime.get("list_limit") or 0),
            model_immediate_response=str(
                task_runtime.get("model_immediate_response") or ""
            ),
        )
    server = runtime.create_mcp_server(
        str(server_config.get("name") or "").strip() or "AppTheoryContractMCP",
        str(server_config.get("version") or "").strip() or "sp09",
        options,
    )
    for tool in setup.get("tools") or []:
        _register_fixture_mcp_tool(server, tool)
    for resource in setup.get("resources") or []:
        _register_fixture_mcp_resource(server, resource)
    for template in setup.get("resource_templates") or []:
        _register_fixture_mcp_resource_template(server, template)
    for prompt in setup.get("prompts") or []:
        _register_fixture_mcp_prompt(server, prompt)
    return server


def _mcp_request_from_step(runtime: Any, step: dict[str, Any]) -> Any:
    req = step.get("request") or {}
    return runtime.Request(
        method=str(req.get("method") or ""),
        path=str(req.get("path") or "/"),
        headers=canonicalize_headers(req.get("headers") or {}),
        query=req.get("query") or {},
        body=decode_fixture_body(req.get("body")),
        is_base64=bool(req.get("is_base64")),
    )


def _mcp_collect_response(resp: Any) -> dict[str, Any]:
    chunks: list[bytes] = []
    if getattr(resp, "body", b""):
        chunks.append(bytes(resp.body))
    if getattr(resp, "body_stream", None) is not None:
        for chunk in resp.body_stream:
            chunks.append(bytes(chunk or b""))
    body = b"".join(chunks)
    return {
        "status": int(getattr(resp, "status", 0) or 0),
        "headers": canonicalize_headers(getattr(resp, "headers", {}) or {}),
        "cookies": list(getattr(resp, "cookies", []) or []),
        "body": body,
        "is_base64": bool(getattr(resp, "is_base64", False)),
        "sse_frames": _parse_mcp_sse_frames(body),
    }


def _parse_mcp_sse_frames(body: bytes) -> list[dict[str, str]]:
    text = body.decode("utf-8")
    if "data: " not in text and "id: " not in text:
        return []
    frames: list[dict[str, str]] = []
    for raw_chunk in text.split("\n\n"):
        chunk = raw_chunk.strip("\n")
        if not chunk.strip():
            continue
        frame: dict[str, str] = {"id": "", "data": ""}
        data_lines: list[str] = []
        for line in chunk.split("\n"):
            if line.startswith(":"):
                continue
            if line.startswith("id: "):
                frame["id"] = line[4:].strip()
            elif line.startswith("event: "):
                frame["event"] = line[7:].strip()
            elif line.startswith("data: "):
                data_lines.append(line[6:])
        frame["data"] = "\n".join(data_lines)
        frames.append(frame)
    return frames


def _compare_mcp_step(
    expected: dict[str, Any], actual: dict[str, Any]
) -> tuple[bool, str]:
    if int(expected.get("status") or 0) != actual["status"]:
        return (
            False,
            f"status: expected {expected.get('status')}, got {actual['status']}",
        )
    if bool(expected.get("is_base64")) != bool(actual.get("is_base64")):
        return False, "is_base64 mismatch"
    if (expected.get("cookies") or []) != (actual.get("cookies") or []):
        return False, "cookies mismatch"
    if not compare_headers(expected.get("headers"), actual.get("headers")):
        return False, "headers mismatch"
    expected_sse_frames = expected.get("sse_frames")
    if isinstance(expected_sse_frames, list):
        if expected_sse_frames != actual.get("sse_frames"):
            return False, "sse_frames mismatch"
        return True, ""
    if "body_json" in expected:
        try:
            actual_json = json.loads(actual.get("body", b"").decode("utf-8"))
        except Exception:  # noqa: BLE001
            return False, "body_json mismatch"
        if expected.get("body_json") != actual_json:
            return False, "body_json mismatch"
    if "body_json" in expected and expected.get("body") is None:
        return True, ""
    expected_body = (
        decode_fixture_body(expected.get("body"))
        if expected.get("body") is not None
        else b""
    )
    if expected_body != actual.get("body", b""):
        return False, "body mismatch"
    return True, ""


def run_fixture_mcp(
    fixture: dict[str, Any],
) -> tuple[bool, str, Any, Any, _DummyEffectsApp]:
    runtime = _load_apptheory_runtime()
    detections = ((fixture.get("input") or {}).get("mcp") or {}).get("detections") or []
    expected_detections = ((fixture.get("expect") or {}).get("mcp") or {}).get(
        "detections"
    ) or []
    if len(detections) != len(expected_detections):
        return (
            False,
            "mcp detections length mismatch",
            {"detections": len(detections)},
            {"detections": len(expected_detections)},
            _DummyEffectsApp(),
        )
    for idx, detection in enumerate(detections):
        expected = expected_detections[idx]
        if str(detection.get("name") or "") != str(expected.get("name") or ""):
            return (
                False,
                f"detection {idx} name mismatch",
                detection.get("name"),
                expected.get("name"),
                _DummyEffectsApp(),
            )
        actual = runtime.detect_mcp_protocol_version_for_message(
            detection.get("headers") or {},
            detection.get("message"),
        )
        if actual != expected.get("shape"):
            return (
                False,
                f"detection {detection.get('name')} shape mismatch",
                actual,
                expected.get("shape"),
                _DummyEffectsApp(),
            )
    server = _new_fixture_mcp_server(
        runtime, (fixture.get("setup") or {}).get("mcp") or {}
    )
    app = runtime.create_app(id_generator=_MCPFixedIdGenerator("req_mcp_123"))
    handler = server.handler()
    app.post("/mcp", handler)
    app.get("/mcp", handler)
    app.delete("/mcp", handler)
    steps = ((fixture.get("input") or {}).get("mcp") or {}).get("steps") or []
    expected_steps = ((fixture.get("expect") or {}).get("mcp") or {}).get("steps") or []
    if len(steps) != len(expected_steps):
        return (
            False,
            "mcp steps length mismatch",
            {"steps": len(steps)},
            {"steps": len(expected_steps)},
            _DummyEffectsApp(),
        )
    for idx, step in enumerate(steps):
        req = _mcp_request_from_step(runtime, step)
        actual = _mcp_collect_response(app.serve(req))
        ok, reason = _compare_mcp_step(expected_steps[idx], actual)
        if not ok:
            return (
                False,
                f"step {step.get('name')}: {reason}",
                actual,
                expected_steps[idx],
                _DummyEffectsApp(),
            )
    return True, "", {}, {}, _DummyEffectsApp()


class _OAuthSequence:
    def __init__(self, values: list[Any]) -> None:
        self._values = [str(value or "").strip() for value in values or []]
        self._index = 0

    def next(self, prefix: str) -> str:
        if self._index < len(self._values):
            out = self._values[self._index]
            self._index += 1
            if out:
                return out
        self._index += 1
        return f"{prefix}_{self._index}"


def _oauth_path_from_url(raw: str, fallback: str = "/") -> str:
    parsed = urlparse(str(raw or "").strip())
    return parsed.path or fallback


def _oauth_setup_policy(runtime: Any, setup: dict[str, Any]) -> Any:
    policy = setup.get("dcr_policy") or {}
    return runtime.DynamicClientRegistrationPolicy(
        allowed_redirect_uris=[
            str(v) for v in policy.get("allowed_redirect_uris") or []
        ],
        require_public_client=policy.get("require_public_client") is True,
        require_refresh_token=policy.get("require_refresh_token") is True,
    )


def _oauth_token_records(runtime: Any, setup: dict[str, Any]) -> list[Any]:
    records = []
    for record in setup.get("bearer_tokens") or []:
        expires_at = None
        if int(record.get("expires_unix") or 0):
            expires_at = dt.datetime.fromtimestamp(
                int(record.get("expires_unix") or 0), tz=dt.UTC
            )
        records.append(
            runtime.BearerTokenRecord(
                token=str(record.get("token") or ""),
                subject=str(record.get("subject") or ""),
                audience=str(record.get("audience") or ""),
                scope=str(record.get("scope") or ""),
                scopes=[str(v) for v in record.get("scopes") or []],
                expires_at=expires_at,
            )
        )
    return records


def _new_oauth_fixture_app(runtime: Any, setup: dict[str, Any]) -> Any:
    resource = str(setup.get("resource") or "").strip()
    metadata_url = runtime.resource_metadata_url_from_mcp_endpoint(resource)
    if not metadata_url:
        raise RuntimeError("oauth setup resource is not an absolute URL")
    state = {
        "clients": {},
        "codes": {},
        "ids": _OAuthSequence(setup.get("id_sequence") or []),
    }
    clock_unix = int(setup.get("clock_unix") or 0)
    fixed_now = dt.datetime.fromtimestamp(clock_unix, tz=dt.UTC)
    app = runtime.create_app(tier="p0")
    metadata = runtime.new_protected_resource_metadata(
        resource, setup.get("authorization_servers") or []
    )
    metadata.scopes_supported = [str(v) for v in setup.get("scopes_supported") or []]
    metadata.bearer_methods_supported = ["header"]
    app.get(
        _oauth_path_from_url(metadata_url),
        runtime.protected_resource_metadata_handler(metadata),
    )

    def route_scopes(_ctx):
        return [str(v) for v in setup.get("required_scopes") or []]

    validator = runtime.new_memory_bearer_token_validator(
        _oauth_token_records(runtime, setup),
        runtime.BearerTokenValidationOptions(
            required_audience=str(setup.get("required_audience") or resource).strip(),
            required_scopes_func=route_scopes,
            now=lambda: fixed_now,
        ),
    )
    bearer_middleware = runtime.require_bearer_token_middleware(
        runtime.RequireBearerTokenOptions(
            resource_metadata_url=metadata_url,
            claims_validator=validator,
            required_scopes_func=route_scopes,
        )
    )

    def protected_next(ctx):
        claims = (
            runtime.bearer_token_claims_from_context(ctx) or runtime.BearerTokenClaims()
        )
        return runtime.json(
            200,
            {
                "ok": True,
                "subject": str(getattr(claims, "subject", "") or ""),
                "scopes": [str(v) for v in getattr(claims, "scopes", []) or []],
            },
        )

    app.get(
        _oauth_path_from_url(resource, "/mcp"),
        lambda ctx: bearer_middleware(ctx, protected_next),
    )

    policy = _oauth_setup_policy(runtime, setup)

    def register(ctx):
        try:
            payload = json.loads(bytes(ctx.request.body or b"").decode("utf-8"))
            runtime.validate_dynamic_client_registration_request(payload, policy)
        except Exception:  # noqa: BLE001
            return _oauth_error_response(runtime, 400, "app.bad_request", "bad request")
        client_id = state["ids"].next("client")
        state["clients"][client_id] = payload
        return runtime.json(
            201, {"client_id": client_id, "client_id_issued_at": clock_unix}
        )

    def authorize(ctx):
        q = ctx.request.query or {}
        client_id = _first_query(q, "client_id")
        client = state["clients"].get(client_id)
        if (
            client is None
            or _first_query(q, "response_type") != "code"
            or _first_query(q, "code_challenge_method") != "S256"
            or _first_query(q, "resource") != resource
        ):
            return _oauth_error_response(runtime, 400, "app.bad_request", "bad request")
        redirect_uri = _first_query(q, "redirect_uri")
        if redirect_uri not in (client.get("redirect_uris") or []):
            return _oauth_error_response(runtime, 400, "app.bad_request", "bad request")
        challenge = _first_query(q, "code_challenge")
        if not challenge:
            return _oauth_error_response(runtime, 400, "app.bad_request", "bad request")
        code = state["ids"].next("code")
        state["codes"][code] = {
            "client_id": client_id,
            "redirect_uri": redirect_uri,
            "resource": resource,
            "scope": _first_query(q, "scope"),
            "code_challenge": challenge,
        }
        return runtime.Response(
            status=302,
            headers={
                "location": [
                    _redirect_with_code(redirect_uri, code, _first_query(q, "state"))
                ]
            },
            cookies=[],
            body=b"",
            is_base64=False,
        )

    def token(ctx):
        form = parse_qs(
            bytes(ctx.request.body or b"").decode("utf-8"), keep_blank_values=True
        )
        code = _first_query(form, "code")
        rec = state["codes"].get(code)
        if (
            rec is None
            or _first_query(form, "grant_type") != "authorization_code"
            or _first_query(form, "resource") != resource
            or _first_query(form, "client_id") != rec["client_id"]
            or _first_query(form, "redirect_uri") != rec["redirect_uri"]
        ):
            return _oauth_error_response(runtime, 400, "app.bad_request", "bad request")
        del state["codes"][code]
        try:
            verified = runtime.pkce_verify_s256(
                _first_query(form, "code_verifier"), rec["code_challenge"]
            )
        except Exception:  # noqa: BLE001
            verified = False
        if not verified:
            return _oauth_error_response(runtime, 400, "app.bad_request", "bad request")
        return runtime.json(
            200,
            {
                "access_token": state["ids"].next("access"),
                "refresh_token": state["ids"].next("refresh"),
                "token_type": "Bearer",
                "expires_in": 3600,
                "scope": rec["scope"],
            },
        )

    app.post("/register", register)
    app.get("/authorize", authorize)
    app.post("/token", token)
    return app


def _oauth_error_response(runtime: Any, status: int, code: str, message: str) -> Any:
    return runtime.json(status, {"error": {"code": code, "message": message}})


def _first_query(query: dict[str, Any], name: str) -> str:
    values = (query or {}).get(name) or []
    if isinstance(values, list):
        return str(values[0] if values else "").strip()
    return str(values).strip()


def _redirect_with_code(redirect_uri: str, code: str, state: str) -> str:
    parsed = urlparse(redirect_uri)
    query = [("code", code)]
    if str(state or "").strip():
        query.append(("state", str(state).strip()))
    return urlunparse(parsed._replace(query=urlencode(query)))


def run_fixture_oauth(
    fixture: dict[str, Any],
) -> tuple[bool, str, Any, Any, _DummyEffectsApp]:
    runtime = _load_apptheory_runtime()
    app = _new_oauth_fixture_app(
        runtime, (fixture.get("setup") or {}).get("oauth") or {}
    )
    steps = ((fixture.get("input") or {}).get("oauth") or {}).get("steps") or []
    expected_steps = ((fixture.get("expect") or {}).get("oauth") or {}).get(
        "steps"
    ) or []
    if len(steps) != len(expected_steps):
        return (
            False,
            "oauth steps length mismatch",
            {"steps": len(steps)},
            {"steps": len(expected_steps)},
            _DummyEffectsApp(),
        )
    for idx, step in enumerate(steps):
        req = _mcp_request_from_step(runtime, step)
        actual = _mcp_collect_response(app.serve(req))
        ok, reason = _compare_oauth_step(expected_steps[idx], actual)
        if not ok:
            return (
                False,
                f"step {step.get('name')}: {reason}",
                actual,
                expected_steps[idx],
                _DummyEffectsApp(),
            )
    return True, "", {}, {}, _DummyEffectsApp()


def _compare_oauth_step(
    expected: dict[str, Any], actual: dict[str, Any]
) -> tuple[bool, str]:
    if int(expected.get("status") or 0) != actual["status"]:
        return (
            False,
            f"status: expected {expected.get('status')}, got {actual['status']}",
        )
    if bool(expected.get("is_base64")) != bool(actual.get("is_base64")):
        return False, "is_base64 mismatch"
    if (expected.get("cookies") or []) != (actual.get("cookies") or []):
        return False, "cookies mismatch"
    if not compare_headers(expected.get("headers"), actual.get("headers")):
        return False, "headers mismatch"
    if "body_json" in expected:
        try:
            actual_json = json.loads(actual.get("body", b"").decode("utf-8"))
        except Exception:  # noqa: BLE001
            return False, "body_json mismatch"
        if expected.get("body_json") != actual_json:
            return False, "body_json mismatch"
    if "body_json" in expected and expected.get("body") is None:
        return True, ""
    expected_body = (
        decode_fixture_body(expected.get("body"))
        if expected.get("body") is not None
        else b""
    )
    if expected_body != actual.get("body", b""):
        return False, "body mismatch"
    return True, ""


def run_fixture_objectstore(
    fixture: dict[str, Any],
) -> tuple[bool, str, Any, Any, _DummyEffectsApp]:
    runtime = _load_apptheory_runtime()
    backend = str(
        ((fixture.get("setup") or {}).get("objectstore") or {}).get("backend") or "fake"
    ).strip()
    if backend == "s3_stub":
        return _run_fixture_objectstore_s3(fixture, runtime)
    if backend != "fake":
        return (
            False,
            f"objectstore fixture backend {backend!r} is unsupported",
            None,
            None,
            _DummyEffectsApp(),
        )

    steps = ((fixture.get("input") or {}).get("objectstore") or {}).get("steps") or []
    if not steps:
        return (
            False,
            "objectstore fixture missing input.objectstore.steps",
            None,
            None,
            _DummyEffectsApp(),
        )

    fake = runtime.create_fake_object_store()
    actual_steps = [_run_objectstore_step(runtime, fake, step) for step in steps]
    actual_output = {
        "steps": actual_steps,
        "calls": _objectstore_calls_json(fake.calls()),
    }
    expected_output = (fixture.get("expect") or {}).get("output_json")
    if stable_json(actual_output) != stable_json(expected_output):
        return (
            False,
            "output_json mismatch",
            actual_output,
            expected_output,
            _DummyEffectsApp(),
        )
    return True, "", actual_output, expected_output, _DummyEffectsApp()


class _S3StubResponseError(Exception):
    def __init__(self, response: dict[str, Any]) -> None:
        super().__init__(str(response))
        self.response = response


class _S3StubClient:
    """A botocore-shaped S3 client for the s3_stub backend.

    Only get_object and delete_object are reachable, and failures carry the same
    ``response`` mapping a botocore ClientError exposes, so the real S3 store's
    classification runs unchanged without boto3 in the contract runner.
    """

    def __init__(self) -> None:
        self.response: dict[str, Any] | None = None

    def get_object(self, **_kwargs: Any) -> dict[str, Any]:
        response = self.response or {}
        error = _objectstore_s3_stub_error(response)
        if error is not None:
            raise _S3StubResponseError(error)
        output: dict[str, Any] = {
            "Body": decode_fixture_body(response.get("body"))
            if response.get("body") is not None
            else b""
        }
        if response.get("content_type"):
            output["ContentType"] = str(response["content_type"])
        if response.get("version_id"):
            output["VersionId"] = str(response["version_id"])
        return output

    def delete_object(self, **_kwargs: Any) -> dict[str, Any]:
        error = _objectstore_s3_stub_error(self.response or {})
        if error is not None:
            raise _S3StubResponseError(error)
        return {}


def _objectstore_s3_stub_error(response: dict[str, Any]) -> dict[str, Any] | None:
    status = int(response.get("status_code") or 0)
    code = str(response.get("error_code") or "")
    if 200 <= status < 300 and not code:
        return None
    return {
        "Error": {
            "Code": code,
            "Message": str(response.get("message") or "stub error"),
        },
        "ResponseMetadata": {"HTTPStatusCode": status, "RequestId": "req-stub"},
    }


def _run_fixture_objectstore_s3(
    fixture: dict[str, Any], runtime: Any
) -> tuple[bool, str, Any, Any, _DummyEffectsApp]:
    steps = ((fixture.get("input") or {}).get("objectstore") or {}).get("steps") or []
    if not steps:
        return (
            False,
            "objectstore fixture missing input.objectstore.steps",
            None,
            None,
            _DummyEffectsApp(),
        )

    store_module = sys.modules.get("apptheory.objectstore")
    if store_module is None:
        return (
            False,
            "objectstore s3_stub: apptheory.objectstore is not loaded",
            None,
            None,
            _DummyEffectsApp(),
        )
    client = _S3StubClient()
    original_loader = store_module._load_s3_client
    store_module._load_s3_client = lambda _region: client
    try:
        store = runtime.create_s3_object_store(runtime.S3ObjectStoreConfig(region_name="us-east-1"))
    finally:
        store_module._load_s3_client = original_loader

    actual_steps = [
        _run_objectstore_s3_stub_step(runtime, store, client, step) for step in steps
    ]
    actual_output = {"steps": actual_steps}
    expected_output = (fixture.get("expect") or {}).get("output_json")
    if stable_json(actual_output) != stable_json(expected_output):
        return (
            False,
            "output_json mismatch",
            actual_output,
            expected_output,
            _DummyEffectsApp(),
        )
    return True, "", actual_output, expected_output, _DummyEffectsApp()


def _run_objectstore_s3_stub_step(
    runtime: Any, store: Any, client: _S3StubClient, step: dict[str, Any]
) -> dict[str, Any]:
    operation = str(step.get("operation") or "").strip().lower()
    result: dict[str, Any] = {
        "name": str(step.get("name") or ""),
        "operation": operation,
    }
    response = step.get("s3_response")
    if not isinstance(response, dict):
        return _objectstore_s3_error_result(
            result, RuntimeError("objectstore s3_stub: step missing s3_response")
        )
    if operation not in ("get", "delete"):
        return _objectstore_s3_error_result(
            result, RuntimeError(f"objectstore s3_stub: unsupported operation: {operation}")
        )
    try:
        ref = _objectstore_step_ref(runtime, step)
        client.response = response
        if operation == "get":
            output = store.get(
                runtime.ObjectStoreGetInput(
                    ref=ref, max_bytes=int(step.get("max_bytes") or 0)
                )
            )
            return _objectstore_s3_success_result(result, output)
        store.delete(runtime.ObjectStoreDeleteInput(ref=ref))
        return _objectstore_s3_success_result(result, None)
    except Exception as exc:  # noqa: BLE001
        return _objectstore_s3_error_result(result, exc)


def _objectstore_s3_success_result(result: dict[str, Any], output: Any | None) -> dict[str, Any]:
    out = dict(result)
    out["ok"] = True
    if output is not None:
        out["ref"] = _objectstore_ref_json(output.ref)
        out["payload"] = _objectstore_body_json(bytes(output.payload))
        if getattr(output, "content_type", ""):
            out["content_type"] = output.content_type
        if getattr(output, "metadata", None):
            out["metadata"] = _objectstore_metadata(output.metadata)
    return out


def _objectstore_s3_error_result(result: dict[str, Any], error: Exception) -> dict[str, Any]:
    out = dict(result)
    out["ok"] = False
    out["error"] = _objectstore_s3_error_json(error)
    return out


def _objectstore_s3_error_json(error: Exception) -> dict[str, Any]:
    if str(getattr(error, "code", "") or "") == "objectstore.not_found":
        return {"code": "objectstore.not_found"}
    out: dict[str, Any] = {"code": "objectstore.sdk_error"}
    response = getattr(error, "response", None)
    sdk_code = ""
    status = 0
    if isinstance(response, dict):
        info = response.get("Error")
        if isinstance(info, dict):
            sdk_code = str(info.get("Code") or "")
        metadata = response.get("ResponseMetadata")
        if isinstance(metadata, dict):
            status = int(metadata.get("HTTPStatusCode") or 0)
    if sdk_code:
        out["sdk_code"] = sdk_code
    if status:
        out["status_code"] = status
    return out


def _run_objectstore_step(
    runtime: Any, fake: Any, step: dict[str, Any]
) -> dict[str, Any]:
    operation = str(step.get("operation") or "").strip().lower()
    result: dict[str, Any] = {
        "name": str(step.get("name") or ""),
        "operation": operation,
    }
    try:
        if operation == "parse_ref":
            ref = _objectstore_step_ref(runtime, step)
            return _objectstore_step_result(result, ref=ref)
        if operation == "put":
            ref = fake.put(
                runtime.ObjectStorePutInput(
                    ref=_objectstore_step_ref(runtime, step),
                    payload=decode_fixture_body(step.get("payload")),
                    content_type=str(step.get("content_type") or ""),
                    metadata=_objectstore_metadata(step.get("metadata")),
                )
            )
            return _objectstore_step_result(result, ref=ref)
        if operation == "get":
            output = fake.get(
                runtime.ObjectStoreGetInput(
                    ref=_objectstore_step_ref(runtime, step),
                    max_bytes=int(step.get("max_bytes") or 0),
                )
            )
            return _objectstore_step_result(result, output=output)
        if operation == "delete":
            fake.delete(
                runtime.ObjectStoreDeleteInput(ref=_objectstore_step_ref(runtime, step))
            )
            return _objectstore_step_result(result)
        if operation == "presign_put":
            grant = fake.presign_put(
                runtime.ObjectStorePresignPutInput(
                    ref=_objectstore_step_ref(runtime, step),
                    content_length=_objectstore_step_number(step, "content_length"),
                    checksum_sha256=str(step.get("checksum_sha256") or ""),
                    content_type=str(step.get("content_type") or ""),
                    max_bytes=_objectstore_step_number(step, "max_bytes"),
                    expires_in=_objectstore_step_number(step, "expires_in"),
                )
            )
            return _objectstore_step_result(result, grant=grant)
        if operation in ("list", "presign", "presign_get", "multipart", "copy", "head", "raw_client"):
            _assert_forbidden_objectstore_operation(runtime, fake, operation)
        runtime.unsupported_object_store_operation(operation)
    except Exception as exc:  # noqa: BLE001
        return _objectstore_step_result(result, error=exc)
    return _objectstore_step_result(result)


def _objectstore_step_result(
    result: dict[str, Any],
    *,
    ref: Any | None = None,
    output: Any | None = None,
    grant: Any | None = None,
    error: Exception | None = None,
) -> dict[str, Any]:
    out = dict(result)
    if error is not None:
        out["ok"] = False
        out["error"] = _objectstore_error_json(error)
        return out
    out["ok"] = True
    if grant is not None:
        out["ref"] = _objectstore_ref_json(grant.ref)
        out["url"] = str(grant.url)
        out["method"] = str(grant.method)
        out["headers"] = {str(key): str(value) for key, value in (grant.headers or {}).items()}
        out["expires_at"] = _objectstore_expires_at_json(grant.expires_at)
        return out
    if output is not None:
        out["ref"] = _objectstore_ref_json(output.ref)
        out["payload"] = _objectstore_body_json(bytes(output.payload))
        if getattr(output, "content_type", ""):
            out["content_type"] = output.content_type
        if getattr(output, "metadata", None):
            out["metadata"] = _objectstore_metadata(output.metadata)
        return out
    if ref is not None:
        out["ref"] = _objectstore_ref_json(ref)
    return out


def _objectstore_expires_at_json(value: Any) -> str:
    if not isinstance(value, dt.datetime):
        raise RuntimeError("objectstore: upload grant expiry is not a datetime")
    expires_at = value if value.tzinfo is not None else value.replace(tzinfo=dt.UTC)
    return expires_at.astimezone(dt.UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def _objectstore_step_ref(runtime: Any, step: dict[str, Any]) -> Any:
    raw = step.get("ref")
    if isinstance(raw, str):
        return runtime.parse_object_ref(raw)
    if isinstance(raw, dict):
        ref = runtime.ObjectRef(
            bucket=str(raw.get("bucket") or ""),
            key=str(raw.get("key") or ""),
            version_id=str(raw.get("version_id") or ""),
        )
    else:
        ref = runtime.ObjectRef(bucket="", key="")
    runtime.validate_object_ref(ref)
    return ref


def _objectstore_step_number(step: dict[str, Any], name: str) -> Any:
    """Forward a grant numeric field exactly as the fixture wrote it.

    Coercing with ``int()`` would turn a mistyped ``content_length`` or ``expires_in`` into a value
    the runtime accepts, so the fail-closed corpus could not pin the refusal. An absent field reads
    as zero, which the grant validation refuses.
    """
    return step[name] if name in step else 0


def _objectstore_error_json(error: Exception) -> dict[str, str]:
    message = str(error)
    return {
        "code": str(
            getattr(error, "code", "") or _objectstore_error_code_from_message(message)
        ),
        "message": message,
    }


def _objectstore_error_code_from_message(message: str) -> str:
    if message == "objectstore: invalid object ref":
        return "objectstore.invalid_ref"
    if message == "objectstore: max bytes must be positive":
        return "objectstore.invalid_get_limit"
    if message == "objectstore: invalid presign put":
        return "objectstore.invalid_presign_put"
    if message == "objectstore: object exceeds max bytes":
        return "objectstore.object_too_large"
    if message == "objectstore: object not found":
        return "objectstore.not_found"
    if message.startswith("objectstore: unsupported operation"):
        return "objectstore.unsupported_operation"
    return "objectstore.error"


def _assert_forbidden_objectstore_operation(runtime: Any, fake: Any, operation: str) -> None:
    method_names = {
        "list": ("list", "list_objects"),
        "presign": ("presign", "presign_get", "presign_get_object", "presign_url", "public_url"),
        "presign_get": ("presign", "presign_get", "presign_get_object", "presign_url", "public_url"),
        "multipart": (
            "multipart",
            "create_multipart_upload",
            "upload_part",
            "complete_multipart_upload",
            "abort_multipart_upload",
        ),
        "copy": ("copy", "copy_object"),
        "head": ("head", "head_object"),
        "raw_client": ("client", "raw_client", "s3_client"),
    }
    for method in method_names.get(operation, ()):
        if callable(getattr(fake, method, None)):
            raise RuntimeError(f"objectstore: forbidden operation exposed: {operation}")
    if operation in ("presign", "presign_get"):
        if callable(getattr(getattr(runtime, "ObjectStore", None), "presign_put", None)):
            raise RuntimeError("objectstore: presign_put must not be part of the store contract")
        for name in dir(fake):
            if "presign" in name.lower() and name != "presign_put":
                raise RuntimeError(f"objectstore: forbidden presign surface exposed: {name}")


def _objectstore_calls_json(calls: list[Any]) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for call in calls:
        item: dict[str, Any] = {
            "operation": str(call.operation),
            "ref": _objectstore_ref_json(call.ref),
        }
        if int(call.max_bytes or 0) != 0:
            item["max_bytes"] = int(call.max_bytes)
        if int(getattr(call, "content_length", 0) or 0) != 0:
            item["content_length"] = int(call.content_length)
        if getattr(call, "checksum_sha256", ""):
            item["checksum_sha256"] = call.checksum_sha256
        if int(getattr(call, "expires_in", 0) or 0) != 0:
            item["expires_in"] = int(call.expires_in)
        if bytes(getattr(call, "payload", b"")):
            item["payload"] = _objectstore_body_json(bytes(call.payload))
        if getattr(call, "content_type", ""):
            item["content_type"] = call.content_type
        if getattr(call, "metadata", None):
            item["metadata"] = _objectstore_metadata(call.metadata)
        out.append(item)
    return out


def _objectstore_ref_json(ref: Any) -> dict[str, str]:
    out = {"bucket": str(ref.bucket), "key": str(ref.key)}
    version_id = str(getattr(ref, "version_id", "") or "")
    if version_id:
        out["version_id"] = version_id
    return out


def _objectstore_body_json(payload: bytes) -> dict[str, str]:
    try:
        value = payload.decode("utf-8")
        if value.encode("utf-8") == payload:
            return {"encoding": "utf8", "value": value}
    except UnicodeDecodeError:
        pass
    return {"encoding": "base64", "value": base64.b64encode(payload).decode("ascii")}


def _objectstore_metadata(raw: Any) -> dict[str, str] | None:
    if not raw:
        return None
    return {str(key): str(raw[key]) for key in sorted(raw)}


class _FakeBedrockRuntime:
    def __init__(self, embedding: list[float]) -> None:
        self.embedding = list(embedding)
        self.requests: list[dict[str, Any]] = []

    def invoke_model(self, **kwargs: Any) -> dict[str, Any]:
        body = json.loads(bytes(kwargs.get("body") or b"{}").decode("utf-8"))
        body["model_id"] = kwargs.get("modelId")
        body["content_type"] = kwargs.get("contentType")
        body["accept"] = kwargs.get("accept")
        self.requests.append(body)
        return {"body": json.dumps({"embedding": self.embedding}).encode("utf-8")}


def run_fixture_vectorstore(
    fixture: dict[str, Any],
) -> tuple[bool, str, Any, Any, _DummyEffectsApp]:
    runtime = _load_apptheory_runtime()
    setup = (fixture.get("setup") or {}).get("vectorstore") or {}
    backend = str(setup.get("backend") or "fake").strip()
    if backend != "fake":
        return (
            False,
            f"vectorstore fixture backend {backend!r} is unsupported",
            None,
            None,
            _DummyEffectsApp(),
        )
    steps = ((fixture.get("input") or {}).get("vectorstore") or {}).get("steps") or []
    if not steps:
        return (
            False,
            "vectorstore fixture missing input.vectorstore.steps",
            None,
            None,
            _DummyEffectsApp(),
        )
    dimension = int(setup.get("dimension") or 3)
    store = runtime.create_fake_vector_store(dimension)
    store.required_metadata_keys = list(setup.get("required_metadata_keys") or [])
    embedder = runtime.FakeEmbedder(setup.get("embeddings") or {})
    if setup.get("default_embedding") is not None:
        embedder.default_embedding = list(setup.get("default_embedding") or [])
    actual_steps = [
        _run_vectorstore_step(runtime, store, embedder, setup, dimension, step)
        for step in steps
    ]
    actual_output = {
        "steps": actual_steps,
        "calls": _vectorstore_calls_json(store.calls()),
        "embedder_calls": list(embedder.calls),
    }
    expected_output = (fixture.get("expect") or {}).get("output_json")
    if stable_json(actual_output) != stable_json(expected_output):
        return (
            False,
            "output_json mismatch",
            actual_output,
            expected_output,
            _DummyEffectsApp(),
        )
    return True, "", actual_output, expected_output, _DummyEffectsApp()


def _run_vectorstore_step(
    runtime: Any,
    store: Any,
    embedder: Any,
    setup: dict[str, Any],
    dimension: int,
    step: dict[str, Any],
) -> dict[str, Any]:
    operation = str(step.get("operation") or "").strip().lower()
    result: dict[str, Any] = {"name": step.get("name"), "operation": operation}
    try:
        if operation == "put":
            store.put_vectors(
                runtime.PutVectorsInput(
                    records=_vector_records(runtime, step.get("records") or [])
                )
            )
        elif operation == "get":
            records = store.get_vectors(
                runtime.GetVectorsInput(
                    keys=list(step.get("keys") or []),
                    return_metadata=bool(step.get("return_metadata")),
                )
            )
            result["records"] = _vector_records_json(records, True)
        elif operation == "delete":
            store.delete_vectors(
                runtime.DeleteVectorsInput(keys=list(step.get("keys") or []))
            )
        elif operation == "query":
            hits = store.query_vectors(
                runtime.QueryVectorsInput(
                    vector=list(step.get("vector") or []),
                    top_k=int(step.get("top_k") or 0),
                    filter=step.get("filter"),
                    return_metadata=bool(step.get("return_metadata")),
                )
            )
            result["hits"] = _vector_hits_json(hits)
        elif operation == "semantic_put":
            index = runtime.SemanticIndex(
                runtime.SemanticIndexConfig(
                    store=store,
                    embedder=embedder,
                    dimension=dimension,
                    required_metadata_keys=list(
                        setup.get("required_metadata_keys") or []
                    ),
                )
            )
            index.put_text(_semantic_records(runtime, step.get("records") or []))
        elif operation == "semantic_query":
            index = runtime.SemanticIndex(
                runtime.SemanticIndexConfig(
                    store=store,
                    embedder=embedder,
                    dimension=dimension,
                    required_metadata_keys=list(
                        setup.get("required_metadata_keys") or []
                    ),
                )
            )
            hits = index.query_text(
                str(step.get("text") or ""),
                top_k=int(step.get("top_k") or 0),
                filter=step.get("filter"),
                return_metadata=bool(step.get("return_metadata")),
            )
            result["hits"] = _vector_hits_json(hits)
        elif operation == "titan_embed":
            embedding = (
                (setup.get("titan") or {}).get("embedding")
                or setup.get("default_embedding")
                or []
            )
            fake = _FakeBedrockRuntime([float(value) for value in embedding])
            embedder_ = runtime.TitanEmbedder(
                runtime.TitanEmbedderConfig(
                    client=fake,
                    model_id=str(step.get("model_id") or ""),
                    dimensions=int(step.get("dimensions") or dimension),
                    normalize=bool(step.get("normalize", True)),
                )
            )
            result["vector"] = [
                _json_number(value)
                for value in embedder_.embed(str(step.get("text") or ""))
            ]
            result["requests"] = fake.requests
        else:
            raise runtime.VectorStoreError(
                runtime.VECTORSTORE_ERROR_UNSUPPORTED_OPERATION,
                f"vectorstore: unsupported operation: {operation}",
            )
        result["ok"] = True
    except Exception as exc:  # noqa: BLE001
        result["ok"] = False
        result["error"] = _vectorstore_error_json(runtime, exc)
    return result


def _vector_records(runtime: Any, raw: list[dict[str, Any]]) -> list[Any]:
    return [
        runtime.VectorRecord(
            key=str(record.get("key") or ""),
            data=[float(value) for value in record.get("data") or []],
            metadata=_clone_json(record.get("metadata")),
        )
        for record in raw
    ]


def _semantic_records(runtime: Any, raw: list[dict[str, Any]]) -> list[Any]:
    return [
        runtime.SemanticRecord(
            key=str(record.get("key") or ""),
            text=str(record.get("text") or ""),
            metadata=_clone_json(record.get("metadata")),
        )
        for record in raw
    ]


def _vector_records_json(
    records: list[Any], include_metadata: bool
) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for record in records:
        item: dict[str, Any] = {
            "key": record.key,
            "data": [_json_number(value) for value in record.data],
        }
        if include_metadata and record.metadata:
            item["metadata"] = _sorted_dict(record.metadata)
        out.append(item)
    return out


def _vector_hits_json(hits: list[Any]) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for hit in hits:
        item: dict[str, Any] = {"key": hit.key, "distance": _json_number(hit.distance)}
        if hit.metadata:
            item["metadata"] = _sorted_dict(hit.metadata)
        out.append(item)
    return out


def _vectorstore_calls_json(calls: list[Any]) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for call in calls:
        item: dict[str, Any] = {"operation": call.operation}
        if call.keys:
            item["keys"] = list(call.keys)
        if call.records:
            item["records"] = _vector_records_json(call.records, True)
        if call.vector:
            item["vector"] = list(call.vector)
        if call.top_k:
            item["top_k"] = call.top_k
        if call.filter:
            item["filter"] = _sorted_dict(call.filter)
        if call.return_metadata:
            item["return_metadata"] = call.return_metadata
        out.append(item)
    return out


def _vectorstore_error_json(runtime: Any, error: Exception) -> dict[str, str]:
    message = str(error)
    code = str(getattr(error, "code", "") or "vectorstore.error")
    if message.startswith("vectorstore: unsupported operation"):
        code = runtime.VECTORSTORE_ERROR_UNSUPPORTED_OPERATION
    return {"code": code, "message": message}


def _json_number(value: Any) -> int | float:
    number = float(value)
    if number.is_integer():
        return int(number)
    return number


def _clone_json(value: Any) -> Any:
    if value is None:
        return None
    return json.loads(json.dumps(value))


def _sorted_dict(raw: dict[str, Any]) -> dict[str, Any]:
    return {str(key): raw[key] for key in sorted(raw)}


def _empty_response() -> CanonicalResponse:
    return CanonicalResponse(
        status=0, headers={}, cookies=[], body=b"", is_base64=False
    )


def _secure_fixture_posture(runtime: Any, route: dict[str, Any]) -> Any:
    posture = str(route.get("posture", ""))
    if posture == "public":
        return runtime.public()
    if posture == "optional":
        return runtime.optional()
    if posture == "authenticated":
        return runtime.authenticated(*(route.get("scopes") or []))
    if posture == "authenticated_any_of":
        return runtime.authenticated_any_of(*(route.get("scopes") or []))
    if posture == "internal_only":
        return runtime.internal_only()
    return object()


def _secure_construction_error_matches(expected: dict[str, Any], message: str) -> bool:
    if expected.get("construction_error_present") and not message:
        return False
    if expected.get("construction_error") and message != str(expected["construction_error"]):
        return False
    if expected.get("construction_error_contains") and str(expected["construction_error_contains"]) not in message:
        return False
    if not any(
        key in expected
        for key in ("construction_error_present", "construction_error", "construction_error_contains")
    ):
        return not message
    return True


def _secure_openapi_error_matches(expected: dict[str, Any], message: str) -> bool:
    exact = str(expected.get("openapi_error") or "")
    contains = str(expected.get("openapi_error_contains") or "")
    if not exact and not contains:
        return not message
    if not message or (exact and message != exact):
        return False
    return not contains or contains in message


def _secure_response_matches(expected: dict[str, Any], actual: Any) -> bool:
    if actual is None:
        return False
    if "body_json" in expected:
        try:
            actual_json = json.loads(bytes(actual.body).decode("utf-8"))
        except Exception:  # noqa: BLE001
            return False
        if expected["body_json"] != actual_json:
            return False
    if expected.get("body") is not None or "body_json" not in expected:
        expected_body = decode_fixture_body(expected.get("body")) if expected.get("body") else b""
        if expected_body != bytes(actual.body):
            return False
    return (
        int(expected.get("status", 0)) == int(actual.status)
        and canonicalize_headers(expected.get("headers") or {}) == canonicalize_headers(actual.headers or {})
        and list(expected.get("cookies") or []) == list(actual.cookies or [])
        and bool(expected.get("is_base64")) == bool(actual.is_base64)
    )


def _secure_error_code(body: Any) -> str:
    try:
        if isinstance(body, bytes):
            body = body.decode("utf-8")
        return str((json.loads(str(body or "")) or {}).get("error", {}).get("code", ""))
    except Exception:  # noqa: BLE001
        return ""


def _secure_object_subset(expected: dict[str, Any], actual: dict[str, Any]) -> bool:
    return all(actual.get(key) == value for key, value in expected.items())


def _secure_array_subset(expected: list[dict[str, Any]], actual: list[dict[str, Any]]) -> bool:
    return len(expected) == len(actual) and all(
        _secure_object_subset(item, actual[index]) for index, item in enumerate(expected)
    )


def run_fixture_secure(
    fixture: dict[str, Any],
) -> tuple[bool, str, CanonicalResponse, dict[str, Any], _DummyEffectsApp]:
    runtime = _load_apptheory_runtime()
    setup = (fixture.get("setup") or {}).get("secure_app") or {}
    steps = (fixture.get("input") or {}).get("secure_steps") or []
    expected_steps = (fixture.get("expect") or {}).get("secure_steps") or []
    effects = _DummyEffectsApp()
    empty = _empty_response()
    if len(steps) != len(expected_steps):
        return False, "secure step count mismatch", empty, {}, effects
    if len(steps) == 1 and steps[0].get("operation") == "construct":
        message = ""
        try:
            kwargs: dict[str, Any] = {
                "tier": setup.get("tier"),
                "websocket_client_factory": 7 if setup.get("invalid_websocket_factory") else None,
            }
            if setup.get("unknown_option"):
                kwargs["unknown_option"] = True
            app = runtime.SecureApp(**kwargs)
            handler = lambda _ctx: runtime.json(200, {"ok": True})
            for route in setup.get("routes") or []:
                posture = _secure_fixture_posture(runtime, route)
                if route.get("surface") == "http":
                    app.handle(route.get("method", ""), route.get("path", ""), handler, posture)
                elif route.get("surface") == "appsync":
                    app.appsync_field(route.get("parent_type", ""), route.get("field", ""), handler, posture)
                elif route.get("surface") == "websocket":
                    app.websocket(route.get("route_key", ""), handler, posture)
        except Exception as exc:  # noqa: BLE001
            message = str(exc)
        return (
            _secure_construction_error_matches(expected_steps[0], message),
            "secure construction error mismatch",
            empty,
            {},
            effects,
        )

    state: dict[str, Any] = {
        "current": None,
        "resolver_calls": 0,
        "policy_calls": 0,
        "middleware_calls": 0,
        "handler_calls": 0,
        "trace": [],
        "principal": None,
    }
    connections: dict[str, Any] = {}

    def resolver(ctx: Any) -> Any:
        state["resolver_calls"] += 1
        current = state["current"] or {}
        resolver_error = current.get("resolver_error")
        if resolver_error:
            has_extra = resolver_error.get("status_code") is not None or bool(
                resolver_error.get("headers")
            )
            if has_extra:
                exc = runtime.AppTheoryError(
                    code=resolver_error["code"],
                    message=resolver_error["message"],
                    status_code=resolver_error.get("status_code"),
                )
                if resolver_error.get("headers"):
                    exc = exc.with_headers(dict(resolver_error["headers"]))
                raise exc
            raise runtime.AppError(resolver_error["code"], resolver_error["message"])
        raw = current.get("principal")
        if raw is not None:
            return runtime.SecurePrincipal(
                identity=str(raw.get("identity", "")),
                kind=str(raw.get("kind", "")),
                scopes=list(raw.get("scopes") or []),
                claims=_clone_json(raw.get("claims") or {}),
            )
        if current.get("principal_from_appsync_identity"):
            appsync = ctx.as_appsync()
            identity = appsync.identity if appsync is not None else {}
            scopes = identity.get("scopes") or []
            return runtime.SecurePrincipal(
                identity=str(identity.get("sub", "")),
                kind="external",
                scopes=[str(scope) for scope in scopes] if isinstance(scopes, list) else [],
                claims={},
            )
        websocket = ctx.as_websocket()
        if websocket is not None and websocket.route_key != "$connect":
            stored = connections.get(websocket.connection_id)
            if stored is not None:
                return runtime.SecurePrincipal(**_clone_json(stored))
        return None

    def policy_hook(_ctx: Any) -> Any:
        state["policy_calls"] += 1
        return runtime.PolicyDecision(code="app.rate_limited", message="rate limited")

    app_options: dict[str, Any] = {
        "tier": setup.get("tier") or "p2",
        "id_generator": _MCPFixedIdGenerator("req_test_123"),
        "websocket_support": bool(setup.get("websocket_support")),
    }
    if (fixture.get("setup") or {}).get("request_id_source"):
        app_options["request_id_source"] = (fixture.get("setup") or {}).get("request_id_source")
    if setup.get("principal_resolver") is not False:
        app_options["principal_resolver"] = resolver
    if setup.get("policy_hook"):
        app_options["policy_hook"] = policy_hook
    app = runtime.SecureApp(**app_options)

    def middleware(ctx: Any, next_handler: Any) -> Any:
        state["middleware_calls"] += 1
        return next_handler(ctx)

    app.use(middleware)

    def handler(ctx: Any) -> Any:
        state["handler_calls"] += 1
        state["trace"] = list(ctx.middleware_trace)
        principal = ctx.secure_principal()
        current = state["current"] or {}
        if current.get("mutate_returned") and principal is not None:
            principal.identity = "mutated"
            if principal.scopes:
                principal.scopes[0] = "mutated"
            if isinstance(principal.claims.get("nested"), dict):
                principal.claims["nested"]["value"] = "mutated"
            principal = ctx.secure_principal()
        if principal is None:
            state["principal"] = None
        else:
            state["principal"] = {
                "identity": principal.identity,
                "kind": str(principal.kind),
                "scopes": list(principal.scopes),
                "claims": _clone_json(principal.claims),
            }
        websocket = ctx.as_websocket()
        if current.get("persist_connection") and principal is not None and websocket is not None:
            connections[websocket.connection_id] = _clone_json(state["principal"])
        return runtime.json(200, {"ok": True})

    for route in setup.get("routes") or []:
        posture = (
            runtime.public()
            if setup.get("inject_posture_records") and route.get("posture") in {"missing", "invalid"}
            else _secure_fixture_posture(runtime, route)
        )
        surface = route.get("surface")
        if surface == "http":
            app.handle(route.get("method", ""), route.get("path", ""), handler, posture)
        elif surface == "appsync":
            app.appsync_field(route.get("parent_type", ""), route.get("field", ""), handler, posture)
        elif surface == "websocket":
            app.websocket(route.get("route_key", ""), handler, posture)
        else:
            return False, "unknown secure route surface", empty, {}, effects

    if setup.get("inject_posture_records"):
        core = getattr(app, "_SecureApp__core")
        http_index = 0
        for route in setup.get("routes") or []:
            if route.get("surface") == "websocket":
                record = core._ws_routes.get(str(route.get("route_key", "")).strip())
            else:
                record = core._router._routes[http_index]
                http_index += 1
            if route.get("posture") == "missing":
                record.posture_present = False
            elif route.get("posture") == "invalid":
                if route.get("surface") == "websocket":
                    record.posture = "invalid"
                else:
                    record.secure_posture = "invalid"

    for index, step in enumerate(steps):
        expected = expected_steps[index]
        state.update(
            current=step,
            resolver_calls=0,
            policy_calls=0,
            middleware_calls=0,
            handler_calls=0,
            trace=[],
            principal=None,
        )
        event = (step.get("aws_event") or {}).get("event") or {}
        if step.get("revoke_connection"):
            connection_id = str((event.get("requestContext") or {}).get("connectionId", ""))
            connections.pop(connection_id, None)

        operation = step.get("operation")
        result: dict[str, Any] = {"status": 0, "error_code": ""}
        if operation == "http":
            if str((step.get("aws_event") or {}).get("source") or "").strip().lower() == "apigw_v2":
                response = canonical_response_from_apigw_v2(app.serve_apigw_v2(event))
            else:
                request = step.get("request") or {}
                response = app.serve(
                    runtime.Request(
                        method=request.get("method", ""),
                        path=request.get("path", ""),
                        query=request.get("query") or {},
                        headers=request.get("headers") or {},
                        body=decode_fixture_body(request.get("body")),
                        is_base64=bool(request.get("is_base64")),
                    )
                )
            result.update(status=response.status, error_code=_secure_error_code(response.body), response=response)
        elif operation == "appsync":
            output = app.serve_appsync(event)
            if isinstance(output, dict) and output.get("pay_theory_error") is True:
                result.update(
                    status=int((output.get("error_data") or {}).get("status_code", 500)),
                    error_code=str((output.get("error_info") or {}).get("code", "")),
                )
            else:
                result["status"] = 200
        elif operation == "websocket":
            output = app.serve_websocket(event)
            result.update(
                status=int(output.get("statusCode", 0)),
                error_code=_secure_error_code(output.get("body", "")),
            )
        elif operation == "routes":
            routes = [asdict(route) for route in app.routes()]
            if step.get("mutate_routes") and routes:
                routes[0]["path"] = "/mutated"
                if routes[0].get("scopes"):
                    routes[0]["scopes"][0] = "mutated"
                routes = [asdict(route) for route in app.routes()]
            result["routes"] = routes
        elif operation == "openapi":
            raw = step.get("openapi") or setup.get("openapi") or {}
            try:
                document = app.generate_openapi(raw)
            except Exception as exc:  # noqa: BLE001
                result["openapi_error"] = str(exc)
            else:
                paths = document.get("paths") or {}
                result["openapi"] = {
                    "x-apptheory-contract-mode": document.get("x-apptheory-contract-mode"),
                    "http_route_count": len(paths),
                    "has_appsync_path": "/note" in paths,
                    "has_websocket_path": "/send" in paths,
                    "proxy_path": "/files/{path}",
                    "public_posture": (paths.get("/public") or {}).get("get", {}).get("x-apptheory-auth-posture"),
                    "files_posture": (paths.get("/files/{path}") or {}).get("get", {}).get("x-apptheory-auth-posture"),
                    "files_scopes": (paths.get("/files/{path}") or {}).get("get", {}).get("x-apptheory-required-scopes"),
                    "optional_posture": (paths.get("/optional") or {}).get("get", {}).get("x-apptheory-auth-posture"),
                    "optional_security": (paths.get("/optional") or {}).get("get", {}).get("security"),
                    "internal_posture": (paths.get("/internal") or {}).get("post", {}).get("x-apptheory-auth-posture"),
                    "internal_security": (paths.get("/internal") or {}).get("post", {}).get("security"),
                }
                result["openapi_json"] = app.generate_openapi_json(raw)

        name = str(step.get("name", ""))
        if int(expected.get("status", 0)) != int(result.get("status", 0)):
            return False, f"secure {name} status mismatch", empty, {}, effects
        if expected.get("error_code") and expected.get("error_code") != result.get("error_code"):
            return False, f"secure {name} error mismatch", empty, {}, effects
        if operation in {"http", "appsync", "websocket"}:
            if (
                state["resolver_calls"] != int(expected.get("resolver_calls", 0))
                or state["policy_calls"] != int(expected.get("policy_calls", 0))
                or state["middleware_calls"] != int(expected.get("middleware_calls", 0))
                or state["handler_calls"] != int(expected.get("handler_calls", 0))
            ):
                return False, f"secure {name} side effects mismatch", empty, {}, effects
            if "trace" in expected and expected["trace"] != state["trace"]:
                return False, f"secure {name} trace mismatch", empty, {}, effects
            if "principal" in expected and expected["principal"] != state["principal"]:
                return False, f"secure {name} principal mismatch", empty, {}, effects
            if expected.get("response") and not _secure_response_matches(expected["response"], result.get("response")):
                return False, f"secure {name} response mismatch", empty, {}, effects
        if operation == "routes" and not _secure_array_subset(expected.get("routes") or [], result.get("routes") or []):
            return False, "secure routes mismatch", empty, {}, effects
        if operation == "openapi" and not _secure_openapi_error_matches(
            expected, str(result.get("openapi_error") or "")
        ):
            return False, "secure openapi error mismatch", empty, {}, effects
        if operation == "openapi" and result.get("openapi_error"):
            continue
        if operation == "openapi" and not _secure_object_subset(
            expected.get("openapi") or {}, result.get("openapi") or {}
        ):
            return False, "secure openapi projection mismatch", empty, {}, effects
        if (
            operation == "openapi"
            and expected.get("openapi_json")
            and expected.get("openapi_json") != result.get("openapi_json")
        ):
            return False, "secure openapi json mismatch", empty, {}, effects

    return True, "", empty, {}, effects



def run_fixture(
    fixture: dict[str, Any],
) -> tuple[bool, str, CanonicalResponse, dict[str, Any], FixtureApp]:
    if isinstance((fixture.get("input") or {}).get("secure_steps"), list):
        return run_fixture_secure(fixture)
    if is_openapi_contract_fixture(fixture):
        return compare_openapi_contract(fixture)

    tier = str(fixture.get("tier", "")).strip().lower()
    if tier == "mcp":
        return run_fixture_mcp(fixture)
    if tier == "oauth":
        return run_fixture_oauth(fixture)
    if tier == "objectstore":
        return run_fixture_objectstore(fixture)
    if tier == "vectorstore":
        return run_fixture_vectorstore(fixture)
    if tier == "p0":
        return run_fixture_p0(fixture)
    if tier == "p1":
        return run_fixture_p1(fixture)
    if tier == "p2":
        if is_logging_profile_contract_fixture(fixture):
            return compare_logging_profile_contract(fixture)
        expect_obj = fixture.get("expect", {}) or {}
        if "output_json" in expect_obj or "error" in expect_obj:
            return run_fixture_p2_output(fixture)
        return run_fixture_p2(fixture)
    if tier == "m1":
        return run_fixture_m1(fixture)
    if tier == "m2":
        return run_fixture_m2(fixture)
    if tier == "m3":
        return run_fixture_m3(fixture)
    if tier == "m12":
        return run_fixture_m12(fixture)
    if tier == "m14":
        return run_fixture_m14(fixture)
    if tier == "m15":
        return compare_microvm_contract_fixture(fixture)
    if tier == "m16":
        return compare_microvm_real_contract_fixture(fixture)

    setup = fixture.get("setup", {})
    input_ = fixture.get("input", {})
    app = new_fixture_app(
        setup.get("routes", []), fixture.get("tier", ""), setup.get("limits", {}) or {}
    )
    req = canonicalize_request(input_.get("request", {}), input_.get("context", {}))
    actual = app.handle(req)
    expected = fixture.get("expect", {}).get("response", {})

    if expected.get("status") != actual.status:
        return (
            False,
            f"status: expected {expected.get('status')}, got {actual.status}",
            actual,
            expected,
            app,
        )

    if bool(expected.get("is_base64")) != actual.is_base64:
        return False, "is_base64 mismatch", actual, expected, app

    if (expected.get("cookies") or []) != actual.cookies:
        return False, "cookies mismatch", actual, expected, app

    if not compare_headers(expected.get("headers"), actual.headers):
        return False, "headers mismatch", actual, expected, app

    if "body_json" in expected:
        try:
            actual_json = json.loads(actual.body.decode("utf-8"))
        except Exception:  # noqa: BLE001
            return False, "body_json mismatch", actual, expected, app
        if expected["body_json"] != actual_json:
            return False, "body_json mismatch", actual, expected, app

        if expected.get("body") is not None:
            expected_bytes = decode_fixture_body(expected.get("body"))
            if expected_bytes != actual.body:
                return False, "body mismatch", actual, expected, app

        if (fixture.get("expect", {}).get("logs") or []) != app.logs:
            return False, "logs mismatch", actual, expected, app
        if (fixture.get("expect", {}).get("metrics") or []) != app.metrics:
            return False, "metrics mismatch", actual, expected, app
        if (fixture.get("expect", {}).get("spans") or []) != app.spans:
            return False, "spans mismatch", actual, expected, app

        return compare_emf_logs_if_expected(fixture, actual, expected, app)

    if expected.get("body") is not None:
        expected_bytes = decode_fixture_body(expected.get("body"))
        if expected_bytes != actual.body:
            return False, "body mismatch", actual, expected, app

        if (fixture.get("expect", {}).get("logs") or []) != app.logs:
            return False, "logs mismatch", actual, expected, app
        if (fixture.get("expect", {}).get("metrics") or []) != app.metrics:
            return False, "metrics mismatch", actual, expected, app
        if (fixture.get("expect", {}).get("spans") or []) != app.spans:
            return False, "spans mismatch", actual, expected, app

        return compare_emf_logs_if_expected(fixture, actual, expected, app)

    if actual.body != b"":
        return False, "body mismatch", actual, expected, app

    if (fixture.get("expect", {}).get("logs") or []) != app.logs:
        return False, "logs mismatch", actual, expected, app
    if (fixture.get("expect", {}).get("metrics") or []) != app.metrics:
        return False, "metrics mismatch", actual, expected, app
    if (fixture.get("expect", {}).get("spans") or []) != app.spans:
        return False, "spans mismatch", actual, expected, app

    return compare_emf_logs_if_expected(fixture, actual, expected, app)


class _DummyEffectsApp:
    def __init__(self) -> None:
        self.logs: list[Any] = []
        self.metrics: list[Any] = []
        self.spans: list[Any] = []
        self.emf_logs: list[str] = []


def is_openapi_contract_fixture(fixture: dict[str, Any]) -> bool:
    setup = fixture.get("setup") or {}
    return isinstance(setup, dict) and "openapi" in setup


def compare_openapi_contract(
    fixture: dict[str, Any],
) -> tuple[bool, str, str, str | None, _DummyEffectsApp]:
    runtime = _load_apptheory_runtime()
    setup = fixture.get("setup") or {}
    expect = fixture.get("expect") or {}
    try:
        actual = runtime.generate_openapi_json(setup.get("openapi") or {})
        actual_error: Exception | None = None
    except Exception as exc:  # noqa: BLE001
        actual = ""
        actual_error = exc
    expected_error = expect.get("error")
    if isinstance(expected_error, dict):
        if "output_json" in expect:
            return (
                False,
                "fixture expect cannot set both error and output_json",
                actual,
                None,
                _DummyEffectsApp(),
            )
        expected_message = str(expected_error.get("message", "")).strip()
        actual_message = str(actual_error).strip() if actual_error is not None else ""
        if actual_error is not None and (
            not expected_message or actual_message == expected_message
        ):
            return True, "", actual_message, expected_message, _DummyEffectsApp()
        reason = (
            "openapi error message mismatch"
            if actual_error is not None
            else "expected openapi error, got nil"
        )
        return False, reason, actual_message, expected_message, _DummyEffectsApp()
    if actual_error is not None:
        return (
            False,
            "unexpected openapi error",
            str(actual_error).strip(),
            expect.get("output_json"),
            _DummyEffectsApp(),
        )
    expected = expect.get("output_json")
    if actual == expected:
        return True, "", actual, expected, _DummyEffectsApp()
    return (
        False,
        "openapi canonical json mismatch",
        actual,
        expected,
        _DummyEffectsApp(),
    )


def _load_apptheory_runtime():
    global _APPTHEORY_RUNTIME
    if _APPTHEORY_RUNTIME is not None:
        return _APPTHEORY_RUNTIME

    repo_root = Path(__file__).resolve().parents[3]
    sys.path.insert(0, str(repo_root / "py" / "src"))

    import apptheory  # type: ignore

    _APPTHEORY_RUNTIME = apptheory
    return apptheory


def _cooperative_cancelled(value: Any) -> bool:
    if isinstance(value, threading.Event):
        return value.is_set()

    event = getattr(value, "cancelled", None)
    if isinstance(event, threading.Event):
        return event.is_set()

    return False


def _built_in_apptheory_handler(runtime: Any, name: str, effects: Any | None = None):
    if name == "static_pong":
        return lambda _ctx: runtime.text(200, "pong")

    if name == "sleep_50ms":

        def handler(_ctx):
            import time

            time.sleep(0.05)
            return runtime.text(200, "done")

        return handler

    if name == "cooperative_cancel_side_effect":

        def handler(ctx):
            deadline = time.monotonic() + 0.02
            while time.monotonic() < deadline:
                if _cooperative_cancelled(getattr(ctx, "ctx", None)):
                    return runtime.text(200, "cancelled")
                time.sleep(0.001)
            if effects is not None:
                effects.metrics.append(
                    {
                        "name": "timeout.side_effect_committed",
                        "value": 1,
                        "tags": {"handler": "cooperative_cancel_side_effect"},
                    }
                )
            return runtime.text(200, "late")

        return handler

    if name == "echo_path_params":
        return lambda ctx: runtime.json(200, {"params": ctx.params})

    if name == "echo_request":

        def handler(ctx):
            return runtime.json(
                200,
                {
                    "method": ctx.request.method,
                    "path": ctx.request.path,
                    "query": ctx.request.query,
                    "headers": ctx.request.headers,
                    "cookies": ctx.request.cookies,
                    "body_b64": base64.b64encode(ctx.request.body).decode("ascii"),
                    "is_base64": ctx.request.is_base64,
                },
            )

        return handler

    if name == "parse_json_echo":
        return lambda ctx: runtime.json(200, ctx.json_value())

    if name == "json_required_echo":

        def handler(ctx):
            content_types = (ctx.request.headers or {}).get("content-type") or []
            if not any(
                str(value).strip().lower().startswith("application/json")
                for value in content_types
            ):
                raise runtime.AppTheoryError(
                    "app.bad_request", "invalid json", status_code=400
                )
            body = bytes(ctx.request.body or b"")
            if not body:
                raise runtime.AppTheoryError(
                    "EMPTY_BODY", "Request body is empty", status_code=400
                )
            try:
                payload = json.loads(body.decode("utf-8"))
            except Exception as exc:  # noqa: BLE001
                raise runtime.AppTheoryError(
                    "INVALID_JSON",
                    "Invalid JSON in request body",
                    status_code=400,
                    cause=exc,
                ) from exc
            return runtime.json(200, payload)

        return handler

    if name == "bind_query_count":

        def handler(ctx):
            values = (ctx.request.query or {}).get("count") or []
            raw = str(values[0] if values else "")
            try:
                count = int(raw)
            except ValueError as exc:
                raise runtime.AppTheoryError(
                    "app.bad_request",
                    "invalid query binding for Count",
                    status_code=400,
                    details={"source": "query", "name": "count", "field": "Count"},
                    cause=exc,
                ) from exc
            return runtime.json(200, {"count": count})

        return handler

    if name in {"bind_all_sources", "bind_all_sources_strict"}:

        @dataclass
        class BindAllSourcesRequest:
            Name: str = runtime.body("name")
            Tenant: str = runtime.path("tenant")
            RequestID: str = runtime.header("x-request-id")
            Limit: int = runtime.query("limit", value_type="int")
            Enabled: bool = runtime.query("enabled", value_type="bool")
            Ratio: float = runtime.query("ratio", value_type="float")
            Tags: list[str] = runtime.query("tag", value_type="string", array=True)
            TTL: dt.timedelta = runtime.query("ttl", value_type="duration")

        return runtime.bind_handler(
            runtime.BindConfig(
                model=BindAllSourcesRequest,
                body=True,
                query=True,
                path=True,
                headers=True,
                strict_json=name == "bind_all_sources_strict",
            ),
            lambda _ctx, req: {
                "name": req.Name,
                "tenant": req.Tenant,
                "request_id": req.RequestID,
                "limit": req.Limit,
                "enabled": req.Enabled,
                "ratio": req.Ratio,
                "tags": req.Tags,
                "ttl": runtime.format_duration(req.TTL),
            },
        )

    if name == "bind_duration_edges":

        @dataclass
        class BindDurationEdgesRequest:
            Half: dt.timedelta = runtime.query("half", value_type="duration")
            Micro: dt.timedelta = runtime.query("micro", value_type="duration")
            Boundary: dt.timedelta = runtime.query("boundary", value_type="duration")
            Combined: dt.timedelta = runtime.query("combined", value_type="duration")
            Negative: dt.timedelta = runtime.query("negative", value_type="duration")

        return runtime.bind_handler(
            runtime.BindConfig(model=BindDurationEdgesRequest, query=True),
            lambda _ctx, req: {
                "half": runtime.format_duration(req.Half),
                "micro": runtime.format_duration(req.Micro),
                "boundary": runtime.format_duration(req.Boundary),
                "combined": runtime.format_duration(req.Combined),
                "negative": runtime.format_duration(req.Negative),
            },
        )

    if name == "bind_numeric_edges":

        @dataclass
        class BindNumericEdgesRequest:
            Count: int = runtime.query("count", value_type="int")
            Ratio: float = runtime.query("ratio", value_type="float")

        return runtime.bind_handler(
            runtime.BindConfig(model=BindNumericEdgesRequest, query=True),
            lambda _ctx, req: {"count": req.Count, "ratio": req.Ratio},
        )

    if name == "bind_strict_query_only":

        @dataclass
        class BindStrictQueryOnlyRequest:
            Count: int = runtime.query("count", value_type="int")

        return runtime.bind_handler(
            runtime.BindConfig(
                model=BindStrictQueryOnlyRequest,
                body=True,
                query=True,
                strict_json=True,
            ),
            lambda _ctx, req: {"count": req.Count},
        )

    if name == "bind_strict_nested":

        @dataclass
        class BindStrictNestedRequest:
            Profile: str = runtime.body("profile")
            Nested: dict[str, Any] = runtime.body("nested")

        return runtime.bind_handler(
            runtime.BindConfig(
                model=BindStrictNestedRequest, body=True, strict_json=True
            ),
            lambda _ctx, req: {"profile_name": req.Profile},
        )

    if name == "bind_body_name":

        @dataclass
        class BindBodyNameRequest:
            Name: str = runtime.body("name")

        return runtime.bind_handler(
            runtime.BindConfig(model=BindBodyNameRequest, body=True),
            lambda _ctx, req: {"name": req.Name},
        )

    if name == "bind_strict_name":

        @dataclass
        class BindStrictNameRequest:
            Name: str = runtime.body("name")

        return runtime.bind_handler(
            runtime.BindConfig(
                model=BindStrictNameRequest, body=True, strict_json=True
            ),
            lambda _ctx, req: {"name": req.Name},
        )

    if name == "validate_profile":

        @dataclass
        class ValidateProfileRequest:
            name: str = runtime.body("name", validate=[runtime.required()])
            age: int = runtime.body(
                "age", value_type="int", validate=[runtime.min_value(18)]
            )
            score: int = runtime.body(
                "score", value_type="int", validate=[runtime.max_value(10)]
            )
            nickname: str = runtime.body("nickname", validate=[runtime.min_length(2)])
            bio: str = runtime.body("bio", validate=[runtime.max_length(5)])
            email: str = runtime.body(
                "email", validate=[runtime.pattern(r"^[^@]+@[^@]+\.[^@]+$")]
            )
            role: str = runtime.body(
                "role", validate=[runtime.one_of(["admin", "member"])]
            )

        return runtime.bind_handler(
            runtime.BindConfig(model=ValidateProfileRequest, body=True),
            lambda _ctx, req: {
                "name": req.name,
                "age": req.age,
                "score": req.score,
                "nickname": req.nickname,
                "bio": req.bio,
                "email": req.email,
                "role": req.role,
            },
        )

    if name == "validate_profile_query":

        @dataclass
        class ValidateProfileQueryRequest:
            Name: str = runtime.body("name", validate=[runtime.required()])
            Age: int = runtime.query(
                "age", value_type="int", validate=[runtime.min_value(18)]
            )

        return runtime.bind_handler(
            runtime.BindConfig(
                model=ValidateProfileQueryRequest, body=True, query=True
            ),
            lambda _ctx, req: {"name": req.Name, "age": req.Age},
        )

    if name == "validate_wire_names":

        @dataclass
        class ValidateWireNamesRequest:
            AccountID: str = runtime.path(
                "account_id", validate=[runtime.pattern("^acct_")]
            )
            PageSize: int = runtime.query(
                "page-size", value_type="int", validate=[runtime.min_value(10)]
            )
            Role: str = runtime.header(
                "x-role", validate=[runtime.one_of(["admin", "member"])]
            )
            Name: str = runtime.body("name", validate=[runtime.required()])

        return runtime.bind_handler(
            runtime.BindConfig(
                model=ValidateWireNamesRequest,
                body=True,
                query=True,
                path=True,
                headers=True,
            ),
            lambda _ctx, req: {
                "account_id": req.AccountID,
                "page_size": req.PageSize,
                "role": req.Role,
                "name": req.Name,
            },
        )

    if name == "validate_invalid_rules":

        @dataclass
        class ValidateInvalidRulesRequest:
            email: str = runtime.body(
                "email", validate=[runtime.ValidationRule("pattern", "[")]
            )
            age: int = runtime.body(
                "age",
                value_type="int",
                validate=[runtime.ValidationRule("min", "abc")],
            )
            name: str = runtime.body(
                "name",
                validate=[runtime.ValidationRule("required", "unexpected")],
            )
            role: str = runtime.body(
                "role", validate=[runtime.ValidationRule("typo", "1")]
            )

        return runtime.bind_handler(
            runtime.BindConfig(model=ValidateInvalidRulesRequest, body=True),
            lambda _ctx, req: {
                "email": req.email,
                "age": req.age,
                "name": req.name,
                "role": req.role,
            },
        )

    if name == "validate_required_presence":

        @dataclass
        class ValidateRequiredPresenceRequest:
            count: Any = runtime.body("count", validate=[runtime.required()])
            active: Any = runtime.body("active", validate=[runtime.required()])
            name: Any = runtime.body("name", validate=[runtime.required()])
            tags: list[Any] = runtime.body(
                "tags", validate=[runtime.required()], array=True
            )
            meta: Any = runtime.body("meta", validate=[runtime.required()])

        return runtime.bind_handler(
            runtime.BindConfig(model=ValidateRequiredPresenceRequest, body=True),
            lambda _ctx, req: {
                "active": req.active,
                "count": req.count,
                "meta": req.meta,
                "name": req.name,
                "tags": req.tags,
            },
        )

    if name == "echo_appsync_context":

        def handler(ctx):
            appsync = ctx.as_appsync()
            return runtime.json(
                200,
                {
                    "field_name": getattr(appsync, "field_name", "")
                    if appsync is not None
                    else "",
                    "parent_type_name": getattr(appsync, "parent_type_name", "")
                    if appsync is not None
                    else "",
                    "arguments": getattr(appsync, "arguments", {})
                    if appsync is not None
                    else {},
                    "identity": getattr(appsync, "identity", {})
                    if appsync is not None
                    else {},
                    "source": getattr(appsync, "source", {})
                    if appsync is not None
                    else {},
                    "variables": getattr(appsync, "variables", {})
                    if appsync is not None
                    else {},
                    "stash": getattr(appsync, "stash", {})
                    if appsync is not None
                    else {},
                    "prev": getattr(appsync, "prev", None)
                    if appsync is not None
                    else None,
                    "request_headers": getattr(appsync, "request_headers", {})
                    if appsync is not None
                    else {},
                    "raw_event_field": (
                        (getattr(appsync, "raw_event", {}) or {}).get("info") or {}
                    ).get("fieldName", "")
                    if appsync is not None
                    else "",
                    "ctx_trigger_type": ctx.get("apptheory.trigger_type"),
                    "ctx_field_name": ctx.get("apptheory.appsync.field_name"),
                    "ctx_parent_type": ctx.get("apptheory.appsync.parent_type_name"),
                    "ctx_request_headers": ctx.get("apptheory.appsync.request_headers"),
                },
            )

        return handler

    if name == "panic":

        def handler(_ctx):
            raise RuntimeError("boom")

        return handler

    if name == "unexpected_error":

        def handler(_ctx):
            raise RuntimeError("boom")

        return handler

    if name == "binary_body":
        return lambda _ctx: runtime.binary(
            200, bytes([0, 1, 2]), content_type="application/octet-stream"
        )

    if name == "unauthorized":

        def handler(_ctx):
            raise runtime.AppError("app.unauthorized", "unauthorized")

        return handler

    if name == "validation_failed":

        def handler(_ctx):
            raise runtime.AppError("app.validation_failed", "validation failed")

        return handler

    if name == "portable_error":

        def handler(_ctx):
            raise runtime.AppTheoryError(
                code="app.conflict",
                message="conflict",
                status_code=409,
                details={"field": "email", "retryable": False},
                trace_id="trace_456",
                timestamp="2024-01-02T03:04:05Z",
                stack_trace="stack:line",
            )

        return handler

    if name == "echo_context":

        def handler(ctx):
            return runtime.json(
                200,
                {
                    "request_id": getattr(ctx, "request_id", ""),
                    "tenant_id": getattr(ctx, "tenant_id", ""),
                    "auth_identity": getattr(ctx, "auth_identity", ""),
                    "remaining_ms": int(getattr(ctx, "remaining_ms", 0) or 0),
                },
            )

        return handler

    if name == "echo_request_ids":

        def handler(ctx):
            return runtime.json(
                200,
                {
                    "request_id": getattr(ctx, "request_id", ""),
                    "client_request_id": getattr(ctx, "client_request_id", ""),
                },
            )

        return handler

    if name == "echo_middleware_trace":

        def handler(ctx):
            return runtime.json(200, {"trace": getattr(ctx, "middleware_trace", [])})

        return handler

    if name == "echo_ctx_value_and_trace":

        def handler(ctx):
            return runtime.json(
                200,
                {
                    "mw": ctx.get("mw"),
                    "trace": getattr(ctx, "middleware_trace", []),
                },
            )

        return handler

    if name == "naming_helpers":

        def handler(_ctx):
            return runtime.json(
                200,
                {
                    "normalized": {
                        "prod": runtime.normalize_stage("prod"),
                        "stg": runtime.normalize_stage("stg"),
                        "custom": runtime.normalize_stage("  Foo_Bar  "),
                    },
                    "base": runtime.base_name("Pay Theory", "prod", "Tenant_1"),
                    "resource": runtime.resource_name(
                        "Pay Theory", "WS Api", "prod", "Tenant_1"
                    ),
                },
            )

        return handler

    if name == "stepfunctions_task_token_helpers":

        def handler(_ctx):
            return runtime.json(
                200,
                {
                    "from_taskToken": runtime.stepfunctions_task_token(
                        {"taskToken": " tok-a "}
                    ),
                    "from_TaskToken": runtime.stepfunctions_task_token(
                        {"TaskToken": " tok-b "}
                    ),
                    "from_task_token": runtime.stepfunctions_task_token(
                        {"task_token": " tok-c "}
                    ),
                    "from_precedence": runtime.stepfunctions_task_token(
                        {
                            "TaskToken": " tok-b ",
                            "task_token": " tok-c ",
                            "taskToken": " tok-a ",
                        }
                    ),
                    "built": runtime.build_stepfunctions_task_token_event(
                        " tok-built ",
                        {"foo": "bar", "taskToken": "ignored"},
                    ),
                },
            )

        return handler

    if name == "large_response":
        return lambda _ctx: runtime.text(200, "12345")

    if name == "sse_single_event":

        def handler(_ctx):
            return runtime.sse(
                200,
                [
                    runtime.SSEEvent(id="1", event="message", data={"ok": True}),
                ],
            )

        return handler

    if name == "sse_stream_three_events":

        def handler(_ctx):
            events = [
                runtime.SSEEvent(id="1", event="message", data={"a": 1, "b": 2}),
                runtime.SSEEvent(event="note", data="hello\nworld"),
                runtime.SSEEvent(id="3", data=""),
            ]
            body = b"".join(runtime.sse_event_stream(events))
            return runtime.Response(
                status=200,
                headers={
                    "content-type": ["text/event-stream"],
                    "cache-control": ["no-cache"],
                    "connection": ["keep-alive"],
                },
                cookies=[],
                body=body,
                is_base64=False,
            )

        return handler

    if name == "sse_heartbeat_keepalive":

        def handler(_ctx):
            return runtime.Response(
                status=200,
                headers={
                    "content-type": ["text/event-stream"],
                    "cache-control": ["no-cache"],
                    "connection": ["keep-alive"],
                },
                cookies=[],
                body=b': keep-alive\n\nid: 1\nevent: message\ndata: {"ok":true}\n\n',
                is_base64=False,
            )

        return handler

    if name == "sse_client_disconnect_mid_stream":

        def handler(_ctx):
            def gen():
                yield b"id: 1\nevent: message\ndata: before-disconnect\n\n"

            return runtime.Response(
                status=200,
                headers={
                    "content-type": ["text/event-stream"],
                    "cache-control": ["no-cache"],
                    "connection": ["keep-alive"],
                },
                cookies=[],
                body=b"",
                is_base64=False,
                body_stream=gen(),
            )

        return handler

    if name == "sse_late_error_after_first_byte":

        def handler(_ctx):
            def gen():
                yield b"data: hello\n\n"
                raise runtime.AppError("app.internal", "boom")

            return runtime.Response(
                status=200,
                headers={
                    "content-type": ["text/event-stream"],
                    "cache-control": ["no-cache"],
                    "connection": ["keep-alive"],
                },
                cookies=[],
                body=b"",
                is_base64=False,
                body_stream=gen(),
            )

        return handler

    if name == "stream_mutate_headers_after_first_chunk":

        def handler(_ctx):
            resp = runtime.Response(
                status=200,
                headers={
                    "content-type": ["text/plain; charset=utf-8"],
                    "x-phase": ["before"],
                },
                cookies=["a=b; Path=/"],
                body=b"",
                is_base64=False,
            )

            def gen():
                yield b"a"
                resp.headers["x-phase"] = ["after"]
                resp.cookies.append("c=d; Path=/")
                yield b"b"

            resp.body_stream = gen()
            return resp

        return handler

    if name == "stream_error_after_first_chunk":

        def handler(_ctx):
            def gen():
                yield b"hello"
                raise runtime.AppError("app.internal", "boom")

            return runtime.Response(
                status=200,
                headers={"content-type": ["text/plain; charset=utf-8"]},
                cookies=[],
                body=b"",
                is_base64=False,
                body_stream=gen(),
            )

        return handler

    if name == "html_basic":
        return lambda _ctx: runtime.html(200, "<h1>Hello</h1>")

    if name == "html_stream_two_chunks":

        def handler(_ctx):
            def gen():
                yield b"<h1>"
                yield b"Hello</h1>"

            return runtime.html_stream(200, gen())

        return handler

    if name == "sse_stream_two_events":

        def handler(_ctx):
            def gen():
                yield b'id: 1\nevent: message\ndata: {"ok":true}\n\n'
                yield b'id: 2\nevent: message\ndata: {"ok":false}\n\n'

            return runtime.Response(
                status=200,
                headers={
                    "content-type": ["text/event-stream"],
                    "cache-control": ["no-cache"],
                    "connection": ["keep-alive"],
                },
                cookies=[],
                body=b"",
                body_stream=gen(),
                is_base64=False,
            )

        return handler

    if name == "sse_stream_live":

        class _LiveBody:
            """A live listener that never ends on its own but releases on close.

            The adapter closes a body it gives up on and then waits for the read
            it abandoned, so a body that cannot be released would hold the
            invocation until the Lambda function timeout instead of being
            abandoned by the adapter.
            """

            def __init__(self):
                self._closed = threading.Event()
                self._first = True

            def __iter__(self):
                return self

            def __next__(self):
                if self._first:
                    self._first = False
                    return b'id: 1\nevent: message\ndata: {"ok":true}\n\n'
                self._closed.wait()
                raise StopIteration

            def close(self):
                self._closed.set()

        def handler(_ctx):
            return runtime.Response(
                status=200,
                headers={"content-type": ["text/event-stream"]},
                cookies=[],
                body=b"",
                body_stream=_LiveBody(),
                is_base64=False,
            )

        return handler

    if name == "sse_stream_overrun":

        def handler(_ctx):
            def gen():
                yield b"x" * (4 * 1024 * 1024 + 1)

            return runtime.Response(
                status=200,
                headers={"content-type": ["text/event-stream"]},
                cookies=[],
                body=b"",
                body_stream=gen(),
                is_base64=False,
            )

        return handler

    if name == "safe_json_for_html":

        def handler(_ctx):
            return runtime.text(
                200,
                runtime.safe_json_for_html(
                    {
                        "html": "</script><div>&</div><",
                        "amp": "a&b",
                        "ls": "line\u2028sep",
                        "ps": "para\u2029sep",
                    }
                ),
            )

        return handler

    if name == "cookies_from_set_cookie_header":

        def handler(_ctx):
            return runtime.Response(
                status=200,
                headers={
                    "content-type": ["text/plain; charset=utf-8"],
                    "set-cookie": ["a=b; Path=/", "c=d; Path=/"],
                },
                cookies=["e=f; Path=/"],
                body=b"ok",
                is_base64=False,
            )

        return handler

    if name == "header_multivalue":

        def handler(_ctx):
            return runtime.Response(
                status=200,
                headers={
                    "content-type": ["text/plain; charset=utf-8"],
                    "x-multi": ["a", "b"],
                },
                cookies=[],
                body=b"ok",
                is_base64=False,
            )

        return handler

    if name == "cache_helpers":

        def handler(ctx):
            tag = runtime.etag("hello")
            return runtime.json(
                200,
                {
                    "cache_control_ssr": runtime.cache_control_ssr(),
                    "cache_control_ssg": runtime.cache_control_ssg(),
                    "cache_control_isr": runtime.cache_control_isr(60, 30),
                    "etag": tag,
                    "if_none_match_hit": runtime.matches_if_none_match(
                        getattr(getattr(ctx, "request", None), "headers", {}) or {},
                        tag,
                    ),
                    "vary": runtime.vary(["origin"], "accept-encoding", "Origin"),
                },
            )

        return handler

    if name == "cloudfront_helpers":

        def handler(ctx):
            headers = getattr(getattr(ctx, "request", None), "headers", {}) or {}
            return runtime.json(
                200,
                {
                    "origin_url": runtime.origin_url(headers),
                    "client_ip": runtime.client_ip(headers),
                },
            )

        return handler

    if name == "source_provenance":

        def handler(ctx):
            provenance = ctx.source_provenance()
            return runtime.json(
                200,
                {
                    "source_ip": ctx.source_ip(),
                    "source_provenance": {
                        "source_ip": provenance.source_ip,
                        "provider": provenance.provider,
                        "source": provenance.source,
                        "valid": provenance.valid,
                    },
                },
            )

        return handler

    return None


def _built_in_m12_middleware(runtime: Any, name: str):
    if name == "mw_a":

        def mw(ctx, next_handler):
            ctx.set("mw", "ok")
            getattr(ctx, "middleware_trace", []).append("mw_a")
            resp = next_handler(ctx)
            resp.headers["x-middleware"] = ["1"]
            return resp

        return mw

    if name == "mw_b":

        def mw(ctx, next_handler):
            getattr(ctx, "middleware_trace", []).append("mw_b")
            return next_handler(ctx)

        return mw

    if name == "timeout_5ms":
        return runtime.timeout_middleware(runtime.TimeoutConfig(default_timeout_ms=5))

    return None


def _built_in_event_middleware(name: str):
    if name == "evt_mw_a":

        def mw(ctx, _event, next_handler):
            ctx.set("mw", "ok")
            ctx.set("trace", ["evt_mw_a"])
            return next_handler()

        return mw

    if name == "evt_mw_b":

        def mw(ctx, _event, next_handler):
            existing = ctx.get("trace")
            trace = list(existing) if isinstance(existing, list) else []
            trace.append("evt_mw_b")
            ctx.set("trace", trace)
            return next_handler()

        return mw

    return None


def _built_in_sqs_handler(name: str):
    if name == "sqs_noop":
        return lambda _ctx, _msg: None

    if name == "sqs_always_fail":

        def handler(_ctx, _msg):
            raise RuntimeError("fail")

        return handler

    if name == "sqs_fail_on_body":

        def handler(_ctx, msg):
            if str((msg or {}).get("body") or "").strip() == "fail":
                raise RuntimeError("fail")

        return handler

    if name == "sqs_requires_event_middleware":

        def handler(ctx, _msg):
            if ctx.get("mw") != "ok":
                raise RuntimeError("missing middleware value")
            trace = ctx.get("trace")
            if not isinstance(trace, list) or ",".join(trace) != "evt_mw_a,evt_mw_b":
                raise RuntimeError("bad trace")

        return handler

    return None


def _built_in_kinesis_handler(runtime: Any, name: str, fixture: dict[str, Any]):
    if name == "kinesis_noop":
        return lambda _ctx, _record: None

    if name == "kinesis_always_fail":

        def handler(_ctx, _record):
            raise RuntimeError("fail")

        return handler

    if name == "kinesis_fail_on_data":

        def handler(_ctx, record):
            data_b64 = str(
                ((record or {}).get("kinesis") or {}).get("data") or ""
            ).strip()
            decoded = base64.b64decode(data_b64) if data_b64 else b""
            if decoded.decode("utf-8", errors="ignore").strip() == "fail":
                raise RuntimeError("fail")

        return handler

    if name == "kinesis_requires_event_middleware":

        def handler(ctx, _record):
            if ctx.get("mw") != "ok":
                raise RuntimeError("missing middleware value")
            trace = ctx.get("trace")
            if not isinstance(trace, list) or ",".join(trace) != "evt_mw_a,evt_mw_b":
                raise RuntimeError("bad trace")

        return handler

    if name == CLOUDWATCH_LOGS_SUBSCRIPTION_HANDLER:
        return make_cloudwatch_logs_subscription_kinesis_handler(
            fixture,
            _runtime_cloudwatch_logs_subscription_decoder(runtime),
        )

    return None


def _built_in_sns_handler(name: str):
    if name == "sns_static_a":
        return lambda _ctx, _record: {"handler": "a"}
    if name == "sns_static_b":
        return lambda _ctx, _record: {"handler": "b"}
    if name == "sns_echo_event_middleware":
        return lambda ctx, _record: {"mw": ctx.get("mw"), "trace": ctx.get("trace")}
    return None


def _built_in_dynamodb_stream_handler(runtime: Any, name: str):
    if name == "ddb_noop":
        return lambda _ctx, _record: None

    if name == "ddb_always_fail":

        def handler(_ctx, _record):
            raise RuntimeError("fail")

        return handler

    if name == "ddb_fail_on_event_name_remove":

        def handler(_ctx, record):
            if str((record or {}).get("eventName") or "").strip() == "REMOVE":
                raise RuntimeError("fail")

        return handler

    if name == "ddb_requires_event_middleware":

        def handler(ctx, _record):
            if ctx.get("mw") != "ok":
                raise RuntimeError("missing middleware value")
            trace = ctx.get("trace")
            if not isinstance(trace, list) or ",".join(trace) != "evt_mw_a,evt_mw_b":
                raise RuntimeError("bad trace")

        return handler

    if name == "ddb_require_normalized_summary":
        return lambda _ctx, record: _require_dynamodb_safe_summary(
            runtime, record, False
        )

    if name == "ddb_require_normalized_summary_fail_on_remove":
        return lambda _ctx, record: _require_dynamodb_safe_summary(
            runtime, record, True
        )

    if name == "ddb_observed_fail_on_remove":

        def handler(ctx, record):
            _require_dynamodb_safe_summary(runtime, record, False)
            if str((record or {}).get("eventName") or "").strip() == "REMOVE":
                raise RuntimeError("raw dynamodb remove failure: do-not-log")

        return handler

    return None


def _require_dynamodb_safe_summary(
    runtime: Any, record: Any, fail_on_remove: bool
) -> None:
    summary = runtime.normalize_dynamodb_stream_record(record)
    for key in (
        "table_name",
        "event_id",
        "event_name",
        "sequence_number",
        "stream_view_type",
    ):
        if not str(summary.get(key) or "").strip():
            raise RuntimeError(f"missing normalized dynamodb {key}")
    serialized_summary = json.dumps(summary, sort_keys=True)
    if not str(summary.get("safe_log") or "").strip() or any(
        sentinel in serialized_summary
        for sentinel in ("release#rel_123", "do-not-log", "previous-secret")
    ):
        raise RuntimeError("unsafe dynamodb stream summary")
    if (
        fail_on_remove
        and str((record or {}).get("eventName") or "").strip() == "REMOVE"
    ):
        raise RuntimeError("fail")


def _built_in_eventbridge_handler(runtime: Any, name: str):
    if name == "eventbridge_static_a":
        return lambda _ctx, _event: {"handler": "a"}
    if name == "eventbridge_static_b":
        return lambda _ctx, _event: {"handler": "b"}
    if name == "eventbridge_echo_event_middleware":
        return lambda ctx, _event: {"mw": ctx.get("mw"), "trace": ctx.get("trace")}
    if name == "eventbridge_workload_envelope":
        return lambda ctx, event: runtime.normalize_eventbridge_workload_envelope(
            ctx, event
        )
    if name == "eventbridge_scheduled_summary":
        return lambda ctx, event: runtime.normalize_eventbridge_scheduled_workload(
            ctx, event
        )
    if name == "eventbridge_observed_success":
        return lambda ctx, event: runtime.normalize_eventbridge_workload_envelope(
            ctx, event
        )
    if name == "eventbridge_observed_panic":

        def handler(_ctx, _event):
            raise RuntimeError("raw eventbridge panic: do-not-log")

        return handler
    if name == "eventbridge_require_workload_envelope":
        return lambda ctx, event: runtime.require_eventbridge_workload_envelope(
            ctx, event
        )
    return None


class _FixtureLambdaContext:
    def __init__(self, values: dict[str, Any]) -> None:
        self.aws_request_id = str(values.get("aws_request_id") or "").strip()
        self.awsRequestId = self.aws_request_id
        self.remaining_ms = int(values.get("remaining_ms") or 0)

    def get_remaining_time_in_millis(self) -> int:
        return self.remaining_ms if self.remaining_ms > 0 else 0


def _fixture_lambda_context(values: dict[str, Any] | None) -> _FixtureLambdaContext:
    return _FixtureLambdaContext(values or {})


@dataclass(slots=True)
class WebSocketCall:
    op: str
    endpoint: str
    connection_id: str
    data: bytes = b""


class FakeWebSocketManagementClient:
    def __init__(self, endpoint: str) -> None:
        self.endpoint = str(endpoint or "").strip()
        self.calls: list[WebSocketCall] = []
        self.post_error: Exception | None = None

    def post_to_connection(self, connection_id: str, data: bytes) -> None:
        self.calls.append(
            WebSocketCall(
                op="post_to_connection",
                endpoint=self.endpoint,
                connection_id=str(connection_id or "").strip(),
                data=bytes(data or b""),
            )
        )
        if self.post_error is not None:
            raise self.post_error

    def get_connection(self, connection_id: str) -> dict[str, Any]:
        self.calls.append(
            WebSocketCall(
                op="get_connection",
                endpoint=self.endpoint,
                connection_id=str(connection_id or "").strip(),
            )
        )
        return {}

    def delete_connection(self, connection_id: str) -> None:
        self.calls.append(
            WebSocketCall(
                op="delete_connection",
                endpoint=self.endpoint,
                connection_id=str(connection_id or "").strip(),
            )
        )


def _built_in_websocket_handler(runtime: Any, name: str):
    if name == "ws_connect_ok":

        def handler(ctx):
            ws = ctx.as_websocket()
            if ws is None:
                raise RuntimeError("missing websocket context")
            return runtime.json(
                200,
                {
                    "handler": "connect",
                    "route_key": ws.route_key,
                    "event_type": ws.event_type,
                    "connection_id": ws.connection_id,
                    "management_endpoint": ws.management_endpoint,
                    "request_id": getattr(ctx, "request_id", ""),
                },
            )

        return handler

    if name == "ws_disconnect_ok":

        def handler(ctx):
            ws = ctx.as_websocket()
            if ws is None:
                raise RuntimeError("missing websocket context")
            return runtime.json(
                200,
                {
                    "handler": "disconnect",
                    "route_key": ws.route_key,
                    "event_type": ws.event_type,
                    "connection_id": ws.connection_id,
                    "management_endpoint": ws.management_endpoint,
                    "request_id": getattr(ctx, "request_id", ""),
                },
            )

        return handler

    if name == "ws_default_send_json_ok":

        def handler(ctx):
            ws = ctx.as_websocket()
            if ws is None:
                raise RuntimeError("missing websocket context")
            ws.send_json_message({"ok": True})
            return runtime.json(
                200,
                {
                    "handler": "default",
                    "sent": True,
                    "route_key": ws.route_key,
                    "event_type": ws.event_type,
                    "connection_id": ws.connection_id,
                    "management_endpoint": ws.management_endpoint,
                    "request_id": getattr(ctx, "request_id", ""),
                },
            )

        return handler

    if name == "ws_default_send_json_fail":

        def handler(ctx):
            ws = ctx.as_websocket()
            if ws is None:
                raise RuntimeError("missing websocket context")
            ws.send_json_message({"ok": True})
            return runtime.json(200, {"sent": True})

        return handler

    if name == "ws_default_body_size":

        def handler(ctx):
            ws = ctx.as_websocket()
            if ws is None:
                raise RuntimeError("missing websocket context")
            return runtime.json(
                200,
                {
                    "handler": "default",
                    "body_len": len(ws.body),
                    "route_key": ws.route_key,
                    "event_type": ws.event_type,
                    "connection_id": ws.connection_id,
                    "management_endpoint": ws.management_endpoint,
                    "request_id": getattr(ctx, "request_id", ""),
                },
            )

        return handler

    if name == "ws_connect_deny":

        def handler(_ctx):
            raise runtime.AppError("app.unauthorized", "unauthorized")

        return handler

    if name == "ws_bad_request":

        def handler(_ctx):
            raise runtime.AppError("app.bad_request", "bad request")

        return handler

    return None


def run_fixture_m1(
    fixture: dict[str, Any],
) -> tuple[bool, str, Any, Any, _DummyEffectsApp]:
    runtime = _load_apptheory_runtime()
    ids = runtime.ManualIdGenerator()
    ids.push("req_test_123")
    effects = _DummyEffectsApp()
    app = runtime.create_app(
        tier="p0",
        clock=runtime.ManualClock(),
        id_generator=ids,
        observability=runtime.ObservabilityHooks(
            log=lambda record: effects.logs.append(_m1_log_record(record)),
            metric=lambda record: effects.metrics.append(
                {"name": record.name, "value": record.value, "tags": record.tags}
            ),
            span=lambda record: effects.spans.append(
                {"name": record.name, "attributes": record.attributes}
            ),
        ),
    )

    setup = fixture.get("setup", {}) or {}
    for name in setup.get("middlewares", []) or []:
        mw = _built_in_event_middleware(str(name or "").strip())
        if mw is None:
            raise RuntimeError(f"unknown event middleware {name!r}")
        app.use_events(mw)

    for route in setup.get("sqs", []) or []:
        handler = _built_in_sqs_handler(str(route.get("handler") or ""))
        if handler is None:
            raise RuntimeError(f"unknown sqs handler {route.get('handler')!r}")
        app.sqs(str(route.get("queue") or ""), handler)

    for route in setup.get("kinesis", []) or []:
        handler = _built_in_kinesis_handler(
            runtime, str(route.get("handler") or ""), fixture
        )
        if handler is None:
            raise RuntimeError(f"unknown kinesis handler {route.get('handler')!r}")
        app.kinesis(str(route.get("stream") or ""), handler)

    for route in setup.get("sns", []) or []:
        handler = _built_in_sns_handler(str(route.get("handler") or ""))
        if handler is None:
            raise RuntimeError(f"unknown sns handler {route.get('handler')!r}")
        app.sns(str(route.get("topic") or ""), handler)

    for route in setup.get("dynamodb", []) or []:
        handler = _built_in_dynamodb_stream_handler(
            runtime, str(route.get("handler") or "")
        )
        if handler is None:
            raise RuntimeError(f"unknown dynamodb handler {route.get('handler')!r}")
        app.dynamodb(str(route.get("table") or ""), handler)

    for route in setup.get("eventbridge", []) or []:
        handler = _built_in_eventbridge_handler(
            runtime, str(route.get("handler") or "")
        )
        if handler is None:
            raise RuntimeError(f"unknown eventbridge handler {route.get('handler')!r}")
        selector = runtime.EventBridgeSelector(
            rule_name=str(route.get("rule_name") or "").strip(),
            source=str(route.get("source") or "").strip(),
            detail_type=str(route.get("detail_type") or "").strip(),
        )
        app.event_bridge(selector, handler)

    input_ = fixture.get("input", {}) or {}
    aws_event = (input_ or {}).get("aws_event") or {}
    event = (aws_event or {}).get("event")
    if not isinstance(event, dict):
        raise RuntimeError("fixture missing input.aws_event.event")

    actual_output = None
    actual_error: Exception | None = None
    try:
        actual_output = app.handle_lambda(
            event, ctx=_fixture_lambda_context(input_.get("context") or {})
        )
    except Exception as exc:  # noqa: BLE001
        actual_error = exc
    expect_obj = fixture.get("expect", {}) or {}
    if "error" in expect_obj:
        if "output_json" in expect_obj:
            return (
                False,
                "fixture expect cannot set both error and output_json",
                {"message": str(actual_error or "").strip()} if actual_error else None,
                expect_obj.get("error"),
                _DummyEffectsApp(),
            )
        expected_error = expect_obj.get("error") or {}
        expected_msg = str((expected_error or {}).get("message") or "").strip()
        if actual_error is None:
            return (
                False,
                "expected error, got none",
                actual_output,
                expected_error,
                _DummyEffectsApp(),
            )
        actual_msg = str(actual_error).strip()
        if expected_msg and actual_msg != expected_msg:
            return (
                False,
                "error mismatch",
                {"message": actual_msg},
                expected_error,
                _DummyEffectsApp(),
            )
        return _compare_m1_side_effects_if_expected(
            fixture, effects, {"message": actual_msg}, expected_error
        )

    if "output_json" not in expect_obj:
        return (
            False,
            "missing expect.output_json or expect.error",
            actual_output,
            None,
            _DummyEffectsApp(),
        )
    if actual_error is not None:
        return (
            False,
            "unexpected error",
            {"message": str(actual_error).strip()},
            expect_obj.get("output_json"),
            _DummyEffectsApp(),
        )

    expected_output = expect_obj.get("output_json")
    if stable_json(expected_output) != stable_json(actual_output):
        return (
            False,
            "output_json mismatch",
            actual_output,
            expected_output,
            _DummyEffectsApp(),
        )

    return _compare_m1_side_effects_if_expected(
        fixture, effects, actual_output, expected_output
    )


def _compare_m1_side_effects_if_expected(
    fixture: dict[str, Any],
    effects: _DummyEffectsApp,
    actual: Any,
    expected: Any,
) -> tuple[bool, str, Any, Any, _DummyEffectsApp]:
    expect_obj = fixture.get("expect", {}) or {}
    if (
        "logs" not in expect_obj
        and "metrics" not in expect_obj
        and "spans" not in expect_obj
    ):
        return True, "", actual, expected, effects
    if (expect_obj.get("logs") or []) != effects.logs:
        return False, "logs mismatch", actual, expected, effects
    if (expect_obj.get("metrics") or []) != effects.metrics:
        return False, "metrics mismatch", actual, expected, effects
    if (expect_obj.get("spans") or []) != effects.spans:
        return False, "spans mismatch", actual, expected, effects
    return True, "", actual, expected, effects


def uses_cloudwatch_logs_subscription_handler(fixture: dict[str, Any]) -> bool:
    setup = fixture.get("setup", {}) or {}
    return any(
        str((route or {}).get("handler") or "").strip()
        == CLOUDWATCH_LOGS_SUBSCRIPTION_HANDLER
        for route in setup.get("kinesis", []) or []
    )


def build_cloudwatch_logs_subscription_expectations(
    fixture: dict[str, Any],
) -> dict[str, dict[str, Any]] | None:
    uses_handler = uses_cloudwatch_logs_subscription_handler(fixture)
    expectation_root = (fixture.get("expect", {}) or {}).get(
        "cloudwatch_logs_subscription"
    )
    if not expectation_root:
        if uses_handler:
            raise RuntimeError("fixture missing expect.cloudwatch_logs_subscription")
        return None
    if not uses_handler:
        raise RuntimeError(
            "expect.cloudwatch_logs_subscription requires kinesis_require_cloudwatch_logs_subscription handler"
        )

    expected_records = expectation_root.get("records") or []
    if not isinstance(expected_records, list) or not expected_records:
        raise RuntimeError(
            "fixture missing expect.cloudwatch_logs_subscription.records"
        )

    input_records = (
        ((fixture.get("input", {}) or {}).get("aws_event") or {}).get("event") or {}
    ).get("Records")
    if not isinstance(input_records, list) or not input_records:
        raise RuntimeError(
            "cloudwatch logs subscription fixture missing kinesis input records"
        )

    by_record_id: dict[str, dict[str, Any]] = {}
    for index, expected in enumerate(expected_records):
        record_id = str((expected or {}).get("record_id") or "").strip()
        if not record_id:
            raise RuntimeError(
                f"expect.cloudwatch_logs_subscription.records[{index}] missing record_id"
            )
        if record_id in by_record_id:
            raise RuntimeError(
                f"duplicate cloudwatch logs subscription expectation for record_id {record_id!r}"
            )
        normalized = dict(expected or {})
        normalized["record_id"] = record_id
        validate_cloudwatch_logs_subscription_expectation_record(normalized)
        by_record_id[record_id] = normalized

    seen_input_record_ids: set[str] = set()
    for index, record in enumerate(input_records):
        record_id = str((record or {}).get("eventID") or "").strip()
        if not record_id:
            raise RuntimeError(
                f"kinesis input Records[{index}] missing eventID for cloudwatch logs subscription expectation"
            )
        if record_id in seen_input_record_ids:
            raise RuntimeError(f"duplicate kinesis input record_id {record_id!r}")
        seen_input_record_ids.add(record_id)
        if record_id not in by_record_id:
            raise RuntimeError(
                f"missing cloudwatch logs subscription expectation for kinesis record_id {record_id!r}"
            )

    for record_id in by_record_id:
        if record_id not in seen_input_record_ids:
            raise RuntimeError(
                f"extra cloudwatch logs subscription expectation for record_id {record_id!r}"
            )

    return by_record_id


def validate_cloudwatch_logs_subscription_expectation_record(
    expected: dict[str, Any],
) -> None:
    record_id = str((expected or {}).get("record_id") or "").strip()
    if expected.get("decode_error") is True:
        has_decoded_fields = (
            str(expected.get("message_type") or "").strip()
            or str(expected.get("owner") or "").strip()
            or str(expected.get("log_group") or "").strip()
            or str(expected.get("log_stream") or "").strip()
            or bool(expected.get("subscription_filters") or [])
            or bool(expected.get("log_events") or [])
            or bool(expected.get("safe_summary") or {})
            or bool(expected.get("forbidden_safe_log_substrings") or [])
        )
        if has_decoded_fields:
            raise RuntimeError(
                f"cloudwatch logs subscription record_id {record_id!r} has decode_error=true and decoded fields"
            )
        return

    missing: list[str] = []
    if not str(expected.get("message_type") or "").strip():
        missing.append("message_type")
    if not str(expected.get("owner") or "").strip():
        missing.append("owner")
    if not str(expected.get("log_group") or "").strip():
        missing.append("log_group")
    if not str(expected.get("log_stream") or "").strip():
        missing.append("log_stream")
    if not isinstance(expected.get("subscription_filters"), list) or not expected.get(
        "subscription_filters"
    ):
        missing.append("subscription_filters")
    if not isinstance(expected.get("log_events"), list) or not expected.get(
        "log_events"
    ):
        missing.append("log_events")
    safe_summary = expected.get("safe_summary")
    if not isinstance(safe_summary, dict) or not safe_summary:
        missing.append("safe_summary")
    if missing:
        raise RuntimeError(
            f"cloudwatch logs subscription record_id {record_id!r} expectation missing {', '.join(missing)}; "
            "malformed records must set decode_error=true"
        )

    for index, value in enumerate(expected.get("subscription_filters") or []):
        if not str(value or "").strip():
            raise RuntimeError(
                f"cloudwatch logs subscription record_id {record_id!r} subscription_filters[{index}] is empty"
            )
    for index, event in enumerate(expected.get("log_events") or []):
        if not str((event or {}).get("id") or "").strip():
            raise RuntimeError(
                f"cloudwatch logs subscription record_id {record_id!r} log_events[{index}] missing id"
            )
        if not str((event or {}).get("message") or "").strip():
            raise RuntimeError(
                f"cloudwatch logs subscription record_id {record_id!r} log_events[{index}] missing message"
            )
    if cloudwatch_logs_safe_summary_contains_forbidden(
        safe_summary,
        expected.get("forbidden_safe_log_substrings") or [],
    ):
        raise RuntimeError(
            f"cloudwatch logs subscription record_id {record_id!r} safe_summary contains forbidden raw log substring"
        )


def _runtime_cloudwatch_logs_subscription_decoder(runtime: Any):
    helper = getattr(runtime, "decode_cloudwatch_logs_subscription_record", None)
    if not callable(helper):
        helper = getattr(runtime, "decode_cloudwatch_logs_subscription", None)
    if not callable(helper):
        return missing_cloudwatch_logs_subscription_decoder
    return lambda record: helper(record)


def missing_cloudwatch_logs_subscription_decoder(_record: Any) -> dict[str, Any]:
    raise RuntimeError(CLOUDWATCH_LOGS_SUBSCRIPTION_MISSING_HELPER)


def make_cloudwatch_logs_subscription_kinesis_handler(
    fixture: dict[str, Any],
    decoder: Any | None = None,
):
    expectations = build_cloudwatch_logs_subscription_expectations(fixture)
    if decoder is None:
        decoder = missing_cloudwatch_logs_subscription_decoder

    def handler(_ctx: Any, record: dict[str, Any]) -> None:
        if expectations is None:
            raise RuntimeError(
                "fixture missing validated cloudwatch logs subscription expectations"
            )
        record_id = str((record or {}).get("eventID") or "").strip()
        expected = expectations.get(record_id)
        if expected is None:
            raise RuntimeError(
                f"missing cloudwatch logs subscription expectation for kinesis record_id {record_id!r}"
            )

        actual = decoder(record)
        if expected.get("decode_error") is True:
            raise RuntimeError(
                f"cloudwatch logs subscription record_id {record_id!r} expected decode_error=true, got decoded record"
            )

        ok, reason = compare_cloudwatch_logs_subscription_decoded_record(
            expected, actual
        )
        if not ok:
            raise RuntimeError(reason)

    return handler


def compare_cloudwatch_logs_subscription_decoded_record(
    expected: dict[str, Any],
    actual: dict[str, Any],
) -> tuple[bool, str]:
    record_id = str((expected or {}).get("record_id") or "").strip()
    actual_record_id = str((actual or {}).get("record_id") or "").strip()
    if actual_record_id and actual_record_id != record_id:
        return (
            False,
            f"cloudwatch logs subscription record_id mismatch: expected {record_id!r}, got {actual_record_id!r}",
        )
    for key in ("message_type", "owner", "log_group", "log_stream"):
        if (
            str((actual or {}).get(key) or "").strip()
            != str((expected or {}).get(key) or "").strip()
        ):
            return (
                False,
                f"cloudwatch logs subscription record_id {record_id!r} {key} mismatch",
            )
    expected_filters = (expected or {}).get("subscription_filters") or []
    actual_filters = (actual or {}).get("subscription_filters") or []
    if expected_filters != actual_filters:
        return (
            False,
            f"cloudwatch logs subscription record_id {record_id!r} subscription_filters mismatch",
        )
    expected_events = (expected or {}).get("log_events") or []
    actual_events = (actual or {}).get("log_events") or []
    if expected_events != actual_events:
        return (
            False,
            f"cloudwatch logs subscription record_id {record_id!r} log_events mismatch",
        )
    expected_summary = (expected or {}).get("safe_summary") or {}
    actual_summary = (actual or {}).get("safe_summary") or {}
    if expected_summary != actual_summary:
        return (
            False,
            f"cloudwatch logs subscription record_id {record_id!r} safe_summary mismatch",
        )
    if cloudwatch_logs_safe_summary_contains_forbidden(
        actual_summary,
        (expected or {}).get("forbidden_safe_log_substrings") or [],
    ):
        return (
            False,
            f"cloudwatch logs subscription record_id {record_id!r} safe_summary contains forbidden raw log substring",
        )
    return True, ""


def cloudwatch_logs_safe_summary_contains_forbidden(
    safe_summary: Any, forbidden_substrings: Any
) -> bool:
    if not isinstance(safe_summary, dict) or not isinstance(forbidden_substrings, list):
        return False
    serialized = json.dumps(safe_summary, sort_keys=True, separators=(",", ":"))
    return any(
        str(substring or "") and str(substring) in serialized
        for substring in forbidden_substrings
    )


def _m1_log_record(record: Any) -> dict[str, Any]:
    output = {
        "level": getattr(record, "level", ""),
        "event": getattr(record, "event", ""),
        "request_id": getattr(record, "request_id", ""),
        "tenant_id": getattr(record, "tenant_id", ""),
        "method": getattr(record, "method", ""),
        "path": getattr(record, "path", ""),
        "status": getattr(record, "status", 0),
        "error_code": getattr(record, "error_code", ""),
    }
    for name in (
        "trigger",
        "correlation_id",
        "source",
        "detail_type",
        "table_name",
        "event_id",
        "event_name",
    ):
        value = str(getattr(record, name, "") or "").strip()
        if value:
            output[name] = value
    return output


def _p2_log_record(record: Any, *, include_duration: bool = False) -> dict[str, Any]:
    output = {
        "level": getattr(record, "level", ""),
        "event": getattr(record, "event", ""),
        "request_id": getattr(record, "request_id", ""),
        "tenant_id": getattr(record, "tenant_id", ""),
        "method": getattr(record, "method", ""),
        "path": getattr(record, "path", ""),
        "status": getattr(record, "status", 0),
        "error_code": getattr(record, "error_code", ""),
    }
    if include_duration:
        output["duration_ms"] = getattr(record, "duration_ms", 0)
    trace_id = str(getattr(record, "trace_id", "") or "").strip()
    if trace_id:
        output["trace_id"] = trace_id
    return output


def canonical_response_from_apigw_proxy(resp: dict[str, Any]) -> CanonicalResponse:
    status = int(resp.get("statusCode") or 0)
    is_base64 = bool(resp.get("isBase64Encoded"))
    body_str = str(resp.get("body") or "")
    body = base64.b64decode(body_str) if is_base64 else body_str.encode("utf-8")

    headers: dict[str, list[str]] = {}
    multi = resp.get("multiValueHeaders") or {}
    if isinstance(multi, dict):
        for key, values in multi.items():
            headers[str(key)] = [str(v) for v in (values or [])]
    single = resp.get("headers") or {}
    if isinstance(single, dict):
        for key, value in single.items():
            if key in headers:
                continue
            headers[str(key)] = [str(value)]

    headers = canonicalize_headers(headers)
    cookies = list(headers.get("set-cookie", []))
    if "set-cookie" in headers:
        del headers["set-cookie"]

    return CanonicalResponse(
        status=status,
        headers=headers,
        cookies=cookies,
        body=body,
        is_base64=is_base64,
    )


def compare_websocket_calls(
    expected: list[dict[str, Any]] | None, fake: FakeWebSocketManagementClient | None
) -> str:
    exp_calls = expected or []
    if not exp_calls:
        if fake is None or not fake.calls:
            return ""
        return f"unexpected ws_calls ({len(fake.calls)})"
    if fake is None:
        return "expected ws_calls but client was not created"
    if len(exp_calls) != len(fake.calls):
        return f"ws_calls length mismatch: expected {len(exp_calls)}, got {len(fake.calls)}"

    for i, exp in enumerate(exp_calls):
        got = fake.calls[i]
        if str(exp.get("op") or "").strip() != got.op:
            return f"ws_calls[{i}].op mismatch"
        endpoint = str(exp.get("endpoint") or "").strip()
        if endpoint and endpoint != got.endpoint:
            return f"ws_calls[{i}].endpoint mismatch"
        if str(exp.get("connection_id") or "").strip() != got.connection_id:
            return f"ws_calls[{i}].connection_id mismatch"

        data_obj = exp.get("data")
        if data_obj is None:
            if got.data:
                return f"ws_calls[{i}].data mismatch"
            continue
        want = decode_fixture_body(data_obj)
        if want != got.data:
            return f"ws_calls[{i}].data mismatch"

    return ""


def run_fixture_m2(
    fixture: dict[str, Any],
) -> tuple[bool, str, CanonicalResponse, dict[str, Any], FixtureApp]:
    runtime = _load_apptheory_runtime()

    fake: FakeWebSocketManagementClient | None = None

    def websocket_client_factory(endpoint: str, _ctx):
        nonlocal fake
        if fake is None:
            fake = FakeWebSocketManagementClient(endpoint)
            for route in (fixture.get("setup", {}) or {}).get("websockets", []) or []:
                if (
                    str(route.get("handler") or "").strip()
                    == "ws_default_send_json_fail"
                ):
                    fake.post_error = RuntimeError("testkit: post failed")
                    break
        return fake

    app = runtime.create_app(
        tier="p0",
        websocket_client_factory=websocket_client_factory,
    )

    setup = fixture.get("setup", {}) or {}
    for route in setup.get("websockets", []) or []:
        handler = _built_in_websocket_handler(runtime, str(route.get("handler") or ""))
        if handler is None:
            raise RuntimeError(f"unknown websocket handler {route.get('handler')!r}")
        app.websocket(str(route.get("route_key") or ""), handler)

    input_ = fixture.get("input", {}) or {}
    aws_event = (input_ or {}).get("aws_event") or {}
    event = (aws_event or {}).get("event")
    if not isinstance(event, dict):
        raise RuntimeError("fixture missing input.aws_event.event")

    out = app.handle_lambda(event, ctx={})
    if not isinstance(out, dict):
        raise RuntimeError(f"expected websocket proxy response, got {type(out)!r}")

    actual = canonical_response_from_apigw_proxy(out)
    expected = fixture.get("expect", {}).get("response", {})
    ok, reason, actual, expected, dummy = run_fixture_compare(
        fixture, actual, expected, _DummyEffectsApp()
    )
    if not ok:
        return ok, reason, actual, expected, dummy

    ws_reason = compare_websocket_calls(
        (fixture.get("expect", {}) or {}).get("ws_calls"), fake
    )
    if ws_reason:
        return False, ws_reason, actual, expected, dummy

    return True, "", actual, expected, dummy


def run_fixture_m3(
    fixture: dict[str, Any],
) -> tuple[bool, str, CanonicalResponse, dict[str, Any], FixtureApp]:
    runtime = _load_apptheory_runtime()
    app = runtime.create_app(tier="p0")

    setup = fixture.get("setup", {}) or {}
    for route in setup.get("routes", []) or []:
        name = str(route.get("handler", ""))
        handler = _built_in_apptheory_handler(runtime, name)
        if handler is None:
            raise RuntimeError(f"unknown handler {name!r}")
        app.handle(
            route.get("method", ""),
            route.get("path", ""),
            handler,
            auth_required=bool(route.get("auth_required")),
        )

    input_ = fixture.get("input", {}) or {}
    aws_event = (input_ or {}).get("aws_event") or {}
    event = (aws_event or {}).get("event")
    if not isinstance(event, dict):
        raise RuntimeError("fixture missing input.aws_event.event")

    out = app.handle_lambda(event, ctx={})
    if not isinstance(out, dict):
        raise RuntimeError(f"expected apigw proxy response, got {type(out)!r}")

    actual = canonical_response_from_apigw_proxy(out)
    expected = fixture.get("expect", {}).get("response", {})
    return run_fixture_compare(fixture, actual, expected, _DummyEffectsApp())


def run_fixture_m12(
    fixture: dict[str, Any],
) -> tuple[bool, str, CanonicalResponse, dict[str, Any], FixtureApp]:
    runtime = _load_apptheory_runtime()
    ids = runtime.ManualIdGenerator()
    ids.push("req_test_123")
    effects = _DummyEffectsApp()

    setup = fixture.get("setup", {})
    limits = setup.get("limits", {}) or {}
    app = runtime.create_app(
        tier="p1",
        http_error_format=str(setup.get("http_error_format") or ""),
        request_id_source=str(setup.get("request_id_source") or ""),
        id_generator=ids,
        limits=runtime.Limits(
            max_request_bytes=int(limits.get("max_request_bytes") or 0),
            max_response_bytes=int(limits.get("max_response_bytes") or 0),
        ),
        auth_hook=lambda ctx: _fixture_auth_hook(runtime, ctx),
    )

    for name in setup.get("middlewares", []) or []:
        mw = _built_in_m12_middleware(runtime, str(name or "").strip())
        if mw is None:
            raise RuntimeError(f"unknown middleware {name!r}")
        app.use(mw)

    for route in setup.get("routes", []) or []:
        name = str(route.get("handler", ""))
        handler = _built_in_apptheory_handler(runtime, name, effects)
        if handler is None:
            raise RuntimeError(f"unknown handler {name!r}")
        app.handle(
            route.get("method", ""),
            route.get("path", ""),
            handler,
            auth_required=bool(route.get("auth_required")),
        )

    input_ = fixture.get("input", {}).get("request", {})
    req_body = decode_fixture_body(input_.get("body"))
    req = runtime.Request(
        method=input_.get("method", ""),
        path=input_.get("path", ""),
        query=input_.get("query") or {},
        headers=input_.get("headers") or {},
        body=req_body,
        is_base64=bool(input_.get("is_base64")),
    )

    runtime_ctx = {
        "remaining_ms": int(
            (fixture.get("input", {}).get("context", {}) or {}).get("remaining_ms") or 0
        )
    }
    resp = app.serve(req, runtime_ctx)
    actual = CanonicalResponse(
        status=resp.status,
        headers=resp.headers,
        cookies=resp.cookies,
        body=resp.body,
        is_base64=resp.is_base64,
    )

    expected = fixture.get("expect", {}).get("response", {})
    time.sleep(0.03)
    return run_fixture_compare(fixture, actual, expected, effects)


def run_fixture_m14(
    fixture: dict[str, Any],
) -> tuple[bool, str, CanonicalResponse, dict[str, Any], FixtureApp]:
    runtime = _load_apptheory_runtime()
    ids = runtime.ManualIdGenerator()
    ids.push("req_test_123")

    setup = fixture.get("setup", {})
    limits = setup.get("limits", {}) or {}
    app = runtime.create_app(
        tier="p1",
        http_error_format=str(setup.get("http_error_format") or ""),
        request_id_source=str(setup.get("request_id_source") or ""),
        id_generator=ids,
        limits=runtime.Limits(
            max_request_bytes=int(limits.get("max_request_bytes") or 0),
            max_response_bytes=int(limits.get("max_response_bytes") or 0),
        ),
        auth_hook=lambda ctx: _fixture_auth_hook(runtime, ctx),
    )

    actual_error: Exception | None = None
    try:
        for name in setup.get("middlewares", []) or []:
            mw = _built_in_m12_middleware(runtime, str(name or "").strip())
            if mw is None:
                raise RuntimeError(f"unknown middleware {name!r}")
            app.use(mw)

        for route in setup.get("routes", []) or []:
            name = str(route.get("handler", ""))
            handler = _built_in_apptheory_handler(runtime, name)
            if handler is None:
                raise RuntimeError(f"unknown handler {name!r}")
            app.handle(
                route.get("method", ""),
                route.get("path", ""),
                handler,
                auth_required=bool(route.get("auth_required")),
            )
    except Exception as exc:  # noqa: BLE001
        actual_error = exc

    if expects_setup_error(fixture):
        return compare_setup_error(fixture, actual_error)
    if actual_error is not None:
        raise actual_error

    input_ = fixture.get("input", {}).get("request", {})
    req_body = decode_fixture_body(input_.get("body"))
    req = runtime.Request(
        method=input_.get("method", ""),
        path=input_.get("path", ""),
        query=input_.get("query") or {},
        headers=input_.get("headers") or {},
        body=req_body,
        is_base64=bool(input_.get("is_base64")),
    )

    runtime_ctx = {
        "remaining_ms": int(
            (fixture.get("input", {}).get("context", {}) or {}).get("remaining_ms") or 0
        )
    }
    resp = app.serve(req, runtime_ctx)

    chunks: list[bytes] = []
    parts: list[bytes] = []
    if resp.body:
        chunks.append(bytes(resp.body))
        parts.append(bytes(resp.body))

    stream_error_code = ""
    stream = getattr(resp, "body_stream", None)
    if stream is not None:
        try:
            for chunk in stream:
                b = bytes(chunk or b"")
                chunks.append(b)
                parts.append(b)
        except Exception as exc:  # noqa: BLE001
            if isinstance(exc, runtime.AppError):
                stream_error_code = str(exc.code or "")
            else:
                stream_error_code = "app.internal"

    actual = CanonicalResponse(
        status=resp.status,
        headers=resp.headers,
        cookies=resp.cookies,
        body=b"".join(parts),
        is_base64=resp.is_base64,
        chunks=chunks,
        stream_error_code=stream_error_code,
    )

    expected = fixture.get("expect", {}).get("response", {})
    return run_fixture_compare(fixture, actual, expected, _DummyEffectsApp())


# The fixture-facing contract vector for the MCP OAuth facade's own default
# values. They are the pinned values of
# contract-tests/fixtures/routing/mcp-route-algebra/expectations.json, so a
# fixture that omits a field still drives the bytes the runtime contract pins.
_FIXTURE_MCP_FACADE_DEFAULTS = {
    "issuer": "https://issuer.example.com/",
    "jwks_uri": "https://issuer.example.com/jwks.json?set=active",
    "public_base_url": "https://front.example.com/",
    "resource_metadata_url": (
        "https://front.example.com/.well-known/oauth-protected-resource/acme/mcp"
    ),
    "scopes": ["namespace:use"],
}


def _fixture_mcp_facade_value(value: Any, fallback: str) -> str:
    text = str(value or "").strip()
    return fallback if not text else text


# The runtimes document a one-second front-door secret refresh floor: a
# mismatch-triggered re-read is floored so a wrong header cannot thrash
# Parameter Store. A rotation fixture serves a warmup request, waits past the
# floor, then serves the request that carries the rotated value.
_FIXTURE_FRONT_DOOR_ROTATION_PAUSE_SECONDS = 1.1


def _fixture_front_door_parameter_source(reads: Any) -> Any:
    """Serves the ordered read results a fixture declares for the parameter.

    A null entry is a read failure and the last entry repeats, so the corpus
    pins the parameter form -- including an unreadable parameter and a rotation
    -- without an AWS call.
    """
    values = [None if value is None else str(value) for value in (reads or [])]
    state = {"read": 0}

    def read(parameter_name: str) -> str:
        if not values:
            raise RuntimeError(f"front-door parameter {parameter_name} is unreadable")
        index = state["read"]
        value = values[min(index, len(values) - 1)]
        if index < len(values) - 1:
            state["read"] = index + 1
        if value is None:
            raise RuntimeError(f"front-door parameter {parameter_name} is unreadable")
        return value

    return read


def _fixture_mcp_facade_token(runtime: Any, entry: Any) -> Any:
    if isinstance(entry, str):
        return runtime.BearerTokenRecord(token=entry)
    record = entry or {}
    return runtime.BearerTokenRecord(
        token=str(record.get("token") or ""),
        subject=str(record.get("subject") or ""),
        audience=str(record.get("audience") or ""),
        scopes=[str(scope) for scope in (record.get("scopes") or [])],
    )


def register_fixture_mcp_facade(runtime: Any, app: Any, setup: dict[str, Any]) -> None:
    """Mounts the real MCP OAuth facade on a p0 fixture application.

    The facade is mounted, not reimplemented: every response a fixture observes
    is the runtime's own route behavior.
    """

    scopes = [str(scope) for scope in (setup.get("scopes") or [])]
    if not scopes:
        scopes = list(_FIXTURE_MCP_FACADE_DEFAULTS["scopes"])
    scope_map = {
        str(template["kind"]): list(scopes)
        for template in runtime.supported_endpoint_templates()
    }

    config = runtime.FacadeConfig(
        issuer_url=_fixture_mcp_facade_value(
            setup.get("issuer"), _FIXTURE_MCP_FACADE_DEFAULTS["issuer"]
        ),
        jwks_uri=_fixture_mcp_facade_value(
            setup.get("jwks_uri"), _FIXTURE_MCP_FACADE_DEFAULTS["jwks_uri"]
        ),
        url_mode="public_base_url",
        public_base_url=_fixture_mcp_facade_value(
            setup.get("public_base_url"), _FIXTURE_MCP_FACADE_DEFAULTS["public_base_url"]
        ),
        scopes=scope_map,
        mcp_handler=lambda _ctx: runtime.Response(
            status=204, headers={}, cookies=[], body=b"", is_base64=False
        ),
        transport_posture="iam",
        origin_reachability=str(setup.get("origin_reachability") or ""),
    )

    verification = setup.get("front_door_verification") or None
    if verification:
        declared = {"header_name": str(verification.get("header_name") or "")}
        # Presence, not truthiness: an omitted form must reach the runtime as
        # absent so the exactly-one-of check fires, as it does in every runtime.
        if "secret_value" in verification:
            declared["secret_value"] = str(verification.get("secret_value") or "")
        if "secret_parameter_name" in verification:
            declared["secret_parameter_name"] = str(
                verification.get("secret_parameter_name") or ""
            )
        config.front_door_verification = runtime.FrontDoorVerification(**declared)
    if "front_door_parameter_reads" in setup:
        config.front_door_secret_reader = _fixture_front_door_parameter_source(
            setup.get("front_door_parameter_reads")
        )

    bearer = setup.get("bearer") or None
    if bearer:
        required_scopes = [str(scope) for scope in (bearer.get("required_scopes") or [])]
        records = [
            _fixture_mcp_facade_token(runtime, entry)
            for entry in (bearer.get("accepted_tokens") or [])
        ]
        config.transport_posture = "runtime-bearer"
        config.require_bearer_token = runtime.RequireBearerTokenOptions(
            resource_metadata_url=_fixture_mcp_facade_value(
                setup.get("resource_metadata_url"),
                _FIXTURE_MCP_FACADE_DEFAULTS["resource_metadata_url"],
            ),
            claims_validator=runtime.new_memory_bearer_token_validator(
                records,
                runtime.BearerTokenValidationOptions(
                    required_audience=str(bearer.get("required_audience") or ""),
                    required_scopes=required_scopes,
                ),
            ),
            required_scopes_func=lambda _ctx: list(required_scopes),
        )

    runtime.register_mcp_facade(app, config)


def _fixture_p0_request(runtime: Any, input_: dict[str, Any]) -> Any:
    """Builds the runtime request for one fixture request envelope.

    A p0 fixture may serve a warmup_request before the measured request.
    """
    return runtime.Request(
        method=input_.get("method", ""),
        path=input_.get("path", ""),
        query=input_.get("query") or {},
        headers=input_.get("headers") or {},
        body=decode_fixture_body(input_.get("body")),
        is_base64=bool(input_.get("is_base64")),
    )


def run_fixture_p0(
    fixture: dict[str, Any],
) -> tuple[bool, str, CanonicalResponse, dict[str, Any], FixtureApp]:
    runtime = _load_apptheory_runtime()
    setup = fixture.get("setup", {}) or {}
    app = runtime.create_app(
        tier="p0", http_error_format=str(setup.get("http_error_format") or "")
    )

    actual_error: Exception | None = None
    try:
        mcp_facade = setup.get("mcp_facade")
        if mcp_facade:
            register_fixture_mcp_facade(runtime, app, mcp_facade)
        for route in setup.get("routes", []) or []:
            app.handle(
                route.get("method", ""),
                route.get("path", ""),
                _route_handler_for_registration(runtime, route),
            )
    except Exception as exc:  # noqa: BLE001
        actual_error = exc

    if expects_setup_error(fixture):
        return compare_setup_error(fixture, actual_error)
    if actual_error is not None:
        raise actual_error

    aws_event = (fixture.get("input", {}) or {}).get("aws_event")
    if aws_event:
        source = str((aws_event or {}).get("source") or "").strip().lower()
        event = (aws_event or {}).get("event") or {}
        if source == "apigw_v2":
            out = app.serve_apigw_v2(event)
            actual = canonical_response_from_apigw_v2(out)
        elif source == "lambda_function_url":
            out = app.serve_lambda_function_url(event)
            actual = canonical_response_from_lambda_function_url(out)
        elif source == "alb":
            out = app.serve_alb(event)
            actual = canonical_response_from_apigw_proxy(out)
        else:
            raise RuntimeError(f"unknown aws_event source {source!r}")

        expected = fixture.get("expect", {}).get("response", {})
        return run_fixture_compare(fixture, actual, expected, _DummyEffectsApp())

    warmup = (fixture.get("input", {}) or {}).get("warmup_request")
    if warmup:
        app.serve(_fixture_p0_request(runtime, warmup))
        time.sleep(_FIXTURE_FRONT_DOOR_ROTATION_PAUSE_SECONDS)

    input_ = fixture.get("input", {}).get("request", {})
    req = _fixture_p0_request(runtime, input_)

    resp = app.serve(req)
    actual = CanonicalResponse(
        status=resp.status,
        headers=resp.headers,
        cookies=resp.cookies,
        body=resp.body,
        is_base64=resp.is_base64,
    )

    expected = fixture.get("expect", {}).get("response", {})
    return run_fixture_compare(fixture, actual, expected, _DummyEffectsApp())


def canonical_response_from_apigw_v2(resp: dict[str, Any]) -> CanonicalResponse:
    status = int(resp.get("statusCode") or 0)
    is_base64 = bool(resp.get("isBase64Encoded"))
    body_str = str(resp.get("body") or "")
    body = base64.b64decode(body_str) if is_base64 else body_str.encode("utf-8")

    headers: dict[str, list[str]] = {}
    multi = resp.get("multiValueHeaders") or {}
    if isinstance(multi, dict) and len(multi) > 0:
        for key, values in multi.items():
            headers[str(key)] = [str(v) for v in (values or [])]
    else:
        single = resp.get("headers") or {}
        for key, value in (single or {}).items():
            headers[str(key)] = [str(value)]

    cookies = [str(c) for c in (resp.get("cookies") or [])]

    return CanonicalResponse(
        status=status,
        headers=headers,
        cookies=cookies,
        body=body,
        is_base64=is_base64,
    )


def canonical_response_from_lambda_function_url(
    resp: dict[str, Any],
) -> CanonicalResponse:
    status = int(resp.get("statusCode") or 0)
    is_base64 = bool(resp.get("isBase64Encoded"))
    body_str = str(resp.get("body") or "")
    body = base64.b64decode(body_str) if is_base64 else body_str.encode("utf-8")

    headers: dict[str, list[str]] = {}
    for key, value in (resp.get("headers") or {}).items():
        headers[str(key)] = [str(value)]

    cookies = [str(c) for c in (resp.get("cookies") or [])]

    return CanonicalResponse(
        status=status,
        headers=headers,
        cookies=cookies,
        body=body,
        is_base64=is_base64,
    )


def run_fixture_p1(
    fixture: dict[str, Any],
) -> tuple[bool, str, CanonicalResponse, dict[str, Any], FixtureApp]:
    runtime = _load_apptheory_runtime()
    ids = runtime.ManualIdGenerator()
    ids.push("req_test_123")

    setup = fixture.get("setup", {})
    limits = setup.get("limits", {}) or {}
    cors_setup = setup.get("cors", None)
    cors = None
    if isinstance(cors_setup, dict):
        allowed_origins = None
        if "allowed_origins" in cors_setup:
            raw = cors_setup.get("allowed_origins")
            allowed_origins = [str(v) for v in raw] if isinstance(raw, list) else []

        allow_headers = None
        if "allow_headers" in cors_setup:
            raw = cors_setup.get("allow_headers")
            allow_headers = [str(v) for v in raw] if isinstance(raw, list) else []

        allow_methods = None
        if "allow_methods" in cors_setup:
            raw = cors_setup.get("allow_methods")
            allow_methods = [str(v) for v in raw] if isinstance(raw, list) else []

        if (
            allowed_origins is not None
            or allow_headers is not None
            or allow_methods is not None
            or bool(cors_setup.get("allow_credentials"))
        ):
            cors = runtime.CORSConfig(
                allowed_origins=allowed_origins,
                allow_credentials=bool(cors_setup.get("allow_credentials")),
                allow_headers=allow_headers,
                allow_methods=allow_methods,
            )
    app = runtime.create_app(
        tier="p1",
        http_error_format=str(setup.get("http_error_format") or ""),
        request_id_source=str(setup.get("request_id_source") or ""),
        id_generator=ids,
        limits=runtime.Limits(
            max_request_bytes=int(limits.get("max_request_bytes") or 0),
            max_response_bytes=int(limits.get("max_response_bytes") or 0),
        ),
        cors=cors,
        auth_hook=lambda ctx: _fixture_auth_hook(runtime, ctx),
    )

    for route in setup.get("routes", []) or []:
        name = str(route.get("handler", ""))
        handler = _built_in_apptheory_handler(runtime, name)
        if handler is None:
            raise RuntimeError(f"unknown handler {name!r}")
        app.handle(
            route.get("method", ""),
            route.get("path", ""),
            handler,
            auth_required=bool(route.get("auth_required")),
        )

    input_ = fixture.get("input", {}).get("request", {})
    req_body = decode_fixture_body(input_.get("body"))
    req = runtime.Request(
        method=input_.get("method", ""),
        path=input_.get("path", ""),
        query=input_.get("query") or {},
        headers=input_.get("headers") or {},
        body=req_body,
        is_base64=bool(input_.get("is_base64")),
    )

    runtime_ctx = {
        "remaining_ms": int(
            (fixture.get("input", {}).get("context", {}) or {}).get("remaining_ms") or 0
        )
    }
    resp = app.serve(req, runtime_ctx)
    actual = CanonicalResponse(
        status=resp.status,
        headers=resp.headers,
        cookies=resp.cookies,
        body=resp.body,
        is_base64=resp.is_base64,
    )

    expected = fixture.get("expect", {}).get("response", {})
    return run_fixture_compare(fixture, actual, expected, _DummyEffectsApp())


class _EMFListWriter:
    def __init__(self, lines: list[str]) -> None:
        self.lines = lines

    def write(self, value: str) -> int:
        text = str(value)
        for line in text.splitlines():
            stripped = line.strip()
            if stripped:
                self.lines.append(stripped)
        return len(text)


def _built_in_apptheory_handler_p2(runtime: Any, name: str, effects: Any, clock: Any, app: Any):
    name = str(name or "").strip()
    if name == "advance_clock_25ms":

        def handler(_ctx):
            clock.advance(dt.timedelta(milliseconds=25))
            return runtime.text(200, "advanced")

        return handler

    if name == "advance_clock_13ms_internal":

        def handler(_ctx):
            clock.advance(dt.timedelta(milliseconds=13))
            raise runtime.AppTheoryError("app.internal", "internal error")

        return handler

    if name == "record_refusal_event_state_consume":
        # The worked TheoryMCP-shaped example: a consumer refused because its
        # cursor is behind the producer's sequence.

        def handler(_ctx):
            app.record_refusal("event_state_consume", "stale_seq")
            return runtime.text(200, "refused")

        return handler

    if name == "record_refusal_request_derived_labels":
        # The same call made with values a handler derived from an inbound path
        # and namespace instead of declaring them as constants.

        def handler(_ctx):
            app.record_refusal("events/produce/tenant-3f9a1c", "type_outside_prefix:corp.orders/v2")
            return runtime.text(200, "refused")

        return handler

    return _built_in_apptheory_handler(runtime, name, effects)


def run_fixture_p2(
    fixture: dict[str, Any],
) -> tuple[bool, str, CanonicalResponse, dict[str, Any], FixtureApp]:
    runtime = _load_apptheory_runtime()
    ids = runtime.ManualIdGenerator()
    ids.push("req_test_123")
    clock = runtime.ManualClock(dt.datetime.fromtimestamp(0, tz=dt.UTC))

    effects = _DummyEffectsApp()
    emf_sink = (
        runtime.create_emf_metric_sink(
            clock=clock.now, writer=_EMFListWriter(effects.emf_logs)
        )
        if "emf_logs" in (fixture.get("expect", {}) or {})
        else None
    )

    setup = fixture.get("setup", {})
    limits = setup.get("limits", {}) or {}
    cors_setup = setup.get("cors", None)
    cors = None
    if isinstance(cors_setup, dict):
        allowed_origins = None
        if "allowed_origins" in cors_setup:
            raw = cors_setup.get("allowed_origins")
            allowed_origins = [str(v) for v in raw] if isinstance(raw, list) else []

        allow_headers = None
        if "allow_headers" in cors_setup:
            raw = cors_setup.get("allow_headers")
            allow_headers = [str(v) for v in raw] if isinstance(raw, list) else []

        allow_methods = None
        if "allow_methods" in cors_setup:
            raw = cors_setup.get("allow_methods")
            allow_methods = [str(v) for v in raw] if isinstance(raw, list) else []

        if (
            allowed_origins is not None
            or allow_headers is not None
            or allow_methods is not None
            or bool(cors_setup.get("allow_credentials"))
        ):
            cors = runtime.CORSConfig(
                allowed_origins=allowed_origins,
                allow_credentials=bool(cors_setup.get("allow_credentials")),
                allow_headers=allow_headers,
                allow_methods=allow_methods,
            )
    app = runtime.create_app(
        tier="p2",
        http_error_format=str(setup.get("http_error_format") or ""),
        request_id_source=str(setup.get("request_id_source") or ""),
        id_generator=ids,
        clock=clock,
        limits=runtime.Limits(
            max_request_bytes=int(limits.get("max_request_bytes") or 0),
            max_response_bytes=int(limits.get("max_response_bytes") or 0),
        ),
        cors=cors,
        auth_hook=lambda ctx: _fixture_auth_hook(runtime, ctx),
        policy_hook=lambda ctx: _fixture_policy_hook(runtime, ctx),
        observability=runtime.ObservabilityHooks(
            log=lambda r: effects.logs.append(_p2_log_record(r, include_duration=True)),
            metric=lambda r: (
                effects.metrics.append(
                    {
                        "name": r.name,
                        "value": r.value,
                        "duration_ms": r.duration_ms,
                        "tags": r.tags,
                    }
                ),
                emf_sink.record_metric(r) if emf_sink is not None else None,
            ),
            span=lambda r: effects.spans.append(
                {"name": r.name, "attributes": r.attributes}
            ),
        ),
    )

    for route in setup.get("routes", []) or []:
        name = str(route.get("handler", ""))
        handler = _built_in_apptheory_handler_p2(runtime, name, effects, clock, app)
        if handler is None:
            raise RuntimeError(f"unknown handler {name!r}")
        app.handle(
            route.get("method", ""),
            route.get("path", ""),
            handler,
            auth_required=bool(route.get("auth_required")),
        )

    input_ = fixture.get("input", {}).get("request", {})
    req_body = decode_fixture_body(input_.get("body"))
    req = runtime.Request(
        method=input_.get("method", ""),
        path=input_.get("path", ""),
        query=input_.get("query") or {},
        headers=input_.get("headers") or {},
        body=req_body,
        is_base64=bool(input_.get("is_base64")),
    )

    runtime_ctx = {
        "remaining_ms": int(
            (fixture.get("input", {}).get("context", {}) or {}).get("remaining_ms") or 0
        )
    }
    resp = app.serve(req, runtime_ctx)
    actual = CanonicalResponse(
        status=resp.status,
        headers=resp.headers,
        cookies=resp.cookies,
        body=resp.body,
        is_base64=resp.is_base64,
    )

    expected = fixture.get("expect", {}).get("response", {})
    return run_fixture_compare(fixture, actual, expected, effects)


def run_fixture_p2_output(
    fixture: dict[str, Any],
) -> tuple[bool, str, dict[str, Any], dict[str, Any], FixtureApp]:
    runtime = _load_apptheory_runtime()
    ids = runtime.ManualIdGenerator()
    ids.push("req_test_123")

    effects = _DummyEffectsApp()

    setup = fixture.get("setup", {})
    limits = setup.get("limits", {}) or {}
    cors_setup = setup.get("cors", None)
    cors = None
    if isinstance(cors_setup, dict):
        allowed_origins = None
        if "allowed_origins" in cors_setup:
            raw = cors_setup.get("allowed_origins")
            allowed_origins = [str(v) for v in raw] if isinstance(raw, list) else []

        allow_headers = None
        if "allow_headers" in cors_setup:
            raw = cors_setup.get("allow_headers")
            allow_headers = [str(v) for v in raw] if isinstance(raw, list) else []

        allow_methods = None
        if "allow_methods" in cors_setup:
            raw = cors_setup.get("allow_methods")
            allow_methods = [str(v) for v in raw] if isinstance(raw, list) else []

        if (
            allowed_origins is not None
            or allow_headers is not None
            or allow_methods is not None
            or bool(cors_setup.get("allow_credentials"))
        ):
            cors = runtime.CORSConfig(
                allowed_origins=allowed_origins,
                allow_credentials=bool(cors_setup.get("allow_credentials")),
                allow_headers=allow_headers,
                allow_methods=allow_methods,
            )
    app = runtime.create_app(
        tier="p2",
        request_id_source=str(setup.get("request_id_source") or ""),
        id_generator=ids,
        limits=runtime.Limits(
            max_request_bytes=int(limits.get("max_request_bytes") or 0),
            max_response_bytes=int(limits.get("max_response_bytes") or 0),
        ),
        cors=cors,
        auth_hook=lambda ctx: _fixture_auth_hook(runtime, ctx),
        policy_hook=lambda ctx: _fixture_policy_hook(runtime, ctx),
        observability=runtime.ObservabilityHooks(
            log=lambda r: effects.logs.append(_p2_log_record(r)),
            metric=lambda r: effects.metrics.append(
                {"name": r.name, "value": r.value, "tags": r.tags}
            ),
            span=lambda r: effects.spans.append(
                {"name": r.name, "attributes": r.attributes}
            ),
        ),
    )

    for route in setup.get("routes", []) or []:
        name = str(route.get("handler", ""))
        handler = _built_in_apptheory_handler(runtime, name)
        if handler is None:
            raise RuntimeError(f"unknown handler {name!r}")
        app.handle(
            route.get("method", ""),
            route.get("path", ""),
            handler,
            auth_required=bool(route.get("auth_required")),
        )

    aws_event = (fixture.get("input", {}) or {}).get("aws_event")
    if not aws_event:
        raise RuntimeError("fixture missing input.aws_event")
    source = str((aws_event or {}).get("source") or "").strip().lower()
    if source != "appsync":
        raise RuntimeError(f"unknown aws_event source {source!r}")

    actual_output = None
    actual_error: Exception | None = None
    try:
        actual_output = app.handle_lambda(
            (aws_event or {}).get("event") or {},
            ctx=_fixture_lambda_context(
                (fixture.get("input", {}) or {}).get("context") or {}
            ),
        )
    except Exception as exc:  # noqa: BLE001
        actual_error = exc

    expect_obj = fixture.get("expect", {}) or {}
    if "error" in expect_obj:
        if "output_json" in expect_obj:
            return (
                False,
                "fixture expect cannot set both error and output_json",
                {"message": str(actual_error or "").strip()} if actual_error else None,
                expect_obj.get("error"),
                effects,
            )
        expected_error = expect_obj.get("error") or {}
        expected_msg = str((expected_error or {}).get("message") or "").strip()
        if actual_error is None:
            return (
                False,
                "expected error, got none",
                actual_output,
                expected_error,
                effects,
            )
        actual_msg = str(actual_error).strip()
        if expected_msg and actual_msg != expected_msg:
            return (
                False,
                "error mismatch",
                {"message": actual_msg},
                expected_error,
                effects,
            )
        return True, "", {"message": actual_msg}, expected_error, effects

    if "output_json" not in expect_obj:
        return (
            False,
            "missing expect.output_json or expect.error",
            actual_output,
            None,
            effects,
        )
    if actual_error is not None:
        return (
            False,
            "unexpected error",
            {"message": str(actual_error).strip()},
            expect_obj.get("output_json"),
            effects,
        )

    expected_output = expect_obj.get("output_json")
    if stable_json(expected_output) != stable_json(actual_output):
        return False, "output_json mismatch", actual_output, expected_output, effects

    return True, "", actual_output, expected_output, effects


def _fixture_policy_hook(runtime, ctx):
    headers = getattr(getattr(ctx, "request", None), "headers", {}) or {}
    if str(
        (headers.get("x-force-rate-limit-content-type-lowercase") or [""])[0]
    ).strip():
        return runtime.PolicyDecision(
            code="app.rate_limited",
            message="rate limited",
            headers={
                "retry-after": ["1"],
                "content-type": ["text/plain; charset=utf-8"],
            },
        )
    if str((headers.get("x-force-rate-limit-content-type") or [""])[0]).strip():
        return runtime.PolicyDecision(
            code="app.rate_limited",
            message="rate limited",
            headers={
                "retry-after": ["1"],
                "Content-Type": ["text/plain; charset=utf-8"],
            },
        )
    if str((headers.get("x-force-rate-limit-multi-window") or [""])[0]).strip():
        return runtime.PolicyDecision(
            code="app.rate_limited",
            message="rate limited",
            headers={
                "retry-after": ["30"],
                "x-ratelimit-limit": ["2"],
                "x-ratelimit-remaining": ["0"],
                "x-ratelimit-reset": ["60"],
                "x-ratelimit-window": ["1m"],
            },
        )
    if str((headers.get("x-force-rate-limit-store-failure") or [""])[0]).strip():
        return runtime.PolicyDecision(
            code="app.overloaded",
            message="overloaded",
            headers={"retry-after": ["1"], "x-rate-limit-fail-closed": ["true"]},
        )
    if str((headers.get("x-force-rate-limit") or [""])[0]).strip():
        return runtime.PolicyDecision(
            code="app.rate_limited",
            message="rate limited",
            headers={"retry-after": ["1"]},
        )
    if str((headers.get("x-force-shed") or [""])[0]).strip():
        return runtime.PolicyDecision(
            code="app.overloaded",
            message="overloaded",
            headers={"retry-after": ["1"]},
        )
    return None


def _fixture_auth_hook(runtime, ctx):
    headers = getattr(getattr(ctx, "request", None), "headers", {}) or {}
    values = headers.get("authorization", [])
    authz = str(values[0]) if values else ""
    if not authz.strip():
        raise runtime.AppError("app.unauthorized", "unauthorized")
    if str((headers.get("x-force-forbidden") or [""])[0]).strip():
        raise runtime.AppError("app.forbidden", "forbidden")
    return "authorized"


def compare_emf_logs_if_expected(
    fixture: dict[str, Any],
    actual: CanonicalResponse,
    expected: dict[str, Any],
    app: FixtureApp,
) -> tuple[bool, str, CanonicalResponse, dict[str, Any], FixtureApp]:
    expect = fixture.get("expect", {}) or {}
    if "emf_logs" not in expect:
        return True, "", actual, expected, app
    if (expect.get("emf_logs") or []) != getattr(app, "emf_logs", []):
        return False, "emf_logs mismatch", actual, expected, app
    return True, "", actual, expected, app


def run_fixture_compare(
    fixture: dict[str, Any],
    actual: CanonicalResponse,
    expected: dict[str, Any],
    app: FixtureApp,
) -> tuple[bool, str, CanonicalResponse, dict[str, Any], FixtureApp]:
    if expected.get("status") != actual.status:
        return (
            False,
            f"status: expected {expected.get('status')}, got {actual.status}",
            actual,
            expected,
            app,
        )

    if bool(expected.get("is_base64")) != actual.is_base64:
        return False, "is_base64 mismatch", actual, expected, app

    if (expected.get("cookies") or []) != actual.cookies:
        return False, "cookies mismatch", actual, expected, app

    if not compare_headers(expected.get("headers"), actual.headers):
        return False, "headers mismatch", actual, expected, app

    expected_stream_error_code = str(expected.get("stream_error_code") or "")
    if expected_stream_error_code != actual.stream_error_code:
        return False, "stream_error_code mismatch", actual, expected, app

    if "body_json" in expected:
        try:
            actual_json = json.loads(actual.body.decode("utf-8"))
        except Exception:  # noqa: BLE001
            return False, "body_json mismatch", actual, expected, app
        if expected["body_json"] != actual_json:
            return False, "body_json mismatch", actual, expected, app

        if expected.get("body") is not None:
            expected_bytes = decode_fixture_body(expected.get("body"))
            if expected_bytes != actual.body:
                return False, "body mismatch", actual, expected, app

        if (fixture.get("expect", {}).get("logs") or []) != app.logs:
            return False, "logs mismatch", actual, expected, app
        if (fixture.get("expect", {}).get("metrics") or []) != app.metrics:
            return False, "metrics mismatch", actual, expected, app
        if (fixture.get("expect", {}).get("spans") or []) != app.spans:
            return False, "spans mismatch", actual, expected, app

        return compare_emf_logs_if_expected(fixture, actual, expected, app)

    expected_chunks_raw = expected.get("chunks")
    if isinstance(expected_chunks_raw, list) and len(expected_chunks_raw) > 0:
        expected_chunks = [decode_fixture_body(b) for b in expected_chunks_raw]
        if expected_chunks != actual.chunks:
            return False, "chunks mismatch", actual, expected, app

        expected_body = (
            decode_fixture_body(expected.get("body"))
            if expected.get("body") is not None
            else b"".join(expected_chunks)
        )
        if expected_body != actual.body:
            return False, "body mismatch", actual, expected, app

        if (fixture.get("expect", {}).get("logs") or []) != app.logs:
            return False, "logs mismatch", actual, expected, app
        if (fixture.get("expect", {}).get("metrics") or []) != app.metrics:
            return False, "metrics mismatch", actual, expected, app
        if (fixture.get("expect", {}).get("spans") or []) != app.spans:
            return False, "spans mismatch", actual, expected, app

        return compare_emf_logs_if_expected(fixture, actual, expected, app)

    if expected.get("body") is not None:
        expected_bytes = decode_fixture_body(expected.get("body"))
        if expected_bytes != actual.body:
            return False, "body mismatch", actual, expected, app

        if (fixture.get("expect", {}).get("logs") or []) != app.logs:
            return False, "logs mismatch", actual, expected, app
        if (fixture.get("expect", {}).get("metrics") or []) != app.metrics:
            return False, "metrics mismatch", actual, expected, app
        if (fixture.get("expect", {}).get("spans") or []) != app.spans:
            return False, "spans mismatch", actual, expected, app

        return compare_emf_logs_if_expected(fixture, actual, expected, app)

    if actual.body != b"":
        return False, "body mismatch", actual, expected, app

    if (fixture.get("expect", {}).get("logs") or []) != app.logs:
        return False, "logs mismatch", actual, expected, app
    if (fixture.get("expect", {}).get("metrics") or []) != app.metrics:
        return False, "metrics mismatch", actual, expected, app
    if (fixture.get("expect", {}).get("spans") or []) != app.spans:
        return False, "spans mismatch", actual, expected, app

    return compare_emf_logs_if_expected(fixture, actual, expected, app)


def debug_actual_for_expected(
    actual: CanonicalResponse, expected: dict[str, Any]
) -> dict[str, Any]:
    debug: dict[str, Any] = {
        "status": actual.status,
        "headers": canonicalize_headers(actual.headers),
        "cookies": actual.cookies,
        "is_base64": actual.is_base64,
    }
    if "body_json" in expected:
        try:
            debug["body_json"] = json.loads(actual.body.decode("utf-8"))
        except Exception:  # noqa: BLE001
            debug["body"] = {
                "encoding": "base64",
                "value": base64.b64encode(actual.body).decode("ascii"),
            }
    else:
        debug["body"] = {
            "encoding": "base64",
            "value": base64.b64encode(actual.body).decode("ascii"),
        }
    return debug


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--fixtures", default="contract-tests/fixtures")
    parser.add_argument("--id", dest="fixture_id", default="")
    parser.add_argument("--filter", dest="fixture_filter", default="")
    args = parser.parse_args()

    fixtures_root = Path(args.fixtures)
    fixtures = load_fixtures(fixtures_root)
    fixture_id = selected_fixture_id(args.fixture_id, args.fixture_filter)
    if fixture_id:
        fixtures = filter_fixtures_by_id(fixtures, fixture_id)

    failed: list[dict[str, Any]] = []
    for fixture in fixtures:
        ok, reason, actual, expected, app = run_fixture(fixture)
        if ok:
            continue
        print(f"FAIL {fixture['id']} — {fixture.get('name', '')}", file=sys.stderr)
        print(f"  {diagnostic_reason(reason)}", file=sys.stderr)
        expect_obj = fixture.get("expect", {}) or {}
        if "output_json" in expect_obj or "error" in expect_obj:
            if "error" in expect_obj:
                print(f"  expected.error: {redacted_diagnostic()}", file=sys.stderr)
                print(f"  got.error: {redacted_diagnostic()}", file=sys.stderr)
            else:
                print(
                    f"  expected.output_json: {redacted_diagnostic()}", file=sys.stderr
                )
                if "error" in reason:
                    print(f"  got.error: {redacted_diagnostic()}", file=sys.stderr)
                else:
                    print(
                        f"  got.output_json: {redacted_diagnostic()}", file=sys.stderr
                    )
        elif (
            "logging_profile_catalog" in expect_obj
            or "profile_validation_errors" in expect_obj
            or "profile_logs" in expect_obj
        ):
            if "logging_profile_catalog" in expect_obj:
                print(
                    f"  expected.logging_profile_catalog: {redacted_diagnostic()}",
                    file=sys.stderr,
                )
                print(
                    f"  got.logging_profile_catalog: {redacted_diagnostic()}",
                    file=sys.stderr,
                )
            if "profile_validation_errors" in expect_obj:
                print(
                    f"  expected.profile_validation_errors: {redacted_diagnostic()}",
                    file=sys.stderr,
                )
                print(
                    f"  got.profile_validation_errors: {redacted_diagnostic()}",
                    file=sys.stderr,
                )
            if "profile_logs" in expect_obj:
                print(
                    f"  expected.profile_logs: {redacted_diagnostic()}",
                    file=sys.stderr,
                )
                print(
                    f"  got.profile_logs: {redacted_diagnostic()}",
                    file=sys.stderr,
                )
        elif "microvm_contract_validation" in expect_obj:
            print(
                f"  expected.microvm_contract_validation: {redacted_diagnostic()}",
                file=sys.stderr,
            )
            print(
                f"  got.microvm_contract_validation: {redacted_diagnostic()}",
                file=sys.stderr,
            )
        elif "microvm_execution_role" in expect_obj:
            print(
                f"  expected.microvm_execution_role: {redacted_diagnostic()}",
                file=sys.stderr,
            )
            print(
                f"  got.microvm_execution_role: {redacted_diagnostic()}",
                file=sys.stderr,
            )
        elif "mcp" in expect_obj:
            print(f"  expected.mcp.step: {redacted_diagnostic()}", file=sys.stderr)
            print(f"  got.mcp.step: {redacted_diagnostic()}", file=sys.stderr)
        else:
            print(f"  expected: {redacted_diagnostic()}", file=sys.stderr)
            print(
                f"  got: {redacted_diagnostic()}",
                file=sys.stderr,
            )
            print(
                f"  expected.logs: {redacted_diagnostic()}",
                file=sys.stderr,
            )
            print(f"  got.logs: {redacted_diagnostic()}", file=sys.stderr)
            print(
                f"  expected.metrics: {redacted_diagnostic()}",
                file=sys.stderr,
            )
            print(f"  got.metrics: {redacted_diagnostic()}", file=sys.stderr)
            print(
                f"  expected.spans: {redacted_diagnostic()}",
                file=sys.stderr,
            )
            print(f"  got.spans: {redacted_diagnostic()}", file=sys.stderr)
        failed.append(fixture)

    if failed:
        print("\nFailed fixtures:", file=sys.stderr)
        for fixture in sorted(failed, key=lambda f: f["id"]):
            print(f"- {fixture['id']}", file=sys.stderr)
        return 1

    print(f"contract-tests(py): PASS ({len(fixtures)} fixtures)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
