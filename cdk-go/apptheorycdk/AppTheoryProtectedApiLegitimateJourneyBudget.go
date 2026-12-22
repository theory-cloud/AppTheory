package apptheorycdk

// The legitimate-journey budget the shipped baseline is sized to.
//
// The baseline's per-IP cap is the bound on a flood. It is deliberately far
// above what a legitimate journey spends, because a cap tight enough to shape a
// session refuses the application's own users and drivers — the self-DoS the
// M2 evidence recorded. An addition therefore cannot tighten it.
type AppTheoryProtectedApiLegitimateJourneyBudget struct {
	// Requests one IP may send inside one window before the baseline rate rule blocks it.
	RequestsPerWindowPerIp *float64 `field:"required" json:"requestsPerWindowPerIp" yaml:"requestsPerWindowPerIp"`
	// The record this budget comes from.
	SourceRecord *string `field:"required" json:"sourceRecord" yaml:"sourceRecord"`
	// The stage's burst bound beside `stageThrottlingRatePerSecond`.
	StageThrottlingBurst *float64 `field:"required" json:"stageThrottlingBurst" yaml:"stageThrottlingBurst"`
	// The other half of the recorded budget: the API stage's own request-rate bound, in requests per second, as the M2 record encodes it.
	//
	// The M2 record puts this bound on the stage — "the request-rate bound on the
	// control plane's own entry is the stage's throttling setting rather than a
	// WebACL rule" — because AWS WAFv2 cannot associate with an API Gateway v2
	// HTTP API stage. The stage belongs to the application, so the construct does
	// not impose it; it is recorded here so the budget is read in one place and an
	// application that sets its stage throttle reads the same figure the evidence
	// does.
	StageThrottlingRatePerSecond *float64 `field:"required" json:"stageThrottlingRatePerSecond" yaml:"stageThrottlingRatePerSecond"`
	// The evaluation window of a WAFv2 rate-based statement, in seconds.
	WindowSeconds *float64 `field:"required" json:"windowSeconds" yaml:"windowSeconds"`
}
