package main

import (
	"bufio"
	"context"
	"io"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"
)

func TestFactoryUIArguments(t *testing.T) {
	for _, args := range [][]string{{"--root", "x"}, {"--launcher", "x"}, {"launcher"}, {"--launcher=true"}} {
		var out, errOut strings.Builder
		if factoryUI(context.Background(), args, strings.NewReader(""), &out, &errOut) != 1 || out.Len() != 0 ||
			errOut.String() != "usage: nitm factory ui [--launcher]\n" {
			t.Fatal(args, out.String(), errOut.String())
		}
	}
}

func TestFactoryUIOutsideACheckout(t *testing.T) {
	wd, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chdir(t.TempDir()); err != nil {
		t.Fatal(err)
	}
	defer os.Chdir(wd)
	var out, errOut strings.Builder
	if factoryUI(context.Background(), nil, strings.NewReader(""), &out, &errOut) != 1 || errOut.Len() != 0 ||
		out.String() != `{"v":1,"type":"error","code":"not_a_repository","message":"Open a Git checkout."}`+"\n" {
		t.Fatal(out.String(), errOut.String())
	}
}

// The command serves this checkout until told to stop.
func TestFactoryUIServes(t *testing.T) {
	wd, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	if out, err := exec.Command("git", "init", "-q", dir).CombinedOutput(); err != nil {
		t.Skip("git is not available: ", string(out))
	}
	if err := os.Chdir(dir); err != nil {
		t.Fatal(err)
	}
	defer os.Chdir(wd)
	for _, args := range [][]string{nil, {"--launcher"}} {
		inR, inW := io.Pipe()
		outR, outW := io.Pipe()
		done := make(chan int, 1)
		go func() {
			done <- factoryUI(context.Background(), args, inR, outW, io.Discard)
			outW.Close()
		}()
		line, err := bufio.NewReader(outR).ReadString('\n')
		want := `{"v":1,"type":"link","url":"http://127.0.0.1:`
		if args != nil {
			want = `{"v":1,"type":"ready","origin":"http://127.0.0.1:`
		}
		if err != nil || !strings.HasPrefix(line, want) {
			t.Fatal(line, err)
		}
		inW.Close()
		select {
		case code := <-done:
			if code != 0 {
				t.Fatal(code)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("still running")
		}
	}
}
