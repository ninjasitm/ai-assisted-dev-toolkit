package engine

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
)

func cli(t *testing.T, root, command, input string, expected contract.ExitCode, flags ...string) string {
	t.Helper()
	args := append(strings.Fields(command), "--root", root, "--state", filepath.Join(root, "private"))
	var buf bytes.Buffer
	got := Run(context.Background(), append(args, flags...), strings.NewReader(input), &buf)
	if got != expected || !json.Valid(buf.Bytes()) || buf.Len() > maxOutput+1 {
		t.Fatalf("%v: exit %d, want %d: %.512s", args, got, expected, buf.String())
	}
	return buf.String()
}

func TestHostRequiresProtectedConfiguration(t *testing.T) {
	home := t.TempDir()
	for _, key := range []string{"HOME", "APPDATA", "XDG_CONFIG_HOME"} {
		t.Setenv(key, home)
	}
	const resume = `{"schemaVersion":1,"command":"resume","job":"ticket","repository":"example/app"}`
	for _, tc := range []struct {
		command, input string
		want           contract.ExitCode
	}{
		{"host ci resume", resume, contract.ExitRefused},
		{"host ci validate", strings.Replace(resume, "resume", "validate", 1), contract.ExitRefused},
		{"host tracker preview", "", contract.ExitRefused},
		{"host tracker sync", "", contract.ExitRefused},
		{"host ci validate", resume, contract.ExitFailure},
		{"host ci resume --state private", resume, contract.ExitFailure},
		{"host tracker sync --root other", "", contract.ExitFailure},
		{"host ci resume", `{"credentials":"sentinel"}`, contract.ExitFailure},
	} {
		var out bytes.Buffer
		code := Run(context.Background(), strings.Fields(tc.command), strings.NewReader(tc.input), &out)
		var result struct{ Outcome contract.Outcome }
		if code != tc.want || json.Unmarshal(out.Bytes(), &result) != nil || result.Outcome != code.Outcome() || strings.Contains(out.String(), "sentinel") {
			t.Errorf("%s: exit %d, want %d: %s", tc.command, code, tc.want, out.String())
		}
	}
	if entries, err := os.ReadDir(home); err != nil || len(entries) != 0 {
		t.Fatalf("unexpected config writes: %v (%v)", entries, err)
	}
}

func TestLocalRoadmap(t *testing.T) {
	root := t.TempDir()
	cli(t, root, "roadmap validate", "", contract.ExitFailure)
	cli(t, root, "roadmap validate", "", contract.ExitFailure, "--write")
	if entries, err := os.ReadDir(root); err != nil || len(entries) != 0 {
		t.Fatalf("read-only validation wrote %v: %v", entries, err)
	}
	cli(t, root, "roadmap bootstrap", "", contract.ExitOK, "--write")
	cli(t, root, "roadmap validate", "", contract.ExitOK)
	if _, err := os.Stat(filepath.Join(root, "docs", "roadmap.md")); err != nil {
		t.Fatal(err)
	}
}

func TestInvalidRoadmapDiagnosticsDoNotRepeatCredentials(t *testing.T) {
	const marker = "ghp_FAKEMARKERabcdefghijklmnopqrstuv"
	root := t.TempDir()
	valid := `{"schemaVersion":1,"initiatives":[{"id":"I-1","title":"x","status":"planned","prds":["docs/prd.md"],"dependsOn":["I-2"],"phases":[{"id":"P-1","title":"p","stories":["US-1"]}]},{"id":"I-2","title":"y","status":"planned"}]}`
	for _, tc := range []struct{ field, value string }{
		{`"I-1"`, `"` + marker + `"`},
		{`"planned"`, `"` + marker + `"`},
		{`"I-2"`, `"` + marker + `"`},
		{`"P-1"`, `"` + marker + `"`},
		{`"US-1"`, `"` + marker + `"`},
		{`"docs/prd.md"`, `"../` + marker + `"`},
		{`"x"`, `{"wrongType":"` + marker + `"}`},
	} {
		write(t, filepath.Join(root, "docs", "roadmap.json"), strings.Replace(valid, tc.field, tc.value, 1))
		for _, cmd := range []struct {
			name string
			args []string
		}{{"roadmap validate", nil}, {"roadmap sync", []string{"--write"}}} {
			out := cli(t, root, cmd.name, "", contract.ExitFailure, cmd.args...)
			if strings.Contains(out, marker) {
				t.Errorf("%s %s: credential reached stdout", cmd.name, tc.field)
			}
		}
	}
	write(t, filepath.Join(root, "docs", "roadmap.json"), valid)
	write(t, filepath.Join(root, "docs", "prd.md"), "# "+marker+"\nRoadmap initiative: "+marker+"\n### US-1 "+marker+"\n")
	cli(t, root, "roadmap sync", "", contract.ExitOK, "--write")
	if out := cli(t, root, "roadmap validate", "", contract.ExitOK); strings.Contains(out, marker) {
		t.Fatal("PRD heading was echoed")
	}
}

