package localcloudfront

import (
	"strings"
	"testing"
)

// A distribution that carries a web ACL is served, not refused. The runner
// emulates no WAF rule, so a refusal said nothing about the distribution and
// left every protected front unserved; what it owes a lane instead is the
// statement that every request passes. These tests pin both halves of that
// decision: the ACL is reported with the statement, and the refusals that stay
// refusals still refuse.
func TestDistributionWithWebACLIsServedAndReported(t *testing.T) {
	props := distributionConfig(nil, nil)
	config := distributionConfigOf(t, props)
	config["WebACLId"] = "arn:aws:wafv2:us-east-1:123456789012:global/webacl/edge/abc"
	distribution := parseDistributionConfig(t, config)

	if !distribution.Servable() {
		t.Fatalf("a distribution carrying a web ACL must be servable: %v", distribution.Refusals)
	}
	if !distribution.WebACLAttached {
		t.Fatal("the distribution does not record that it carries a web ACL")
	}
	if distribution.WebACLID != "arn:aws:wafv2:us-east-1:123456789012:global/webacl/edge/abc" {
		t.Fatalf("web ACL id = %q", distribution.WebACLID)
	}
	reported := strings.Join(distribution.Reported, "\n")
	for _, needle := range []string{"WebACLId", "WAF is not emulated", "every request passes"} {
		if !strings.Contains(reported, needle) {
			t.Fatalf("the reported statement does not name %q:\n%s", needle, reported)
		}
	}
	if refusals := strings.Join(distribution.Refusals, "\n"); strings.Contains(refusals, "WebACLId") {
		t.Fatalf("the web ACL must not refuse the distribution: %s", refusals)
	}
}

// A CDK construct writes the ACL ARN as an intrinsic (Fn::GetAtt on the ACL it
// created), so a template never fixes the ARN to a string in a synthesized
// assembly. The distribution is served either way; the attached flag carries
// the fact and the ARN stays empty rather than inventing one.
func TestDistributionWithIntrinsicWebACLIsServed(t *testing.T) {
	props := distributionConfig(nil, nil)
	config := distributionConfigOf(t, props)
	config["WebACLId"] = map[string]any{"Fn::GetAtt": []any{"EdgeWebAcl", "Arn"}}
	distribution := parseDistributionConfig(t, config)

	if !distribution.Servable() {
		t.Fatalf("a distribution whose web ACL is an intrinsic must be servable: %v", distribution.Refusals)
	}
	if !distribution.WebACLAttached {
		t.Fatal("an intrinsic web ACL must still record that the distribution carries one")
	}
	if distribution.WebACLID != "" {
		t.Fatalf("an unresolved ARN must not be recorded as a literal: %q", distribution.WebACLID)
	}
	if reported := strings.Join(distribution.Reported, "\n"); !strings.Contains(reported, "WAF is not emulated") {
		t.Fatalf("the reported statement does not state the WAF limit:\n%s", reported)
	}
}

// An empty WebACLId attaches no ACL: the property is still reported (the
// inventory classifies it), and nothing claims the distribution carries one.
func TestDistributionWithoutWebACLDoesNotAttachOne(t *testing.T) {
	props := distributionConfig(nil, nil)
	config := distributionConfigOf(t, props)
	config["WebACLId"] = ""
	distribution := parseDistributionConfig(t, config)

	if distribution.WebACLAttached {
		t.Fatal("an empty WebACLId must not record an attached web ACL")
	}
	if distribution.WebACLID != "" {
		t.Fatalf("web ACL id = %q", distribution.WebACLID)
	}
	if reported := strings.Join(distribution.Reported, "\n"); !strings.Contains(reported, "WebACLId") {
		t.Fatalf("an empty WebACLId must still be reported:\n%s", reported)
	}
}

// The negative controls: the properties that still refuse a distribution refuse
// it, so serving a distribution that carries a web ACL narrowed exactly one
// classification and nothing else.
func TestDistributionRefusalsSurviveTheWebACLDecision(t *testing.T) {
	cases := []struct {
		name    string
		mutate  func(map[string]any)
		refusal string
	}{
		{"continuous deployment policy", func(c map[string]any) { c["ContinuousDeploymentPolicyId"] = "policy" }, "ContinuousDeploymentPolicyId"},
		{"disabled distribution", func(c map[string]any) { c["Enabled"] = false }, "Enabled is false"},
		{"staging distribution", func(c map[string]any) { c["Staging"] = true }, "Staging is true"},
		{"unknown property", func(c map[string]any) { c["SomethingNew"] = true }, "SomethingNew"},
		{"geo restriction without a type", func(c map[string]any) { c["Restrictions"] = map[string]any{"GeoRestriction": map[string]any{}} }, "Restrictions"},
	}
	for _, test := range cases {
		t.Run(test.name, func(t *testing.T) {
			props := distributionConfig(nil, nil)
			config := distributionConfigOf(t, props)
			test.mutate(config)
			distribution := parseDistributionConfig(t, config)
			if distribution.Servable() {
				t.Fatalf("%s must still refuse the distribution", test.name)
			}
			if refusals := strings.Join(distribution.Refusals, "\n"); !strings.Contains(refusals, test.refusal) {
				t.Fatalf("refusals do not name %q:\n%s", test.refusal, refusals)
			}
		})
	}
}

// A refusal inside a behavior is untouched by the web ACL decision: the
// classification moved for one distribution property and no other.
func TestBehaviorRefusalsSurviveTheWebACLDecision(t *testing.T) {
	behavior := map[string]any{
		"PathPattern":    "*",
		"TargetOriginId": "Origin",
		"CachePolicyId":  "4135ea2d-6df8-44a3-9df3-4b5a84be39ad",
		"ForwardedValues": map[string]any{
			"QueryString": false,
		},
	}
	props := distributionConfig(behavior, nil)
	config := distributionConfigOf(t, props)
	config["WebACLId"] = "arn:aws:wafv2:us-east-1:123456789012:global/webacl/edge/abc"
	distribution := parseDistributionConfig(t, config)

	if distribution.Servable() {
		t.Fatal("a behavior with legacy ForwardedValues must still refuse the distribution")
	}
	if refusals := strings.Join(distribution.Refusals, "\n"); !strings.Contains(refusals, "ForwardedValues") {
		t.Fatalf("refusals do not name ForwardedValues:\n%s", refusals)
	}
}
