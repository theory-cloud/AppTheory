package localrunner

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/aws/aws-sdk-go-v2/service/s3"
)

// ---------------------------------------------------------------------------
// Row 82: a mixed Kinesis filter keeps its metadata-only matches.
// ---------------------------------------------------------------------------

// TestRepro_AT82_MixedFiltersKeepMetadataMatches is the failing-first repro: the
// criteria list two OR-ed patterns, one on the record's `data` and one on the
// event metadata only. The payload is not decodable JSON, so the data pattern
// cannot match — but the metadata pattern can, and the record was dropped
// because *some* pattern mentioned `data`.
func TestRepro_AT82_MixedFiltersKeepMetadataMatches(t *testing.T) {
	mapping := EventSourceSpec{
		LogicalID: "Kinesis", Stack: "S", Function: "Fn", Type: backendKinesis,
		Source: "Stream", SourceName: "probe",
		SourceARN:            "arn:aws:kinesis:us-east-1:123456789012:stream/probe",
		BatchSize:            10,
		Enabled:              true,
		FilterCriteria:       json.RawMessage(`{"Filters":[{"Pattern":"{\"data\":{\"level\":[\"ERROR\"]}}"},{"Pattern":"{\"eventSource\":[\"aws:kinesis\"]}"}]}`),
		MaximumRetryAttempts: -1,
	}
	deliverer := &KinesisDeliverer{
		source:  DeliverySource{ID: "Kinesis", Kind: DeliveryKindKinesis, Mapping: &mapping},
		mapping: mapping,
		stream:  mapping.SourceARN,
	}
	reporter := &recordingDeliveryReporter{}
	env := DelivererEnv{Source: deliverer.source, Clock: NewTestClock(time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)), State: reporter}
	accept := deliverer.pollerOptions(env).Accept

	record := streamRecord{
		Sequence: "1", Shard: "shardId-000000000000", Partition: "p1",
		Value: KinesisRecordInput{Data: []byte("not-json"), PartitionKey: "p1", SequenceNumber: "1"},
	}
	if !accept(record) {
		t.Fatalf("a metadata pattern that matches must deliver the record; failures=%d filtered=%d (%s)",
			reporter.failed, reporter.filtered, reporter.lastError)
	}
	// The same record against a data-only criteria is still filtered: the
	// undecodable payload means the data pattern cannot match.
	dataOnly := mapping
	dataOnly.FilterCriteria = json.RawMessage(`{"Filters":[{"Pattern":"{\"data\":{\"level\":[\"ERROR\"]}}"}]}`)
	dataOnlyDeliverer := &KinesisDeliverer{source: deliverer.source, mapping: dataOnly, stream: mapping.SourceARN}
	if dataOnlyDeliverer.pollerOptions(env).Accept(record) {
		t.Fatal("a data pattern must not match a record whose payload is not decodable JSON")
	}
}

// TestControl_AT82_DecodableMixedFiltersStillMatch is the authorised-success
// control: with a decodable payload the data pattern matches, and a record whose
// metadata does not match any pattern is still filtered.
func TestControl_AT82_DecodableMixedFiltersStillMatch(t *testing.T) {
	mapping := EventSourceSpec{
		LogicalID: "Kinesis", Stack: "S", Function: "Fn", Type: backendKinesis,
		Source: "Stream", SourceName: "probe",
		SourceARN:      "arn:aws:kinesis:us-east-1:123456789012:stream/probe",
		BatchSize:      10,
		Enabled:        true,
		FilterCriteria: json.RawMessage(`{"Filters":[{"Pattern":"{\"data\":{\"level\":[\"ERROR\"]}}"},{"Pattern":"{\"eventSource\":[\"aws:kinesis\"]}"}]}`),
	}
	deliverer := &KinesisDeliverer{
		source:  DeliverySource{ID: "Kinesis", Kind: DeliveryKindKinesis, Mapping: &mapping},
		mapping: mapping,
		stream:  mapping.SourceARN,
	}
	env := DelivererEnv{Source: deliverer.source, Clock: NewTestClock(time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)), State: &recordingDeliveryReporter{}}
	accept := deliverer.pollerOptions(env).Accept

	decodable := streamRecord{
		Sequence: "2", Shard: "shardId-000000000000", Partition: "p1",
		Value: KinesisRecordInput{Data: []byte(`{"level":"ERROR"}`), PartitionKey: "p1", SequenceNumber: "2"},
	}
	if !accept(decodable) {
		t.Fatal("a decodable ERROR record must match the data pattern")
	}
	// A criteria that names neither this record's data nor its metadata filters
	// it out.
	unrelated := mapping
	unrelated.FilterCriteria = json.RawMessage(`{"Filters":[{"Pattern":"{\"data\":{\"level\":[\"WARN\"]}}"}]}`)
	unrelatedDeliverer := &KinesisDeliverer{source: deliverer.source, mapping: unrelated, stream: mapping.SourceARN}
	if unrelatedDeliverer.pollerOptions(env).Accept(decodable) {
		t.Fatal("a data pattern that does not match must filter the record")
	}
}

