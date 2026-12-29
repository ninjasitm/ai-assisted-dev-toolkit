package syncer

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/roadmap"
)

func TestPreviewLocalOnly(t *testing.T) {
	root := t.TempDir()
	if _, err := roadmap.Open(root).Bootstrap(roadmap.Authority{Write: true}); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(root, "docs", "roadmap.json")
	before, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	result, err := Preview(root, []byte(`{"scope":{"Provider":"jira","Connection":"c","Repository":"r","Project":"P","ParentKinds":["Epic"],"ChildKinds":["Story"]},"snapshot":{"Complete":true,"Records":[{"Ref":{"Connection":"c","Project":"P","ID":"1"},"Repository":"r","Kind":"Epic"},{"Ref":{"Connection":"c","Project":"P","ID":"1"},"Repository":"r","Kind":"Epic"}]}}`))
	if err != nil {
		t.Fatal(err)
	}
	p := result.(PreviewResult)
	if p.Complete || len(p.Blocked) != 1 {
		t.Fatalf("%+v", p)
	}
	if _, err = json.Marshal(p); err != nil {
		t.Fatal(err)
	}
	after, err := os.ReadFile(path)
	if err != nil || string(after) != string(before) {
		t.Fatal("preview changed roadmap", err)
	}
	if _, err = Preview(root, []byte(`{} {}`)); err == nil {
		t.Fatal("accepted trailing data")
	}
}

func TestGitHubRawPreview(t *testing.T) {
	root := t.TempDir()
	if _, err := roadmap.Open(root).Bootstrap(roadmap.Authority{Write: true}); err != nil {
		t.Fatal(err)
	}
	input := []byte(`{"scope":{"Provider":"github","Connection":"c","Repository":"owner/repo","Project":"owner/repo","ParentKinds":["Milestone"],"ChildKinds":["Issue"]},"github":{"complete":true,"milestones":[{"id":42,"number":2,"title":"Goal","extra":"provider"}],"issues":[{"id":42,"number":8,"title":"Work","milestone":{"id":42},"body":"provider"},{"id":50,"number":9,"title":"PR","pull_request":{"url":"https://example.invalid"}}]}}`)
	got, err := Preview(root, input)
	if err != nil {
		t.Fatal(err)
	}
	p := got.(PreviewResult)
	if len(p.Records) != 2 || p.Records[0].Ref.ID != "Milestone:42" || p.Records[1].Ref.ID != "Issue:42" || p.Records[1].ParentID != "Milestone:42" {
		t.Fatalf("%+v", p)
	}
	bad := [][]byte{[]byte(`{"scope":{"Provider":"github"},"github":{"complete":true,"issues":[],"milestones":[],"unknown":1}}`), []byte(`{"scope":{"Provider":"github"},"github":{"complete":true,"issues":[{"id":0,"number":1}],"milestones":[]}}`), []byte(`{"scope":{"Provider":"github"},"snapshot":{},"github":{"complete":true,"issues":[],"milestones":[]}}`)}
	for _, b := range bad {
		if _, err := Preview(root, b); err == nil {
			t.Fatalf("accepted %s", b)
		}
	}
}
