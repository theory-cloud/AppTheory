package apptheorycdk

// Gateway authorization posture for an explicit AppTheoryHttpApi route.
type AppTheoryHttpApiRouteAuthorizer string

const (
	// AWS IAM (SigV4) on the route.
	AppTheoryHttpApiRouteAuthorizer_IAM AppTheoryHttpApiRouteAuthorizer = "IAM"
	// No gateway authorizer;
	//
	// the runtime owns admission.
	AppTheoryHttpApiRouteAuthorizer_NONE AppTheoryHttpApiRouteAuthorizer = "NONE"
	// A `REQUEST` (Lambda) API Gateway authorizer on the route, rendered as `AuthorizationType: CUSTOM` from the route's `customAuthorizer`.
	//
	// Requires `customAuthorizer` on the same route entry: this posture never
	// falls back to `NONE`, and a `CUSTOM` route without an authorizer reference
	// fails synthesis. The supplied reference is bound and its bind result
	// verified as well — it must bind as `authorizationType: CUSTOM` with a
	// non-empty `authorizerId`, or synthesis fails with a named error instead of
	// emitting a route whose `AuthorizationType` came out `NONE`, `AWS_IAM` or
	// `JWT`.
	AppTheoryHttpApiRouteAuthorizer_CUSTOM AppTheoryHttpApiRouteAuthorizer = "CUSTOM"
)
