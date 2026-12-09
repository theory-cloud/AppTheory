package microvm

import (
	"context"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	apptheory "github.com/theory-cloud/apptheory/v7/runtime"
)

// bindingReproController builds the canonical real controller the route-binding
// repros drive, with the caller's own provider/registry fakes.
func bindingReproController(t *testing.T, now time.Time, options ...ControllerOption) (*Controller, *realControllerProvider) {
	t.Helper()

	provider := newRealControllerProvider(now)
	base := []ControllerOption{
		withDisabledControllerLogging(),
		WithControllerClock(fixedControllerClock{now: now}),
		WithControllerIDGenerator(fixedControllerIDs{id: "session-binding"}),
	}
	controller, err := NewRealController(provider, NewMemorySessionRegistry(), append(base, options...)...)
	require.NoError(t, err)
	return controller, provider
}

// bindingReproApp registers the controller routes on an app whose tenant comes
// from the verified principal's claim, which is the posture the surface
// requires.
func bindingReproApp(t *testing.T, now time.Time, claims map[string]any, controller *Controller) *apptheory.App {
	t.Helper()

	app := apptheory.New(
		apptheory.WithTier(apptheory.TierP1),
		apptheory.WithClock(fixedControllerClock{now: now}),
		apptheory.WithIDGenerator(fixedControllerIDs{id: "req-binding"}),
		apptheory.WithAuthPrincipalHook(func(*apptheory.Context) (*apptheory.AuthPrincipal, error) {
			return &apptheory.AuthPrincipal{Identity: "subject-1", Claims: claims}, nil
		}),
		apptheory.WithTenantClaim("tenant_id"),
	)
	_, err := RegisterControllerRoutes(app, controller)
	require.NoError(t, err)
	return app
}

// legacyBindingReproApp registers the controller routes on an app that
// authenticates through the identity-only hook, so no tenant is derived from a
// verified claim.
func legacyBindingReproApp(t *testing.T, now time.Time, controller *Controller) *apptheory.App {
	t.Helper()

	app := apptheory.New(
		apptheory.WithTier(apptheory.TierP1),
		apptheory.WithClock(fixedControllerClock{now: now}),
		apptheory.WithIDGenerator(fixedControllerIDs{id: "req-legacy-binding"}),
		apptheory.WithAuthHook(func(*apptheory.Context) (string, error) {
			return "subject-1", nil
		}),
	)
	_, err := RegisterControllerRoutes(app, controller)
	require.NoError(t, err)
	return app
}

func bindingReproRunBody(tenantID string, namespace string) []byte {
	return []byte(`{"tenant_id":"` + tenantID + `","namespace":"` + namespace + `","image_ref":"image-ref","network_connector_ref":"network-ref"}`)
}

// Row 41: the MicroVM namespace was taken from the request body, the
// x-namespace-id header or the namespace query and then copied into both sides
// of the authorization check, so the namespace was never bound to the verified
// principal and the check could not fail.
func TestRepro_AT41CallerSuppliedNamespaceIsNotAuthoritative(t *testing.T) {
	now := time.Unix(9100, 0).UTC()
	controller, provider := bindingReproController(t, now)

	// The verified principal carries a tenant claim and no namespace claim: the
	// surface can bind a tenant but it has no namespace authority to bind, so a
	// caller-selected namespace must not be honored.
	app := bindingReproApp(t, now, map[string]any{"tenant_id": "tenant-1"}, controller)

	resp := app.Serve(context.Background(), apptheory.Request{
		Method: "POST",
		Path:   "/microvms",
		Headers: map[string][]string{
			"x-tenant-id":    {"tenant-1"},
			"x-namespace-id": {"caller-namespace"},
			"x-request-id":   {"req-at41-run"},
			"content-type":   {"application/json"},
		},
		Body: bindingReproRunBody("tenant-1", "caller-namespace"),
	})
	require.Equal(t, 403, resp.Status, "a caller-selected namespace must never authorize a MicroVM session, got body %s", string(resp.Body))
	require.Contains(t, string(resp.Body), ErrorCodeTenantBindingViolation)
	require.Equal(t, ProviderRunInput{}, provider.lastRunInput)
}

