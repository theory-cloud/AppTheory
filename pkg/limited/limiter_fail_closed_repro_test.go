package limited

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	tableerrors "github.com/theory-cloud/tabletheory/v7/pkg/errors"
)

// Row 59: a limiter that could not count must not admit. The default was
// FailOpen, and FailOpen admitted on any error at all, so an unrecognized
// failure -- a credential error, a misconfiguration, a programming error -- was
// an open door.
func TestRepro_AT59TheDefaultRefusesAndUnrecognizedErrorsNeverAdmit(t *testing.T) {
	require.False(t, DefaultConfig().FailOpen,
		"the default must fail closed: a limiter that could not count may not admit")

	cases := []struct {
		name  string
		err   error
		admit bool
	}{
		{name: "unrecognized application error", err: errors.New("db down"), admit: false},
		{name: "no error at all", err: nil, admit: false},
		{name: "condition failure", err: tableerrors.ErrConditionFailed, admit: false},
		{name: "cancellation", err: context.Canceled, admit: false},
		{name: "recognized throttle", err: tableerrors.ErrThrottled, admit: true},
		{name: "wrapped recognized throttle", err: errors.Join(errors.New("txn"), tableerrors.ErrThrottled), admit: true},
	}
	limiter := NewDynamoRateLimiter(nil, &Config{FailOpen: true}, nil)
	for _, testCase := range cases {
		require.Equal(t, testCase.admit, limiter.failOpenAdmits(testCase.err),
			"%s: fail_open admission", testCase.name)
	}

	// A limiter built from the default configuration admits nothing.
	closed := NewDynamoRateLimiter(nil, DefaultConfig(), nil)
	require.False(t, closed.failOpenAdmits(tableerrors.ErrThrottled),
		"the default configuration does not enable fail_open at all")
}

// The authorized success control: a throttled table still admits when the
// operator opts in, so the fix did not simply remove the availability tradeoff.
func TestRepro_AT59AThrottledTableStillAdmitsWhenOptedIn(t *testing.T) {
	limiter := NewDynamoRateLimiter(nil, &Config{FailOpen: true}, NewFixedWindowStrategy(time.Minute, 10))
	require.True(t, limiter.failOpenAdmits(tableerrors.ErrThrottled))
}
