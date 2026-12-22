package apptheory

import (
	"context"
	"errors"
	"strings"
	"time"
)

func (a *App) Handle(method, pattern string, handler Handler, opts ...RouteOption) *App {
	if a == nil {
		return a
	}
	if a.router == nil {
		a.router = newRouter()
	}
	routeOpts := routeOptions{}
	for _, opt := range opts {
		if opt == nil {
			continue
		}
		opt(&routeOpts)
	}
	if err := a.router.add(method, pattern, handler, routeOpts); err != nil {
		panic(err)
	}
	return a
}

// HandleStrict registers a route and returns registration errors instead of panicking.
//
// Fluent registration fails closed with a startup panic. The Strict variants are
// the supported error-returning registration API for callers that build a route
// table conditionally: they return the same canonical AppTheoryError the fluent
// path panics with, so startup can report the failure as a value rather than
// recover a panic.
//
// A refused registration registers nothing for that entry and leaves every route
// that did register serving, so a caller that logs the error and continues is
// serving a partial route table. The runtime publishes no completeness signal, it
// cannot tell whether the missing route was security-relevant, and a request whose
// own route was refused can still be answered by a less specific route that is
// still registered. Treat a refused registration as a startup failure unless the
// missing route is provably not security-relevant; see docs/core-patterns.md.
func (a *App) HandleStrict(method, pattern string, handler Handler, opts ...RouteOption) (*App, error) {
	if a == nil {
		return nil, errors.New("apptheory: app is nil")
	}
	if a.router == nil {
		a.router = newRouter()
	}
	routeOpts := routeOptions{}
	for _, opt := range opts {
		if opt == nil {
			continue
		}
		opt(&routeOpts)
	}

	if err := a.router.addStrict(method, pattern, handler, routeOpts); err != nil {
		return a, err
	}
	return a, nil
}

func (a *App) Get(pattern string, handler Handler, opts ...RouteOption) *App {
	return a.Handle("GET", pattern, handler, opts...)
}

// GetStrict registers a GET route and returns registration errors instead of
// panicking; see HandleStrict.
func (a *App) GetStrict(pattern string, handler Handler, opts ...RouteOption) (*App, error) {
	return a.HandleStrict("GET", pattern, handler, opts...)
}

func (a *App) Post(pattern string, handler Handler, opts ...RouteOption) *App {
	return a.Handle("POST", pattern, handler, opts...)
}

// PostStrict registers a POST route and returns registration errors instead of
// panicking; see HandleStrict.
func (a *App) PostStrict(pattern string, handler Handler, opts ...RouteOption) (*App, error) {
	return a.HandleStrict("POST", pattern, handler, opts...)
}

func (a *App) Put(pattern string, handler Handler, opts ...RouteOption) *App {
	return a.Handle("PUT", pattern, handler, opts...)
}

// PutStrict registers a PUT route and returns registration errors instead of
// panicking; see HandleStrict.
func (a *App) PutStrict(pattern string, handler Handler, opts ...RouteOption) (*App, error) {
	return a.HandleStrict("PUT", pattern, handler, opts...)
}

func (a *App) Patch(pattern string, handler Handler, opts ...RouteOption) *App {
	return a.Handle("PATCH", pattern, handler, opts...)
}

// PatchStrict registers a PATCH route and returns registration errors instead of
// panicking; see HandleStrict.
func (a *App) PatchStrict(pattern string, handler Handler, opts ...RouteOption) (*App, error) {
	return a.HandleStrict("PATCH", pattern, handler, opts...)
}

func (a *App) Options(pattern string, handler Handler, opts ...RouteOption) *App {
	return a.Handle("OPTIONS", pattern, handler, opts...)
}

// OptionsStrict registers an OPTIONS route and returns registration errors
// instead of panicking; see HandleStrict.
func (a *App) OptionsStrict(pattern string, handler Handler, opts ...RouteOption) (*App, error) {
	return a.HandleStrict("OPTIONS", pattern, handler, opts...)
}

func (a *App) Delete(pattern string, handler Handler, opts ...RouteOption) *App {
	return a.Handle("DELETE", pattern, handler, opts...)
}

