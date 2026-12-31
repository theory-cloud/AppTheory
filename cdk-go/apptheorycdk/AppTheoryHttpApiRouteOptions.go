package apptheorycdk

import (
	"github.com/aws/aws-cdk-go/awscdk/v2/awsapigatewayv2"
)

// One explicit, semantically identified route.
//
// With `greedyRoutes: true` (the
// default on `AppTheoryHttpApiProps`) routes are added alongside the construct's
// greedy `ANY /` and `ANY /{proxy+}` routes; with `greedyRoutes: false` they are
// the only routes the API emits.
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
	// `IHttpRouteAuthorizer` — not the authorizer Lambda function and not a
	// `CfnAuthorizer` resource. A value that is not an `IHttpRouteAuthorizer`
	// fails synthesis.
	//
	// The primary shape is a stack-local `HttpLambdaAuthorizer`
	// (`aws-apigatewayv2-authorizers`), which builds the
	// `AWS::ApiGatewayV2::Authorizer` and its invoke permission in the stack,
	// binds as `CUSTOM`, and carries the `REQUEST` type, payload 2.0, simple
	// responses and the cache TTL the caller configures. The other shape is a
	// reference imported from `aws-apigatewayv2`'s
	// `HttpAuthorizer.fromHttpAuthorizerAttributes`, whose `authorizerType`
	// attribute must be the gateway-level `"CUSTOM"` — not the CloudFormation
	// `"REQUEST"`, which CDK's `HttpRoute` refuses when binding the route and
	// which this construct refuses as well. Prefer one of those two shapes — a
	// `HttpLambdaAuthorizer`, or an `aws-apigatewayv2`
	// `HttpAuthorizer.fromHttpAuthorizerAttributes` import given
	// `authorizerType: "CUSTOM"` — because they are the shapes whose `bind`
	// emits `CUSTOM`.
	//
	// The construct does not take the reference's word for the posture. It binds
	// the reference to this route once and requires the bind result to be
	// `authorizationType: CUSTOM` with a non-empty `authorizerId`. A reference
	// that binds as `NONE`, `AWS_IAM` or `JWT` — a `HttpNoneAuthorizer`, a
	// `HttpIamAuthorizer`, or an import whose `authorizerType` is `"NONE"` or
	// `"JWT"` — or that binds with no authorizer id, fails synthesis with a named
	// error naming the route key. Nothing here falls back to `NONE` and nothing
	// coerces the posture.
	//
	// Supplying this while `authorizer` is omitted, `NONE` or `IAM` fails
	// synthesis: a supplied authorizer is never silently ignored.
	// Default: undefined.
	//
	CustomAuthorizer awsapigatewayv2.IHttpRouteAuthorizer `field:"optional" json:"customAuthorizer" yaml:"customAuthorizer"`
}
