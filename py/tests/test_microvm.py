from __future__ import annotations

import email.message
import io
import json
import os
import sys
import types
import unittest
import urllib.request
import urllib.response
from pathlib import Path
from unittest.mock import patch

import apptheory as app
from apptheory import microvm as microvm_mod


class _OfficialMicroVMClientStub:
    def __init__(self) -> None:
        self.calls: list[tuple[str, dict[str, object]]] = []
        self.state = "RUNNING"
        self.auth_token: dict[str, object] = {"authToken": {"issued": True}}

    def _record(self) -> dict[str, object]:
        return {
            "microvmId": "provider-1",
            "state": self.state,
            "imageArn": "image-ref",
            "imageVersion": "1",
            "startedAt": 2.0,
            "terminatedAt": "not-a-number",
        }

    def run_microvm(self, **payload: object) -> dict[str, object]:
        self.calls.append(("run_microvm", payload))
        return self._record()

    def get_microvm(self, **payload: object) -> dict[str, object]:
        self.calls.append(("get_microvm", payload))
        return self._record()

    def list_microvms(self, **payload: object) -> dict[str, object]:
        self.calls.append(("list_microvms", payload))
        return {"items": [self._record(), {"microvmId": "unknown", "state": "RUNNING"}]}

    def suspend_microvm(self, **payload: object) -> dict[str, object]:
        self.calls.append(("suspend_microvm", payload))
        self.state = "SUSPENDED"
        return {}

    def resume_microvm(self, **payload: object) -> dict[str, object]:
        self.calls.append(("resume_microvm", payload))
        self.state = "RUNNING"
        return {}

    def terminate_microvm(self, **payload: object) -> dict[str, object]:
        self.calls.append(("terminate_microvm", payload))
        self.state = "TERMINATED"
        return {}

    def create_microvm_auth_token(self, **payload: object) -> dict[str, object]:
        self.calls.append(("create_microvm_auth_token", payload))
        return self.auth_token

    def create_microvm_shell_auth_token(self, **payload: object) -> dict[str, object]:
        self.calls.append(("create_microvm_shell_auth_token", payload))
        return self.auth_token


def _required_lambda_microvm_operations() -> set[str]:
    return {
        "RunMicrovm",
        "GetMicrovm",
        "ListMicrovms",
        "SuspendMicrovm",
        "ResumeMicrovm",
        "TerminateMicrovm",
        "CreateMicrovmAuthToken",
        "CreateMicrovmShellAuthToken",
    }


def _fake_lambda_microvm_sdk_modules(
    testcase: unittest.TestCase,
    clients: list[_OfficialMicroVMClientStub],
    operations: set[str],
    *,
    services: list[str] | None = None,
) -> dict[str, types.ModuleType]:
    def fake_boto3_client(service_name: str, **kwargs: object) -> _OfficialMicroVMClientStub:
        testcase.assertEqual("lambda-microvms", service_name)
        testcase.assertEqual({"region_name": "us-west-2"}, kwargs)
        client = _OfficialMicroVMClientStub()
        clients.append(client)
        return client

    boto3_module = types.ModuleType("boto3")
    boto3_module.client = fake_boto3_client  # type: ignore[attr-defined]
    botocore_module = types.ModuleType("botocore")
    botocore_module.__path__ = []  # type: ignore[attr-defined]
    botocore_session_module = types.ModuleType("botocore.session")

    class Session:
        def get_available_services(self) -> list[str]:
            return services if services is not None else ["lambda-microvms"]

        def get_service_model(self, service_name: str) -> object:
            testcase.assertEqual("lambda-microvms", service_name)
            return types.SimpleNamespace(operation_names=list(operations))

    botocore_session_module.get_session = lambda: Session()  # type: ignore[attr-defined]
    botocore_module.session = botocore_session_module  # type: ignore[attr-defined]
    return {
        "boto3": boto3_module,
        "botocore": botocore_module,
        "botocore.session": botocore_session_module,
    }


