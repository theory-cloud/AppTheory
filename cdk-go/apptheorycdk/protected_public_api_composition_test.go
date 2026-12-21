package apptheorycdk

import (
	"strings"
	"testing"

	awscdk "github.com/aws/aws-cdk-go/awscdk/v2"
	"github.com/aws/aws-cdk-go/awscdk/v2/awscloudfront"
	"github.com/aws/aws-cdk-go/awscdk/v2/awscloudfrontorigins"
	"github.com/aws/aws-cdk-go/awscdk/v2/awswafv2"
	"github.com/aws/jsii-runtime-go"
)

// The construct fronts the API and only the API: one origin, the API's custom
// domain, behind the default cache behavior. A mixed-origin site composes in
// front of it — the site distribution keeps its own origins and routes its API
// paths at the name the construct owns (docs/cdk/protected-public-api.md). This
// test is the composition's control from the Go surface, so the documented
// composition is not a TypeScript-only claim:
// cdk/test/protected-public-api-composition.test.cjs asserts the same facts
// from the other surface.
//
// Evidence class: local synth only. No deploy, no AWS call, no WAFv2
// evaluation.
func TestProtectedPublicApiComposesWithASiteDistribution(t *testing.T) {
	template, err := synthProtected(t, func(stack awscdk.Stack) {
		api := NewAppTheoryHttpApi(stack, jsii.String("Api"), &AppTheoryHttpApiProps{Handler: protectedTestHandler(stack)})
		props := protectedBaseProps(stack)
		props.ApiKind = AppTheoryProtectedApiKind_HTTP_API
		props.HttpApi = api.Api()
		props.HttpStage = api.Stage()
		protectedAPI := NewAppTheoryProtectedPublicApi(stack, jsii.String("Protected"), props)

		// The site's own edge: a CLOUDFRONT-scope ACL from the same shipped
		// baseline, and a distribution whose default behavior is the site's SSR
		// origin while its API behavior dials the name the construct owns.
		siteACL := awswafv2.NewCfnWebACL(stack, jsii.String("SiteAcl"), &awswafv2.CfnWebACLProps{
			Name:          jsii.String("example-site"),
			Scope:         jsii.String("CLOUDFRONT"),
			DefaultAction: &awswafv2.CfnWebACL_DefaultActionProperty{Allow: &awswafv2.CfnWebACL_AllowActionProperty{}},
			Rules:         &[]interface{}{},
			VisibilityConfig: &awswafv2.CfnWebACL_VisibilityConfigProperty{
				CloudWatchMetricsEnabled: jsii.Bool(true),
				MetricName:               jsii.String("exampleSite"),
				SampledRequestsEnabled:   jsii.Bool(true),
			},
		})

		awscloudfront.NewDistribution(stack, jsii.String("SiteDistribution"), &awscloudfront.DistributionProps{
			DefaultBehavior: &awscloudfront.BehaviorOptions{
				Origin: awscloudfrontorigins.NewHttpOrigin(jsii.String("ssr-origin.example.com"), &awscloudfrontorigins.HttpOriginProps{
					ProtocolPolicy: awscloudfront.OriginProtocolPolicy_HTTPS_ONLY,
				}),
				ViewerProtocolPolicy: awscloudfront.ViewerProtocolPolicy_REDIRECT_TO_HTTPS,
				CachePolicy:          awscloudfront.CachePolicy_CACHING_DISABLED(),
			},
			AdditionalBehaviors: &map[string]*awscloudfront.BehaviorOptions{
				"/api/*": {
					Origin: awscloudfrontorigins.NewHttpOrigin(protectedAPI.OriginDomainName(), &awscloudfrontorigins.HttpOriginProps{
						ProtocolPolicy: awscloudfront.OriginProtocolPolicy_HTTPS_ONLY,
					}),
					ViewerProtocolPolicy: awscloudfront.ViewerProtocolPolicy_REDIRECT_TO_HTTPS,
					CachePolicy:          awscloudfront.CachePolicy_CACHING_DISABLED(),
					OriginRequestPolicy:  awscloudfront.OriginRequestPolicy_ALL_VIEWER_EXCEPT_HOST_HEADER(),
				},
			},
			WebAclId: siteACL.AttrArn(),
		})
	})
	if err != nil {
		t.Fatalf("the composed stack must synthesize: %v", err)
	}

	// Rule 2: the API answers only its custom domain.
	apis := protectedResourcesOfType(template, "AWS::ApiGatewayV2::Api")
	if len(apis) != 1 || apis[0]["DisableExecuteApiEndpoint"] != true {
		t.Fatalf("the composition must keep the API's default endpoint off: %+v", apis)
	}
	domains := protectedResourcesOfType(template, "AWS::ApiGatewayV2::DomainName")
	if len(domains) != 1 || domains[0]["DomainName"] != protectedOriginDomain {
		t.Fatalf("the composition must author one API custom domain named %s: %+v", protectedOriginDomain, domains)
	}

	// The site distribution's API behavior dials that name, and no origin
	// anywhere in the composition is a raw execute-api host.
	distributions := protectedResourcesOfType(template, "AWS::CloudFront::Distribution")
	if len(distributions) != 2 {
		t.Fatalf("the composition authors the API front and the site front, got %d distributions", len(distributions))
	}
	dialedProtectedOrigin := false
	for _, distribution := range distributions {
		config, _ := distribution["DistributionConfig"].(map[string]interface{})
		origins, _ := config["Origins"].([]interface{})
		for _, origin := range origins {
			entry, _ := origin.(map[string]interface{})
			domain := protectedContractFlat(entry["DomainName"])
			if strings.Contains(domain, ".execute-api.") {
				t.Fatalf("a composed origin must not be a raw execute-api host: %s", domain)
			}
			if domain == protectedOriginDomain {
				dialedProtectedOrigin = true
			}
		}
		if config["WebACLId"] == nil {
			t.Fatal("every composed distribution must carry a web ACL (rule 3)")
		}
	}
	if !dialedProtectedOrigin {
		t.Fatalf("no composed origin dials the construct's origin domain %s", protectedOriginDomain)
	}

	// Rule 3 and rule 1: every ACL is CLOUDFRONT-scope and an HTTP API stage has
	// no regional association.
	if acls := protectedResourcesWithScope(template, "CLOUDFRONT"); len(acls) < 2 {
		t.Fatalf("each edge's CLOUDFRONT-scope ACL must be authored, got %d", len(acls))
	}
	if acls := protectedResourcesWithScope(template, "REGIONAL"); len(acls) != 0 {
		t.Fatalf("rule 1: an HTTP API composition authors no REGIONAL-scope ACL, got %d", len(acls))
	}
	if associations := protectedResourcesOfType(template, "AWS::WAFv2::WebACLAssociation"); len(associations) != 0 {
		t.Fatalf("rule 1: an HTTP API composition authors no web ACL association, got %d", len(associations))
	}
}
