from __future__ import annotations

import sys
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO_ROOT / "py" / "src"))

from apptheory import App, ObservabilityHooks  # noqa: E402
from apptheory.app import MetricRecord  # noqa: E402


def _capture():
    metrics: list[MetricRecord] = []
    app = App(
        observability=ObservabilityHooks(metric=metrics.append),
    )
    return app, metrics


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
