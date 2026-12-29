package factoryui

import (
	"os"
	"path/filepath"
	"syscall"
	"testing"
)

func TestAnalyticsOnHeldLock(t *testing.T) {
	r := newRig(t, false)
	r.want(r.do("POST", "/api/analytics/on", "{}", nil), 200, "")
	config, err := os.UserConfigDir()
	if err != nil {
		t.Fatal(err)
	}
	locks, _ := filepath.Glob(filepath.Join(config, "nitm", "factory", "*", "analytics", "lock"))
	if len(locks) != 1 {
		t.Fatal(locks)
	}
	f, err := os.OpenFile(locks[0], os.O_RDWR, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		t.Fatal(err)
	}
	defer syscall.Flock(int(f.Fd()), syscall.LOCK_UN)
	r.want(r.do("POST", "/api/analytics/on", "{}", nil), 503, "analytics_not_ready")
}
