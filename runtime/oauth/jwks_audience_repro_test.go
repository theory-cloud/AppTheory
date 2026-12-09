package oauth_test

import (
	"testing"

	"github.com/stretchr/testify/require"

	apptheory "github.com/theory-cloud/apptheory/v7/runtime"
	"github.com/theory-cloud/apptheory/v7/runtime/oauth"
)

// Row 72: a bearer validator that requires no audience accepts every token its
// issuer signed, whichever resource the token was minted for, so two routes on
// one issuer accept each other's tokens. The pinned contract calls for an exact
// match against the route-derived audience, so a validator with no audience
// decision may not be constructed at all: the decision must be made at the
// construction site.
func TestRepro_AT72JWKSValidatorRequiresAnAudienceDecision(t *testing.T) {
	_, err := oauth.NewJWKSValidator(oauth.JWKSValidatorOptions{
		Issuer:  "https://issuer.example.com",
		JWKSURI: "https://issuer.example.com/jwks.json",
	})
	require.Error(t, err, "a validator that would accept every audience must not be constructed")
	require.Contains(t, err.Error(), "must bound the audience it accepts")

	// The authorized positive controls: a route-derived audience, and the
	// explicit audience-free declaration, both construct.
	routeDerived, err := oauth.NewJWKSValidator(oauth.JWKSValidatorOptions{
		Issuer:  "https://issuer.example.com",
		JWKSURI: "https://issuer.example.com/jwks.json",
		RequiredAudience: func(*apptheory.Context) (string, error) {
			return "https://issuer.example.com/acme/mcp", nil
		},
	})
	require.NoError(t, err)
	require.NotNil(t, routeDerived)

	audienceFree, err := oauth.NewJWKSValidator(oauth.JWKSValidatorOptions{
		Issuer:           "https://issuer.example.com",
		JWKSURI:          "https://issuer.example.com/jwks.json",
		AllowAnyAudience: true,
	})
	require.NoError(t, err, "an explicit audience-free declaration still constructs")
	require.NotNil(t, audienceFree)
}