class MicroVMLifecycleTests(unittest.TestCase):
    def _lifecycle_event(self, **overrides: str) -> dict[str, str]:
        event = {
            "request_id": "req-1",
            "tenant_id": "tenant-1",
            "namespace": "namespace-1",
            "session_id": "session-1",
            "hook": app.HOOK_PREPARE_IMAGE,
            "state": app.STATE_REQUESTED,
        }
        event.update(overrides)
        return event

    def _handlers(self) -> dict[str, app.MicroVMLifecycleHandler]:
        return {
            hook: lambda _event: None
            for hook in [
                app.HOOK_PREPARE_IMAGE,
                app.HOOK_START,
                app.HOOK_READINESS,
                app.HOOK_STOP,
                app.HOOK_TEARDOWN,
                app.HOOK_FAILURE,
            ]
        }

    def _create_input(self, *, session_id: str = "session-1", now: float = 1.0) -> app.MicroVMCreateSessionInput:
        return app.MicroVMCreateSessionInput(
            request_id="req-create",
            tenant_id="tenant-1",
            namespace="namespace-1",
            session_id=session_id,
            image_ref="image-ref",
            network_connector_ref="network-ref",
            session_spec=app.MicroVMSessionSpec(metadata={"safe": "ok"}),
            controller_id="controller-1",
            auth_subject="subject-1",
            now=now,
        )

    def _command_input(
        self,
        *,
        request_id: str = "req-command",
        session_id: str = "session-1",
        desired_state: str = app.STATE_STARTED,
        now: float = 1.0,
    ) -> app.MicroVMSessionCommandInput:
        return app.MicroVMSessionCommandInput(
            request_id=request_id,
            tenant_id="tenant-1",
            namespace="namespace-1",
            session_id=session_id,
            controller_id="controller-1",
            auth_subject="subject-1",
            desired_state=desired_state,
            now=now,
        )

    def _query_input(
        self, *, request_id: str = "req-query", session_id: str = "session-1"
    ) -> app.MicroVMSessionQueryInput:
        return app.MicroVMSessionQueryInput(
            request_id=request_id,
            tenant_id="tenant-1",
            namespace="namespace-1",
            session_id=session_id,
            auth_subject="subject-1",
        )

    def _valid_record(self, **overrides: object) -> app.MicroVMSessionRecord:
        record = app.MicroVMSessionRecord(
            tenant_id="tenant-1",
            namespace="namespace-1",
            session_id="session-1",
            state=app.STATE_REQUESTED,
            desired_state=app.STATE_REQUESTED,
            provider_id=app.MICROVM_DEFAULT_SESSION_PROVIDER_ID,
            provider_microvm_id="session-1",
            provider_state=app.STATE_REQUESTED,
            aws_lifecycle_state=app.STATE_REQUESTED,
            image_ref="image-ref",
            image_version="1",
            network_connector_ref="network-ref",
            ingress_network_connector_refs=["ingress-ref"],
            egress_network_connector_refs=["egress-ref"],
            controller_id="controller-1",
            created_at=1.0,
            updated_at=1.0,
            last_observed_at=1.0,
            expires_at=3601.0,
            generation=1,
            last_action=app.COMMAND_CREATE,
            last_command_id="req-record",
            auth_subject="subject-1",
            reason_metadata={"reason_code": "ok"},
            status_metadata={"status": "healthy"},
            token_metadata=[
                app.MicroVMSessionTokenMetadata(
                    token_id="auth-token-metadata",  # noqa: S106 - metadata id, not a secret token value.
                    token_type="auth",  # noqa: S106 - metadata type label, not a secret token value.
                    expires_at=901.0,
                    scope=["ports:443"],
                )
            ],
        )
        for key, value in overrides.items():
            setattr(record, key, value)
        return record

    def _valid_status(self, **overrides: object) -> app.MicroVMSessionStatus:
        status = app.MicroVMSessionStatus(
            tenant_id="tenant-1",
            namespace="namespace-1",
            session_id="session-1",
            state=app.STATE_REQUESTED,
            desired_state=app.STATE_REQUESTED,
            lifecycle_state=app.STATE_REQUESTED,
            last_action=app.COMMAND_CREATE,
            last_transition=1.0,
            registry_version=1,
        )
        for key, value in overrides.items():
            setattr(status, key, value)
        return status

    def _provider_auth(self, *, tenant_id: str = "tenant-1", namespace: str = "namespace-1") -> app.MicroVMAuthContext:
        return app.MicroVMAuthContext(subject="subject-1", tenant_id=tenant_id, namespace=namespace)

    def _provider_binding(
        self,
        *,
        tenant_id: str = "tenant-1",
        namespace: str = "namespace-1",
        session_id: str = "session-1",
        provider_microvm_id: str = "microvm-1",
        registry_version: int = 1,
    ) -> app.MicroVMProviderSessionBinding:
        return app.MicroVMProviderSessionBinding(
            tenant_id=tenant_id,
            namespace=namespace,
            session_id=session_id,
            provider_microvm_id=provider_microvm_id,
            registry_version=registry_version,
        )

    def _provider_dict_inputs(
        self,
    ) -> tuple[dict[str, object], dict[str, object], dict[str, object], dict[str, object], dict[str, object]]:
        binding_dict: dict[str, object] = {
            "tenant_id": "tenant-1",
            "namespace": "namespace-1",
            "session_id": "session-1",
            "provider_microvm_id": "microvm-1",
            "registry_version": 1,
        }
        run_dict: dict[str, object] = {
            "request_id": "req-run-dict",
            "tenant_id": "tenant-1",
            "namespace": "namespace-1",
            "session_id": "session-1",
            "auth_context": {
                "subject": "subject-1",
                "tenant_id": "tenant-1",
                "namespace": "namespace-1",
                "metadata": {"safe": "ok"},
            },
            "image_ref": "image-ref",
            "image_version": "1",
            "network_connector_ref": "egress-default",
            "ingress_network_connector_refs": ["ingress-1"],
            "egress_network_connector_refs": ["egress-1"],
            "session_spec": {"metadata": {"safe": "ok"}},
            "idle_policy": {
                "auto_resume_enabled": True,
                "max_idle_duration_seconds": 60,
                "suspended_duration_seconds": 120,
            },
            "maximum_duration_seconds": 600,
            "logging": {"disabled": True},
        }
        session_dict: dict[str, object] = {
            "request_id": "req-get-dict",
            "tenant_id": "tenant-1",
            "namespace": "namespace-1",
            "auth_context": {"subject": "subject-1", "tenant_id": "tenant-1", "namespace": "namespace-1"},
            "binding": binding_dict,
        }
        list_dict: dict[str, object] = {
            "request_id": "req-list-dict",
            "tenant_id": "tenant-1",
            "namespace": "namespace-1",
            "auth_context": {"subject": "subject-1", "tenant_id": "tenant-1", "namespace": "namespace-1"},
            "image_ref": "image-ref",
            "image_version": "1",
            "max_results": 5,
            "known_sessions": [binding_dict],
        }
        token_dict: dict[str, object] = {
            "request_id": "req-token-dict",
            "tenant_id": "tenant-1",
            "namespace": "namespace-1",
            "auth_context": {"subject": "subject-1", "tenant_id": "tenant-1", "namespace": "namespace-1"},
            "binding": binding_dict,
            "ttl_seconds": 61,
            "allowed_port_scope": [{"all_ports": True}, {"start_port": 8080, "end_port": 8081}],
        }
        return binding_dict, run_dict, session_dict, list_dict, token_dict

    def _controller_request(self, **overrides: object) -> dict[str, object]:
        request: dict[str, object] = {
            "command": app.COMMAND_RUN,
            "request_id": "req-real",
            "tenant_id": "tenant-1",
            "namespace": "namespace-1",
            "auth_context": {
                "subject": "subject-1",
                "tenant_id": "tenant-1",
                "namespace": "namespace-1",
            },
            "image_ref": "image-ref",
            "image_version": "1",
            "network_connector_ref": "network-ref",
            "ingress_network_connector_refs": ["ingress-ref"],
            "egress_network_connector_refs": ["egress-ref"],
            "session_spec": {"metadata": {"safe": "ok"}},
            "allowed_port_scope": [{"port": 443}],
            "ttl_seconds": 120,
        }
        request.update(overrides)
        return request

    def test_lifecycle_adapter_runs_to_terminal_states(self) -> None:
        contract = app.default_microvm_lifecycle_contract()
        app.validate_microvm_lifecycle_contract(contract)
        adapter = app.create_microvm_lifecycle_adapter(
            contract=contract,
            handlers=self._handlers(),
        )

        state = app.STATE_REQUESTED
        for hook in [app.HOOK_PREPARE_IMAGE, app.HOOK_START, app.HOOK_READINESS, app.HOOK_STOP, app.HOOK_TEARDOWN]:
            result = adapter.handle(
                app.MicroVMLifecycleEvent(
                    request_id="req-1",
                    tenant_id="tenant-1",
                    namespace="namespace-1",
                    session_id="session-1",
                    hook=hook,
                    state=state,
                )
            )
            self.assertIsNone(result.error)
            state = result.state
        self.assertEqual(app.STATE_TERMINATED, state)

        failure = adapter.handle(
            {
                "request_id": "req-failure",
                "tenant_id": "tenant-1",
                "namespace": "namespace-1",
                "session_id": "session-1",
                "hook": app.HOOK_FAILURE,
                "state": app.STATE_STARTING,
            }
        )
        self.assertIsNone(failure.error)
        self.assertEqual(app.STATE_FAILED, failure.state)
        self.assertTrue(app.is_microvm_terminal_state(failure.state))

    def test_lifecycle_fails_closed_for_escape_hatches_and_metadata(self) -> None:
        with self.assertRaises(app.MicroVMSafeError) as ctx:
            app.validate_microvm_escape_hatches({"raw_lifecycle_hook_bypass": True})
        self.assertEqual(app.MICROVM_ERROR_LIFECYCLE_BYPASS, ctx.exception.code)

        adapter = app.create_microvm_lifecycle_adapter(
            handlers=self._handlers(),
        )
        result = adapter.handle(
            {
                "request_id": "req-secret",
                "tenant_id": "tenant-1",
                "namespace": "namespace-1",
                "session_id": "session-1",
                "hook": app.HOOK_PREPARE_IMAGE,
                "state": app.STATE_REQUESTED,
                "metadata": {"bearer_token": "redacted"},
            }
        )
        self.assertIsNotNone(result.error)
        self.assertEqual(app.MICROVM_ERROR_FORBIDDEN_FIELD, result.error.code if result.error else "")

    def test_controller_flow_and_aws_sdk_gate(self) -> None:
        client = app.create_fake_microvm_client(now=10.0)
        controller = app.create_microvm_controller(
            client,
            controller_id="controller-1",
            clock=lambda: 10.0,
            id_generator=lambda: "session-1",
        )
        create = controller.handle(
            {
                "command": app.COMMAND_CREATE,
                "request_id": "req-create",
                "tenant_id": "tenant-1",
                "namespace": "namespace-1",
                "auth_context": {"subject": "subject-1", "tenant_id": "tenant-1"},
                "image_ref": "image-ref",
                "network_connector_ref": "network-ref",
            }
        )
        self.assertIsNone(create.error)
        self.assertEqual("session-1", create.session_id)
        self.assertEqual(app.STATE_REQUESTED, create.state)
        self.assertEqual(app.COMMAND_CREATE, create.last_action)

        start = controller.handle(
            {
                "command": app.COMMAND_START,
                "request_id": "req-start",
                "tenant_id": "tenant-1",
                "namespace": "namespace-1",
                "auth_context": {"subject": "subject-1", "tenant_id": "tenant-1"},
                "session_id": create.session_id,
            }
        )
        self.assertIsNone(start.error)
        self.assertEqual(app.STATE_STARTING, start.state)
        self.assertEqual(app.STATE_STARTED, start.desired_state)
        self.assertEqual(app.COMMAND_START, start.last_action)

        missing_auth = controller.handle(
            {
                "command": app.COMMAND_STATUS,
                "request_id": "req-auth",
                "tenant_id": "tenant-1",
                "namespace": "namespace-1",
                "auth_context": {},
                "session_id": create.session_id,
            }
        )
        self.assertIsNotNone(missing_auth.error)
        self.assertEqual(
            app.MICROVM_ERROR_UNAUTHENTICATED_CONTROLLER, missing_auth.error.code if missing_auth.error else ""
        )

        with self.assertRaises(app.MicroVMSafeError) as ctx:
            app.create_aws_lambda_microvm_client()
        self.assertEqual(app.MICROVM_ERROR_CONTROLLER_INCOMPLETE, ctx.exception.code)

    def test_lifecycle_errors_are_safe_and_fail_closed(self) -> None:
        adapter = app.create_microvm_lifecycle_adapter(handlers=self._handlers())
        adapter.contract.hooks = []
        broken_contract = adapter.handle(app.MicroVMLifecycleEvent(**self._lifecycle_event()))
        self.assertEqual(
            app.MICROVM_ERROR_LIFECYCLE_INCOMPLETE, broken_contract.error.code if broken_contract.error else ""
        )

        adapter = app.create_microvm_lifecycle_adapter(handlers=self._handlers())
        unsupported_hook = adapter.handle(self._lifecycle_event(hook="custom_hook"))
        self.assertEqual(
            app.MICROVM_ERROR_INVALID_LIFECYCLE_EVENT,
            unsupported_hook.error.code if unsupported_hook.error else "",
        )

        unsupported_transition = adapter.handle(self._lifecycle_event(hook=app.HOOK_READINESS))
        self.assertEqual(
            app.MICROVM_ERROR_INVALID_LIFECYCLE_EVENT,
            unsupported_transition.error.code if unsupported_transition.error else "",
        )

        mismatch_contract = app.default_microvm_lifecycle_contract()
        mismatch_contract.transitions.insert(
            0,
            app.MicroVMLifecycleTransition(
                app.STATE_REQUESTED,
                app.HOOK_PREPARE_IMAGE,
                app.STATE_STARTING,
            ),
        )
        mismatch = app.create_microvm_lifecycle_adapter(contract=mismatch_contract, handlers=self._handlers()).handle(
            self._lifecycle_event()
        )
        self.assertEqual(app.MICROVM_ERROR_INVALID_LIFECYCLE_EVENT, mismatch.error.code if mismatch.error else "")

        missing_handler = app.create_microvm_lifecycle_adapter(handlers={}).handle(self._lifecycle_event())
        self.assertEqual(
            app.MICROVM_ERROR_INVALID_LIFECYCLE_EVENT, missing_handler.error.code if missing_handler.error else ""
        )

        def fail_handler(_event: app.MicroVMLifecycleEvent) -> None:
            raise RuntimeError("raw secret must be sanitized")

        failed_handler = app.create_microvm_lifecycle_adapter(handlers={app.HOOK_PREPARE_IMAGE: fail_handler}).handle(
            self._lifecycle_event()
        )
        self.assertEqual(
            app.MICROVM_ERROR_LIFECYCLE_HOOK_FAILED, failed_handler.error.code if failed_handler.error else ""
        )

        incomplete = adapter.handle(self._lifecycle_event(tenant_id=""))
        self.assertEqual(app.MICROVM_ERROR_INVALID_LIFECYCLE_EVENT, incomplete.error.code if incomplete.error else "")

        missing_hook = adapter.handle(self._lifecycle_event(hook=""))
        self.assertEqual(
            app.MICROVM_ERROR_INVALID_LIFECYCLE_EVENT, missing_hook.error.code if missing_hook.error else ""
        )

    def test_lifecycle_contract_validation_rejects_incomplete_contracts(self) -> None:
        with self.assertRaises(app.MicroVMSafeError) as ctx:
            app.validate_microvm_escape_hatches(app.MicroVMEscapeHatches(raw_aws_sdk=True))
        self.assertEqual(app.MICROVM_ERROR_RAW_SDK_ESCAPE_HATCH, ctx.exception.code)

        contract = app.default_microvm_lifecycle_contract()
        contract.hooks[0].phase = ""
        with self.assertRaises(app.MicroVMSafeError):
            app.validate_microvm_lifecycle_contract(contract)

        contract = app.default_microvm_lifecycle_contract()
        contract.hooks = contract.hooks[1:]
        with self.assertRaises(app.MicroVMSafeError):
            app.validate_microvm_lifecycle_contract(contract)

        contract = app.default_microvm_lifecycle_contract()
        contract.states = [state for state in contract.states if state != app.STATE_READY]
        with self.assertRaises(app.MicroVMSafeError):
            app.validate_microvm_lifecycle_contract(contract)

        contract = app.default_microvm_lifecycle_contract()
        contract.terminal_states = [app.STATE_TERMINATED]
        with self.assertRaises(app.MicroVMSafeError):
            app.validate_microvm_lifecycle_contract(contract)

        contract = app.default_microvm_lifecycle_contract()
        contract.transitions = [
            transition
            for transition in contract.transitions
            if not (
                transition.from_state == app.STATE_REQUESTED
                and transition.hook == app.HOOK_PREPARE_IMAGE
                and transition.to == app.STATE_IMAGE_PREPARING
            )
        ]
        with self.assertRaises(app.MicroVMSafeError):
            app.validate_microvm_lifecycle_contract(contract)

        contract = app.default_microvm_lifecycle_contract()
        contract.transitions = [
            transition
            for transition in contract.transitions
            if not (
                transition.from_state == app.STATE_IMAGE_PREPARING
                and transition.hook == app.HOOK_PREPARE_IMAGE
                and transition.to == app.STATE_IMAGE_PREPARED
            )
        ]
        with self.assertRaises(app.MicroVMSafeError):
            app.validate_microvm_lifecycle_contract(contract)

        contract = app.default_microvm_lifecycle_contract()
        contract.transitions = [
            transition
            for transition in contract.transitions
            if not (
                transition.from_state == app.STATE_IMAGE_PREPARING
                and transition.hook == app.HOOK_FAILURE
                and transition.to == app.STATE_FAILED
            )
        ]
        with self.assertRaises(app.MicroVMSafeError):
            app.validate_microvm_lifecycle_contract(contract)

    def test_controller_contract_and_registry_validation_fail_closed(self) -> None:
        app.validate_microvm_controller_contract(app.default_microvm_controller_contract())
        app.validate_microvm_session_registry_contract(app.default_microvm_session_registry_contract())

        controller_contract = app.default_microvm_controller_contract()
        controller_contract.auth.required = False
        with self.assertRaises(app.MicroVMSafeError):
            app.validate_microvm_controller_contract(controller_contract)

        controller_contract = app.default_microvm_controller_contract()
        controller_contract.envelope.required_fields = []
        with self.assertRaises(app.MicroVMSafeError):
            app.validate_microvm_controller_contract(controller_contract)

        controller_contract = app.default_microvm_controller_contract()
        controller_contract.envelope.safe_error_fields = []
        with self.assertRaises(app.MicroVMSafeError):
            app.validate_microvm_controller_contract(controller_contract)

        controller_contract = app.default_microvm_controller_contract()
        controller_contract.envelope.forbidden_fields = []
        with self.assertRaises(app.MicroVMSafeError):
            app.validate_microvm_controller_contract(controller_contract)

        controller_contract = app.default_microvm_controller_contract()
        controller_contract.commands[0].method = ""
        with self.assertRaises(app.MicroVMSafeError):
            app.validate_microvm_controller_contract(controller_contract)

        controller_contract = app.default_microvm_controller_contract()
        controller_contract.commands[0].response_fields = []
        with self.assertRaises(app.MicroVMSafeError):
            app.validate_microvm_controller_contract(controller_contract)

        controller_contract = app.default_microvm_controller_contract()
        controller_contract.commands = controller_contract.commands[:-1]
        with self.assertRaises(app.MicroVMSafeError):
            app.validate_microvm_controller_contract(controller_contract)

        registry = app.default_microvm_session_registry_contract()
        registry.pattern = "raw-sdk-table"
        with self.assertRaises(app.MicroVMSafeError):
            app.validate_microvm_session_registry_contract(registry)

        registry = app.default_microvm_session_registry_contract()
        registry.tenant_binding = ["tenant_id"]
        with self.assertRaises(app.MicroVMSafeError):
            app.validate_microvm_session_registry_contract(registry)

        registry = app.default_microvm_session_registry_contract()
        registry.required_fields = [field for field in registry.required_fields if field != "tenant_id"]
        with self.assertRaises(app.MicroVMSafeError):
            app.validate_microvm_session_registry_contract(registry)

        registry = app.default_microvm_session_registry_contract()
        registry.state_values = registry.state_values[:-1]
        with self.assertRaises(app.MicroVMSafeError):
            app.validate_microvm_session_registry_contract(registry)

        registry = app.default_microvm_session_registry_contract()
        registry.forbidden_fields = ["raw_aws_credentials"]
        with self.assertRaises(app.MicroVMSafeError):
            app.validate_microvm_session_registry_contract(registry)

    def test_session_record_status_and_request_validation_fail_closed(self) -> None:
        app.validate_microvm_session_record(self._valid_record())
        app.validate_microvm_session_status(self._valid_status())
        self.assertEqual(("tenant-1", "namespace-1", "session-1"), app.microvm_session_key(self._valid_record()))

        for record in [
            self._valid_record(session_id=""),
            self._valid_record(created_at=0.0),
            self._valid_record(state="unknown"),
            self._valid_record(metadata={"bearer-token": "redacted"}),
        ]:
            with self.assertRaises(app.MicroVMSafeError):
                app.validate_microvm_session_record(record)

        for status in [self._valid_status(session_id=""), self._valid_status(state="unknown")]:
            with self.assertRaises(app.MicroVMSafeError):
                app.validate_microvm_session_status(status)

        self.assertEqual(app.MICROVM_ERROR_INVALID_CONTROLLER_REQUEST, app.validate_microvm_controller_request({}).code)

        base_request = {
            "command": app.COMMAND_CREATE,
            "request_id": "req-1",
            "tenant_id": "tenant-1",
            "namespace": "namespace-1",
            "auth_context": {"subject": "subject-1", "tenant_id": "tenant-1", "namespace": "namespace-1"},
            "image_ref": "image-ref",
            "network_connector_ref": "network-ref",
        }
        request = {**base_request, "auth_context": {"subject": "subject-1", "tenant_id": "other"}}
        self.assertEqual(
            app.MICROVM_ERROR_UNAUTHENTICATED_CONTROLLER,
            app.validate_microvm_controller_request(request).code,
        )

        request = {
            **base_request,
            "auth_context": {"subject": "subject-1", "tenant_id": "tenant-1", "namespace": "other"},
        }
        self.assertEqual(
            app.MICROVM_ERROR_UNAUTHENTICATED_CONTROLLER,
            app.validate_microvm_controller_request(request).code,
        )

        request = {
            **base_request,
            "auth_context": {
                "subject": "subject-1",
                "tenant_id": "tenant-1",
                "metadata": {"authorization": "redacted"},
            },
        }
        self.assertEqual(app.MICROVM_ERROR_FORBIDDEN_FIELD, app.validate_microvm_controller_request(request).code)

        request = {**base_request, "session_spec": {"metadata": {"raw_sdk_client": "redacted"}}}
        self.assertEqual(app.MICROVM_ERROR_FORBIDDEN_FIELD, app.validate_microvm_controller_request(request).code)

        request = {**base_request, "image_ref": ""}
        self.assertEqual(
            app.MICROVM_ERROR_INVALID_CONTROLLER_REQUEST,
            app.validate_microvm_controller_request(request).code,
        )

        request = {
            **base_request,
            "command": app.COMMAND_START,
            "image_ref": "",
            "network_connector_ref": "",
        }
        self.assertEqual(
            app.MICROVM_ERROR_INVALID_CONTROLLER_REQUEST,
            app.validate_microvm_controller_request(request).code,
        )

        request = {**base_request, "command": "reboot"}
        self.assertEqual(
            app.MICROVM_ERROR_INVALID_CONTROLLER_REQUEST,
            app.validate_microvm_controller_request(request).code,
        )

    def test_microvm_session_registry_shape_and_client(self) -> None:
        record = self._valid_record(
            state=app.STATE_STARTING,
            desired_state=app.STATE_STARTED,
            endpoint="https://microvm.example.test/session-1",
            microvm_id="microvm-1",
            generation=7,
            last_action=app.COMMAND_START,
        )
        registry_record = app.microvm_session_record_to_registry_record(record)
        self.assertEqual("TENANT#8#tenant-1#NAMESPACE#11#namespace-1", registry_record.pk)
        self.assertEqual("SESSION#session-1", registry_record.sk)
        self.assertEqual(3601, registry_record.ttl)
        self.assertEqual(7, registry_record.version)
        self.assertEqual("https://microvm.example.test/session-1", registry_record.endpoint)
        self.assertEqual("microvm-1", registry_record.microvm_id)
        self.assertEqual(record.provider_id, registry_record.provider_id)
        self.assertEqual(record.provider_state, registry_record.provider_state)
        self.assertEqual(record.image_version, registry_record.image_version)
        self.assertEqual(app.COMMAND_START, registry_record.last_action)

        round_trip = app.microvm_session_from_registry_record(registry_record)
        self.assertEqual(record.endpoint, round_trip.endpoint)
        self.assertEqual(record.microvm_id, round_trip.microvm_id)
        self.assertEqual(record.provider_id, round_trip.provider_id)
        self.assertEqual(record.token_metadata[0].token_id, round_trip.token_metadata[0].token_id)
        self.assertEqual(record.last_action, round_trip.last_action)

        # THE-3413 collision witness: the un-prefixed form mapped both pairs to the same key.
        self.assertNotEqual(
            app.microvm_session_registry_partition_key("a", "b#NAMESPACE#c"),
            app.microvm_session_registry_partition_key("a#NAMESPACE#b", "c"),
        )
        self.assertNotEqual(
            app.microvm_session_registry_partition_key("10", "abc"),
            app.microvm_session_registry_partition_key("1", "0abc"),
        )
        framed = app.microvm_session_record_to_registry_record(self._valid_record(namespace="b#NAMESPACE#c"))
        self.assertEqual(
            app.microvm_session_registry_partition_key("tenant-1", "b#NAMESPACE#c"),
            framed.pk,
        )
        app.validate_microvm_session_registry_record(framed)
        self.assertEqual("b#NAMESPACE#c", app.microvm_session_from_registry_record(framed).namespace)

        bad = app.microvm_session_record_to_registry_record(record)
        bad.pk = "TENANT#other#NAMESPACE#namespace-1"
        with self.assertRaises(app.MicroVMSafeError):
            app.validate_microvm_session_registry_record(bad)
        bad = app.microvm_session_record_to_registry_record(record)
        bad.status_metadata = {"provider_exception": "redacted"}
        with self.assertRaises(app.MicroVMSafeError):
            app.validate_microvm_session_registry_record(bad)
        bad = app.microvm_session_record_to_registry_record(record)
        bad.token_metadata = [
            app.MicroVMSessionTokenMetadata(
                token_id="token_value",  # noqa: S106 - invalid metadata sentinel, not a secret token value.
                token_type="auth",  # noqa: S106 - metadata type label, not a secret token value.
                expires_at=901.0,
                scope=["ports:443"],
            )
        ]
        with self.assertRaises(app.MicroVMSafeError):
            app.validate_microvm_session_registry_record(bad)

        registry = app.create_memory_microvm_session_registry()
        stored = registry.put(record)
        self.assertEqual(app.COMMAND_START, stored.last_action)
        loaded = registry.get(record)
        self.assertEqual(record.endpoint, loaded.endpoint)
        registry.delete(record)
        with self.assertRaises(app.MicroVMSafeError):
            registry.get(record)

        client_registry = app.create_memory_microvm_session_registry()
        client = app.create_microvm_registry_client(client_registry, ttl_seconds=30)
        created = client.create(self._create_input(now=100.0))
        self.assertEqual(app.COMMAND_CREATE, created.last_action)
        self.assertEqual(130.0, created.expires_at)
        started = client.start(self._command_input(request_id="req-start", now=120.0))
        self.assertEqual(app.STATE_STARTING, started.state)
        self.assertEqual(app.COMMAND_START, started.last_action)
        self.assertEqual(2, started.generation)
        status = client.status(self._query_input(request_id="req-status"))
        self.assertEqual(app.COMMAND_START, status.last_action)
        self.assertEqual(2, status.registry_version)

    def test_microvm_session_registry_dual_reads_pre_m1_partition_key(self) -> None:
        record = self._valid_record(
            state=app.STATE_STARTING,
            desired_state=app.STATE_STARTED,
            generation=7,
            last_action=app.COMMAND_START,
        )
        canonical = app.microvm_session_record_to_registry_record(record)

        # (c) New writes never produce the pre-M1 key.
        self.assertEqual(
            app.microvm_session_registry_partition_key(record.tenant_id, record.namespace),
            canonical.pk,
        )
        self.assertNotEqual("TENANT#tenant-1#NAMESPACE#namespace-1", canonical.pk)

        # (e) The strict validator rejects a legacy-format record; only the read path accepts it.
        legacy = app.microvm_session_record_to_registry_record(record)
        legacy.pk = "TENANT#tenant-1#NAMESPACE#namespace-1"
        with self.assertRaises(app.MicroVMSafeError):
            app.validate_microvm_session_registry_record(legacy)

        registry = app.create_memory_microvm_session_registry()
        # Seed the store as an earlier release left it: the item lives under the pre-M1 key.
        registry._records[(legacy.pk, legacy.sk)] = legacy

        # (a) A legacy-format item resolves via the fallback.
        loaded = registry.get(record)
        self.assertEqual(record.session_id, loaded.session_id)
        self.assertEqual(record.provider_id, loaded.provider_id)

        # (b) The fallback read re-wrote the item under the new key (lazy re-write).
        self.assertNotIn((legacy.pk, legacy.sk), registry._records)
        self.assertIn((canonical.pk, canonical.sk), registry._records)
        self.assertEqual(record.session_id, registry.get(record).session_id)

        # (d) The canonical encoding still isolates the THE-3413 collision witness.
        self.assertNotEqual(
            app.microvm_session_registry_partition_key("a", "b#NAMESPACE#c"),
            app.microvm_session_registry_partition_key("a#NAMESPACE#b", "c"),
        )
        colliding = app.microvm_session_record_to_registry_record(
            self._valid_record(tenant_id="a", namespace="b#NAMESPACE#c", session_id="session-collide")
        )
        colliding.pk = "TENANT#a#NAMESPACE#b#NAMESPACE#c"
        colliding_store = app.create_memory_microvm_session_registry()
        colliding_store._records[(colliding.pk, colliding.sk)] = colliding
        # A colliding pre-M1 key that addresses another identity fails closed instead of leaking it.
        with self.assertRaises(app.MicroVMSafeError):
            colliding_store.get(("a#NAMESPACE#b", "c", "session-collide"))

    def test_microvm_tabletheory_registry_dual_reads_and_rekeys_legacy_item(self) -> None:
        class _Table:
            def __init__(self) -> None:
                self.items: dict[str, object] = {}
                self.put_calls: list[object] = []

            def put(self, record: object) -> None:
                self.put_calls.append(record)
                self.items[str(getattr(record, "pk"))] = record

            def get(self, pk: str, sk: str) -> object | None:
                item = self.items.get(pk)
                if item is None or getattr(item, "sk") != sk:
                    return None
                return item

            def delete(self, pk: str, sk: str) -> None:
                item = self.items.get(pk)
                if item is not None and getattr(item, "sk") == sk:
                    self.items.pop(pk, None)

        record = self._valid_record(generation=7, last_action=app.COMMAND_START)
        table = _Table()
        registry = app.create_tabletheory_microvm_session_registry(table)
        registry.put(record)
        canonical_pk = app.microvm_session_registry_partition_key(record.tenant_id, record.namespace)
        self.assertEqual(canonical_pk, getattr(table.put_calls[0], "pk"))

        # Simulate the item an earlier release persisted under the pre-M1 key.
        legacy_item = table.items.pop(canonical_pk)
        setattr(legacy_item, "pk", "TENANT#tenant-1#NAMESPACE#namespace-1")
        table.items[getattr(legacy_item, "pk")] = legacy_item

        # (a) The legacy item resolves via the fallback, and (b) the read re-keys it.
        loaded = registry.get(record)
        self.assertEqual(record.session_id, loaded.session_id)
        self.assertEqual(canonical_pk, getattr(table.put_calls[-1], "pk"))

    def test_microvm_registry_reconstruction_hooks_fail_closed(self) -> None:
        request = app.MicroVMSessionReconstructionRequest(
            request_id="req-reconstruct",
            tenant_id="tenant-1",
            namespace="namespace-1",
            session_id="session-1",
            now=100.0,
        )
        with self.assertRaises(app.MicroVMSafeError):
            app.reconstruct_microvm_session_record(request, None)

        with self.assertRaises(app.MicroVMSafeError):
            app.reconstruct_microvm_session_record(
                request,
                lambda _request: self._valid_record(tenant_id="tenant-other"),
            )

        with self.assertRaises(app.MicroVMSafeError):
            app.reconstruct_microvm_session_record(
                app.MicroVMSessionReconstructionRequest(
                    request_id="req-reconstruct",
                    tenant_id="tenant-1",
                    namespace="namespace-1",
                    session_id="session-1",
                    now=10_000.0,
                ),
                lambda _request: self._valid_record(),
            )

        registry = app.create_memory_microvm_session_registry()

        def hook(reconstruct_request: app.MicroVMSessionReconstructionRequest) -> app.MicroVMSessionRecord:
            return self._valid_record(
                session_id=reconstruct_request.session_id,
                provider_id=app.MICROVM_AWS_LAMBDA_PROVIDER_ID,
                provider_microvm_id="provider-1",
                provider_state="running",
                aws_lifecycle_state="running",
                last_observed_at=reconstruct_request.now,
                expires_at=reconstruct_request.now + 60.0,
            )

        reconstructing = app.create_reconstructing_microvm_session_registry(
            registry,
            hook,
            stale_after_seconds=1,
            clock=lambda: 500.0,
        )
        reconstructed = reconstructing.get(("tenant-1", "namespace-1", "session-1"))
        self.assertEqual(app.MICROVM_AWS_LAMBDA_PROVIDER_ID, reconstructed.provider_id)
        self.assertEqual("running", reconstructed.provider_state)

        with self.assertRaises(app.MicroVMSafeError):
            app.create_reconstructing_microvm_session_registry(registry, None)

    def test_controller_errors_fake_client_and_aws_adapter_are_constrained(self) -> None:
        with self.assertRaises(app.MicroVMSafeError):
            app.create_microvm_controller(None)

        controller = app.create_microvm_controller(
            app.create_fake_microvm_client(now=1.0),
            id_generator=lambda: "",
        )
        response = controller.handle(
            {
                "command": app.COMMAND_CREATE,
                "request_id": "req-create",
                "tenant_id": "tenant-1",
                "namespace": "namespace-1",
                "auth_context": {"subject": "subject-1", "tenant_id": "tenant-1"},
                "image_ref": "image-ref",
                "network_connector_ref": "network-ref",
            }
        )
        self.assertEqual(app.MICROVM_ERROR_INVALID_CONTROLLER_REQUEST, response.error.code if response.error else "")

        client = app.create_fake_microvm_client(now=1.0)
        client.set_now(22.0)
        create_input = self._create_input(now=0.0)
        record = client.create(create_input)
        self.assertEqual(22.0, record.created_at)
        self.assertEqual([app.COMMAND_CREATE], [call.command for call in client.calls()])
        with self.assertRaises(RuntimeError):
            client.create(create_input)
        with self.assertRaises(RuntimeError):
            client.status(self._query_input(session_id="missing"))

        provider = app.create_fake_microvm_provider(now=0.0)
        provider_run = app.MicroVMProviderRunInput(
            request_id="req-run",
            tenant_id="tenant-1",
            namespace="namespace-1",
            session_id="session-1",
            auth_context=app.MicroVMAuthContext(subject="subject-1", tenant_id="tenant-1", namespace="namespace-1"),
            image_ref="image-ref",
            logging=app.MicroVMProviderLogging(disabled=True),
            image_version="1",
            network_connector_ref="egress-default",
            ingress_network_connector_refs=["ingress-1"],
            egress_network_connector_refs=["egress-1"],
            session_spec=app.MicroVMSessionSpec(metadata={"safe": "ok"}),
            idle_policy=app.MicroVMProviderIdlePolicy(
                auto_resume_enabled=True,
                max_idle_duration_seconds=60,
                suspended_duration_seconds=120,
            ),
            maximum_duration_seconds=600,
        )
        app.validate_microvm_provider_run_input(provider_run)
        run = provider.run(provider_run)
        self.assertEqual("microvm-000001", run.provider_microvm_id)
        self.assertEqual(app.STATE_RUNNING, run.state)
        app.validate_microvm_provider_session(run)
        binding = app.MicroVMProviderSessionBinding(
            run.tenant_id, run.namespace, run.session_id, run.provider_microvm_id, run.registry_version
        )
        session_input = app.MicroVMProviderSessionInput(
            request_id="req-get",
            tenant_id="tenant-1",
            namespace="namespace-1",
            auth_context=app.MicroVMAuthContext(subject="subject-1", tenant_id="tenant-1", namespace="namespace-1"),
            binding=binding,
        )
        app.validate_microvm_provider_session_input(app.OPERATION_GET, session_input)
        self.assertEqual("session-1", provider.get(session_input).session_id)
        self.assertEqual(app.STATE_SUSPENDED, provider.suspend(session_input).state)
        self.assertEqual(app.STATE_READY, provider.resume(session_input).state)
        listed = provider.list(
            app.MicroVMProviderListInput(
                request_id="req-list",
                tenant_id="tenant-1",
                namespace="namespace-1",
                auth_context=app.MicroVMAuthContext(subject="subject-1", tenant_id="tenant-1", namespace="namespace-1"),
            )
        )
        self.assertEqual(1, len(listed.sessions))
        token_input = app.MicroVMProviderTokenInput(
            request_id="req-token",
            tenant_id="tenant-1",
            namespace="namespace-1",
            auth_context=app.MicroVMAuthContext(subject="subject-1", tenant_id="tenant-1", namespace="namespace-1"),
            binding=binding,
            ttl_seconds=120,
            allowed_port_scope=[app.MicroVMProviderPortScope(port=443)],
        )
        app.validate_microvm_provider_token_input(app.OPERATION_AUTH_TOKEN, token_input)
        token = provider.create_auth_token(token_input)
        app.validate_microvm_provider_token(token)
        token_metadata = app.microvm_session_token_metadata_from_provider_token(token)
        app.validate_microvm_session_token_metadata(token_metadata)
        self.assertEqual("auth-000001", token.token_id)
        self.assertEqual(["ports:443"], token.scope)
        shell = provider.create_shell_token(
            app.MicroVMProviderTokenInput(
                request_id="req-shell",
                tenant_id="tenant-1",
                namespace="namespace-1",
                auth_context=app.MicroVMAuthContext(subject="subject-1", tenant_id="tenant-1", namespace="namespace-1"),
                binding=binding,
            )
        )
        self.assertEqual(["shell"], shell.scope)
        self.assertEqual(app.STATE_TERMINATED, provider.terminate(session_input).state)
        self.assertEqual(
            [
                app.OPERATION_RUN,
                app.OPERATION_GET,
                app.OPERATION_SUSPEND,
                app.OPERATION_RESUME,
                app.OPERATION_LIST,
                app.OPERATION_AUTH_TOKEN,
                app.OPERATION_SHELL_TOKEN,
                app.OPERATION_TERMINATE,
            ],
            [call.operation for call in provider.calls()],
        )
        provider.set_operation_error(app.OPERATION_GET, app.MicroVMSafeError("raw", "raw"))
        with self.assertRaises(app.MicroVMSafeError) as ctx:
            provider.get(session_input)
        self.assertEqual(app.MICROVM_ERROR_PROVIDER_OPERATION_FAILED, ctx.exception.code)

        class StubProviderClient:
            def __init__(self) -> None:
                self.calls: list[tuple[str, dict[str, object]]] = []
                self.state = "RUNNING"

            def _record(self) -> dict[str, object]:
                return {
                    "microvmId": "provider-1",
                    "state": self.state,
                    "imageArn": "image-ref",
                    "imageVersion": "1",
                    "startedAt": 0.0,
                }

            def run_microvm(self, **payload: object) -> dict[str, object]:
                self.calls.append(("run_microvm", payload))
                self.state = "RUNNING"
                return self._record()

            def get_microvm(self, **payload: object) -> dict[str, object]:
                self.calls.append(("get_microvm", payload))
                return self._record()

            def list_microvms(self, **payload: object) -> dict[str, object]:
                self.calls.append(("list_microvms", payload))
                return {"items": [self._record(), {"microvmId": "provider-other", "state": "RUNNING"}]}

            def suspend_microvm(self, **payload: object) -> dict[str, object]:
                self.calls.append(("suspend_microvm", payload))
                self.state = "SUSPENDED"
                return {}

            def resume_microvm(self, **payload: object) -> dict[str, object]:
                self.calls.append(("resume_microvm", payload))
                self.state = "RUNNING"
                return {}

            def terminate_microvm(self, **payload: object) -> dict[str, object]:
                self.calls.append(("terminate_microvm", payload))
                self.state = "TERMINATED"
                return {}

            def create_microvm_auth_token(self, **payload: object) -> dict[str, object]:
                self.calls.append(("create_microvm_auth_token", payload))
                return {"authToken": {"issued": True}}

            def create_microvm_shell_auth_token(self, **payload: object) -> dict[str, object]:
                self.calls.append(("create_microvm_shell_auth_token", payload))
                return {"authToken": {"issued": True}}

        aws_provider = object.__new__(app.AWSLambdaMicroVMProvider)
        stub = StubProviderClient()
        aws_provider._client = stub
        aws_provider._clock = lambda: 0.0
        run = aws_provider.run(provider_run)
        aws_binding = app.MicroVMProviderSessionBinding(
            "tenant-1", "namespace-1", "session-1", run.provider_microvm_id, 1
        )
        aws_session_input = app.MicroVMProviderSessionInput(
            "req-get",
            "tenant-1",
            "namespace-1",
            app.MicroVMAuthContext(subject="subject-1", tenant_id="tenant-1", namespace="namespace-1"),
            aws_binding,
        )
        self.assertEqual("session-1", aws_provider.get(aws_session_input).session_id)
        listed = aws_provider.list(
            app.MicroVMProviderListInput(
                "req-list",
                "tenant-1",
                "namespace-1",
                app.MicroVMAuthContext(subject="subject-1", tenant_id="tenant-1", namespace="namespace-1"),
                known_sessions=[aws_binding],
            )
        )
        self.assertEqual(1, len(listed.sessions))
        aws_provider.suspend(aws_session_input)
        aws_provider.resume(aws_session_input)
        aws_provider.terminate(aws_session_input)
        token = aws_provider.create_auth_token(token_input)
        shell = aws_provider.create_shell_token(
            app.MicroVMProviderTokenInput(
                "req-shell",
                "tenant-1",
                "namespace-1",
                app.MicroVMAuthContext(subject="subject-1", tenant_id="tenant-1", namespace="namespace-1"),
                aws_binding,
            )
        )
        self.assertNotIn("issued", repr(token))
        self.assertNotIn("issued", repr(shell))
        self.assertEqual(
            [
                "run_microvm",
                "get_microvm",
                "list_microvms",
                "suspend_microvm",
                "get_microvm",
                "resume_microvm",
                "get_microvm",
                "terminate_microvm",
                "get_microvm",
                "create_microvm_auth_token",
                "create_microvm_shell_auth_token",
            ],
            [name for name, _payload in stub.calls],
        )
        self.assertEqual("image-ref", stub.calls[0][1]["imageIdentifier"])
        self.assertEqual({"disabled": {}}, stub.calls[0][1]["logging"])
        self.assertNotIn(
            "runHookPayload",
            stub.calls[0][1],
            "endpoint-dispatched MicroVM images must not receive AWS run-hook payloads",
        )
        self.assertEqual([{"port": 443}], stub.calls[-2][1]["allowedPorts"])

    def test_provider_validation_fail_closed(self) -> None:
        self.assertEqual((app.STATE_READY, False), app.map_microvm_provider_state("READY"))
        for provider_state in ["", "unknown"]:
            with self.assertRaises(app.MicroVMSafeError):
                app.map_microvm_provider_state(provider_state)

        valid_session = app.MicroVMProviderSession(
            "tenant-1",
            "namespace-1",
            "session-1",
            "microvm-1",
            app.STATE_RUNNING,
            "running",
        )
        app.validate_microvm_provider_session(valid_session)
        for bad_session in [
            app.MicroVMProviderSession("tenant-1", "namespace-1", "session-1", "", app.STATE_RUNNING, "running"),
            app.MicroVMProviderSession("tenant-1", "namespace-1", "session-1", "microvm-1", app.STATE_READY, "running"),
            app.MicroVMProviderSession(
                "tenant-1",
                "namespace-1",
                "session-1",
                "raw_sdk_client",
                app.STATE_RUNNING,
                "running",
            ),
        ]:
            with self.assertRaises(app.MicroVMSafeError):
                app.validate_microvm_provider_session(bad_session)

        valid_token = app.MicroVMProviderToken(
            "tenant-1",
            "namespace-1",
            "session-1",
            "microvm-1",
            "auth-safe",
            "auth",
            10.0,
            ["ports:443"],
        )
        app.validate_microvm_provider_token(valid_token)
        for bad_token in [
            app.MicroVMProviderToken("tenant-1", "namespace-1", "session-1", "microvm-1", "", "auth", 10.0),
            app.MicroVMProviderToken(
                "tenant-1",
                "namespace-1",
                "session-1",
                "microvm-1",
                "bearer_token",
                "auth",
                10.0,
                ["ports:443"],
            ),
        ]:
            with self.assertRaises(app.MicroVMSafeError):
                app.validate_microvm_provider_token(bad_token)

    def test_provider_input_validation_fail_closed(self) -> None:
        binding_dict, run_dict, session_dict, list_dict, token_dict = self._provider_dict_inputs()
        app.validate_microvm_provider_run_input(run_dict)
        app.validate_microvm_provider_session_input(app.OPERATION_GET, session_dict)
        app.validate_microvm_provider_list_input(list_dict)
        app.validate_microvm_provider_token_input(app.OPERATION_AUTH_TOKEN, token_dict)
        app.validate_microvm_provider_token_input(
            app.OPERATION_SHELL_TOKEN,
            {**token_dict, "request_id": "req-shell-dict", "allowed_port_scope": [], "ttl_seconds": 0},
        )

        invalid_run_cases = [
            {**run_dict, "request_id": ""},
            {**run_dict, "session_id": ""},
            {**run_dict, "image_ref": "raw_sdk_client"},
            {
                **run_dict,
                "auth_context": {"subject": "subject-1", "tenant_id": "other", "namespace": "namespace-1"},
            },
            {
                **run_dict,
                "auth_context": {"subject": "", "tenant_id": "tenant-1", "namespace": "namespace-1"},
            },
            {**run_dict, "session_spec": {"metadata": {"authorization": "redacted"}}},
            {**run_dict, "network_connector_ref": "raw_sdk_client"},
            {**run_dict, "idle_policy": {"max_idle_duration_seconds": 0, "suspended_duration_seconds": 120}},
            {**run_dict, "maximum_duration_seconds": -1},
        ]
        for invalid in invalid_run_cases:
            with self.assertRaises(app.MicroVMSafeError):
                app.validate_microvm_provider_run_input(invalid)
        missing_logging = dict(run_dict)
        missing_logging.pop("logging")
        for invalid_logging in [
            missing_logging,
            {**run_dict, "logging": {"disabled": True, "cloud_watch": {}}},
            {**run_dict, "logging": {"cloud_watch": {}}},
            {**run_dict, "logging": {"disabled": False}},
        ]:
            with self.assertRaises(app.MicroVMSafeError):
                app.validate_microvm_provider_run_input(invalid_logging)
        app.validate_microvm_provider_run_input(
            {
                **run_dict,
                "execution_role_arn": "arn:aws:iam::123456789012:role/HostMicrovmExecutionRole",
                "logging": {
                    "cloud_watch": {
                        "log_group": "/aws/lambda/microvm/apptheory",
                        "log_stream": "runtime",
                    }
                },
            }
        )
        with self.assertRaises(app.MicroVMSafeError):
            app.validate_microvm_provider_session_input("not-real", session_dict)
        with self.assertRaises(app.MicroVMSafeError):
            app.validate_microvm_provider_session_input(app.OPERATION_GET, {**session_dict, "request_id": ""})
        with self.assertRaises(app.MicroVMSafeError):
            app.validate_microvm_provider_session_input(
                app.OPERATION_GET, {**session_dict, "binding": {**binding_dict, "tenant_id": "other"}}
            )
        with self.assertRaises(app.MicroVMSafeError):
            app.validate_microvm_provider_list_input({**list_dict, "image_ref": "raw_sdk_client"})
        with self.assertRaises(app.MicroVMSafeError):
            app.validate_microvm_provider_list_input({**list_dict, "max_results": -1})
        with self.assertRaises(app.MicroVMSafeError):
            app.validate_microvm_provider_token_input(app.OPERATION_RUN, token_dict)
        with self.assertRaises(app.MicroVMSafeError):
            app.validate_microvm_provider_token_input(app.OPERATION_AUTH_TOKEN, {**token_dict, "ttl_seconds": 901})
        with self.assertRaises(app.MicroVMSafeError):
            app.validate_microvm_provider_token_input(
                app.OPERATION_AUTH_TOKEN, {**token_dict, "allowed_port_scope": []}
            )
        with self.assertRaises(app.MicroVMSafeError):
            app.validate_microvm_provider_token_input(
                app.OPERATION_AUTH_TOKEN,
                {**token_dict, "allowed_port_scope": [{"start_port": 8081, "end_port": 8080}]},
            )
        with self.assertRaises(app.MicroVMSafeError):
            app.validate_microvm_provider_token_input(
                app.OPERATION_AUTH_TOKEN,
                {**token_dict, "allowed_port_scope": [{"all_ports": True, "port": 443}]},
            )

    def test_provider_invoke_ttl_is_bounded(self) -> None:
        binding_dict, _, _, _, _ = self._provider_dict_inputs()
        # The endpoint must be an allowlisted AWS MicroVM host so the TTL bound is
        # the check under test, not the endpoint allowlist.
        invoke_dict: dict[str, object] = {
            "request_id": "req-invoke-ttl",
            "tenant_id": "tenant-1",
            "namespace": "namespace-1",
            "auth_context": {"subject": "subject-1", "tenant_id": "tenant-1", "namespace": "namespace-1"},
            "binding": binding_dict,
            "endpoint": "https://provider-1.microvm.us-east-1.amazonaws.com",
            "method": "GET",
            "path": "/hello",
            "port": 9090,
            "ttl_seconds": 900,
        }

        # The inclusive upper bound (900) is accepted.
        app.validate_microvm_provider_invoke_input(invoke_dict)

        # One second over the bound fails closed with the token-safety violation.
        with self.assertRaises(app.MicroVMSafeError) as ctx:
            app.validate_microvm_provider_invoke_input({**invoke_dict, "ttl_seconds": 901})
        self.assertEqual(app.MICROVM_ERROR_TOKEN_SAFETY_VIOLATION, ctx.exception.code)

    def test_execution_role_arn_validation_fails_closed(self) -> None:
        _, run_dict, _, _, _ = self._provider_dict_inputs()
        role_arn = "arn:aws:iam::123456789012:role/HostMicrovmExecutionRole"
        app.validate_microvm_provider_run_input({**run_dict, "execution_role_arn": f" {role_arn} "})
        for unsafe in ["raw_sdk_client", "not-an-arn", "arn:aws:iam::123456789012:user/NotRole", f"{role_arn} bad"]:
            with self.assertRaises(app.MicroVMSafeError):
                app.validate_microvm_provider_run_input({**run_dict, "execution_role_arn": unsafe})

        with self.assertRaises(app.MicroVMSafeError):
            app.create_real_microvm_controller(
                app.create_fake_microvm_provider(now=1.0),
                app.create_memory_microvm_session_registry(),
                execution_role_arn="not-an-arn",
            )

    def test_fake_provider_error_paths_remain_sanitized(self) -> None:
        binding_dict, run_dict, session_dict, list_dict, token_dict = self._provider_dict_inputs()
        fake = app.create_fake_microvm_provider(now=1.0)
        fake.set_now(2.0)
        fake.set_now(-1.0)
        fake.set_operation_error("not-real", app.MicroVMSafeError("raw", "raw"))
        fake.set_operation_error(app.OPERATION_GET, None)
        run = fake.run(run_dict)
        with self.assertRaises(app.MicroVMSafeError):
            fake.run(run_dict)
        with self.assertRaises(app.MicroVMSafeError):
            fake.get({**session_dict, "binding": {**binding_dict, "provider_microvm_id": "wrong"}})
        fake.set_operation_error(app.OPERATION_LIST, app.MicroVMSafeError("raw", "raw"))
        with self.assertRaises(app.MicroVMSafeError):
            fake.list(list_dict)
        fake.set_operation_error(app.OPERATION_LIST, None)
        self.assertEqual(1, len(fake.list(list_dict).sessions))
        fake.set_operation_error(app.OPERATION_SUSPEND, app.MicroVMSafeError("raw", "raw"))
        with self.assertRaises(app.MicroVMSafeError):
            fake.suspend({**session_dict, "binding": {**binding_dict, "provider_microvm_id": run.provider_microvm_id}})
        fake.set_operation_error(app.OPERATION_SUSPEND, None)
        fake.set_operation_error(app.OPERATION_AUTH_TOKEN, app.MicroVMSafeError("raw", "raw"))
        with self.assertRaises(app.MicroVMSafeError):
            fake.create_auth_token(
                {**token_dict, "binding": {**binding_dict, "provider_microvm_id": run.provider_microvm_id}}
            )
        fake.set_operation_error(app.OPERATION_AUTH_TOKEN, None)

    def test_real_controller_commands_and_token_metadata_safety(self) -> None:
        provider = app.create_fake_microvm_provider(now=1.0)
        registry = app.create_memory_microvm_session_registry(clock=lambda: 10.0)
        controller = app.create_real_microvm_controller(
            provider,
            registry,
            controller_id="controller-1",
            provider_id=app.MICROVM_AWS_LAMBDA_PROVIDER_ID,
            id_generator=lambda: "session-1",
            clock=lambda: 10.0,
            ttl_seconds=60,
            logging={"disabled": True},
        )
        run = controller.handle(self._controller_request())
        self.assertIsNone(run.error)
        self.assertEqual(app.COMMAND_RUN, run.command)
        self.assertEqual("session-1", run.session_id)
        self.assertEqual(app.STATE_RUNNING, run.state)

        get = controller.handle(
            self._controller_request(command=app.COMMAND_GET, request_id="req-get", session_id="session-1")
        )
        self.assertEqual(run.provider_microvm_id, get.provider_microvm_id)

        suspended = controller.handle(
            self._controller_request(command=app.COMMAND_SUSPEND, request_id="req-suspend", session_id="session-1")
        )
        self.assertEqual(app.STATE_SUSPENDED, suspended.state)
        resumed = controller.handle(
            self._controller_request(command=app.COMMAND_RESUME, request_id="req-resume", session_id="session-1")
        )
        self.assertEqual(app.STATE_READY, resumed.state)

        listed = controller.handle(
            self._controller_request(command=app.COMMAND_LIST, request_id="req-list", session_id="")
        )
        self.assertEqual(1, len(listed.sessions))
        self.assertEqual("session-1", listed.sessions[0].session_id)

        token = controller.handle(
            self._controller_request(
                command=app.COMMAND_AUTH_TOKEN,
                request_id="req-token",
                session_id="session-1",
                allowed_port_scope=[{"port": 443}],
            )
        )
        self.assertEqual("auth", token.token_type)
        self.assertEqual(["ports:443"], token.scope)
        token_repr = repr(token)
        for forbidden in ["token_value", "bearer_token", "x-aws-proxy-auth", "session_token_plaintext"]:
            self.assertNotIn(forbidden, token_repr)

        shell = controller.handle(
            self._controller_request(
                command="shell-token",
                request_id="req-shell",
                session_id="session-1",
                allowed_port_scope=[],
            )
        )
        self.assertEqual(app.COMMAND_SHELL_AUTH_TOKEN, shell.command)
        self.assertEqual("shell", shell.token_type)

        stored = registry.get(("tenant-1", "namespace-1", "session-1"))
        self.assertEqual(2, len(stored.token_metadata))
        stored_repr = repr(stored.token_metadata)
        self.assertNotIn("token_value", stored_repr)
        self.assertNotIn("bearer_token", stored_repr)

        denied = controller.handle(
            self._controller_request(
                command=app.COMMAND_GET,
                request_id="req-denied",
                tenant_id="tenant-2",
                auth_context={"subject": "subject-1", "tenant_id": "tenant-1", "namespace": "namespace-1"},
                session_id="session-1",
            )
        )
        self.assertEqual(app.MICROVM_ERROR_UNAUTHENTICATED_CONTROLLER, denied.error.code if denied.error else "")

        terminated = controller.handle(
            self._controller_request(command=app.COMMAND_TERMINATE, request_id="req-terminate", session_id="session-1")
        )
        self.assertEqual(app.STATE_TERMINATED, terminated.state)

    def test_real_controller_enforces_session_ownership_on_keyed_loads(self) -> None:
        provider = app.create_fake_microvm_provider(now=1.0)
        registry = app.create_memory_microvm_session_registry(clock=lambda: 10.0)
        controller = app.create_real_microvm_controller(
            provider,
            registry,
            controller_id="controller-1",
            id_generator=lambda: "owned-session",
            clock=lambda: 10.0,
            logging={"disabled": True},
        )

        run = controller.handle(self._controller_request(session_id=""))
        self.assertIsNone(run.error)
        self.assertEqual("owned-session", run.session_id)

        other_auth = {
            "subject": "subject-2",
            "tenant_id": "tenant-1",
            "namespace": "namespace-1",
        }

        same_owner_get = controller.handle(
            self._controller_request(
                command=app.COMMAND_GET,
                request_id="req-owner-get",
                session_id="owned-session",
            )
        )
        self.assertIsNone(same_owner_get.error)

        denied_commands = [
            (app.COMMAND_GET, "req-other-get"),
            (app.COMMAND_SUSPEND, "req-other-suspend"),
            (app.COMMAND_RESUME, "req-other-resume"),
            (app.COMMAND_TERMINATE, "req-other-terminate"),
            (app.COMMAND_AUTH_TOKEN, "req-other-auth-token"),
            (app.COMMAND_SHELL_AUTH_TOKEN, "req-other-shell-token"),
        ]
        for command, request_id in denied_commands:
            denied = controller.handle(
                self._controller_request(
                    command=command,
                    request_id=request_id,
                    session_id="owned-session",
                    auth_context=other_auth,
                    allowed_port_scope=[{"port": 443}],
                )
            )
            self.assertIsNotNone(denied.error, command)
            self.assertEqual(
                app.MICROVM_ERROR_SESSION_OWNER_MISMATCH,
                denied.error.code if denied.error else "",
                command,
            )

        with self.assertRaises(app.MicroVMSafeError) as invoke_ctx:
            controller.invoke(
                {
                    "request_id": "req-other-invoke",
                    "tenant_id": "tenant-1",
                    "namespace": "namespace-1",
                    "auth_context": other_auth,
                    "session_id": "owned-session",
                    "method": "GET",
                    "path": "ping",
                }
            )
        self.assertEqual(app.MICROVM_ERROR_SESSION_OWNER_MISMATCH, invoke_ctx.exception.code)

        # List semantics now require exact, non-empty owner equality: another
        # subject in the same tenant does not see this session.
        listed_by_other = controller.handle(
            self._controller_request(
                command=app.COMMAND_LIST,
                request_id="req-other-list",
                session_id="",
                auth_context=other_auth,
            )
        )
        self.assertIsNone(listed_by_other.error)
        self.assertEqual(0, len(listed_by_other.sessions))

        listed_by_owner = controller.handle(
            self._controller_request(
                command=app.COMMAND_LIST,
                request_id="req-owner-list",
                session_id="",
            )
        )
        self.assertIsNone(listed_by_owner.error)
        self.assertEqual(1, len(listed_by_owner.sessions))
        self.assertEqual("owned-session", listed_by_owner.sessions[0].session_id)

        stored = registry.get(("tenant-1", "namespace-1", "owned-session"))
        self.assertEqual("subject-1", stored.auth_subject)
        self.assertEqual(app.STATE_RUNNING, stored.state)

        # A same-subject token refresh preserves the stored owner.
        token = controller.handle(
            self._controller_request(
                command=app.COMMAND_AUTH_TOKEN,
                request_id="req-owner-token",
                session_id="owned-session",
                allowed_port_scope=[{"port": 443}],
            )
        )
        self.assertIsNone(token.error)
        refreshed = registry.get(("tenant-1", "namespace-1", "owned-session"))
        self.assertEqual("subject-1", refreshed.auth_subject)

        terminated = controller.handle(
            self._controller_request(
                command=app.COMMAND_TERMINATE,
                request_id="req-owner-terminate",
                session_id="owned-session",
            )
        )
        self.assertEqual(app.STATE_TERMINATED, terminated.state)

    def test_real_controller_carries_execution_role_from_environment(self) -> None:
        role_arn = "arn:aws:iam::123456789012:role/HostMicrovmExecutionRole"
        base_provider = app.create_fake_microvm_provider(now=1.0)

        class RecordingProvider:
            execution_role_arn = ""
            logging: object | None = None

            def run(self, input_: object) -> object:
                self.execution_role_arn = str(getattr(input_, "execution_role_arn", "") or "")
                self.logging = getattr(input_, "logging", None)
                return base_provider.run(input_)

            def __getattr__(self, name: str) -> object:
                return getattr(base_provider, name)

        provider = RecordingProvider()
        with patch.dict(
            os.environ,
            {
                app.MICROVM_ENV_EXECUTION_ROLE_ARN: role_arn,
                app.MICROVM_ENV_LOGGING: json.dumps(
                    {
                        "cloud_watch": {
                            "log_group": "/aws/lambda/microvm/apptheory",
                            "log_stream": "runtime",
                        }
                    }
                ),
            },
        ):
            controller = app.create_real_microvm_controller(
                provider,
                app.create_memory_microvm_session_registry(),
                id_generator=lambda: "session-role",
                clock=lambda: 10.0,
            )
            run = controller.handle(self._controller_request())
        self.assertIsNone(run.error)
        self.assertEqual(role_arn, provider.execution_role_arn)
        self.assertEqual(
            app.MicroVMProviderLogging(
                cloud_watch=app.MicroVMProviderCloudWatchLogging(
                    log_group="/aws/lambda/microvm/apptheory",
                    log_stream="runtime",
                )
            ),
            provider.logging,
        )

    def test_real_controller_applies_deployment_pinned_defaults(self) -> None:
        base_provider = app.create_fake_microvm_provider(now=1.0)

        class RecordingProvider:
            run_input: object | None = None

            def run(self, input_: object) -> object:
                self.run_input = input_
                return base_provider.run(input_)

            def __getattr__(self, name: str) -> object:
                return getattr(base_provider, name)

        provider = RecordingProvider()
        with patch.dict(
            os.environ,
            {
                app.MICROVM_ENV_IMAGE_REF: "env-image-ref",
                app.MICROVM_ENV_INGRESS_NETWORK_CONNECTOR_REFS: "ingress-ref,shell-ingress-ref",
                app.MICROVM_ENV_EGRESS_NETWORK_CONNECTOR_REFS: "egress-ref",
            },
        ):
            controller = app.create_real_microvm_controller(
                provider,
                app.create_memory_microvm_session_registry(),
                id_generator=lambda: "session-defaults",
                clock=lambda: 10.0,
                logging={"disabled": True},
            )
            run = controller.handle(
                self._controller_request(
                    session_id="",
                    image_ref="",
                    network_connector_ref="",
                    ingress_network_connector_refs=[],
                    egress_network_connector_refs=[],
                )
            )
        self.assertIsNone(run.error)
        run_input = provider.run_input
        if run_input is None:
            self.fail("provider run input must be captured")
        self.assertEqual("env-image-ref", run_input.image_ref)
        self.assertEqual("egress-ref", run_input.network_connector_ref)
        self.assertEqual(["ingress-ref", "shell-ingress-ref"], run_input.ingress_network_connector_refs)
        self.assertEqual(["egress-ref"], run_input.egress_network_connector_refs)

        with patch.dict(
            os.environ,
            {
                app.MICROVM_ENV_IMAGE_REF: "env-image-ref",
                app.MICROVM_ENV_INGRESS_NETWORK_CONNECTOR_REFS: "ingress-ref,shell-ingress-ref",
                app.MICROVM_ENV_EGRESS_NETWORK_CONNECTOR_REFS: "egress-ref",
            },
        ):
            controller = app.create_real_microvm_controller(
                provider,
                app.create_memory_microvm_session_registry(),
                id_generator=lambda: "session-defaults-override",
                clock=lambda: 10.0,
                logging={"disabled": True},
            )
            override = controller.handle(
                self._controller_request(
                    request_id="req-defaults-override",
                    session_id="",
                    image_ref="other-image-ref",
                    network_connector_ref="egress-ref",
                )
            )
        self.assertIsNotNone(override.error)
        self.assertEqual(app.MICROVM_ERROR_INVALID_CONTROLLER_REQUEST, override.error.code)

    def test_real_controller_registry_miss_fails_closed_before_provider_call(self) -> None:
        provider = app.create_fake_microvm_provider(now=1.0)
        controller = app.create_real_microvm_controller(
            provider,
            app.create_memory_microvm_session_registry(),
            id_generator=lambda: "session-pin",
            clock=lambda: 10.0,
            logging={"disabled": True},
        )

        get = controller.handle(
            self._controller_request(
                command=app.COMMAND_GET, request_id="req-pin-miss-get", session_id="session-absent"
            )
        )
        self.assertIsNotNone(get.error)
        self.assertEqual(app.MICROVM_ERROR_SESSION_REGISTRY_INCOMPLETE, get.error.code)
        self.assertEqual([], provider.calls())

        with self.assertRaises(app.MicroVMSafeError) as ctx:
            controller.invoke(
                {
                    "request_id": "req-pin-miss-invoke",
                    "tenant_id": "tenant-1",
                    "namespace": "namespace-1",
                    "auth_context": {
                        "subject": "subject-1",
                        "tenant_id": "tenant-1",
                        "namespace": "namespace-1",
                    },
                    "session_id": "session-absent",
                    "method": "GET",
                    "path": "pin",
                    "port": 8081,
                    "ttl_seconds": 30,
                }
            )
        self.assertEqual(app.MICROVM_ERROR_SESSION_REGISTRY_INCOMPLETE, ctx.exception.code)
        self.assertEqual([], provider.calls())

        token = controller.handle(
            self._controller_request(
                command=app.COMMAND_AUTH_TOKEN,
                request_id="req-pin-miss-token",
                session_id="session-absent",
                allowed_port_scope=[{"port": 443}],
            )
        )
        self.assertIsNotNone(token.error)
        self.assertEqual(app.MICROVM_ERROR_SESSION_REGISTRY_INCOMPLETE, token.error.code)
        self.assertEqual([], provider.calls())

    def test_real_controller_binds_provider_call_to_registry_record(self) -> None:
        base_provider = app.create_fake_microvm_provider(now=1.0)

        class RecordingProvider:
            session_input: object | None = None
            invoke_input: object | None = None
            token_input: object | None = None

            def run(self, input_: object) -> object:
                return base_provider.run(input_)

            def get(self, input_: object) -> object:
                self.session_input = input_
                return base_provider.get(input_)

            def list(self, input_: object) -> object:
                return base_provider.list(input_)

            def suspend(self, input_: object) -> object:
                return base_provider.suspend(input_)

            def resume(self, input_: object) -> object:
                return base_provider.resume(input_)

            def terminate(self, input_: object) -> object:
                return base_provider.terminate(input_)

            def invoke(self, input_: object) -> object:
                self.invoke_input = input_
                return base_provider.invoke(input_)

            def create_auth_token(self, input_: object) -> object:
                self.token_input = input_
                return base_provider.create_auth_token(input_)

            def create_shell_token(self, input_: object) -> object:
                self.token_input = input_
                return base_provider.create_shell_token(input_)

        provider = RecordingProvider()
        registry = app.create_memory_microvm_session_registry()
        controller = app.create_real_microvm_controller(
            provider,
            registry,
            id_generator=lambda: "session-pin",
            clock=lambda: 10.0,
            logging={"disabled": True},
        )

        run = controller.handle(self._controller_request(session_id=""))
        self.assertIsNone(run.error)
        stored = registry.get(("tenant-1", "namespace-1", "session-pin"))

        get = controller.handle(
            self._controller_request(command=app.COMMAND_GET, request_id="req-pin-get", session_id="session-pin")
        )
        self.assertIsNone(get.error)
        session_input = provider.session_input
        if session_input is None:
            self.fail("provider get input must be captured")
        self.assertEqual(stored.provider_microvm_id, session_input.binding.provider_microvm_id)
        self.assertEqual(stored.tenant_id, session_input.binding.tenant_id)
        self.assertEqual(stored.namespace, session_input.binding.namespace)
        self.assertEqual(stored.session_id, session_input.binding.session_id)
        self.assertEqual(stored.generation, session_input.binding.registry_version)

        # DECOY: the request carries a different provider MicroVM identity and endpoint in its
        # headers and query; the provider call must still use the registry record's values.
        invoked = controller.invoke(
            {
                "request_id": "req-pin-invoke",
                "tenant_id": "tenant-1",
                "namespace": "namespace-1",
                "auth_context": {
                    "subject": "subject-1",
                    "tenant_id": "tenant-1",
                    "namespace": "namespace-1",
                },
                "session_id": "session-pin",
                "method": "GET",
                "path": "pin",
                "headers": {
                    "x-provider-microvm-id": ["provider-microvm-decoy"],
                    "x-microvm-endpoint": ["https://provider-microvm-decoy.microvm.us-east-1.amazonaws.com"],
                },
                "query": {
                    "provider_microvm_id": ["provider-microvm-decoy"],
                    "endpoint": ["https://provider-microvm-decoy.microvm.us-east-1.amazonaws.com"],
                },
                "port": 8081,
                "ttl_seconds": 30,
            }
        )
        self.assertEqual(200, invoked.status)
        invoke_input = provider.invoke_input
        if invoke_input is None:
            self.fail("provider invoke input must be captured")
        self.assertEqual(stored.endpoint, invoke_input.endpoint)
        self.assertEqual(stored.provider_microvm_id, invoke_input.binding.provider_microvm_id)
        self.assertNotEqual("provider-microvm-decoy", invoke_input.binding.provider_microvm_id)
        self.assertNotEqual("https://provider-microvm-decoy.microvm.us-east-1.amazonaws.com", invoke_input.endpoint)

        token = controller.handle(
            self._controller_request(
                command=app.COMMAND_AUTH_TOKEN,
                request_id="req-pin-token",
                session_id="session-pin",
                allowed_port_scope=[{"port": 443}],
            )
        )
        self.assertIsNone(token.error)
        token_input = provider.token_input
        if token_input is None:
            self.fail("provider token input must be captured")
        self.assertEqual(stored.provider_microvm_id, token_input.binding.provider_microvm_id)
        self.assertEqual(stored.tenant_id, token_input.binding.tenant_id)

    def test_real_controller_route_adapter_enforces_auth_and_tenant_binding(self) -> None:
        provider = app.create_fake_microvm_provider(now=1.0)
        registry = app.create_memory_microvm_session_registry()
        controller = app.create_real_microvm_controller(
            provider,
            registry,
            id_generator=lambda: "route-session",
            clock=lambda: 10.0,
            logging={"disabled": True},
            namespace_claim="namespace_id",
        )
        runtime = app.create_app(
            tier="p1",
            auth_principal_hook=lambda _ctx: app.AuthPrincipal(
                identity="identity:tenant-1",
                claims={"tenant_id": "tenant-1", "namespace_id": "namespace-1"},
            ),
            tenant_claim="tenant_id",
        )
        app.register_microvm_controller_routes(runtime, controller)

        def serve(method: str, path: str, body: dict[str, object], *, tenant_id: str = "tenant-1") -> app.Response:
            return runtime.serve(
                app.Request(
                    method=method,
                    path=path,
                    headers={
                        "content-type": ["application/json"],
                        "x-tenant-id": [tenant_id],
                        "x-request-id": [f"req-{method}-{path}"],
                    },
                    body=json.dumps(body).encode("utf-8"),
                )
            )

        run = serve(
            "POST",
            "/microvms",
            {
                "namespace": "namespace-1",
                "image_ref": "image-ref",
                "image_version": "1",
                "network_connector_ref": "network-ref",
                "session_spec": {"metadata": {"safe": "ok"}},
            },
        )
        self.assertEqual(200, run.status)
        run_body = json.loads(run.body.decode())
        self.assertEqual(app.COMMAND_RUN, run_body["command"])
        self.assertEqual("route-session", run_body["session_id"])

        token = serve(
            "POST",
            "/microvms/route-session/auth-token",
            {"namespace": "namespace-1", "allowed_port_scope": [{"port": 443}]},
        )
        self.assertEqual(200, token.status)
        token_text = token.body.decode()
        self.assertNotIn("token_value", token_text)
        self.assertNotIn("bearer_token", token_text)
        self.assertEqual("auth", json.loads(token_text)["token_type"])

        cross_tenant = serve(
            "POST",
            "/microvms/route-session/auth-token",
            {"tenant_id": "tenant-2", "namespace": "namespace-1", "allowed_port_scope": [{"port": 443}]},
        )
        self.assertEqual(403, cross_tenant.status)
        self.assertEqual(
            app.MICROVM_ERROR_TENANT_BINDING_VIOLATION,
            json.loads(cross_tenant.body.decode())["error"]["code"],
        )

        unauthenticated = app.create_app(tier="p1")
        app.register_microvm_controller_routes(unauthenticated, controller)
        denied = unauthenticated.serve(
            app.Request(
                method="GET",
                path="/microvms/route-session",
                query={"namespace": ["namespace-1"]},
                headers={"x-tenant-id": ["tenant-1"], "x-request-id": ["req-denied"]},
            )
        )
        self.assertEqual(401, denied.status)

    def test_real_controller_route_adapter_returns_403_for_session_owner_mismatch(self) -> None:
        provider = app.create_fake_microvm_provider(now=1.0)
        registry = app.create_memory_microvm_session_registry()
        controller = app.create_real_microvm_controller(
            provider,
            registry,
            id_generator=lambda: "owner-session",
            clock=lambda: 10.0,
            logging={"disabled": True},
            namespace_claim="namespace_id",
        )
        owner = app.create_app(
            tier="p1",
            auth_principal_hook=lambda _ctx: app.AuthPrincipal(
                identity="identity:owner",
                claims={"tenant_id": "tenant-1", "namespace_id": "namespace-1"},
            ),
            tenant_claim="tenant_id",
        )
        app.register_microvm_controller_routes(owner, controller)

        run = owner.serve(
            app.Request(
                method="POST",
                path="/microvms",
                headers={
                    "content-type": ["application/json"],
                    "x-tenant-id": ["tenant-1"],
                    "x-request-id": ["req-owner-run"],
                },
                body=json.dumps(
                    {
                        "namespace": "namespace-1",
                        "image_ref": "image-ref",
                        "image_version": "1",
                        "network_connector_ref": "network-ref",
                        "session_spec": {"metadata": {"safe": "ok"}},
                    }
                ).encode("utf-8"),
            )
        )
        self.assertEqual(200, run.status)

        other = app.create_app(
            tier="p1",
            auth_principal_hook=lambda _ctx: app.AuthPrincipal(
                identity="identity:other",
                claims={"tenant_id": "tenant-1", "namespace_id": "namespace-1"},
            ),
            tenant_claim="tenant_id",
        )
        app.register_microvm_controller_routes(other, controller)
        denied = other.serve(
            app.Request(
                method="GET",
                path="/microvms/owner-session",
                query={"namespace": ["namespace-1"]},
                headers={"x-tenant-id": ["tenant-1"], "x-request-id": ["req-owner-get"]},
            )
        )
        self.assertEqual(403, denied.status)
        self.assertEqual(
            app.MICROVM_ERROR_SESSION_OWNER_MISMATCH,
            json.loads(denied.body.decode())["error"]["code"],
        )

    def test_real_controller_route_adapter_binds_tenant_to_verified_claim(self) -> None:
        provider = app.create_fake_microvm_provider(now=1.0)
        registry = app.create_memory_microvm_session_registry()
        controller = app.create_real_microvm_controller(
            provider,
            registry,
            id_generator=lambda: "claim-session",
            clock=lambda: 10.0,
            logging={"disabled": True},
            namespace_claim="namespace_id",
        )

        def claim_runtime(claims: dict[str, object]) -> app.App:
            runtime = app.create_app(
                tier="p1",
                auth_principal_hook=lambda _ctx, _claims=claims: app.AuthPrincipal(
                    identity="subject-1", claims=dict(_claims)
                ),
                tenant_claim="tenant_id",
            )
            app.register_microvm_controller_routes(runtime, controller)
            return runtime

        def serve(
            runtime: app.App,
            method: str,
            path: str,
            body: dict[str, object],
            *,
            tenant_id: str = "tenant-1",
        ) -> app.Response:
            return runtime.serve(
                app.Request(
                    method=method,
                    path=path,
                    headers={
                        "content-type": ["application/json"],
                        "x-tenant-id": [tenant_id],
                        "x-request-id": [f"req-claim-{method}-{path}"],
                    },
                    body=json.dumps(body).encode("utf-8"),
                )
            )

        run_body = {
            "namespace": "namespace-1",
            "image_ref": "image-ref",
            "image_version": "1",
            "network_connector_ref": "network-ref",
        }
        for case in ("header", "body"):
            payload = {**run_body, "tenant_id": "tenant-2"}
            rejection = serve(
                claim_runtime({"tenant_id": "tenant-1", "namespace_id": "namespace-1"}),
                "POST",
                "/microvms",
                payload,
                tenant_id="tenant-2" if case == "header" else "tenant-1",
            )
            self.assertEqual(403, rejection.status)
            self.assertEqual(
                app.MICROVM_ERROR_TENANT_BINDING_VIOLATION,
                json.loads(rejection.body.decode())["error"]["code"],
            )

        unbound = serve(
            claim_runtime({"other": "value"}),
            "POST",
            "/microvms",
            {**run_body, "tenant_id": "tenant-1"},
        )
        self.assertEqual(403, unbound.status)
        self.assertEqual(
            app.MICROVM_ERROR_TENANT_BINDING_VIOLATION,
            json.loads(unbound.body.decode())["error"]["code"],
        )

        invoke_mismatch = claim_runtime({"tenant_id": "tenant-1", "namespace_id": "namespace-1"}).serve(
            app.Request(
                method="GET",
                path="/microvms/claim-session/invoke/hello",
                query={"tenant_id": ["tenant-2"]},
                headers={"x-tenant-id": ["tenant-2"], "x-request-id": ["req-claim-invoke-mismatch"]},
            )
        )
        self.assertEqual(403, invoke_mismatch.status)
        self.assertEqual(
            app.MICROVM_ERROR_TENANT_BINDING_VIOLATION,
            json.loads(invoke_mismatch.body.decode())["error"]["code"],
        )

        bound = serve(
            claim_runtime({"tenant_id": "tenant-1", "namespace_id": "namespace-1"}),
            "POST",
            "/microvms",
            {**run_body, "tenant_id": "tenant-1"},
        )
        self.assertEqual(200, bound.status)
        self.assertEqual("claim-session", json.loads(bound.body.decode())["session_id"])

    def test_official_sdk_provider_gate_and_safe_mapping(self) -> None:
        binding_dict, run_dict, session_dict, list_dict, token_dict = self._provider_dict_inputs()
        required_operations = _required_lambda_microvm_operations()
        clients: list[_OfficialMicroVMClientStub] = []
        with patch.dict(sys.modules, _fake_lambda_microvm_sdk_modules(self, clients, required_operations)):
            official = app.create_aws_lambda_microvm_provider(region_name="us-west-2", clock=lambda: -5.0)
            role_arn = "arn:aws:iam::123456789012:role/HostMicrovmExecutionRole"
            official_run = official.run(
                {
                    **run_dict,
                    "execution_role_arn": role_arn,
                    "logging": {
                        "cloud_watch": {
                            "log_group": "/aws/lambda/microvm/apptheory",
                            "log_stream": "runtime",
                        }
                    },
                }
            )
            official_binding = {**binding_dict, "provider_microvm_id": official_run.provider_microvm_id}
            official_session = {**session_dict, "binding": official_binding}
            self.assertEqual("session-1", official.get(official_session).session_id)
            listed = official.list({**list_dict, "known_sessions": [official_binding]})
            self.assertEqual(1, len(listed.sessions))
            self.assertEqual(app.STATE_SUSPENDED, official.suspend(official_session).state)
            self.assertEqual(app.STATE_RUNNING, official.resume(official_session).state)
            self.assertEqual(app.STATE_TERMINATED, official.terminate(official_session).state)
            token = official.create_auth_token({**token_dict, "binding": official_binding})
            self.assertEqual(61.0, token.expires_at)
            self.assertEqual(["ports:*", "ports:8080-8081"], token.scope)
            self.assertNotIn("issued", repr(token))
            clients[0].auth_token = {}
            with self.assertRaises(app.MicroVMSafeError):
                official.create_shell_token({**token_dict, "binding": official_binding, "allowed_port_scope": []})
            self.assertEqual(
                {"imageIdentifier": "image-ref", "imageVersion": "1", "maxResults": 5}, clients[0].calls[2][1]
            )
            self.assertEqual(role_arn, clients[0].calls[0][1]["executionRoleArn"])
            self.assertEqual(
                {
                    "cloudWatch": {
                        "logGroup": "/aws/lambda/microvm/apptheory",
                        "logStream": "runtime",
                    }
                },
                clients[0].calls[0][1]["logging"],
            )
            self.assertEqual(
                [{"allPorts": {}}, {"range": {"startPort": 8080, "endPort": 8081}}],
                clients[0].calls[-2][1]["allowedPorts"],
            )

        clients = []
        with patch.dict(
            sys.modules,
            _fake_lambda_microvm_sdk_modules(self, clients, required_operations - {"RunMicrovm"}),
        ):
            with self.assertRaises(app.MicroVMSafeError) as ctx:
                app.create_aws_lambda_microvm_provider(region_name="us-west-2")
            self.assertEqual(app.MICROVM_ERROR_PROVIDER_OPERATION_FAILED, ctx.exception.code)

        with (
            patch.dict(
                sys.modules,
                _fake_lambda_microvm_sdk_modules(self, clients, required_operations, services=[]),
            ),
            self.assertRaises(app.MicroVMSafeError),
        ):
            app.create_aws_lambda_microvm_provider(region_name="us-west-2")


