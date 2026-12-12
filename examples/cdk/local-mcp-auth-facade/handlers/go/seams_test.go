package main

// The example-only inspection surface (/_state*) is a test seam, not part of the
// facade's authorization server. These tests pin the two properties the seam
// must have before the example is safe to copy:
//
//  1. An anonymous caller cannot read the broker/telemetry document, cannot seed
//     a pre-policy record with live upstream material, and cannot tombstone the
//     refresh families. Every /_state* route answers the uniform refusal.
//  2. The seams are absent unless the example's own configuration asks for them,
//     and asking for them without an admin credential fails closed when the
//     configuration is read.
//
// The real OAuth chain — discovery, dynamic registration, authorize + PKCE,
// server-side code exchange, refresh — must stay usable with the seams enabled,
// which is what TestRepro_AT_1_LegitimateJourneyStillWorks proves.

import (
	"encoding/json"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/theory-cloud/apptheory/v7/testkit"
)

const testAdminToken = "example-admin-token-0123456789"

// seamConfig builds a configuration from the environment, exactly as main()
// does, so a seam-enablement test exercises the same reader the app uses.
func seamConfig(t *testing.T) exampleConfig {
	t.Helper()
	t.Setenv("MCP_EXAMPLE_PUBLIC_BASE_URL", testBaseURL)
	t.Setenv("MCP_EXAMPLE_TEST_SEAMS", "1")
	t.Setenv("MCP_EXAMPLE_ADMIN_TOKEN", testAdminToken)
	cfg, err := configFromEnv()
	if err != nil {
		t.Fatalf("configFromEnv: %v", err)
	}
	return cfg
}

// testExampleConfig is the configuration every in-process test starts from: the
// example's ordinary settings plus the seams enabled with the admin credential,
// read through the same environment reader main() uses.
func testExampleConfig(t *testing.T, mutate func(*exampleConfig)) exampleConfig {
	t.Helper()
	cfg := seamConfig(t)
	cfg.upstreamClient = "example-upstream-client"
	cfg.subject = "person-1"
	cfg.handleTTL = time.Hour
	cfg.graceWindow = time.Second
	cfg.accessTTL = time.Minute
	if mutate != nil {
		mutate(&cfg)
	}
	return cfg
}

func adminHeaders() map[string]string {
	return map[string]string{"authorization": "Bearer " + testAdminToken}
}

// TestRepro_AT_1_AnonymousStateReadIsRefused: GET /_state without a credential
// must not hand out the broker families, the upstream counters, or the refusal
// log. It is the whole reason the seam is a seam.
func TestRepro_AT_1_AnonymousStateReadIsRefused(t *testing.T) {
	app, err := buildApp(seamConfig(t))
	if err != nil {
		t.Fatalf("build app: %v", err)
	}
	env := testkit.New()
	response := invoke(t, env, app, "GET", testBaseURL+"/_state", nil, nil)
	if response.StatusCode != 401 {
		t.Fatalf("anonymous GET /_state: want 401, got %d %s", response.StatusCode, response.Body)
	}
	if strings.Contains(response.Body, "families") {
		t.Fatalf("the anonymous refusal leaked the state document: %s", response.Body)
	}
}

// TestRepro_AT_1_AnonymousLegacySeamMintsNoCredential: the legacy seam hands out
// a refresh handle bound to live upstream material. An anonymous caller must not
// be able to mint one — register → seed → refresh is exactly the anonymous
// credential-minting chain the finding reported.
func TestRepro_AT_1_AnonymousLegacySeamMintsNoCredential(t *testing.T) {
	app, err := buildApp(seamConfig(t))
	if err != nil {
		t.Fatalf("build app: %v", err)
	}
	env := testkit.New()
	response := invoke(t, env, app, "POST", testBaseURL+"/_state/legacy",
		map[string]string{"content-type": "application/json"}, []byte(`{"client_id":"anonymous"}`))
	if response.StatusCode != 401 {
		t.Fatalf("anonymous POST /_state/legacy: want 401, got %d %s", response.StatusCode, response.Body)
	}
	if strings.Contains(response.Body, "refresh_token") {
		t.Fatalf("the anonymous refusal minted a credential: %s", response.Body)
	}
}

// TestRepro_AT_1_AnonymousSeamMutationIsRefused: every mutating seam answers the
// same uniform refusal, so an anonymous caller cannot tombstone the families or
// revoke the upstream grants either.
func TestRepro_AT_1_AnonymousSeamMutationIsRefused(t *testing.T) {
	app, err := buildApp(seamConfig(t))
	if err != nil {
		t.Fatalf("build app: %v", err)
	}
	env := testkit.New()
	for _, path := range []string{"/_state/revoke-family", "/_state/revoke-upstream-grant"} {
		response := invoke(t, env, app, "POST", testBaseURL+path, nil, nil)
		if response.StatusCode != 401 {
			t.Fatalf("anonymous POST %s: want 401, got %d %s", path, response.StatusCode, response.Body)
		}
	}
}

