//go:build !linux && !darwin

package hostcmd

import (
	"errors"
	"testing"
)

func TestOpenFailsClosedOnUnsupportedPlatform(t *testing.T) {
	dir := t.TempDir()
	if _, err := Open(dir, dir); !errors.Is(err, ErrUnsupported) {
		t.Fatalf("got %v", err)
	}
}
