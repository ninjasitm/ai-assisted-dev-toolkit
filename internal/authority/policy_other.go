//go:build !linux && !darwin

package authority

// Unsupported platforms fail closed.
func readPolicy(string) ([]byte, error) { return nil, ErrRefused }
