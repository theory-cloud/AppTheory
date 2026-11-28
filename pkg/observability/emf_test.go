package observability

import (
	"bytes"
	"errors"
	"io"
	"strings"
	"testing"
	"time"

	apptheory "github.com/theory-cloud/apptheory/v7/runtime"
)

func TestEMFMetricSink_EncodesRequestMetric(t *testing.T) {
	var buf bytes.Buffer
	sink := NewEMFMetricSink(
		WithEMFWriter(&buf),
		WithEMFClock(func() time.Time { return time.Unix(0, 25*int64(time.Millisecond)).UTC() }),
	)

	sink.RecordMetric(apptheory.MetricRecord{
		Name:       "apptheory.request",
		Value:      1,
		DurationMS: 25,
		Tags: map[string]string{
			"method":     "GET",
			"route":      "/duration",
			"path":       "/duration/unique-request-path",
			"status":     "200",
			"error_code": "",
			"tenant_id":  "tenant_dur",
		},
	})

	want := `{"_aws":{"Timestamp":25,"CloudWatchMetrics":[{"Namespace":"AppTheory","Dimensions":[["service","method","route","status_class","error_code"]],"Metrics":[{"Name":"RequestCount","Unit":"Count"},{"Name":"RequestDuration","Unit":"Milliseconds"},{"Name":"RequestErrors","Unit":"Count"}]}]},"service":"apptheory","method":"GET","route":"/duration","status_class":"2xx","error_code":"","RequestCount":1,"RequestDuration":25,"RequestErrors":0}`
	if got := strings.TrimSpace(buf.String()); got != want {
		t.Fatalf("EMF line mismatch:\nwant %s\n got %s", want, got)
	}
}

func TestEMFMetricSink_DimensionsAreBounded(t *testing.T) {
	sink := NewEMFMetricSink(WithEMFWriter(io.Discard))
	line, err := sink.EncodeMetric(apptheory.MetricRecord{
		Name:  "apptheory.request",
		Value: 1,
		Tags: map[string]string{
			"method":     "GET",
			"path":       "/random/attacker-unique-path",
			"status":     "404",
			"error_code": "app.not_found",
			"tenant_id":  "attacker-tenant",
		},
	})
	if err != nil {
		t.Fatalf("EncodeMetric returned error: %v", err)
	}
	got := string(line)
	// An unmatched, attacker-selected path and an unverified tenant hint must not
	// reach the metric envelope as values or dimensions.
	for _, forbidden := range []string{"attacker-unique-path", "attacker-tenant"} {
		if strings.Contains(got, forbidden) {
			t.Fatalf("EMF line leaked attacker-controlled %q: %s", forbidden, got)
		}
	}
	if !strings.Contains(got, `"route":"unmatched"`) {
		t.Fatalf("expected the unmatched route sentinel, got %s", got)
	}
	if !strings.Contains(got, `"status_class":"4xx"`) {
		t.Fatalf("expected a status class dimension, got %s", got)
	}
	if !strings.Contains(got, `["service","method","route","status_class","error_code"]`) {
		t.Fatalf("expected bounded dimensions, got %s", got)
	}
}

func TestHooksFromLoggerAndEMFMetricSink_PopulatesMetricHook(t *testing.T) {
	logger := NewTestLogger()
	var buf bytes.Buffer
	sink := NewEMFMetricSink(
		WithEMFWriter(&buf),
		WithEMFClock(func() time.Time { return time.Unix(0, 13*int64(time.Millisecond)).UTC() }),
	)
	hooks := HooksFromLoggerAndEMFMetricSink(logger, sink)
	if hooks.Log == nil || hooks.Metric == nil {
		t.Fatal("expected log and metric hooks")
	}

	hooks.Log(apptheory.LogRecord{Level: "info", Event: "request.completed", RequestID: "req", TenantID: "tenant", Method: "GET", Path: "/x", Status: 200, DurationMS: 13})
	hooks.Metric(apptheory.MetricRecord{Name: "apptheory.request", Value: 1, DurationMS: 13, Tags: map[string]string{"method": "GET", "path": "/x", "status": "500", "tenant_id": "tenant", "error_code": "app.internal"}})

	if len(logger.Entries()) != 1 {
		t.Fatalf("expected one structured log entry, got %d", len(logger.Entries()))
	}
	if !strings.Contains(buf.String(), `"RequestErrors":1`) || !strings.Contains(buf.String(), `"RequestDuration":13`) {
		t.Fatalf("expected EMF metric line to include error and duration metrics, got %q", buf.String())
	}
}