// TestRepro_AT_1_WrongAdminTokenIsRefused: a presented credential that is not the
// example's admin credential is refused, so the seam is gated by the value and
// not merely by the presence of a header.
func TestRepro_AT_1_WrongAdminTokenIsRefused(t *testing.T) {
	app, err := buildApp(seamConfig(t))
	if err != nil {
		t.Fatalf("build app: %v", err)
	}
	env := testkit.New()
	for _, header := range []string{"Bearer not-the-admin-token", "Basic " + testAdminToken, testAdminToken} {
		response := invoke(t, env, app, "GET", testBaseURL+"/_state",
			map[string]string{"authorization": header}, nil)
		if response.StatusCode != 401 {
			t.Fatalf("GET /_state with %q: want 401, got %d %s", header, response.StatusCode, response.Body)
		}
	}
}

// TestRepro_AT_1_StateSeamsAbsentUnlessEnabled: a configuration that does not ask
// for the seams mounts no seam route at all. Absent is stronger than gated: a
// deployment that copies the example does not carry the test surface.
func TestRepro_AT_1_StateSeamsAbsentUnlessEnabled(t *testing.T) {
	t.Setenv("MCP_EXAMPLE_PUBLIC_BASE_URL", testBaseURL)
	t.Setenv("MCP_EXAMPLE_TEST_SEAMS", "")
	t.Setenv("MCP_EXAMPLE_ADMIN_TOKEN", "")
	cfg, err := configFromEnv()
	if err != nil {
		t.Fatalf("configFromEnv: %v", err)
	}
	app, err := buildApp(cfg)
	if err != nil {
		t.Fatalf("build app: %v", err)
	}
	env := testkit.New()
	for _, probe := range []struct {
		method string
		path   string
	}{
		{"GET", "/_state"},
		{"POST", "/_state/legacy"},
		{"POST", "/_state/revoke-family"},
		{"POST", "/_state/revoke-upstream-grant"},
	} {
		response := invoke(t, env, app, probe.method, testBaseURL+probe.path, adminHeaders(), nil)
		if response.StatusCode != 404 {
			t.Fatalf("%s %s with the seams disabled: want 404, got %d %s",
				probe.method, probe.path, response.StatusCode, response.Body)
		}
	}
}

// TestRepro_AT_1_EnablingSeamsRequiresAdminToken: asking for the seams without an
// admin credential must fail closed when the configuration is read, so the app can
// never start with an ungated seam.
func TestRepro_AT_1_EnablingSeamsRequiresAdminToken(t *testing.T) {
	t.Setenv("MCP_EXAMPLE_PUBLIC_BASE_URL", testBaseURL)
	t.Setenv("MCP_EXAMPLE_TEST_SEAMS", "1")
	t.Setenv("MCP_EXAMPLE_ADMIN_TOKEN", "")
	if _, err := configFromEnv(); err == nil {
		t.Fatal("MCP_EXAMPLE_TEST_SEAMS=1 without MCP_EXAMPLE_ADMIN_TOKEN was accepted")
	}
	// A short token is refused too: the seam's credential is not decorative.
	t.Setenv("MCP_EXAMPLE_ADMIN_TOKEN", "short")
	if _, err := configFromEnv(); err == nil {
		t.Fatal("a 5-character admin token was accepted")
	}
}

// TestRepro_AT_1_LegitimateJourneyStillWorks is the guard, not the repro: with the
// seams enabled and the admin credential presented, the real authorization code +
// PKCE + refresh chain and the inspection document both keep working.
func TestRepro_AT_1_LegitimateJourneyStillWorks(t *testing.T) {
	app, err := buildApp(seamConfig(t))
	if err != nil {
		t.Fatalf("build app: %v", err)
	}
	env := testkit.New()
	clientID, tokens := authorizeAndExchange(t, env, app)
	if tokens["refresh_token"] == "" {
		t.Fatalf("the code exchange returned no route handle: %#v", tokens)
	}
	rotated := exchange(t, env, app, url.Values{
		"grant_type":    {"refresh_token"},
		"refresh_token": {tokens["refresh_token"]},
		"client_id":     {clientID},
	})
	if rotated["refresh_token"] == "" {
		t.Fatalf("the refresh returned no route handle: %#v", rotated)
	}
	admin := invoke(t, env, app, "GET", testBaseURL+"/_state", adminHeaders(), nil)
	if admin.StatusCode != 200 {
		t.Fatalf("the admin state read answered %d %s", admin.StatusCode, admin.Body)
	}
	var document map[string]any
	if err := json.Unmarshal([]byte(admin.Body), &document); err != nil {
		t.Fatalf("state body: %v", err)
	}
	if families, _ := document["families"].([]any); len(families) == 0 {
		t.Fatalf("the admin state read returned no families: %#v", document)
	}
	// The admin credential is the only thing that changed: the same document is
	// still refused without it.
	anonymous := invoke(t, env, app, "GET", testBaseURL+"/_state", nil, nil)
	if anonymous.StatusCode != 401 {
		t.Fatalf("anonymous state read after a legitimate journey: %d %s", anonymous.StatusCode, anonymous.Body)
	}
}
