package store

import (
	"context"
	"errors"
	"testing"
	"time"
)

// TestRepro_TMS_R5_TransactionCreationIsBoundedPerSource pins the authorize
// admission bound TheoryMCP's facade-admission work depends on (TMS-R5). An
// authorize transaction is created by an unauthenticated request and is deleted
// only when it is consumed, so an unbounded store lets one source allocate records
// nobody ever consumes. The bound is per source and for the whole store, and an
// expired record releases its capacity instead of holding it forever.
func TestRepro_TMS_R5_TransactionCreationIsBoundedPerSource(t *testing.T) {
	clock := NewManualClock(ConformanceEpoch)
	store := NewMemoryTransactionStore(TransactionStoreOptions{Now: clock.Now, TTL: 10 * time.Minute}).
		WithTransactionCapacity(2, 3)
	ctx := context.Background()

	put := func(hash, source string) error {
		return store.Put(ctx, &TransactionRecord{StateHash: hash, ClientIDHash: source, Status: "pending"})
	}

	// Two outstanding transactions for one source are admitted.
	for _, hash := range []string{"a", "b"} {
		if err := put(hash, "source-1"); err != nil {
			t.Fatalf("put %s: %v", hash, err)
		}
	}
	// The third is refused by name, and nothing is stored for it.
	if err := put("c", "source-1"); !errors.Is(err, ErrTransactionCapacityExceeded) {
		t.Fatalf("a third transaction for one source = %v, want a capacity refusal", err)
	}
	if _, err := store.Consume(ctx, "c"); !errors.Is(err, ErrTransactionNotFound) {
		t.Fatalf("the refused transaction was stored: %v", err)
	}

	// Another source still gets its own allowance: the bound is per source, not a
	// global freeze.
	if err := put("d", "source-2"); err != nil {
		t.Fatalf("a second source must still create: %v", err)
	}

	// A re-put of a live key replaces a record rather than consuming capacity.
	if err := put("a", "source-1"); err != nil {
		t.Fatalf("re-put of a live key must be admitted: %v", err)
	}

	// The whole-store bound refuses a new source once the store is full.
	if err := put("e", "source-3"); !errors.Is(err, ErrTransactionCapacityExceeded) {
		t.Fatalf("a fourth transaction in a three-record store = %v, want a capacity refusal", err)
	}

	// An expired record releases its capacity: advancing past the TTL and sweeping
	// admits the same source again instead of failing forever.
	clock.Set(ConformanceEpoch.Add(11 * time.Minute))
	if dropped := store.SweepExpired(); dropped != 3 {
		t.Fatalf("swept %d expired transactions, want 3", dropped)
	}
	if err := put("f", "source-1"); err != nil {
		t.Fatalf("a source must be admitted again after its expired records are swept: %v", err)
	}

	// A non-positive bound keeps the default, so a caller can narrow the bound but
	// never remove it.
	narrowed := NewMemoryTransactionStore(TransactionStoreOptions{Now: clock.Now}).WithTransactionCapacity(0, 0)
	if narrowed.perSource != DefaultTransactionPerSourceCapacity || narrowed.capacity != DefaultTransactionCapacity {
		t.Fatalf("a non-positive bound changed the defaults: %d/%d", narrowed.perSource, narrowed.capacity)
	}
}
