package apptheorycdk

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/aws/aws-cdk-go/awscdk/v2"
	"github.com/aws/aws-cdk-go/awscdk/v2/awscertificatemanager"
	"github.com/aws/aws-cdk-go/awscdk/v2/awscloudfront"
	"github.com/aws/aws-cdk-go/awscdk/v2/awscloudfrontorigins"
	"github.com/aws/aws-cdk-go/awscdk/v2/awslambda"
	"github.com/aws/aws-cdk-go/awscdk/v2/awsroute53"
	"github.com/aws/aws-cdk-go/awscdk/v2/awswafv2"
	"github.com/aws/jsii-runtime-go"
)

// These tests drive the generated Go binding of AppTheoryProtectedPublicApi
// through the jsii kernel, so the protected public API's shape and its three
// AWS-rule controls are proved in Go and not only in TypeScript. Each test
// synthesizes a real cloud assembly: the refusal is the error the kernel
// raises, and the shape is the template the assembly carries.
//
// Evidence class: local synth only. No deploy, no AWS call.

const (
	protectedOriginDomain  = "api-origin.example.com"
	protectedPublicDomain  = "api.example.com"
	protectedAccount       = "111111111111"
	protectedSynthRegion   = "us-east-1"
	testOriginCertificate  = "arn:aws:acm:us-east-1:111111111111:certificate/0f4b8c2e-0000-4000-8000-000000000001"
	testViewerCertificate  = "arn:aws:acm:us-east-1:111111111111:certificate/0f4b8c2e-0000-4000-8000-000000000002"
	testHandlerInline      = "exports.handler = async () => ({ statusCode: 204 });"
	testHandlerFileHandler = "index.handler"
)

type protectedTemplate struct {
	Resources map[string]struct {
		Type       string                 `json:"Type"`
		Properties map[string]interface{} `json:"Properties"`
	} `json:"Resources"`
}

func protectedTestHandler(stack awscdk.Stack) awslambda.IFunction {
	return awslambda.NewFunction(stack, jsii.String("AppHandler"), &awslambda.FunctionProps{
		Code:    awslambda.Code_FromInline(jsii.String(testHandlerInline)),
		Handler: jsii.String(testHandlerFileHandler),
		Runtime: awslambda.Runtime_NODEJS_24_X(),
	})
}

func protectedTestZone(stack awscdk.Stack) awsroute53.IHostedZone {
	return awsroute53.NewPublicHostedZone(stack, jsii.String("Zone"), &awsroute53.PublicHostedZoneProps{
		ZoneName: jsii.String("example.com"),
	})
}

// synthProtected assembles one stack through the jsii kernel and returns the
// synthesized template, or the error the kernel raised.
func synthProtected(t *testing.T, build func(stack awscdk.Stack)) (protectedTemplate, error) {
	t.Helper()
	outdir := t.TempDir()
	var failure error
	func() {
		defer func() {
			if recovered := recover(); recovered != nil {
				synthFailure, isError := recovered.(error)
				if !isError {
					synthFailure = &namingSynthPanic{value: recovered}
				}
				failure = synthFailure
			}
		}()
		app := awscdk.NewApp(&awscdk.AppProps{Outdir: jsii.String(outdir)})
		stack := awscdk.NewStack(app, jsii.String("Stack"), &awscdk.StackProps{
			Env: &awscdk.Environment{Account: jsii.String(protectedAccount), Region: jsii.String(protectedSynthRegion)},
		})
		build(stack)
		app.Synth(nil)
	}()
	if failure != nil {
		return protectedTemplate{}, failure
	}
	data, err := os.ReadFile(filepath.Join(outdir, "Stack.template.json"))
	if err != nil {
		t.Fatalf("read synthesized template: %v", err)
	}
	var template protectedTemplate
	if err := json.Unmarshal(data, &template); err != nil {
		t.Fatalf("parse synthesized template: %v", err)
	}
	return template, nil
}

func protectedBaseProps(stack awscdk.Stack) *AppTheoryProtectedPublicApiProps {
	zone := protectedTestZone(stack)
	return &AppTheoryProtectedPublicApiProps{
		OriginDomainName:  jsii.String(protectedOriginDomain),
		OriginHostedZone:  zone,
		PublicDomainNames: &[]*string{jsii.String(protectedPublicDomain)},
		OriginCertificate: awscertificatemanager.Certificate_FromCertificateArn(stack, jsii.String("OriginCertificate"), jsii.String(testOriginCertificate)),
		ViewerCertificate: awscertificatemanager.Certificate_FromCertificateArn(stack, jsii.String("ViewerCertificate"), jsii.String(testViewerCertificate)),
		NamePrefix:        jsii.String("example"),
	}
}