// DeleteStrict registers a DELETE route and returns registration errors instead
// of panicking; see HandleStrict.
func (a *App) DeleteStrict(pattern string, handler Handler, opts ...RouteOption) (*App, error) {
	return a.HandleStrict("DELETE", pattern, handler, opts...)
}

func (a *App) Serve(ctx context.Context, req Request) (resp Response) {
	return a.serveWithOptions(ctx, req, serveOptions{})
}

func (a *App) httpErrorFormatValue() HTTPErrorFormat {
	if a == nil {
		return HTTPErrorFormatNested
	}
	return normalizeHTTPErrorFormat(a.httpErrorFormat)
}

func (a *App) httpErrorResponse(code, message string, headers map[string][]string) Response {
	return errorResponseWithFormat(a.httpErrorFormatValue(), code, message, headers)
}

func (a *App) httpErrorResponseWithRequestIDTraceID(
	code, message string,
	headers map[string][]string,
	requestID string,
	traceID string,
) Response {
	return errorResponseWithRequestIDTraceIDAndFormat(a.httpErrorFormatValue(), code, message, headers, requestID, traceID)
}

func (a *App) responseForHTTPError(err error) Response {
	return responseForErrorWithFormat(a.httpErrorFormatValue(), err)
}

func (a *App) responseForHTTPErrorWithRequestIDTraceID(err error, requestID string, traceID string) Response {
	return responseForErrorWithRequestIDTraceIDAndFormat(a.httpErrorFormatValue(), err, requestID, traceID)
}

type requestContextConfigurer func(*Context)

type requestErrorResponder func(error, Request, string) Response

type serveOptions struct {
	configure         requestContextConfigurer
	errorResponder    requestErrorResponder
	fallbackRequestID string
	surface           SecureRouteSurface
}

func (a *App) matchRoute(method, path string, opts serveOptions) (*routeMatch, []string) {
	if a != nil && a.secure {
		surface := opts.surface
		if surface == "" {
			surface = SecureRouteHTTP
		}
		return a.router.matchSurface(method, path, surface)
	}
	return a.router.match(method, path)
}

func (a *App) serveWithOptions(ctx context.Context, req Request, opts serveOptions) (resp Response) {
	if a == nil || a.router == nil {
		return a.httpErrorResponse(errorCodeInternal, errorMessageInternal, nil)
	}
	if ctx == nil {
		ctx = context.Background()
	}

	switch a.tier {
	case TierP0:
		return a.serveP0(ctx, req, opts)
	case TierP1:
		return a.serveP1(ctx, req, opts)
	case TierP2:
		return a.serveP2(ctx, req, opts)
	default:
		return a.serveP2(ctx, req, opts)
	}
}

func (a *App) respondToServeError(opts serveOptions, err error, req Request, requestID string, traceIDs ...string) Response {
	if opts.errorResponder != nil {
		return opts.errorResponder(err, req, requestID)
	}
	traceID := strings.TrimSpace(req.TraceID)
	if len(traceIDs) > 0 && strings.TrimSpace(traceIDs[0]) != "" {
		traceID = strings.TrimSpace(traceIDs[0])
	}
	if requestID != "" {
		return a.responseForHTTPErrorWithRequestIDTraceID(err, requestID, traceID)
	}
	return a.responseForHTTPError(err)
}

