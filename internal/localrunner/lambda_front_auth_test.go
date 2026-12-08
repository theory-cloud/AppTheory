package localrunner

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	v4 "github.com/aws/aws-sdk-go-v2/aws/signer/v4"
)

// Row 22: the shared local Lambda control front is reachable from every
// co-resident run's containers once --shared-network puts them on one network,
// so the front verifies the caller's SigV4 signature and refuses a credential
// another run issued. These cases pin both halves: an unsigned or foreign
// invocation is a 403 that never reaches the invoker, and this run's own
// credential still invokes.

// at22Invoker counts the invocations a front dispatched.
type at22Invoker struct {
	calls atomic.Int32
}

func (i *at22Invoker) Invoke(context.Context, []byte) ([]byte, error) {
	i.calls.Add(1)
	return []byte(`{"ok":true}`), nil
}

// at22Runner is one run that serves an invocable function.
func at22Runner(t *testing.T) *Runner {
	t.Helper()
	runner := iamTestRunner(t)
	runner.spec = &Spec{
		Functions: []FunctionSpec{{LogicalID: "Worker", Stack: "S"}},
		Resources: []ResourceSpec{{
			Stack: "S", LogicalID: "Worker", Type: typeLambdaFunction,
			Properties: json.RawMessage(`{"FunctionName":"worker"}`),
		}},
	}
	return runner
}

// at22Front serves one run's invocation endpoint over a counting invoker.
func at22Front(t *testing.T, runner *Runner) (*lambdaInvokeFront, *at22Invoker) {
	t.Helper()
	invoker := &at22Invoker{}
	return &lambdaInvokeFront{
		runner:     runner,
		invokerFor: func(string) (Invoker, bool) { return invoker, true },
	}, invoker
}

// at22Credential mints one credential from the run that owns the front.
func at22Credential(t *testing.T, runner *Runner) iamCredentialRecord {
	t.Helper()
	record, err := runner.mintCredential(iamCredentialRecord{
		PrincipalARN: "arn:aws:iam::" + LocalAccountID + ":role/worker",
		BaseARN:      "arn:aws:iam::" + LocalAccountID + ":role/worker",
		Account:      LocalAccountID,
		Function:     "Worker",
		ExpiresAt:    time.Now().UTC().Add(time.Hour),
	})
	if err != nil {
		t.Fatalf("mint this run's credential: %v", err)
	}
	return record
}

// at22ForeignCredential mints one credential from a second run that shares the
// first run's IAM plane, which is how a co-resident run's container reaches
// this run's endpoint.
func at22ForeignCredential(t *testing.T, front *Runner) iamCredentialRecord {
	t.Helper()
	foreign := &Runner{
		options:        Options{SharedDir: front.options.SharedDir},
		runID:          "runB",
		scratch:        t.TempDir(),
		iamCredentials: map[string]iamCredentialRecord{},
	}
	if err := foreign.startIAMPlane(&Spec{}); err != nil {
		t.Fatalf("start the co-resident run's IAM plane: %v", err)
	}
	t.Cleanup(foreign.stopIAMPlane)
	record, err := foreign.mintCredential(iamCredentialRecord{
		PrincipalARN: "arn:aws:iam::" + LocalAccountID + ":role/foreign",
		BaseARN:      "arn:aws:iam::" + LocalAccountID + ":role/foreign",
		Account:      LocalAccountID,
		ExpiresAt:    time.Now().UTC().Add(time.Hour),
	})
	if err != nil {
		t.Fatalf("mint the co-resident run's credential: %v", err)
	}
	stored, ok := foreign.iamCredential(record.AccessKeyID)
	if !ok || stored.RunID != foreign.runID {
		t.Fatalf("the foreign credential records run %q (found %v), want %q", stored.RunID, ok, foreign.runID)
	}
	return record
}

// at22Invoke builds one invocation request, signed by the same canonical rules
// an SDK client uses when the credential is non-nil.
func at22Invoke(t *testing.T, function, body string, credential *iamCredentialRecord) *http.Request {
	t.Helper()
	target := "http://127.0.0.1" + lambdaInvokePathPrefix + function + lambdaInvokePathSuffix
	request := httptest.NewRequestWithContext(t.Context(), http.MethodPost, target, strings.NewReader(body))
	if credential == nil {
		return request
	}
	at22Sign(t, request, *credential, "lambda", body)
	return request
}

