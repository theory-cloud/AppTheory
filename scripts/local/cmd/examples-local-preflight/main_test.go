package main

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/credentials"
	"github.com/aws/aws-sdk-go-v2/service/dynamodb"
)

// slowProfileReadiness is deliberately later than resolveTimeout: a recreated
// DynamoDB Local container accepts the harness port long before it answers
// ListTables (measured at 17-18s on the approved producing host), so the wait
// the harness asks for has to outlive the guard that bounds resolution.
const slowProfileReadiness = resolveTimeout + 2*time.Second

// TestWaitForProfileRetriesAStartingContainer pins the readiness rule: a
// container that accepts a connection but answers 500 while it starts is
// retried until the deadline, not reported as a resolution failure.
func TestWaitForProfileRetriesAStartingContainer(t *testing.T) {
	var attempts int32
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
		if atomic.AddInt32(&attempts, 1) <= 2 {
			writeStartingBackend(writer)
			return
		}
		writeListTables(writer)
	}))
	defer server.Close()

	client := dynamodb.New(dynamodb.Options{
		Region:           "us-east-1",
		Credentials:      credentials.NewStaticCredentialsProvider("dummy", "dummy", ""),
		BaseEndpoint:     aws.String(server.URL),
		RetryMaxAttempts: 1,
	})
	start := time.Now()
	if err := waitForProfile(context.Background(), client, 5*time.Second); err != nil {
		t.Fatalf("waitForProfile: %v", err)
	}
	if time.Since(start) < time.Second {
		t.Fatalf("waitForProfile returned before retrying a starting backend")
	}
	if atomic.LoadInt32(&attempts) < 3 {
		t.Fatalf("waitForProfile made %d attempts, want at least 3", attempts)
	}
}

// TestRunWaitsForASlowProfileBeyondTheResolveGuard is the regression for the
// truncated wait budget: the harness runs this command with "-wait 120s", and
// that budget has to own the readiness wait on its own. When the resolve guard
// is reused as the wait loop's parent context, every probe after it expires
// fails instantly at the harness endpoint, so a profile that needs longer than
// the guard (a just-recreated DynamoDB Local) can never become ready and the
// run fails closed for a reason that has nothing to do with the profile.
func TestRunWaitsForASlowProfileBeyondTheResolveGuard(t *testing.T) {
	readyAt := time.Now().Add(slowProfileReadiness)
	var attempts int32
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
		atomic.AddInt32(&attempts, 1)
		if time.Now().Before(readyAt) {
			writeStartingBackend(writer)
			return
		}
		writeListTables(writer)
	}))
	defer server.Close()
	isolateAWSSDKEnv(t, server.URL)

	start := time.Now()
	if err := run(context.Background(), server.URL, 2*slowProfileReadiness); err != nil {
		t.Fatalf(
			"run failed for a profile that became ready after %.0fs, inside the %.0fs wait budget: %v",
			slowProfileReadiness.Seconds(),
			2*slowProfileReadiness.Seconds(),
			err,
		)
	}
	if elapsed := time.Since(start); elapsed < slowProfileReadiness {
		t.Fatalf("run returned in %.2fs, before the profile was ready at %.0fs", elapsed.Seconds(), slowProfileReadiness.Seconds())
	}
	if atomic.LoadInt32(&attempts) < 2 {
		t.Fatalf("run made %d probes, want the readiness wait to retry", attempts)
	}
}

// TestRunAcceptsAnAlreadyReadyProfile pins the ordinary case the harness hits
// on a warm profile: resolution succeeds and the first probe already answers,
// so the command must return without spending the wait budget.
func TestRunAcceptsAnAlreadyReadyProfile(t *testing.T) {
	var attempts int32
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
		atomic.AddInt32(&attempts, 1)
		writeListTables(writer)
	}))
	defer server.Close()
	isolateAWSSDKEnv(t, server.URL)

	start := time.Now()
	if err := run(context.Background(), server.URL, 2*time.Minute); err != nil {
		t.Fatalf("run on a warm profile: %v", err)
	}
	if elapsed := time.Since(start); elapsed > resolveTimeout {
		t.Fatalf("run spent %.2fs on a warm profile, want less than the %.0fs resolve guard", elapsed.Seconds(), resolveTimeout.Seconds())
	}
	if got := atomic.LoadInt32(&attempts); got != 1 {
		t.Fatalf("run made %d probes on a warm profile, want exactly 1", got)
	}
}

// TestRunReportsAFailureWhenTheProfileNeverAnswers keeps the wait budget
// bounded in the other direction: a profile that never answers must fail
// within roughly the requested wait instead of hanging or waiting forever.
func TestRunReportsAFailureWhenTheProfileNeverAnswers(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
		writeStartingBackend(writer)
	}))
	defer server.Close()
	isolateAWSSDKEnv(t, server.URL)

	const wait = 2 * time.Second
	start := time.Now()
	err := run(context.Background(), server.URL, wait)
	if err == nil {
		t.Fatalf("run passed for a profile that never answered ListTables")
	}
	if !strings.Contains(err.Error(), "ListTables") {
		t.Fatalf("run reported %v, want the readiness failure to name ListTables", err)
	}
	if elapsed := time.Since(start); elapsed > wait+probeTimeout {
		t.Fatalf("run spent %.2fs on a %.0fs budget, want a bounded failure", elapsed.Seconds(), wait.Seconds())
	}
}

// isolateAWSSDKEnv points the AWS SDK at the test's endpoint with the harness's
// own static dummy credentials, and hides any host profile so the run under test
// resolves exactly what the test set rather than the operator's environment.
func isolateAWSSDKEnv(t *testing.T, endpoint string) {
	t.Helper()
	t.Setenv("AWS_REGION", "us-east-1")
	t.Setenv("AWS_DEFAULT_REGION", "us-east-1")
	t.Setenv("AWS_ACCESS_KEY_ID", dummyAccessKeyID)
	t.Setenv("AWS_SECRET_ACCESS_KEY", dummySecretAccessKey)
	t.Setenv("AWS_SESSION_TOKEN", "")
	t.Setenv("AWS_PROFILE", "")
	t.Setenv("AWS_CONFIG_FILE", os.DevNull)
	t.Setenv("AWS_SHARED_CREDENTIALS_FILE", os.DevNull)
	t.Setenv("AWS_EC2_METADATA_DISABLED", "true")
	t.Setenv("AWS_MAX_ATTEMPTS", "1")
	t.Setenv("AWS_ENDPOINT_URL", "")
	t.Setenv("AWS_ENDPOINT_URL_DYNAMODB", endpoint)
}

// writeStartingBackend answers the way a DynamoDB Local container does while it
// is still opening its database: the port is accepted and the request fails.
func writeStartingBackend(writer http.ResponseWriter) {
	writer.Header().Set("content-type", "application/x-amz-json-1.0")
	writer.WriteHeader(http.StatusInternalServerError)
	_, _ = writer.Write([]byte(`{"__type":"InternalServerError"}`))
}

// writeListTables answers a real ListTables call.
func writeListTables(writer http.ResponseWriter) {
	writer.Header().Set("content-type", "application/x-amz-json-1.0")
	_, _ = writer.Write([]byte(`{"TableNames":[]}`))
}