func (a *App) serveP0(ctx context.Context, req Request, opts serveOptions) (resp Response) {
	normalized, err := normalizeRequest(req)
	if err != nil {
		return a.respondToServeError(opts, err, req, opts.fallbackRequestID)
	}

	match, allowed := a.matchRoute(normalized.Method, normalized.Path, opts)
	if match == nil {
		if opts.errorResponder != nil {
			if len(allowed) > 0 {
				return a.respondToServeError(opts, &AppError{Code: errorCodeMethodNotAllowed, Message: errorMessageMethodNotAllowed}, normalized, opts.fallbackRequestID)
			}
			return a.respondToServeError(opts, &AppError{Code: errorCodeNotFound, Message: errorMessageNotFound}, normalized, opts.fallbackRequestID)
		}
		if len(allowed) > 0 {
			headers := map[string][]string{
				"allow": {formatAllowHeader(allowed)},
			}
			return a.httpErrorResponse(errorCodeMethodNotAllowed, errorMessageMethodNotAllowed, headers)
		}
		return a.httpErrorResponse(errorCodeNotFound, errorMessageNotFound, nil)
	}

	requestCtx := &Context{
		ctx:                   ctx,
		Request:               normalized,
		Params:                match.Params,
		clock:                 a.clock,
		ids:                   a.ids,
		TraceID:               normalized.TraceID,
		TenantBindingRequired: a.tenantBindingRequired(),
	}
	if opts.configure != nil {
		opts.configure(requestCtx)
	}

	defer func() {
		if r := recover(); r != nil {
			resp = a.respondToServeError(opts, &AppError{Code: errorCodeInternal, Message: errorMessageInternal}, normalized, opts.fallbackRequestID)
		}
	}()

	if a.secure {
		if denied, ok := a.authorizeSecureP0(match.Route, requestCtx, opts); ok {
			return denied
		}
	}

	if denied, ok := a.serveRouteGuardsP0(match.Route.Guards, requestCtx, normalized, opts); ok {
		return denied
	}

	handler := a.applyMiddlewares(match.Route.Handler)
	out, handlerErr := handler(requestCtx)
	if handlerErr != nil {
		return a.respondToServeError(opts, handlerErr, normalized, opts.fallbackRequestID)
	}
	if out == nil {
		return a.respondToServeError(opts, &AppError{Code: errorCodeInternal, Message: errorMessageInternal}, normalized, opts.fallbackRequestID)
	}
	resp, normErr := normalizeResponse(out)
	if normErr != nil {
		return a.respondToServeError(opts, normErr, normalized, opts.fallbackRequestID)
	}
	return resp
}

func (a *App) serveP1(ctx context.Context, req Request, opts serveOptions) (resp Response) {
	return a.servePortable(ctx, req, TierP1, opts)
}

func (a *App) serveP2(ctx context.Context, req Request, opts serveOptions) (resp Response) {
	return a.servePortable(ctx, req, TierP2, opts)
}

type portableServeState struct {
	method          string
	path            string
	route           string
	requestID       string
	clientRequestID string
	traceID         string
	origin          string
	tenantID        string
	errorCode       string
}

func (a *App) servePortable(ctx context.Context, req Request, tier Tier, opts serveOptions) (resp Response) {
	if ctx == nil {
		ctx = context.Background()
	}
	startedAt := clockNow(a.clock)

	state := portableServeState{}
	defer func() {
		if r := recover(); r != nil {
			state.errorCode = errorCodeInternal
			resp = a.respondToServeError(opts, &AppError{Code: errorCodeInternal, Message: errorMessageInternal}, req, state.requestID, state.traceID)
		}
		resp = finalizeP1Response(resp, state.requestID, state.origin, a.cors)
		if tier == TierP2 {
			a.recordObservability(state.method, state.path, state.route, state.requestID, state.traceID, state.tenantID, resp.Status, state.errorCode, durationMS(startedAt, clockNow(a.clock)))
		}
	}()

	resp = a.servePortableCore(ctx, req, tier, &state, opts)
	return resp
}

