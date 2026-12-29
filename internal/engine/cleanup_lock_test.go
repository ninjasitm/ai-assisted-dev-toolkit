package engine

import (
	"bufio"
	"os"
	"os/exec"
	"runtime"
	"testing"
	"time"
)

func TestCleanupLockHelper(t *testing.T) {
	dir := os.Getenv("NITM_TEST_LOCK")
	if dir == "" {
		return
	}
	if _, err := holdCleanup(dir); err != nil {
		t.Fatal(err)
	}
	os.Stdout.WriteString("held\n")
	time.Sleep(time.Minute)
}

// One process at a time holds the cleanup lock, and the system releases it when
// that process dies.
func TestCleanupLockDiesWithItsProcess(t *testing.T) {
	if runtime.GOOS != "linux" && runtime.GOOS != "darwin" && runtime.GOOS != "windows" {
		t.Skip("no lock here")
	}
	dir := t.TempDir()
	cmd := exec.Command(os.Args[0], "-test.run=^TestCleanupLockHelper$")
	cmd.Env = append(os.Environ(), "NITM_TEST_LOCK="+dir)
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
	got := make(chan error, 1)
	go func() {
		release, err := holdCleanup(dir)
		if err == nil {
			release()
		}
		got <- err
	}()
	select {
	case err := <-got:
		t.Fatal("held twice", err)
	case <-time.After(300 * time.Millisecond):
	}
	stop()
	select {
	case err := <-got:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("still held after its process died")
	}
}