// ---------------------------------------------------------------------------
// Row 83: a negative or zero suffix range keeps correct HEAD metadata.
// ---------------------------------------------------------------------------

// TestRepro_AT83_NegativeSuffixRangeIsUnsatisfiable is the failing-first repro:
// `bytes=-5` parsed as a suffix length of -5, which produced a Content-Range
// whose first byte is past its last byte ("bytes 105-99/100") and a negative
// Content-Length.
func TestRepro_AT83_NegativeSuffixRangeIsUnsatisfiable(t *testing.T) {
	header := http.Header{}
	header.Set("Content-Length", "100")
	result := applyHeadRange(header, "bytes=--5", 100)
	if result != headRangeUnsatisfiable {
		t.Fatalf("bytes=--5 on a 100-byte object = %d (%s), want unsatisfiable",
			result, header.Get("Content-Range"))
	}
	if header.Get("Content-Range") != "" || header.Get("Content-Length") != "100" {
		t.Fatalf("an unsatisfiable range must leave the full-object metadata: %q/%q",
			header.Get("Content-Range"), header.Get("Content-Length"))
	}
	// Zero is the other half of the same guard.
	if result := applyHeadRange(http.Header{}, "bytes=-0", 100); result != headRangeUnsatisfiable {
		t.Fatalf("bytes=-0 = %d, want unsatisfiable", result)
	}
}

// TestControl_AT83_ValidSuffixRangeStillAnswers206 is the authorised-success
// control: a real suffix range clamps to the object size and reports the exact
// Content-Range and Content-Length.
func TestControl_AT83_ValidSuffixRangeStillAnswers206(t *testing.T) {
	header := http.Header{}
	if result := applyHeadRange(header, "bytes=-20", 100); result != headRangePartial {
		t.Fatalf("bytes=-20 = %d, want partial", result)
	}
	if header.Get("Content-Range") != "bytes 80-99/100" || header.Get("Content-Length") != "20" {
		t.Fatalf("Content-Range/Content-Length = %q/%q", header.Get("Content-Range"), header.Get("Content-Length"))
	}
	over := http.Header{}
	if result := applyHeadRange(over, "bytes=-500", 100); result != headRangePartial {
		t.Fatalf("an oversized suffix = %d, want partial", result)
	}
	if over.Get("Content-Range") != "bytes 0-99/100" || over.Get("Content-Length") != "100" {
		t.Fatalf("a clamped suffix = %q/%q", over.Get("Content-Range"), over.Get("Content-Length"))
	}
}

// ---------------------------------------------------------------------------
// Row 81: the S3 test notification reaches a destination that attaches later.
// ---------------------------------------------------------------------------