func (a *App) servePortableCore(ctx context.Context, req Request, tier Tier, state *portableServeState, opts serveOptions) Response {
	headers := canonicalizeHeaders(req.Headers)
	query := cloneQuery(req.Query)

	state.method = strings.ToUpper(strings.TrimSpace(req.Method))
	state.path = normalizePath(req.Path)
	state.route = unmatchedRouteTemplate
	state.requestID, state.clientRequestID = a.resolvePortableRequestIDs(headers, opts)
	state.traceID = extractTraceIDFromHeaders(headers)

	state.origin = firstHeaderValue(headers, "origin")
	state.tenantID = extractTenantID(headers, query)

	remainingMS := remainingMSFromContext(ctx, a.clock)
	trace := portableTrace(state.origin)

	if isCorsPreflight(req.Method, headers) {
		return preflightResponse(a.cors)
	}

	normalized, err := normalizeRequestWithMaxBytes(req, a.limits.MaxRequestBytes)
	if err != nil {
		state.errorCode = errorCodeForError(err)
		return a.respondToServeError(opts, err, requestForNormalizeError(req, normalized, state.errorCode), state.requestID, state.traceID)
	}

	state.method = normalized.Method
	state.path = normalized.Path
	state.traceID = normalized.TraceID
	state.tenantID = extractTenantID(normalized.Headers, normalized.Query)

	requestCtx := &Context{
		ctx:                   ctx,
		Request:               normalized,
		clock:                 a.clock,
		ids:                   a.ids,
		RequestID:             state.requestID,
		TraceID:               state.traceID,
		TenantID:              state.tenantID,
		RequestedTenantID:     state.tenantID,
		RemainingMS:           remainingMS,
		MiddlewareTrace:       trace,
		TenantBindingRequired: a.tenantBindingRequired(),
		clientRequestID:       state.clientRequestID,
	}
	if opts.configure != nil {
		opts.configure(requestCtx)
	}

	if maxBytes := a.limits.MaxRequestBytes; maxBytes > 0 && len(normalized.Body) > maxBytes {
		state.errorCode = errorCodeTooLarge
		return a.respondToServeError(opts, &AppError{Code: errorCodeTooLarge, Message: errorMessageRequestTooLarge}, normalized, state.requestID, state.traceID)
	}

	match, allowed := a.matchRoute(state.method, state.path, opts)
	if match == nil {
		return a.portableRouteNotFound(normalized, allowed, state, opts)
	}
	requestCtx.Params = match.Params
	return a.servePortableMatch(tier, normalized, match, requestCtx, state, opts)
}

func (a *App) portableRouteNotFound(normalized Request, allowed []string, state *portableServeState, opts serveOptions) Response {
	if opts.errorResponder != nil {
		if len(allowed) > 0 {
			state.errorCode = errorCodeMethodNotAllowed
			return a.respondToServeError(opts, &AppError{Code: errorCodeMethodNotAllowed, Message: errorMessageMethodNotAllowed}, normalized, state.requestID, state.traceID)
		}
		state.errorCode = errorCodeNotFound
		return a.respondToServeError(opts, &AppError{Code: errorCodeNotFound, Message: errorMessageNotFound}, normalized, state.requestID, state.traceID)
	}
	resp, errorCode := a.routeNotFoundResponse(allowed, state.requestID, state.traceID)
	state.errorCode = errorCode
	return resp
}

func (a *App) servePortableMatch(tier Tier, normalized Request, match *routeMatch, requestCtx *Context, state *portableServeState, opts serveOptions) Response {
	state.route = match.Route.Pattern
	if resp, errorCode, ok := a.applyPolicy(tier, requestCtx, state.requestID, opts.errorResponder); ok {
		state.errorCode = errorCode
		return resp
	}

	if resp, errorCode, ok := a.authorizePortableRoute(match.Route, requestCtx, state.requestID, opts.errorResponder); ok {
		state.tenantID = a.authenticatedTenant(requestCtx)
		state.errorCode = errorCode
		return resp
	}
	// Authentication rebinds TenantID to the verified claim. Record the tenant the
	// request was actually authorized under, not the caller-supplied header value.
	state.tenantID = a.authenticatedTenant(requestCtx)

	if out, guardErr := applyRouteGuards(match.Route.Guards, requestCtx); guardErr != nil {
		state.errorCode = errorCodeForError(guardErr)
		return a.respondToServeError(opts, guardErr, normalized, state.requestID, state.traceID)
	} else if out != nil {
		resp, normErr := normalizeResponse(out)
		if normErr != nil {
			state.errorCode = errorCodeForError(normErr)
			return a.respondToServeError(opts, normErr, normalized, state.requestID, state.traceID)
		}
		return resp
	}

	requestCtx.MiddlewareTrace = append(requestCtx.MiddlewareTrace, "handler")

	handler := a.applyMiddlewares(match.Route.Handler)
	out, handlerErr := handler(requestCtx)
	if handlerErr != nil {
		state.errorCode = errorCodeForError(handlerErr)
		return a.respondToServeError(opts, handlerErr, normalized, state.requestID, state.traceID)
	}

	if out == nil {
		state.errorCode = errorCodeInternal
		return a.respondToServeError(opts, &AppError{Code: errorCodeInternal, Message: errorMessageInternal}, normalized, state.requestID, state.traceID)
	}

	resp, normErr := normalizeResponse(out)
	if normErr != nil {
		// The normalizer signaled a fail-closed response-shape violation (dual
		// buffered + streaming body). Route it through the serve-error pipeline
		// like the TS throw and Py raise so request id, the error responder
		// (AppSync envelope), and P2 observability all observe app.internal.
		state.errorCode = errorCodeForError(normErr)
		return a.respondToServeError(opts, normErr, normalized, state.requestID, state.traceID)
	}
	if maxBytes := a.limits.MaxResponseBytes; maxBytes > 0 && len(resp.Body) > maxBytes {
		state.errorCode = errorCodeTooLarge
		return a.respondToServeError(opts, &AppError{Code: errorCodeTooLarge, Message: errorMessageResponseTooLarge}, normalized, state.requestID, state.traceID)
	}
	resp = limitStreamedResponse(requestCtx.Context(), resp, a.limits.MaxResponseBytes)

	return resp
}

