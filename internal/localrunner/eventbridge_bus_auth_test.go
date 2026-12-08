package localrunner

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"
)

// Row 37: the run's EventBridge control bus is reached by every container on the
// shared network and by the harness, so it verifies the caller's SigV4 signature
// and refuses a credential another run issued. The bus keeps binding loopback
// only (control_listener.go); what changes here is who may publish.
//
// These cases pin both halves: an unsigned or foreign PutEvents is a 403 that
// dispatches nothing, this run's own credential still publishes and fires its
// rules, and the endpoint still answers on a loopback listener.

// at37Runtime is one registered rule that records the events it fires on.
type at37Runtime struct {
	mu      sync.Mutex
	fired   []map[string]any
	reached chan struct{}
}

// at37Runner is one run with a bound bus and one credential it issued.
func at37Runner(t *testing.T) (*Runner, iamCredentialRecord) {
	t.Helper()
	runner := iamTestRunner(t)
	runner.eventBus = newEventBridgeBus(RealClock{})
	// The bus is bound to its run where the run creates it (NewRunner), so a
	// hand-built run binds it the same way.
	runner.eventBus.bindRun(runner)
	return runner, at22Credential(t, runner)
}

// at37TestBus builds a bus bound to a synthetic run plus one credential that
// run issued, for the protocol cases that are not about authentication: they
// sign exactly as a function container's SDK client does, and keep the clock
// that fixes the envelope's time.
func at37TestBus(t *testing.T, clock Clock) (*eventBridgeBus, iamCredentialRecord) {
	t.Helper()
	runner, credential := at37Runner(t)
	bus := newEventBridgeBus(clock)
	bus.bindRun(runner)
	return bus, credential
}

// at37Rule registers one always-matching rule, as an armed deliverer does, and
// returns the record of what it fired on.
func at37Rule(t *testing.T, bus *eventBridgeBus) *at37Runtime {
	t.Helper()
	recorder := &at37Runtime{reached: make(chan struct{}, 8)}
	runtime := &eventBridgeRuleRuntime{
		rule: RuleSpec{LogicalID: "Rule", BusName: "default"},
		fire: func(_ context.Context, event map[string]any) {
			recorder.mu.Lock()
			recorder.fired = append(recorder.fired, event)
			recorder.mu.Unlock()
			select {
			case recorder.reached <- struct{}{}:
			default:
			}
		},
	}
	runtime.setActive(true)
	bus.register(runtime)
	return recorder
}

// at37Count reports how many events the rule fired on.
func (r *at37Runtime) count() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return len(r.fired)
}

const at37Body = `{"Entries":[{"Source":"app.test","DetailType":"Thing","Detail":"{\"k\":1}"}]}`

// at37PutEvents serves one PutEvents request, signed exactly as an SDK client
// signs it when credential is non-nil.
func at37PutEvents(t *testing.T, bus *eventBridgeBus, body string, credential *iamCredentialRecord) *httptest.ResponseRecorder {
	t.Helper()
	request := httptest.NewRequestWithContext(t.Context(), http.MethodPost,
		"http://127.0.0.1:4231/", strings.NewReader(body))
	request.Header.Set("Content-Type", eventBridgeJSONType)
	request.Header.Set("X-Amz-Target", eventBridgeTarget)
	if credential != nil {
		at22Sign(t, request, *credential, "events", body)
	}
	recorder := httptest.NewRecorder()
	bus.serveEventBridgeHTTP(t.Context(), recorder, request)
	return recorder
}

// TestRepro_AT37UnsignedPutEventsIsForbiddenAndDispatchesNothing is the row's
// proving sentence: with no signature the bus must answer 403 and must not fire
// a rule.
func TestRepro_AT37UnsignedPutEventsIsForbiddenAndDispatchesNothing(t *testing.T) {
	runner, _ := at37Runner(t)
	rule := at37Rule(t, runner.eventBus)

	recorder := at37PutEvents(t, runner.eventBus, at37Body, nil)
	if recorder.Code != http.StatusForbidden {
		t.Fatalf("an unsigned PutEvents = %d %s, want 403", recorder.Code, recorder.Body.String())
	}
	select {
	case <-rule.reached:
		t.Fatal("an unsigned PutEvents fired the run's rule")
	case <-time.After(200 * time.Millisecond):
	}
	if fired := rule.count(); fired != 0 {
		t.Fatalf("an unsigned PutEvents fired %d event(s)", fired)
	}
}

// TestRepro_AT37AnotherRunsCredentialCannotPublish proves the run scoping: a
// co-resident run's containers hold verifiable credentials, and this run's bus
// must refuse them.
func TestRepro_AT37AnotherRunsCredentialCannotPublish(t *testing.T) {
	runner, _ := at37Runner(t)
	rule := at37Rule(t, runner.eventBus)
	foreign := at22ForeignCredential(t, runner)

	recorder := at37PutEvents(t, runner.eventBus, at37Body, &foreign)
	if recorder.Code != http.StatusForbidden {
		t.Fatalf("a co-resident run's PutEvents = %d %s, want 403", recorder.Code, recorder.Body.String())
	}
	if fired := rule.count(); fired != 0 {
		t.Fatalf("a co-resident run's PutEvents fired %d event(s)", fired)
	}
}

