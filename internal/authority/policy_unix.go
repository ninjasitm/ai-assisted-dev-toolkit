//go:build linux || darwin

package authority

import (
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"syscall"
)

func readPolicy(path string) ([]byte, error) {
	// Every path component must be non-symlink and protected against other users.
	// Root-owned sticky directories (such as /tmp) cannot rename a user's child.
	cur := string(filepath.Separator)
	parts := strings.Split(strings.TrimPrefix(filepath.Clean(path), cur), cur)
	for i, part := range parts {
		cur = filepath.Join(cur, part)
		st, err := os.Lstat(cur)
		if err != nil {
			return nil, err
		}
		sys, ok := st.Sys().(*syscall.Stat_t)
		if !ok || st.Mode()&os.ModeSymlink != 0 {
			return nil, ErrRefused
		}
		last := i == len(parts)-1
		if last {
			if !st.Mode().IsRegular() || int(sys.Uid) != os.Geteuid() || st.Mode().Perm()&0022 != 0 {
				return nil, ErrRefused
			}
		} else {
			if !st.IsDir() || (sys.Uid != 0 && int(sys.Uid) != os.Geteuid()) || (i >= len(parts)-3 && int(sys.Uid) != os.Geteuid()) {
				return nil, ErrRefused
			}
			if st.Mode().Perm()&0022 != 0 && !(sys.Uid == 0 && st.Mode()&os.ModeSticky != 0) {
				return nil, ErrRefused
			}
		}
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, 65537))
	if err != nil {
		return nil, err
	}
	if len(data) > 65536 {
		return nil, errors.New("policy too large")
	}
	return data, nil
}