func TestEMFMetricSink_OptionsDefaultsAndEdgeCases(t *testing.T) {
	var buf bytes.Buffer
	sink := NewEMFMetricSink(
		WithEMFNamespace(" Custom/Namespace "),
		WithEMFService(" custom-service "),
		WithEMFWriter(&buf),
		WithEMFClock(func() time.Time { return time.Unix(0, 7*int64(time.Millisecond)).UTC() }),
	)

	line, err := sink.EncodeMetric(apptheory.MetricRecord{
		Name:       "apptheory.request",
		Value:      1,
		DurationMS: -5,
		Tags: map[string]string{
			"method": "POST",
			"path":   "/edge",
			"status": "404",
		},
	})
	if err != nil {
		t.Fatalf("EncodeMetric returned error: %v", err)
	}
	got := string(line)
	for _, want := range []string{
		`"Namespace":"Custom/Namespace"`,
		`"service":"custom-service"`,
		`"RequestDuration":0`,
		`"RequestErrors":1`,
	} {
		if !strings.Contains(got, want) {
			t.Fatalf("expected %q in %s", want, got)
		}
	}

	sink.RecordMetric(apptheory.MetricRecord{Name: "ignored.metric", Value: 1})
	if buf.Len() != 0 {
		t.Fatalf("expected non-request metric to be ignored, got %q", buf.String())
	}

	defaulted := NewEMFMetricSink(
		WithEMFNamespace(" "),
		WithEMFService(" "),
		WithEMFWriter(nil),
		WithEMFClock(nil),
	)
	defaultLine, err := defaulted.EncodeMetric(apptheory.MetricRecord{
		Name: "apptheory.request",
		Tags: map[string]string{"status": "200"},
	})
	if err != nil {
		t.Fatalf("EncodeMetric with defaulted options returned error: %v", err)
	}
	if got := string(defaultLine); !strings.Contains(got, `"Namespace":"AppTheory"`) || !strings.Contains(got, `"service":"apptheory"`) {
		t.Fatalf("expected default namespace/service in %s", got)
	}

	var nilSink *EMFMetricSink
	nilSink.RecordMetric(apptheory.MetricRecord{Name: "apptheory.request"})
	nilLine, err := nilSink.EncodeMetric(apptheory.MetricRecord{Name: "apptheory.request"})
	if err != nil {
		t.Fatalf("EncodeMetric on nil sink returned error: %v", err)
	}
	if got := string(nilLine); !strings.Contains(got, `"Namespace":"AppTheory"`) {
		t.Fatalf("expected nil sink to use defaults in %s", got)
	}

	WithEMFNamespace("noop")(nil)
	WithEMFService("noop")(nil)
	WithEMFWriter(&buf)(nil)
	WithEMFClock(time.Now)(nil)

	errSink := NewEMFMetricSink(WithEMFWriter(errorWriter{}))
	errSink.RecordMetric(apptheory.MetricRecord{Name: "apptheory.request", Value: 1, Tags: map[string]string{"status": "200"}})
}

type errorWriter struct{}

func (errorWriter) Write([]byte) (int, error) {
	return 0, errors.New("write failed")
}

func TestEMFMetricSink_EncodesRefusalMetric(t *testing.T) {
	var buf bytes.Buffer
	sink := NewEMFMetricSink(
		WithEMFWriter(&buf),
		WithEMFClock(func() time.Time { return time.Unix(0, 0).UTC() }),
	)

	sink.RecordMetric(apptheory.MetricRecord{
		Name:  apptheory.RefusalMetricName,
		Value: 1,
		Tags: map[string]string{
			"operation": "event_state_consume",
			"reason":    "stale_seq",
		},
	})

	want := `{"_aws":{"Timestamp":0,"CloudWatchMetrics":[{"Namespace":"AppTheory","Dimensions":[["service","operation","reason"]],"Metrics":[{"Name":"RefusalCount","Unit":"Count"}]}]},"service":"apptheory","operation":"event_state_consume","reason":"stale_seq","RefusalCount":1}`
	if got := strings.TrimSpace(buf.String()); got != want {
		t.Fatalf("EMF refusal line mismatch:\nwant %s\n got %s", want, got)
	}
}

// TestEMFMetricSink_RefusalDimensionsAreBounded pins the sink-level guarantee: a
// caller that reaches the sink directly cannot mint a refusal series from a
// per-tenant, per-id, or per-path label, because the sink re-derives both
// dimension values instead of trusting the tags it is handed.
func TestEMFMetricSink_RefusalDimensionsAreBounded(t *testing.T) {
	sink := NewEMFMetricSink(WithEMFWriter(io.Discard))
	line, err := sink.EncodeRefusalMetric(apptheory.MetricRecord{
		Name:  apptheory.RefusalMetricName,
		Value: 1,
		Tags: map[string]string{
			"operation": "events/produce/tenant-3f9a1c",
			"reason":    "type_outside_prefix:corp.orders/v2",
		},
	})
	if err != nil {
		t.Fatalf("EncodeRefusalMetric returned error: %v", err)
	}
	got := string(line)
	for _, forbidden := range []string{"tenant-3f9a1c", "corp.orders"} {
		if strings.Contains(got, forbidden) {
			t.Fatalf("refusal envelope must not carry %q: %s", forbidden, got)
		}
	}
	if !strings.Contains(got, `"operation":"invalid"`) || !strings.Contains(got, `"reason":"invalid"`) {
		t.Fatalf("expected both labels bounded to the invalid sentinel: %s", got)
	}
}

// TestEMFMetricSink_DropsUnknownMetricNames keeps the AppTheory dimension tuples
// owned by the framework: a name the sink does not encode mints no series.
func TestEMFMetricSink_DropsUnknownMetricNames(t *testing.T) {
	var buf bytes.Buffer
	sink := NewEMFMetricSink(WithEMFWriter(&buf), WithEMFClock(func() time.Time { return time.Unix(0, 0).UTC() }))

	sink.RecordMetric(apptheory.MetricRecord{Name: "apptheory.unknown", Value: 1})
	sink.RecordMetric(apptheory.MetricRecord{Name: apptheory.RefusalMetricName, Value: 1, Tags: map[string]string{"operation": "event_state_produce", "reason": "namespace_unknown"}})
	sink.RecordMetric(apptheory.MetricRecord{Name: "apptheory.request", Value: 1, Tags: map[string]string{"method": "GET", "route": "/x", "status": "200"}})

	lines := strings.Split(strings.TrimSpace(buf.String()), "\n")
	if len(lines) != 2 {
		t.Fatalf("expected exactly the refusal and request lines, got %d: %q", len(lines), buf.String())
	}
	if !strings.Contains(lines[0], `"RefusalCount":1`) {
		t.Fatalf("expected the refusal line first, got %q", lines[0])
	}
	if !strings.Contains(lines[1], `"RequestCount":1`) {
		t.Fatalf("expected the request line second, got %q", lines[1])
	}
}