class MicroVMRealContractTests(unittest.TestCase):
    def test_real_operation_contract_validates_safety_boundaries(self) -> None:
        lifecycle = microvm_mod.default_microvm_real_lifecycle_contract()
        microvm_mod.validate_microvm_real_lifecycle_contract(lifecycle)
        self.assertIn(microvm_mod.HOOK_RUN, [hook.name for hook in lifecycle.hooks])
        self.assertNotIn(app.HOOK_START, [hook.name for hook in lifecycle.hooks])

        lifecycle.hooks.append(
            app.MicroVMLifecycleHookSpec(
                app.HOOK_START,
                "synthetic",
                microvm_mod.STATE_RUNNING,
                app.STATE_READY,
                app.STATE_FAILED,
            )
        )
        with self.assertRaises(app.MicroVMSafeError) as ctx:
            microvm_mod.validate_microvm_real_lifecycle_contract(lifecycle)
        self.assertEqual(microvm_mod.MICROVM_ERROR_REAL_LIFECYCLE_INCOMPLETE, ctx.exception.code)

        contract = microvm_mod.default_microvm_operation_contract()
        microvm_mod.validate_microvm_operation_contract(contract)
        self.assertEqual(
            [
                microvm_mod.OPERATION_RUN,
                microvm_mod.OPERATION_GET,
                microvm_mod.OPERATION_LIST,
                microvm_mod.OPERATION_SUSPEND,
                microvm_mod.OPERATION_RESUME,
                microvm_mod.OPERATION_TERMINATE,
                microvm_mod.OPERATION_INVOKE,
                microvm_mod.OPERATION_AUTH_TOKEN,
                microvm_mod.OPERATION_SHELL_TOKEN,
            ],
            contract["operations"],
        )

        missing_operation = microvm_mod.default_microvm_operation_contract()
        missing_operation["operations"] = [
            operation for operation in missing_operation["operations"] if operation != microvm_mod.OPERATION_SHELL_TOKEN
        ]
        with self.assertRaises(app.MicroVMSafeError) as ctx:
            microvm_mod.validate_microvm_operation_contract(missing_operation)
        self.assertEqual(microvm_mod.MICROVM_ERROR_OPERATION_CONTRACT_INCOMPLETE, ctx.exception.code)

        unsafe_route = microvm_mod.default_microvm_operation_contract()
        unsafe_route["routes"][0]["auth_required"] = False
        with self.assertRaises(app.MicroVMSafeError) as ctx:
            microvm_mod.validate_microvm_operation_contract(unsafe_route)
        self.assertEqual(app.MICROVM_ERROR_UNAUTHENTICATED_CONTROLLER, ctx.exception.code)

        unsafe_token = microvm_mod.default_microvm_operation_contract()
        unsafe_token["token_issuance"][0]["result_fields"].append("token_value")
        with self.assertRaises(app.MicroVMSafeError) as ctx:
            microvm_mod.validate_microvm_operation_contract(unsafe_token)
        self.assertEqual(microvm_mod.MICROVM_ERROR_TOKEN_SAFETY_VIOLATION, ctx.exception.code)

        unsafe_tenant = microvm_mod.default_microvm_operation_contract()
        unsafe_tenant["tenant_binding"][1]["allowed"] = True
        with self.assertRaises(app.MicroVMSafeError) as ctx:
            microvm_mod.validate_microvm_operation_contract(unsafe_tenant)
        self.assertEqual(microvm_mod.MICROVM_ERROR_TENANT_BINDING_VIOLATION, ctx.exception.code)

        bad_provider = microvm_mod.default_microvm_operation_contract()
        bad_provider["provider_state_mappings"][0]["state"] = app.STATE_STARTED
        with self.assertRaises(app.MicroVMSafeError) as ctx:
            microvm_mod.validate_microvm_operation_contract(bad_provider)
        self.assertEqual(microvm_mod.MICROVM_ERROR_PROVIDER_STATE_MAPPING_INCOMPLETE, ctx.exception.code)


