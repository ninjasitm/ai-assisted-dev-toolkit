//go:build !linux && !darwin && !windows

package engine

// Nothing is locked here, so nobody can tell whether a waiter is live. No
// released target is built from this.
func holdWaiter(string) (release func(), err error) { return func() {}, nil }

func waiterState(string) int { return lockUnknown }
