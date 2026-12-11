package microvm

import (
	"encoding/json"
	"errors"
	"strconv"
	"strings"

	apptheory "github.com/theory-cloud/apptheory/v7/runtime"
)

const (
	controllerTenantBindingMismatchMessage    = "apptheory: microvm controller route tenant binding mismatch"
	controllerTenantNotVerifiedMessage        = "apptheory: microvm controller route tenant is not derived from the verified claim"
	controllerNamespaceBindingMismatchMessage = "apptheory: microvm controller route namespace binding mismatch"
	controllerNamespaceNotVerifiedMessage     = "apptheory: microvm controller route namespace is not derived from the verified claim"
)

// RegisterControllerRoutes registers the canonical M16 MicroVM controller HTTP routes on an AppTheory app.
//
// Every route requires an authenticated principal whose claims carry the tenant
// and the namespace the request is authorized under: the tenant from the claim
// named by apptheory.WithTenantClaim, the namespace from the claim named by
// WithControllerNamespaceClaim. Caller-supplied tenant and namespace values (the
// x-tenant-id / x-namespace-id headers, the tenant_id / namespace body fields and
// query parameters) are only cross-checked against that binding; they never
// authorize a request. An app with no principal-aware resolver, and a controller
// that names no namespace claim, refuse every controller request with
// m16.microvm.tenant_binding_violation.
func RegisterControllerRoutes(app *apptheory.App, controller *Controller) (*apptheory.App, error) {
	if app == nil {
		return nil, errors.New("apptheory: microvm controller route registration requires an app")
	}
	if controller == nil {
		return app, safeError(ErrorCodeControllerIncomplete, "apptheory: microvm controller route registration requires a controller", "")
	}
	routes := []struct {
		method  string
		path    string
		command Command
	}{
		{"POST", "/microvms", CommandRun},
		{"GET", "/microvms", CommandList},
		{"GET", "/microvms/{session_id}", CommandGet},
		{"POST", "/microvms/{session_id}/suspend", CommandSuspend},
		{"POST", "/microvms/{session_id}/resume", CommandResume},
		{"DELETE", "/microvms/{session_id}", CommandTerminate},
		{"POST", "/microvms/{session_id}/auth-token", CommandAuthToken},
		{"POST", "/microvms/{session_id}/shell-auth-token", CommandShellAuthToken},
		// Compatibility route for callers created during the earlier M16 contract correction.
		{"POST", "/microvms/{session_id}/shell-token", CommandShellAuthToken},
	}
	for _, route := range routes {
		if _, err := app.HandleStrict(
			route.method,
			route.path,
			controllerRouteHandler(controller, route.command),
			apptheory.RequireAuth(),
		); err != nil {
			return app, err
		}
	}
	for _, method := range controllerInvokeMethods() {
		for _, path := range []string{"/microvms/{session_id}/invoke", "/microvms/{session_id}/invoke/{proxy+}"} {
			if _, err := app.HandleStrict(
				method,
				path,
				controllerInvokeRouteHandler(controller),
				apptheory.RequireAuth(),
			); err != nil {
				return app, err
			}
		}
	}
	return app, nil
}

// RegisterMicroVMControllerRoutes is an explicit alias for RegisterControllerRoutes.
func RegisterMicroVMControllerRoutes(app *apptheory.App, controller *Controller) (*apptheory.App, error) {
	return RegisterControllerRoutes(app, controller)
}

type controllerRoutePayload struct {
	TenantID                    string              `json:"tenant_id"`
	Namespace                   string              `json:"namespace"`
	SessionID                   string              `json:"session_id"`
	ImageRef                    string              `json:"image_ref"`
	ImageVersion                string              `json:"image_version"`
	NetworkConnectorRef         string              `json:"network_connector_ref"`
	IngressNetworkConnectorRefs []string            `json:"ingress_network_connector_refs"`
	EgressNetworkConnectorRefs  []string            `json:"egress_network_connector_refs"`
	SessionSpec                 SessionSpec         `json:"session_spec"`
	IdlePolicy                  *ProviderIdlePolicy `json:"idle_policy"`
	MaximumDurationSeconds      int32               `json:"maximum_duration_seconds"`
	TTLSeconds                  int32               `json:"ttl_seconds"`
	AllowedPortScope            []ProviderPortScope `json:"allowed_port_scope"`
	MaxResults                  int32               `json:"max_results"`
}

