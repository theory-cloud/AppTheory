from __future__ import annotations

import hashlib
import json as jsonlib
import os
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[4]
sys.path.insert(0, str(ROOT / "py" / "src"))
# The handler lives in the tree the deployment package stages, which holds only the modules
# that ship; this test lives outside it so the allow-list never has to name a test module.
sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "handlers" / "py"))

os.environ["APPTHEORY_TIER"] = "p0"
os.environ["APPTHEORY_DEMO_NAME"] = "demo"
os.environ["APPTHEORY_LANG"] = "py"
os.environ["APPTHEORY_DEMO_QUEUE_NAME"] = "queue1"
os.environ["APPTHEORY_DEMO_SCHEDULE_RULE_NAME"] = "schedule1"
os.environ["APPTHEORY_DEMO_EVENT_SOURCE"] = "apptheory.example"
os.environ["APPTHEORY_DEMO_EVENT_DETAIL_TYPE"] = "example.item.changed"
os.environ["APPTHEORY_DEMO_TABLE_NAME"] = "tbl"
os.environ["APPTHEORY_DEMO_SNS_NAME"] = "apptheory-multilang-py-events"

import handler as handler_module  # noqa: E402

from apptheory import (  # noqa: E402
    Request,
    build_apigw_v2_request,
    build_dynamodb_stream_event,
    build_eventbridge_event,
    build_sqs_event,
    build_websocket_event,
    create_test_env,
)


def _json_body(response: dict) -> dict:
    body = response.get("body") or b""
    if isinstance(body, (bytes, bytearray)):
        body = body.decode()
    return jsonlib.loads(body)


