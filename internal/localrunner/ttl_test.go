package localrunner

import (
	"bytes"
	"context"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/service/dynamodb"
	"github.com/aws/aws-sdk-go-v2/service/dynamodb/types"
)

// TestTTLSweeperMarksBeforeDelete proves the ordering invariant: the marker is
// present when the delete reaches DynamoDB Local, so a poll that reads the
// resulting REMOVE can always attach the service userIdentity.
func TestTTLSweeperMarksBeforeDelete(t *testing.T) {
	start := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	runner := &Runner{clock: NewTestClock(start), ttl: newTTLTracker()}
	key := map[string]any{"pk": map[string]any{"S": "expired"}}

	var (
		mu   sync.Mutex
		seen bool
	)
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		switch request.Header.Get("X-Amz-Target") {
		case "DynamoDB_20120810.Scan":
			writeTestJSON(t, writer, `{"Items":[{"pk":{"S":"expired"},"expiresAt":{"N":"100"}}],"Count":1}`)
		case "DynamoDB_20120810.DeleteItem":
			// The stream poller can take the marker as soon as the delete
			// lands, so the fake consumes it from inside DeleteItem.
			mu.Lock()
			seen = runner.ttl.take("probe", key, start.Add(time.Minute))
			mu.Unlock()
			writeTestJSON(t, writer, `{}`)
		default:
			t.Errorf("unexpected target %s", request.Header.Get("X-Amz-Target"))
		}
	}))
	defer server.Close()

	client := dynamodb.New(dynamodb.Options{
		Region:       LocalRegion,
		Credentials:  localCredentials(),
		BaseEndpoint: aws.String(server.URL),
	})
	runner.sweepTTL(context.Background(), client, ttlTable{
		Name:      "probe",
		Attribute: "expiresAt",
		KeySchema: []keySchemaAttribute{{Name: "pk", Type: "S"}},
	})

	mu.Lock()
	defer mu.Unlock()
	if !seen {
		t.Fatal("the TTL marker was absent when DeleteItem ran; it must be recorded first")
	}
}

// TestTTLSweeperUnmarksFailedDelete proves a delete that fails leaves no marker
// behind, so a later manual delete of the same key is not mislabelled.
func TestTTLSweeperUnmarksFailedDelete(t *testing.T) {
	start := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	runner := &Runner{clock: NewTestClock(start), ttl: newTTLTracker()}
	key := map[string]any{"pk": map[string]any{"S": "expired"}}

	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		switch request.Header.Get("X-Amz-Target") {
		case "DynamoDB_20120810.Scan":
			writeTestJSON(t, writer, `{"Items":[{"pk":{"S":"expired"},"expiresAt":{"N":"100"}}],"Count":1}`)
		case "DynamoDB_20120810.DeleteItem":
			http.Error(writer, "delete failed", http.StatusBadRequest)
		default:
			t.Errorf("unexpected target %s", request.Header.Get("X-Amz-Target"))
		}
	}))
	defer server.Close()

	client := dynamodb.New(dynamodb.Options{
		Region:       LocalRegion,
		Credentials:  localCredentials(),
		BaseEndpoint: aws.String(server.URL),
	})
	runner.sweepTTL(context.Background(), client, ttlTable{
		Name:      "probe",
		Attribute: "expiresAt",
		KeySchema: []keySchemaAttribute{{Name: "pk", Type: "S"}},
	})

	if runner.ttl.take("probe", key, start.Add(time.Minute)) {
		t.Fatal("a failed delete left a TTL marker")
	}
}

