package apptheorycdk

import (
	"github.com/aws/aws-cdk-go/awscdk/v2/awsapigatewayv2"
)

// One explicit, semantically identified route added alongside the construct's greedy `ANY /` and `ANY /{proxy+}` routes.
//
// API Gateway precedence gives a full method+path match priority over the
// greedy routes, so a more specific route with a stricter authorizer (for
// example `AWS_IAM`) wins for its own path. A wrong-method request on such a
// path falls through to the runtime's fail-closed 404/405 when the runtime does
// not declare it.
type AppTheoryHttpApiRouteOptions struct {
	// HTTP methods wired for the route, for example `["GET"]` or `["ANY"]`.
	Methods *[]*string `field:"required" json:"methods" yaml:"methods"`
	// Absolute route path.
	//
	// Segments are literals, `{parameter}`, or `{proxy+}` segments.
	Path *string `field:"required" json:"path" yaml:"path"`
	// Gateway authorization posture for the route.
	//
	// Omit for `NONE`. `IAM` renders `AuthorizationType: AWS_IAM`, `NONE`
	// renders `NONE`, and `CUSTOM` renders `AuthorizationType: CUSTOM` from this
	// route's `customAuthorizer`. Every explicit value other than `IAM`, `NONE`
	// or `CUSTOM` — an uppercase spelling, a misspelling, `null`, a number, an
	// object, or any unchecked configuration value — fails synthesis before this
	// route is emitted instead of silently falling back to `NONE`.
	// Default: AppTheoryHttpApiRouteAuthorizer.NONE
	//
	Authorizer AppTheoryHttpApiRouteAuthorizer `field:"optional" json:"authorizer" yaml:"authorizer"`
	// The API Gateway HTTP API authorizer bound to this route.
	//
	// Required when `authorizer` is `AppTheoryHttpApiRouteAuthorizer.CUSTOM`, and
	// the only way to declare a `CUSTOM` route. Use it for a `REQUEST` (Lambda)
	// authorizer in front of a caller surface API Gateway cannot authenticate
	// itself — a browser session cookie or a bearer header, say — where `IAM`
	// would reject the caller and a `JWT` authorizer cannot read a cookie. The
	// construct binds the reference to this route and renders its authorizer id,
	// so `AWS::ApiGatewayV2::Route` carries `AuthorizationType: CUSTOM` and the
	// `AuthorizerId` of that authorizer.
	//
	// Supply an `aws-apigatewayv2` authorizer *reference* — an
	// `IHttpRouteAuthorizer` such as `HttpLambdaAuthorizer`, or an import from
	// `HttpAuthorizer.fromHttpAuthorizerAttributes` — not the authorizer Lambda
	// function and not a `CfnAuthorizer` resource. A value that is not an
	// `IHttpRouteAuthorizer` fails synthesis.
	//
	// Supplying this while `authorizer` is omitted, `NONE` or `IAM` fails
	// synthesis: a supplied authorizer is never silently ignored.
	// Default: undefined.
	//
	CustomAuthorizer awsapigatewayv2.IHttpRouteAuthorizer `field:"optional" json:"customAuthorizer" yaml:"customAuthorizer"`
}
