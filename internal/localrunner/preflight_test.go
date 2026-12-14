package localrunner

import (
	"strings"
	"testing"
)

// The environment every container the runner starts receives: the local region,
// the runner's own probe credential, the settings that keep an SDK off the
// network and off its checksum trailers, one endpoint override per declared
// backend, and the runner-owned control endpoints a handler's own client has to
// reach without being told about them.

// TestTheSecurityEnvironmentNamesEveryLocalEndpoint states the environment a
// handler gets. It is one map per class, so a class that must not receive a
// variable is asserted by its absence as well.
func TestTheSecurityEnvironmentNamesEveryLocalEndpoint(t *testing.T) {
	runner := &Runner{
		probeCredential: iamCredentialRecord{ //nolint:gosec // runner-issued local credentials, never valid against AWS
			AccessKeyID:  "AKIALOCALPROBE",
			Secret:       "probe-secret",
			SessionToken: "probe-token",
		},
		endpoints: []Endpoint{
			{Service: "dynamodb", URL: "http://127.0.0.1:8000"},
			{Service: backendSecretsManager, URL: "http://127.0.0.1:8001"},
		},
		lambdaInvokeURL: "http://127.0.0.1:9001",
		iamSTSURL:       "https://127.0.0.1:9002",
	}

	env := runner.securityEnvironment(imageClassGo)
	//nolint:gosec // the expected values are the runner's own local credentials, which are never valid against AWS
	for name, want := range map[string]string{
		"AWS_REGION":                       LocalRegion,
		"AWS_DEFAULT_REGION":               LocalRegion,
		"AWS_ACCESS_KEY_ID":                "AKIALOCALPROBE",
		"AWS_SECRET_ACCESS_KEY":            "probe-secret",
		"AWS_SESSION_TOKEN":                "probe-token",
		"AWS_EC2_METADATA_DISABLED":        "true",
		"AWS_CONFIG_FILE":                  "/dev/null",
		"AWS_SHARED_CREDENTIALS_FILE":      "/dev/null",
		"AWS_REQUEST_CHECKSUM_CALCULATION": "when_required",
		"AWS_RESPONSE_CHECKSUM_VALIDATION": "when_required",
		"AWS_ENDPOINT_URL_DYNAMODB":        "http://127.0.0.1:8000",
		"AWS_ENDPOINT_URL_SECRETS_MANAGER": "http://127.0.0.1:8001",
		lambdaEndpointEnv:                  "http://127.0.0.1:9001",
		iamSTSEndpointEnv:                  "https://127.0.0.1:9002",
	} {
		if got := env[name]; got != want {
			t.Fatalf("%s = %q, want %q (environment: %v)", name, got, want, env)
		}
	}
	// With more than one backend there is no single local endpoint to point a
	// service-agnostic client at, so the global override fails closed at a
	// closed local port instead of reaching a service that is not there. The
	// service-specific overrides above are the ones a handler's own client
	// resolves first.
	if got := env["AWS_ENDPOINT_URL"]; got != ClosedEndpoint {
		t.Fatalf("AWS_ENDPOINT_URL = %q with two backends, want the closed endpoint %q", got, ClosedEndpoint)
	}
	// Exactly one backend is that backend for every service.
	single := runner
	single.endpoints = []Endpoint{{Service: "dynamodb", URL: "http://127.0.0.1:8000"}}
	if got := single.securityEnvironment(imageClassGo)["AWS_ENDPOINT_URL"]; got != "http://127.0.0.1:8000" {
		t.Fatalf("AWS_ENDPOINT_URL = %q with one backend, want that backend", got)
	}
	// A Go container must not receive a CA bundle, because the Go SDK refuses a
	// config that carries one with a caller-supplied client.
	for name := range env {
		if strings.Contains(name, "CA_BUNDLE") {
			t.Fatalf("a Go container received %s", name)
		}
	}
}

// TestTheSecurityEnvironmentMountsTheCustomResourceShim states the custom-resource
// half: a run that invokes a handler's own provider reports its response through a
// URL whose port is dropped, so the shim and its host are named, and only a Node
// container is told to preload it.
func TestTheSecurityEnvironmentMountsTheCustomResourceShim(t *testing.T) {
	runner := &Runner{
		cfnShimPath:     "/opt/apptheory/cfn-shim.js",
		cfnResponsePort: "9050",
	}
	node := runner.securityEnvironment(imageClassNode)
	if node["APPTHEORY_LOCAL_CFN_PORT"] != "9050" {
		t.Fatalf("the Node environment has no custom-resource port: %v", node)
	}
	if node["APPTHEORY_LOCAL_CFN_HOST"] != controlLeafName {
		t.Fatalf("the Node environment has no custom-resource host: %v", node)
	}
	if !strings.Contains(node["NODE_OPTIONS"], nodeResponseShimPath) {
		t.Fatalf("the Node environment does not preload the shim: %q", node["NODE_OPTIONS"])
	}
	// A handler of another class names the same host and preloads nothing: it
	// has no NODE_OPTIONS to carry it.
	goEnv := runner.securityEnvironment(imageClassGo)
	if goEnv["APPTHEORY_LOCAL_CFN_PORT"] != "9050" {
		t.Fatalf("the Go environment has no custom-resource port: %v", goEnv)
	}
	if got, ok := goEnv["NODE_OPTIONS"]; ok {
		t.Fatalf("a Go container received NODE_OPTIONS=%q", got)
	}
}
