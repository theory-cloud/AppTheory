import datetime
import hashlib
import json as jsonlib
import os

from apptheory import (
    SSEEvent,
    create_app,
    event_bridge_pattern,
    event_bridge_rule,
    json,
    normalize_dynamodb_stream_record,
    normalize_eventbridge_scheduled_workload,
    normalize_eventbridge_workload_envelope,
    sse,
)


def build_app():
    tier = os.getenv("APPTHEORY_TIER", "p2")
    name = os.getenv("APPTHEORY_DEMO_NAME", "apptheory-multilang")
    lang = os.getenv("APPTHEORY_LANG", "py")
    queue_name = os.getenv("APPTHEORY_DEMO_QUEUE_NAME", "")
    schedule_rule_name = os.getenv("APPTHEORY_DEMO_SCHEDULE_RULE_NAME") or os.getenv(
        "APPTHEORY_DEMO_RULE_NAME", ""
    )
    event_source = os.getenv("APPTHEORY_DEMO_EVENT_SOURCE", "apptheory.example")
    event_detail_type = os.getenv(
        "APPTHEORY_DEMO_EVENT_DETAIL_TYPE", "example.item.changed"
    )
    table_name = os.getenv("APPTHEORY_DEMO_TABLE_NAME", "")

    app = create_app(tier=tier)

    def root(ctx):
        return json(
            200,
            {
                "ok": True,
                "lang": lang,
                "name": name,
                "tier": tier,
                "request_id": ctx.request_id,
                "tenant_id": ctx.tenant_id,
            },
        )

    app.get("/", root)

    app.sqs(queue_name, lambda _ctx, _msg: None)

    eventbridge_records = []

    def record_eventbridge_event(kind, event):
        return {
            "kind": kind,
            "id": event.get("id", ""),
            "source": event.get("source", ""),
            "detailType": event.get("detail-type", ""),
            "resources": event.get("resources", []),
            "detail": event.get("detail", {}),
            "time": event.get("time", ""),
            "region": event.get("region", ""),
            "account": event.get("account", ""),
        }

    def append_eventbridge_record(entry):
        eventbridge_records.append(entry)
        del eventbridge_records[:-50]

    def eventbridge_rule_handler(ctx, event):
        envelope = normalize_eventbridge_workload_envelope(ctx, event)
        append_eventbridge_record(record_eventbridge_event("rule", event))
        return {
            "ok": True,
            "trigger": "eventbridge",
            "kind": "rule",
            "lang": lang,
            "correlation_id": envelope["correlation_id"],
            "source": envelope["source"],
            "detail_type": envelope["detail_type"],
        }

    def eventbridge_schedule_handler(ctx, event):
        summary = normalize_eventbridge_scheduled_workload(ctx, event)
        append_eventbridge_record(record_eventbridge_event("schedule", event))
        return {
            "ok": True,
            "trigger": "eventbridge",
            "kind": "schedule",
            "lang": lang,
            "correlation_id": summary["correlation_id"],
            "run_id": summary["run_id"],
            "scheduled_time": summary["scheduled_time"],
        }

    stream_records = []

    def dynamodb_handler(_ctx, record):
        summary = normalize_dynamodb_stream_record(record)
        if not summary["event_id"]:
            raise RuntimeError("missing dynamodb event id")
        change = record.get("dynamodb") or {}
        entry = {
            "eventID": record.get("eventID", ""),
            "eventName": record.get("eventName", ""),
            "eventSource": record.get("eventSource", ""),
            "eventSourceARN": record.get("eventSourceARN", ""),
            "awsRegion": record.get("awsRegion", ""),
            "keys": change.get("Keys") or {},
            "newImage": change.get("NewImage") or {},
            "sequenceNumber": change.get("SequenceNumber", ""),
        }
        identity = record.get("userIdentity")
        if identity:
            entry["userIdentity"] = {
                "type": identity.get("type", ""),
                "principalId": identity.get("principalId", ""),
            }
        stream_records.append(entry)
        del stream_records[:-50]

    def stream_records_handler(_ctx):
        return json(200, {"records": list(stream_records)})

    def eventbridge_records_handler(_ctx):
        return json(200, {"records": list(eventbridge_records)})

    def event_time_handler(ctx):
        # The harness supplies an instant as whole seconds and nanoseconds so
        # the real SDK carries the Time and the rule delivers it back. The
        # pinned Lambda image's botocore 1.42.97 sends a timestamp as whole
        # epoch seconds; botocore 1.43.124 on a developer host sends the
        # fraction. boto3 is imported lazily: the Lambda Python image provides
        # it, and a host-side handler test imports this module without it.
        import boto3  # noqa: PLC0415

        seconds = int(ctx.param("seconds"))
        nanos = int(ctx.param("nanos"))
        instant = datetime.datetime.fromtimestamp(
            seconds + nanos / 1_000_000_000, tz=datetime.timezone.utc
        )
        output = boto3.client("events").put_events(
            Entries=[
                {
                    "Source": event_source,
                    "DetailType": event_detail_type,
                    "Detail": jsonlib.dumps({"item": f"{lang}-sdk-time"}),
                    "Time": instant,
                }
            ]
        )
        entry = (output.get("Entries") or [{}])[0]
        return json(
            200,
            {
                "event_id": entry.get("EventId", ""),
                "failed": output.get("FailedEntryCount", 0),
                "time": instant.isoformat(),
            },
        )

    app.event_bridge(
        event_bridge_pattern(event_source, event_detail_type), eventbridge_rule_handler
    )
    app.event_bridge(
        event_bridge_rule(schedule_rule_name), eventbridge_schedule_handler
    )
    app.dynamodb(table_name, dynamodb_handler)
    app.get("/stream-records", stream_records_handler)
    app.get("/eventbridge-records", eventbridge_records_handler)
    # examples-lint: allow unauthenticated-route the row publishes one EventBridge event through the handler; the demo exposes no caller data, and the row drives it over loopback
    app.post("/event-time/{seconds}/{nanos}", event_time_handler)

    sns_topic_name = os.getenv("APPTHEORY_DEMO_SNS_NAME", "")
    sns_state = {"record": None}

    # The notification content this demo never republishes. Residual row 38: the
    # public route that exposes the last notification exposed the whole record —
    # the payload, its attributes' values, the subject and the unsubscribe token
    # — on an unauthenticated GET.
    sns_redacted_fields = ["message", "messageAttributes.*.Value", "subject", "unsubscribeUrl"]

    def digest_bytes(value):
        """The byte length and the SHA-256 of a notification string.

        A digest is what lets a caller prove which bytes arrived without the demo
        handing them the bytes.
        """
        raw = value.encode("utf-8") if isinstance(value, str) else b""
        return len(raw), hashlib.sha256(raw).hexdigest()

    def sns_receipt(record):
        """Verify the documented Lambda SNS record and project it into a receipt.

        The handler still handles the notification — that is what `shapeOk`
        reports — but the receipt carries the metadata a caller can safely read
        plus a digest of each piece of content, never the content.
        """
        sns = record.get("Sns") or {}
        attributes = {}
        for name, raw in (sns.get("MessageAttributes") or {}).items():
            attribute = raw if isinstance(raw, dict) else {}
            value_bytes, value_digest = digest_bytes(attribute.get("Value", ""))
            attributes[name] = {
                "Type": attribute.get("Type", ""),
                "valueBytes": value_bytes,
                "valueSha256": value_digest,
            }
        message_bytes, message_digest = digest_bytes(sns.get("Message", ""))
        subject_bytes, subject_digest = digest_bytes(sns.get("Subject", ""))
        entry = {
            "lang": lang,
            "eventSource": record.get("EventSource", ""),
            "eventVersion": record.get("EventVersion", ""),
            "eventSubscriptionArn": record.get("EventSubscriptionArn", ""),
            "type": sns.get("Type", ""),
            "messageId": sns.get("MessageId", ""),
            "topicArn": sns.get("TopicArn", ""),
            "timestamp": sns.get("Timestamp", ""),
            "signatureVersion": sns.get("SignatureVersion", ""),
            "messageBytes": message_bytes,
            "messageSha256": message_digest,
            "subjectBytes": subject_bytes,
            "subjectSha256": subject_digest,
            "messageAttributes": attributes,
            "redacted": list(sns_redacted_fields),
        }
        entry["shapeOk"] = (
            entry["type"] == "Notification"
            and bool(entry["messageId"])
            and bool(entry["topicArn"])
            and bool(entry["timestamp"])
            and bool(entry["signatureVersion"])
            and bool(sns.get("UnsubscribeUrl", ""))
        )
        return entry

    def sns_handler(_ctx, record):
        sns_state["record"] = sns_receipt(record)
        return sns_state["record"]

    def sns_record(_ctx):
        return json(200, {"record": sns_state["record"]})

    app.sns(sns_topic_name, sns_handler)
    app.get("/sns-record", sns_record)

    def hello(ctx):
        return json(
            200,
            {
                "message": f"hello {ctx.param('name')}",
                "lang": lang,
                "name": name,
                "tier": tier,
                "request_id": ctx.request_id,
                "tenant_id": ctx.tenant_id,
            },
        )

    app.get("/hello/{name}", hello)

    def sse_demo(_ctx):
        return sse(
            200,
            [
                SSEEvent(
                    id="1",
                    event="message",
                    data={"ok": True, "lang": lang, "name": name},
                )
            ],
        )

    app.get("/sse", sse_demo)

    def ws_connect(ctx):
        ws = ctx.as_websocket()
        return json(
            200,
            {
                "ok": True,
                "lang": lang,
                "name": name,
                "route_key": ws.route_key if ws else "",
                "connection_id": ws.connection_id if ws else "",
                "request_id": ws.request_id if ws else ctx.request_id,
            },
        )

    ws_disconnects = []

    def ws_disconnect(ctx):
        ws = ctx.as_websocket()
        ws_disconnects.append(
            {
                "connection_id": ws.connection_id if ws else "",
                "route_key": ws.route_key if ws else "",
            }
        )
        return json(
            200,
            {
                "ok": True,
                "lang": lang,
                "name": name,
                "route_key": ws.route_key if ws else "",
                "connection_id": ws.connection_id if ws else "",
                "request_id": ws.request_id if ws else ctx.request_id,
            },
        )

    def ws_disconnects_view(ctx):  # noqa: ARG001
        return json(200, {"events": list(ws_disconnects)})

    def ws_chat(ctx):
        ws = ctx.as_websocket()
        message = {}
        if ctx.request.body:
            try:
                message = jsonlib.loads(ctx.request.body.decode("utf-8"))
            except ValueError:
                message = {}
        return json(
            200,
            {
                "ok": True,
                "lang": lang,
                "name": name,
                "route_key": ws.route_key if ws else "",
                "connection_id": ws.connection_id if ws else "",
                "echo": str(message.get("message", "")),
            },
        )

    def ws_default(ctx):
        ws = ctx.as_websocket()
        command = {}
        if ctx.request.body:
            try:
                command = jsonlib.loads(ctx.request.body.decode("utf-8"))
            except ValueError:
                command = {}
        response = {
            "ok": True,
            "lang": lang,
            "name": name,
            "route_key": ws.route_key if ws else "",
            "connection_id": ws.connection_id if ws else "",
            "management_endpoint": ws.management_endpoint if ws else "",
            "request_id": ws.request_id if ws else ctx.request_id,
        }
        if command.get("cmd") == "get" and ws:
            # boto3 is imported lazily: the Lambda Python image provides it, and
            # a host-side handler test imports this module without it. boto3
            # resolves the endpoint from the request context, so a handler that
            # never reads the environment still reaches the local @connections
            # API.
            import boto3  # noqa: PLC0415

            client = boto3.client("apigatewaymanagementapi", endpoint_url=ws.management_endpoint)
            connection = client.get_connection(ConnectionId=ws.connection_id)
            response["connection"] = {
                "connected_at": int(connection.get("ConnectedAt").timestamp() * 1000),
                "last_active_at": int(connection.get("LastActiveAt").timestamp() * 1000),
            }
            return json(200, response)
        if ws:
            ws.send_json_message({"ok": True, "lang": lang, "name": name})
        return json(200, response)

    app.websocket("$connect", ws_connect)
    app.websocket("$disconnect", ws_disconnect)
    app.get("/ws-disconnects", ws_disconnects_view)
    app.websocket("chat", ws_chat)
    app.websocket("$default", ws_default)

    return app


_APP = build_app()


def handler(event, context):  # noqa: ARG001
    return _APP.handle_lambda(event, ctx=context)
