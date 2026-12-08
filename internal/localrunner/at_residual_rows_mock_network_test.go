package localrunner

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// ---------------------------------------------------------------------------
// Row 87: a REST MOCK integration's declared response body.
// ---------------------------------------------------------------------------

// TestRepro_AT87_MockBodySurvivesDerivation is the failing-first repro:
// the construct's metadata endpoint is a MOCK integration whose body is declared
// in the integration response's ResponseTemplates (cdk/lib/mcp-protected-resource.ts).
// The runner kept the status and headers and dropped the document, so the local
// endpoint answered 200 with no body.
func TestRepro_AT87_MockBodySurvivesDerivation(t *testing.T) {
	document := `{"resource":"https://mcp.localhost/.well-known/oauth-protected-resource","authorization_servers":["https://auth.localhost"]}`
	props := restMethodProperties{
		HTTPMethod: "GET",
		ResourceID: json.RawMessage(`{"Ref":"Res"}`),
		Integration: struct {
			Type                 string                    `json:"Type"`
			URI                  json.RawMessage           `json:"Uri"`
			ResponseTransferMode string                    `json:"ResponseTransferMode"`
			IntegrationResponses []restIntegrationResponse `json:"IntegrationResponses"`
		}{
			Type: mockIntegration,
			IntegrationResponses: []restIntegrationResponse{{
				StatusCode:         "200",
				ResponseParameters: map[string]string{"method.response.header.Content-Type": "'application/json'"},
				ResponseTemplates:  map[string]string{"application/json": document},
			}},
		},
	}
	stack := assemblyStack{Name: "Stack"}
	route, err := restMockRoute(stack, map[string]string{"Res": "/.well-known/oauth-protected-resource"}, "Method", props)
	if err != nil {
		t.Fatalf("mock route: %v", err)
	}
	if route.Mock == nil {
		t.Fatal("a MOCK integration must produce a mock route")
	}
	if route.Mock.Body != document {
		t.Fatalf("declared mock body = %q, want %q", route.Mock.Body, document)
	}
	if route.Mock.ContentType != "application/json" {
		t.Fatalf("declared mock content type = %q, want application/json", route.Mock.ContentType)
	}
}

// TestRepro_AT87_TheTransportServesTheDeclaredMockBody proves the body reaches
// the caller: the transport writes it, with the declared content type, and
// invokes no function.
func TestRepro_AT87_TheTransportServesTheDeclaredMockBody(t *testing.T) {
	document := `{"resource":"https://mcp.localhost/.well-known/oauth-protected-resource"}`
	api := APISpec{Class: APIRESTV1, LogicalID: "Rest", Routes: []Route{{
		Class: APIRESTV1, Method: "GET", Path: "/.well-known/oauth-protected-resource",
		Mock: &MockResponse{
			StatusCode:  http.StatusOK,
			Headers:     map[string]string{"Content-Type": "application/json; charset=utf-8"},
			Body:        document,
			ContentType: "application/json",
		},
	}}}
	server := httptest.NewServer(NewTransport(api, map[string]Invoker{}, make(chan struct{}, 1), t.Logf))
	defer server.Close()
	request, err := http.NewRequestWithContext(context.Background(), http.MethodGet,
		server.URL+"/.well-known/oauth-protected-resource", nil)
	if err != nil {
		t.Fatal(err)
	}
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = response.Body.Close() }() //nolint:errcheck // test cleanup
	body, _ := readAllString(response.Body)      //nolint:errcheck // the body is read below
	if response.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", response.StatusCode)
	}
	if body != document {
		t.Fatalf("body = %q, want the declared document %q", body, document)
	}
	if contentType := response.Header.Get("Content-Type"); !strings.Contains(contentType, "application/json") {
		t.Fatalf("Content-Type = %q", contentType)
	}
}

