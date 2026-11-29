package mcp

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strconv"
	"strings"
	"time"

	tablecore "github.com/theory-cloud/tabletheory/v7/pkg/core"
	tableerrors "github.com/theory-cloud/tabletheory/v7/pkg/errors"

	"github.com/theory-cloud/apptheory/v7/pkg/objectstore"
	apptheory "github.com/theory-cloud/apptheory/v7/runtime"
)

const (
	defaultStreamTTLMinutes            = 60
	defaultDynamoStreamPollInterval    = 100 * time.Millisecond
	defaultDynamoStreamBatchSize       = 128
	defaultDynamoStreamTableName       = "mcp-streams"
	dynamoStreamDeleteQuietPasses      = 2
	dynamoStreamEventIDWidth           = 20
	dynamoStreamFirstEventID           = "0"
	dynamoStreamMetadataEventPrefix    = "!stream#"
	dynamoStreamSessionStateEventID    = "!session"
	dynamoStreamRecordKindSession      = "session"
	dynamoStreamRecordKindStream       = "stream"
	dynamoStreamRecordKindEvent        = "event"
	defaultDynamoStreamAggregateEvents = 10000
	defaultDynamoStreamAggregateBytes  = int64(64 << 20)
	dynamoStreamAggregateSchemaVersion = 1
	dynamoStreamAppendRetries          = 5
	envStreamTTLMinutes                = "MCP_STREAM_TTL_MINUTES"
	envStreamTableName                 = "MCP_STREAM_TABLE"
)

type dynamoStreamRecord struct {
	SessionID        string          `theorydb:"pk,attr:sessionId" json:"sessionId"`
	EventID          string          `theorydb:"sk,attr:eventId" json:"eventId"`
	StreamID         string          `theorydb:"attr:streamId" json:"streamId"`
	Kind             string          `theorydb:"attr:kind" json:"kind"`
	CreatedAt        time.Time       `theorydb:"created_at,attr:createdAt" json:"createdAt"`
	ExpiresAt        int64           `theorydb:"ttl,attr:expiresAt" json:"expiresAt"`
	DataBytes        int64           `theorydb:"attr:dataBytes,omitempty" json:"dataBytes,omitempty"`
	DataSHA256       string          `theorydb:"attr:dataSha256,omitempty" json:"dataSha256,omitempty"`
	DataRef          string          `theorydb:"attr:dataRef,omitempty" json:"dataRef,omitempty"`
	DataStorage      string          `theorydb:"attr:dataStorage,omitempty" json:"dataStorage,omitempty"`
	NextSeq          int64           `theorydb:"attr:nextSeq,omitempty" json:"nextSeq,omitempty"`
	AggregateVersion int64           `theorydb:"attr:aggregateVersion" json:"aggregateVersion,omitempty"`
	EventCount       int64           `theorydb:"attr:eventCount" json:"eventCount,omitempty"`
	AggregateBytes   int64           `theorydb:"attr:aggregateBytes" json:"aggregateBytes,omitempty"`
	Closed           bool            `theorydb:"attr:closed,omitempty" json:"closed,omitempty"`
	Deleted          bool            `theorydb:"attr:deleted,omitempty" json:"deleted,omitempty"`
	Data             json.RawMessage `theorydb:"attr:data,omitempty" json:"data,omitempty"`
}

func (dynamoStreamRecord) TableName() string {
	if name := os.Getenv(envStreamTableName); name != "" {
		return name
	}
	return defaultDynamoStreamTableName
}

// DynamoStreamStore implements StreamStore using DynamoDB via TableTheory.
//
// Subscribe uses strongly consistent reads plus short polling so separate
// server instances can replay and continue an active stream from shared state.
// Replay is bounded by each event record's ExpiresAt value at runtime; DynamoDB
// TTL and S3 lifecycle cleanup are backstops, not access checks.
// Append requires a TableTheory DB that implements TransactWrite: the versioned
// per-session aggregate, sequence, stream metadata, and event record are admitted
// in one conditional transaction. A backend without transactional conditional
// writes is refused before any event write.
type DynamoStreamStore struct {
	db                 tablecore.DB
	idGen              apptheory.IDGenerator
	now                func() time.Time
	pollInterval       time.Duration
	batchSize          int
	spillStore         dynamoStreamSpillStore
	inlineMaxBytes     int
	maxEventBytes      int
	maxAggregateEvents int
	maxAggregateBytes  int64
	appendRetries      int
}

var _ StreamStore = (*DynamoStreamStore)(nil)

var errDynamoStreamSessionDeleted = errors.New("stream session deleted")

