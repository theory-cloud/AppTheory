package apptheorycdk

// Dimensions for AppTheory EMF request metrics.
//
// The runtime emits metrics in namespace `AppTheory` with metric names
// `RequestCount`, `RequestDuration`, and `RequestErrors`. The emitted dimension
// tuple is exactly `service`, `method`, `route`, `status_class`, and
// `error_code`; Metrics Insights `FROM SCHEMA(...)` matches only a metric whose
// dimension set is exactly the listed set, so these props mirror the emitted
// tuple and nothing else. A narrower filter slices on the bounded values the
// runtime actually emits: the matched route template rather than a concrete
// path, the status class rather than a raw status code, and no tenant dimension
// at all, because an unverified caller-supplied tenant hint must not become a
// CloudWatch dimension.
type AppTheoryRequestMetricDimensions struct {
	// Error code dimension.
	// Default: undefined.
	//
	ErrorCode *string `field:"optional" json:"errorCode" yaml:"errorCode"`
	// HTTP method dimension.
	// Default: undefined.
	//
	Method *string `field:"optional" json:"method" yaml:"method"`
	// HTTP route template dimension.
	//
	// This is the bounded route label the runtime emits: a registered route
	// template, or `unmatched` for a request that matched no route. There is no
	// prop for the concrete request path, because the runtime never dimensions on
	// one.
	// Default: undefined.
	//
	Route *string `field:"optional" json:"route" yaml:"route"`
	// AppTheory service dimension.
	// Default: "apptheory".
	//
	Service *string `field:"optional" json:"service" yaml:"service"`
	// HTTP status class dimension (`1xx` through `5xx`, or `unknown`).
	//
	// There is no prop for the raw status code, because the runtime dimensions on
	// the finite class.
	// Default: undefined.
	//
	StatusClass *string `field:"optional" json:"statusClass" yaml:"statusClass"`
}
