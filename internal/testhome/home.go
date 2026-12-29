// Package testhome gives test binaries and their subprocesses disposable user directories.
package testhome

import (
	"fmt"
	"os"
	"path/filepath"
)

func Run(run func() int) int {
	code, err := isolated(run)
	if err != nil {
		fmt.Fprintln(os.Stderr, "test home:", err)
		return 1
	}
	return code
}

func isolated(run func() int) (code int, err error) {
	// macOS exposes its temporary directory through /var; fixtures test strict
	// link checks on their own paths, not aliases chosen by the operating system.
	tmp, err := filepath.EvalSymlinks(os.TempDir())
	if err != nil {
		return 1, err
	}
	for _, name := range []string{"TMPDIR", "TEMP", "TMP"} {
		if err := os.Setenv(name, tmp); err != nil {
			return 1, err
		}
	}
	// A killed helper's home is still removed by its parent test binary.
	home, err := os.MkdirTemp(os.Getenv("NITM_GO_TEST_HOME"), "nitm-go-home-")
	if err != nil {
		return 1, err
	}
	defer func() {
		if cleanup := os.RemoveAll(home); err == nil {
			err = cleanup
		}
	}()

	// Explicit exception: keep using the builder's Go build cache.
	if os.Getenv("GOCACHE") == "" {
		if cache, err := os.UserCacheDir(); err == nil {
			if err := os.Setenv("GOCACHE", filepath.Join(cache, "go-build")); err != nil {
				return 1, err
			}
		}
	}
	dirs := map[string]string{
		"NITM_GO_TEST_HOME": home, "HOME": home, "USERPROFILE": home,
		"APPDATA": filepath.Join(home, "AppData", "Roaming"), "LOCALAPPDATA": filepath.Join(home, "AppData", "Local"),
		"XDG_CONFIG_HOME": filepath.Join(home, ".config"), "XDG_CACHE_HOME": filepath.Join(home, ".cache"),
		"XDG_DATA_HOME": filepath.Join(home, ".local", "share"), "XDG_STATE_HOME": filepath.Join(home, ".local", "state"),
		"XDG_RUNTIME_DIR": filepath.Join(home, "run"),
	}
	for name, dir := range dirs {
		if err := os.MkdirAll(dir, 0700); err != nil {
			return 1, err
		}
		if err := os.Setenv(name, dir); err != nil {
			return 1, err
		}
	}
	code = run()
	// Check the decoy paths rather than observing unrelated processes' home writes.
	for name, dir := range dirs {
		if os.Getenv(name) != dir {
			return 1, fmt.Errorf("user directory isolation lost: %s", name)
		}
	}
	return code, nil
}
