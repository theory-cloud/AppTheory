package apptheorycdk

// One rule of the shipped baseline.
type AppTheoryProtectedApiBaselineRule struct {
	// Rule name inside the web ACL.
	Name *string `field:"required" json:"name" yaml:"name"`
	// Evaluation priority, ascending from zero.
	Priority *float64 `field:"required" json:"priority" yaml:"priority"`
	// Managed rule group rules overridden to count.
	CountedRules *[]*string `field:"optional" json:"countedRules" yaml:"countedRules"`
	// AWS managed rule group name, when the baseline rule is a managed group.
	ManagedRuleGroupName *string `field:"optional" json:"managedRuleGroupName" yaml:"managedRuleGroupName"`
	// Per-IP cap in requests per five-minute window, when the rule is rate-based.
	RateLimitPerIp *float64 `field:"optional" json:"rateLimitPerIp" yaml:"rateLimitPerIp"`
}