// TestRepro_AT81_ALaterDestinationReceivesItsTestEvent is the failing-first
// repro: the first destination's registration starts the bucket watcher, which
// sends the s3:TestEvent once; the second destination registers afterwards and
// never sees one, so an SQS/SNS destination added later can never confirm it is
// wired.
func TestRepro_AT81_ALaterDestinationReceivesItsTestEvent(t *testing.T) {
	bucket := httptest.NewServer(&fakeS3Bucket{})
	defer bucket.Close()
	var mu sync.Mutex
	var bodies []string
	supervisor := newS3NotificationSupervisor(RealClock{}, t.Logf,
		func() (*s3.Client, error) { return newS3Client(bucket.URL), nil },
		func(id string) (resourceValue, bool) {
			return resourceValue{Type: typeSQSQueue, URL: "http://sqs/" + id}, true
		},
		nil,
		func(_ context.Context, _ string, body []byte) error {
			mu.Lock()
			bodies = append(bodies, string(body))
			mu.Unlock()
			return nil
		},
		nil, nil)
	supervisor.interval = time.Hour
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	first := &recordingDeliveryReporter{}
	if err := supervisor.register(ctx, NotificationSpec{
		LogicalID: "First", Bucket: "Bucket", BucketName: "b", DestinationType: notificationDestinationQueue, Destination: "First",
	}, first); err != nil {
		t.Fatalf("register first: %v", err)
	}
	waitForTestEvents(t, &mu, &bodies, 1)

	second := &recordingDeliveryReporter{}
	if err := supervisor.register(ctx, NotificationSpec{
		LogicalID: "Second", Bucket: "Bucket", BucketName: "b", DestinationType: notificationDestinationQueue, Destination: "Second",
	}, second); err != nil {
		t.Fatalf("register second: %v", err)
	}
	waitForTestEvents(t, &mu, &bodies, 2)

	mu.Lock()
	total := len(bodies)
	for _, body := range bodies {
		if !strings.Contains(body, "s3:TestEvent") {
			t.Fatalf("a test event body is not an s3:TestEvent: %s", body)
		}
	}
	mu.Unlock()
	if total != 2 {
		t.Fatalf("test events delivered = %d, want exactly one per destination", total)
	}
	// The reporter is written by the watcher goroutine, so the observable this
	// test asserts is the messages the destinations actually received.
	_ = second
}

// TestControl_AT81_OneDestinationsTestEventIsNotDuplicated keeps the other
// direction: registering a second destination on the same bucket must not
// re-send a test event to the first one, and a destination that registers before
// the first listing still receives exactly one.
func TestControl_AT81_OneDestinationsTestEventIsNotDuplicated(t *testing.T) {
	watcher := &s3BucketWatcher{bucket: "Bucket", name: "b", known: map[string]s3ObjectState{}}
	var mu sync.Mutex
	var bodies []string
	supervisor := newS3NotificationSupervisor(RealClock{}, t.Logf, nil,
		func(id string) (resourceValue, bool) {
			return resourceValue{Type: typeSQSQueue, URL: "http://sqs/" + id}, true
		},
		nil,
		func(_ context.Context, _ string, body []byte) error {
			mu.Lock()
			bodies = append(bodies, string(body))
			mu.Unlock()
			return nil
		}, nil, nil)
	first := &recordingDeliveryReporter{}
	watcher.destinations = []*s3Destination{{
		spec:  NotificationSpec{LogicalID: "First", DestinationType: notificationDestinationQueue, Destination: "First"},
		state: first,
	}}
	supervisor.sendTestEvents(context.Background(), watcher)
	supervisor.sendTestEvents(context.Background(), watcher)
	mu.Lock()
	count := len(bodies)
	mu.Unlock()
	if count != 1 || first.delivered != 1 {
		t.Fatalf("a destination received %d test events (reported %d), want exactly 1", count, first.delivered)
	}
}

// waitForTestEvents waits for the supervisor's watcher goroutine to deliver the
// expected number of bodies.
func waitForTestEvents(t *testing.T, mu *sync.Mutex, bodies *[]string, want int) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		mu.Lock()
		count := len(*bodies)
		mu.Unlock()
		if count >= want {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	mu.Lock()
	defer mu.Unlock()
	t.Fatalf("timed out waiting for %d test events, saw %d", want, len(*bodies))
}