func controllerRouteHandler(controller *Controller, command Command) apptheory.Handler {
	return func(ctx *apptheory.Context) (*apptheory.Response, error) {
		request, safe := controllerRequestFromHTTP(ctx, controller, command)
		if safe.Code != "" {
			return controllerHTTPResponse(controllerErrorResponse(request, safe)), nil
		}
		response, err := controller.Handle(ctx.Context(), request)
		if err != nil && response.Error == nil {
			safe := asSafeError(err, request.RequestID)
			response = controllerErrorResponse(request, safe)
		}
		return controllerHTTPResponse(response), nil
	}
}

func controllerInvokeRouteHandler(controller *Controller) apptheory.Handler {
	return func(ctx *apptheory.Context) (*apptheory.Response, error) {
		request, safe := controllerInvokeRequestFromHTTP(ctx, controller)
		if safe.Code != "" {
			return controllerHTTPResponse(controllerErrorResponse(ControllerRequest{
				Command:     CommandInvoke,
				RequestID:   request.RequestID,
				TenantID:    request.TenantID,
				Namespace:   request.Namespace,
				AuthContext: request.AuthContext,
				SessionID:   request.SessionID,
			}, safe)), nil
		}
		output, err := controller.Invoke(ctx.Context(), request)
		if err != nil {
			safe := asSafeError(err, request.RequestID)
			return controllerHTTPResponse(controllerErrorResponse(ControllerRequest{
				Command:     CommandInvoke,
				RequestID:   request.RequestID,
				TenantID:    request.TenantID,
				Namespace:   request.Namespace,
				AuthContext: request.AuthContext,
				SessionID:   request.SessionID,
			}, safe)), nil
		}
		return controllerInvokeHTTPResponse(output), nil
	}
}

func controllerRequestFromHTTP(ctx *apptheory.Context, controller *Controller, command Command) (ControllerRequest, SafeError) {
	request := ControllerRequest{Command: normalizeCommand(command)}
	if ctx == nil {
		err := safeError(ErrorCodeInvalidControllerRequest, "apptheory: microvm controller route context is missing", "")
		return request, err
	}
	payload := controllerRoutePayload{}
	if len(ctx.Request.Body) > 0 {
		if err := json.Unmarshal(ctx.Request.Body, &payload); err != nil {
			request.RequestID = strings.TrimSpace(ctx.RequestID)
			err := safeError(ErrorCodeInvalidControllerRequest, "apptheory: microvm controller route request is malformed", request.RequestID)
			return request, err
		}
	}
	pathSessionID := strings.TrimSpace(ctx.Param("session_id"))
	bodySessionID := strings.TrimSpace(payload.SessionID)
	if pathSessionID != "" && bodySessionID != "" && pathSessionID != bodySessionID {
		request.RequestID = strings.TrimSpace(ctx.RequestID)
		err := safeError(ErrorCodeTenantBindingViolation, "apptheory: microvm controller route session binding mismatch", request.RequestID)
		return request, err
	}
	// Tenant and namespace binding on the MicroVM controller surface.
	//
	// Both are derived from the verified principal — the tenant from the claim named
	// by apptheory.WithTenantClaim, the namespace from the claim named by
	// WithControllerNamespaceClaim — and never from the request body, headers or
	// query. A caller-supplied tenant or namespace is only cross-checked, and a
	// disagreement is rejected with m16.microvm.tenant_binding_violation.
	//
	// There is no compatibility path. An app that binds no verified tenant, and a
	// controller that names no namespace claim, refuse the request: the surface
	// never authorizes a session under a caller-chosen tenant or namespace.
	binding, safe := controllerVerifiedBinding(ctx, controller)
	if safe.Code != "" {
		request.RequestID = strings.TrimSpace(ctx.RequestID)
		return request, safe
	}
	if safe := controllerCallerBindingMismatch(ctx, binding, payload.TenantID, payload.Namespace); safe.Code != "" {
		request.RequestID = strings.TrimSpace(ctx.RequestID)
		return request, safe
	}
	sessionID := defaultString(pathSessionID, bodySessionID)
	request = ControllerRequest{
		Command:                     normalizeCommand(command),
		RequestID:                   strings.TrimSpace(ctx.RequestID),
		TenantID:                    binding.TenantID,
		Namespace:                   binding.Namespace,
		AuthContext:                 AuthContext{Subject: binding.Subject, TenantID: binding.TenantID, Namespace: binding.Namespace},
		SessionID:                   sessionID,
		ImageRef:                    payload.ImageRef,
		ImageVersion:                payload.ImageVersion,
		NetworkConnectorRef:         payload.NetworkConnectorRef,
		IngressNetworkConnectorRefs: append([]string(nil), payload.IngressNetworkConnectorRefs...),
		EgressNetworkConnectorRefs:  append([]string(nil), payload.EgressNetworkConnectorRefs...),
		SessionSpec:                 cloneSessionSpec(payload.SessionSpec),
		IdlePolicy:                  payload.IdlePolicy,
		MaximumDurationSeconds:      payload.MaximumDurationSeconds,
		TTLSeconds:                  payload.TTLSeconds,
		AllowedPortScope:            append([]ProviderPortScope(nil), payload.AllowedPortScope...),
		MaxResults:                  firstPositiveInt32(payload.MaxResults, parseInt32(ctx.Query("max_results"))),
	}
	request = normalizeControllerRequest(request)
	return request, SafeError{}
}

