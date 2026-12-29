//go:build !linux && !darwin && !windows

package engine

// Two runs at once are not serialized here; each still removes only what it can
// identify.
func holdCleanup(string) (release func(), err error) { return func() {}, nil }

func tryPrivate(string) (release func(), held bool, err error) { return func() {}, false, nil }