var (
	// ErrStreamAggregateCapacityExceeded is returned when a session has reached
	// its fixed aggregate event or logical-byte budget.
	ErrStreamAggregateCapacityExceeded = errors.New("stream aggregate capacity exceeded")
	// ErrStreamAggregateBackfillRequired is returned for a pre-aggregate session
	// whose counters cannot be proven. Missing counters are never treated as zero.
	ErrStreamAggregateBackfillRequired = errors.New("stream aggregate backfill required")
	// ErrStreamTransactionRequired is returned when the backend cannot execute a
	// single transactional conditional write. Append refuses before any event write.
	ErrStreamTransactionRequired = errors.New("stream append requires a transactional backend")
	// ErrStreamAppendConflict is returned when concurrent writers keep the
	// optimistic aggregate condition from converging within the retry budget.
	ErrStreamAppendConflict = errors.New("stream append conflict")
)

type dynamoStreamTransactWriter interface {
	TransactWrite(context.Context, func(tablecore.TransactionBuilder) error) error
}

// DynamoStreamStoreOption configures NewDynamoStreamStore.
type DynamoStreamStoreOption func(*dynamoStreamStoreOptions)

type dynamoStreamStoreOptions struct {
	spillEncryption objectstore.S3EncryptionConfig
}

// WithDynamoStreamSpillEncryption sets the server-side encryption the stream
// spill store requests for its S3 writes.
//
// The default (no option) emits no server-side-encryption header, so a bucket
// whose default is KMS keeps KMS. KMS mode requires a key id and is validated
// when the store is constructed; an invalid configuration fails closed.
func WithDynamoStreamSpillEncryption(encryption objectstore.S3EncryptionConfig) DynamoStreamStoreOption {
	return func(options *dynamoStreamStoreOptions) {
		options.spillEncryption = encryption
	}
}

// NewDynamoStreamStore creates a DynamoDB-backed StreamStore.
//
// The optional configuration applies to the S3 spill store that holds large
// stream events; the default leaves the bucket's own encryption default in
// place.
func NewDynamoStreamStore(db tablecore.DB, opts ...DynamoStreamStoreOption) StreamStore {
	options := dynamoStreamStoreOptions{}
	for _, opt := range opts {
		if opt != nil {
			opt(&options)
		}
	}

	spillStore := newDynamoStreamSpillStoreFromEnv()
	if spill, ok := spillStore.(*dynamoStreamObjectSpillStore); ok && spill != nil {
		spill.encryption = options.spillEncryption
	}

	return &DynamoStreamStore{
		db:                 db,
		idGen:              apptheory.RandomIDGenerator{},
		now:                func() time.Time { return time.Now().UTC() },
		pollInterval:       defaultDynamoStreamPollInterval,
		batchSize:          defaultDynamoStreamBatchSize,
		spillStore:         spillStore,
		inlineMaxBytes:     dynamoStreamSpillInlineMaxBytes(),
		maxEventBytes:      dynamoStreamMaxEventBytes(),
		maxAggregateEvents: defaultDynamoStreamAggregateEvents,
		maxAggregateBytes:  defaultDynamoStreamAggregateBytes,
		appendRetries:      dynamoStreamAppendRetries,
	}
}

func (d *DynamoStreamStore) Create(ctx context.Context, sessionID string) (string, error) {
	ctx = normalizeStreamContext(ctx)
	sessionID = strings.TrimSpace(sessionID)
	if sessionID == "" {
		return "", errors.New("missing session id")
	}

	if err := d.ensureSessionState(ctx, sessionID); err != nil {
		if errors.Is(err, errDynamoStreamSessionDeleted) {
			return "", ErrStreamNotFound
		}
		return "", err
	}

	streamID := strings.TrimSpace(d.idGen.NewID())
	if streamID == "" {
		return "", errors.New("missing stream id")
	}

	now := d.now().UTC()
	record := &dynamoStreamRecord{
		SessionID: sessionID,
		EventID:   dynamoStreamMetadataEventID(streamID),
		StreamID:  streamID,
		Kind:      dynamoStreamRecordKindStream,
		CreatedAt: now,
		ExpiresAt: d.expiresAtUnix(now),
	}

	if err := d.db.Model(record).WithContext(ctx).Create(); err != nil {
		return "", err
	}
	return streamID, nil
}

