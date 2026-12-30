package filereplace

import (
	"context"
	"errors"
	"os"
	"runtime"
	"syscall"
	"time"
)

const DefaultWait = 2 * time.Second

// Replace renames a temporary file over its target, waiting briefly on Windows
// where an open handle can deny the rename.
func Replace(ctx context.Context, source, target string, budget time.Duration) error {
	return Rename(ctx, budget, func() error { return os.Rename(source, target) })
}

// Rename also accepts rooted renames, without resolving paths outside the root.
func Rename(ctx context.Context, budget time.Duration, rename func() error) error {
	return RenameWithMaxDelay(ctx, budget, 250*time.Millisecond, rename)
}

// RenameWithMaxDelay limits the backoff between attempts on Windows.
func RenameWithMaxDelay(ctx context.Context, budget, maxDelay time.Duration, rename func() error) error {
	if runtime.GOOS != "windows" {
		return rename()
	}
	return retry(ctx, budget, maxDelay, rename, time.Now, pause)
}

func retry(ctx context.Context, budget, maxDelay time.Duration, rename func() error, now func() time.Time, wait func(context.Context, time.Duration) bool) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	until := now().Add(budget)
	first := rename()
	for err, delay := first, min(10*time.Millisecond, maxDelay); sharingError(err); delay = min(delay*2, maxDelay) {
		if ctx.Err() != nil || now().Add(delay).After(until) || !wait(ctx, delay) ||
			ctx.Err() != nil || now().After(until) {
			return first
		}
		err = rename()
		if err == nil {
			return nil
		}
	}
	return first
}

// Delete retries only Windows sharing and lock violations, not access denied.
func Delete(ctx context.Context, budget time.Duration, remove func() error) error {
	if runtime.GOOS != "windows" {
		return remove()
	}
	return retryDelete(ctx, budget, remove, time.Now, pause)
}

// DeleteSharing reports Windows sharing and lock violations, including wrapped errors.
func DeleteSharing(err error) bool {
	return errors.Is(err, syscall.Errno(32)) || errors.Is(err, syscall.Errno(33))
}

func retryDelete(ctx context.Context, budget time.Duration, remove func() error, now func() time.Time, wait func(context.Context, time.Duration) bool) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	until := now().Add(budget)
	err := remove()
	for delay := 10 * time.Millisecond; DeleteSharing(err); delay = min(delay*2, 250*time.Millisecond) {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if now().Add(delay).After(until) || !wait(ctx, delay) || now().After(until) {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			return err
		}
		err = remove()
	}
	return err
}

func sharingError(err error) bool {
	// Windows system error numbers, also used by the portable retry tests.
	const (
		accessDenied     = syscall.Errno(5)
		sharingViolation = syscall.Errno(32)
		lockViolation    = syscall.Errno(33)
	)
	return errors.Is(err, sharingViolation) || errors.Is(err, lockViolation) || errors.Is(err, accessDenied)
}

func pause(ctx context.Context, delay time.Duration) bool {
	timer := time.NewTimer(delay)
	defer timer.Stop()
	select {
	case <-timer.C:
		return true
	case <-ctx.Done():
		return false
	}
}