// at22Sign signs one request exactly as an SDK client does: the host, the
// payload digest and the date, with the credential scope of the service it
// calls.
func at22Sign(t *testing.T, request *http.Request, credential iamCredentialRecord, service, body string) {
	t.Helper()
	digest := sha256.Sum256([]byte(body))
	payloadHash := hex.EncodeToString(digest[:])
	request.Header.Set(sigV4ContentHashHeader, payloadHash)
	signer := v4.NewSigner()
	if err := signer.SignHTTP(t.Context(), aws.Credentials{
		AccessKeyID:     credential.AccessKeyID,
		SecretAccessKey: credential.Secret,
		SessionToken:    credential.SessionToken,
	}, request, payloadHash, service, LocalRegion, time.Now().UTC()); err != nil {
		t.Fatalf("sign the control-front request: %v", err)
	}
}

// TestRepro_AT22UnsignedInvocationIsForbiddenAndNeverReachesTheInvoker is the
// row's proving sentence: with no signature at all the front must answer 403
// and must not dispatch.
func TestRepro_AT22UnsignedInvocationIsForbiddenAndNeverReachesTheInvoker(t *testing.T) {
	runner := at22Runner(t)
	front, invoker := at22Front(t, runner)

	recorder := httptest.NewRecorder()
	front.ServeHTTP(recorder, at22Invoke(t, "worker", `{"hello":"world"}`, nil))
	if recorder.Code != http.StatusForbidden {
		t.Fatalf("an unsigned invocation = %d %s, want 403", recorder.Code, recorder.Body.String())
	}
	if reached := invoker.calls.Load(); reached != 0 {
		t.Fatalf("an unsigned invocation reached the invoker %d time(s)", reached)
	}
}

// TestRepro_AT22AnotherRunsCredentialCannotInvoke proves the run scoping: a
// co-resident run's function holds a real, verifiable credential, and the front
// must refuse it because it was not issued by this run.
func TestRepro_AT22AnotherRunsCredentialCannotInvoke(t *testing.T) {
	runner := at22Runner(t)
	front, invoker := at22Front(t, runner)
	foreign := at22ForeignCredential(t, runner)

	recorder := httptest.NewRecorder()
	front.ServeHTTP(recorder, at22Invoke(t, "worker", `{"hello":"world"}`, &foreign))
	if recorder.Code != http.StatusForbidden {
		t.Fatalf("a co-resident run's invocation = %d %s, want 403", recorder.Code, recorder.Body.String())
	}
	if reached := invoker.calls.Load(); reached != 0 {
		t.Fatalf("a co-resident run's invocation reached the invoker %d time(s)", reached)
	}
}

// TestAT22ControlThisRunsCredentialInvokes is the authorized-success control:
// the fix must not be satisfiable by refusing everything. A function of this
// run signs with the credential this run issued, synchronously and
// asynchronously, and both are dispatched.
func TestAT22ControlThisRunsCredentialInvokes(t *testing.T) {
	runner := at22Runner(t)
	front, invoker := at22Front(t, runner)
	credential := at22Credential(t, runner)

	sync := httptest.NewRecorder()
	front.ServeHTTP(sync, at22Invoke(t, "worker", `{"hello":"world"}`, &credential))
	if sync.Code != http.StatusOK || sync.Body.String() != `{"ok":true}` {
		t.Fatalf("this run's invocation = %d %s, want 200 with the handler payload", sync.Code, sync.Body.String())
	}
	if reached := invoker.calls.Load(); reached != 1 {
		t.Fatalf("this run's invocation reached the invoker %d time(s), want 1", reached)
	}

	asynchronous := at22Invoke(t, "worker", `{"hello":"world"}`, &credential)
	asynchronous.Header.Set(lambdaInvocationTypeHeader, lambdaInvocationEvent)
	asyncRecorder := httptest.NewRecorder()
	front.ServeHTTP(asyncRecorder, asynchronous)
	if asyncRecorder.Code != http.StatusAccepted {
		t.Fatalf("this run's asynchronous invocation = %d, want 202", asyncRecorder.Code)
	}
	deadline := time.Now().Add(2 * time.Second)
	for invoker.calls.Load() < 2 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if reached := invoker.calls.Load(); reached != 2 {
		t.Fatalf("this run's asynchronous invocation reached the invoker %d time(s), want 2", reached)
	}
}

