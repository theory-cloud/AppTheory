package apptheorycdk

import (
	"github.com/aws/aws-cdk-go/awscdk/v2/awsapigateway"
	"github.com/aws/aws-cdk-go/awscdk/v2/awsapigatewayv2"
	"github.com/aws/aws-cdk-go/awscdk/v2/awscertificatemanager"
	"github.com/aws/aws-cdk-go/awscdk/v2/awsroute53"
)

type AppTheoryProtectedPublicApiProps struct {
	// Which API this construct protects.
	//
	// Required: the two kinds take different
	// AWS shapes, so an unstated kind cannot be inferred safely.
	ApiKind AppTheoryProtectedApiKind `field:"required" json:"apiKind" yaml:"apiKind"`
	// The API Gateway custom domain name — and the CloudFront origin host.
	//
	// This is the name the API answers on and the name CloudFront calls. It must
	// be a domain the consumer controls; a raw `execute-api` host is refused at
	// synthesis.
	OriginDomainName *string `field:"required" json:"originDomainName" yaml:"originDomainName"`
	// The hosted zone that holds the origin domain's record onto API Gateway.
	OriginHostedZone awsroute53.IHostedZone `field:"required" json:"originHostedZone" yaml:"originHostedZone"`
	// The public domain names viewers use — the distribution's aliases.
	PublicDomainNames *[]*string `field:"required" json:"publicDomainNames" yaml:"publicDomainNames"`
	// Comment for the CloudFront distribution.
	// Default: "AppTheory protected public API <first public domain>".
	//
	Comment *string `field:"optional" json:"comment" yaml:"comment"`
	// An existing CLOUDFRONT-scope web ACL ARN to attach to the distribution.
	//
	// The ARN must be a WAFv2 web ACL ARN of the CLOUDFRONT scope —
	// `arn:<partition>:wafv2:us-east-1:<account>:global/webacl/<name>/<id>` — and
	// every other value is refused at synthesis, a REGIONAL-scope ARN included: a
	// CloudFront distribution takes a CLOUDFRONT-scope ACL. A consumer that
	// supplies an ARN takes responsibility for its rule set, which is why
	// supplying one is the consumer's explicit choice and not a default.
	// Default: the construct creates the CLOUDFRONT-scope ACL from the shipped
	// baseline.
	//
	EdgeWebAclArn *string `field:"optional" json:"edgeWebAclArn" yaml:"edgeWebAclArn"`
	// The HTTP API (API Gateway v2) to protect. Required when `apiKind` is `HTTP_API`.
	//
	// The construct sets `DisableExecuteApiEndpoint: true` on the API's
	// `AWS::ApiGatewayV2::Api` as a property override — the API is already
	// constructed when the construct runs — and proves the emitted template
	// carries it at synthesis, so the API's `execute-api` default endpoint is off
	// and the API answers only its custom domain. `AppTheoryMcpServer`'s
	// attach-mode `originReachability: DISABLED` proof reads the same emitted
	// property, so a consumer composes the two with nothing of its own.
	HttpApi awsapigatewayv2.IHttpApi `field:"optional" json:"httpApi" yaml:"httpApi"`
	// The HTTP API stage the custom-domain mapping targets.
	// Default: the HTTP API's default stage.
	//
	HttpStage awsapigatewayv2.IStage `field:"optional" json:"httpStage" yaml:"httpStage"`
	// Prefix for the web ACL names and the metric names this construct authors.
	// Default: "apptheory-protected-public-api".
	//
	NamePrefix *string `field:"optional" json:"namePrefix" yaml:"namePrefix"`
	// The regional certificate the API custom domain presents, covering `originDomainName`.
	// Default: the construct creates one and validates it by DNS in
	// `props.originHostedZone`
	//
	OriginCertificate awscertificatemanager.ICertificate `field:"optional" json:"originCertificate" yaml:"originCertificate"`
	// The hosted zone that holds the public aliases.
	// Default: props.originHostedZone
	//
	PublicHostedZone awsroute53.IHostedZone `field:"optional" json:"publicHostedZone" yaml:"publicHostedZone"`
	// Whether the construct associates a REGIONAL-scope web ACL with the API Gateway stage.
	//
	// For `REST_API` the answer is the shape: the construct creates the
	// REGIONAL-scope ACL from the shipped baseline and associates it with the
	// REST stage, and `false` is refused.
	//
	// For `HTTP_API` any truthy value is refused at synthesis: an API Gateway v2
	// HTTP API stage is not a supported regional WAFv2 association target, so no
	// code path of this construct can produce that association. Leaving it unset
	// authors no regional ACL at all; the distribution's CLOUDFRONT-scope ACL is
	// authored either way.
	// Default: - `REST_API` always authors the REGIONAL-scope ACL and its stage
	// association, so `false` is refused; `HTTP_API` authors no regional ACL when
	// the prop is unset, and any truthy value is refused.
	//
	RegionalWaf *bool `field:"optional" json:"regionalWaf" yaml:"regionalWaf"`
	// The REST API (API Gateway v1) to protect. Required when `apiKind` is `REST_API`.
	//
	// The construct sets `DisableExecuteApiEndpoint: true` on the API's
	// `AWS::ApiGateway::RestApi` as a property override and proves the emitted
	// template carries it at synthesis.
	RestApi awsapigateway.RestApi `field:"optional" json:"restApi" yaml:"restApi"`
	// The REST API stage the base-path mapping targets.
	// Default: the REST API's deployment stage.
	//
	RestStage awsapigateway.Stage `field:"optional" json:"restStage" yaml:"restStage"`
	// Application-specific rules added on top of the shipped baseline.
	//
	// Additions are strictly additive: the baseline cannot be renamed,
	// re-prioritised, replaced or removed, and an addition cannot tighten the
	// baseline's per-IP cap below the legitimate-journey budget.
	RuleAdditions *[]*AppTheoryProtectedApiRuleAddition `field:"optional" json:"ruleAdditions" yaml:"ruleAdditions"`
	// The `us-east-1` certificate the distribution presents to viewers, covering `props.publicDomainNames`.
	//
	// A CloudFront viewer certificate lives in `us-east-1`, and this construct
	// synthesizes for `us-east-1` only: a stack in any other region is refused at
	// synthesis whether or not this prop is supplied, because the CLOUDFRONT-scope
	// web ACL the distribution takes lives in `us-east-1` too. Supplying a
	// certificate chooses the certificate; it does not make another region viable.
	// Default: the construct creates one and validates it by DNS in
	// `props.publicHostedZone`, in the stack's own `us-east-1` region
	//
	ViewerCertificate awscertificatemanager.ICertificate `field:"optional" json:"viewerCertificate" yaml:"viewerCertificate"`
}
