package apptheorycdk

// One rule of the shipped baseline.
type AppTheoryProtectedApiBaselineRule struct {
	// Rule name inside the web ACL.
	Name *string `field:"required" json:"name" yaml:"name"`
	// Evaluation priority, ascending from zero.
	Priority *float64 `field:"required" json:"priority" yaml:"priority"`
	// The record this rule comes from: the M2 evidence that names or observes it.
	//
	// Every baseline rule carries one, and a control asserts it: a rule with no
	// record is a rule someone invented, not one the evidence requires.
	SourceRecord *string `field:"required" json:"sourceRecord" yaml:"sourceRecord"`
	// Managed rule group rules overridden to count.
	CountedRules *[]*string `field:"optional" json:"countedRules" yaml:"countedRules"`
	// AWS managed rule group name, when the baseline rule is a managed group.
	ManagedRuleGroupName *string `field:"optional" json:"managedRuleGroupName" yaml:"managedRuleGroupName"`
	// Per-IP cap in requests per five-minute window, when the rule is rate-based.
	RateLimitPerIp *float64 `field:"optional" json:"rateLimitPerIp" yaml:"rateLimitPerIp"`
}
