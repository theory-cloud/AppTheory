package localcloudfront

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"
)

// cacheEntriesFor returns the entries currently stored in the gateway's cache.
func cacheEntriesFor(gateway *Gateway) map[string]CacheEntry {
	gateway.Cache.mu.Lock()
	defer gateway.Cache.mu.Unlock()
	entries := make(map[string]CacheEntry, len(gateway.Cache.entries))
	for key, entry := range gateway.Cache.entries {
		entries[key] = entry
	}
	return entries
}

// viewerResponseMutator returns a Lambda@Edge viewer-response association plus
// the invoker that rewrites the response headers the way a real viewer-response
// function does: it echoes the headers it received and applies mutate.
func viewerResponseMutator(t *testing.T, mutate func(headers map[string]any)) (*EdgeFunction, EdgeInvoker) {
	t.Helper()
	association := &EdgeFunction{EventType: edgeViewerResponse, Version: "1", Function: "ViewerFn"}
	invoker := fakeEdgeInvoker(func(_ context.Context, _ string, _ time.Duration, payload []byte) ([]byte, error) {
		var event struct {
			Records []struct {
				CF struct {
					Response struct {
						Headers map[string][]struct {
							Key   string `json:"key"`
							Value string `json:"value"`
						} `json:"headers"`
					} `json:"response"`
				} `json:"cf"`
			} `json:"Records"`
		}
		if err := json.Unmarshal(payload, &event); err != nil || len(event.Records) == 0 {
			t.Fatalf("edge event: %v %s", err, payload)
		}
		headers := map[string]any{}
		for name, entries := range event.Records[0].CF.Response.Headers {
			values := make([]any, 0, len(entries))
			for _, entry := range entries {
				values = append(values, map[string]any{"key": entry.Key, "value": entry.Value})
			}
			headers[name] = values
		}
		mutate(headers)
		return json.Marshal(map[string]any{"status": "200", "statusDescription": "OK", "headers": headers})
	})
	return association, invoker
}

func setEdgeHeader(headers map[string]any, name, value string) {
	headers[name] = []any{map[string]any{"key": name, "value": value}}
}

// Row 31: a streamed response must be cached with the origin-facing headers and
// the TTL the origin's headers produce, not with what a viewer-response stage
// made of them. Otherwise one viewer's mutation (here: replacing `private` with
// `public, max-age=600`) makes a private object cacheable and its headers leak
// to every later viewer.
func TestRepro_AT31StreamedCacheUsesTheOriginFacingSnapshot(t *testing.T) {
	origin := &fakeStreamOrigin{
		header: http.Header{
			"Content-Type":  []string{"text/event-stream"},
			"Cache-Control": []string{"private"},
		},
		chunks: []string{"one\n"},
	}
	distribution := testDistribution(streamingBehavior(), nil, testOrigin("origin", "origin.example"))
	association, invoker := viewerResponseMutator(t, func(headers map[string]any) {
		setEdgeHeader(headers, "cache-control", "public, max-age=600")
		setEdgeHeader(headers, "x-viewer", "mutated")
	})
	distribution.DefaultBehavior.EdgeLambdas = map[string]*EdgeFunction{edgeViewerResponse: association}
	gateway := NewGateway(distribution, &Topology{}, map[string]Origin{"origin": origin}, nil, t.Logf)
	gateway.EdgeInvoker = invoker

	first := serveGateway(gateway, http.MethodGet, "http://viewer.example/x", "", nil)
	if first.Code != http.StatusOK || first.Body.String() != "one\n" {
		t.Fatalf("first response: %d %q", first.Code, first.Body.String())
	}
	if first.Header().Get("x-viewer") != "mutated" {
		t.Fatalf("the viewer-response stage must still run: %v", first.Header())
	}
	if entries := cacheEntriesFor(gateway); len(entries) != 0 {
		for key, entry := range entries {
			t.Fatalf("a `private` origin response must not be cached (%s: cache-control=%q x-viewer=%q)",
				key, entry.Response.Header.Get("Cache-Control"), entry.Response.Header.Get("X-Viewer"))
		}
	}

	second := serveGateway(gateway, http.MethodGet, "http://viewer.example/x", "", nil)
	if second.Code != http.StatusOK {
		t.Fatalf("second response: %d", second.Code)
	}
	if origin.fetchCount() != 2 {
		t.Fatalf("origin fetches: %d; a viewer-response function cannot make a private object cacheable",
			origin.fetchCount())
	}
	if second.Header().Get("x-cache") != cacheMissHeader {
		t.Fatalf("second x-cache: %q", second.Header().Get("x-cache"))
	}
}