// TestTTLZeroAttributeIsDiagnosedOnceAndExpired proves the zero-TTL control: a
// row whose TTL attribute is 0 is still expired as due, and the sweep names it
// once — table and key only — before it is deleted. The row is scanned twice, so
// a diagnostic that repeated per sweep would show up twice.
func TestTTLZeroAttributeIsDiagnosedOnceAndExpired(t *testing.T) {
	start := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	var out bytes.Buffer
	runner := &Runner{
		clock:   NewTestClock(start),
		ttl:     newTTLTracker(),
		options: Options{Stdout: &out},
	}

	var (
		mu      sync.Mutex
		deletes []string
	)
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		switch request.Header.Get("X-Amz-Target") {
		case "DynamoDB_20120810.Scan":
			// One zero-TTL row carrying an attribute that must never reach the
			// log, and one expired-but-not-zero row as the contrast.
			writeTestJSON(t, writer, `{"Items":[`+
				`{"pk":{"S":"zero"},"expiresAt":{"N":"0"},"secret":{"S":"hunter2-customer-value"}},`+
				`{"pk":{"S":"past"},"expiresAt":{"N":"100"}}`+
				`],"Count":2}`)
		case "DynamoDB_20120810.DeleteItem":
			mu.Lock()
			deletes = append(deletes, request.Header.Get("X-Amz-Target"))
			mu.Unlock()
			writeTestJSON(t, writer, `{}`)
		default:
			t.Errorf("unexpected target %s", request.Header.Get("X-Amz-Target"))
		}
	}))
	defer server.Close()

	client := dynamodb.New(dynamodb.Options{
		Region:       LocalRegion,
		Credentials:  localCredentials(),
		BaseEndpoint: aws.String(server.URL),
	})
	table := ttlTable{
		Name:      "probe",
		Attribute: "expiresAt",
		KeySchema: []keySchemaAttribute{{Name: "pk", Type: "S"}},
	}
	runner.sweepTTL(context.Background(), client, table)
	runner.sweepTTL(context.Background(), client, table)

	log := out.String()
	const zeroKey = `{"pk":{"S":"zero"}}`
	const diagnostic = `TTL diagnostic: zero TTL attribute expiresAt on table probe key ` + zeroKey
	if got := strings.Count(log, "TTL diagnostic:"); got != 1 {
		t.Fatalf("the zero-TTL diagnostic must be written once for the row, got %d in:\n%s", got, log)
	}
	if !strings.Contains(log, diagnostic) {
		t.Fatalf("the diagnostic must name the table, attribute and key %q, got:\n%s", diagnostic, log)
	}
	if strings.Contains(log, "hunter2-customer-value") {
		t.Fatalf("the diagnostic leaked a non-key attribute into the log:\n%s", log)
	}
	// The zero row is expired like any other due row, and its diagnostic comes
	// before the deletion it explains.
	expired := strings.Index(log, `TTL expired item `+zeroKey+` in probe`)
	if expired < 0 {
		t.Fatalf("the zero-TTL row must still be expired as due, got:\n%s", log)
	}
	if strings.Index(log, diagnostic) > expired {
		t.Fatalf("the diagnostic must precede the expiry line:\n%s", log)
	}
	// The expired-but-not-zero row is deleted without a zero-TTL diagnostic.
	if strings.Count(log, `TTL expired item `) != 4 {
		t.Fatalf("both due rows expire on both sweeps, got:\n%s", log)
	}
	if strings.Contains(log, `zero TTL attribute expiresAt on table probe key {"pk":{"S":"past"}}`) {
		t.Fatalf("a non-zero due value must not be diagnosed as zero TTL:\n%s", log)
	}
	mu.Lock()
	defer mu.Unlock()
	if len(deletes) != 4 {
		t.Fatalf("both due rows are deleted on both sweeps, got %d deletes", len(deletes))
	}
}

// TestTTLUntouchedRowsAreNotDiagnosed proves the other two controls: a row with
// no TTL attribute is skipped and a future TTL is kept, both without a
// diagnostic and without a delete.
func TestTTLUntouchedRowsAreNotDiagnosed(t *testing.T) {
	start := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	future := start.Add(time.Hour).Unix()
	var out bytes.Buffer
	runner := &Runner{
		clock:   NewTestClock(start),
		ttl:     newTTLTracker(),
		options: Options{Stdout: &out},
	}

	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		switch request.Header.Get("X-Amz-Target") {
		case "DynamoDB_20120810.Scan":
			writeTestJSON(t, writer, `{"Items":[`+
				`{"pk":{"S":"absent"}},`+
				`{"pk":{"S":"future"},"expiresAt":{"N":"`+strconv.FormatInt(future, 10)+`"}}`+
				`],"Count":2}`)
		case "DynamoDB_20120810.DeleteItem":
			t.Errorf("a row that is not due must not be deleted")
			writeTestJSON(t, writer, `{}`)
		default:
			t.Errorf("unexpected target %s", request.Header.Get("X-Amz-Target"))
		}
	}))
	defer server.Close()

	client := dynamodb.New(dynamodb.Options{
		Region:       LocalRegion,
		Credentials:  localCredentials(),
		BaseEndpoint: aws.String(server.URL),
	})
	runner.sweepTTL(context.Background(), client, ttlTable{
		Name:      "probe",
		Attribute: "expiresAt",
		KeySchema: []keySchemaAttribute{{Name: "pk", Type: "S"}},
	})

	if log := out.String(); log != "" {
		t.Fatalf("neither an absent nor a future TTL writes a line, got:\n%s", log)
	}
}

