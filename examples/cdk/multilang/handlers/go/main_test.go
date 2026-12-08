package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/aws/aws-lambda-go/events"

	apptheory "github.com/theory-cloud/apptheory/v7/runtime"
	"github.com/theory-cloud/apptheory/v7/testkit"
)

func TestBuildApp_Routes(t *testing.T) {
	t.Setenv("APPTHEORY_TIER", "p0")
	t.Setenv("APPTHEORY_DEMO_NAME", "demo")
	t.Setenv("APPTHEORY_LANG", "go")

	app := buildApp()
	if app == nil {
		t.Fatal("expected app")
	}

	resp := app.Serve(context.Background(), apptheory.Request{Method: "GET", Path: "/"})
	if resp.Status != 200 {
		t.Fatalf("expected status 200, got %d", resp.Status)
	}
	var body map[string]any
	if err := json.Unmarshal(resp.Body, &body); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if body["ok"] != true || body["lang"] != "go" || body["name"] != "demo" || body["tier"] != "p0" {
		t.Fatalf("unexpected body: %v", body)
	}

	resp = app.Serve(context.Background(), apptheory.Request{Method: "GET", Path: "/hello/world"})
	if resp.Status != 200 {
		t.Fatalf("expected status 200, got %d", resp.Status)
	}
	body = map[string]any{}
	if err := json.Unmarshal(resp.Body, &body); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if body["message"] != "hello world" {
		t.Fatalf("unexpected message: %v", body["message"])
	}
}

func TestBuildApp_StreamWebSocketAndEvents(t *testing.T) {
	t.Setenv("APPTHEORY_TIER", "p0")
	t.Setenv("APPTHEORY_DEMO_NAME", "demo")
	t.Setenv("APPTHEORY_LANG", "go")
	t.Setenv("APPTHEORY_DEMO_QUEUE_NAME", "queue1")
	t.Setenv("APPTHEORY_DEMO_SCHEDULE_RULE_NAME", "schedule1")
	t.Setenv("APPTHEORY_DEMO_EVENT_SOURCE", "apptheory.example")
	t.Setenv("APPTHEORY_DEMO_EVENT_DETAIL_TYPE", "example.item.changed")
	t.Setenv("APPTHEORY_DEMO_TABLE_NAME", "tbl")

	app := buildApp()
	if app == nil {
		t.Fatal("expected app")
	}

	env := testkit.New()

	stream := env.InvokeStreaming(context.Background(), app, apptheory.Request{Method: "GET", Path: "/sse"})
	if stream.Status != 200 {
		t.Fatalf("expected status 200, got %d", stream.Status)
	}
	if got := stream.Headers["content-type"]; len(got) != 1 || got[0] != "text/event-stream" {
		t.Fatalf("unexpected content-type: %#v", stream.Headers)
	}
	if stream.StreamErrorCode != "" {
		t.Fatalf("unexpected stream error: %q", stream.StreamErrorCode)
	}
	if !strings.Contains(string(stream.Body), `"seq":1`) {
		t.Fatalf("unexpected SSE body: %s", string(stream.Body))
	}

	connect := env.InvokeWebSocket(context.Background(), app, testkit.WebSocketEvent(testkit.WebSocketEventOptions{
		RouteKey:     "$connect",
		ConnectionID: "conn-1",
	}))
	if connect.StatusCode != 200 {
		t.Fatalf("expected connect status 200, got %d", connect.StatusCode)
	}

	disconnect := env.InvokeWebSocket(context.Background(), app, testkit.WebSocketEvent(testkit.WebSocketEventOptions{
		RouteKey:     "$disconnect",
		ConnectionID: "conn-1",
	}))
	if disconnect.StatusCode != 200 {
		t.Fatalf("expected disconnect status 200, got %d", disconnect.StatusCode)
	}

	sqs := env.InvokeSQS(context.Background(), app, testkit.SQSEvent(testkit.SQSEventOptions{
		QueueARN: "arn:aws:sqs:us-east-1:123:queue1",
		Records:  []testkit.SQSMessageOptions{{MessageID: "msg-1"}},
	}))
	if len(sqs.BatchItemFailures) != 0 {
		t.Fatalf("unexpected sqs failures: %#v", sqs.BatchItemFailures)
	}

	ruleOut, err := env.InvokeEventBridge(context.Background(), app, testkit.EventBridgeEvent(testkit.EventBridgeEventOptions{
		ID:         "evt-rule",
		Source:     "apptheory.example",
		DetailType: "example.item.changed",
		Detail:     map[string]any{"correlation_id": "corr-rule"},
	}))
	if err != nil {
		t.Fatalf("InvokeEventBridge rule: %v", err)
	}
	got, ok := ruleOut.(map[string]any)
	if !ok || got["kind"] != "rule" || got["correlation_id"] != "corr-rule" {
		t.Fatalf("unexpected eventbridge rule output: %#v", ruleOut)
	}

	scheduleOut, err := env.InvokeEventBridge(context.Background(), app, testkit.EventBridgeEvent(testkit.EventBridgeEventOptions{
		Resources:  []string{"arn:aws:events:us-east-1:123:rule/schedule1"},
		DetailType: "Scheduled Event",
		Detail:     map[string]any{"run_id": "run-1"},
	}))
	if err != nil {
		t.Fatalf("InvokeEventBridge schedule: %v", err)
	}
	got, ok = scheduleOut.(map[string]any)
	if !ok || got["kind"] != "schedule" || got["run_id"] != "run-1" {
		t.Fatalf("unexpected eventbridge schedule output: %#v", scheduleOut)
	}

	ddb := env.InvokeDynamoDBStream(context.Background(), app, testkit.DynamoDBStreamEvent(testkit.DynamoDBStreamEventOptions{
		StreamARN: "arn:aws:dynamodb:us-east-1:123:table/tbl/stream/2020",
		Records:   []testkit.DynamoDBStreamRecordOptions{{EventID: "rec-1"}},
	}))
	if len(ddb.BatchItemFailures) != 0 {
		t.Fatalf("unexpected dynamodb failures: %#v", ddb.BatchItemFailures)
	}
}

