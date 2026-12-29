package engine

import (
	"context"
	"errors"
	"os"
	"strings"
	"syscall"
	"testing"
)

func TestGitStartFailureReasons(t *testing.T) {
	for _, tt := range []struct {
		err    syscall.Errno
		reason string
	}{
		{syscall.EAGAIN, "EAGAIN"},
		{syscall.ETXTBSY, "ETXTBSY"},
		{syscall.EMFILE, "too many open files"},
		{syscall.ENFILE, "too many open files"},
	} {
		cause := &os.PathError{Op: "fork/exec", Path: "/private/secret", Err: tt.err}
		got := gitInterruption(t.Context(), cause)
		if !errors.Is(got, ErrGitUnavailable) || !strings.Contains(got.Error(), tt.reason) ||
			strings.Contains(got.Error(), cause.Path) {
			t.Fatalf("%s: %v", tt.reason, got)
		}
	}

	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	got := gitInterruption(ctx, context.Canceled)
	if !errors.Is(got, ErrGitUnavailable) || !strings.Contains(got.Error(), "cancelled") {
		t.Fatalf("cancellation: %v", got)
	}
}