class _FakeInvokeHTTPHandler(urllib.request.HTTPSHandler):
    """Serve one canned HTTPS response so the invoke opaque path runs without network access."""

    def __init__(self, *, status: int, headers: dict[str, str], body: bytes) -> None:
        super().__init__()
        self.status = status
        self.headers = headers
        self.body = body
        self.calls = 0
        self.last_request: urllib.request.Request | None = None

    def https_open(self, req: urllib.request.Request) -> urllib.response.addinfourl:
        self.calls += 1
        self.last_request = req
        message = email.message.Message()
        for name, value in self.headers.items():
            message[name] = value
        response = urllib.response.addinfourl(io.BytesIO(self.body), message, req.full_url, self.status)
        response.msg = "status"
        return response


class MicroVMProviderInvokeTests(unittest.TestCase):
    _ALLOWLISTED = "https://provider-1.microvm.us-east-1.amazonaws.com"

    def _provider(self) -> app.AWSLambdaMicroVMProvider:
        class StubClient:
            def create_microvm_auth_token(self, **payload: object) -> dict[str, object]:
                self.payload = payload
                return {"authToken": {"X-aws-proxy-auth": "provider-token-value"}}

        provider = object.__new__(app.AWSLambdaMicroVMProvider)
        provider._client = StubClient()
        provider._clock = lambda: 0.0
        return provider

    def _invoke_input(self, endpoint: str) -> app.MicroVMProviderInvokeInput:
        return app.MicroVMProviderInvokeInput(
            request_id="req-invoke",
            tenant_id="tenant-1",
            namespace="namespace-1",
            auth_context=app.MicroVMAuthContext(subject="subject-1", tenant_id="tenant-1", namespace="namespace-1"),
            binding=app.MicroVMProviderSessionBinding("tenant-1", "namespace-1", "session-1", "provider-1", 1),
            endpoint=endpoint,
            method="POST",
            path="/hello",
            query={"b": ["2"], "a": ["1"]},
            headers={"x-workload": ["ok"]},
            body=b"payload",
            port=9090,
            ttl_seconds=120,
        )

    def _opener(
        self, status: int, headers: dict[str, str], body: bytes
    ) -> tuple[urllib.request.OpenerDirector, _FakeInvokeHTTPHandler]:
        handler = _FakeInvokeHTTPHandler(status=status, headers=headers, body=body)
        deny_handler = microvm_mod.aws_provider._ProviderInvokeRedirectHandler()
        return urllib.request.build_opener(handler, deny_handler), handler

    def test_invoke_succeeds_and_carries_credential_for_allowlisted_endpoint(self) -> None:
        provider = self._provider()
        opener, handler = self._opener(201, {"Content-Type": "application/octet-stream"}, b"\x09")
        provider._opener = opener
        output = provider.invoke(self._invoke_input(self._ALLOWLISTED))
        self.assertEqual(201, output.status)
        self.assertEqual(1, handler.calls)
        self.assertEqual(
            "https://provider-1.microvm.us-east-1.amazonaws.com/hello?a=1&b=2",
            handler.last_request.full_url,
        )
        self.assertEqual("provider-token-value", handler.last_request.get_header("X-aws-proxy-auth"))
        self.assertEqual("9090", handler.last_request.get_header("X-aws-proxy-port"))

    def test_invoke_rejects_cross_origin_redirect_without_replaying_credential(self) -> None:
        provider = self._provider()
        opener, handler = self._opener(302, {"Location": "https://attacker.example.com/steal"}, b"")
        provider._opener = opener
        with self.assertRaises(app.MicroVMSafeError) as ctx:
            provider.invoke(self._invoke_input(self._ALLOWLISTED))
        self.assertEqual(app.MICROVM_ERROR_PROVIDER_REQUEST_INVALID, ctx.exception.code)
        self.assertEqual(1, handler.calls, "a denied redirect must not issue a second request")
        self.assertEqual(
            "provider-1.microvm.us-east-1.amazonaws.com",
            handler.last_request.host,
        )
        self.assertEqual("provider-token-value", handler.last_request.get_header("X-aws-proxy-auth"))
        self.assertNotIn("attacker.example.com", str(ctx.exception))

    def test_invoke_rejects_https_to_http_downgrade_redirect(self) -> None:
        provider = self._provider()
        opener, handler = self._opener(
            301, {"Location": "http://provider-1.microvm.us-east-1.amazonaws.com/steal"}, b""
        )
        provider._opener = opener
        with self.assertRaises(app.MicroVMSafeError) as ctx:
            provider.invoke(self._invoke_input(self._ALLOWLISTED))
        self.assertEqual(app.MICROVM_ERROR_PROVIDER_REQUEST_INVALID, ctx.exception.code)
        self.assertEqual(1, handler.calls)
        self.assertEqual("https", handler.last_request.type)

    def test_invoke_rejects_non_allowlisted_endpoint_before_network(self) -> None:
        provider = self._provider()
        opener, handler = self._opener(201, {"Content-Type": "application/json"}, b"{}")
        provider._opener = opener
        with self.assertRaises(app.MicroVMSafeError) as ctx:
            provider.invoke(self._invoke_input("https://evil.example.com"))
        self.assertEqual(app.MICROVM_ERROR_PROVIDER_REQUEST_INVALID, ctx.exception.code)
        self.assertEqual(0, handler.calls)


