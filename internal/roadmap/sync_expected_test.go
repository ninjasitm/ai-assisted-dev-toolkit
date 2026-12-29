package roadmap

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestSyncExpectedChecksApprovedPairUnderLock(t *testing.T) {
	r := newRepo(t)
	if _, err := r.Bootstrap(Authority{Write: true}); err != nil {
		t.Fatal(err)
	}
	jp, mp := filepath.Join(r.Root, "docs", "roadmap.json"), filepath.Join(r.Root, "docs", "roadmap.md")
	edit := func(doc string) {
		if err := os.WriteFile(jp, []byte(doc), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	edit(`{"schemaVersion":1,"initiatives":[{"id":"I-1","title":"A","status":"planned"}]}`)
	approved, _ := r.Inspect()
	if approved.Status != StatusStale {
		t.Fatal(approved.Status)
	}
	before, _ := os.ReadFile(mp)

	if _, err := r.SyncExpected(Authority{}, approved.JSONDigest, approved.MarkdownDigest); !errors.Is(err, ErrNotAuthorized) {
		t.Fatalf("unauthorized: %v", err)
	}
	if _, err := r.SyncExpected(Authority{Write: true}, "", approved.MarkdownDigest); !errors.Is(err, ErrInvalid) {
		t.Fatalf("no digest: %v", err)
	}
	// JSON changed after approval: refused, nothing written.
	edit(`{"schemaVersion":1,"initiatives":[{"id":"I-1","title":"B","status":"planned"}]}`)
	if _, err := r.SyncExpected(Authority{Write: true}, approved.JSONDigest, approved.MarkdownDigest); !errors.Is(err, ErrStale) {
		t.Fatalf("drifted JSON: %v", err)
	}
	if got, _ := os.ReadFile(mp); !bytes.Equal(got, before) {
		t.Fatal("wrote after drift")
	}
	// Markdown changed after approval: refused too.
	cur, _ := r.Inspect()
	if _, err := r.SyncExpected(Authority{Write: true}, cur.JSONDigest, "sha256:"+string(bytes.Repeat([]byte("0"), 64))); !errors.Is(err, ErrStale) {
		t.Fatalf("drifted Markdown: %v", err)
	}
	res, err := r.SyncExpected(Authority{Write: true}, cur.JSONDigest, cur.MarkdownDigest)
	if err != nil || !res.Report.Consistent() || res.Report.JSONDigest != cur.JSONDigest {
		t.Fatalf("%v %+v", err, res)
	}
	// Rendered identity names exactly the approved JSON.
	md, _ := os.ReadFile(mp)
	if !bytes.Contains(md, []byte(cur.JSONDigest)) {
		t.Fatal("Markdown identity drifted from its source")
	}
	// Consistent: no-op. Hand-edited Markdown: conflict, preserved.
	ok, _ := r.Inspect()
	if res, err := r.SyncExpected(Authority{Write: true}, ok.JSONDigest, ok.MarkdownDigest); err != nil || len(res.Wrote) != 0 {
		t.Fatalf("%v %+v", err, res)
	}
	hand := append(md, []byte("hand\n")...)
	os.WriteFile(mp, hand, 0o600)
	h, _ := r.Inspect()
	if _, err := r.SyncExpected(Authority{Write: true}, h.JSONDigest, h.MarkdownDigest); !errors.Is(err, ErrConflict) {
		t.Fatalf("conflict: %v", err)
	}
	if got, _ := os.ReadFile(mp); !bytes.Equal(got, hand) {
		t.Fatal("conflicting Markdown overwritten")
	}
	// Never creates JSON.
	r2 := newRepo(t)
	if _, err := r2.SyncExpected(Authority{Write: true}, "sha256:"+string(bytes.Repeat([]byte("1"), 64)), ""); !errors.Is(err, ErrStale) {
		t.Fatalf("absent pair: %v", err)
	}
	if _, err := os.Stat(filepath.Join(r2.Root, "docs", "roadmap.json")); err == nil {
		t.Fatal("created JSON")
	}
}