// TestControl_AT87_CorsPreflightStaysBodylessAndMultipleTemplatesAreDeterministic
// keeps the authorised cases: a CORS preflight mock declares headers and no
// template, so it stays a bodyless 200 with its headers; a declaration with two
// templates answers the first non-empty body in content-type order.
func TestControl_AT87_CorsPreflightStaysBodylessAndMultipleTemplatesAreDeterministic(t *testing.T) {
	body, contentType, err := mockResponseBody("Stack", "Method", restIntegrationResponse{
		StatusCode:         "200",
		ResponseParameters: map[string]string{"method.response.header.Access-Control-Allow-Origin": "'*'"},
	})
	if err != nil {
		t.Fatalf("no template: %v", err)
	}
	if body != "" || contentType != "" {
		t.Fatalf("a template-less mock declared %q/%q", body, contentType)
	}
	body, contentType, err = mockResponseBody("Stack", "Method", restIntegrationResponse{
		StatusCode:        "200",
		ResponseTemplates: map[string]string{"application/json": "", "text/plain": "hello"},
	})
	if err != nil {
		t.Fatalf("two templates: %v", err)
	}
	if body != "hello" || contentType != "text/plain" {
		t.Fatalf("deterministic choice = %q/%q, want the non-empty text/plain template", body, contentType)
	}
	if _, _, err := mockResponseBody("Stack", "Method", restIntegrationResponse{
		StatusCode:        "200",
		ContentHandling:   "CONVERT_TO_BINARY",
		ResponseTemplates: map[string]string{"application/octet-stream": "bytes"},
	}); err == nil {
		t.Fatal("a binary MOCK response must be reported, not answered as text")
	}
}

// ---------------------------------------------------------------------------
// Row 89: the sandbox network denies external egress.
// ---------------------------------------------------------------------------

// TestRepro_AT89_TheSandboxNetworkIsInternal is the failing-first repro, driven
// through the code path that issues the docker commands and recorded by a fake
// CLI: the run's network was created as a plain bridge, so a function container
// kept a route to the internet and the DNS sinkhole was its only obstacle. A
// connection to a literal address, or to a name in the resolver's own cache,
// left the sandbox.
func TestRepro_AT89_TheSandboxNetworkIsInternal(t *testing.T) {
	var networkCreate []string
	runner := &Runner{
		network: "run-net",
		appHash: "app",
		options: Options{Backends: []string{backendDynamoDB}},
		docker: &Docker{exec: func(_ context.Context, argv []string) (string, string, error) {
			if len(argv) > 2 && argv[1] == "network" && argv[2] == "create" {
				networkCreate = append([]string(nil), argv...)
			}
			return "created", "", nil
		}},
	}
	if err := runner.ensureNetwork(context.Background()); err != nil {
		t.Fatalf("ensureNetwork: %v", err)
	}
	if len(networkCreate) == 0 {
		t.Fatal("the runner did not create a network")
	}
	if !containsArgument(networkCreate, "--internal") {
		t.Fatalf("the sandbox network is not internal, so containers keep egress: %v", networkCreate)
	}
	if containsArgument(networkCreate, "macvlan") || containsArgument(networkCreate, "host") {
		t.Fatalf("the sandbox network uses a driver with host egress: %v", networkCreate)
	}
}

// TestControl_AT89_ContainersShareTheInternalNetwork is the positive control:
// external egress is denied, intra-network traffic is not. The run's emulator and
// its function container are attached to the same internal network, the emulator
// keeps its service alias there, the function container keeps the DNS sinkhole,
// and neither container is moved to the default bridge or the host network.
func TestControl_AT89_ContainersShareTheInternalNetwork(t *testing.T) {
	emulator := ContainerArgv(ContainerOptions{
		Name:    "run-dynamodb",
		Network: "run-net",
		Aliases: []string{"dynamodb"},
		Image:   "dynamodb-local",
		Detach:  true,
	})
	function := ContainerArgv(ContainerOptions{
		Name:    "run-fn",
		Network: "run-net",
		Image:   "function-image",
		Detach:  true,
	})
	for name, argv := range map[string][]string{"emulator": emulator, "function": function} {
		network := argumentValue(argv, "--network")
		if network != "run-net" {
			t.Fatalf("%s container network = %q (%v), want run-net", name, network, argv)
		}
		if !containsArgument(argv, ClosedDNSServer) {
			t.Fatalf("%s container lost the DNS sinkhole: %v", name, argv)
		}
		for _, escape := range []string{"host", "bridge", "none"} {
			if network == escape {
				t.Fatalf("%s container is attached to %q", name, escape)
			}
		}
	}
	// Intra-network reachability: the emulator answers on its service name, and
	// the function container is on that same network, so the name resolves.
	if !containsArgument(emulator, "--network-alias") {
		t.Fatalf("the emulator has no network alias, so the function cannot resolve it: %v", emulator)
	}
	if alias := argumentValue(emulator, "--network-alias"); alias != "dynamodb" {
		t.Fatalf("emulator alias = %q", alias)
	}
	if claimed := argumentValue(function, "--network-alias"); claimed != "" {
		t.Fatalf("the function container must not claim the emulator's alias: %q", claimed)
	}
}
