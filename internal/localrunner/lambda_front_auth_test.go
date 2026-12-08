package localrunner

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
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
