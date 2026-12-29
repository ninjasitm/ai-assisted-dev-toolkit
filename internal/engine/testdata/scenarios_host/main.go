// An offline protected-host peer. It returns prepared responses and records
// every request, but cannot touch a forge or make a network call.
package main

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
)

func main() {
	var q struct {
		Protocol string `json:"protocol"`
		ID       string `json:"id"`
		Op       string `json:"op"`
	}
	if json.NewDecoder(os.Stdin).Decode(&q) != nil || q.Protocol != "nitm-hostcmd/1" || q.ID == "" {
		os.Exit(1)
	}
	switch q.Op {
	case "hello", "facts", "current", "observe", "apply":
	default:
		os.Exit(1)
	}
	home := os.Getenv("HOME")
	log := filepath.Join(home, "calls")
	calls, _ := os.ReadFile(log)
	if os.WriteFile(log, append(calls, []byte(q.Op+"\n")...), 0600) != nil {
		os.Exit(1)
	}
	reply := q.Op + ".json"
	if q.Op == "current" && bytes.Contains(calls, []byte("current\n")) {
		if _, err := os.Stat(filepath.Join(home, "current-later.json")); err == nil {
			reply = "current-later.json"
		}
	}
	response, err := os.ReadFile(filepath.Join(home, reply))
	if err != nil || !json.Valid(response) {
		os.Exit(1)
	}
	if json.NewEncoder(os.Stdout).Encode(map[string]any{
		"protocol": q.Protocol, "id": q.ID, "op": q.Op, "ok": true, "response": json.RawMessage(response),
	}) != nil {
		os.Exit(1)
	}
}
