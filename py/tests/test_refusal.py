from __future__ import annotations

import sys
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO_ROOT / "py" / "src"))

import apptheory  # noqa: E402
from apptheory import App, ObservabilityHooks, text  # noqa: E402
from apptheory.app import MetricRecord  # noqa: E402


def _capture():
    metrics: list[MetricRecord] = []
    app = App(
        observability=ObservabilityHooks(metric=metrics.append),
    )
    return app, metrics


class SecureAppRecordRefusalTests(unittest.TestCase):
    """The refusal recorder is reachable from the closed-by-default surface.

    A developer adding refusal recording to a SecureApp handler calls it on the
    app in hand. When the facade does not expose it the call raises inside the
    handler and the request answers 500 with no refusal metric recorded — a
    refusal reported as a server error, which is the one thing the primitive
    exists to prevent.
    """

    def _secure(self):
        from apptheory import SecureApp, public

        metrics: list[MetricRecord] = []
        app = SecureApp(observability=ObservabilityHooks(metric=metrics.append))
        return app, public, metrics

    def test_secure_handler_records_the_refusal_and_answers_409(self) -> None:
        app, public, metrics = self._secure()

        def handler(_ctx):
            app.record_refusal("event_state_consume", "stale_seq")
            return text(409, "stale_sequence")

        app.post("/event-state/consume", handler, public())

        response = app.serve(apptheory.Request(method="POST", path="/event-state/consume"))

        self.assertEqual(response.status, 409)
        refusals = [record for record in metrics if record.name == "apptheory.refusal"]
        self.assertEqual(len(refusals), 1)
        self.assertEqual(
            refusals[0].tags,
            {"operation": "event_state_consume", "reason": "stale_seq"},
        )

    def test_secure_recorder_bounds_labels_like_the_core_app(self) -> None:
        app, _public, metrics = self._secure()

        app.record_refusal("  Event_State_Produce  ", "Type_Outside_Prefix")
        app.record_refusal("", "   ")
        app.record_refusal("events/produce/tenant-3f9a1c", "type_outside_prefix:corp.orders/v2")

        refusals = [record for record in metrics if record.name == "apptheory.refusal"]
        self.assertEqual(
            [record.tags for record in refusals],
            [
                {"operation": "event_state_produce", "reason": "type_outside_prefix"},
                {"operation": "unspecified", "reason": "unspecified"},
                {"operation": "invalid", "reason": "invalid"},
            ],
        )

    def test_secure_recorder_is_a_no_op_without_a_metric_hook(self) -> None:
        from apptheory import SecureApp

        SecureApp(tier="p0").record_refusal("event_state_consume", "stale_seq")


class RecordRefusalTests(unittest.TestCase):
    def test_emits_one_bounded_refusal_metric(self) -> None:
        app, metrics = _capture()

        app.record_refusal("event_state_consume", "stale_seq")

        self.assertEqual(len(metrics), 1)
        record = metrics[0]
        self.assertEqual(record.name, "apptheory.refusal")
        self.assertEqual(record.value, 1)
        self.assertEqual(record.duration_ms, 0)
        self.assertEqual(
            record.tags,
            {"operation": "event_state_consume", "reason": "stale_seq"},
        )

    def test_dimensions_only_on_operation_and_reason(self) -> None:
        app, metrics = _capture()

        app.record_refusal("event_state_produce", "type_outside_prefix")

        record = metrics[0]
        self.assertEqual(sorted(record.tags), ["operation", "reason"])
        for forbidden in ("tenant_id", "tenant", "request_id", "event_id", "path", "id"):
            self.assertNotIn(
                forbidden,
                record.tags,
                f"refusal metric must not dimension on {forbidden}",
            )

    def test_bounds_labels_so_request_derived_values_cannot_mint_series(self) -> None:
        cases = [
            (
                "  Event_State_Consume  ",
                "Stale_Seq",
                "event_state_consume",
                "stale_seq",
            ),
            ("", "   ", "unspecified", "unspecified"),
            (
                "events/produce/tenant-3f9a1c",
                "type_outside_prefix:corp.orders/v2",
                "invalid",
                "invalid",
            ),
            ("events/produce", "type outside prefix", "invalid", "invalid"),
            ("event_state_çonsume", "stale_seq", "invalid", "stale_seq"),
            ("a" * 65, "stale_seq", "invalid", "stale_seq"),
            ("a" * 64, "stale_seq", "a" * 64, "stale_seq"),
        ]

        for operation, reason, want_operation, want_reason in cases:
            with self.subTest(operation=operation, reason=reason):
                app, metrics = _capture()
                app.record_refusal(operation, reason)
                self.assertEqual(len(metrics), 1)
                self.assertEqual(
                    metrics[0].tags,
                    {"operation": want_operation, "reason": want_reason},
                )

    def test_no_metric_hook_is_a_no_op(self) -> None:
        App().record_refusal("event_state_consume", "stale_seq")


if __name__ == "__main__":
    unittest.main()
