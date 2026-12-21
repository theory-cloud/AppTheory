package apptheorycdk

// One application-specific rule added on top of the shipped baseline.
//
// An addition is strictly additive: it cannot rename, re-prioritise, replace or
// remove a baseline rule, and it cannot tighten the baseline's per-IP cap below
// the legitimate-journey budget. A consumer that needs a different baseline
// grows the contract instead of reaching past it.
type AppTheoryProtectedApiRuleAddition struct {
	// Rule name, unique within the web ACL and distinct from every baseline rule.
	Name *string `field:"required" json:"name" yaml:"name"`
	// Rule priority.
	//
	// Must be greater than the highest baseline priority, so no
	// addition can be evaluated ahead of the shipped baseline.
	Priority *float64 `field:"required" json:"priority" yaml:"priority"`
	// Action taken when this rule matches.
	// Default: AppTheoryProtectedApiRuleAction.BLOCK
	//
	Action AppTheoryProtectedApiRuleAction `field:"optional" json:"action" yaml:"action"`
	// Managed rule group rules that count instead of taking the group's own action, so the group observes a client this application legitimately serves before it refuses one.
	// Default: undefined.
	//
	CountedRules *[]*string `field:"optional" json:"countedRules" yaml:"countedRules"`
	// AWS managed rule group name (vendor `AWS`) to evaluate.
	//
	// Exactly one of `managedRuleGroupName` and `rateLimitPerIp` is required.
	ManagedRuleGroupName *string `field:"optional" json:"managedRuleGroupName" yaml:"managedRuleGroupName"`
	// Per-IP rate cap for the rule, in requests per evaluation window — `JourneyBudget().windowSeconds`, the window the construct sets as the statement's `EvaluationWindowSec` (a WAFv2 rate-based statement's window; the web ACL carries none of its own).
	//
	// Must not be tighter than the shipped baseline's cap: a cap below the
	// legitimate-journey budget refuses the application's own clients (a
	// self-DoS), which is what the M2 evidence recorded.
	//
	// Exactly one of `managedRuleGroupName` and `rateLimitPerIp` is required.
	RateLimitPerIp *float64 `field:"optional" json:"rateLimitPerIp" yaml:"rateLimitPerIp"`
}