// Row 41, invoke adapter: the same caller-derived namespace reached
// ControllerInvokeRequest.AuthContext, so the invoke path had the same
// tautology and would proxy into any namespace the caller named.
func TestRepro_AT41InvokeNamespaceIsNotAuthoritative(t *testing.T) {
	now := time.Unix(9200, 0).UTC()
	controller, provider := bindingReproController(t, now)
	app := bindingReproApp(t, now, map[string]any{"tenant_id": "tenant-1"}, controller)

	// Seed the session the caller will try to reach; the seeding request itself is
	// the run case above, so its outcome is not asserted here.
	app.Serve(context.Background(), apptheory.Request{
		Method: "POST",
		Path:   "/microvms",
		Headers: map[string][]string{
			"x-tenant-id":    {"tenant-1"},
			"x-namespace-id": {"caller-namespace"},
			"x-request-id":   {"req-at41-invoke-seed"},
			"content-type":   {"application/json"},
		},
		Body: bindingReproRunBody("tenant-1", "caller-namespace"),
	})
	provider.lastInvokeInput = ProviderInvokeInput{}

	resp := app.Serve(context.Background(), apptheory.Request{
		Method: "GET",
		Path:   "/microvms/session-binding/invoke/hello",
		Headers: map[string][]string{
			"x-tenant-id":    {"tenant-1"},
			"x-namespace-id": {"caller-namespace"},
			"x-request-id":   {"req-at41-invoke"},
		},
	})
	require.Equal(t, 403, resp.Status, "the invoke adapter must refuse a caller-selected namespace, got body %s", string(resp.Body))
	require.Contains(t, string(resp.Body), ErrorCodeTenantBindingViolation)
	require.Equal(t, ProviderInvokeInput{}, provider.lastInvokeInput)
}

// Row 49: when the app configured no principal-aware resolver the controller
// route surface fell back to the caller's x-tenant-id header, body tenant_id or
// tenant_id query value, so any authenticated caller could act as any tenant.
// The compatibility path now fails closed: no verified tenant, no controller
// request.
func TestRepro_AT49LegacyCallerTenantIsRefused(t *testing.T) {
	now := time.Unix(9300, 0).UTC()
	controller, provider := bindingReproController(t, now)
	app := legacyBindingReproApp(t, now, controller)

	resp := app.Serve(context.Background(), apptheory.Request{
		Method: "POST",
		Path:   "/microvms",
		Headers: map[string][]string{
			"x-tenant-id":    {"tenant-1"},
			"x-namespace-id": {"namespace-1"},
			"x-request-id":   {"req-at49-run"},
			"content-type":   {"application/json"},
		},
		Body: bindingReproRunBody("tenant-1", "namespace-1"),
	})
	require.Equal(t, 403, resp.Status, "an unverified caller tenant must never authorize a MicroVM session, got body %s", string(resp.Body))
	require.Contains(t, string(resp.Body), ErrorCodeTenantBindingViolation)
	require.Contains(t, string(resp.Body), controllerTenantNotVerifiedMessage)
	require.Equal(t, ProviderRunInput{}, provider.lastRunInput)
}

// Row 49, invoke adapter: the compatibility path also proxied into a workload
// under a caller-selected tenant.
func TestRepro_AT49LegacyCallerTenantInvokeIsRefused(t *testing.T) {
	now := time.Unix(9400, 0).UTC()
	controller, provider := bindingReproController(t, now)
	app := legacyBindingReproApp(t, now, controller)

	// Seed the session the caller will try to reach under its own tenant; the
	// seeding request itself is the run case above, so its outcome is not
	// asserted here.
	app.Serve(context.Background(), apptheory.Request{
		Method: "POST",
		Path:   "/microvms",
		Headers: map[string][]string{
			"x-tenant-id":    {"tenant-1"},
			"x-namespace-id": {"namespace-1"},
			"x-request-id":   {"req-at49-invoke-seed"},
			"content-type":   {"application/json"},
		},
		Body: bindingReproRunBody("tenant-1", "namespace-1"),
	})
	provider.lastInvokeInput = ProviderInvokeInput{}

	resp := app.Serve(context.Background(), apptheory.Request{
		Method: "GET",
		Path:   "/microvms/session-binding/invoke/hello",
		Headers: map[string][]string{
			"x-tenant-id":    {"tenant-1"},
			"x-namespace-id": {"namespace-1"},
			"x-request-id":   {"req-at49-invoke"},
		},
	})
	require.Equal(t, 403, resp.Status, "the invoke adapter must refuse an unverified caller tenant, got body %s", string(resp.Body))
	require.Contains(t, string(resp.Body), ErrorCodeTenantBindingViolation)
	require.Contains(t, string(resp.Body), controllerTenantNotVerifiedMessage)
	require.Equal(t, ProviderInvokeInput{}, provider.lastInvokeInput)
}

