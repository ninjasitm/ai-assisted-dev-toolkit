package engine

import "syscall"

// mountPoints asks the system, without waiting for a volume that is not there.
func mountPoints() ([]string, error) {
	const noWait = 2 // MNT_NOWAIT
	n, err := syscall.Getfsstat(nil, noWait)
	if err != nil {
		return nil, err
	}
	list := make([]syscall.Statfs_t, n+8) // some may be added meanwhile
	if n, err = syscall.Getfsstat(list, noWait); err != nil {
		return nil, err
	}
	var out []string
	for _, m := range list[:n] {
		var p []byte
		for _, c := range m.Mntonname {
			if c == 0 {
				break
			}
			p = append(p, byte(c))
		}
		out = append(out, string(p))
	}
	return out, nil
}