func (d *DynamoStreamStore) Append(ctx context.Context, sessionID, streamID string, data json.RawMessage) (string, error) {
	ctx = normalizeStreamContext(ctx)
	streamSessionID, normalizedStreamID, meta, err := d.appendTarget(ctx, sessionID, streamID)
	if err != nil {
		return "", err
	}
	sessionID = streamSessionID
	streamID = normalizedStreamID
	if preflightErr := d.preflightStreamPayloadSize(data); preflightErr != nil {
		return "", preflightErr
	}
	if _, ok := d.db.(dynamoStreamTransactWriter); !ok {
		return "", ErrStreamTransactionRequired
	}

	payload := make([]byte, len(data))
	copy(payload, data)

	retries := d.appendRetries
	if retries <= 0 {
		retries = dynamoStreamAppendRetries
	}
	for attempt := 0; attempt < retries; attempt++ {
		result, attemptErr := d.appendOnce(ctx, sessionID, streamID, meta, payload)
		if result.retry {
			continue
		}
		if attemptErr != nil {
			return "", attemptErr
		}
		return result.eventID, nil
	}
	return "", ErrStreamAppendConflict
}

type dynamoAppendResult struct {
	eventID string
	retry   bool
}

// appendOnce reads the aggregate, proves its schema and bounds, and submits one
// transaction that conditionally updates the aggregate/stream state and creates
// the event. A condition failure is classified as a tombstone, a schema
// refusal, or a concurrent counter change that is safe to retry.
func (d *DynamoStreamStore) appendOnce(
	ctx context.Context,
	sessionID string,
	streamID string,
	meta *dynamoStreamRecord,
	payload []byte,
) (dynamoAppendResult, error) {
	state, err := d.getSessionState(ctx, sessionID)
	if err != nil {
		if tableerrors.IsNotFound(err) {
			return dynamoAppendResult{}, ErrStreamNotFound
		}
		return dynamoAppendResult{}, err
	}
	if budgetErr := d.appendBudgetError(state, len(payload)); budgetErr != nil {
		return dynamoAppendResult{}, budgetErr
	}

	now := d.now().UTC()
	expiresAt := d.expiresAtUnix(now)
	eventID := dynamoStreamEventIDForSeq(state.NextSeq + 1)
	record, spilled, err := d.newStreamEventRecord(ctx, sessionID, streamID, eventID, payload, now, expiresAt)
	if err != nil {
		return dynamoAppendResult{}, err
	}

	nextState := *state
	nextState.NextSeq = state.NextSeq + 1
	nextState.EventCount = state.EventCount + 1
	nextState.AggregateBytes = state.AggregateBytes + int64(len(payload))
	nextState.ExpiresAt = expiresAt
	meta.ExpiresAt = expiresAt

	txErr := d.transactAppend(ctx, state, &nextState, meta, record)
	if txErr == nil {
		return dynamoAppendResult{eventID: eventID}, nil
	}

	cleanupFailed, failure := d.cleanupSpilledStreamEvent(ctx, record, spilled, txErr)
	if !tableerrors.IsConditionFailed(txErr) {
		return dynamoAppendResult{}, failure
	}

	notFoundFailure := ErrStreamNotFound
	if cleanupFailed {
		notFoundFailure = errors.Join(ErrStreamNotFound, failure)
	}

	latest, latestErr := d.getSessionState(ctx, sessionID)
	switch {
	case latestErr != nil && tableerrors.IsNotFound(latestErr):
		return dynamoAppendResult{}, notFoundFailure
	case latestErr != nil:
		return dynamoAppendResult{}, errors.Join(failure, latestErr)
	case latest.Deleted:
		return dynamoAppendResult{}, notFoundFailure
	case latest.AggregateVersion != dynamoStreamAggregateSchemaVersion:
		return dynamoAppendResult{}, errors.Join(ErrStreamAggregateBackfillRequired, failure)
	case cleanupFailed:
		// The transaction did not commit, but its spilled payload could not be
		// removed. Stop retrying so a later success cannot hide the orphaned
		// object or its cleanup failure.
		return dynamoAppendResult{}, errors.Join(ErrStreamAppendConflict, failure)
	default:
		return dynamoAppendResult{retry: true}, nil
	}
}

func (d *DynamoStreamStore) appendBudgetError(state *dynamoStreamRecord, payloadBytes int) error {
	if state.Deleted {
		return ErrStreamNotFound
	}
	if state.AggregateVersion != dynamoStreamAggregateSchemaVersion {
		return ErrStreamAggregateBackfillRequired
	}
	if d.maxAggregateEvents > 0 && state.EventCount+1 > int64(d.maxAggregateEvents) {
		return ErrStreamAggregateCapacityExceeded
	}
	if d.maxAggregateBytes > 0 && state.AggregateBytes+int64(payloadBytes) > d.maxAggregateBytes {
		return ErrStreamAggregateCapacityExceeded
	}
	return nil
}