class PreAuthPolicyContextTests(unittest.TestCase):
    def test_policy_hook_sees_only_the_requested_tenant(self) -> None:
        policy_views: list[tuple[str, str]] = []
        handler_views: list[tuple[str, str]] = []

        def policy_hook(ctx: app.Context) -> None:
            policy_views.append((ctx.tenant_id, ctx.requested_tenant_id))
            return None

        def handler(ctx: app.Context) -> app.Response:
            handler_views.append((ctx.tenant_id, ctx.requested_tenant_id))
            return app.Response(status=200, headers={}, cookies=[], body=b"ok", is_base64=False)

        runtime = app.create_app(
            tier="p2",
            auth_hook=lambda _ctx: "subject-1",
            policy_hook=policy_hook,
        )
        runtime.handle("GET", "/secure", handler, auth_required=True)

        response = runtime.serve(
            app.Request(
                method="GET",
                path="/secure",
                headers={"x-tenant-id": ["caller-tenant"]},
                body=b"",
            )
        )
        self.assertEqual(200, response.status)

        self.assertEqual(1, len(policy_views))
        self.assertEqual(("", "caller-tenant"), policy_views[0])
        self.assertEqual([("caller-tenant", "caller-tenant")], handler_views)


class M3ListOwnershipTests(unittest.TestCase):
    def _record(self, session_id: str, subject: str, *, expires_at: float = 4000.0, endpoint: str = "") -> app.MicroVMSessionRecord:
        return app.MicroVMSessionRecord(
            tenant_id="tenant-1",
            namespace="namespace-1",
            session_id=session_id,
            state=app.STATE_RUNNING,
            desired_state=app.STATE_RUNNING,
            provider_id=app.MICROVM_DEFAULT_SESSION_PROVIDER_ID,
            provider_microvm_id="provider-" + session_id,
            provider_state=app.STATE_RUNNING,
            aws_lifecycle_state=app.STATE_RUNNING,
            image_ref="image-ref",
            network_connector_ref="network-ref",
            controller_id="controller-1",
            created_at=1.0,
            updated_at=1.0,
            last_observed_at=1.0,
            expires_at=expires_at,
            generation=1,
            last_action=app.COMMAND_CREATE,
            last_command_id="req-" + session_id,
            auth_subject=subject,
            endpoint=endpoint,
        )

    def test_shared_fixture_pins_required_cases_and_shapes(self) -> None:
        fixture = json.loads(
            (
                Path(__file__).resolve().parents[2]
                / "contract-tests/conformance/microvm-list-ownership.v1.json"
            ).read_text()
        )
        self.assertEqual("m3.microvm-list-ownership/v1", fixture["contract"]["id"])
        self.assertEqual("m15.microvm.session_owner_mismatch", fixture["errors"]["owner_mismatch"]["code"])
        self.assertEqual(403, fixture["errors"]["owner_mismatch"]["status"])
        self.assertEqual(app.MICROVM_ERROR_SESSION_REGISTRY_INCOMPLETE, fixture["errors"]["registry_incomplete"])
        ids = {item["id"] for item in fixture["cases"]}
        for case_id in (
            "list.same_subject_live_records_only",
            "list.empty_subject_returns_empty",
            "list.cross_subject_excluded",
            "list.ownerless_excluded",
            "list.canonical_precedence_over_legacy_duplicate",
            "list.caller_owned_legacy_duplicate_cannot_override_canonical_ownerless",
            "list.expired_records_excluded_before_provider",
            "controller.list.defense_in_depth_filters_registry_ignoring_subject",
            "keyed.owner_mismatch_preserves_denial_shape",
            "keyed.ownerless_record_preserves_registry_incomplete_shape",
            "keyed.ownerless_legacy_read_not_rekeyed_and_owned_rekey_preserves_owner",
            "write.existing_ownerless_record_not_adopted",
        ):
            self.assertIn(case_id, ids)

    def test_memory_registry_list_applies_owner_expiry_and_canonical_precedence(self) -> None:
        registry = app.create_memory_microvm_session_registry(clock=lambda: 2000.0)
        registry.put(self._record("own-live", "subject-a", endpoint="canonical-live"))
        registry.put(self._record("session-other", "subject-b"))
        registry.put(self._record("own-expired", "subject-a", expires_at=1000.0))
        registry.put(self._record("ownerless", "subject-a"))
        registry.put(self._record("prefer", "subject-a", endpoint="canonical"))
        registry.put(self._record("dup", "subject-a"))

        legacy_pk = "TENANT#tenant-1#NAMESPACE#namespace-1"
        for key, value in list(registry._records.items()):
            if value.session_id in {"ownerless", "dup"}:
                value.auth_subject = ""
            if value.session_id == "prefer":
                legacy = app.microvm_session_record_to_registry_record(
                    self._record("prefer", "subject-a", endpoint="legacy")
                )
                legacy.pk = legacy_pk
                registry._records[("legacy-prefer", "")] = legacy
            if value.session_id == "dup":
                legacy_dup = app.microvm_session_record_to_registry_record(
                    self._record("dup", "subject-a", endpoint="legacy-owned")
                )
                legacy_dup.pk = legacy_pk
                registry._records[("legacy-dup", "")] = legacy_dup

        listed = registry.list({"tenant_id": "tenant-1", "namespace": "namespace-1", "auth_subject": "subject-a"})
        self.assertEqual(["own-live", "prefer"], [record.session_id for record in listed])
        self.assertEqual("canonical", next(record.endpoint for record in listed if record.session_id == "prefer"))
        self.assertEqual([], registry.list({"tenant_id": "tenant-1", "namespace": "namespace-1"}))
        self.assertEqual(
            ["session-other"],
            [
                record.session_id
                for record in registry.list(
                    {"tenant_id": "tenant-1", "namespace": "namespace-1", "auth_subject": "subject-b"}
                )
            ],
        )

    def test_controller_list_defense_in_depth_filters_subject_ignoring_registry(self) -> None:
        records = [
            self._record("own-live", "subject-a"),
            self._record("other", "subject-b"),
            self._record("ownerless", ""),
        ]

        class _IgnoringRegistry:
            def __init__(self) -> None:
                self.puts = 0

            def put(self, record: Any) -> Any:
                self.puts += 1
                return record

            def get(self, key: Any) -> Any:
                raise app.MicroVMSafeError(app.MICROVM_ERROR_SESSION_REGISTRY_INCOMPLETE, "not found", "")

            def delete(self, key: Any) -> None:
                return None

            def list(self, input_: Any) -> list[Any]:
                return list(records)

        class _RecordingProvider:
            def __init__(self, inner: Any) -> None:
                self.inner = inner
                self.known: list[Any] = []

            def list(self, input_: Any) -> Any:
                self.known = list(input_.known_sessions)
                return self.inner.list(input_)

            def __getattr__(self, name: str) -> Any:
                return getattr(self.inner, name)

        registry = _IgnoringRegistry()
        provider = _RecordingProvider(app.create_fake_microvm_provider(now=1.0))
        controller = app.create_real_microvm_controller(
            provider,
            registry,
            controller_id="controller-1",
            provider_id=app.MICROVM_AWS_LAMBDA_PROVIDER_ID,
            clock=lambda: 10.0,
            ttl_seconds=60,
            logging={"disabled": True},
        )
        response = controller.handle(
            {
                "command": app.COMMAND_LIST,
                "request_id": "req-defense",
                "tenant_id": "tenant-1",
                "namespace": "namespace-1",
                "auth_context": {
                    "subject": "subject-a",
                    "tenant_id": "tenant-1",
                    "namespace": "namespace-1",
                },
                "session_id": "",
            }
        )
        self.assertIsNone(response.error)
        self.assertEqual(1, len(provider.known))
        self.assertEqual("own-live", provider.known[0].session_id)
        self.assertEqual(0, registry.puts)


if __name__ == "__main__":
    unittest.main()