// The authorized positive control for row 31: a genuinely cacheable object is
// still cached, and the stored headers are the origin's.
func TestRepro_AT31StreamedCacheStoresOriginHeaders(t *testing.T) {
	origin := &fakeStreamOrigin{
		header: http.Header{
			"Content-Type":  []string{"text/event-stream"},
			"Cache-Control": []string{"max-age=60"},
			"X-Origin":      []string{"yes"},
		},
		chunks: []string{"one\n"},
	}
	distribution := testDistribution(streamingBehavior(), nil, testOrigin("origin", "origin.example"))
	association, invoker := viewerResponseMutator(t, func(headers map[string]any) {
		setEdgeHeader(headers, "x-viewer", "mutated")
	})
	distribution.DefaultBehavior.EdgeLambdas = map[string]*EdgeFunction{edgeViewerResponse: association}
	gateway := NewGateway(distribution, &Topology{}, map[string]Origin{"origin": origin}, nil, t.Logf)
	gateway.EdgeInvoker = invoker

	if got := serveGateway(gateway, http.MethodGet, "http://viewer.example/x", "", nil); got.Code != http.StatusOK {
		t.Fatalf("first response: %d", got.Code)
	}
	entries := cacheEntriesFor(gateway)
	if len(entries) != 1 {
		t.Fatalf("a cacheable streamed object must be stored: %d entries", len(entries))
	}
	for _, entry := range entries {
		if got := entry.Response.Header.Get("X-Viewer"); got != "" {
			t.Fatalf("the cached headers carry a viewer-response mutation: x-viewer=%q", got)
		}
		if got := entry.Response.Header.Get("X-Origin"); got != "yes" {
			t.Fatalf("the cached headers lost the origin header: x-origin=%q", got)
		}
		if got := entry.Response.Header.Get("Cache-Control"); got != "max-age=60" {
			t.Fatalf("the cached headers carry the viewer's cache-control: %q", got)
		}
	}
	second := serveGateway(gateway, http.MethodGet, "http://viewer.example/x", "", nil)
	if second.Header().Get("x-cache") != cacheHitHeader {
		t.Fatalf("second x-cache: %q", second.Header().Get("x-cache"))
	}
	if origin.fetchCount() != 1 {
		t.Fatalf("origin fetches: %d", origin.fetchCount())
	}
}

// Row 32: the viewer country is the gateway's own contribution to the origin
// request. A caller-supplied CloudFront-Viewer-Country must be deleted before
// the gateway sets its value, so a spoofed country never reaches the origin --
// including when this run has no configured country at all.
func TestRepro_AT32ViewerCountryIsNeverTheViewersValue(t *testing.T) {
	cases := []struct {
		name          string
		viewerCountry string
		expect        string
	}{
		{name: "no configured country", viewerCountry: "", expect: ""},
		{name: "configured country wins", viewerCountry: "US", expect: "US"},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			origin := okOrigin("ok")
			gateway := NewGateway(
				testDistribution(cachedBehavior(cachePolicyWithCountry()), nil, testOrigin("origin", "origin.example")),
				&Topology{}, map[string]Origin{"origin": origin}, nil, t.Logf)
			gateway.ViewerCountry = testCase.viewerCountry

			serveGateway(gateway, http.MethodGet, "http://viewer.example/x", "", map[string]string{
				"CloudFront-Viewer-Country": "ZZ",
			})
			if len(origin.requests) != 1 {
				t.Fatalf("the origin was fetched %d times", len(origin.requests))
			}
			if got := origin.requests[0].Header.Get("CloudFront-Viewer-Country"); got != testCase.expect {
				t.Fatalf("origin saw CloudFront-Viewer-Country=%q, want %q; the viewer's value must never be forwarded",
					got, testCase.expect)
			}
		})
	}
}

