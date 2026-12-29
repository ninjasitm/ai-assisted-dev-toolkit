package tracker

import (
	"context"
	"encoding/json"
	"errors"
	"path/filepath"
	"testing"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/authority"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/roadmap"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
)

func TestLocalCallbacksAndInterruptedRetirement(t *testing.T) {
	root := t.TempDir()
	s, err := state.Open(filepath.Join(root, "state"), state.Options{})
	if err != nil {
		t.Fatal(err)
	}
	r := roadmap.Open(root)
	if _, err = r.Bootstrap(roadmap.Authority{Write: true}); err != nil {
		t.Fatal(err)
	}
	_, err = r.Mutate(roadmap.Authority{Write: true}, "", func(r *contract.Roadmap) error {
		r.Initiatives = append(r.Initiatives, contract.Initiative{ID: "I-1", Title: "Goal", Status: contract.StatusPlanned})
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	c := Callbacks{Repository: "repo", Roadmap: r, State: s}
	ctx := context.Background()
	p := contract.PendingReconciliation{SchemaVersion: contract.SchemaVersion, Feature: "F-1", Source: contract.SourceRef{Kind: contract.SourceDocument, Ref: "feature.md"}, RecordedAt: time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)}
	record := contract.ActionIntent{Kind: contract.ActionRoadmapWrite, Repository: "repo", Revision: "rev", Artifact: "F-1", Destination: "pending", Params: map[string]string{"operation": "record_pending", "feature": "F-1", "source_kind": "document", "source_ref": "feature.md", "source_digest": "", "recorded_at": p.RecordedAt.Format(time.RFC3339Nano)}}
	if v, err := c.Inspect(ctx, record); err != nil || v.Status != EffectNotApplied {
		t.Fatalf("inspect %#v %v", v, err)
	}
	if _, err := c.Apply(ctx, record); err != nil {
		t.Fatal(err)
	}
	if _, err := c.Apply(ctx, record); err != nil {
		t.Fatal(err)
	}
	rep, err := r.Inspect()
	if err != nil {
		t.Fatal(err)
	}
	f := contract.Feature{ID: "F-1", Path: "docs/features/one", Initiative: "I-1", TrackerRefs: []contract.TrackerRef{{Connection: "jira", ID: "42"}}}
	raw, _ := json.Marshal(f)
	resolve := contract.ActionIntent{Kind: contract.ActionRoadmapWrite, Repository: "repo", Revision: "rev", Artifact: "F-1", Destination: "docs/roadmap.json", Params: map[string]string{"operation": "resolve_pending", "expected_digest": rep.JSONDigest, "feature": string(raw)}}
	// Simulate a crash after the roadmap write and before pending retirement.
	_, err = r.MutateWith(roadmap.Authority{Write: true}, roadmap.MutateOptions{Expect: rep.JSONDigest}, func(r *contract.Roadmap) error { r.Features = append(r.Features, f); return nil })
	if err != nil {
		t.Fatal(err)
	}
	v, err := c.Inspect(ctx, resolve)
	if err != nil || v.Status != EffectPartial {
		t.Fatalf("partial %#v %v", v, err)
	}
	if _, err = s.GetPending("F-1"); err != nil {
		t.Fatal("inspect modified pending", err)
	}
	v, err = c.Apply(ctx, resolve)
	if err != nil || v.Status != EffectApplied {
		t.Fatalf("recover %#v %v", v, err)
	}
	if _, err = c.Apply(ctx, resolve); err != nil {
		t.Fatal(err)
	}
	if _, err = s.GetPending("F-1"); !errors.Is(err, state.ErrPendingResolved) {
		t.Fatalf("not retired %v", err)
	}
}

type parentFixture struct {
	value  string
	writes int
}

func (p *parentFixture) Parent(_ context.Context, _, _, _, _ string) (string, error) {
	return p.value, nil
}
func (p *parentFixture) CompareAndSetParentAuthorized(_ context.Context, id contract.ActionID, intent contract.ActionIntent, _ *authority.Restrictions) error {
	if id != intent.ID() {
		return ErrConflict
	}
	old, next := intent.Params["expected_parent"], intent.Params["parent"]
	if p.value != old {
		return ErrConflict
	}
	p.value = next
	p.writes++
	return nil
}
func TestParentCallbackCAS(t *testing.T) {
	p := &parentFixture{value: "old"}
	c := Callbacks{Repository: "repo", Scope: Scope{Provider: contract.ProviderJira, Connection: "c", Repository: "repo", Project: "P"}, Parent: p, Host: testHost{allow: true, revision: "rev"}}
	a := contract.ActionIntent{Kind: contract.ActionTrackerWrite, Repository: "repo", Revision: "rev", Artifact: "story", Destination: "c", Params: map[string]string{"operation": "set_parent", "project": "P", "workspace": "", "expected_parent": "old", "parent": "new"}}
	ctx := context.Background()
	if _, err := c.Apply(ctx, a); err != nil {
		t.Fatal(err)
	}
	if _, err := c.Apply(ctx, a); err != nil || p.writes != 1 {
		t.Fatalf("replay %d %v", p.writes, err)
	}
	p.value = "other"
	if _, err := c.Apply(ctx, a); !errors.Is(err, ErrConflict) {
		t.Fatal("conflict accepted", err)
	}
}

func TestOperationalResolutionAndStaleRoadmap(t *testing.T) {
	root := t.TempDir()
	s, err := state.Open(filepath.Join(root, "state"), state.Options{})
	if err != nil {
		t.Fatal(err)
	}
	r := roadmap.Open(root)
	if _, err = r.Bootstrap(roadmap.Authority{Write: true}); err != nil {
		t.Fatal(err)
	}
	_, _, err = s.RecordPending(contract.PendingReconciliation{Feature: "F-2", Source: contract.SourceRef{Kind: contract.SourceDocument, Ref: "source.md"}})
	if err != nil {
		t.Fatal(err)
	}
	rep, err := r.Inspect()
	if err != nil {
		t.Fatal(err)
	}
	f := contract.Feature{ID: "F-2", Path: "docs/feature", Classification: contract.ClassificationOperational}
	b, _ := json.Marshal(f)
	a := contract.ActionIntent{Kind: contract.ActionRoadmapWrite, Repository: "repo", Revision: "rev", Artifact: "F-2", Destination: "docs/roadmap.json", Params: map[string]string{"operation": "resolve_pending", "feature": string(b), "expected_digest": rep.JSONDigest}}
	c := Callbacks{Repository: "repo", Roadmap: r, State: s}
	if _, err = c.Apply(context.Background(), a); err != nil {
		t.Fatal(err)
	}
	res, err := s.GetPendingResolution("F-2")
	if err != nil || res.Classification != contract.ClassificationOperational {
		t.Fatalf("resolution %#v %v", res, err)
	}
	_, _, err = s.RecordPending(contract.PendingReconciliation{Feature: "F-3", Source: contract.SourceRef{Kind: contract.SourceDocument, Ref: "other.md"}})
	if err != nil {
		t.Fatal(err)
	}
	f.ID = "F-3"
	b, _ = json.Marshal(f)
	a.Artifact = "F-3"
	a.Params["feature"] = string(b)
	if _, err = c.Apply(context.Background(), a); !errors.Is(err, ErrConflict) {
		t.Fatalf("stale roadmap accepted %v", err)
	}
}

func TestLockedRoadmapCallbackBlocksCompetingWriter(t *testing.T) {
	root := t.TempDir()
	r := roadmap.Open(root)
	if _, err := r.Bootstrap(roadmap.Authority{Write: true}); err != nil {
		t.Fatal(err)
	}
	entered := make(chan struct{})
	release := make(chan struct{})
	done := make(chan error, 1)
	go func() {
		done <- r.WithLockedConsistent(roadmap.Authority{Write: true}, func(rep *roadmap.Report) error {
			if !rep.Consistent() {
				return errors.New("inconsistent")
			}
			close(entered)
			<-release
			return nil
		})
	}()
	<-entered
	_, err := r.Mutate(roadmap.Authority{Write: true}, "", func(*contract.Roadmap) error { return nil })
	if !errors.Is(err, roadmap.ErrLocked) {
		close(release)
		<-done
		t.Fatalf("writer was not blocked: %v", err)
	}
	close(release)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if _, err = r.Mutate(roadmap.Authority{Write: true}, "", func(*contract.Roadmap) error { return nil }); err != nil {
		t.Fatalf("lock not released: %v", err)
	}
	called := false
	if err = r.WithLockedConsistent(roadmap.Authority{}, func(*roadmap.Report) error { called = true; return nil }); !errors.Is(err, roadmap.ErrNotAuthorized) || called {
		t.Fatalf("unauthorized callback %v", err)
	}
}
