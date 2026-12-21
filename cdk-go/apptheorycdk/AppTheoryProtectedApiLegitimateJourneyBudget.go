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
	// The evaluation window of a WAFv2 rate-based statement, in seconds.
	WindowSeconds *float64 `field:"required" json:"windowSeconds" yaml:"windowSeconds"`
}