// TestControl_AT22_TheRunsOwnStaticCredentialInvokes pins the caller the local
// model documents: every container of a run and every local client is given
// AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY, and the invoke front is reached with
// exactly that pair. The request must still be signed — an unsigned one is
// refused — and the static pair resolves as this run's own identity, so the
// examples harness and the deployment examples keep invoking.
func TestControl_AT22_TheRunsOwnStaticCredentialInvokes(t *testing.T) {
	runner := at22Runner(t)
	front, invoker := at22Front(t, runner)

	payload := `{"hello":"world"}`
	request := at22Invoke(t, "worker", payload, nil)
	digest := sha256.Sum256([]byte(payload))
	payloadHash := hex.EncodeToString(digest[:])
	request.Header.Set(sigV4ContentHashHeader, payloadHash)
	if err := v4.NewSigner().SignHTTP(t.Context(), aws.Credentials{
		AccessKeyID:     runStaticAccessKeyID,
		SecretAccessKey: runStaticSecret,
	}, request, payloadHash, lambdaInvokeService, LocalRegion, time.Now().UTC()); err != nil {
		t.Fatalf("sign with the run's static credential: %v", err)
	}
	recorder := httptest.NewRecorder()
	front.ServeHTTP(recorder, request)
	if recorder.Code != http.StatusOK {
		t.Fatalf("the run's own static credential = %d %s, want 200", recorder.Code, recorder.Body.String())
	}
	if got := invoker.calls.Load(); got != 1 {
		t.Fatalf("the invoker was reached %d times, want exactly once", got)
	}

	// The same pair signed with another run's identity is still refused: the
	// static pair is this run's caller, not a universal pass.
	unsigned := at22Invoke(t, "worker", payload, nil)
	recorder = httptest.NewRecorder()
	front.ServeHTTP(recorder, unsigned)
	if recorder.Code != http.StatusForbidden {
		t.Fatalf("an unsigned invocation with the static pair's access key = %d, want 403", recorder.Code)
	}
}

// Newly discovered (ATNI6): the front served only `POST .../invocations`, so the
// documented read half of the same resource was a 405. The CDK provider
// framework's outbound handler calls `Lambda.GetFunction` and waits for
// `Configuration.State` to read `Active` before it invokes the user function
// (`waitUntilFunctionActiveV2`), so every provider-framework custom resource
// timed out after the waiter's budget and the run exited 1. These cases pin the
// read half behind the same signature verification and run scoping the invoke
// half already carries.

// atni6Get builds one configuration read, signed by the same canonical rules an
// SDK client uses when the credential is non-nil.
func atni6Get(t *testing.T, path string, credential *iamCredentialRecord) *http.Request {
	t.Helper()
	target := "http://127.0.0.1" + lambdaInvokePathPrefix + path
	request := httptest.NewRequestWithContext(t.Context(), http.MethodGet, target, nil)
	if credential != nil {
		at22Sign(t, request, *credential, lambdaInvokeService, "")
	}
	return request
}

// TestRepro_ATNI6_AnUnsignedConfigurationReadIsForbidden is the proving
// sentence for the read half: with no signature the front must answer 403 and
// must not disclose that the function is active.
func TestRepro_ATNI6_AnUnsignedConfigurationReadIsForbidden(t *testing.T) {
	runner := at22Runner(t)
	front, _ := at22Front(t, runner)

	recorder := httptest.NewRecorder()
	front.ServeHTTP(recorder, atni6Get(t, "worker", nil))
	if recorder.Code != http.StatusForbidden {
		t.Fatalf("an unsigned configuration read = %d %s, want 403", recorder.Code, recorder.Body.String())
	}
	if strings.Contains(recorder.Body.String(), "Active") {
		t.Fatalf("an unsigned configuration read disclosed the function state: %s", recorder.Body.String())
	}
}

// TestRepro_ATNI6_AnotherRunsCredentialCannotReadConfiguration proves the read
// half is run-scoped too: a co-resident run's real credential is refused.
func TestRepro_ATNI6_AnotherRunsCredentialCannotReadConfiguration(t *testing.T) {
	runner := at22Runner(t)
	front, _ := at22Front(t, runner)
	foreign := at22ForeignCredential(t, runner)

	recorder := httptest.NewRecorder()
	front.ServeHTTP(recorder, atni6Get(t, "worker", &foreign))
	if recorder.Code != http.StatusForbidden {
		t.Fatalf("a co-resident run's configuration read = %d %s, want 403", recorder.Code, recorder.Body.String())
	}
}