// Control for rows 41 and 49: an authenticated principal whose claims carry both
// the tenant and the namespace still reaches every controller route, the session
// is keyed under the verified namespace, and a caller that omits the tenant and
// namespace entirely is served from the verified claims rather than refused.
func TestControl_AT41_AT49VerifiedPrincipalReachesControllerRoutes(t *testing.T) {
	now := time.Unix(9500, 0).UTC()
	controller, provider := bindingReproController(t, now, WithControllerNamespaceClaim("namespace_id"))
	app := bindingReproApp(t, now, map[string]any{"tenant_id": "tenant-1", "namespace_id": "namespace-1"}, controller)

	// (1) The caller restates the verified tenant and namespace: authorized.
	restated := app.Serve(context.Background(), apptheory.Request{
		Method: "POST",
		Path:   "/microvms",
		Headers: map[string][]string{
			"x-tenant-id":    {"tenant-1"},
			"x-namespace-id": {"namespace-1"},
			"x-request-id":   {"req-control-restated"},
			"content-type":   {"application/json"},
		},
		Body: bindingReproRunBody("tenant-1", "namespace-1"),
	})
	require.Equal(t, 200, restated.Status, "the verified principal must still reach its routes, got body %s", string(restated.Body))
	require.Equal(t, "tenant-1", provider.lastRunInput.TenantID)
	require.Equal(t, "namespace-1", provider.lastRunInput.Namespace)

	// (2) The caller names no tenant and no namespace at all: the verified claims
	// supply both, so the run is still authorized and keyed correctly.
	claimsOnly := app.Serve(context.Background(), apptheory.Request{
		Method: "POST",
		Path:   "/microvms",
		Headers: map[string][]string{
			"x-request-id": {"req-control-claims-only"},
			"content-type": {"application/json"},
		},
		Body: []byte(`{"image_ref":"image-ref","network_connector_ref":"network-ref"}`),
	})
	require.Equal(t, 200, claimsOnly.Status, "the verified claims must supply the binding when the caller names none, got body %s", string(claimsOnly.Body))
	require.Equal(t, "tenant-1", provider.lastRunInput.TenantID)
	require.Equal(t, "namespace-1", provider.lastRunInput.Namespace)

	// (3) A session-scoped command and the invoke proxy still work under the
	// verified binding.
	fetched := app.Serve(context.Background(), apptheory.Request{
		Method:  "GET",
		Path:    "/microvms/session-binding",
		Headers: map[string][]string{"x-request-id": {"req-control-get"}},
	})
	require.Equal(t, 200, fetched.Status, "a session read under the verified binding must succeed, got body %s", string(fetched.Body))
	require.Contains(t, string(fetched.Body), `"session_id":"session-binding"`)

	invoked := app.Serve(context.Background(), apptheory.Request{
		Method: "GET",
		Path:   "/microvms/session-binding/invoke/hello",
		Headers: map[string][]string{
			"x-tenant-id":    {"tenant-1"},
			"x-namespace-id": {"namespace-1"},
			"x-request-id":   {"req-control-invoke"},
		},
	})
	require.Equal(t, 200, invoked.Status, "the invoke adapter must still proxy under the verified binding, got body %s", string(invoked.Body))
	require.Contains(t, string(invoked.Body), `"path":"/hello"`)
	require.Equal(t, "namespace-1", provider.lastInvokeInput.Namespace)

	// (4) A caller that names a namespace the principal does not hold is refused,
	// so the surface is bound rather than merely permissive.
	unbound := app.Serve(context.Background(), apptheory.Request{
		Method: "POST",
		Path:   "/microvms",
		Headers: map[string][]string{
			"x-namespace-id": {"other-namespace"},
			"x-request-id":   {"req-control-unbound"},
			"content-type":   {"application/json"},
		},
		Body: bindingReproRunBody("tenant-1", "other-namespace"),
	})
	require.Equal(t, 403, unbound.Status, "a namespace outside the verified principal must be refused, got body %s", string(unbound.Body))
	require.Contains(t, string(unbound.Body), controllerNamespaceBindingMismatchMessage)
}