// TestAT37ControlThisRunsCredentialPublishes is the authorized-success control:
// this run's own credential publishes, and its rule still fires.
func TestAT37ControlThisRunsCredentialPublishes(t *testing.T) {
	runner, credential := at37Runner(t)
	rule := at37Rule(t, runner.eventBus)

	recorder := at37PutEvents(t, runner.eventBus, at37Body, &credential)
	if recorder.Code != http.StatusOK {
		t.Fatalf("this run's PutEvents = %d %s, want 200", recorder.Code, recorder.Body.String())
	}
	var response struct {
		FailedEntryCount int              `json:"FailedEntryCount"`
		Entries          []map[string]any `json:"Entries"`
	}
	if err := json.Unmarshal(recorder.Body.Bytes(), &response); err != nil {
		t.Fatalf("decode the PutEvents response: %v: %s", err, recorder.Body.String())
	}
	if response.FailedEntryCount != 0 || len(response.Entries) != 1 || response.Entries[0]["EventId"] == nil {
		t.Fatalf("PutEvents response = %+v", response)
	}
	select {
	case <-rule.reached:
	case <-time.After(2 * time.Second):
		t.Fatal("this run's PutEvents did not fire the rule")
	}
}

// TestAT37ControlTheBusStillBindsLoopbackOnly pins the half the row explicitly
// keeps: the endpoint is served on a loopback listener over the run's own
// control listener, it answers the preflight probe, and enforcing the signature
// did not move it onto a wildcard address.
func TestAT37ControlTheBusStillBindsLoopbackOnly(t *testing.T) {
	runner, credential := at37Runner(t)
	rule := at37Rule(t, runner.eventBus)
	if err := runner.startEventBridgeBus(t.Context()); err != nil {
		t.Fatalf("start the EventBridge bus: %v", err)
	}
	t.Cleanup(func() {
		for _, listener := range runner.listeners {
			_ = listener.Close() //nolint:errcheck // the test ends
		}
	})
	endpoint, err := url.Parse(runner.eventBusURL)
	if err != nil {
		t.Fatalf("parse the bus endpoint %q: %v", runner.eventBusURL, err)
	}
	if host := endpoint.Hostname(); host != "127.0.0.1" {
		t.Fatalf("the bus endpoint is %q, want the loopback address", runner.eventBusURL)
	}

	unsignedRequest, err := http.NewRequestWithContext(t.Context(), http.MethodPost, runner.eventBusURL, strings.NewReader(at37Body))
	if err != nil {
		t.Fatalf("build the unsigned request: %v", err)
	}
	unsignedRequest.Header.Set("Content-Type", eventBridgeJSONType)
	unsignedRequest.Header.Set("X-Amz-Target", eventBridgeTarget)
	unsigned, err := http.DefaultClient.Do(unsignedRequest)
	if err != nil {
		t.Fatalf("post to the bus: %v", err)
	}
	defer func() { _ = unsigned.Body.Close() }() //nolint:errcheck // the body is read below
	payload, readErr := io.ReadAll(unsigned.Body)
	if readErr != nil {
		t.Fatalf("read the unsigned response: %v", readErr)
	}
	if unsigned.StatusCode != http.StatusForbidden {
		t.Fatalf("an unsigned PutEvents over the listener = %d %s, want 403", unsigned.StatusCode, payload)
	}

	signedRequest, err := http.NewRequestWithContext(t.Context(), http.MethodPost, runner.eventBusURL, strings.NewReader(at37Body))
	if err != nil {
		t.Fatalf("build the signed request: %v", err)
	}
	signedRequest.Header.Set("Content-Type", eventBridgeJSONType)
	signedRequest.Header.Set("X-Amz-Target", eventBridgeTarget)
	at22Sign(t, signedRequest, credential, "events", at37Body)
	signed, err := http.DefaultClient.Do(signedRequest)
	if err != nil {
		t.Fatalf("post the signed request to the bus: %v", err)
	}
	defer func() { _ = signed.Body.Close() }() //nolint:errcheck // the body is read below
	if signed.StatusCode != http.StatusOK {
		body, readErr := io.ReadAll(signed.Body)
		if readErr != nil {
			t.Fatalf("read the signed response: %v", readErr)
		}
		t.Fatalf("this run's PutEvents over the listener = %d %s, want 200", signed.StatusCode, body)
	}
	select {
	case <-rule.reached:
	case <-time.After(2 * time.Second):
		t.Fatal("this run's PutEvents over the listener did not fire the rule")
	}
}
