package engine

import (
	"bufio"
	"os"
	"os/exec"
	"testing"
	"time"
)

func TestWaiterLockHelper(t *testing.T) {
	dir := os.Getenv("NITM_TEST_WAITER")
	if dir == "" {
		return
	}
	if _, err := holdWaiter(dir); err != nil {
		t.Fatal(err)
	}
	os.Stdout.WriteString("held\n")
	time.Sleep(time.Minute)
}

// A live waiter is seen from another process, and the system frees its lock when
// it dies. Every released target must pass this on its own system.
func TestWaiterLockDiesWithItsProcess(t *testing.T) {
	dir := t.TempDir()
	if got := waiterState(dir); got != lockFree {
		t.Fatal("before any waiter:", got)
	}
	cmd := exec.Command(os.Args[0], "-test.run=^TestWaiterLockHelper$")
	cmd.Env = append(os.Environ(), "NITM_TEST_WAITER="+dir)
	out, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	stop := func() { _ = cmd.Process.Kill(); _ = cmd.Wait() }
	t.Cleanup(stop)
	if line, err := bufio.NewReader(out).ReadString('\n'); line != "held\n" {
		t.Fatal(line, err)
	}
	// Waiters share the lock.
	release, err := holdWaiter(dir)
	if err != nil {
		t.Fatal(err)
	}
	release()
	if got := waiterState(dir); got != lockHeld {
		t.Fatal("live waiter:", got)
	}
	stop()
	for n := 0; waiterState(dir) != lockFree; n++ {
		if n > 1000 {
			t.Fatal("still held after its process died")
		}
		time.Sleep(5 * time.Millisecond)
	}
}
