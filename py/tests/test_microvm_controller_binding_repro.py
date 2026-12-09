"""Rows 41 and 49: the MicroVM controller surface binds tenant and namespace to the
verified principal, and refuses the legacy caller-tenant path."""

from __future__ import annotations

import json
import unittest

import apptheory as app


def _controller(**overrides: object) -> object:
    provider = app.create_fake_microvm_provider(now=1.0)
    registry = app.create_memory_microvm_session_registry()
    options: dict[str, object] = {
        "id_generator": lambda: "binding-session",
        "clock": lambda: 10.0,
        "logging": {"disabled": True},
        "namespace_claim": "namespace_id",
    }
    options.update(overrides)
    return app.create_real_microvm_controller(provider, registry, **options)


def _run_body(tenant_id: str, namespace: str) -> dict[str, object]:
    return {
        "tenant_id": tenant_id,
        "namespace": namespace,
        "image_ref": "image-ref",
        "image_version": "1",
        "network_connector_ref": "network-ref",
    }


def _serve(
    runtime: object,
    method: str,
    path: str,
    body: dict[str, object] | None = None,
    *,
    headers: dict[str, list[str]] | None = None,
) -> app.Response:
    merged = {
        "content-type": ["application/json"],
        "x-request-id": [f"req-binding-{method}-{path}"],
        **(headers or {}),
    }
    return runtime.serve(
        app.Request(
            method=method,
            path=path,
            headers=merged,
            body=json.dumps(body or {}).encode("utf-8"),
        )
    )


def _claim_runtime(claims: dict[str, object], controller: object) -> app.App:
    runtime = app.create_app(
        tier="p1",
        auth_principal_hook=lambda _ctx, _claims=claims: app.AuthPrincipal(
            identity="subject-1", claims=dict(_claims)
        ),
        tenant_claim="tenant_id",
    )
    app.register_microvm_controller_routes(runtime, controller)
    return runtime


def _legacy_runtime(controller: object) -> app.App:
    runtime = app.create_app(tier="p1", auth_hook=lambda _ctx: "subject-1")
    app.register_microvm_controller_routes(runtime, controller)
    return runtime


class MicroVMControllerBindingReproTest(unittest.TestCase):
    """Row 41: the namespace was read from the caller and copied into both sides of
    the authorization check, so it was never bound to the verified principal."""

    def test_repro_AT41_caller_supplied_namespace_is_not_authoritative(self) -> None:
        runtime = _claim_runtime({"tenant_id": "tenant-1"}, _controller())
        response = _serve(
            runtime,
            "POST",
            "/microvms",
            _run_body("tenant-1", "caller-namespace"),
            headers={
                "x-tenant-id": ["tenant-1"],
                "x-namespace-id": ["caller-namespace"],
            },
        )
        self.assertEqual(403, response.status, response.body.decode())
        self.assertEqual(
            app.MICROVM_ERROR_TENANT_BINDING_VIOLATION,
            json.loads(response.body.decode())["error"]["code"],
        )

    def test_repro_AT41_invoke_adapter_refuses_caller_namespace(self) -> None:
        runtime = _claim_runtime({"tenant_id": "tenant-1"}, _controller())
        _serve(
            runtime,
            "POST",
            "/microvms",
            _run_body("tenant-1", "caller-namespace"),
            headers={
                "x-tenant-id": ["tenant-1"],
                "x-namespace-id": ["caller-namespace"],
            },
        )
        response = _serve(
            runtime,
            "GET",
            "/microvms/binding-session/invoke/hello",
            headers={
                "x-tenant-id": ["tenant-1"],
                "x-namespace-id": ["caller-namespace"],
            },
        )
        self.assertEqual(403, response.status, response.body.decode())
        self.assertEqual(
            app.MICROVM_ERROR_TENANT_BINDING_VIOLATION,
            json.loads(response.body.decode())["error"]["code"],
        )

    def test_repro_AT49_legacy_caller_tenant_is_refused(self) -> None:
        runtime = _legacy_runtime(_controller())
        response = _serve(
            runtime,
            "POST",
            "/microvms",
            _run_body("tenant-1", "namespace-1"),
            headers={
                "x-tenant-id": ["tenant-1"],
                "x-namespace-id": ["namespace-1"],
            },
        )
        self.assertEqual(403, response.status, response.body.decode())
        error = json.loads(response.body.decode())["error"]
        self.assertEqual(app.MICROVM_ERROR_TENANT_BINDING_VIOLATION, error["code"])
        self.assertEqual(
            "apptheory: microvm controller route tenant is not derived from the verified claim",
            error["message"],
        )

    def test_repro_AT49_invoke_adapter_refuses_unverified_tenant(self) -> None:
        runtime = _legacy_runtime(_controller())
        _serve(
            runtime,
            "POST",
            "/microvms",
            _run_body("tenant-1", "namespace-1"),
            headers={
                "x-tenant-id": ["tenant-1"],
                "x-namespace-id": ["namespace-1"],
            },
        )
        response = _serve(
            runtime,
            "GET",
            "/microvms/binding-session/invoke/hello",
            headers={
                "x-tenant-id": ["tenant-1"],
                "x-namespace-id": ["namespace-1"],
            },
        )
        self.assertEqual(403, response.status, response.body.decode())
        self.assertEqual(
            app.MICROVM_ERROR_TENANT_BINDING_VIOLATION,
            json.loads(response.body.decode())["error"]["code"],
        )

    def test_control_AT41_AT49_verified_principal_reaches_controller_routes(self) -> None:
        runtime = _claim_runtime(
            {"tenant_id": "tenant-1", "namespace_id": "namespace-1"}, _controller()
        )

        restated = _serve(
            runtime,
            "POST",
            "/microvms",
            _run_body("tenant-1", "namespace-1"),
            headers={
                "x-tenant-id": ["tenant-1"],
                "x-namespace-id": ["namespace-1"],
            },
        )
        self.assertEqual(200, restated.status, restated.body.decode())
        self.assertEqual("namespace-1", json.loads(restated.body.decode())["namespace"])

        # The caller names no tenant and no namespace: the verified claims supply both.
        claims_only = _serve(runtime, "GET", "/microvms")
        self.assertEqual(200, claims_only.status, claims_only.body.decode())
        listed = json.loads(claims_only.body.decode())["sessions"]
        self.assertEqual(["binding-session"], [session["session_id"] for session in listed])

        fetched = _serve(runtime, "GET", "/microvms/binding-session")
        self.assertEqual(200, fetched.status, fetched.body.decode())

        invoked = _serve(
            runtime,
            "GET",
            "/microvms/binding-session/invoke/hello",
            headers={
                "x-tenant-id": ["tenant-1"],
                "x-namespace-id": ["namespace-1"],
            },
        )
        self.assertEqual(200, invoked.status, invoked.body.decode())
        self.assertIn('"path":"/hello"', invoked.body.decode())

        unbound = _serve(
            runtime,
            "POST",
            "/microvms",
            _run_body("tenant-1", "other-namespace"),
            headers={"x-namespace-id": ["other-namespace"]},
        )
        self.assertEqual(403, unbound.status)
        self.assertEqual(
            "apptheory: microvm controller route namespace binding mismatch",
            json.loads(unbound.body.decode())["error"]["message"],
        )


if __name__ == "__main__":
    unittest.main()
