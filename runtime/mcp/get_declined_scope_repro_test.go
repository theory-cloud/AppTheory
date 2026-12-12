package mcp

import (
	"context"
	"strings"
	"testing"

	apptheory "github.com/theory-cloud/apptheory/v7/runtime"
)

// serveGETForRow71 invokes the GET handler with the given headers.
func serveGETForRow71(t *testing.T, s *Server, headers map[string][]string) *apptheory.Response {
	t.Helper()
	resp, err := invokeHandlerWithMethod(context.Background(), s, "GET", nil, headers)
	if err != nil {
		t.Fatalf("invoke GET: %v", err)
	}
	return resp
}

// Row 71: WithDeclinedGETValidationFirst reordered EVERY plain GET, including a
// Last-Event-ID replay and a stream-open GET on a deployment that does serve the
// stream. For those the spec's mandatory unsupported-protocol-version 400 must
// still come first, and the session check must not shadow it.
func TestRepro_AT71TheOptionAffectsOnlyTheDeclinedGET(t *testing.T) {
	// A deployment that SERVES the stream: no GET is declined here, so the option
	// must not change any ordering.
	serving := NewServer("test", "dev",
		WithInitialSessionListenerEnabled(true),
		WithDeclinedGETValidationFirst(true),
	)
	sessionID := initializeSession(t, serving)

	// No session header: in the default order the mandatory protocol-version 400
	// answers first, and in the declined-GET order the session check would answer
	// first -- which is exactly the reordering this row records.
	_ = sessionID
	headers := map[string][]string{
		"accept":               {"text/event-stream"},
		"mcp-protocol-version": {"1999-01-01"},
	}
	resp := serveGETForRow71(t, serving, headers)
	if resp.Status != 400 || !strings.Contains(string(resp.Body), "unsupported MCP-Protocol-Version") {
		t.Fatalf("a stream-open GET must keep the mandatory protocol-version 400 first: %d %s",
			resp.Status, resp.Body)
	}

	// A Last-Event-ID replay is not a declined GET either.
	replay := map[string][]string{
		"accept":               {"text/event-stream"},
		"mcp-protocol-version": {"1999-01-01"},
		headerLastEventID:      {"event-1"},
	}
	resp = serveGETForRow71(t, serving, replay)
	if resp.Status != 400 || !strings.Contains(string(resp.Body), "unsupported MCP-Protocol-Version") {
		t.Fatalf("a replay GET must keep the mandatory protocol-version 400 first: %d %s",
			resp.Status, resp.Body)
	}

	// The authorized success control: the declined GET still gets the
	// validation-first order the option exists for -- header validation before the
	// session check, observable because a missing Accept header is reported
	// instead of a missing session.
	declining := NewServer("test", "dev",
		WithInitialSessionListenerEnabled(false),
		WithDeclinedGETValidationFirst(true),
	)
	declined := initializeSession(t, declining)
	resp = serveGETForRow71(t, declining, map[string][]string{
		"mcp-session-id": {declined},
	})
	if resp.Status != 400 || !strings.Contains(string(resp.Body), "requires Accept") {
		t.Fatalf("the declined GET keeps the validation-first order: %d %s", resp.Status, resp.Body)
	}
}
