package apptheorycdk

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"testing"

	"github.com/aws/aws-cdk-go/awscdk/v2"
	"github.com/aws/jsii-runtime-go"
)

// These tests are the Go surface's reading of the CDK protected-public-api
// contract fixtures (contract-tests/fixtures/cdk-protected-public-api/v0.1).
// The TypeScript surface reads the same files (cdk/test/protected-public-api-
// contract.test.cjs), so a fact both surfaces agree with is a fact they agree
// on with each other.
//
// Evidence class: local synth only. No deploy, no AWS call.

const protectedContractFixtures = "../../contract-tests/fixtures/cdk-protected-public-api/v0.1"

type protectedContractFixture struct {
	Contract  string `json:"contract"`
	FixtureID string `json:"fixture_id"`
	Scenario  struct {
		ApiKind           string   `json:"api_kind"`
		OriginDomainName  string   `json:"origin_domain_name"`
		PublicDomainNames []string `json:"public_domain_names"`
		NamePrefix        string   `json:"name_prefix"`
		RuleAdditions     []struct {
			Name                 string   `json:"name"`
			Priority             float64  `json:"priority"`
			Action               string   `json:"action"`
			ManagedRuleGroupName string   `json:"managed_rule_group_name"`
			RateLimitPerIp       float64  `json:"rate_limit_per_ip"`
			CountedRules         []string `json:"counted_rules"`
		} `json:"rule_additions"`
		PropsOverride struct {
			RegionalWaf   *bool   `json:"regional_waf"`
			EdgeWebAclArn *string `json:"edge_web_acl_arn"`
		} `json:"props_override"`
	} `json:"scenario"`
	Expected map[string]interface{} `json:"expected"`
}

func protectedContractFixturesIn(t *testing.T, kind string) []protectedContractFixture {
	t.Helper()
	dir := filepath.Join(protectedContractFixtures, kind)
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatalf("read %s: %v", dir, err)
	}
	var names []string
	for _, entry := range entries {
		if strings.HasSuffix(entry.Name(), ".json") {
			names = append(names, entry.Name())
		}
	}
	sort.Strings(names)
	var fixtures []protectedContractFixture
	for _, name := range names {
		data, err := os.ReadFile(filepath.Join(dir, name))
		if err != nil {
			t.Fatalf("read %s/%s: %v", dir, name, err)
		}
		var fixture protectedContractFixture
		if err := json.Unmarshal(data, &fixture); err != nil {
			t.Fatalf("parse %s/%s: %v", dir, name, err)
		}
		fixtures = append(fixtures, fixture)
	}
	if len(fixtures) == 0 {
		t.Fatalf("no fixtures in %s", dir)
	}
	return fixtures
}

// protectedContractProps builds the construct's props from the fixture's
// scenario, and returns whether the fixture expects the construct to refuse.
func protectedContractProps(stack awscdk.Stack, fixture protectedContractFixture) (*AppTheoryProtectedPublicApiProps, func(), error) {
	props := protectedBaseProps(stack)
	props.OriginDomainName = jsii.String(fixture.Scenario.OriginDomainName)
	props.NamePrefix = jsii.String(fixture.Scenario.NamePrefix)
	domains := make([]*string, 0, len(fixture.Scenario.PublicDomainNames))
	for _, domain := range fixture.Scenario.PublicDomainNames {
		domains = append(domains, jsii.String(domain))
	}
	props.PublicDomainNames = &domains
	var additions []*AppTheoryProtectedApiRuleAddition
	for _, addition := range fixture.Scenario.RuleAdditions {
		rule := &AppTheoryProtectedApiRuleAddition{
			Name:     jsii.String(addition.Name),
			Priority: jsii.Number(addition.Priority),
			Action:   AppTheoryProtectedApiRuleAction_BLOCK,
		}
		if addition.Action == "COUNT" {
			rule.Action = AppTheoryProtectedApiRuleAction_COUNT
		}
		if addition.ManagedRuleGroupName != "" {
			rule.ManagedRuleGroupName = jsii.String(addition.ManagedRuleGroupName)
		}
		if addition.RateLimitPerIp != 0 {
			rule.RateLimitPerIp = jsii.Number(addition.RateLimitPerIp)
		}
		additions = append(additions, rule)
	}
	if len(additions) > 0 {
		props.RuleAdditions = &additions
	}
	if fixture.Scenario.PropsOverride.RegionalWaf != nil {
		props.RegionalWaf = jsii.Bool(*fixture.Scenario.PropsOverride.RegionalWaf)
	}
	if fixture.Scenario.PropsOverride.EdgeWebAclArn != nil {
		props.EdgeWebAclArn = jsii.String(*fixture.Scenario.PropsOverride.EdgeWebAclArn)
	}
	if fixture.Scenario.ApiKind == "HTTP_API" {
		props.ApiKind = AppTheoryProtectedApiKind_HTTP_API
		return props, func() {
			api := NewAppTheoryHttpApi(stack, jsii.String("Api"), &AppTheoryHttpApiProps{Handler: protectedTestHandler(stack)})
			props.HttpApi = api.Api()
			props.HttpStage = api.Stage()
			NewAppTheoryProtectedPublicApi(stack, jsii.String("Protected"), props)
		}, nil
	}
	props.ApiKind = AppTheoryProtectedApiKind_REST_API
	return props, func() {
		api := NewAppTheoryRestApi(stack, jsii.String("Api"), &AppTheoryRestApiProps{
			Handler: protectedTestHandler(stack),
			ApiName: jsii.String("example-rest"),
		})
		props.RestApi = api.Api()
		NewAppTheoryProtectedPublicApi(stack, jsii.String("Protected"), props)
	}, nil
}