func controllerInvokeRequestFromHTTP(ctx *apptheory.Context, controller *Controller) (ControllerInvokeRequest, SafeError) {
	request := ControllerInvokeRequest{}
	if ctx == nil {
		err := safeError(ErrorCodeInvalidControllerRequest, "apptheory: microvm controller route context is missing", "")
		return request, err
	}
	// Tenant and namespace binding on the MicroVM controller surface; see
	// controllerRequestFromHTTP.
	binding, safe := controllerVerifiedBinding(ctx, controller)
	if safe.Code != "" {
		request.RequestID = strings.TrimSpace(ctx.RequestID)
		return request, safe
	}
	if safe := controllerCallerBindingMismatch(ctx, binding, "", ""); safe.Code != "" {
		request.RequestID = strings.TrimSpace(ctx.RequestID)
		return request, safe
	}
	sessionID := strings.TrimSpace(ctx.Param("session_id"))
	proxyPath := strings.TrimSpace(ctx.Param("proxy"))
	if proxyPath == "" {
		proxyPath = "/"
	}
	request = ControllerInvokeRequest{
		RequestID:   strings.TrimSpace(ctx.RequestID),
		TenantID:    binding.TenantID,
		Namespace:   binding.Namespace,
		AuthContext: AuthContext{Subject: binding.Subject, TenantID: binding.TenantID, Namespace: binding.Namespace},
		SessionID:   sessionID,
		Method:      ctx.Request.Method,
		Path:        proxyPath,
		Query:       cloneInvokeQueryValues(ctx.Request.Query),
		Headers:     sanitizeProviderInvokeHeaders(ctx.Request.Headers),
		Body:        append([]byte(nil), ctx.Request.Body...),
		Port:        firstPositiveInt32(parseInt32(ctx.Header("x-apptheory-microvm-port")), defaultProviderInvokePort),
		TTLSeconds:  firstPositiveInt32(parseInt32(ctx.Header("x-apptheory-microvm-token-ttl")), defaultProviderInvokeTTLSeconds),
	}
	return normalizeControllerInvokeRequest(request), SafeError{}
}

// controllerBinding is the authorized identity a controller route request is
// keyed and authorized under. Both values come from the verified principal's
// claims; neither is read from the request body, headers or query.
type controllerBinding struct {
	TenantID  string
	Namespace string
	Subject   string
}

// controllerVerifiedBinding resolves the tenant and namespace a controller route
// is authorized under. It fails closed.
//
// The tenant is the verified-principal claim named by apptheory.WithTenantClaim
// and the namespace is the verified-principal claim named by
// WithControllerNamespaceClaim. There is no compatibility path: an app with no
// principal-aware resolver binds no verified tenant, and a controller that names
// no namespace claim binds no verified namespace, so both refuse the request
// rather than trust the caller's x-tenant-id / x-namespace-id header, tenant_id /
// namespace body field or query value.
func controllerVerifiedBinding(ctx *apptheory.Context, controller *Controller) (controllerBinding, SafeError) {
	requestID := ""
	if ctx != nil {
		requestID = strings.TrimSpace(ctx.RequestID)
	}
	if ctx == nil || !ctx.TenantBindingRequired || !ctx.TenantBound {
		return controllerBinding{}, safeError(ErrorCodeTenantBindingViolation, controllerTenantNotVerifiedMessage, requestID)
	}
	binding := controllerBinding{
		TenantID: strings.TrimSpace(ctx.TenantID),
		Subject:  strings.TrimSpace(ctx.AuthIdentity),
	}
	if binding.TenantID == "" {
		return controllerBinding{}, safeError(ErrorCodeTenantBindingViolation, controllerTenantNotVerifiedMessage, requestID)
	}
	claim := ""
	if controller != nil {
		claim = strings.TrimSpace(controller.namespaceClaim)
	}
	if claim == "" {
		return controllerBinding{}, safeError(ErrorCodeTenantBindingViolation, controllerNamespaceNotVerifiedMessage, requestID)
	}
	binding.Namespace = controllerVerifiedClaimString(ctx, claim)
	if binding.Namespace == "" {
		return controllerBinding{}, safeError(ErrorCodeTenantBindingViolation, controllerNamespaceNotVerifiedMessage, requestID)
	}
	return binding, SafeError{}
}

