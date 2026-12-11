package apptheory

import (
	"context"
	"testing"
)

// Row 60: an authenticated app logged, traced and dimensioned the request under
// the caller's own x-tenant-id value whenever the authenticator bound no tenant
// claim. The verified principal is the only tenant an authenticated request has;
// the caller's value stays visible as RequestedTenantID for correlation.
func TestRepro_AT60AuthenticatedLogUsesOnlyTheVerifiedTenant(t *testing.T) {
	var gotLog LogRecord
	app := New(
		WithTier(TierP2),
		// No tenant claim configured: authentication succeeds, nothing binds a
		// tenant.
		WithAuthPrincipalHook(func(*Context) (*AuthPrincipal, error) {
			return &AuthPrincipal{Identity: "subject-1"}, nil
		}),
		WithObservability(ObservabilityHooks{Log: func(r LogRecord) { gotLog = r }}),
	)
	app.Get("/protected", func(ctx *Context) (*Response, error) {
		return MustJSON(200, map[string]string{"tenant": ctx.TenantID}), nil
	}, RequireAuth())

	resp := app.Serve(context.Background(), Request{
		Method:  "GET",
		Path:    "/protected",
		Headers: map[string][]string{"x-tenant-id": {"caller-tenant"}},
	})
	if resp.Status != 200 {
		t.Fatalf("expected 200, got %d", resp.Status)
	}
	if gotLog.TenantID != "" {
		t.Fatalf("an authenticated request with no verified tenant was logged under the caller's value %q", gotLog.TenantID)
	}

	// The authorized success control: a verified claim is still logged, and an app
	// with no authenticator keeps its header-derived tenant.
	var verified LogRecord
	verifying := New(
		WithTier(TierP2),
		WithTenantClaim("tenant"),
		WithAuthPrincipalHook(func(*Context) (*AuthPrincipal, error) {
			return &AuthPrincipal{Identity: "subject-1", Claims: map[string]any{"tenant": "verified-tenant"}}, nil
		}),
		WithObservability(ObservabilityHooks{Log: func(r LogRecord) { verified = r }}),
	)
	verifying.Get("/protected", func(ctx *Context) (*Response, error) { return MustJSON(200, map[string]string{}), nil }, RequireAuth())
	verifying.Serve(context.Background(), Request{
		Method:  "GET",
		Path:    "/protected",
		Headers: map[string][]string{"x-tenant-id": {"caller-tenant"}},
	})
	if verified.TenantID != "verified-tenant" {
		t.Fatalf("the verified tenant must still be logged, got %q", verified.TenantID)
	}

	var headerOnly LogRecord
	open := New(
		WithTier(TierP2),
		WithObservability(ObservabilityHooks{Log: func(r LogRecord) { headerOnly = r }}),
	)
	open.Get("/x", func(ctx *Context) (*Response, error) { return MustJSON(200, map[string]string{}), nil })
	open.Serve(context.Background(), Request{
		Method:  "GET",
		Path:    "/x",
		Headers: map[string][]string{"x-tenant-id": {"caller-tenant"}},
	})
	if headerOnly.TenantID != "caller-tenant" {
		t.Fatalf("an app with no authenticator keeps its header-derived tenant, got %q", headerOnly.TenantID)
	}
}