func TestMalformedContinuationInputDoesNotRepeatCredentials(t *testing.T) {
	const marker = "ghp_FAKEMARKERabcdefghijklmnopqrstuv"
	root := t.TempDir()
	for _, tc := range []string{
		`{"schemaVersion":1,"command":"resume","job":"%s","repository":"repo"}`,
		`{"schemaVersion":1,"command":"%s","job":"001-test","repository":"repo"}`,
		`{"schemaVersion":1,"command":"resume","job":"001-test","repository":{"unsupported":"%s"}}`,
		`{"schemaVersion":1,"command":"resume","job":"001-test","repository":"repo","verification":[{"kind":"%s"}]}`,
		`{"schemaVersion":1,"command":"resume","job":"001-test","repository":"repo","workflow":{"mode":"%s"}}`,
	} {
		var out bytes.Buffer
		code := Run(context.Background(), []string{"ci", "resume", "--root", root, "--state", filepath.Join(root, "state")}, strings.NewReader(fmt.Sprintf(tc, marker)), &out)
		if code == contract.ExitOK || strings.Contains(out.String(), marker) {
			t.Errorf("invalid input was accepted or repeated: code=%d", code)
		}
	}
}

func TestWorkflowPreview(t *testing.T) {
	root := t.TempDir()
	request := `{"schemaVersion":1,"job":{"id":"abc","revision":"v1"},"mode":"factory","intakeRevision":"r","assessmentRevision":"r"}`
	got := cli(t, root, "workflow evaluate", request, contract.ExitDecisionRequired)
	if !strings.Contains(got, "confirm_outcome") {
		t.Fatal(got)
	}
	for _, invalid := range []string{request + "{}", `{"secret_value":1}`, strings.Repeat("x", maxInput+1)} {
		got = cli(t, root, "workflow evaluate", invalid, contract.ExitFailure)
		if strings.Contains(got, "secret_value") {
			t.Fatal("malformed payload leaked")
		}
	}
	if entries, err := os.ReadDir(root); err != nil || len(entries) != 0 {
		t.Fatalf("preview changed files %v: %v", entries, err)
	}
}

func TestEvidenceRef(t *testing.T) {
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "result"), []byte("pass"), 0600); err != nil {
		t.Fatal(err)
	}
	flags := []string{"--kind", "test", "--ref", "result", "--revision", "r1"}
	want := contract.NewEvidenceRef(contract.EvidenceTest, "result", contract.Digest([]byte("pass")), "r1")
	if got := cli(t, root, "evidence ref", "pass", contract.ExitOK, flags...); !strings.Contains(got, want.ID) {
		t.Fatal(got)
	}
	cli(t, root, "evidence ref", "changed", contract.ExitFailure, flags...)
}

func TestAnalyticsOversizedHistory(t *testing.T) {
	root := t.TempDir()
	const count = 1500
	cli(t, root, "analytics on", "", contract.ExitOK)
	for i := 0; i < count; i++ {
		event := fmt.Sprintf(`{"schemaVersion":1,"kind":"finding","job":"j","name":"finding-%04d","round":1}`, i)
		cli(t, root, "analytics record", event, contract.ExitOK)
	}
	got := cli(t, root, "analytics summary", "", contract.ExitOK)
	var result struct {
		Counters []struct{ Name string }
		Omitted  int
	}
	if json.Unmarshal([]byte(got), &result) != nil || len(result.Counters) != contract.MaxListItems ||
		result.Omitted != count-contract.MaxListItems || result.Counters[0].Name != "finding-0000" {
		t.Fatalf("unexpected summary: %.256s", got)
	}
}

func TestLocalAnalyticsReplay(t *testing.T) {
	root := t.TempDir()
	cli(t, root, "analytics summary", "", contract.ExitOK)
	if _, err := os.Stat(filepath.Join(root, "private")); !os.IsNotExist(err) {
		t.Fatal("empty summary must not create a store")
	}
	data := `{"schemaVersion":1,"kind":"review_round","job":"j","name":"code","round":1}`
	if got := cli(t, root, "analytics record", data, contract.ExitOK); !strings.Contains(got, `"recorded":false`) {
		t.Fatal("counted before it was turned on:", got)
	}
	cli(t, root, "analytics on", "", contract.ExitOK)
	for _, recorded := range []string{"true", "false"} {
		if got := cli(t, root, "analytics record", data, contract.ExitOK); !strings.Contains(got, `"recorded":`+recorded) {
			t.Fatal(got)
		}
	}
	cli(t, root, "analytics summary", "", contract.ExitOK, "--job", "j")
	cli(t, root, "analytics record", `{"schemaVersion":1,"kind":"review_round","name":"code","prompt":"private"}`, contract.ExitFailure)
}
