//go:build linux

package engine_test

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/engine"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/factoryui"
)

// startApp runs `factory ui` as a launcher does and returns a caller of its
// routes and a stop that waits for the process to end.
func startApp(t *testing.T, main string) (call func(method, path, body string) (int, string), stop func()) {
	t.Helper()
	in, commands, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	lines, out, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	ended := make(chan error, 1)
	go func() { ended <- factoryui.Run(context.Background(), main, true, in, out) }()
	var ready struct{ Type, Origin, Token string }
	line, err := bufio.NewReader(lines).ReadBytes('\n')
	if err != nil || json.Unmarshal(line, &ready) != nil || ready.Type != "ready" {
		t.Fatalf("%v %s", err, line)
	}
	call = func(method, path, body string) (int, string) {
		req, err := http.NewRequest(method, ready.Origin+path, strings.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("X-Factory-Token", ready.Token)
		if method == "POST" {
			req.Header.Set("Content-Type", "application/json")
		}
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		data, _ := io.ReadAll(res.Body)
		return res.StatusCode, string(data)
	}
	return call, func() {
		commands.Close()
		select {
		case <-ended:
		case <-time.After(20 * time.Second):
			t.Error("the app did not stop")
		}
		in.Close()
		lines.Close()
		out.Close()
	}
}

func listed(t *testing.T, call func(string, string, string) (int, string)) int {
	t.Helper()
	status, body := call("GET", "/api/jobs", "")
	var view engine.FactoryView
	if status != 200 || json.Unmarshal([]byte(body), &view) != nil {
		t.Fatal(status, body)
	}
	return len(view.Jobs)
}

func TestCleanupThroughTheApp(t *testing.T) {
	const job = "001-demo"
	exists := func(path string) bool {
		_, err := os.Stat(path)
		return err == nil
	}

	t.Run("start archives after a week", func(t *testing.T) {
		main, age := engine.AppFixture(t)
		age(6)
		call, stop := startApp(t, main)
		time.Sleep(time.Second)
		if listed(t, call) != 1 || !exists(filepath.Join(main, "factory/jobs", job)) {
			t.Fatal("a recent job was archived")
		}
		stop()
		age(8)
		call, stop = startApp(t, main)
		defer stop()
		// The job leaves the list once it is marked, just before its folder moves.
		for end := time.Now().Add(10 * time.Second); listed(t, call) != 0 || !exists(filepath.Join(main, "factory/archive", job, "job.json")); time.Sleep(50 * time.Millisecond) {
			if time.Now().After(end) {
				t.Fatal("still listed")
			}
		}
		if !exists(filepath.Join(main, "factory/archive", job, "job.json")) {
			t.Fatal("not moved")
		}
		if status, _ := call("GET", "/api/jobs/"+job, ""); status != 404 {
			t.Error("detail:", status)
		}
	})

	for _, action := range []string{"archive", "prune"} {
		t.Run("manual "+action, func(t *testing.T) {
			main, _ := engine.AppFixture(t)
			call, stop := startApp(t, main)
			defer stop()
			preview := func(all string) engine.CleanupPlan {
				status, body := call("POST", "/api/cleanup/preview", `{"action":"`+action+`","all":`+all+`,"abandoned":false}`)
				var plan engine.CleanupPlan
				if status != 200 || json.Unmarshal([]byte(body), &plan) != nil {
					t.Fatal(status, body)
				}
				return plan
			}
			if recent := preview("false"); len(recent.Jobs) != 0 || listed(t, call) != 1 {
				t.Fatalf("a recent job: %+v", recent)
			}
			plan := preview("true")
			status, body := call("POST", "/api/cleanup", `{"action":"`+action+`","all":true,"abandoned":false,"digest":"`+plan.Digest+`"}`)
			if status != 200 || !strings.Contains(body, `"done":["`+job+`"]`) {
				t.Fatal(status, body)
			}
			if listed(t, call) != 0 {
				t.Error("still listed")
			}
			if status, _ = call("GET", "/api/jobs/"+job, ""); status != 404 {
				t.Error("detail:", status)
			}
			if exists(filepath.Join(main, "factory/jobs", job)) || exists(filepath.Join(main, "factory/archive", job)) != (action == "archive") {
				t.Error("folders")
			}
		})
	}
}
