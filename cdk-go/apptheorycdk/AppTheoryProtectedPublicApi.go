package apptheorycdk

import (
	_jsii_ "github.com/aws/jsii-runtime-go/runtime"
	_init_ "github.com/theory-cloud/apptheory/cdk-go/apptheorycdk/v7/jsii"

	"github.com/aws/aws-cdk-go/awscdk/v2/awsapigateway"
	"github.com/aws/aws-cdk-go/awscdk/v2/awsapigatewayv2"
	"github.com/aws/aws-cdk-go/awscdk/v2/awscloudfront"
	"github.com/aws/aws-cdk-go/awscdk/v2/awswafv2"
	"github.com/aws/constructs-go/constructs/v10"
	"github.com/theory-cloud/apptheory/cdk-go/apptheorycdk/v7/internal"
)

// A protected public API: API Gateway behind CloudFront, with the entry point the platform requires and the web ACLs AWS actually accepts.
//
// The construct encodes the three AWS rules the 2026-12-17 M2 lab deploy found
// the applications re-deriving. Each is a control the construct ships, so a
// forbidden shape is refused at synthesis by name instead of at deploy time:
//
//  1. AWS WAFv2 cannot associate a regional web ACL with an API Gateway HTTP API
//     stage. The regional targets are ALB, REST API (`/restapis/…`), AppSync,
//     Cognito user pools, App Runner, Verified Access and Amplify. A `REST_API`
//     gets a REGIONAL-scope ACL and its stage association; a `HTTP_API` gets
//     neither, and no code path here can produce one.
//  2. A public API with its default endpoint disabled answers only its API
//     Gateway custom domain name, so the CloudFront origin is that custom domain
//     — never a raw `execute-api` host, which answers 404 on every route.
//  3. A CloudFront distribution takes a CLOUDFRONT-scope ACL; a REST API stage
//     takes a REGIONAL-scope one. A regional ARN is refused on the distribution.
//
// Inputs: the API (HTTP or REST) and its stage, the public domain(s) behind
// CloudFront, the origin domain and its hosted zone, the certificate (or the
// inputs to make one), and the rule additions.
//
// Outputs: the distribution, the API custom domain, and the web ACL(s).
type AppTheoryProtectedPublicApi interface {
	constructs.Construct
	// The CloudFront distribution viewers reach.
	Distribution() awscloudfront.Distribution
	// The CLOUDFRONT-scope web ACL attached to the distribution.
	//
	// Absent when the
	// consumer supplied `edgeWebAclArn`.
	EdgeWebAcl() awswafv2.CfnWebACL
	// The ARN of the CLOUDFRONT-scope web ACL the distribution carries.
	//
	// A consumer
	// supplied `props.edgeWebAclArn` is emitted trimmed of surrounding whitespace.
	EdgeWebAclArn() *string
	// The API custom domain, a construct of the API's own kind: an `AppTheoryApiDomain` for an HTTP API, or the REST API's `IPublicApiDomain`.
	HttpApiDomain() awsapigatewayv2.DomainName
	// The tree node.
	Node() constructs.Node
	// The CloudFront origin host: the API custom domain name.
	OriginDomainName() *string
	// The REST API stage's web ACL association.
	//
	// Absent for a `HTTP_API`.
	RegionalWafAssociation() awswafv2.CfnWebACLAssociation
	// The REGIONAL-scope web ACL for a `REST_API` stage.
	//
	// Absent for a `HTTP_API`,
	// which has no such association.
	RegionalWebAcl() awswafv2.CfnWebACL
	// The REST API's custom domain (and base-path mapping target), for a `REST_API`.
	RestApiDomain() awsapigateway.DomainName
	// Returns a string representation of this construct.
	ToString() *string
	// Applies one or more mixins to this construct.
	//
	// Mixins are applied in order. The list of constructs is captured at the
	// start of the call, so constructs added by a mixin will not be visited.
	// Use multiple `with()` calls if subsequent mixins should apply to added
	// constructs.
	//
	// Returns: This construct for chaining.
	With(mixins ...constructs.IMixin) constructs.IConstruct
}

// The jsii proxy struct for AppTheoryProtectedPublicApi
type jsiiProxy_AppTheoryProtectedPublicApi struct {
	internal.Type__constructsConstruct
}

func (j *jsiiProxy_AppTheoryProtectedPublicApi) Distribution() awscloudfront.Distribution {
	var returns awscloudfront.Distribution
	_jsii_.Get(
		j,
		"distribution",
		&returns,
	)
	return returns
}

func (j *jsiiProxy_AppTheoryProtectedPublicApi) EdgeWebAcl() awswafv2.CfnWebACL {
	var returns awswafv2.CfnWebACL
	_jsii_.Get(
		j,
		"edgeWebAcl",
		&returns,
	)
	return returns
}

func (j *jsiiProxy_AppTheoryProtectedPublicApi) EdgeWebAclArn() *string {
	var returns *string
	_jsii_.Get(
		j,
		"edgeWebAclArn",
		&returns,
	)
	return returns
}

func (j *jsiiProxy_AppTheoryProtectedPublicApi) HttpApiDomain() awsapigatewayv2.DomainName {
	var returns awsapigatewayv2.DomainName
	_jsii_.Get(
		j,
		"httpApiDomain",
		&returns,
	)
	return returns
}