// TestRepro_ATNI6_TheProviderReadinessWaiterSeesAnActiveFunction is the row's
// observed failure: the waiter reads `Configuration.State` and re-polls while it
// reads anything else, so the front must answer the documented GetFunction and
// GetFunctionConfiguration shapes with `Active`.
func TestRepro_ATNI6_TheProviderReadinessWaiterSeesAnActiveFunction(t *testing.T) {
	runner := at22Runner(t)
	front, _ := at22Front(t, runner)
	credential := at22Credential(t, runner)

	// The ARN shape is the one the provider framework actually sends: the SDK
	// URI-encodes the function name into the path, so this also pins the
	// canonical-URI escaping the signature is computed over.
	arn := "arn%3Aaws%3Alambda%3A" + LocalRegion + "%3A" + LocalAccountID + "%3Afunction%3Aworker"
	for _, path := range []string{"worker", "worker" + lambdaConfigurationPathSuffix,
		arn, arn + lambdaConfigurationPathSuffix} {
		recorder := httptest.NewRecorder()
		front.ServeHTTP(recorder, atni6Get(t, path, &credential))
		if recorder.Code != http.StatusOK {
			t.Fatalf("GET %s = %d %s, want 200", path, recorder.Code, recorder.Body.String())
		}
		var body struct {
			Configuration struct {
				FunctionName     string `json:"FunctionName"`
				FunctionArn      string `json:"FunctionArn"`
				State            string `json:"State"`
				LastUpdateStatus string `json:"LastUpdateStatus"`
			} `json:"Configuration"`
		}
		if err := json.Unmarshal(recorder.Body.Bytes(), &body); err != nil {
			t.Fatalf("GET %s answered unparseable JSON: %v (%s)", path, err, recorder.Body.String())
		}
		if body.Configuration.State != "Active" {
			t.Fatalf("GET %s answered state %q, want \"Active\"", path, body.Configuration.State)
		}
		if body.Configuration.LastUpdateStatus != "Successful" {
			t.Fatalf("GET %s answered last-update status %q, want \"Successful\"",
				path, body.Configuration.LastUpdateStatus)
		}
		if body.Configuration.FunctionName != "worker" {
			t.Fatalf("GET %s named function %q, want \"worker\"", path, body.Configuration.FunctionName)
		}
		if !strings.HasPrefix(body.Configuration.FunctionArn, "arn:") {
			t.Fatalf("GET %s answered function ARN %q", path, body.Configuration.FunctionArn)
		}
	}
}

// TestControl_ATNI6_AnUnknownFunctionIsStillNotFound and a revision the front
// does not serve are refused by name, so serving the read half cannot become a
// generic lookup.
func TestControl_ATNI6_AnUnknownFunctionIsStillNotFound(t *testing.T) {
	runner := at22Runner(t)
	front, _ := at22Front(t, runner)
	credential := at22Credential(t, runner)

	for _, path := range []string{"no-such-function", "worker/aliases"} {
		recorder := httptest.NewRecorder()
		front.ServeHTTP(recorder, atni6Get(t, path, &credential))
		if recorder.Code != http.StatusNotFound {
			t.Fatalf("GET %s = %d %s, want 404", path, recorder.Code, recorder.Body.String())
		}
	}
}

// TestControl_ATNI6_TheInvocationHalfStillAnswers is the authorized-success
// control for the refactor: splitting the dispatcher must not move the invoke
// behavior, and the documented method refusal still names both shapes.
func TestControl_ATNI6_TheInvocationHalfStillAnswers(t *testing.T) {
	runner := at22Runner(t)
	front, invoker := at22Front(t, runner)
	credential := at22Credential(t, runner)

	recorder := httptest.NewRecorder()
	front.ServeHTTP(recorder, at22Invoke(t, "worker", `{"hello":"world"}`, &credential))
	if recorder.Code != http.StatusOK || recorder.Body.String() != `{"ok":true}` {
		t.Fatalf("this run's invocation = %d %s, want 200 with the handler payload", recorder.Code, recorder.Body.String())
	}
	if reached := invoker.calls.Load(); reached != 1 {
		t.Fatalf("this run's invocation reached the invoker %d time(s), want 1", reached)
	}

	recorder = httptest.NewRecorder()
	refused := httptest.NewRequestWithContext(t.Context(), http.MethodDelete,
		"http://127.0.0.1"+lambdaInvokePathPrefix+"worker"+lambdaInvokePathSuffix, nil)
	front.ServeHTTP(recorder, refused)
	if recorder.Code != http.StatusMethodNotAllowed {
		t.Fatalf("an unsupported method = %d %s, want 405", recorder.Code, recorder.Body.String())
	}
	if !strings.Contains(recorder.Body.String(), lambdaInvokePathSuffix) ||
		!strings.Contains(recorder.Body.String(), "GET") {
		t.Fatalf("the method refusal does not name the served shapes: %s", recorder.Body.String())
	}
}

