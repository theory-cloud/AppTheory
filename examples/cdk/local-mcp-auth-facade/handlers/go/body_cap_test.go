package main

// Scan row 19: the root token alias parsed an unauthenticated request body with
// no bound, and the app set no `Limits.MaxRequestBytes`, so only the upstream
// service bounded what the example would read. These tests pin both bounds and
// the ordinary refresh the alias must keep serving.

import (
	"net/http"
	"net/url"
	"strings"
	"testing"

	"github.com/theory-cloud/apptheory/v7/testkit"
)

// TestRepro_AT19_AnOversizedRootTokenBodyIsRefused sends a body over the alias's
// documented bound and requires the refusal to be the alias's own OAuth-shaped
// answer, not a parse of the caller's bytes.
func TestRepro_AT19_AnOversizedRootTokenBodyIsRefused(t *testing.T) {
	app, err := buildApp(testExampleConfig(t, nil))
	if err != nil {
		t.Fatalf("build app: %v", err)
	}
	env := testkit.New()
	oversized := url.Values{
		"grant_type":    {"refresh_token"},
		"refresh_token": {strings.Repeat("h", rootTokenAliasMaxBodyBytes)},
	}.Encode()
	response := invoke(t, env, app, http.MethodPost, testBaseURL+"/token",
		map[string]string{"content-type": "application/x-www-form-urlencoded"}, []byte(oversized))
	if response.StatusCode != http.StatusRequestEntityTooLarge {
		t.Fatalf("an oversized alias body must be refused with 413, got %d %s", response.StatusCode, response.Body)
	}
	if !strings.Contains(response.Body, `"error":"invalid_request"`) {
		t.Fatalf("the refusal must use the alias's OAuth error shape: %s", response.Body)
	}
	if strings.Contains(response.Body, "h h h") {
		t.Fatalf("the refusal echoed the caller's body: %s", response.Body)
	}
}

// TestRepro_AT19_TheAppBoundsEveryBody proves the example's app carries a bound
// at all. The runtime default is 0 (uncapped), so without `Limits.MaxRequestBytes`
// a body of any size is normalized and handed to a handler. The body here is over
// the app's bound and the alias's bound at once, so this row proves the outer
// bound refuses before routing; the alias row above proves the inner one.
func TestRepro_AT19_TheAppBoundsEveryBody(t *testing.T) {
	app, err := buildApp(testExampleConfig(t, nil))
	if err != nil {
		t.Fatalf("build app: %v", err)
	}
	env := testkit.New()
	response := invoke(t, env, app, http.MethodPost, testBaseURL+"/token",
		map[string]string{"content-type": "application/x-www-form-urlencoded"},
		[]byte(strings.Repeat("a", exampleMaxRequestBytes+1024)))
	if response.StatusCode != http.StatusRequestEntityTooLarge {
		t.Fatalf("a body over the app's bound must be refused with 413, got %d %s", response.StatusCode, response.Body)
	}

	// Ordinary success control: a legal refresh body is still served by the alias.
	clientID, tokens := authorizeAndExchange(t, env, app)
	legal := url.Values{
		"grant_type":    {"refresh_token"},
		"refresh_token": {tokens["refresh_token"]},
		"client_id":     {clientID},
	}.Encode()
	rotated := invoke(t, env, app, http.MethodPost, testBaseURL+"/token",
		map[string]string{"content-type": "application/x-www-form-urlencoded"}, []byte(legal))
	if rotated.StatusCode != http.StatusOK {
		t.Fatalf("a legal refresh must still be served: %d %s", rotated.StatusCode, rotated.Body)
	}
}
