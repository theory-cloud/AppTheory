package localrunner

import (
	"context"
	"encoding/json"
	"math"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/service/dynamodb"
	"github.com/aws/aws-sdk-go-v2/service/dynamodb/types"
)

// DynamoDB Time to Live is performed by DynamoDB itself in AWS: an item whose
// TTL attribute is a number no later than the current time is deleted in the
// background, and the delete appears on the table's stream with a service
// userIdentity. DynamoDB Local accepts the TTL configuration but never expires
// an item, so the runner performs the delete on the run clock: it scans the
// table, deletes the expired item through DynamoDB Local (which produces the
// real stream record), and remembers the key so the stream deliverer can attach
// the documented userIdentity to the REMOVE record.
//
// https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/time-to-live-ttl-streams.html
// https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/TTL.html
//
// The wall-clock timing of AWS's background TTL process is a docs/125 true
// limit; the local expiry runs on env.Clock either way, and a test clock makes
// it deterministic.

const (
	ttlSweepInterval = time.Second
	// ttlMarkerLifetime bounds how long a TTL delete is remembered for the
	// stream record that follows it. A local stream record is read within one
	// poll, so a few minutes is generous; an entry older than this is dropped
	// instead of mislabelling a later manual delete.
	ttlMarkerLifetime = 10 * time.Minute
)

// ttlTracker records the keys the runner's TTL sweep deleted.
type ttlTracker struct {
	mu      sync.Mutex
	deleted map[string]time.Time
	// zeroTTL remembers the rows whose TTL attribute is the numeric value zero
	// so the diagnostic that names one is written on first sight only.
	zeroTTL map[string]time.Time
}

func newTTLTracker() *ttlTracker {
	return &ttlTracker{deleted: map[string]time.Time{}, zeroTTL: map[string]time.Time{}}
}