func (j *jsiiProxy_AppTheoryProtectedPublicApi) Node() constructs.Node {
	var returns constructs.Node
	_jsii_.Get(
		j,
		"node",
		&returns,
	)
	return returns
}

func (j *jsiiProxy_AppTheoryProtectedPublicApi) OriginDomainName() *string {
	var returns *string
	_jsii_.Get(
		j,
		"originDomainName",
		&returns,
	)
	return returns
}

func (j *jsiiProxy_AppTheoryProtectedPublicApi) RegionalWafAssociation() awswafv2.CfnWebACLAssociation {
	var returns awswafv2.CfnWebACLAssociation
	_jsii_.Get(
		j,
		"regionalWafAssociation",
		&returns,
	)
	return returns
}

func (j *jsiiProxy_AppTheoryProtectedPublicApi) RegionalWebAcl() awswafv2.CfnWebACL {
	var returns awswafv2.CfnWebACL
	_jsii_.Get(
		j,
		"regionalWebAcl",
		&returns,
	)
	return returns
}

func (j *jsiiProxy_AppTheoryProtectedPublicApi) RestApiDomain() awsapigateway.DomainName {
	var returns awsapigateway.DomainName
	_jsii_.Get(
		j,
		"restApiDomain",
		&returns,
	)
	return returns
}

func NewAppTheoryProtectedPublicApi(scope constructs.Construct, id *string, props *AppTheoryProtectedPublicApiProps) AppTheoryProtectedPublicApi {
	_init_.Initialize()

	if err := validateNewAppTheoryProtectedPublicApiParameters(scope, id, props); err != nil {
		panic(err)
	}
	j := jsiiProxy_AppTheoryProtectedPublicApi{}

	_jsii_.Create(
		"@theory-cloud/apptheory-cdk.AppTheoryProtectedPublicApi",
		[]interface{}{scope, id, props},
		&j,
	)

	return &j
}

func NewAppTheoryProtectedPublicApi_Override(a AppTheoryProtectedPublicApi, scope constructs.Construct, id *string, props *AppTheoryProtectedPublicApiProps) {
	_init_.Initialize()

	_jsii_.Create(
		"@theory-cloud/apptheory-cdk.AppTheoryProtectedPublicApi",
		[]interface{}{scope, id, props},
		a,
	)
}

// The M2 rule baseline every protected public API ships, in evaluation order, with the record each rule comes from.
//
// Read-only: it is the specification a consumer inherits, not a knob. A
// consumer that needs different rules grows the baseline through the contract;
// additions append after it through `props.ruleAdditions`.
func AppTheoryProtectedPublicApi_BaselineRules() *[]*AppTheoryProtectedApiBaselineRule {
	_init_.Initialize()

	var returns *[]*AppTheoryProtectedApiBaselineRule

	_jsii_.StaticInvoke(
		"@theory-cloud/apptheory-cdk.AppTheoryProtectedPublicApi",
		"baselineRules",
		nil, // no parameters
		&returns,
	)

	return returns
}

// Checks if `x` is a construct.
//
// Use this method instead of `instanceof` to properly detect `Construct`
// instances, even when the construct library is symlinked.
//
// Explanation: in JavaScript, multiple copies of the `constructs` library on
// disk are seen as independent, completely different libraries. As a
// consequence, the class `Construct` in each copy of the `constructs` library
// is seen as a different class, and an instance of one class will not test as
// `instanceof` the other class. `npm install` will not create installations
// like this, but users may manually symlink construct libraries together or
// use a monorepo tool: in those cases, multiple copies of the `constructs`
// library can be accidentally installed, and `instanceof` will behave
// unpredictably. It is safest to avoid using `instanceof`, and using
// this type-testing method instead.
//
// Returns: true if `x` is an object created from a class which extends `Construct`.
func AppTheoryProtectedPublicApi_IsConstruct(x interface{}) *bool {
	_init_.Initialize()

	if err := validateAppTheoryProtectedPublicApi_IsConstructParameters(x); err != nil {
		panic(err)
	}
	var returns *bool

	_jsii_.StaticInvoke(
		"@theory-cloud/apptheory-cdk.AppTheoryProtectedPublicApi",
		"isConstruct",
		[]interface{}{x},
		&returns,
	)

	return returns
}

// The legitimate-journey budget the shipped baseline is sized to: the per-IP cap, its window, and the stage throttling figures the M2 record pairs with it.
func AppTheoryProtectedPublicApi_JourneyBudget() *AppTheoryProtectedApiLegitimateJourneyBudget {
	_init_.Initialize()

	var returns *AppTheoryProtectedApiLegitimateJourneyBudget

	_jsii_.StaticInvoke(
		"@theory-cloud/apptheory-cdk.AppTheoryProtectedPublicApi",
		"journeyBudget",
		nil, // no parameters
		&returns,
	)

	return returns
}

func (a *jsiiProxy_AppTheoryProtectedPublicApi) ToString() *string {
	var returns *string

	_jsii_.Invoke(
		a,
		"toString",
		nil, // no parameters
		&returns,
	)

	return returns
}

func (a *jsiiProxy_AppTheoryProtectedPublicApi) With(mixins ...constructs.IMixin) constructs.IConstruct {
	args := []interface{}{}
	for _, a := range mixins {
		args = append(args, a)
	}

	var returns constructs.IConstruct

	_jsii_.Invoke(
		a,
		"with",
		args,
		&returns,
	)

	return returns
}
