// Package protectedapihttpsynth is the Go half of the protected public HTTP API
// example: the same stack the TypeScript example builds, assembled through the
// Go binding of AppTheoryProtectedPublicApi and synthesized to a template the
// test asserts the protected shape on.
//
// It is a Go test module rather than a Go CDK app because the examples harness
// has no row that runs a Go CDK application; the TypeScript half of this example
// runs in the harness's `cdk-synth-all` row. Evidence class: local synth only —
// no deploy, no AWS call.
package protectedapihttpsynth

import (
	"github.com/aws/aws-cdk-go/awscdk/v2"
	"github.com/aws/aws-cdk-go/awscdk/v2/awslambda"
	"github.com/aws/aws-cdk-go/awscdk/v2/awsroute53"
	"github.com/aws/jsii-runtime-go"

	apptheory "github.com/theory-cloud/apptheory/cdk-go/apptheorycdk/v7"
)

const (
	// PublicZoneName is the hosted zone the example owns.
	PublicZoneName = "example.com"
	// OriginDomainName is the API custom domain CloudFront calls.
	OriginDomainName = "api-origin.example.com"
	// PublicDomainName is the name viewers use.
	PublicDomainName = "api.example.com"
	// StackID is the synthesized stack's id, and so its template's name.
	StackID = "AppTheoryProtectedPublicApiHttpExample"
)

// SynthProtectedHttpApi assembles the protected public HTTP API stack the
// TypeScript example builds and synthesizes it into outdir. It returns the
// template's path.
func SynthProtectedHttpApi(outdir string) string {
	app := awscdk.NewApp(&awscdk.AppProps{Outdir: jsii.String(outdir)})
	stack := awscdk.NewStack(app, jsii.String(StackID), nil)

	zone := awsroute53.NewPublicHostedZone(stack, jsii.String("PublicZone"), &awsroute53.PublicHostedZoneProps{
		ZoneName: jsii.String(PublicZoneName),
	})

	handler := awslambda.NewFunction(stack, jsii.String("Handler"), &awslambda.FunctionProps{
		Runtime: awslambda.Runtime_NODEJS_24_X(),
		Handler: jsii.String("index.handler"),
		Code:    awslambda.Code_FromInline(jsii.String("exports.handler = async () => ({ statusCode: 204 });")),
	})

	api := apptheory.NewAppTheoryHttpApi(stack, jsii.String("Api"), &apptheory.AppTheoryHttpApiProps{
		Handler: handler,
	})

	apptheory.NewAppTheoryProtectedPublicApi(stack, jsii.String("ProtectedApi"), &apptheory.AppTheoryProtectedPublicApiProps{
		ApiKind:           apptheory.AppTheoryProtectedApiKind_HTTP_API,
		HttpApi:           api.Api(),
		HttpStage:         api.Stage(),
		OriginDomainName:  jsii.String(OriginDomainName),
		OriginHostedZone:  zone,
		PublicDomainNames: &[]*string{jsii.String(PublicDomainName)},
		NamePrefix:        jsii.String("example-protected-http-api"),
		RuleAdditions: &[]*apptheory.AppTheoryProtectedApiRuleAddition{
			{
				Name:                 jsii.String("ExampleAnonymousIpList"),
				Priority:             jsii.Number(5),
				ManagedRuleGroupName: jsii.String("AWSManagedRulesAnonymousIpList"),
				Action:               apptheory.AppTheoryProtectedApiRuleAction_BLOCK,
			},
		},
	})

	app.Synth(nil)
	return outdir + "/" + StackID + ".template.json"
}