func protectedBuildHttp(stack awscdk.Stack, mutate func(props *AppTheoryProtectedPublicApiProps)) {
	api := NewAppTheoryHttpApi(stack, jsii.String("Api"), &AppTheoryHttpApiProps{Handler: protectedTestHandler(stack)})
	props := protectedBaseProps(stack)
	props.ApiKind = AppTheoryProtectedApiKind_HTTP_API
	props.HttpApi = api.Api()
	props.HttpStage = api.Stage()
	if mutate != nil {
		mutate(props)
	}
	NewAppTheoryProtectedPublicApi(stack, jsii.String("Protected"), props)
}

func protectedBuildRest(stack awscdk.Stack, mutate func(props *AppTheoryProtectedPublicApiProps)) {
	api := NewAppTheoryRestApi(stack, jsii.String("Api"), &AppTheoryRestApiProps{
		Handler: protectedTestHandler(stack),
		ApiName: jsii.String("example-rest"),
	})
	props := protectedBaseProps(stack)
	props.ApiKind = AppTheoryProtectedApiKind_REST_API
	props.RestApi = api.Api()
	if mutate != nil {
		mutate(props)
	}
	NewAppTheoryProtectedPublicApi(stack, jsii.String("Protected"), props)
}

func protectedResourcesOfType(template protectedTemplate, resourceType string) []map[string]interface{} {
	var matched []map[string]interface{}
	for _, resource := range template.Resources {
		if resource.Type == resourceType {
			matched = append(matched, resource.Properties)
		}
	}
	return matched
}

func protectedResourcesWithScope(template protectedTemplate, scope string) []map[string]interface{} {
	var matched []map[string]interface{}
	for _, resource := range template.Resources {
		if resource.Type != "AWS::WAFv2::WebACL" {
			continue
		}
		if value, ok := resource.Properties["Scope"].(string); ok && value == scope {
			matched = append(matched, resource.Properties)
		}
	}
	return matched
}

func protectedDistributionConfig(t *testing.T, template protectedTemplate) map[string]interface{} {
	t.Helper()
	distributions := protectedResourcesOfType(template, "AWS::CloudFront::Distribution")
	if len(distributions) != 1 {
		t.Fatalf("expected exactly one CloudFront distribution, got %d", len(distributions))
	}
	config, ok := distributions[0]["DistributionConfig"].(map[string]interface{})
	if !ok {
		t.Fatalf("distribution has no DistributionConfig")
	}
	return config
}

func protectedOriginDomains(t *testing.T, config map[string]interface{}) []string {
	t.Helper()
	origins, ok := config["Origins"].([]interface{})
	if !ok || len(origins) == 0 {
		t.Fatalf("distribution has no origins")
	}
	var names []string
	for _, origin := range origins {
		entries, ok := origin.(map[string]interface{})
		if !ok {
			t.Fatalf("origin entry is not an object")
		}
		name, _ := entries["DomainName"].(string)
		names = append(names, name)
	}
	return names
}

func protectedAliases(t *testing.T, config map[string]interface{}) []string {
	t.Helper()
	aliases, ok := config["Aliases"].([]interface{})
	if !ok {
		t.Fatalf("distribution has no aliases")
	}
	var names []string
	for _, alias := range aliases {
		value, _ := alias.(string)
		names = append(names, value)
	}
	return names
}

// TestProtectedPublicApiHttpShape is scenario 1 from the Go surface: the default
// endpoint is off, the custom domain is the CloudFront origin, the distribution
// carries a CLOUDFRONT-scope ACL, and no regional association exists anywhere in
// the template.
func TestProtectedPublicApiHttpShape(t *testing.T) {
	template, err := synthProtected(t, func(stack awscdk.Stack) { protectedBuildHttp(stack, nil) })
	if err != nil {
		t.Fatalf("synthesize protected HTTP API: %v", err)
	}

	httpApis := protectedResourcesOfType(template, "AWS::ApiGatewayV2::Api")
	if len(httpApis) != 1 {
		t.Fatalf("expected one AWS::ApiGatewayV2::Api, got %d", len(httpApis))
	}
	if disabled, _ := httpApis[0]["DisableExecuteApiEndpoint"].(bool); !disabled {
		t.Fatalf("DisableExecuteApiEndpoint must be true, got %v", httpApis[0]["DisableExecuteApiEndpoint"])
	}

	domains := protectedResourcesOfType(template, "AWS::ApiGatewayV2::DomainName")
	if len(domains) != 1 {
		t.Fatalf("expected one AWS::ApiGatewayV2::DomainName, got %d", len(domains))
	}
	if name, _ := domains[0]["DomainName"].(string); name != protectedOriginDomain {
		t.Fatalf("custom domain must be %s, got %v", protectedOriginDomain, domains[0]["DomainName"])
	}

	mappings := protectedResourcesOfType(template, "AWS::ApiGatewayV2::ApiMapping")
	if len(mappings) != 1 {
		t.Fatalf("expected one ApiMapping, got %d", len(mappings))
	}
	if stage, _ := mappings[0]["Stage"].(string); stage != "$default" {
		t.Fatalf("mapping stage must be $default, got %v", mappings[0]["Stage"])
	}

	config := protectedDistributionConfig(t, template)
	origins := protectedOriginDomains(t, config)
	if len(origins) != 1 || origins[0] != protectedOriginDomain {
		t.Fatalf("the CloudFront origin must be the API custom domain %s, got %v", protectedOriginDomain, origins)
	}
	for _, origin := range origins {
		if strings.Contains(origin, "execute-api") {
			t.Fatalf("no origin may be an execute-api host, got %s", origin)
		}
	}
	aliases := protectedAliases(t, config)
	if len(aliases) != 1 || aliases[0] != protectedPublicDomain {
		t.Fatalf("aliases must be [%s], got %v", protectedPublicDomain, aliases)
	}

	if edgeAcls := protectedResourcesWithScope(template, "CLOUDFRONT"); len(edgeAcls) != 1 {
		t.Fatalf("expected exactly one CLOUDFRONT-scope web ACL, got %d", len(edgeAcls))
	}
	if regionalAcls := protectedResourcesWithScope(template, "REGIONAL"); len(regionalAcls) != 0 {
		t.Fatalf("expected no REGIONAL-scope web ACL for an HTTP API, got %d", len(regionalAcls))
	}
	if associations := protectedResourcesOfType(template, "AWS::WAFv2::WebACLAssociation"); len(associations) != 0 {
		t.Fatalf("expected no WAFv2 association for an HTTP API, got %d", len(associations))
	}
	if config["WebACLId"] == nil {
		t.Fatalf("the distribution must carry the edge web ACL")
	}
	rendered, _ := json.Marshal(config["WebACLId"])
	if !strings.Contains(string(rendered), "EdgeWebAcl") {
		t.Fatalf("the distribution's WebACLId must reference the edge web ACL, got %s", rendered)
	}
}

