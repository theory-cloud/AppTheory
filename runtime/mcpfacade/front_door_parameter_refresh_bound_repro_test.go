package mcpfacade

import (
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	apptheory "github.com/theory-cloud/apptheory/v7/runtime"
)

// clearErr clears the stub's recorded failure so the test can model a repaired
// parameter.
func (r *stubFrontDoorReader) clearErr() {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.err = nil
}

// Row 02/16/17: a failed secret read must honour the SSM refresh bound.
//
// The cache used to gate both the TTL branch and the refresh-floor branch on a
// populated value, so an unreadable parameter was never recorded as read and
// every request drove a fresh Parameter Store call. The failing-first control
// below fires many requests while the parameter read fails and asserts the
// reader saw exactly one call; the ordinary authorized-success control asserts
// the same cache still admits a correct header and still picks up a rotation.
func TestRepro_AT02FailedSecretReadHonoursRefreshBound(t *testing.T) {
	reader := &stubFrontDoorReader{err: errors.New("ssm: AccessDeniedException")}
	app := apptheory.New()
	inventory, err := RegisterMCPFacade(app, frontedParameterConfig(reader.read, 0))
	require.NoError(t, err)
	pattern := inventory.Routes[0].MCPPattern

	for attempt := 0; attempt < 5; attempt++ {
		requireForbidden(t, serve(app, "POST", pattern, presentedFrontDoorHeader(frontDoorTestSecret)))
	}
	require.Equal(t, 1, reader.callCount(),
		"an unreadable parameter is re-read at most once per refresh floor, not once per request")

	// The protected-resource route shares the cache and must not drive a second
	// read either.
	require.Equal(t, 403, serve(app, "GET", inventory.Routes[0].ProtectedResourcePattern, nil).Status)
	require.Equal(t, 1, reader.callCount())

	// After the floor the cache is allowed to re-probe, so a repaired parameter
	// is picked up without a redeploy.
	time.Sleep(frontDoorSecretRefreshFloor + 10*time.Millisecond)
	reader.set(frontDoorTestSecret)
	reader.clearErr()
	require.Equal(t, 204, serve(app, "POST", pattern, presentedFrontDoorHeader(frontDoorTestSecret)).Status,
		"the authorized success control still admits the correct header after a repair")
	require.Equal(t, 2, reader.callCount())
}

// TestRepro_AT02FailedSecretReadKeepsInvalidValuesBounded covers the two
// non-error failure shapes (empty and out-of-alphabet values): they are read
// failures for this purpose and are bounded identically.
func TestRepro_AT02FailedSecretReadKeepsInvalidValuesBounded(t *testing.T) {
	for _, value := range []string{"", "contains a space and is long enough", "too-short"} {
		reader := &stubFrontDoorReader{value: value}
		app := apptheory.New()
		inventory, err := RegisterMCPFacade(app, frontedParameterConfig(reader.read, 0))
		require.NoError(t, err)
		pattern := inventory.Routes[0].MCPPattern

		for attempt := 0; attempt < 4; attempt++ {
			requireForbidden(t, serve(app, "POST", pattern, map[string][]string{
				"x-front-door": {strings.Repeat("z", len(frontDoorTestSecret))},
			}))
		}
		require.Equal(t, 1, reader.callCount(),
			"an invalid parameter value is re-read at most once per refresh floor")
	}
}