// TestBuildApp_SNSReceiptRedactsTheNotification holds residual row 38: the public
// demo route that exposes the last notification must expose a redacted receipt,
// not the notification. The handler still handles it — it verifies the documented
// record shape and reports `shapeOk` — but the payload, the subject and the
// unsubscribe token never leave it, and the receipt carries a digest of each
// instead.
func TestBuildApp_SNSReceiptRedactsTheNotification(t *testing.T) {
	t.Setenv("APPTHEORY_TIER", "p0")
	t.Setenv("APPTHEORY_DEMO_NAME", "demo")
	t.Setenv("APPTHEORY_LANG", "go")
	t.Setenv("APPTHEORY_DEMO_SNS_NAME", "apptheory-multilang-go-events")

	message := `{"eventType":"language-sns","lang":"go","n":1}`
	subject := "go sns parity"
	attribute := "language-sns"
	topicArn := "arn:aws:sns:us-east-1:123:apptheory-multilang-go-events"
	subscriptionArn := topicArn + ":sub-1"

	record := events.SNSEventRecord{
		EventSource:          "aws:sns",
		EventVersion:         "1.0",
		EventSubscriptionArn: subscriptionArn,
		SNS: events.SNSEntity{
			Type:             "Notification",
			MessageID:        "msg-1",
			TopicArn:         topicArn,
			Subject:          subject,
			Message:          message,
			Timestamp:        time.Date(2026, time.December, 8, 0, 0, 0, 0, time.UTC),
			SignatureVersion: "1",
			UnsubscribeURL:   "https://sns.us-east-1.amazonaws.com/?Action=Unsubscribe&SubscriptionArn=" + subscriptionArn,
			MessageAttributes: map[string]any{
				"eventType": map[string]any{"Type": "String", "Value": attribute},
			},
		},
	}

	app := buildApp()
	env := testkit.New()
	out, err := env.InvokeSNS(context.Background(), app, events.SNSEvent{Records: []events.SNSEventRecord{record}})
	if err != nil {
		t.Fatalf("InvokeSNS: %v", err)
	}
	if len(out) != 1 {
		t.Fatalf("expected one receipt, got %#v", out)
	}
	receipt, ok := out[0].(map[string]any)
	if !ok {
		t.Fatalf("unexpected receipt type: %#v", out[0])
	}

	want := []string{
		"eventSource", "eventSubscriptionArn", "eventVersion", "lang", "messageAttributes",
		"messageBytes", "messageId", "messageSha256", "redacted", "shapeOk",
		"signatureVersion", "subjectBytes", "subjectSha256", "timestamp", "topicArn", "type",
	}
	got := make([]string, 0, len(receipt))
	for key := range receipt {
		got = append(got, key)
	}
	sortStrings(got)
	if strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("unexpected receipt keys: %v", got)
	}

	// Handled: the documented shape was verified.
	if receipt["shapeOk"] != true {
		t.Fatalf("the handler must still verify the record: %#v", receipt)
	}
	if receipt["type"] != "Notification" || receipt["messageId"] != "msg-1" {
		t.Fatalf("unexpected receipt metadata: %#v", receipt)
	}

	// Withheld, with the digest that proves which bytes arrived.
	if receipt["messageSha256"] != sha256Hex(message) {
		t.Fatalf("unexpected message digest: %#v", receipt["messageSha256"])
	}
	if receipt["messageBytes"] != len([]byte(message)) {
		t.Fatalf("unexpected message length: %#v", receipt["messageBytes"])
	}
	if receipt["subjectSha256"] != sha256Hex(subject) || receipt["subjectBytes"] != len([]byte(subject)) {
		t.Fatalf("unexpected subject projection: %#v", receipt)
	}
	attributes, ok := receipt["messageAttributes"].(map[string]any)
	if !ok || len(attributes) != 1 {
		t.Fatalf("unexpected attribute projection: %#v", receipt["messageAttributes"])
	}
	eventType, ok := attributes["eventType"].(map[string]any)
	if !ok || eventType["Type"] != "String" ||
		eventType["valueSha256"] != sha256Hex(attribute) || eventType["valueBytes"] != len([]byte(attribute)) {
		t.Fatalf("unexpected eventType attribute: %#v", attributes["eventType"])
	}

	redactedRaw, ok := receipt["redacted"].([]string)
	if !ok {
		t.Fatalf("unexpected redacted list: %#v", receipt["redacted"])
	}
	redacted := append([]string(nil), redactedRaw...)
	sortStrings(redacted)
	if strings.Join(redacted, ",") != "message,messageAttributes.*.Value,subject,unsubscribeUrl" {
		t.Fatalf("unexpected redacted list: %v", redacted)
	}

	encoded, err := json.Marshal(receipt)
	if err != nil {
		t.Fatalf("marshal receipt: %v", err)
	}
	// The subscription ARN is metadata the receipt keeps; the unsubscribe URL's
	// query (and the token in it) is content the receipt must not carry.
	for _, secret := range []string{message, subject, attribute, "SubscriptionArn=", "Action=Unsubscribe"} {
		if strings.Contains(string(encoded), secret) {
			t.Fatalf("the receipt must not carry %q: %s", secret, string(encoded))
		}
	}

	// The route the demo exposes reads the same receipt.
	route := app.Serve(context.Background(), apptheory.Request{Method: "GET", Path: "/sns-record"})
	if route.Status != 200 {
		t.Fatalf("expected /sns-record status 200, got %d", route.Status)
	}
	var routeBody map[string]any
	if err := json.Unmarshal(route.Body, &routeBody); err != nil {
		t.Fatalf("unmarshal /sns-record: %v", err)
	}
	served, ok := routeBody["record"].(map[string]any)
	if !ok || served["messageSha256"] != receipt["messageSha256"] {
		t.Fatalf("the route must serve the receipt: %#v", routeBody["record"])
	}
}

func sha256Hex(value string) string {
	sum := sha256.Sum256([]byte(value))
	return hex.EncodeToString(sum[:])
}

func sortStrings(values []string) {
	for i := 1; i < len(values); i++ {
		for j := i; j > 0 && values[j] < values[j-1]; j-- {
			values[j], values[j-1] = values[j-1], values[j]
		}
	}
}