func protectedContractSynth(t *testing.T, fixture protectedContractFixture) (protectedTemplate, error) {
	t.Helper()
	return synthProtected(t, func(stack awscdk.Stack) {
		_, build, _ := protectedContractProps(stack, fixture)
		build()
	})
}

// protectedContractFacts reads the same facts the fixture names from a
// synthesized template — the same reading the TypeScript suite performs.
func protectedContractFacts(t *testing.T, template protectedTemplate, apiKind string) map[string]interface{} {
	t.Helper()
	apiType := "AWS::ApiGatewayV2::Api"
	domainType := "AWS::ApiGatewayV2::DomainName"
	if apiKind == "REST_API" {
		apiType = "AWS::ApiGateway::RestApi"
		domainType = "AWS::ApiGateway::DomainName"
	}
	apis := protectedResourcesOfType(template, apiType)
	if len(apis) != 1 {
		t.Fatalf("expected one %s, got %d", apiType, len(apis))
	}
	domains := protectedResourcesOfType(template, domainType)
	if len(domains) != 1 {
		t.Fatalf("expected one %s, got %d", domainType, len(domains))
	}
	config := protectedDistributionConfig(t, template)
	edge := protectedResourcesWithScope(template, "CLOUDFRONT")
	regional := protectedResourcesWithScope(template, "REGIONAL")
	associations := protectedResourcesOfType(template, "AWS::WAFv2::WebACLAssociation")

	var edgeGroups []interface{}
	var edgeRules, regionalRules float64
	if len(edge) > 0 {
		rules, _ := edge[0]["Rules"].([]interface{})
		edgeRules = float64(len(rules))
		for _, rule := range rules {
			ruleMap, _ := rule.(map[string]interface{})
			statement, _ := ruleMap["Statement"].(map[string]interface{})
			group, _ := statement["ManagedRuleGroupStatement"].(map[string]interface{})
			if name, ok := group["Name"].(string); ok {
				edgeGroups = append(edgeGroups, name)
			}
		}
	}
	if len(regional) > 0 {
		rules, _ := regional[0]["Rules"].([]interface{})
		regionalRules = float64(len(rules))
	}

	// Every rate-based statement the construct authors states the evaluation
	// window it sized its cap to; a statement without one reads as null, so the
	// fixture fails if the window stops being stated.
	rateWindows := func(acl map[string]interface{}) []interface{} {
		windows := []interface{}{}
		rules, _ := acl["Rules"].([]interface{})
		for _, rule := range rules {
			ruleMap, _ := rule.(map[string]interface{})
			statement, _ := ruleMap["Statement"].(map[string]interface{})
			rateStatement, ok := statement["RateBasedStatement"].(map[string]interface{})
			if !ok {
				continue
			}
			windows = append(windows, rateStatement["EvaluationWindowSec"])
		}
		return windows
	}
	edgeWindows, regionalWindows := []interface{}{}, []interface{}{}
	if len(edge) > 0 {
		edgeWindows = rateWindows(edge[0])
	}
	if len(regional) > 0 {
		regionalWindows = rateWindows(regional[0])
	}

	var arnContains []interface{}
	for _, association := range associations {
		arn := protectedContractFlat(association["ResourceArn"])
		if strings.Contains(arn, "/restapis/") && strings.Contains(arn, "/stages/") {
			arnContains = append(arnContains, "/restapis/", "/stages/")
			continue
		}
		arnContains = append(arnContains, arn)
	}
	if arnContains == nil {
		arnContains = []interface{}{}
	}

	var origins []interface{}
	originEntries, _ := config["Origins"].([]interface{})
	for _, origin := range originEntries {
		originMap, _ := origin.(map[string]interface{})
		origins = append(origins, originMap["DomainName"])
	}
	aliases, _ := config["Aliases"].([]interface{})
	if aliases == nil {
		aliases = []interface{}{}
	}

	return map[string]interface{}{
		"api_default_endpoint_disabled":         apis[0]["DisableExecuteApiEndpoint"] == true,
		"api_custom_domain_name":                domains[0]["DomainName"],
		"cloudfront_origin_domain_names":        origins,
		"distribution_aliases":                  aliases,
		"distribution_carries_web_acl":          config["WebACLId"] != nil,
		"web_acl_counts_by_scope":               map[string]interface{}{"CLOUDFRONT": float64(len(edge)), "REGIONAL": float64(len(regional))},
		"waf_association_count":                 float64(len(associations)),
		"waf_association_resource_arn_contains": arnContains,
		"edge_managed_rule_group_names":         edgeGroups,
		"rule_count_by_scope":                   map[string]interface{}{"CLOUDFRONT": edgeRules, "REGIONAL": regionalRules},
		"rate_evaluation_window_sec_by_scope":   map[string]interface{}{"CLOUDFRONT": edgeWindows, "REGIONAL": regionalWindows},
	}
}