// firstSight reports whether this sweep is the first to observe a zero-TTL row.
// The row is usually gone one sweep later, but a delete that fails leaves it in
// place, and a diagnostic repeated every second would bury the run log; an
// observation older than a marker's lifetime is forgotten and named again, so a
// row re-created under the same key is still reported.
func (t *ttlTracker) firstSight(table string, keys map[string]any, now time.Time) bool {
	if t == nil {
		// Nothing remembers the row without a tracker, so every sweep is a
		// first sight: the diagnostic still reaches the run log.
		return true
	}
	key := ttlKeySignature(table, keys)
	if key == "" {
		return false
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.zeroTTL == nil {
		t.zeroTTL = map[string]time.Time{}
	}
	for signature, at := range t.zeroTTL {
		if now.Sub(at) > ttlMarkerLifetime {
			delete(t.zeroTTL, signature)
		}
	}
	if _, seen := t.zeroTTL[key]; seen {
		return false
	}
	t.zeroTTL[key] = now
	return true
}

// mark records one TTL delete.
func (t *ttlTracker) mark(table string, keys map[string]any, now time.Time) {
	if t == nil {
		return
	}
	key := ttlKeySignature(table, keys)
	if key == "" {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	t.deleted[key] = now
}

// unmark drops a marker whose delete did not happen, so a later manual delete
// of the same key is not mislabelled as the TTL delete.
func (t *ttlTracker) unmark(table string, keys map[string]any) {
	if t == nil {
		return
	}
	key := ttlKeySignature(table, keys)
	if key == "" {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	delete(t.deleted, key)
}

// take reports whether a REMOVE record is the TTL delete of that key and
// consumes the marker.
func (t *ttlTracker) take(table string, keys map[string]any, now time.Time) bool {
	if t == nil {
		return false
	}
	key := ttlKeySignature(table, keys)
	if key == "" {
		return false
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	at, ok := t.deleted[key]
	if !ok {
		return false
	}
	delete(t.deleted, key)
	return now.Sub(at) <= ttlMarkerLifetime
}

func ttlKeySignature(table string, keys map[string]any) string {
	if table == "" || len(keys) == 0 {
		return ""
	}
	encoded, err := json.Marshal(keys)
	if err != nil {
		return ""
	}
	return table + "\x00" + string(encoded)
}

// ttlTable is one provisioned table with TTL enabled.
type ttlTable struct {
	Name      string
	Attribute string
	KeySchema []keySchemaAttribute
}

// startTTLSweeper starts the TTL sweep for every provisioned table that enabled
// TTL. It returns immediately; the sweep stops with the run context.
func (r *Runner) startTTLSweeper(ctx context.Context) {
	if len(r.ttlTables) == 0 || r.ttl == nil {
		return
	}
	backend, ok := r.backendForService(backendDynamoDB)
	if !ok || backend.HostURL == "" {
		return
	}
	client := newDynamoDBClient(backend.HostURL)
	tables := make([]ttlTable, 0, len(r.ttlTables))
	for _, table := range r.ttlTables {
		tables = append(tables, table)
	}
	go func() {
		for {
			for _, table := range tables {
				if ctx.Err() != nil {
					return
				}
				r.sweepTTL(ctx, client, table)
			}
			select {
			case <-ctx.Done():
				return
			case <-r.clock.After(ttlSweepInterval):
			}
		}
	}()
}

// sweepTTL deletes every item whose TTL attribute is due.
func (r *Runner) sweepTTL(ctx context.Context, client *dynamodb.Client, table ttlTable) {
	out, err := client.Scan(ctx, &dynamodb.ScanInput{TableName: aws.String(table.Name)})
	if err != nil {
		if ctx.Err() == nil {
			r.logf("TTL sweep for %s: scan failed: %v", table.Name, err)
		}
		return
	}
	now := r.clock.Now()
	for _, item := range out.Items {
		value, ok := item[table.Attribute]
		if !ok || !ttlDue(value, now) {
			continue
		}
		key := ttlItemKey(item, table.KeySchema)
		if len(key) != len(table.KeySchema) || len(key) == 0 {
			continue
		}
		keysJSON := attributeMapJSON(key)
		// A TTL attribute of zero is a real instant — the Unix epoch — so
		// DynamoDB expires the row immediately. That is faithful, and it is also
		// the one due value an author almost never meant: writing 0 to mean "no
		// expiry" loses the row on the next sweep. Name the row once, with its
		// table and key only, so the run log says why it vanished without
		// repeating itself or copying the item's other attributes into a log.
		if ttlIsZero(value) && r.ttl.firstSight(table.Name, keysJSON, now) {
			r.logf(
				"TTL diagnostic: zero TTL attribute %s on table %s key %s: expiring as due (zero TTL means expired)",
				table.Attribute,
				table.Name,
				tableKeyString(key),
			)
		}
		// Record the marker before the delete: the stream reader can observe the
		// REMOVE as soon as DeleteItem returns, and it attaches the service
		// userIdentity only while the marker exists. Marking first is the
		// ordering invariant that gives every sweep REMOVE its userIdentity.
		// https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/time-to-live-ttl-streams.html
		r.ttl.mark(table.Name, keysJSON, now)
		if _, err := client.DeleteItem(ctx, &dynamodb.DeleteItemInput{
			TableName: aws.String(table.Name),
			Key:       key,
		}); err != nil {
			r.ttl.unmark(table.Name, keysJSON)
			if ctx.Err() == nil {
				r.logf("TTL sweep for %s: delete %s failed: %v", table.Name, tableKeyString(key), err)
			}
			continue
		}
		r.logf("TTL expired item %s in %s at %s", tableKeyString(key), table.Name, now.UTC().Format(time.RFC3339))
	}
}

// ttlDue reports whether an item's TTL attribute is at or before now. AWS TTL
// accepts a DynamoDB Number (epoch seconds in any numeric spelling, including
// decimals and exponents such as "0.0" and "0e0"); the local runner also accepts
// an RFC3339 string so a hand-written example row can read naturally. Non-finite
// or non-numeric values never expire an item.
func ttlDue(value types.AttributeValue, now time.Time) bool {
	switch typed := value.(type) {
	case *types.AttributeValueMemberN:
		seconds, ok := parseTTLEpochSeconds(typed.Value)
		if !ok {
			return false
		}
		return seconds <= float64(now.Unix())
	case *types.AttributeValueMemberS:
		parsed, err := time.Parse(time.RFC3339Nano, strings.TrimSpace(typed.Value))
		if err != nil {
			return false
		}
		return !parsed.After(now)
	default:
		return false
	}
}

// ttlIsZero reports whether an item's TTL attribute is the numeric value zero in
// any spelling ("0", "0.0", "0e0", "0.000"), the epoch: DynamoDB reads it as
// already expired, whatever the run clock says. An RFC3339 string TTL of
// "1970-01-01T00:00:00Z" is the same instant written the long way round, and is
// diagnosed too so the two spellings agree.
func ttlIsZero(value types.AttributeValue) bool {
	switch typed := value.(type) {
	case *types.AttributeValueMemberN:
		seconds, ok := parseTTLEpochSeconds(typed.Value)
		return ok && seconds == 0
	case *types.AttributeValueMemberS:
		parsed, err := time.Parse(time.RFC3339Nano, strings.TrimSpace(typed.Value))
		return err == nil && parsed.Unix() == 0
	default:
		return false
	}
}

// ttlNumberPattern matches DynamoDB's decimal/exponent number grammar for N
// attributes (digits with optional fraction and optional exponent), rejecting
// Go-specific hex floats, underscores, NaN and infinities.
var ttlNumberPattern = regexp.MustCompile(`^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$`)

// parseTTLEpochSeconds parses a DynamoDB TTL N attribute as DynamoDB reads its
// numbers: decimal or exponent epoch seconds ("0.0", "0e0", "1700000000.5") all
// mean their numeric value. Only decimal/exponent spellings are accepted — hex
// floats, underscores, NaN and infinities are refused.
func parseTTLEpochSeconds(value string) (float64, bool) {
	trimmed := strings.TrimSpace(value)
	if !ttlNumberPattern.MatchString(trimmed) {
		return 0, false
	}
	epoch, err := strconv.ParseFloat(trimmed, 64)
	if err != nil || math.IsNaN(epoch) || math.IsInf(epoch, 0) {
		return 0, false
	}
	return epoch, true
}

// ttlItemKey extracts the table key from a scanned item.
func ttlItemKey(item map[string]types.AttributeValue, schema []keySchemaAttribute) map[string]types.AttributeValue {
	key := make(map[string]types.AttributeValue, len(schema))
	for _, attribute := range schema {
		value, ok := item[attribute.Name]
		if !ok {
			return map[string]types.AttributeValue{}
		}
		key[attribute.Name] = value
	}
	return key
}
