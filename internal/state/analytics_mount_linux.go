package state

import (
	"errors"
	"fmt"
	"os"
	"strings"
)

// mountOf names the mount a folder is on. A bind mount shares its device with
// what is around it, but not this.
func mountOf(f *os.File) (string, error) {
	data, err := os.ReadFile(fmt.Sprintf("/proc/self/fdinfo/%d", f.Fd()))
	if err != nil {
		return "", err
	}
	for _, line := range strings.Split(string(data), "\n") {
		if id, ok := strings.CutPrefix(line, "mnt_id:"); ok {
			return strings.TrimSpace(id), nil
		}
	}
	return "", errors.New("state: the system does not say what is mounted")
}