// TestProtectedPublicApiRestShape is scenario 2 from the Go surface: the same
// shape plus a REGIONAL-scope ACL and its REST stage association.
func TestProtectedPublicApiRestShape(t *testing.T) {
	template, err := synthProtected(t, func(stack awscdk.Stack) { protectedBuildRest(stack, nil) })
	if err != nil {
		t.Fatalf("synthesize protected REST API: %v", err)
	}

	restApis := protectedResourcesOfType(template, "AWS::ApiGateway::RestApi")
	if len(restApis) != 1 {
		t.Fatalf("expected one AWS::ApiGateway::RestApi, got %d", len(restApis))
	}
	if disabled, _ := restApis[0]["DisableExecuteApiEndpoint"].(bool); !disabled {
		t.Fatalf("DisableExecuteApiEndpoint must be true, got %v", restApis[0]["DisableExecuteApiEndpoint"])
	}

	domains := protectedResourcesOfType(template, "AWS::ApiGateway::DomainName")
	if len(domains) != 1 {
		t.Fatalf("expected one AWS::ApiGateway::DomainName, got %d", len(domains))
	}
	if name, _ := domains[0]["DomainName"].(string); name != protectedOriginDomain {
		t.Fatalf("custom domain must be %s, got %v", protectedOriginDomain, domains[0]["DomainName"])
	}
	if mappings := protectedResourcesOfType(template, "AWS::ApiGateway::BasePathMapping"); len(mappings) != 1 {
		t.Fatalf("expected one BasePathMapping, got %d", len(mappings))
	}

	config := protectedDistributionConfig(t, template)
	origins := protectedOriginDomains(t, config)
	if len(origins) != 1 || origins[0] != protectedOriginDomain {
		t.Fatalf("the CloudFront origin must be the API custom domain %s, got %v", protectedOriginDomain, origins)
	}

	if len(protectedResourcesWithScope(template, "CLOUDFRONT")) != 1 {
		t.Fatalf("expected exactly one CLOUDFRONT-scope web ACL")
	}
	if len(protectedResourcesWithScope(template, "REGIONAL")) != 1 {
		t.Fatalf("expected exactly one REGIONAL-scope web ACL for a REST API")
	}

	associations := protectedResourcesOfType(template, "AWS::WAFv2::WebACLAssociation")
	if len(associations) != 1 {
		t.Fatalf("expected exactly one WAFv2 association, got %d", len(associations))
	}
	renderedArn, _ := json.Marshal(associations[0]["ResourceArn"])
	if !strings.Contains(string(renderedArn), "/restapis/") || !strings.Contains(string(renderedArn), "/stages/") {
		t.Fatalf("the association must target a REST API stage ARN, got %s", renderedArn)
	}
	if strings.Contains(string(renderedArn), "/apis/") {
		t.Fatalf("no association may target an API Gateway v2 /apis/.../stages/... ARN, got %s", renderedArn)
	}
	renderedAcl, _ := json.Marshal(associations[0]["WebACLArn"])
	if !strings.Contains(string(renderedAcl), "RegionalWebAcl") {
		t.Fatalf("the association must reference the REGIONAL-scope ACL, got %s", renderedAcl)
	}
}

