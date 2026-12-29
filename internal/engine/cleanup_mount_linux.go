package engine

import (
	"errors"
	"os"
	"strconv"
	"strings"
	"syscall"
)

var errMountTable = errors.New("cleanup: the mount table does not read")

func deviceOf(p string) (uint64, error) {
	var s syscall.Stat_t
	err := syscall.Lstat(p, &s)
	return uint64(s.Dev), err
}

// mountPoints also shows bind mounts, which share their device.
func mountPoints() ([]string, error) {
	data, err := os.ReadFile("/proc/self/mountinfo")
	if err != nil {
		return nil, err
	}
	return parseMounts(string(data))
}

// parseMounts reads the mount point of each line. Only an ASCII space parts the
// fields; a path's own space, tab, newline and backslash are written in octal.
// A line that does not read is an error.
func parseMounts(data string) ([]string, error) {
	var out []string
	for _, line := range strings.Split(data, "\n") {
		if line == "" {
			continue
		}
		fields := strings.Split(line, " ")
		if len(fields) < 5 || !strings.HasPrefix(fields[4], "/") {
			return nil, errMountTable
		}
		var p strings.Builder
		for at := fields[4]; at != ""; {
			if at[0] != '\\' {
				p.WriteByte(at[0])
				at = at[1:]
				continue
			}
			if len(at) < 4 {
				return nil, errMountTable
			}
			c, err := strconv.ParseUint(at[1:4], 8, 8)
			if err != nil {
				return nil, errMountTable
			}
			p.WriteByte(byte(c))
			at = at[4:]
		}
		out = append(out, p.String())
	}
	if len(out) == 0 {
		return nil, errMountTable
	}
	return out, nil
}