// applyRouteGuards runs a route's pre-middleware guards in registration order.
// The first guard that returns a response or an error ends the chain.
func applyRouteGuards(guards []RouteGuard, requestCtx *Context) (*Response, error) {
	for _, guard := range guards {
		if guard == nil {
			continue
		}
		response, err := guard(requestCtx)
		if err != nil || response != nil {
			return response, err
		}
	}
	return nil, nil
}

// serveRouteGuardsP0 runs the P0 route guards and returns their response, if
// any. Keeping the guard response normalization out of serveP0 keeps that
// function's branch count within the repo's complexity gate.
func (a *App) serveRouteGuardsP0(guards []RouteGuard, requestCtx *Context, request Request, opts serveOptions) (Response, bool) {
	out, err := applyRouteGuards(guards, requestCtx)
	if err != nil {
		return a.respondToServeError(opts, err, request, opts.fallbackRequestID), true
	}
	if out == nil {
		return Response{}, false
	}
	resp, normErr := normalizeResponse(out)
	if normErr != nil {
		return a.respondToServeError(opts, normErr, request, opts.fallbackRequestID), true
	}
	return resp, true
}

// authenticatedTenant is the tenant a request may be logged and traced under.
//
// When the app authenticates, only a claim-derived tenant qualifies: a
// caller-selected X-Tenant-Id (or query value) stays visible as
// RequestedTenantID so it can be correlated, but it is never presented as the
// tenant the request was authorized under. An app with no authenticator keeps
// the header-derived tenant, because there the header is the whole tenancy
// model rather than an unverified claim about it.
func (a *App) authenticatedTenant(ctx *Context) string {
	if ctx == nil {
		return ""
	}
	if !a.tenantBindingRequired() {
		return ctx.TenantID
	}
	if ctx.TenantBound {
		return ctx.TenantID
	}
	return ""
}

func (a *App) authorizePortableRoute(matched route, requestCtx *Context, requestID string, errorResponder requestErrorResponder) (Response, string, bool) {
	if a.secure {
		return a.authorizeSecure(matched, requestCtx, requestID, errorResponder)
	}
	return a.authorize(matched, requestCtx, requestID, errorResponder)
}

func clockNow(clock Clock) time.Time {
	if clock == nil {
		return time.Now()
	}
	return clock.Now()
}

func durationMS(startedAt time.Time, finishedAt time.Time) int {
	if startedAt.IsZero() || finishedAt.IsZero() {
		return 0
	}
	duration := finishedAt.Sub(startedAt).Milliseconds()
	if duration < 0 {
		return 0
	}
	return int(duration)
}

func requestForNormalizeError(fallback Request, normalized Request, errorCode string) Request {
	if errorCode == errorCodeTooLarge {
		return normalized
	}
	return fallback
}

// resolvePortableRequestIDs resolves the request ID and the client-supplied
// request ID for a portable (P1/P2) request.
//
// In the default request-ID source mode the client x-request-id header is used
// as the request ID only when it is well-formed; a malformed value is ignored
// as if the header were absent, so it can never reach the response header, the
// error envelope, the handler context, or the logs. The well-formed client value
// is returned in both modes so the request context can expose it for
// correlation.
func (a *App) resolvePortableRequestIDs(headers map[string][]string, opts serveOptions) (requestID string, clientRequestID string) {
	clientRequestID = wellFormedClientRequestID(firstHeaderValue(headers, "x-request-id"))
	if !a.serverIssuedRequestIDs() && clientRequestID != "" {
		return clientRequestID, clientRequestID
	}
	if fallbackRequestID := strings.TrimSpace(opts.fallbackRequestID); fallbackRequestID != "" {
		return fallbackRequestID, clientRequestID
	}
	return a.newRequestID(), clientRequestID
}