def main() -> None:
    env = create_test_env()
    app = handler_module.build_app()

    root = handler_module.handler(build_apigw_v2_request("GET", "/"), None)
    assert root["statusCode"] == 200
    root_body = _json_body(root)
    assert root_body["ok"] is True
    assert root_body["lang"] == "py"
    assert root_body["name"] == "demo"
    assert root_body["tier"] == "p0"

    hello = handler_module.handler(
        build_apigw_v2_request("GET", "/hello/world"), None
    )
    assert hello["statusCode"] == 200
    assert _json_body(hello)["message"] == "hello world"

    stream = env.invoke_streaming(app, Request(method="GET", path="/sse"))
    assert stream.status == 200
    assert stream.headers["content-type"] == ["text/event-stream"]
    assert b'"lang": "py"' in stream.body or b'"lang":"py"' in stream.body

    connect = env.invoke_websocket(
        app, build_websocket_event(route_key="$connect", connection_id="conn-1")
    )
    assert connect["statusCode"] == 200
    assert _json_body(connect)["route_key"] == "$connect"

    disconnect = env.invoke_websocket(
        app, build_websocket_event(route_key="$disconnect", connection_id="conn-1")
    )
    assert disconnect["statusCode"] == 200
    assert _json_body(disconnect)["route_key"] == "$disconnect"

    sqs = env.invoke_sqs(
        app,
        build_sqs_event(
            "arn:aws:sqs:us-east-1:123:queue1", [{"messageId": "msg-1"}]
        ),
    )
    assert sqs["batchItemFailures"] == []

    rule = env.invoke_eventbridge(
        app,
        build_eventbridge_event(
            id="evt-rule",
            source="apptheory.example",
            detail_type="example.item.changed",
            detail={"correlation_id": "corr-rule"},
        ),
    )
    assert rule["kind"] == "rule"
    assert rule["correlation_id"] == "corr-rule"

    schedule = env.invoke_eventbridge(
        app,
        build_eventbridge_event(
            resources=["arn:aws:events:us-east-1:123:rule/schedule1"],
            detail={"run_id": "run-1"},
        ),
    )
    assert schedule["kind"] == "schedule"
    assert schedule["run_id"] == "run-1"

    ddb = env.invoke_dynamodb_stream(
        app,
        build_dynamodb_stream_event(
            "arn:aws:dynamodb:us-east-1:123:table/tbl/stream/2020",
            [{"eventID": "rec-1"}],
        ),
    )
    assert ddb["batchItemFailures"] == []

    # Residual row 38: the public demo route that exposes the last notification
    # must expose a redacted receipt, not the notification. The handler still
    # handles the notification — it verifies the documented record shape and
    # reports `shapeOk` — but the payload, the subject and the unsubscribe token
    # never leave it, and the receipt carries a digest of each instead.
    message = jsonlib.dumps({"eventType": "language-sns", "lang": "py", "n": 1})
    subject = "py sns parity"
    attribute = "language-sns"
    topic_arn = "arn:aws:sns:us-east-1:123:apptheory-multilang-py-events"
    subscription_arn = topic_arn + ":sub-1"
    # The documented Lambda SNS record, written out in full: the delivery shape is
    # what the handler verifies, so the event carries every field it reads.
    sns_out = env.invoke_sns(
        app,
        {
            "Records": [
                {
                    "EventSource": "aws:sns",
                    "EventVersion": "1.0",
                    "EventSubscriptionArn": subscription_arn,
                    "Sns": {
                        "Type": "Notification",
                        "MessageId": "msg-1",
                        "TopicArn": topic_arn,
                        "Subject": subject,
                        "Message": message,
                        "Timestamp": "2026-12-08T00:00:00Z",
                        "SignatureVersion": "1",
                        "UnsubscribeUrl": (
                            "https://sns.us-east-1.amazonaws.com/?Action=Unsubscribe"
                            "&SubscriptionArn=" + subscription_arn
                        ),
                        "MessageAttributes": {
                            "eventType": {"Type": "String", "Value": attribute}
                        },
                    },
                }
            ]
        },
    )
    receipt = sns_out[0] if isinstance(sns_out, list) else sns_out
    assert isinstance(receipt, dict), f"unexpected sns receipt: {receipt!r}"

    def sha(value):
        return hashlib.sha256(value.encode("utf-8")).hexdigest()

    expected_keys = {
        "eventSource",
        "eventSubscriptionArn",
        "eventVersion",
        "lang",
        "messageAttributes",
        "messageBytes",
        "messageSha256",
        "messageId",
        "redacted",
        "shapeOk",
        "signatureVersion",
        "subjectBytes",
        "subjectSha256",
        "timestamp",
        "topicArn",
        "type",
    }
    assert set(receipt) == expected_keys, f"unexpected receipt keys: {sorted(receipt)}"

    # The notification was handled: the documented shape was verified.
    assert receipt["shapeOk"] is True, f"the handler must still verify the record: {receipt}"
    assert receipt["type"] == "Notification"
    assert receipt["messageId"] == "msg-1"
    assert receipt["eventSource"] == "aws:sns"
    assert receipt["eventVersion"] == "1.0"

    # The content is withheld, and its digest proves which bytes arrived.
    assert receipt["messageSha256"] == sha(message)
    assert receipt["messageBytes"] == len(message.encode("utf-8"))
    assert receipt["subjectSha256"] == sha(subject)
    assert receipt["subjectBytes"] == len(subject.encode("utf-8"))
    assert receipt["messageAttributes"] == {
        "eventType": {"Type": "String", "valueSha256": sha(attribute), "valueBytes": len(attribute)}
    }
    rendered = jsonlib.dumps(receipt)
    # The subscription ARN is metadata the receipt keeps; the unsubscribe URL's
    # query (and the token in it) is content the receipt must not carry.
    for secret in (message, subject, attribute, "SubscriptionArn=", "Action=Unsubscribe"):
        assert secret not in rendered, f"the receipt must not carry {secret!r}: {rendered}"
    assert sorted(receipt["redacted"]) == [
        "message",
        "messageAttributes.*.Value",
        "subject",
        "unsubscribeUrl",
    ]

    # The route the demo exposes reads the same receipt. It is served by the app
    # the record reached, so the assertion is about one app's state, not two.
    route = env.invoke_lambda(app, build_apigw_v2_request("GET", "/sns-record"))
    assert route["statusCode"] == 200
    assert _json_body(route)["record"] == receipt

    print("examples/cdk/multilang/tests/handler_test.py: PASS")


if __name__ == "__main__":
    main()