// TestProtectedPublicApiRefusesRegionalAclOnHttpApi is rule 1's control: the
// forbidden shape is refused at synthesis, by name, and the refusal names the
// AWS semantics it comes from.
func TestProtectedPublicApiRefusesRegionalAclOnHttpApi(t *testing.T) {
	_, err := synthProtected(t, func(stack awscdk.Stack) {
		protectedBuildHttp(stack, func(props *AppTheoryProtectedPublicApiProps) {
			props.RegionalWaf = jsii.Bool(true)
		})
	})
	if err == nil {
		t.Fatalf("a regional WAF association on an HTTP API must be refused at synthesis")
	}
	message := err.Error()
	for _, want := range []string{
		"refuses props.regionalWaf on apiKind HTTP_API",
		"AWS WAFv2 has no regional association target for an API Gateway v2 HTTP API stage",
		"rule 1",
	} {
		if !strings.Contains(message, want) {
			t.Fatalf("refusal must name %q, got: %s", want, message)
		}
	}
}

// TestProtectedPublicApiRefusesExecuteApiOrigin is rule 2's control.
func TestProtectedPublicApiRefusesExecuteApiOrigin(t *testing.T) {
	_, err := synthProtected(t, func(stack awscdk.Stack) {
		protectedBuildHttp(stack, func(props *AppTheoryProtectedPublicApiProps) {
			props.OriginDomainName = jsii.String("a1b2c3d4e5.execute-api.us-east-1.amazonaws.com")
		})
	})
	if err == nil {
		t.Fatalf("an execute-api origin must be refused at synthesis")
	}
	message := err.Error()
	for _, want := range []string{
		"refuses props.originDomainName",
		"raw execute-api host",
		"rule 2",
	} {
		if !strings.Contains(message, want) {
			t.Fatalf("refusal must name %q, got: %s", want, message)
		}
	}
}

// TestProtectedPublicApiRefusesRegionalAclOnDistribution is rule 3's control.
func TestProtectedPublicApiRefusesRegionalAclOnDistribution(t *testing.T) {
	_, err := synthProtected(t, func(stack awscdk.Stack) {
		protectedBuildHttp(stack, func(props *AppTheoryProtectedPublicApiProps) {
			props.EdgeWebAclArn = jsii.String("arn:aws:wafv2:us-east-1:111111111111:regional/webacl/example/11111111-2222-3333-4444-555555555555")
		})
	})
	if err == nil {
		t.Fatalf("a REGIONAL-scope ACL ARN on a CloudFront distribution must be refused at synthesis")
	}
	message := err.Error()
	for _, want := range []string{
		"refuses props.edgeWebAclArn",
		"REGIONAL-scope web ACL, and a CloudFront distribution takes a CLOUDFRONT-scope one",
		"rule 3",
	} {
		if !strings.Contains(message, want) {
			t.Fatalf("refusal must name %q, got: %s", want, message)
		}
	}
}

// TestProtectedPublicApiBaselineRulesAreShipped proves the baseline the construct
// ships in Go is the M2 baseline: a per-IP rate cap of 2000 requests per
// five-minute window, then the four AWS managed rule groups, with the
// automation-affecting rules counting instead of refusing.
func TestProtectedPublicApiBaselineRulesAreShipped(t *testing.T) {
	template, err := synthProtected(t, func(stack awscdk.Stack) { protectedBuildHttp(stack, nil) })
	if err != nil {
		t.Fatalf("synthesize protected HTTP API: %v", err)
	}
	acls := protectedResourcesWithScope(template, "CLOUDFRONT")
	if len(acls) != 1 {
		t.Fatalf("expected one CLOUDFRONT-scope web ACL")
	}
	rules, ok := acls[0]["Rules"].([]interface{})
	if !ok {
		t.Fatalf("the edge web ACL carries no rules")
	}
	if len(rules) != 5 {
		t.Fatalf("the shipped baseline is five rules, got %d", len(rules))
	}
	rendered, _ := json.Marshal(rules)
	text := string(rendered)
	for _, want := range []string{
		"RateLimitPerIp",
		"\"Limit\":2000",
		"AggregateKeyType",
		`"AggregateKeyType":"IP"`,
		`"EvaluationWindowSec":300`,
		"AWSManagedRulesAmazonIpReputationList",
		"AWSManagedRulesCommonRuleSet",
		"AWSManagedRulesKnownBadInputsRuleSet",
		"AWSManagedRulesBotControlRuleSet",
		"NoUserAgent_HEADER",
		"CategoryAI",
		"SignalNonBrowserUserAgent",
	} {
		if !strings.Contains(text, want) {
			t.Fatalf("the baseline rules must carry %q, got %s", want, text)
		}
	}
}