func (d *DynamoStreamStore) transactAppend(
	ctx context.Context,
	observed *dynamoStreamRecord,
	next *dynamoStreamRecord,
	meta *dynamoStreamRecord,
	record *dynamoStreamRecord,
) error {
	txDB, ok := d.db.(dynamoStreamTransactWriter)
	if !ok {
		return ErrStreamTransactionRequired
	}
	conditions := []tablecore.TransactCondition{
		{
			Kind:     tablecore.TransactConditionKindField,
			Field:    "Deleted",
			Operator: "=",
			Value:    false,
		},
		{
			Kind:     tablecore.TransactConditionKindField,
			Field:    "AggregateVersion",
			Operator: "=",
			Value:    int64(dynamoStreamAggregateSchemaVersion),
		},
		{
			Kind:     tablecore.TransactConditionKindField,
			Field:    "NextSeq",
			Operator: "=",
			Value:    observed.NextSeq,
		},
		{
			Kind:     tablecore.TransactConditionKindField,
			Field:    "EventCount",
			Operator: "=",
			Value:    observed.EventCount,
		},
		{
			Kind:     tablecore.TransactConditionKindField,
			Field:    "AggregateBytes",
			Operator: "=",
			Value:    observed.AggregateBytes,
		},
	}
	payloadBytes := next.AggregateBytes - observed.AggregateBytes
	if d.maxAggregateEvents > 0 {
		conditions = append(conditions, tablecore.TransactCondition{
			Kind:     tablecore.TransactConditionKindField,
			Field:    "EventCount",
			Operator: "<=",
			Value:    int64(d.maxAggregateEvents - 1),
		})
	}
	if d.maxAggregateBytes > 0 {
		conditions = append(conditions, tablecore.TransactCondition{
			Kind:     tablecore.TransactConditionKindField,
			Field:    "AggregateBytes",
			Operator: "<=",
			Value:    d.maxAggregateBytes - payloadBytes,
		})
	}
	return txDB.TransactWrite(ctx, func(tx tablecore.TransactionBuilder) error {
		tx.Update(next, []string{"NextSeq", "EventCount", "AggregateBytes", "ExpiresAt"}, conditions...)
		tx.Put(meta)
		tx.Create(record)
		return nil
	})
}

func (d *DynamoStreamStore) appendTarget(
	ctx context.Context,
	sessionID string,
	streamID string,
) (string, string, *dynamoStreamRecord, error) {
	sessionID = strings.TrimSpace(sessionID)
	if sessionID == "" {
		return "", "", nil, errors.New("missing session id")
	}
	streamID = strings.TrimSpace(streamID)
	if streamID == "" {
		return "", "", nil, errors.New("missing stream id")
	}

	meta, err := d.getStreamMetadata(ctx, sessionID, streamID)
	if err != nil {
		if errors.Is(err, errDynamoStreamSessionDeleted) {
			return "", "", nil, ErrStreamNotFound
		}
		return "", "", nil, err
	}
	return sessionID, streamID, meta, nil
}

func (d *DynamoStreamStore) preflightStreamPayloadSize(data json.RawMessage) error {
	if d.maxEventBytes > 0 && len(data) > d.maxEventBytes {
		return ErrStreamEventTooLarge
	}
	if d.spillStore == nil && len(data) > defaultDynamoStreamMaxInlineBytes {
		return ErrStreamEventTooLarge
	}
	return nil
}

func (d *DynamoStreamStore) newStreamEventRecord(
	ctx context.Context,
	sessionID string,
	streamID string,
	eventID string,
	payload []byte,
	now time.Time,
	expiresAt int64,
) (*dynamoStreamRecord, bool, error) {
	record := &dynamoStreamRecord{
		SessionID:  sessionID,
		EventID:    eventID,
		StreamID:   streamID,
		Kind:       dynamoStreamRecordKindEvent,
		CreatedAt:  now,
		ExpiresAt:  expiresAt,
		DataBytes:  int64(len(payload)),
		DataSHA256: dynamoStreamPayloadSHA256(payload),
	}

	spilled := false
	if d.shouldSpillStreamData(len(payload)) {
		ref, err := d.spillStreamData(ctx, sessionID, eventID, payload, expiresAt, record.DataSHA256)
		if err != nil {
			return nil, false, err
		}
		spilled = true
		record.DataStorage = dynamoStreamDataStorageS3
		record.DataRef = ref
	} else {
		record.Data = payload
	}

	return record, spilled, nil
}

