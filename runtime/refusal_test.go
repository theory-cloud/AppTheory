package apptheory

import (
	"context"
	"testing"
)

func TestRecordRefusal_EmitsBoundedRefusalMetric(t *testing.T) {
	var metrics []MetricRecord

	app := New(WithObservability(ObservabilityHooks{
		Metric: func(r MetricRecord) {
			metrics = append(metrics, r)
		},
	}))

	app.RecordRefusal("event_state_consume", "stale_seq")

	if len(metrics) != 1 {
		t.Fatalf("expected exactly one metric record, got %d: %v", len(metrics), metrics)
	}
	got := metrics[0]
	if got.Name != RefusalMetricName {
		t.Fatalf("expected metric name %q, got %q", RefusalMetricName, got.Name)
	}
	if got.Value != 1 {
		t.Fatalf("expected refusal count 1, got %d", got.Value)
	}
	if got.DurationMS != 0 {
		t.Fatalf("expected no duration on a refusal record, got %d", got.DurationMS)
	}
	want := map[string]string{"operation": "event_state_consume", "reason": "stale_seq"}
	if len(got.Tags) != len(want) {
		t.Fatalf("expected exactly %d dimensions, got %v", len(want), got.Tags)
	}
	for key, value := range want {
		if got.Tags[key] != value {
			t.Fatalf("expected tag %q=%q, got %q (all tags: %v)", key, value, got.Tags[key], got.Tags)
		}
	}
}

// TestRecordRefusal_HasNoTenantOrIdentifierDimension pins the cardinality
// guarantee structurally: a refusal record carries operation and reason and
// nothing else, so no caller can smuggle a tenant, id, or path into a
// CloudWatch metric series through this recording path.
func TestRecordRefusal_HasNoTenantOrIdentifierDimension(t *testing.T) {
	var got *MetricRecord

	app := New(
		WithObservability(ObservabilityHooks{
			Metric: func(r MetricRecord) {
				copy := r
				got = &copy
			},
		}),
	)

	app.RecordRefusal("event_state_produce", "type_outside_prefix")

	if got == nil {
		t.Fatal("expected a refusal metric record")
	}
	for _, forbidden := range []string{"tenant_id", "tenant", "request_id", "event_id", "path", "id"} {
		if _, ok := got.Tags[forbidden]; ok {
			t.Fatalf("refusal metric must not dimension on %q: %v", forbidden, got.Tags)
		}
	}
}

func TestRecordRefusal_BoundsLabels(t *testing.T) {
	cases := []struct {
		name      string
		operation string
		reason    string
		wantOp    string
		wantWhy   string
	}{
		{
			name:      "trims and lowercases",
			operation: "  Event_State_Consume  ",
			reason:    "Stale_Seq",
			wantOp:    "event_state_consume",
			wantWhy:   "stale_seq",
		},
		{
			name:      "empty labels are specified, not empty dimensions",
			operation: "",
			reason:    "   ",
			wantOp:    "unspecified",
			wantWhy:   "unspecified",
		},
		{
			name: "request-derived values never reach a dimension verbatim",
			// These are the shapes a handler would produce by passing an
			// inbound path, header, or namespace value straight through.
			operation: "events/produce/tenant-3f9a1c",
			reason:    "type_outside_prefix:corp.orders/v2",
			wantOp:    "invalid",
			wantWhy:   "invalid",
		},
		{
			name:      "slashes and spaces never reach a dimension",
			operation: "events/produce",
			reason:    "type outside prefix",
			wantOp:    "invalid",
			wantWhy:   "invalid",
		},
		{
			// The framework guarantees the dimension *shape*: two labels, a
			// bounded alphabet, a bounded length, and no channel from inbound
			// request values to a dimension. It does not guess whether an
			// all-alphabet value is semantically low cardinality; that is what
			// the declared reason set on the alarm converges.
			name:      "an all-alphabet label is bounded by shape, not by guesswork",
			operation: "event_state_consume",
			reason:    "stale-seq-0001",
			wantOp:    "event_state_consume",
			wantWhy:   "stale-seq-0001",
		},
		{
			name:      "non-ascii labels are invalid",
			operation: "event_state_cönsume",
			reason:    "stale_seq",
			wantOp:    "invalid",
			wantWhy:   "stale_seq",
		},
		{
			name:      "overlong labels are invalid",
			operation: longRefusalLabel(refusalLabelMaxLength + 1),
			reason:    "stale_seq",
			wantOp:    "invalid",
			wantWhy:   "stale_seq",
		},
		{
			name:      "labels at the length bound are kept",
			operation: longRefusalLabel(refusalLabelMaxLength),
			reason:    "stale_seq",
			wantOp:    longRefusalLabel(refusalLabelMaxLength),
			wantWhy:   "stale_seq",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var got *MetricRecord
			app := New(WithObservability(ObservabilityHooks{
				Metric: func(r MetricRecord) {
					copy := r
					got = &copy
				},
			}))

			app.RecordRefusal(tc.operation, tc.reason)

			if got == nil {
				t.Fatal("expected a refusal metric record")
			}
			if got.Tags["operation"] != tc.wantOp {
				t.Fatalf("operation: expected %q, got %q", tc.wantOp, got.Tags["operation"])
			}
			if got.Tags["reason"] != tc.wantWhy {
				t.Fatalf("reason: expected %q, got %q", tc.wantWhy, got.Tags["reason"])
			}
		})
	}
}

func TestRecordRefusal_NoMetricHookIsNoOp(t *testing.T) {
	app := New()
	app.RecordRefusal("event_state_consume", "stale_seq")

	var nilApp *App
	nilApp.RecordRefusal("event_state_consume", "stale_seq")
}

// TestSecureApp_RecordRefusalReachesTheSecureHandler pins the facade seam: the
// refusal recorder is reachable from the closed-by-default surface, so a secure
// handler records a refusal and returns its contractual 409 without leaving
// SecureApp for the core app.
func TestSecureApp_RecordRefusalReachesTheSecureHandler(t *testing.T) {
	var metrics []MetricRecord

	app := NewSecure(SecureOptions{
		Tier: TierP2,
		Observability: ObservabilityHooks{
			Metric: func(r MetricRecord) {
				metrics = append(metrics, r)
			},
		},
	})
	app.Post("/event-state/consume", func(ctx *Context) (*Response, error) {
		app.RecordRefusal("event_state_consume", "stale_seq")
		return JSON(409, map[string]string{"error": "stale_sequence"})
	}, Public())

	resp := app.Serve(context.Background(), Request{Method: "POST", Path: "/event-state/consume"})
	if resp.Status != 409 {
		t.Fatalf("expected the refusal response status 409, got %d: %s", resp.Status, resp.Body)
	}

	var refusals []MetricRecord
	for _, record := range metrics {
		if record.Name == RefusalMetricName {
			refusals = append(refusals, record)
		}
	}
	if len(refusals) != 1 {
		t.Fatalf("expected exactly one refusal metric from the secure handler, got %d: %v", len(refusals), metrics)
	}
	got := refusals[0]
	want := map[string]string{"operation": "event_state_consume", "reason": "stale_seq"}
	for key, value := range want {
		if got.Tags[key] != value {
			t.Fatalf("expected tag %q=%q, got %q (all tags: %v)", key, value, got.Tags[key], got.Tags)
		}
	}
}

func longRefusalLabel(length int) string {
	out := make([]byte, 0, length)
	for len(out) < length {
		out = append(out, 'a')
	}
	return string(out)
}
