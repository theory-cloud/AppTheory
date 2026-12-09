package mcpfacade

import (
	"context"
	"testing"

	"github.com/stretchr/testify/require"

	apptheory "github.com/theory-cloud/apptheory/v7/runtime"
	"github.com/theory-cloud/apptheory/v7/runtime/oauth"
	"github.com/theory-cloud/apptheory/v7/runtime/refusal"
)

// Row 55: the upstream callback route was registered unwrapped, so its refusals
// -- the ones a real client hits most often (a replayed state, a mismatched iss,
// a revoked handle) -- were the only 4xx on the facade surface with no telemetry.
func TestRepro_AT55CallbackRefusalsEmitTheBoundedEvent(t *testing.T) {
	var events []refusal.Event
	config := validConfig(URLModePublicBaseURL)
	config.TransportPosture = TransportPostureRuntimeBearer
	config.RequireBearerToken = &oauth.RequireBearerTokenOptions{
		ResourceMetadataURL: "https://front.example.com/.well-known/oauth-protected-resource/acme/mcp",
		Validator:           func(*apptheory.Context, string) error { return nil },
	}
	config.CallbackHandler = func(*apptheory.Context) (*apptheory.Response, error) {
		return &apptheory.Response{
			Status:  400,
			Headers: map[string][]string{"content-type": {"application/json"}},
			Body:    []byte(`{"error":"invalid_request","error_description":"state does not match"}`),
		}, nil
	}
	config.RefusalHook = func(_ context.Context, event refusal.Event) { events = append(events, event) }

	app := apptheory.New()
	inventory, err := RegisterMCPFacade(app, config)
	require.NoError(t, err)
	require.NotEmpty(t, inventory.CallbackPattern)

	require.Equal(t, 400, serve(app, "GET", inventory.CallbackPattern, nil).Status)
	require.Len(t, events, 1, "a callback refusal must reach the telemetry hook")
	event := events[0]
	require.Equal(t, refusal.ClassFacade, event.Class)
	require.Equal(t, 400, event.Status)
	require.Equal(t, "invalid_request", event.Reason)
	require.Equal(t, inventory.CallbackPattern, event.Path)

	// The event is bounded: it never carries the query string, so the
	// authorization code, the state and any token in it cannot leak.
	require.NotContains(t, event.Path, "?")
	require.NotContains(t, event.Path, "code=")
}

// The authorized success control: a callback that serves its response emits
// nothing.
func TestRepro_AT55ServedCallbackEmitsNoRefusal(t *testing.T) {
	var events []refusal.Event
	config := validConfig(URLModePublicBaseURL)
	config.TransportPosture = TransportPostureRuntimeBearer
	config.RequireBearerToken = &oauth.RequireBearerTokenOptions{
		ResourceMetadataURL: "https://front.example.com/.well-known/oauth-protected-resource/acme/mcp",
		Validator:           func(*apptheory.Context, string) error { return nil },
	}
	config.CallbackHandler = func(*apptheory.Context) (*apptheory.Response, error) {
		return &apptheory.Response{Status: 302, Headers: map[string][]string{"location": {"/done"}}}, nil
	}
	config.RefusalHook = func(_ context.Context, event refusal.Event) { events = append(events, event) }

	app := apptheory.New()
	inventory, err := RegisterMCPFacade(app, config)
	require.NoError(t, err)
	require.Equal(t, 302, serve(app, "GET", inventory.CallbackPattern, nil).Status)
	require.Empty(t, events, "a served callback reports no refusal")
}
