package filereplace

import (
	"context"
	"errors"
	"os"
	"reflect"
	"syscall"
	"testing"
	"time"
)

func TestRetry(t *testing.T) {
	renameError := func(code syscall.Errno) error {
		return &os.LinkError{Op: "rename", Old: "tmp", New: "target", Err: code}
	}
	sharing, lock, access := renameError(32), renameError(33), renameError(5)
	missing := renameError(2)
	for _, tt := range []struct {
		name   string
		errs   []error
		budget time.Duration
		cancel bool
		waits  []time.Duration
		want   error
	}{
		{"success", []error{nil}, time.Second, false, nil, nil},
		{"transient", []error{sharing, lock, access, nil}, time.Second, false,
			[]time.Duration{10 * time.Millisecond, 20 * time.Millisecond, 40 * time.Millisecond}, nil},
		{"give up with first error", []error{sharing, access, lock}, 35 * time.Millisecond, false,
			[]time.Duration{10 * time.Millisecond, 20 * time.Millisecond}, sharing},
		{"permanent", []error{missing}, time.Second, false, nil, missing},
		{"permanent after transient", []error{sharing, missing}, time.Second, false,
			[]time.Duration{10 * time.Millisecond}, sharing},
		{"cancel during pause", []error{sharing}, time.Second, true,
			[]time.Duration{10 * time.Millisecond}, sharing},
	} {
		t.Run(tt.name, func(t *testing.T) {
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			now := time.Unix(0, 0)
			var pauses []time.Duration
			attempts := 0
			got := retry(ctx, tt.budget, func() error {
				attempts++
				if attempts > len(tt.errs) {
					t.Fatal("unexpected rename attempt")
				}
				return tt.errs[attempts-1]
			}, func() time.Time { return now }, func(ctx context.Context, d time.Duration) bool {
				pauses = append(pauses, d)
				now = now.Add(d)
				if tt.cancel {
					cancel()
				}
				return ctx.Err() == nil
			})
			if got != tt.want || attempts != len(tt.errs) || !reflect.DeepEqual(pauses, tt.waits) {
				t.Fatalf("got error %v, %d attempts and waits %v; want %v, %d attempts and waits %v",
					got, attempts, pauses, tt.want, len(tt.errs), tt.waits)
			}
		})
	}
}

func TestAlreadyCancelled(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	err := retry(ctx, time.Second, func() error {
		t.Fatal("renamed after cancellation")
		return nil
	}, time.Now, pause)
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("got %v, want context.Canceled", err)
	}
}

func TestDeleteRetriesOnlySharing(t *testing.T) {
	now := time.Unix(0, 0)
	calls := 0
	err := retryDelete(context.Background(), time.Second, func() error {
		calls++
		if calls == 1 {
			return syscall.Errno(32)
		}
		return syscall.Errno(5)
	}, func() time.Time { return now }, func(_ context.Context, d time.Duration) bool { now = now.Add(d); return true })
	if calls != 2 || !errors.Is(err, syscall.Errno(5)) {
		t.Fatalf("calls=%d err=%v", calls, err)
	}
}