// TestProtectedPublicApiRuleAdditionsAppendAfterBaseline is scenario 4 from the
// Go surface: an application adds its own rules without changing the baseline,
// and an addition that would change the baseline is refused by name.
func TestProtectedPublicApiRuleAdditionsAppendAfterBaseline(t *testing.T) {
	baselineOnly, err := synthProtected(t, func(stack awscdk.Stack) { protectedBuildHttp(stack, nil) })
	if err != nil {
		t.Fatalf("synthesize baseline-only protected HTTP API: %v", err)
	}
	withAdditions, err := synthProtected(t, func(stack awscdk.Stack) {
		protectedBuildHttp(stack, func(props *AppTheoryProtectedPublicApiProps) {
			props.RuleAdditions = &[]*AppTheoryProtectedApiRuleAddition{
				{
					Name:                 jsii.String("ApplicationBotControl"),
					Priority:             jsii.Number(5),
					ManagedRuleGroupName: jsii.String("AWSManagedRulesBotControlRuleSet"),
					Action:               AppTheoryProtectedApiRuleAction_COUNT,
				},
				{
					Name:           jsii.String("ApplicationRateCap"),
					Priority:       jsii.Number(6),
					RateLimitPerIp: jsii.Number(5000),
				},
			}
		})
	})
	if err != nil {
		t.Fatalf("synthesize protected HTTP API with additions: %v", err)
	}

	baselineRules, _ := protectedResourcesWithScope(baselineOnly, "CLOUDFRONT")[0]["Rules"].([]interface{})
	addedRules, _ := protectedResourcesWithScope(withAdditions, "CLOUDFRONT")[0]["Rules"].([]interface{})
	if len(baselineRules) != 5 || len(addedRules) != 7 {
		t.Fatalf("expected 5 baseline rules and 7 with additions, got %d and %d", len(baselineRules), len(addedRules))
	}
	for index := range baselineRules {
		want, _ := json.Marshal(baselineRules[index])
		got, _ := json.Marshal(addedRules[index])
		if string(want) != string(got) {
			t.Fatalf("baseline rule %d changed by an addition:\n want %s\n  got %s", index, want, got)
		}
	}
	rendered, _ := json.Marshal(addedRules[5:])
	if !strings.Contains(string(rendered), "ApplicationBotControl") || !strings.Contains(string(rendered), "ApplicationRateCap") {
		t.Fatalf("the additions must follow the baseline, got %s", rendered)
	}

	refusals := map[string]func(props *AppTheoryProtectedPublicApiProps){
		"collides with a shipped baseline rule": func(props *AppTheoryProtectedPublicApiProps) {
			props.RuleAdditions = &[]*AppTheoryProtectedApiRuleAddition{{
				Name:                 jsii.String("AWSManagedRulesCommonRuleSet"),
				Priority:             jsii.Number(9),
				ManagedRuleGroupName: jsii.String("AWSManagedRulesKnownBadInputsRuleSet"),
			}}
		},
		"is not greater than the baseline's highest priority": func(props *AppTheoryProtectedPublicApiProps) {
			props.RuleAdditions = &[]*AppTheoryProtectedApiRuleAddition{{
				Name:                 jsii.String("TooEarly"),
				Priority:             jsii.Number(2),
				ManagedRuleGroupName: jsii.String("AWSManagedRulesKnownBadInputsRuleSet"),
			}}
		},
		"tighter than the baseline's legitimate-journey budget": func(props *AppTheoryProtectedPublicApiProps) {
			props.RuleAdditions = &[]*AppTheoryProtectedApiRuleAddition{{
				Name:           jsii.String("TightCap"),
				Priority:       jsii.Number(5),
				RateLimitPerIp: jsii.Number(50),
			}}
		},
	}
	for want, mutate := range refusals {
		_, err := synthProtected(t, func(stack awscdk.Stack) { protectedBuildHttp(stack, mutate) })
		if err == nil {
			t.Fatalf("an addition that %s must be refused at synthesis", want)
		}
		if !strings.Contains(err.Error(), want) {
			t.Fatalf("refusal must name %q, got: %s", want, err.Error())
		}
	}
}

// TestProtectedPublicApiBindingSurfaceMatchesTypeScript proves the Go surface
// exposes the same inputs and outputs the TypeScript surface does: a missing
// prop is a kernel error naming the prop, and the returned construct carries the
// distribution, the API custom domain and the ACL it authored.
func TestProtectedPublicApiBindingSurfaceMatchesTypeScript(t *testing.T) {
	outdir := t.TempDir()
	app := awscdk.NewApp(&awscdk.AppProps{Outdir: jsii.String(outdir)})
	stack := awscdk.NewStack(app, jsii.String("Stack"), &awscdk.StackProps{
		Env: &awscdk.Environment{Account: jsii.String(protectedAccount), Region: jsii.String(protectedSynthRegion)},
	})
	api := NewAppTheoryHttpApi(stack, jsii.String("Api"), &AppTheoryHttpApiProps{Handler: protectedTestHandler(stack)})
	props := protectedBaseProps(stack)
	props.ApiKind = AppTheoryProtectedApiKind_HTTP_API
	props.HttpApi = api.Api()
	props.HttpStage = api.Stage()
	protected := NewAppTheoryProtectedPublicApi(stack, jsii.String("Protected"), props)

	if protected.Distribution() == nil {
		t.Fatalf("the construct must expose the distribution")
	}
	if protected.HttpApiDomain() == nil {
		t.Fatalf("the construct must expose the HTTP API custom domain")
	}
	if protected.EdgeWebAcl() == nil {
		t.Fatalf("the construct must expose the edge web ACL it authored")
	}
	if protected.EdgeWebAclArn() == nil {
		t.Fatalf("the construct must expose the edge web ACL ARN")
	}
	if protected.OriginDomainName() == nil || *protected.OriginDomainName() != protectedOriginDomain {
		t.Fatalf("the construct must report the origin domain it used")
	}
	if protected.RestApiDomain() != nil {
		t.Fatalf("an HTTP API protected construct must not report a REST API custom domain")
	}
	if protected.RegionalWafAssociation() != nil {
		t.Fatalf("an HTTP API protected construct must not produce a regional WAF association")
	}
	app.Synth(nil)
}

