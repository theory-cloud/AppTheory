package apptheorycdk

// Which API Gateway API the protected public API fronts.
type AppTheoryProtectedApiKind string

const (
	// An API Gateway v2 HTTP API.
	AppTheoryProtectedApiKind_HTTP_API AppTheoryProtectedApiKind = "HTTP_API"
	// An API Gateway v1 REST API.
	AppTheoryProtectedApiKind_REST_API AppTheoryProtectedApiKind = "REST_API"
)
