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
// keeps the authorized cases: a CORS preflight mock declares headers and no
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
// Row 89: the sandbox network's egress denial, measured and dispositioned.
// ---------------------------------------------------------------------------

// TestLimit_AT89_TheSandboxNetworkCannotDenyEgressByIsolation holds the row's
// outcome as the measured limit it is, through the same code path that issues
// the docker commands and recorded by a fake CLI.
//
// The network-level denial is expressible - `--internal` - and it does deny
// egress: a container on an internal network cannot reach a literal external
// address. It cannot be used here, because it also denies the two paths the
// runner itself needs. Measured against this harness's own runner:
//
//   - a container on an internal network keeps only its on-link subnet route
//     (`172.18.0.0/16 dev eth0 ... scope link`, no default route), so it cannot
//     reach `host.docker.internal` - HTTP 000 to a listener on the host, where
//     the runner publishes its control fronts;
//   - Docker publishes no port on an internal network (`docker port` reports
//     `no public port '5000' published` for a container started with `-p`),
//     where the emulator profile's loopback ports come from;
//   - disabling the bridge driver's masquerade instead keeps the default route
//     but blocks `host.docker.internal` as well (HTTP 000), because reaching the
//     VM's host-gateway address needs that NAT.
//
// So the run network stays a plain bridge: the sandbox's egress denial is the
// DNS sinkhole (the second control in TestControl_AT89), and the network half of
// the row is reported as remaining work rather than claimed as fixed. The
// positive control that the isolation *would* work - an internal network denying
// egress while a peer on the same network answers - is why this is a limit and
// not a misreading of the row.
func TestLimit_AT89_TheSandboxNetworkCannotDenyEgressByIsolation(t *testing.T) {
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
	if containsArgument(networkCreate, "--internal") {
		t.Fatalf("an internal run network cannot reach host.docker.internal, where the control fronts "+
			"live, and publishes no emulator port: %v", networkCreate)
	}
	for _, escape := range []string{"macvlan", "host", "--network=host"} {
		if containsArgument(networkCreate, escape) {
			t.Fatalf("the sandbox network uses a driver with host egress: %v", networkCreate)
		}
	}
	if !containsArgument(networkCreate, "bridge") {
		t.Fatalf("the run network must stay the plain bridge this limit is measured against: %v", networkCreate)
	}
}

// TestControl_AT89_ContainersShareTheRunNetwork is the positive control: the
// run's emulator and its function container are attached to the same network,
// the emulator keeps its service alias there so the function resolves it, the
// function container keeps the DNS sinkhole that is the egress denial this row
// can actually rely on, and neither container is moved to the default bridge or
// the host network.
func TestControl_AT89_ContainersShareTheRunNetwork(t *testing.T) {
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