// TestProtectedPublicApiRefusesRegionalWafOnAppTheoryHttpApiAlone records the
// drift the construct exists to prevent: the API construct already refuses the
// regional association on its own, and the protected construct refuses the same
// intent a second time so a consumer cannot reach it through either surface.
func TestProtectedPublicApiRefusesRegionalWafOnAppTheoryHttpApiAlone(t *testing.T) {
	_, err := synthProtected(t, func(stack awscdk.Stack) {
		NewAppTheoryHttpApi(stack, jsii.String("Api"), &AppTheoryHttpApiProps{
			Handler: protectedTestHandler(stack),
			Waf:     jsii.Bool(true),
		})
	})
	if err == nil {
		t.Fatalf("AppTheoryHttpApi must refuse a regional WAF on an HTTP API")
	}
	if !strings.Contains(err.Error(), "does not support WAFv2 regional WebACL associations for API Gateway v2 HTTP APIs") {
		t.Fatalf("the API construct must name its refusal, got: %s", err.Error())
	}
}

// TestProtectedPublicApiParityTemplate emits the template this surface
// synthesizes for the parity fixture's canonical inputs, so the TypeScript
// surface and the Go surface can be compared on the same inputs
// (cdk/test/protected-public-api-parity.test.cjs).
//
// It writes nothing unless APPTHEORY_PROTECTED_API_PARITY_OUT names a path: the
// fixture sets it, an ordinary `go test ./...` leaves the test a no-op that only
// proves the stack still synthesizes.
func TestProtectedPublicApiParityTemplate(t *testing.T) {
	out := os.Getenv("APPTHEORY_PROTECTED_API_PARITY_OUT")
	outdir := t.TempDir()
	app := awscdk.NewApp(&awscdk.AppProps{Outdir: jsii.String(outdir)})
	stack := awscdk.NewStack(app, jsii.String("Stack"), &awscdk.StackProps{
		Env: &awscdk.Environment{Account: jsii.String(protectedAccount), Region: jsii.String(protectedSynthRegion)},
	})
	zone := protectedTestZone(stack)
	handler := awslambda.NewFunction(stack, jsii.String("Handler"), &awslambda.FunctionProps{
		Code:    awslambda.Code_FromInline(jsii.String(testHandlerInline)),
		Handler: jsii.String(testHandlerFileHandler),
		Runtime: awslambda.Runtime_NODEJS_24_X(),
	})
	api := NewAppTheoryHttpApi(stack, jsii.String("Api"), &AppTheoryHttpApiProps{Handler: handler})
	NewAppTheoryProtectedPublicApi(stack, jsii.String("Protected"), &AppTheoryProtectedPublicApiProps{
		ApiKind:           AppTheoryProtectedApiKind_HTTP_API,
		HttpApi:           api.Api(),
		HttpStage:         api.Stage(),
		OriginDomainName:  jsii.String(protectedOriginDomain),
		OriginHostedZone:  zone,
		PublicDomainNames: &[]*string{jsii.String(protectedPublicDomain)},
		OriginCertificate: awscertificatemanager.Certificate_FromCertificateArn(stack, jsii.String("OriginCertificate"), jsii.String(testOriginCertificate)),
		ViewerCertificate: awscertificatemanager.Certificate_FromCertificateArn(stack, jsii.String("ViewerCertificate"), jsii.String(testViewerCertificate)),
		NamePrefix:        jsii.String("example"),
		RuleAdditions: &[]*AppTheoryProtectedApiRuleAddition{
			{
				Name:                 jsii.String("ApplicationBotControl"),
				Priority:             jsii.Number(5),
				ManagedRuleGroupName: jsii.String("AWSManagedRulesBotControlRuleSet"),
				Action:               AppTheoryProtectedApiRuleAction_COUNT,
			},
			{
				Name:           jsii.String("ApplicationRateCap"),
				Priority:       jsii.Number(6),
				RateLimitPerIp: jsii.Number(5000),
			},
		},
	})
	app.Synth(nil)
	if out == "" {
		return
	}
	data, err := os.ReadFile(filepath.Join(outdir, "Stack.template.json"))
	if err != nil {
		t.Fatalf("read synthesized template: %v", err)
	}
	if err := os.WriteFile(out, data, 0o600); err != nil {
		t.Fatalf("write parity template: %v", err)
	}
}