func protectedContractFlat(value interface{}) string {
	switch typed := value.(type) {
	case string:
		return typed
	case []interface{}:
		var builder strings.Builder
		for _, entry := range typed {
			builder.WriteString(protectedContractFlat(entry))
		}
		return builder.String()
	case map[string]interface{}:
		if join, ok := typed["Fn::Join"].([]interface{}); ok && len(join) == 2 {
			return protectedContractFlat(join[1])
		}
		var builder strings.Builder
		for _, entry := range typed {
			builder.WriteString(protectedContractFlat(entry))
		}
		return builder.String()
	}
	return ""
}

func protectedContractJSON(t *testing.T, value interface{}) interface{} {
	t.Helper()
	data, err := json.Marshal(value)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	var out interface{}
	if err := json.Unmarshal(data, &out); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	return out
}

// protectedContractDropNulls removes the fields a Go binding marshals as null
// and the fixture omits: an absent field and a null field are the same contract
// on the wire, and the fixture carries the absent one.
func protectedContractDropNulls(value interface{}) interface{} {
	switch typed := value.(type) {
	case map[string]interface{}:
		out := make(map[string]interface{}, len(typed))
		for key, entry := range typed {
			if entry == nil {
				continue
			}
			out[key] = protectedContractDropNulls(entry)
		}
		return out
	case []interface{}:
		out := make([]interface{}, 0, len(typed))
		for _, entry := range typed {
			out = append(out, protectedContractDropNulls(entry))
		}
		return out
	}
	return value
}

func TestProtectedPublicApiContractFixtures(t *testing.T) {
	for _, fixture := range protectedContractFixturesIn(t, "valid") {
		fixture := fixture
		t.Run(fixture.FixtureID, func(t *testing.T) {
			if fixture.FixtureID == "m2-rule-baseline" {
				// The fixture is JSON, so the comparison is the JSON projection of
				// what the construct returns.
				got := protectedContractJSON(t, map[string]interface{}{
					"rules":          *AppTheoryProtectedPublicApi_BaselineRules(),
					"journey_budget": AppTheoryProtectedPublicApi_JourneyBudget(),
				})
				want := protectedContractJSON(t, map[string]interface{}{
					"rules":          fixture.Expected["rules"],
					"journey_budget": fixture.Expected["journey_budget"],
				})
				got = protectedContractDropNulls(got)
				want = protectedContractDropNulls(want)
				if !reflect.DeepEqual(got, want) {
					t.Fatalf("the shipped baseline does not match the fixture:\n got %v\nwant %v", got, want)
				}
				return
			}
			template, err := protectedContractSynth(t, fixture)
			if err != nil {
				t.Fatalf("synthesis failed: %v", err)
			}
			facts := protectedContractJSON(t, protectedContractFacts(t, template, fixture.Scenario.ApiKind))
			expected := fixture.Expected
			if fixture.FixtureID == "parity-go-ts" {
				expected, _ = fixture.Expected["canonical_shape"].(map[string]interface{})
			}
			if !reflect.DeepEqual(facts, protectedContractJSON(t, expected)) {
				t.Fatalf("the Go surface does not match the fixture facts:\n got %v\nwant %v", facts, expected)
			}
		})
	}
}

func TestProtectedPublicApiContractRefusals(t *testing.T) {
	for _, fixture := range protectedContractFixturesIn(t, "invalid") {
		fixture := fixture
		t.Run(fixture.FixtureID, func(t *testing.T) {
			_, err := protectedContractSynth(t, fixture)
			if err == nil {
				t.Fatalf("expected the construct to refuse %s", fixture.FixtureID)
			}
			message := err.Error()
			expected, _ := fixture.Expected["error_contains"].([]interface{})
			for _, want := range expected {
				fragment, _ := want.(string)
				if !strings.Contains(message, fragment) {
					t.Fatalf("the refusal of %s must name %q; got: %s", fixture.FixtureID, fragment, message)
				}
			}
		})
	}
}