func (a *App) serverIssuedRequestIDs() bool {
	return a != nil && a.requestIDSource == RequestIDSourceServer
}

func portableTrace(origin string) []string {
	trace := []string{"request_id", "recovery", "logging"}
	if origin != "" {
		trace = append(trace, "cors")
	}
	return trace
}

// preflightResponse answers a CORS preflight with the stage's declared method
// set. The answer is cache-safe — it does not depend on
// Access-Control-Request-Method — so `vary: origin` alone is sufficient and
// Access-Control-Request-Method is never echoed. A stage that declares no
// method answers no method: the header is omitted rather than echoed.
func preflightResponse(cors CORSConfig) Response {
	headers := map[string][]string{}
	if allowMethods := corsAllowMethodsValue(cors); allowMethods != "" {
		headers["access-control-allow-methods"] = []string{allowMethods}
	}
	return Response{
		Status:  204,
		Headers: headers,
	}
}

func errorCodeForError(err error) string {
	var portableErr *AppTheoryError
	if errors.As(err, &portableErr) {
		if strings.TrimSpace(portableErr.Code) != "" {
			return canonicalRuntimeErrorCode(portableErr.Code)
		}
		return errorCodeInternal
	}
	var appErr *AppError
	if errors.As(err, &appErr) {
		return canonicalRuntimeErrorCode(appErr.Code)
	}
	return errorCodeInternal
}

func (a *App) routeNotFoundResponse(allowed []string, requestID string, traceID string) (Response, string) {
	if len(allowed) > 0 {
		headers := map[string][]string{
			"allow": {formatAllowHeader(allowed)},
		}
		return a.httpErrorResponseWithRequestIDTraceID(errorCodeMethodNotAllowed, errorMessageMethodNotAllowed, headers, requestID, traceID), errorCodeMethodNotAllowed
	}
	return a.httpErrorResponseWithRequestIDTraceID(errorCodeNotFound, errorMessageNotFound, nil, requestID, traceID), errorCodeNotFound
}

func (a *App) applyPolicy(
	tier Tier,
	requestCtx *Context,
	requestID string,
	errorResponder requestErrorResponder,
) (Response, string, bool) {
	if tier != TierP2 || a.policy == nil {
		return Response{}, "", false
	}

	// The policy hook runs before authentication, so TenantID still carries the
	// caller-supplied header/query value. Pass a shallow copy whose TenantID is
	// cleared so a policy decision can never treat an unverified tenant as
	// authoritative; the untrusted value remains visible as RequestedTenantID.
	policyCtx := *requestCtx
	policyCtx.TenantID = ""
	policyCtx.RequestedTenantID = requestCtx.RequestedTenantID

	decision, err := a.policy(&policyCtx)
	if err != nil {
		if errorResponder != nil {
			return errorResponder(err, requestCtx.Request, requestID), errorCodeForError(err), true
		}
		return a.httpErrorResponseWithRequestIDTraceID(errorCodeInternal, errorMessageInternal, nil, requestID, requestCtx.TraceID), errorCodeInternal, true
	}
	if decision == nil {
		return Response{}, "", false
	}

	code := strings.TrimSpace(decision.Code)
	if code == "" {
		return Response{}, "", false
	}

	message := strings.TrimSpace(decision.Message)
	if message == "" {
		message = defaultPolicyMessage(code)
	}

	if errorResponder != nil {
		return errorResponder(&AppError{Code: code, Message: message}, requestCtx.Request, requestID), code, true
	}
	return a.httpErrorResponseWithRequestIDTraceID(code, message, decision.Headers, requestID, requestCtx.TraceID), code, true
}

func routeRequiresAuth(route route) bool {
	return route.AuthRequired || len(route.RequiredScopes) > 0 || len(route.RequiredAnyScope) > 0
}

func routeShouldResolvePrincipal(route route) bool {
	return route.OptionalAuth || routeRequiresAuth(route)
}

