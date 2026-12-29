//go:build !linux && !darwin

package hostcmd

import "context"

// Unsupported platforms fail closed: load refuses before any file is read.
const supported = false

func checkPrivateDir(string) error { return ErrUnsupported }

func readProtected(string, int64, bool) ([]byte, error) { return nil, ErrUnsupported }

func privateCopy(string, []byte) (string, string, error) { return "", "", ErrUnsupported }

func runCommand(context.Context, string, string, []string, []byte) ([]byte, error) {
	return nil, ErrUnsupported
}