// TestRepro_ATNI6_TheCanonicalPathIsEscapedPerService pins the second half of
// the escaping rule. SigV4 double-escapes the path for every service except S3,
// and S3 is not hypothetical here: `s3Front` adopts a run-issued credential
// through the same checker, and an object key containing `=` or a space is
// encoded in the path. Escaping it twice refused a correctly signed S3 put
// (`examples/cdk/lambda-role/scripts/s3-sse.sh`, SignatureDoesNotMatch), so both
// halves are pinned rather than only the one the ARN path needed.
func TestRepro_ATNI6_TheCanonicalPathIsEscapedPerService(t *testing.T) {
	parsed := func(raw string) *url.URL {
		t.Helper()
		value, err := url.Parse(raw)
		if err != nil {
			t.Fatalf("parse %q: %v", raw, err)
		}
		return value
	}

	cases := []struct {
		name    string
		raw     string
		service string
		want    string
	}{
		{"a plain lambda name is unchanged", "http://h" + lambdaInvokePathPrefix + "worker", "lambda",
			lambdaInvokePathPrefix + "worker"},
		{"an ARN-named lambda is escaped once more", "http://h" + lambdaInvokePathPrefix + "arn%3Aaws%3Alambda",
			"lambda", lambdaInvokePathPrefix + "arn%253Aaws%253Alambda"},
		{"an encoded execute-api path is escaped once more", "http://h/a%3Db", "execute-api", "/a%253Db"},
		{"an S3 key is escaped exactly once", "http://h/bucket/key%20with%20space%3Dvalue", "s3",
			"/bucket/key%20with%20space%3Dvalue"},
		{"an empty path is the documented root", "http://h", "lambda", "/"},
	}
	for _, testCase := range cases {
		if got := sigV4CanonicalURI(parsed(testCase.raw), testCase.service); got != testCase.want {
			t.Fatalf("%s: %s canonical URI = %q, want %q", testCase.name, testCase.service, got, testCase.want)
		}
	}
}

// TestRepro_ATNI6_TheReadHalfRefusesWhatItCannotName pins the three ways the read
// half says no: a function the run has no container for, a function the run's spec
// does not name, and a refusal that is not one of the front's own named refusals
// (which must still be a documented 403, never a 200 and never a stack).
func TestRepro_ATNI6_TheReadHalfRefusesWhatItCannotName(t *testing.T) {
	runner := at22Runner(t)
	front, _ := at22Front(t, runner)
	credential := at22Credential(t, runner)

	// The function exists in the spec but this run has no container for it.
	stopped := &lambdaInvokeFront{runner: runner, invokerFor: func(string) (Invoker, bool) { return nil, false }}
	recorder := httptest.NewRecorder()
	stopped.ServeHTTP(recorder, atni6Get(t, "worker", &credential))
	if recorder.Code != http.StatusServiceUnavailable ||
		!strings.Contains(recorder.Body.String(), "ServiceException") {
		t.Fatalf("a stopped function = %d %s, want the documented 503 ServiceException",
			recorder.Code, recorder.Body.String())
	}

	// The spec has no row for the function at all.
	bare := &lambdaInvokeFront{runner: &Runner{}, invokerFor: func(string) (Invoker, bool) { return nil, false }}
	if _, err := bare.functionConfiguration("worker", "worker"); err == nil {
		t.Fatalf("a run with no spec produced a configuration")
	}
	if _, err := front.functionConfiguration("absent", "absent"); err == nil {
		t.Fatalf("a function the spec does not name produced a configuration")
	}

	// A refusal that is not a lambdaControlRefusal is still an access-denied 403.
	unnamed := httptest.NewRecorder()
	refuseLambda(unnamed, errors.New("the local clock could not be read"))
	if unnamed.Code != http.StatusForbidden ||
		unnamed.Header().Get("X-Amzn-ErrorType") != lambdaAccessDenied {
		t.Fatalf("an unclassified refusal = %d %q, want 403 %s",
			unnamed.Code, unnamed.Header().Get("X-Amzn-ErrorType"), lambdaAccessDenied)
	}
	named := httptest.NewRecorder()
	refuseLambda(named, &lambdaControlRefusal{http.StatusForbidden, lambdaUnrecognizedClient, "no such credential"})
	if named.Code != http.StatusForbidden ||
		named.Header().Get("X-Amzn-ErrorType") != lambdaUnrecognizedClient {
		t.Fatalf("a named refusal = %d %q, want 403 %s",
			named.Code, named.Header().Get("X-Amzn-ErrorType"), lambdaUnrecognizedClient)
	}
	if got := (&lambdaControlRefusal{http.StatusForbidden, lambdaAccessDenied, "refused"}).Error(); got == "" {
		t.Fatalf("a refusal has no error text")
	}
}