func TestTTLNumericSpellingsFollowDynamoDBNumberSemantics(t *testing.T) {
	now := time.Unix(1000, 0).UTC()
	cases := []struct {
		name    string
		value   string
		wantDue bool
		wantZer bool
	}{
		{"integer zero", "0", true, true},
		{"decimal zero", "0.0", true, true},
		{"exponent zero", "0e0", true, true},
		{"fractional decimal zero", "0.000", true, true},
		{"negative zero", "-0", true, true},
		{"fractional positive due", "0.5", true, false},
		{"exact current second", "1000.0", true, false},
		{"fraction above current second", "1000.5", false, false},
		{"integer future", "1001", false, false},
		{"non-numeric string", "abc", false, false},
		{"NaN refused", "NaN", false, false},
		{"Go hex float refused", "0x1p2", false, false},
		{"Go underscore literal refused", "1_000", false, false},
		{"exponent positive sign accepted", "1E+3", true, false},
		{"positive infinity refused", "+Inf", false, false},
		{"empty string refused", "", false, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			attr := &types.AttributeValueMemberN{Value: tc.value}
			if got := ttlDue(attr, now); got != tc.wantDue {
				t.Errorf("ttlDue(N=%q, now=%v) = %v, want %v", tc.value, now.Unix(), got, tc.wantDue)
			}
			if got := ttlIsZero(attr); got != tc.wantZer {
				t.Errorf("ttlIsZero(N=%q) = %v, want %v", tc.value, got, tc.wantZer)
			}
		})
	}
}

func TestTTLSweeperExpiresAndDiagnosesFloatZeroTTL(t *testing.T) {
	start := time.Unix(1000, 0).UTC()
	var out bytes.Buffer
	runner := &Runner{
		clock:   NewTestClock(start),
		ttl:     newTTLTracker(),
		options: Options{Stdout: &out},
	}

	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		switch request.Header.Get("X-Amz-Target") {
		case "DynamoDB_20120810.Scan":
			writeTestJSON(t, writer, `{"Items":[`+
				`{"pk":{"S":"zero-dec"},"expiresAt":{"N":"0.0"},"secret":{"S":"float-zero-secret"}},`+
				`{"pk":{"S":"zero-exp"},"expiresAt":{"N":"0e0"}},`+
				`{"pk":{"S":"zero-frac"},"expiresAt":{"N":"0.000"}},`+
				`{"pk":{"S":"future"},"expiresAt":{"N":"1000.5"}}`+
				`],"Count":4}`)
		case "DynamoDB_20120810.DeleteItem":
			writeTestJSON(t, writer, `{}`)
		default:
			t.Errorf("unexpected target %s", request.Header.Get("X-Amz-Target"))
		}
	}))
	defer server.Close()

	client := dynamodb.New(dynamodb.Options{
		Region:       LocalRegion,
		Credentials:  localCredentials(),
		BaseEndpoint: aws.String(server.URL),
	})
	table := ttlTable{
		Name:      "probe",
		Attribute: "expiresAt",
		KeySchema: []keySchemaAttribute{{Name: "pk", Type: "S"}},
	}
	runner.sweepTTL(context.Background(), client, table)
	runner.sweepTTL(context.Background(), client, table)

	log := out.String()
	if got := strings.Count(log, "TTL diagnostic:"); got != 3 {
		t.Fatalf("expected one zero-TTL diagnostic per float-zero row (3 total), got %d in:\n%s", got, log)
	}
	for _, key := range []string{`{"pk":{"S":"zero-dec"}}`, `{"pk":{"S":"zero-exp"}}`, `{"pk":{"S":"zero-frac"}}`} {
		diag := `TTL diagnostic: zero TTL attribute expiresAt on table probe key ` + key
		if strings.Count(log, diag) != 1 {
			t.Errorf("expected diagnostic once for %s, got:\n%s", key, log)
			continue
		}
		expired := strings.Index(log, `TTL expired item `+key+` in probe`)
		if expired < 0 {
			t.Errorf("expected float-zero row %s to expire as due, got:\n%s", key, log)
			continue
		}
		if strings.Index(log, diag) > expired {
			t.Errorf("diagnostic for %s must precede expiry line:\n%s", key, log)
		}
	}
	if strings.Contains(log, `TTL expired item {"pk":{"S":"future"}}`) {
		t.Fatalf("row with future fractional TTL 1000.5 must not expire at now=1000:\n%s", log)
	}
	if strings.Contains(log, "float-zero-secret") {
		t.Fatalf("diagnostic leaked non-key attribute:\n%s", log)
	}
}
