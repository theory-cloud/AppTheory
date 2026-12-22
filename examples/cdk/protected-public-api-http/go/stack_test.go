package protectedapihttpsynth

import (
	"encoding/json"
	"os"
	"testing"

	apptheory "github.com/theory-cloud/apptheory/cdk-go/apptheorycdk/v7"
)

// exampleAdditionPriority is the priority the example's own rule addition takes
// in SynthProtectedHttpApi; the baseline occupies the priorities before it.
const exampleAdditionPriority = 5.0

type template struct {
	Resources map[string]struct {
		Type       string                 `json:"Type"`
		Properties map[string]interface{} `json:"Properties"`
	} `json:"Resources"`
}

func (t template) ofType(resourceType string) []map[string]interface{} {
	var matched []map[string]interface{}
	for _, resource := range t.Resources {
		if resource.Type == resourceType {
			matched = append(matched, resource.Properties)
		}
	}
	return matched
}

func (t template) webAclsWithScope(scope string) []map[string]interface{} {
	var matched []map[string]interface{}
	for _, properties := range t.ofType("AWS::WAFv2::WebACL") {
		if value, ok := properties["Scope"].(string); ok && value == scope {
			matched = append(matched, properties)
		}
	}
	return matched
}

func synth(t *testing.T) template {
	t.Helper()
	path := SynthProtectedHttpApi(t.TempDir())
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read synthesized template: %v", err)
	}
	var out template
	if err := json.Unmarshal(data, &out); err != nil {
		t.Fatalf("parse synthesized template: %v", err)
	}
	return out
}

// TestProtectedShape is the example's own control: the template the Go surface
// synthesizes carries the protected public shape, and carries no regional WAFv2
// association.
func TestProtectedShape(t *testing.T) {
	synthesized := synth(t)

	apis := synthesized.ofType("AWS::ApiGatewayV2::Api")
	if len(apis) != 1 {
		t.Fatalf("expected one HTTP API, got %d", len(apis))
	}
	if apis[0]["DisableExecuteApiEndpoint"] != true {
		t.Fatalf("the HTTP API default endpoint must be off, got %v", apis[0]["DisableExecuteApiEndpoint"])
	}

	domains := synthesized.ofType("AWS::ApiGatewayV2::DomainName")
	if len(domains) != 1 || domains[0]["DomainName"] != OriginDomainName {
		t.Fatalf("expected one API custom domain %s, got %v", OriginDomainName, domains)
	}

	distributions := synthesized.ofType("AWS::CloudFront::Distribution")
	if len(distributions) != 1 {
		t.Fatalf("expected one CloudFront distribution, got %d", len(distributions))
	}
	config, ok := distributions[0]["DistributionConfig"].(map[string]interface{})
	if !ok {
		t.Fatalf("distribution has no DistributionConfig")
	}
	origins, ok := config["Origins"].([]interface{})
	if !ok || len(origins) != 1 {
		t.Fatalf("expected one CloudFront origin, got %v", config["Origins"])
	}
	origin, ok := origins[0].(map[string]interface{})
	if !ok {
		t.Fatalf("origin entry is not an object")
	}
	if origin["DomainName"] != OriginDomainName {
		t.Fatalf("the CloudFront origin must be the API custom domain %s, got %v", OriginDomainName, origin["DomainName"])
	}
	if config["WebACLId"] == nil {
		t.Fatalf("the distribution must carry a web ACL")
	}

	edge := synthesized.webAclsWithScope("CLOUDFRONT")
	if len(edge) != 1 {
		t.Fatalf("expected one CLOUDFRONT-scope web ACL, got %d", len(edge))
	}
	rules, ok := edge[0]["Rules"].([]interface{})
	if !ok || len(rules) == 0 {
		t.Fatalf("the CLOUDFRONT-scope web ACL must carry the shipped baseline")
	}
	if got := len(synthesized.webAclsWithScope("REGIONAL")); got != 0 {
		t.Fatalf("an HTTP API gets no REGIONAL-scope web ACL, got %d", got)
	}
	if got := len(synthesized.ofType("AWS::WAFv2::WebACLAssociation")); got != 0 {
		t.Fatalf("an HTTP API stage takes no regional WAFv2 association, got %d", got)
	}
}

// TestBaselineIsReadableFromGo is the consumer's reading of the specification
// the construct ships, from the Go surface. jsii spells a TypeScript static as
// a package-level function in Go, so the spelling is
// apptheory.AppTheoryProtectedPublicApi_BaselineRules() and
// apptheory.AppTheoryProtectedPublicApi_JourneyBudget(), not a method on the
// struct: a rule addition is sized against the cap the construct publishes
// rather than against a number restated in a comment.
func TestBaselineIsReadableFromGo(t *testing.T) {
	rules := apptheory.AppTheoryProtectedPublicApi_BaselineRules()
	if rules == nil || len(*rules) == 0 {
		t.Fatal("the shipped baseline is not readable from Go")
	}
	highest := 0.0
	for _, rule := range *rules {
		if rule == nil || rule.Priority == nil {
			t.Fatalf("a baseline rule carries no priority: %+v", rule)
		}
		if *rule.Priority > highest {
			highest = *rule.Priority
		}
	}

	budget := apptheory.AppTheoryProtectedPublicApi_JourneyBudget()
	if budget == nil {
		t.Fatal("the legitimate-journey budget is not readable from Go")
	}
	if budget.RequestsPerWindowPerIp == nil || *budget.RequestsPerWindowPerIp <= 0 {
		t.Fatalf("the budget carries no per-IP cap: %+v", budget)
	}
	if budget.WindowSeconds == nil || *budget.WindowSeconds <= 0 {
		t.Fatalf("the budget carries no window: %+v", budget)
	}

	// The example's own rule addition must sort after the baseline: the
	// construct refuses an addition that claims a baseline priority.
	if exampleAdditionPriority <= highest {
		t.Fatalf("the example's rule addition takes priority %v, which is not past the baseline's highest priority %v",
			exampleAdditionPriority, highest)
	}
}
