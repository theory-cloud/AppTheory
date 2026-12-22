package apptheorycdk

// The action a protected public API rule takes when its statement matches.
type AppTheoryProtectedApiRuleAction string

const (
	// Refuse the request at the edge.
	AppTheoryProtectedApiRuleAction_BLOCK AppTheoryProtectedApiRuleAction = "BLOCK"
	// Count the request and let it through, so its decision is observable in the web ACL's sampled requests and its metric before anything blocks.
	AppTheoryProtectedApiRuleAction_COUNT AppTheoryProtectedApiRuleAction = "COUNT"
)
