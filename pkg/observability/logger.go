package observability

import (
	"context"
	"time"

	"github.com/theory-cloud/apptheory/v7/pkg/sanitization"
)

type SanitizerFunc func(key string, value any) any

type ErrorNotifier interface {
	Notify(ctx context.Context, entry LogEntry) error
}

// LogEntry represents a structured log entry.
//
// This type is intentionally small and stable so implementations can adapt it to their backend.
type LogEntry struct {
	Timestamp time.Time      `json:"timestamp"`
	Level     string         `json:"level"`
	Message   string         `json:"message"`
	Fields    map[string]any `json:"fields,omitempty"`

	RequestID string `json:"request_id,omitempty"`
	TenantID  string `json:"tenant_id,omitempty"`
	UserID    string `json:"user_id,omitempty"`
	TraceID   string `json:"trace_id,omitempty"`
	SpanID    string `json:"span_id,omitempty"`
}

// StructuredLogger is the primary Go logging surface used by Pay Theory migrations.
//
// It intentionally mirrors the Lift logger API shape (message + map fields) while allowing
// implementations to provide stronger guarantees (sanitization, health, lifecycle).
//
// Per-call error return via LogWithError is an additive method on the concrete
// *ProfileLogger rather than a member of this interface, so external
// implementations of StructuredLogger are never broken by it. Callers holding a
// StructuredLogger — including the scoped value returned by WithTenantID or
// WithRequestID, which carries a *ProfileLogger underneath — reach it by type
// assertion, either to *ProfileLogger or to an anonymous interface:
//
//	type callErrorLogger interface {
//		LogWithError(level, message string, fields ...map[string]any) error
//	}
//
//	err := logger.(callErrorLogger).LogWithError("info", "request failed")
type StructuredLogger interface {
	Debug(message string, fields ...map[string]any)
	Info(message string, fields ...map[string]any)
	Warn(message string, fields ...map[string]any)
	Error(message string, fields ...map[string]any)

	WithField(key string, value any) StructuredLogger
	WithFields(fields map[string]any) StructuredLogger

	WithRequestID(requestID string) StructuredLogger
	WithTenantID(tenantID string) StructuredLogger
	WithUserID(userID string) StructuredLogger
	WithTraceID(traceID string) StructuredLogger
	WithSpanID(spanID string) StructuredLogger

	Flush(ctx context.Context) error
	Close() error
	IsHealthy() bool
	GetStats() LoggerStats
}

// LoggerStats is the health and volume snapshot a logger reports through
// GetStats.
//
// Two counters are easy to confuse, so they mean different things on purpose:
//
//   - EntriesDropped is derived at GetStats as max(0, EntriesLogged minus the
//     number of entries currently retained in the 1,024-entry history ring); it
//     is not an independent eviction counter. When every write succeeds, a full
//     ring reports a growing EntriesDropped on each successful write and the
//     writer still received every line — so alerting on it for a healthy
//     service is a false alarm. Under failed-write interleaving it is not an
//     exact eviction count: a marshal or writer failure appends to the ring
//     before its write fails without incrementing EntriesLogged (encode
//     failures return before the ring and evict nothing), which can evict older
//     entries while EntriesDropped stays unchanged (clamped at 0). Never read
//     EntriesDropped as proof that no history was evicted during failures.
//   - ErrorCount counts failed writes — an encode/marshal error or a writer
//     error — once per failed attempt. It is monotonic and shared by a logger's
//     root and its scoped children, so two identical failures are two failures
//     even though LastError can only show the most recent text. Alert on this
//     counter, never on EntriesDropped.
type LoggerStats struct {
	LastFlush      time.Time     `json:"last_flush"`
	LastError      string        `json:"last_error,omitempty"`
	EntriesLogged  int64         `json:"entries_logged"`
	EntriesDropped int64         `json:"entries_dropped"`
	FlushCount     int64         `json:"flush_count"`
	ErrorCount     int64         `json:"error_count"`
	AverageFlush   time.Duration `json:"average_flush_time"`
}

// LoggerConfig configures logger implementations.
//
// Fields are intentionally aligned with Lift’s `observability.LoggerConfig` where it matters for migrations.
type LoggerConfig struct {
	Format     string        `json:"format"`
	Level      string        `json:"level"`
	RetryDelay time.Duration `json:"retry_delay"`
	BatchSize  int           `json:"batch_size"`
	// BufferSize is accepted for compatibility and has no effect on the zap
	// logger: error notifications are delivered synchronously inside the call
	// that logs, so there is no notification queue to size.
	BufferSize         int                  `json:"buffer_size"`
	MaxRetries         int                  `json:"max_retries"`
	EnableStack        bool                 `json:"enable_stack"`
	EnableCaller       bool                 `json:"enable_caller"`
	SanitizationPolicy *sanitization.Policy `json:"sanitization,omitempty"`
}

type LoggerFactory interface {
	CreateConsoleLogger(config LoggerConfig) (StructuredLogger, error)
	CreateTestLogger() StructuredLogger
	CreateNoOpLogger() StructuredLogger
}