// controllerVerifiedClaimString reads a non-empty string claim from the verified
// principal.
func controllerVerifiedClaimString(ctx *apptheory.Context, claim string) string {
	if ctx == nil || ctx.AuthPrincipal == nil || claim == "" {
		return ""
	}
	value, ok := ctx.AuthPrincipal.Claims[claim]
	if !ok {
		return ""
	}
	text, ok := value.(string)
	if !ok {
		return ""
	}
	return strings.TrimSpace(text)
}

// controllerCallerBindingMismatch rejects every caller-supplied tenant or
// namespace that disagrees with the verified binding. Caller values are only ever
// cross-checked; they never become the value the request is authorized or keyed
// under.
func controllerCallerBindingMismatch(ctx *apptheory.Context, binding controllerBinding, bodyTenantID, bodyNamespace string) SafeError {
	requestID := strings.TrimSpace(ctx.RequestID)
	tenantCandidates := []string{
		strings.TrimSpace(ctx.Header("x-tenant-id")),
		strings.TrimSpace(bodyTenantID),
		strings.TrimSpace(ctx.Query("tenant_id")),
	}
	for _, candidate := range tenantCandidates {
		if candidate != "" && candidate != binding.TenantID {
			return safeError(ErrorCodeTenantBindingViolation, controllerTenantBindingMismatchMessage, requestID)
		}
	}
	namespaceCandidates := []string{
		strings.TrimSpace(ctx.Header("x-namespace-id")),
		strings.TrimSpace(bodyNamespace),
		strings.TrimSpace(ctx.Query("namespace")),
	}
	for _, candidate := range namespaceCandidates {
		if candidate != "" && candidate != binding.Namespace {
			return safeError(ErrorCodeTenantBindingViolation, controllerNamespaceBindingMismatchMessage, requestID)
		}
	}
	return SafeError{}
}

func controllerHTTPResponse(response ControllerResponse) *apptheory.Response {
	status := controllerHTTPStatus(response.Error)
	out, err := apptheory.JSON(status, response)
	if err != nil {
		return apptheory.Text(500, "internal error")
	}
	return out
}

func controllerInvokeHTTPResponse(output ProviderInvokeOutput) *apptheory.Response {
	status := output.Status
	if status == 0 {
		status = 502
	}
	return &apptheory.Response{
		Status:   status,
		Headers:  sanitizeProviderInvokeHeaders(output.Headers),
		Body:     append([]byte(nil), output.Body...),
		IsBase64: output.IsBase64,
	}
}

func controllerInvokeMethods() []string {
	return []string{"DELETE", "GET", "HEAD", "OPTIONS", "PATCH", "POST", "PUT"}
}

func cloneInvokeQueryValues(query map[string][]string) map[string][]string {
	out := cloneQueryValues(query)
	delete(out, "tenant_id")
	delete(out, "namespace")
	return out
}

func controllerHTTPStatus(err *SafeError) int {
	if err == nil || err.Code == "" {
		return 200
	}
	switch err.Code {
	case ErrorCodeUnauthenticatedController:
		return 401
	case ErrorCodeTenantBindingViolation, ErrorCodeSessionOwnerMismatch:
		return 403
	case ErrorCodeSessionRegistryIncomplete:
		return 404
	case ErrorCodeControllerIncomplete:
		return 500
	case ErrorCodeControllerCommandFailed, ErrorCodeProviderOperationFailed:
		return 502
	default:
		return 400
	}
}

func parseInt32(value string) int32 {
	n, err := strconv.ParseInt(strings.TrimSpace(value), 10, 32)
	if err != nil || n <= 0 {
		return 0
	}
	return int32(n)
}

func firstPositiveInt32(value int32, fallback int32) int32 {
	if value > 0 {
		return value
	}
	return fallback
}