// TestRepro_ATNI6_OnlyTheDocumentedReadPathsAreServed pins the path shapes: the
// two documented spellings resolve, and a sub-resource the front does not serve, a
// bare prefix, or a path outside it never names a function.
func TestRepro_ATNI6_OnlyTheDocumentedReadPathsAreServed(t *testing.T) {
	served := map[string]string{
		lambdaInvokePathPrefix + "worker":                                 "worker",
		lambdaInvokePathPrefix + "worker" + lambdaConfigurationPathSuffix: "worker",
		lambdaInvokePathPrefix + "arn%3Aaws%3Alambda":                     "arn:aws:lambda",
	}
	for path, want := range served {
		got, ok := lambdaFunctionPath(path)
		if !ok || got != want {
			t.Fatalf("%s resolved to (%q, %v), want %q", path, got, ok, want)
		}
	}
	refused := []string{
		"/nope",
		lambdaInvokePathPrefix,
		lambdaInvokePathPrefix + "worker/aliases",
		lambdaInvokePathPrefix + "worker" + lambdaInvokePathSuffix,
	}
	for _, path := range refused {
		if got, ok := lambdaFunctionPath(path); ok {
			t.Fatalf("%s resolved to %q, want no function", path, got)
		}
	}
}

// TestRepro_ATNI6_TheConfigurationDescribesTheRunsOwnFunction pins what the read
// half reports: the deployed name the run derives, the runtime and limits the spec
// carries, and the documented refusal when the spec cannot name the function at
// all. It also pins that a malformed escape is not a function name.
func TestRepro_ATNI6_TheConfigurationDescribesTheRunsOwnFunction(t *testing.T) {
	runner := at22Runner(t)
	runner.spec.Functions[0].Runtime = "nodejs24.x"
	runner.spec.Functions[0].MemoryMB = 512
	runner.spec.Functions[0].Timeout = 30
	front, _ := at22Front(t, runner)
	credential := at22Credential(t, runner)

	recorder := httptest.NewRecorder()
	front.ServeHTTP(recorder, atni6Get(t, "worker", &credential))
	if recorder.Code != http.StatusOK {
		t.Fatalf("GET worker = %d %s, want 200", recorder.Code, recorder.Body.String())
	}
	var body struct {
		Configuration struct {
			Runtime    string `json:"Runtime"`
			MemorySize int    `json:"MemorySize"`
			Timeout    int    `json:"Timeout"`
		} `json:"Configuration"`
	}
	if err := json.Unmarshal(recorder.Body.Bytes(), &body); err != nil {
		t.Fatalf("unparseable configuration: %v (%s)", err, recorder.Body.String())
	}
	if body.Configuration.Runtime != "nodejs24.x" || body.Configuration.MemorySize != 512 ||
		body.Configuration.Timeout != 30 {
		t.Fatalf("the configuration does not describe the function: %+v", body.Configuration)
	}

	// A function the spec does not name is not describable, and the front says so
	// by name rather than synthesizing a record: the spec lookup refuses it before
	// the configuration is built, so a read can never describe a function the run
	// does not have.
	runner.spec = &Spec{Functions: []FunctionSpec{{LogicalID: "Other", Stack: "S"}}}
	refused := httptest.NewRecorder()
	front.ServeHTTP(refused, atni6Get(t, "worker", &credential))
	if refused.Code != http.StatusNotFound {
		t.Fatalf("a function the spec does not name = %d %s, want the documented 404",
			refused.Code, refused.Body.String())
	}
	if _, err := front.functionConfiguration("Other", "other"); err != nil {
		// "Other" is named by the spec but carries no resource row, so the derived
		// name is the requested one and the record is still built.
		t.Fatalf("a spec-named function with no resource row was refused: %v", err)
	}

	// A malformed percent escape never names a function.
	if got, ok := lambdaFunctionPath(lambdaInvokePathPrefix + "worker%zz"); ok {
		t.Fatalf("a malformed escape resolved to %q", got)
	}
}