// TestProtectedPublicApiDecisionLogIsAuthoredWithTheAcl proves the Go surface
// gets the ACL's decision log with the ACL: a group named for the WAF
// destination prefix, the delivery policy the WAF service needs, and a
// logging configuration whose redaction keeps credentials out of a year-long
// retained group.
func TestProtectedPublicApiDecisionLogIsAuthoredWithTheAcl(t *testing.T) {
	template, err := synthProtected(t, func(stack awscdk.Stack) { protectedBuildHttp(stack, nil) })
	if err != nil {
		t.Fatalf("synthesize protected HTTP API: %v", err)
	}
	configurations := protectedResourcesOfType(template, "AWS::WAFv2::LoggingConfiguration")
	if len(configurations) != 1 {
		t.Fatalf("expected exactly one WAF logging configuration, got %d", len(configurations))
	}
	rendered, _ := json.Marshal(configurations[0])
	text := string(rendered)
	for _, want := range []string{
		"authorization",
		"proxy-authorization",
		"cookie",
		"x-api-key",
		"x-amz-security-token",
		"UriPath",
		"QueryString",
		"EdgeWebAcl",
	} {
		if !strings.Contains(text, want) {
			t.Fatalf("the decision log must carry %q, got %s", want, text)
		}
	}
	groups := protectedResourcesOfType(template, "AWS::Logs::LogGroup")
	if len(groups) != 1 {
		t.Fatalf("expected exactly one WAF log group, got %d", len(groups))
	}
	if name, _ := groups[0]["LogGroupName"].(string); name != "aws-waf-logs-example-edge" {
		t.Fatalf("the WAF log group name must carry the aws-waf-logs- prefix, got %v", groups[0]["LogGroupName"])
	}
	if retention, _ := groups[0]["RetentionInDays"].(float64); retention != 365 {
		t.Fatalf("the WAF log group must retain a year, got %v", groups[0]["RetentionInDays"])
	}
	policies := protectedResourcesOfType(template, "AWS::Logs::ResourcePolicy")
	if len(policies) != 1 {
		t.Fatalf("expected exactly one delivery resource policy, got %d", len(policies))
	}
	policy, _ := json.Marshal(policies[0])
	if !strings.Contains(string(policy), "delivery.logs.amazonaws.com") {
		t.Fatalf("the delivery policy must name the WAF log delivery principal, got %s", policy)
	}
}

// TestProtectedPublicApiBaselineIsReadableFromGo proves the Go surface can read
// the reviewed baseline and the legitimate-journey budget it inherits, so a
// consumer does not have to guess either.
func TestProtectedPublicApiBaselineIsReadableFromGo(t *testing.T) {
	rulesPtr := AppTheoryProtectedPublicApi_BaselineRules()
	if rulesPtr == nil || len(*rulesPtr) != 5 {
		t.Fatalf("the shipped baseline is five rules, got %v", rulesPtr)
	}
	rules := *rulesPtr
	wantNames := []string{
		"RateLimitPerIp",
		"AWSManagedRulesAmazonIpReputationList",
		"AWSManagedRulesCommonRuleSet",
		"AWSManagedRulesKnownBadInputsRuleSet",
		"AWSManagedRulesBotControlRuleSet",
	}
	for index, rule := range rules {
		if rule.Name == nil || *rule.Name != wantNames[index] {
			t.Fatalf("baseline rule %d must be %s, got %v", index, wantNames[index], rule.Name)
		}
		if rule.SourceRecord == nil || !strings.Contains(*rule.SourceRecord, "M2") {
			t.Fatalf("baseline rule %s must name the M2 record it comes from", wantNames[index])
		}
	}
	if rules[0].RateLimitPerIp == nil || *rules[0].RateLimitPerIp != 2000 {
		t.Fatalf("the baseline's per-IP cap must be 2000, got %v", rules[0].RateLimitPerIp)
	}

	budget := AppTheoryProtectedPublicApi_JourneyBudget()
	if budget == nil {
		t.Fatalf("the construct must expose the legitimate-journey budget")
	}
	if budget.RequestsPerWindowPerIp == nil || *budget.RequestsPerWindowPerIp != 2000 {
		t.Fatalf("the budget's per-IP cap must be 2000")
	}
	if budget.WindowSeconds == nil || *budget.WindowSeconds != 300 {
		t.Fatalf("the budget's window must be 300 seconds")
	}
	if budget.StageThrottlingRatePerSecond == nil || *budget.StageThrottlingRatePerSecond != 300 {
		t.Fatalf("the recorded stage rate bound must be 300")
	}
	if budget.StageThrottlingBurst == nil || *budget.StageThrottlingBurst != 600 {
		t.Fatalf("the recorded stage burst bound must be 600")
	}
	if budget.SourceRecord == nil || !strings.Contains(*budget.SourceRecord, "self-DoS") {
		t.Fatalf("the budget must name the record it comes from")
	}
}