func (a *App) authorizeDenied(
	code string,
	message string,
	request Request,
	requestID string,
	errorResponder requestErrorResponder,
) (Response, string, bool) {
	if errorResponder != nil {
		return errorResponder(&AppError{Code: code, Message: message}, request, requestID), code, true
	}
	return a.httpErrorResponseWithRequestIDTraceID(code, message, nil, requestID, request.TraceID), code, true
}

func (a *App) authorize(
	route route,
	requestCtx *Context,
	requestID string,
	errorResponder requestErrorResponder,
) (Response, string, bool) {
	if !routeShouldResolvePrincipal(route) {
		return Response{}, "", false
	}

	requestCtx.MiddlewareTrace = append(requestCtx.MiddlewareTrace, "auth")

	principal, err := a.authenticate(requestCtx)
	if err != nil {
		if errorResponder != nil {
			return errorResponder(err, requestCtx.Request, requestID), errorCodeForError(err), true
		}
		return a.responseForHTTPErrorWithRequestIDTraceID(err, requestID, requestCtx.TraceID), errorCodeForError(err), true
	}

	if principal == nil {
		if !routeRequiresAuth(route) {
			return Response{}, "", false
		}
		return a.authorizeDenied(errorCodeUnauthorized, errorMessageUnauthorized, requestCtx.Request, requestID, errorResponder)
	}

	requestCtx.AuthIdentity = principal.Identity
	requestCtx.AuthPrincipal = principal
	a.bindVerifiedTenant(requestCtx, principal.Claims)

	if len(route.RequiredScopes) > 0 && !principalHasAllScopes(principal, route.RequiredScopes) {
		return a.authorizeDenied(errorCodeForbidden, errorMessageForbidden, requestCtx.Request, requestID, errorResponder)
	}

	if len(route.RequiredAnyScope) > 0 && !principalHasAnyScope(principal, route.RequiredAnyScope) {
		return a.authorizeDenied(errorCodeForbidden, errorMessageForbidden, requestCtx.Request, requestID, errorResponder)
	}

	return Response{}, "", false
}

func defaultPolicyMessage(code string) string {
	switch code {
	case errorCodeRateLimited:
		return errorMessageRateLimited
	case errorCodeOverloaded:
		return errorMessageOverloaded
	default:
		return errorMessageInternal
	}
}

func (a *App) newRequestID() string {
	if a == nil || a.ids == nil {
		return RandomIDGenerator{}.NewID()
	}
	return a.ids.NewID()
}

func firstHeaderValue(headers map[string][]string, key string) string {
	values := headers[strings.ToLower(strings.TrimSpace(key))]
	if len(values) == 0 {
		return ""
	}
	return values[0]
}

func extractTenantID(headers map[string][]string, query map[string][]string) string {
	tenant := firstHeaderValue(headers, "x-tenant-id")
	if tenant != "" {
		return tenant
	}
	if values := query["tenant"]; len(values) > 0 {
		return values[0]
	}
	return ""
}

func isCorsPreflight(method string, headers map[string][]string) bool {
	if strings.ToUpper(strings.TrimSpace(method)) != "OPTIONS" {
		return false
	}
	return firstHeaderValue(headers, "access-control-request-method") != ""
}

func remainingMSFromContext(ctx context.Context, clock Clock) int {
	deadline, ok := ctx.Deadline()
	if !ok {
		return 0
	}
	now := time.Now()
	if clock != nil {
		now = clock.Now()
	}
	d := deadline.Sub(now)
	if d <= 0 {
		return 0
	}
	return int(d / time.Millisecond)
}

func finalizeP1Response(resp Response, requestID, origin string, cors CORSConfig) Response {
	headers := canonicalizeHeaders(resp.Headers)
	if requestID != "" {
		headers["x-request-id"] = []string{requestID}
	}
	if origin != "" && corsOriginAllowed(origin, cors) {
		headers["access-control-allow-origin"] = []string{origin}
		headers["vary"] = Vary(headers["vary"], "origin")
		if cors.AllowCredentials {
			headers["access-control-allow-credentials"] = []string{"true"}
		}
		if allowHeaders := corsAllowHeadersValue(cors); allowHeaders != "" {
			headers["access-control-allow-headers"] = []string{allowHeaders}
		}
	}
	resp.Headers = headers
	return resp
}