func (d *DynamoStreamStore) cleanupSpilledStreamEvent(
	ctx context.Context,
	record *dynamoStreamRecord,
	spilled bool,
	appendErr error,
) (bool, error) {
	if spilled && record != nil {
		if cleanupErr := d.spillStore.delete(ctx, record.DataRef); cleanupErr != nil {
			return true, errors.Join(appendErr, cleanupErr)
		}
	}
	return false, appendErr
}

func (d *DynamoStreamStore) Close(ctx context.Context, sessionID, streamID string) error {
	ctx = normalizeStreamContext(ctx)
	sessionID = strings.TrimSpace(sessionID)
	if sessionID == "" {
		return errors.New("missing session id")
	}
	streamID = strings.TrimSpace(streamID)
	if streamID == "" {
		return errors.New("missing stream id")
	}

	meta, err := d.getStreamMetadata(ctx, sessionID, streamID)
	if err != nil {
		if errors.Is(err, errDynamoStreamSessionDeleted) {
			return nil
		}
		return err
	}

	if err := d.assertSessionActive(ctx, sessionID); err != nil {
		if errors.Is(err, errDynamoStreamSessionDeleted) {
			return nil
		}
		return err
	}

	meta.Closed = true
	meta.ExpiresAt = d.expiresAtUnix(d.now().UTC())
	return d.db.Model(meta).WithContext(ctx).CreateOrUpdate()
}

func (d *DynamoStreamStore) Subscribe(ctx context.Context, sessionID, streamID, afterEventID string) (<-chan StreamEvent, error) {
	ctx = normalizeStreamContext(ctx)
	sessionID = strings.TrimSpace(sessionID)
	if sessionID == "" {
		return nil, errors.New("missing session id")
	}
	streamID = strings.TrimSpace(streamID)
	if streamID == "" {
		return nil, errors.New("missing stream id")
	}

	afterEventID = strings.TrimSpace(afterEventID)

	if _, err := d.getStreamMetadata(ctx, sessionID, streamID); err != nil {
		if errors.Is(err, errDynamoStreamSessionDeleted) {
			return nil, ErrStreamNotFound
		}
		return nil, err
	}
	if afterEventID != "" {
		if err := d.requireEventBelongsToStream(ctx, sessionID, streamID, afterEventID); err != nil {
			return nil, err
		}
	}

	out := make(chan StreamEvent)
	go d.pumpSubscription(ctx, sessionID, streamID, afterEventID, out)
	return out, nil
}

func (d *DynamoStreamStore) requireEventBelongsToStream(ctx context.Context, sessionID, streamID, eventID string) error {
	var record dynamoStreamRecord
	err := d.db.Model(&dynamoStreamRecord{}).
		WithContext(ctx).
		ConsistentRead().
		Where("SessionID", "=", sessionID).
		Where("EventID", "=", eventID).
		First(&record)
	if err != nil {
		if tableerrors.IsNotFound(err) {
			return ErrEventNotFound
		}
		return err
	}
	if record.Kind != dynamoStreamRecordKindEvent || record.StreamID != streamID {
		return ErrEventNotFound
	}
	if d.streamRecordExpired(record, d.now().UTC()) {
		return ErrEventNotFound
	}
	return nil
}

func (d *DynamoStreamStore) StreamForEvent(ctx context.Context, sessionID, eventID string) (string, error) {
	ctx = normalizeStreamContext(ctx)
	sessionID = strings.TrimSpace(sessionID)
	if sessionID == "" {
		return "", errors.New("missing session id")
	}
	eventID = strings.TrimSpace(eventID)
	if eventID == "" {
		return "", errors.New("missing event id")
	}

	if err := d.assertSessionActive(ctx, sessionID); err != nil {
		if errors.Is(err, errDynamoStreamSessionDeleted) {
			return "", ErrEventNotFound
		}
		return "", err
	}

	var record dynamoStreamRecord
	err := d.db.Model(&dynamoStreamRecord{}).
		WithContext(ctx).
		ConsistentRead().
		Where("SessionID", "=", sessionID).
		Where("EventID", "=", eventID).
		First(&record)
	if err != nil {
		if tableerrors.IsNotFound(err) {
			return "", ErrEventNotFound
		}
		return "", err
	}
	if record.Kind != dynamoStreamRecordKindEvent {
		return "", ErrEventNotFound
	}
	if d.streamRecordExpired(record, d.now().UTC()) {
		return "", ErrEventNotFound
	}
	return record.StreamID, nil
}

