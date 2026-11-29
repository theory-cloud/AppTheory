from __future__ import annotations

import datetime as dt
import io
import json
import sys
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO_ROOT / "py" / "src"))

from apptheory import create_emf_metric_sink  # noqa: E402
from apptheory.app import MetricRecord  # noqa: E402


class EMFMetricSinkTests(unittest.TestCase):
    def _sink(self, buffer: io.StringIO):
        return create_emf_metric_sink(
            writer=buffer,
            clock=lambda: dt.datetime(1970, 1, 1, tzinfo=dt.UTC),
        )

    def test_request_metric_dimensions_are_bounded(self) -> None:
        buffer = io.StringIO()
        sink = self._sink(buffer)
        sink.record_metric(
            MetricRecord(
                name="apptheory.request",
                value=1,
                duration_ms=25,
                tags={
                    "method": "GET",
                    "route": "/users/{id}",
                    "path": "/users/attacker-unique-path",
                    "status": "200",
                    "tenant_id": "attacker-tenant",
                    "error_code": "",
                },
            )
        )

        line = buffer.getvalue().strip()
        parsed = json.loads(line)
        self.assertEqual(
            parsed["_aws"]["CloudWatchMetrics"][0]["Dimensions"],
            [["service", "method", "route", "status_class", "error_code"]],
        )
        self.assertEqual(parsed["route"], "/users/{id}")
        self.assertEqual(parsed["status_class"], "2xx")
        self.assertEqual(parsed["RequestCount"], 1)

        # The attacker-selected path and unverified tenant hint must not reach the
        # metric envelope as values or dimensions.
        self.assertNotIn("attacker-unique-path", line)
        self.assertNotIn("attacker-tenant", line)

    def test_unmatched_route_is_not_a_per_path_dimension(self) -> None:
        buffer = io.StringIO()
        sink = self._sink(buffer)
        sink.record_metric(
            MetricRecord(
                name="apptheory.request",
                value=1,
                duration_ms=1,
                tags={
                    "method": "GET",
                    "path": "/random/xyz",
                    "status": "404",
                    "error_code": "app.not_found",
                    "tenant_id": "attacker",
                },
            )
        )

        line = buffer.getvalue().strip()
        parsed = json.loads(line)
        self.assertEqual(parsed["route"], "unmatched")
        self.assertEqual(parsed["status_class"], "4xx")
        self.assertNotIn("xyz", line)
        self.assertNotIn("attacker", line)


if __name__ == "__main__":
    unittest.main()


class EMFRefusalMetricTests(unittest.TestCase):
    def test_refusal_metric_dimensions_are_bounded_to_operation_and_reason(self) -> None:
        buffer = io.StringIO()
        sink = create_emf_metric_sink(
            writer=buffer,
            clock=lambda: dt.datetime(1970, 1, 1, tzinfo=dt.UTC),
        )

        sink.record_metric(
            MetricRecord(
                name="apptheory.refusal",
                value=1,
                duration_ms=0,
                tags={"operation": "event_state_consume", "reason": "stale_seq"},
            )
        )

        line = buffer.getvalue().strip()
        self.assertEqual(
            line,
            '{"_aws":{"Timestamp":0,"CloudWatchMetrics":[{"Namespace":"AppTheory",'
            '"Dimensions":[["service","operation","reason"]],'
            '"Metrics":[{"Name":"RefusalCount","Unit":"Count"}]}]},'
            '"service":"apptheory","operation":"event_state_consume",'
            '"reason":"stale_seq","RefusalCount":1}',
        )

    def test_refusal_labels_are_bounded_even_for_a_direct_sink_caller(self) -> None:
        buffer = io.StringIO()
        sink = create_emf_metric_sink(writer=buffer)

        sink.record_metric(
            MetricRecord(
                name="apptheory.refusal",
                value=1,
                duration_ms=0,
                tags={
                    "operation": "events/produce/tenant-3f9a1c",
                    "reason": "type_outside_prefix:corp.orders/v2",
                },
            )
        )

        line = buffer.getvalue()
        self.assertNotIn("tenant-3f9a1c", line)
        self.assertNotIn("corp.orders", line)
        parsed = json.loads(line)
        self.assertEqual(parsed["operation"], "invalid")
        self.assertEqual(parsed["reason"], "invalid")

    def test_unknown_metric_names_are_dropped(self) -> None:
        buffer = io.StringIO()
        sink = create_emf_metric_sink(
            writer=buffer,
            clock=lambda: dt.datetime(1970, 1, 1, tzinfo=dt.UTC),
        )

        sink.record_metric(MetricRecord(name="apptheory.unknown", value=1, duration_ms=0, tags={}))
        sink.record_metric(
            MetricRecord(
                name="apptheory.refusal",
                value=1,
                duration_ms=0,
                tags={"operation": "event_state_produce", "reason": "namespace_unknown"},
            )
        )
        sink.record_metric(
            MetricRecord(
                name="apptheory.request",
                value=1,
                duration_ms=0,
                tags={"method": "GET", "route": "/x", "status": "200"},
            )
        )

        lines = [line for line in buffer.getvalue().splitlines() if line]
        self.assertEqual(len(lines), 2)
        self.assertIn('"RefusalCount":1', lines[0])
        self.assertIn('"RequestCount":1', lines[1])