// TestProtectedPublicApiRulesTwoAndThreeNegativeControls records the drift the
// rules exist to prevent from the Go surface: the forbidden shape synthesizes in
// raw CDK through the same kernel, and the construct refuses the same intent.
func TestProtectedPublicApiRulesTwoAndThreeNegativeControls(t *testing.T) {
	// Rule 2: a CloudFront distribution whose origin is a raw execute-api host.
	raw, err := synthProtected(t, func(stack awscdk.Stack) {
		awswafv2.NewCfnWebACL(stack, jsii.String("RawRegionalAcl"), &awswafv2.CfnWebACLProps{
			Scope:         jsii.String("REGIONAL"),
			DefaultAction: &awswafv2.CfnWebACL_DefaultActionProperty{Allow: &awswafv2.CfnWebACL_AllowActionProperty{}},
			VisibilityConfig: &awswafv2.CfnWebACL_VisibilityConfigProperty{
				CloudWatchMetricsEnabled: jsii.Bool(true),
				MetricName:               jsii.String("raw"),
				SampledRequestsEnabled:   jsii.Bool(true),
			},
		})
		awscloudfront.NewDistribution(stack, jsii.String("RawDistribution"), &awscloudfront.DistributionProps{
			DefaultBehavior: &awscloudfront.BehaviorOptions{
				Origin: awscloudfrontorigins.NewHttpOrigin(jsii.String("a1b2c3d4e5.execute-api.us-east-1.amazonaws.com"), &awscloudfrontorigins.HttpOriginProps{
					ProtocolPolicy: awscloudfront.OriginProtocolPolicy_HTTPS_ONLY,
				}),
				ViewerProtocolPolicy: awscloudfront.ViewerProtocolPolicy_REDIRECT_TO_HTTPS,
			},
		})
	})
	if err != nil {
		t.Fatalf("the forbidden shape must synthesize in raw CDK: %v", err)
	}
	config := protectedDistributionConfig(t, raw)
	origins := protectedOriginDomains(t, config)
	if len(origins) != 1 || !strings.Contains(origins[0], "execute-api") {
		t.Fatalf("raw CDK must synthesize the execute-api origin this rule refuses, got %v", origins)
	}

	_, err = synthProtected(t, func(stack awscdk.Stack) {
		protectedBuildHttp(stack, func(props *AppTheoryProtectedPublicApiProps) {
			props.OriginDomainName = jsii.String("a1b2c3d4e5.execute-api.us-east-1.amazonaws.com")
		})
	})
	if err == nil || !strings.Contains(err.Error(), "rule 2") {
		t.Fatalf("the construct must refuse the same shape by name, got %v", err)
	}

	// Rule 3: a REGIONAL-scope ACL on a distribution.
	rawRegional, err := synthProtected(t, func(stack awscdk.Stack) {
		acl := awswafv2.NewCfnWebACL(stack, jsii.String("RawRegionalAcl"), &awswafv2.CfnWebACLProps{
			Scope:         jsii.String("REGIONAL"),
			DefaultAction: &awswafv2.CfnWebACL_DefaultActionProperty{Allow: &awswafv2.CfnWebACL_AllowActionProperty{}},
			VisibilityConfig: &awswafv2.CfnWebACL_VisibilityConfigProperty{
				CloudWatchMetricsEnabled: jsii.Bool(true),
				MetricName:               jsii.String("raw"),
				SampledRequestsEnabled:   jsii.Bool(true),
			},
		})
		awscloudfront.NewDistribution(stack, jsii.String("RawDistribution"), &awscloudfront.DistributionProps{
			DefaultBehavior: &awscloudfront.BehaviorOptions{
				Origin:               awscloudfrontorigins.NewHttpOrigin(jsii.String(protectedOriginDomain), nil),
				ViewerProtocolPolicy: awscloudfront.ViewerProtocolPolicy_REDIRECT_TO_HTTPS,
			},
			WebAclId: acl.AttrArn(),
		})
	})
	if err != nil {
		t.Fatalf("the forbidden shape must synthesize in raw CDK: %v", err)
	}
	if len(protectedResourcesWithScope(rawRegional, "CLOUDFRONT")) != 0 {
		t.Fatalf("the raw shape's ACL must be REGIONAL-scope, which a distribution must not carry")
	}

	_, err = synthProtected(t, func(stack awscdk.Stack) {
		protectedBuildHttp(stack, func(props *AppTheoryProtectedPublicApiProps) {
			props.EdgeWebAclArn = jsii.String("arn:aws:wafv2:us-east-1:111111111111:regional/webacl/example/11111111-2222-3333-4444-555555555555")
		})
	})
	if err == nil || !strings.Contains(err.Error(), "rule 3") {
		t.Fatalf("the construct must refuse the same shape by name, got %v", err)
	}
}