// Row 33: the per-request bound on field-level encryption work. Ten fields are
// encrypted; an eleventh matching field refuses the request before any further
// RSA wrap, so one pattern cannot drive unbounded RSA work per request.
func TestRepro_AT33FieldEncryptionIsBoundedPerRequest(t *testing.T) {
	key, _ := testRSAKey(t)
	profile := &FieldLevelEncryptionProfile{
		LogicalID: "Profile",
		Entities: []EncryptionEntity{{
			PublicKeyID:   "Key",
			ProviderID:    "DEMO",
			FieldPatterns: []string{"card"},
		}},
	}
	keys := map[string]*PublicKey{"Key": {LogicalID: "Key", Name: "DEMOKEY", key: &key.PublicKey}}

	form := func(fields int) []byte {
		pairs := make([]string, 0, fields)
		for index := 0; index < fields; index++ {
			pairs = append(pairs, "card=411111111111111"+string(rune('0'+index)))
		}
		return []byte(strings.Join(pairs, "&"))
	}

	// The authorized success control: exactly ten matching fields still encrypt.
	if _, err := encryptFormBody(form(10), profile, keys, nil); err != nil {
		t.Fatalf("ten matching fields must be encrypted: %v", err)
	}

	encrypted, err := encryptFormBody(form(11), profile, keys, nil)
	if err == nil {
		t.Fatalf("eleven matching fields must be refused before any further RSA wrap, not encrypted (%d bytes produced)",
			len(encrypted))
	}
	if !strings.Contains(err.Error(), "up to 10 data fields") {
		t.Fatalf("the refusal must name the documented ceiling, got %v", err)
	}
}

// Row 85: a bridge failure must not hand sandbox code a host-realm object. The
// classic vm escape is `error.constructor.constructor('return process')()`; when
// the error comes from the host realm that reaches the host process, so the
// function below reports whether it escaped.
func TestRepro_AT85BridgeErrorsCannotCrossTheRealmBoundary(t *testing.T) {
	code := `
		var crypto = require('crypto');
		function handler(event) {
			var escaped = 'no';
			var detail = '';
			try {
				crypto.createHash('not-a-real-algorithm').update('abc').digest('hex');
			} catch (error) {
				try {
					var host = error.constructor.constructor('return process')();
					if (host && typeof host.pid === 'number') {
						escaped = 'yes';
						detail = 'host process id ' + host.pid;
					}
				} catch (nested) {
					detail = String(nested && nested.message);
				}
			}
			return { statusCode: 200, headers: {
				'x-escaped': { value: escaped },
				'x-detail': { value: detail }
			}, cookies: {} };
		}`
	result, err := NewExecutor().Execute(context.Background(), testFunction(runtimeJS20, code), testRequestEvent("viewer-request"))
	if err != nil {
		t.Fatalf("execute: %v", err)
	}
	if result.Response == nil {
		t.Fatalf("unexpected result: %+v", result)
	}
	if got := result.Response.Headers["x-escaped"].Value; got != "no" {
		t.Fatalf("a bridge error let the function reach the host realm: x-escaped=%q x-detail=%q",
			got, result.Response.Headers["x-detail"].Value)
	}
	if got := result.Response.Headers["x-detail"].Value; got == "" {
		t.Fatalf("the refusal must still be described to the function: %+v", result.Response.Headers)
	}
}

// The authorized success control for row 85: the bridge still answers every
// documented operation correctly through the JSON boundary.
func TestRepro_AT85BridgeStillServesDocumentedOperations(t *testing.T) {
	code := `
		var crypto = require('crypto');
		function handler(event) {
			var digest = crypto.createHash('sha256').update('abc').digest('hex');
			var mac = crypto.createHmac('sha256', 'key').update('abc').digest('hex');
			return { statusCode: 200, headers: {
				'x-digest': { value: digest },
				'x-mac': { value: mac }
			}, cookies: {} };
		}`
	result, err := NewExecutor().Execute(context.Background(), testFunction(runtimeJS20, code), testRequestEvent("viewer-request"))
	if err != nil {
		t.Fatalf("execute: %v", err)
	}
	if got := result.Response.Headers["x-digest"].Value; got != "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad" {
		t.Fatalf("sha256 = %q", got)
	}
	if got := result.Response.Headers["x-mac"].Value; got != "9c196e32dc0175f86f4b1cb89289d6619de6bee699e4c378e68309ed97a1a6ab" {
		t.Fatalf("hmac = %q", got)
	}
}

// cachePolicyWithCountry is a cache policy that forwards the location header
// the row 32 control needs.
func cachePolicyWithCountry() *CachePolicy {
	return &CachePolicy{Headers: HeaderForwarding{Mode: ForwardWhitelist, Names: []string{
		headerCloudFrontViewerCountry,
	}}}
}