func (d *DynamoStreamStore) DeleteSession(ctx context.Context, sessionID string) error {
	ctx = normalizeStreamContext(ctx)
	sessionID = strings.TrimSpace(sessionID)
	if sessionID == "" {
		return errors.New("missing session id")
	}

	if err := d.markSessionDeleted(ctx, sessionID); err != nil {
		return err
	}

	quietPasses := 0
	for {
		records, err := d.listSessionRecords(ctx, sessionID)
		if err != nil {
			if tableerrors.IsNotFound(err) {
				records = nil
			} else {
				return err
			}
		}

		deletedAny := false
		for _, record := range records {
			if record.EventID == dynamoStreamSessionStateEventID {
				continue
			}
			if err := d.deleteRecord(ctx, record); err != nil {
				return err
			}
			deletedAny = true
		}

		if deletedAny {
			quietPasses = 0
			continue
		}

		quietPasses++
		if quietPasses >= dynamoStreamDeleteQuietPasses {
			return nil
		}

		if err := d.waitForPoll(ctx); err != nil {
			return err
		}
	}
}

func (d *DynamoStreamStore) pumpSubscription(ctx context.Context, sessionID, streamID, afterEventID string, out chan<- StreamEvent) {
	defer close(out)

	pollInterval := d.pollInterval
	if pollInterval <= 0 {
		pollInterval = defaultDynamoStreamPollInterval
	}

	ticker := time.NewTicker(pollInterval)
	defer ticker.Stop()

	cursor := afterEventID
	drainAfterClose := false
	for {
		records, err := d.loadEventsAfter(ctx, sessionID, cursor)
		if err != nil {
			return
		}

		var ok bool
		cursor, ok = d.forwardDynamoSubscriptionEvents(ctx, streamID, cursor, records, out)
		if !ok {
			return
		}

		if len(records) >= d.queryBatchSize() {
			continue
		}

		closed, err := d.isStreamClosed(ctx, sessionID, streamID)
		if err != nil {
			if errors.Is(err, ErrStreamNotFound) {
				return
			}
			return
		}
		if closed {
			if drainAfterClose {
				return
			}
			// The stream may have closed after the previous query but before we
			// observed the metadata update. Drain one immediate post-close pass so
			// we do not drop the final result event.
			drainAfterClose = true
			continue
		}
		if drainAfterClose {
			return
		}

		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

func (d *DynamoStreamStore) forwardDynamoSubscriptionEvents(
	ctx context.Context,
	streamID string,
	startCursor string,
	records []dynamoStreamRecord,
	out chan<- StreamEvent,
) (string, bool) {
	cursor := startCursor
	now := d.now().UTC()
	for _, record := range records {
		cursor = record.EventID
		if record.StreamID != streamID {
			continue
		}
		if d.streamRecordExpired(record, now) {
			continue
		}

		payload, err := d.streamRecordData(ctx, record)
		if err != nil {
			if errors.Is(err, ErrEventNotFound) {
				continue
			}
			return cursor, false
		}

		select {
		case <-ctx.Done():
			return cursor, false
		case out <- StreamEvent{ID: record.EventID, Data: payload}:
		}
	}

	return cursor, true
}

func (d *DynamoStreamStore) loadEventsAfter(ctx context.Context, sessionID, afterEventID string) ([]dynamoStreamRecord, error) {
	query := d.db.Model(&dynamoStreamRecord{}).
		WithContext(ctx).
		ConsistentRead().
		Where("SessionID", "=", sessionID)

	if afterEventID == "" {
		query = query.Where("EventID", ">=", dynamoStreamFirstEventID)
	} else {
		query = query.Where("EventID", ">", afterEventID)
	}

	var records []dynamoStreamRecord
	err := query.
		OrderBy("EventID", "ASC").
		Limit(d.queryBatchSize()).
		All(&records)
	if err != nil {
		return nil, err
	}
	return records, nil
}

func (d *DynamoStreamStore) getStreamMetadata(ctx context.Context, sessionID, streamID string) (*dynamoStreamRecord, error) {
	if err := d.assertSessionActive(ctx, sessionID); err != nil {
		return nil, err
	}

	var record dynamoStreamRecord
	err := d.db.Model(&dynamoStreamRecord{}).
		WithContext(ctx).
		ConsistentRead().
		Where("SessionID", "=", sessionID).
		Where("EventID", "=", dynamoStreamMetadataEventID(streamID)).
		First(&record)
	if err != nil {
		if tableerrors.IsNotFound(err) {
			return nil, ErrStreamNotFound
		}
		return nil, err
	}
	if record.Kind != dynamoStreamRecordKindStream {
		return nil, ErrStreamNotFound
	}
	return &record, nil
}

func (d *DynamoStreamStore) isStreamClosed(ctx context.Context, sessionID, streamID string) (bool, error) {
	record, err := d.getStreamMetadata(ctx, sessionID, streamID)
	if err != nil {
		return false, err
	}
	return record.Closed, nil
}

// ensureSessionState creates the versioned aggregate state for a genuinely new
// session and refreshes the expiry of an existing one. It never adds aggregate
// counters to an existing pre-M3 record, because treating missing counters as
// zero would let legacy data bypass the aggregate bound.
func (d *DynamoStreamStore) ensureSessionState(ctx context.Context, sessionID string) error {
	now := d.now().UTC()
	expiresAt := d.expiresAtUnix(now)

	for attempt := 0; attempt < 2; attempt++ {
		state, err := d.getSessionState(ctx, sessionID)
		if err == nil {
			if state.Deleted {
				return errDynamoStreamSessionDeleted
			}
			return d.refreshSessionStateExpiry(ctx, sessionID, expiresAt)
		}
		if !tableerrors.IsNotFound(err) {
			return err
		}

		record := &dynamoStreamRecord{
			SessionID:        sessionID,
			EventID:          dynamoStreamSessionStateEventID,
			Kind:             dynamoStreamRecordKindSession,
			CreatedAt:        now,
			ExpiresAt:        expiresAt,
			NextSeq:          0,
			AggregateVersion: dynamoStreamAggregateSchemaVersion,
			EventCount:       0,
			AggregateBytes:   0,
			Deleted:          false,
		}
		createErr := d.db.Model(record).WithContext(ctx).IfNotExists().Create()
		if createErr == nil {
			return nil
		}
		if !tableerrors.IsConditionFailed(createErr) {
			return createErr
		}
	}
	return ErrStreamAppendConflict
}

func (d *DynamoStreamStore) refreshSessionStateExpiry(ctx context.Context, sessionID string, expiresAt int64) error {
	query := d.db.Model(&dynamoStreamRecord{}).
		WithContext(ctx).
		Where("SessionID", "=", sessionID).
		Where("EventID", "=", dynamoStreamSessionStateEventID)

	err := query.UpdateBuilder().
		Set("ExpiresAt", expiresAt).
		Condition("Deleted", "=", false).
		Execute()
	if err != nil {
		if tableerrors.IsConditionFailed(err) {
			return errDynamoStreamSessionDeleted
		}
		return err
	}
	return nil
}

func (d *DynamoStreamStore) assertSessionActive(ctx context.Context, sessionID string) error {
	state, err := d.getSessionState(ctx, sessionID)
	if err != nil {
		if tableerrors.IsNotFound(err) {
			return nil
		}
		return err
	}
	if state != nil && state.Deleted {
		return errDynamoStreamSessionDeleted
	}
	return nil
}

func (d *DynamoStreamStore) getSessionState(ctx context.Context, sessionID string) (*dynamoStreamRecord, error) {
	var record dynamoStreamRecord
	err := d.db.Model(&dynamoStreamRecord{}).
		WithContext(ctx).
		ConsistentRead().
		Where("SessionID", "=", sessionID).
		Where("EventID", "=", dynamoStreamSessionStateEventID).
		First(&record)
	if err != nil {
		return nil, err
	}
	if record.Kind != dynamoStreamRecordKindSession {
		return nil, tableerrors.ErrItemNotFound
	}
	return &record, nil
}

func (d *DynamoStreamStore) markSessionDeleted(ctx context.Context, sessionID string) error {
	now := d.now().UTC()
	query := d.db.Model(&dynamoStreamRecord{}).
		WithContext(ctx).
		Where("SessionID", "=", sessionID).
		Where("EventID", "=", dynamoStreamSessionStateEventID)

	return query.UpdateBuilder().
		SetIfNotExists("Kind", nil, dynamoStreamRecordKindSession).
		SetIfNotExists("CreatedAt", nil, now).
		SetIfNotExists("NextSeq", nil, int64(0)).
		Set("Deleted", true).
		Set("ExpiresAt", d.expiresAtUnix(now)).
		Execute()
}

func (d *DynamoStreamStore) listSessionRecords(ctx context.Context, sessionID string) ([]dynamoStreamRecord, error) {
	var records []dynamoStreamRecord
	err := d.db.Model(&dynamoStreamRecord{}).
		WithContext(ctx).
		ConsistentRead().
		Where("SessionID", "=", sessionID).
		All(&records)
	if err != nil {
		return nil, err
	}
	return records, nil
}

func (d *DynamoStreamStore) deleteRecord(ctx context.Context, record dynamoStreamRecord) error {
	if record.DataRef != "" {
		if d.spillStore == nil {
			return errors.New("stream spill store not configured")
		}
		if err := d.spillStore.delete(ctx, record.DataRef); err != nil {
			return err
		}
	}

	return d.db.Model(&dynamoStreamRecord{}).
		WithContext(ctx).
		Where("SessionID", "=", record.SessionID).
		Where("EventID", "=", record.EventID).
		Delete()
}

func (d *DynamoStreamStore) shouldSpillStreamData(size int) bool {
	return d.spillStore != nil && size > clampDynamoStreamSpillInlineMaxBytes(d.inlineMaxBytes)
}

func (d *DynamoStreamStore) spillStreamData(
	ctx context.Context,
	sessionID string,
	eventID string,
	payload []byte,
	expiresAt int64,
	sha256Hex string,
) (string, error) {
	if keyer, ok := d.spillStore.(interface{ objectKey(string, string) string }); ok {
		key := keyer.objectKey(sessionID, eventID)
		if err := d.spillStore.put(ctx, key, payload, expiresAt, sha256Hex); err != nil {
			return "", err
		}
		return key, nil
	}

	key := "sessions/" + dynamoStreamPayloadSHA256([]byte(sessionID)) + "/events/" + eventID + ".json"
	if err := d.spillStore.put(ctx, key, payload, expiresAt, sha256Hex); err != nil {
		return "", err
	}
	return key, nil
}

func (d *DynamoStreamStore) streamRecordData(ctx context.Context, record dynamoStreamRecord) (json.RawMessage, error) {
	if d.streamRecordExpired(record, d.now().UTC()) {
		return nil, ErrEventNotFound
	}
	if record.DataStorage == dynamoStreamDataStorageS3 || record.DataRef != "" {
		if d.spillStore == nil {
			return nil, errors.New("stream spill store not configured")
		}
		payload, err := d.spillStore.get(ctx, record.DataRef, d.spillReadLimitBytes(record))
		if err != nil {
			return nil, err
		}
		if record.DataBytes > 0 && int64(len(payload)) != record.DataBytes {
			return nil, errors.New("stream spill payload size mismatch")
		}
		if record.DataSHA256 != "" && dynamoStreamPayloadSHA256(payload) != record.DataSHA256 {
			return nil, errors.New("stream spill payload hash mismatch")
		}
		out := make([]byte, len(payload))
		copy(out, payload)
		return json.RawMessage(out), nil
	}

	payload := make([]byte, len(record.Data))
	copy(payload, record.Data)
	return json.RawMessage(payload), nil
}

func (d *DynamoStreamStore) spillReadLimitBytes(record dynamoStreamRecord) int {
	limit := d.maxEventBytes
	if limit <= 0 {
		limit = dynamoStreamMaxEventBytes()
	}
	if record.DataBytes > 0 && record.DataBytes < int64(limit) {
		return int(record.DataBytes)
	}
	return limit
}

func (d *DynamoStreamStore) streamRecordExpired(record dynamoStreamRecord, now time.Time) bool {
	if record.ExpiresAt <= 0 {
		return false
	}
	return record.ExpiresAt <= now.UTC().Unix()
}

func (d *DynamoStreamStore) expiresAtUnix(now time.Time) int64 {
	return now.Add(streamTTL()).Unix()
}

func (d *DynamoStreamStore) queryBatchSize() int {
	if d.batchSize <= 0 {
		return defaultDynamoStreamBatchSize
	}
	return d.batchSize
}

func (d *DynamoStreamStore) waitForPoll(ctx context.Context) error {
	timer := time.NewTimer(d.effectivePollInterval())
	defer timer.Stop()

	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}

func (d *DynamoStreamStore) effectivePollInterval() time.Duration {
	if d.pollInterval <= 0 {
		return defaultDynamoStreamPollInterval
	}
	return d.pollInterval
}

func dynamoStreamEventIDForSeq(seq int64) string {
	return fmt.Sprintf("%0*d", dynamoStreamEventIDWidth, seq)
}

func dynamoStreamMetadataEventID(streamID string) string {
	return dynamoStreamMetadataEventPrefix + streamID
}

func normalizeStreamContext(ctx context.Context) context.Context {
	if ctx == nil {
		return context.Background()
	}
	return ctx
}

func streamTTL() time.Duration {
	raw := strings.TrimSpace(os.Getenv(envStreamTTLMinutes))
	if raw != "" {
		if minutes, err := strconv.Atoi(raw); err == nil && minutes > 0 {
			return time.Duration(minutes) * time.Minute
		}
	}
	return time.Duration(defaultStreamTTLMinutes) * time.Minute
}
