package localrunner

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

// Row 35: the JWT verifier cache used to be keyed on the route's JWKS endpoint
// alone while each verifier captures the accepted issuer list and the audience,
// so the first route to touch an endpoint fixed the audience for every later
// route on it. Two MCP endpoints behind one issuer -- the ordinary case -- would
// then accept each other's tokens.
func TestRepro_AT35JWTVerifierCacheKeysTheWholeConfiguration(t *testing.T) {
	key := newJWTTestKey(t)
	issuer, closeServer := jwtTestIssuer(t, key)
	defer closeServer()

	audienceA := []string{issuer.Accepted[0] + "/a/mcp"}
	audienceB := []string{issuer.Accepted[0] + "/b/mcp"}
	routeA := Route{
		JWKSURL:         issuer.JWKSURL,
		AcceptedIssuers: issuer.Accepted,
		JWTJWTests:      nil,
		JWTAudience:     audienceA,
	}
	routeB := routeA
	routeB.JWTAudience = audienceB

	transport := &Transport{Now: time.Now, Clock: NewTestClock(time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC))}

	verifierA, err := transport.jwtVerifier(routeA)
	require.NoError(t, err)
	verifierB, err := transport.jwtVerifier(routeB)
	require.NoError(t, err)
	require.NotSame(t, verifierA, verifierB,
		"two audiences on one JWKS endpoint must not share one verifier")
	require.Equal(t, audienceA, verifierA.issuer.Audience)
	require.Equal(t, audienceB, verifierB.issuer.Audience)

	// The authorized success control: the same configuration still reuses one
	// verifier, so the cache does what it exists for.
	again, err := transport.jwtVerifier(routeA)
	require.NoError(t, err)
	require.Same(t, verifierA, again)
	require.Len(t, transport.jwtVerifiers, 2)

	// A route whose issuer set differs is a different verifier too.
	routeC := routeA
	routeC.AcceptedIssuers = append([]string(nil), issuer.Accepted...)
	routeC.AcceptedIssuers = append(routeC.AcceptedIssuers, "https://other-issuer.example")
	verifierC, err := transport.jwtVerifier(routeC)
	require.NoError(t, err)
	require.NotSame(t, verifierA, verifierC, "a different issuer set must not share the cached verifier")
}

// Row 30: a watch reload swaps the surface, and the caches that were derived
// from the old surface used to survive it, so a route's reloaded-away authorizer
// configuration kept deciding requests and a cached authorizer decision kept
// admitting a caller the new surface refuses.
func TestRepro_AT30SetSurfaceInvalidatesDerivedCaches(t *testing.T) {
	key := newJWTTestKey(t)
	issuer, closeServer := jwtTestIssuer(t, key)
	defer closeServer()

	route := Route{
		Class:           APIHTTPV2,
		Method:          "GET",
		Path:            "/protected",
		RouteKey:        "GET /protected",
		AuthorizerKind:  AuthorizerKindJWT,
		AcceptedIssuers: issuer.Accepted,
		JWKSURL:         issuer.JWKSURL,
		JWTAudience:     []string{"client-a"},
		AuthorizerIdentitySources: []string{
			"$request.header.Authorization",
		},
	}
	transport := &Transport{
		API:      APISpec{Class: APIHTTPV2, LogicalID: "Api", Stage: "$default", Routes: []Route{route}},
		Invokers: map[string]Invoker{},
		Now:      time.Now,
		Clock:    NewTestClock(time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)),
	}

	request := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/protected", nil)
	token := key.token(t, map[string]any{
		"iss": issuer.Accepted[0], "aud": "client-a", "sub": "u",
		"exp": transport.Clock.Now().Add(time.Hour).Unix(),
	})
	request.Header.Set("Authorization", "Bearer "+token)

	result, err := transport.authorize(request, route, nil, "/protected", nil, "req")
	require.NoError(t, err)
	require.Zero(t, result.Status)
	require.NotEmpty(t, transport.jwtVerifiers)

	// The reload narrows the audience, so the token that was just admitted must
	// not be admitted again.
	narrowed := route
	narrowed.JWTAudience = []string{"client-b"}
	transport.SetSurface(APISpec{Class: APIHTTPV2, LogicalID: "Api", Stage: "$default", Routes: []Route{narrowed}},
		map[string]Invoker{})
	require.Empty(t, transport.jwtVerifiers, "a reload invalidates the verifiers it derived")

	result, err = transport.authorize(request, narrowed, nil, "/protected", nil, "req")
	require.NoError(t, err)
	require.Equal(t, http.StatusUnauthorized, result.Status,
		"the reloaded audience refuses the token the previous configuration admitted")

	// The authorized success control: a token minted for the reloaded audience is
	// admitted, so the reload did not simply break authorization.
	reloaded := key.token(t, map[string]any{
		"iss": issuer.Accepted[0], "aud": "client-b", "sub": "u",
		"exp": transport.Clock.Now().Add(time.Hour).Unix(),
	})
	request.Header.Set("Authorization", "Bearer "+reloaded)
	result, err = transport.authorize(request, narrowed, nil, "/protected", nil, "req")
	require.NoError(t, err)
	require.Zero(t, result.Status)
}
