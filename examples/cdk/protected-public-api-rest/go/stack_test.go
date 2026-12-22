package protectedapirestsynth

import (
	"encoding/json"
	"os"
	"strings"
	"testing"
)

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
	path := SynthProtectedRestApi(t.TempDir())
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
// synthesizes carries the protected public shape, plus the REGIONAL-scope web
// ACL and the REST stage association a REST API stage does support.
func TestProtectedShape(t *testing.T) {
	synthesized := synth(t)

	apis := synthesized.ofType("AWS::ApiGateway::RestApi")
	if len(apis) != 1 {
		t.Fatalf("expected one REST API, got %d", len(apis))
	}
	if apis[0]["DisableExecuteApiEndpoint"] != true {
		t.Fatalf("the REST API default endpoint must be off, got %v", apis[0]["DisableExecuteApiEndpoint"])
	}

	domains := synthesized.ofType("AWS::ApiGateway::DomainName")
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

	if got := len(synthesized.webAclsWithScope("CLOUDFRONT")); got != 1 {
		t.Fatalf("expected one CLOUDFRONT-scope web ACL, got %d", got)
	}
	if got := len(synthesized.webAclsWithScope("REGIONAL")); got != 1 {
		t.Fatalf("expected one REGIONAL-scope web ACL, got %d", got)
	}

	associations := synthesized.ofType("AWS::WAFv2::WebACLAssociation")
	if len(associations) != 1 {
		t.Fatalf("expected one regional WAFv2 association, got %d", len(associations))
	}
	resourceArn := flat(associations[0]["ResourceArn"])
	if !strings.Contains(resourceArn, "/restapis/") || !strings.Contains(resourceArn, "/stages/") {
		t.Fatalf("the association must name a REST API stage, got %s", resourceArn)
	}
}

// flat renders a CloudFormation value's static parts, so an Fn::Join-built ARN
// is readable in an assertion.
func flat(value interface{}) string {
	switch typed := value.(type) {
	case string:
		return typed
	case []interface{}:
		var builder strings.Builder
		for _, entry := range typed {
			builder.WriteString(flat(entry))
		}
		return builder.String()
	case map[string]interface{}:
		if join, ok := typed["Fn::Join"].([]interface{}); ok && len(join) == 2 {
			return flat(join[1])
		}
		var builder strings.Builder
		for _, entry := range typed {
			builder.WriteString(flat(entry))
		}
		return builder.String()
	}
	return ""
}
