package engine

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/authority"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/roadmap"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/tracker"
)

// grantHost is a stand-in protected host: when allowed it grants exactly the
// requested intent, otherwise it refuses every intent.
type grantHost struct {
	mu      sync.Mutex
	allow   bool
	intents []contract.ActionKind
}

func (h *grantHost) Current(_ context.Context, a contract.ActionIntent) (authority.Facts, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.intents = append(h.intents, a.Kind)
	if !h.allow {
		return authority.Facts{}, errors.New("denied")
	}
	now := time.Now()
	sc := contract.GrantScope{Action: a.Kind, Repository: a.Repository, Revision: a.Revision, Artifact: a.Artifact, Destination: a.Destination, Environment: a.Environment}
	return authority.Facts{Now: now, HostProtections: true, Allowed: []contract.GrantScope{sc}, Grants: []authority.BoundGrant{{ActionID: a.ID(), Grant: contract.Grant{SchemaVersion: contract.SchemaVersion, ID: "g", Scope: sc, Issuer: "operator", IssuedAt: now.Add(-time.Hour), ExpiresAt: now.Add(time.Hour)}}}}, nil
}

func (h *grantHost) set(v bool) { h.mu.Lock(); defer h.mu.Unlock(); h.allow = v }

type fakeAdapter struct {
	mu      sync.Mutex
	calls   int
	offline bool
	records []tracker.Record
}

func (a *fakeAdapter) Discover(context.Context, tracker.Scope) (tracker.Snapshot, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.calls++
	if a.offline {
		return tracker.Snapshot{}, errors.New("offline")
	}
	return tracker.Snapshot{Complete: true, Records: a.records}, nil
}

func (a *fakeAdapter) count() int { a.mu.Lock(); defer a.mu.Unlock(); return a.calls }

var jiraScope = tracker.Scope{Provider: contract.ProviderJira, Repository: "repo", Connection: "c", Project: "P", ParentKinds: []string{"Epic"}, ChildKinds: []string{"Story"}}

func pendingSource(id string) contract.PendingReconciliation {
	return contract.PendingReconciliation{SchemaVersion: contract.SchemaVersion, Feature: contract.FeatureID(id), Source: contract.SourceRef{Kind: contract.SourceDocument, Ref: "docs/features/" + id + ".md"}, RecordedAt: time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)}
}

func trackerFixture(t *testing.T) (TrackerHost, *grantHost, *fakeAdapter) {
	t.Helper()
	base := t.TempDir()
	root := filepath.Join(base, "repo")
	if err := os.Mkdir(root, 0o700); err != nil {
		t.Fatal(err)
	}
	if _, err := roadmap.Open(root).Bootstrap(roadmap.Authority{Write: true}); err != nil {
		t.Fatal(err)
	}
	h := &grantHost{allow: true}
	a := &fakeAdapter{records: []tracker.Record{{Ref: contract.TrackerRef{Connection: "c", Project: "P", ID: "10"}, Repository: "repo", Kind: "Epic", Title: "Goal"}}}
	return TrackerHost{Root: root, State: filepath.Join(base, "state"), Scope: jiraScope, Revision: "rev", Host: h, Adapter: a, Sources: []contract.PendingReconciliation{pendingSource("F-1")}}, h, a
}

func tree(t *testing.T, dir string) map[string]string {
	t.Helper()
	out := map[string]string{}
	err := filepath.WalkDir(dir, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			if errors.Is(err, fs.ErrNotExist) && p == dir {
				return nil
			}
			return err
		}
		info, err := d.Info()
		if err != nil {
			return err
		}
		v := info.Mode().String()
		if !d.IsDir() {
			b, err := os.ReadFile(p)
			if err != nil {
				return err
			}
			v += string(b)
		}
		out[p] = v
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	return out
}

func sameTree(t *testing.T, before, after map[string]string) {
	t.Helper()
	if len(before) != len(after) {
		t.Fatalf("tree changed: %d -> %d entries", len(before), len(after))
	}
	for k, v := range before {
		if after[k] != v {
			t.Fatalf("tree changed at %s", k)
		}
	}
}

func encodeBounded(t *testing.T, o TrackerOutcome) string {
	t.Helper()
	b, err := json.Marshal(o)
	if err != nil || len(b) > maxOutput {
		t.Fatalf("unbounded outcome (%d bytes): %v", len(b), err)
	}
	return string(b)
}

func TestTrackerCLIRefusesWithoutProtectedHost(t *testing.T) {
	root := t.TempDir()
	var buf bytes.Buffer
	if got := Run(context.Background(), []string{"tracker", "sync"}, strings.NewReader(`{"grant":"x"}`), &buf); got != contract.ExitRefused || !strings.Contains(buf.String(), "protected host required") {
		t.Fatalf("exit %d: %s", got, buf.String())
	}
	for _, flags := range [][]string{{"--root", root}, {"--grant", "g"}, {"--state", filepath.Join(root, "s")}, {"--scope", "{}"}, {"--write"}} {
		buf.Reset()
		got := Run(context.Background(), append([]string{"tracker", "sync"}, flags...), strings.NewReader(""), &buf)
		if got != contract.ExitFailure || !strings.Contains(buf.String(), "usage") {
			t.Fatalf("%v accepted: exit %d %s", flags, got, buf.String())
		}
	}
	// The snapshot-only preview cannot be given authority either.
	cli(t, root, "tracker preview", `{}`, contract.ExitFailure, "--grant", "g")
	if entries, err := os.ReadDir(root); err != nil || len(entries) != 0 {
		t.Fatalf("CLI wrote %v: %v", entries, err)
	}
}

func TestTrackerStateOutsideProjectBeforeCreation(t *testing.T) {
	h, _, _ := trackerFixture(t)
	link := filepath.Join(t.TempDir(), "linked")
	if err := os.Symlink(h.Root, link); err != nil {
		t.Skipf("directory links unavailable: %v", err)
	}
	h.State = filepath.Join(link, "missing", "state")
	if _, code := h.Sync(context.Background()); code != contract.ExitFailure {
		t.Fatalf("unexpected exit %d", code)
	}
	if _, err := os.Stat(filepath.Join(h.Root, "missing")); !os.IsNotExist(err) {
		t.Fatal("project modified before state location check")
	}
}

func TestTrackerHostRejectsUntrustedConfiguration(t *testing.T) {
	base, _, _ := trackerFixture(t)
	cases := map[string]func(*TrackerHost){
		"relative root":   func(h *TrackerHost) { h.Root = "repo" },
		"relative state":  func(h *TrackerHost) { h.State = "state" },
		"state in repo":   func(h *TrackerHost) { h.State = filepath.Join(h.Root, ".nitm") },
		"state is repo":   func(h *TrackerHost) { h.State = h.Root },
		"no host":         func(h *TrackerHost) { h.Host = nil },
		"no revision":     func(h *TrackerHost) { h.Revision = "" },
		"no repository":   func(h *TrackerHost) { h.Scope.Repository = "" },
		"invalid sources": func(h *TrackerHost) { h.Sources = []contract.PendingReconciliation{{Feature: "bad"}} },
	}
	for name, mutate := range cases {
		h := base
		mutate(&h)
		for _, run := range []func(context.Context) (TrackerOutcome, contract.ExitCode){h.Sync, h.BootstrapPreview} {
			o, code := run(context.Background())
			if code != contract.ExitFailure || o.Outcome != contract.OutcomeFailure {
				t.Fatalf("%s: %d %+v", name, code, o)
			}
		}
		if _, err := os.Stat(filepath.Join(base.Root, ".nitm")); !os.IsNotExist(err) {
			t.Fatalf("%s created state in repository", name)
		}
	}
	if _, err := os.Stat(base.State); !os.IsNotExist(err) {
		t.Fatal("rejected configuration created state")
	}
}

func TestBootstrapPreviewIsReadOnly(t *testing.T) {
	h, gh, a := trackerFixture(t)
	before := tree(t, filepath.Dir(h.Root))
	o, code := h.BootstrapPreview(context.Background())
	if code != contract.ExitOK || a.count() != 1 || len(o.Preview.Unmatched) != 1 || len(o.Unrecorded) != 1 || len(o.Pending) != 0 {
		t.Fatalf("%d %+v", code, o)
	}
	encodeBounded(t, o)
	sameTree(t, before, tree(t, filepath.Dir(h.Root)))
	for _, k := range gh.intents {
		if k != contract.ActionKind("tracker_read") {
			t.Fatalf("preview requested %s", k)
		}
	}

	// With an existing store, preview reports durable entries and still
	// writes nothing, including after a store holds pending work.
	if _, code = h.Sync(context.Background()); code != contract.ExitOK {
		t.Fatalf("sync %d", code)
	}
	before = tree(t, filepath.Dir(h.Root))
	h.Sources = append(h.Sources, pendingSource("F-2"))
	o, code = h.BootstrapPreview(context.Background())
	if code != contract.ExitOK || len(o.Pending) != 1 || len(o.Unrecorded) != 1 || o.Unrecorded[0].Feature != "F-2" {
		t.Fatalf("%d %+v", code, o)
	}
	sameTree(t, before, tree(t, filepath.Dir(h.Root)))
}

func TestBootstrapPreviewRequiresAuthorization(t *testing.T) {
	h, gh, a := trackerFixture(t)
	gh.set(false)
	before := tree(t, filepath.Dir(h.Root))
	o, code := h.BootstrapPreview(context.Background())
	if code != contract.ExitRefused || a.count() != 0 || len(o.Preview.Records) != 0 {
		t.Fatalf("%d %+v", code, o)
	}
	sameTree(t, before, tree(t, filepath.Dir(h.Root)))
}

func TestExplicitSyncAuthorizationReplayAndOffline(t *testing.T) {
	h, gh, a := trackerFixture(t)
	ctx := context.Background()
	gh.set(false)
	o, code := h.Sync(ctx)
	if code != contract.ExitRefused || len(o.Unrecorded) != 1 || len(o.Pending) != 0 || a.count() != 0 {
		t.Fatalf("denied %d %+v", code, o)
	}
	gh.set(true)
	for i := 0; i < 2; i++ { // recovery after denial, then idempotent replay
		o, code = h.Sync(ctx)
		if code != contract.ExitOK || len(o.Pending) != 1 || len(o.Unrecorded) != 0 {
			t.Fatalf("run %d: %d %+v", i, code, o)
		}
	}
	a.mu.Lock()
	a.offline = true
	a.mu.Unlock()
	called := false
	h.Lookup = func(contract.PendingReconciliation) tracker.Candidate { called = true; return tracker.Candidate{} }
	o, code = h.Sync(ctx)
	if code != contract.ExitWaiting || called || len(o.Pending) != 1 || len(o.Problems) == 0 {
		t.Fatalf("offline %d %+v", code, o)
	}
	encodeBounded(t, o)
}

func TestExplicitSyncResolvesAndRecoversInterruptedWrite(t *testing.T) {
	h, _, _ := trackerFixture(t)
	h.Scope = tracker.Scope{Provider: contract.ProviderNone, Repository: "repo"}
	h.Adapter = nil
	ctx := context.Background()
	gh := h.Host.(*grantHost)
	gh.set(false)
	if o, code := h.Sync(ctx); code != contract.ExitRefused || len(o.Unrecorded) != 1 || len(o.Pending) != 0 {
		t.Fatalf("local write refusal %d %+v", code, o)
	}
	gh.set(true)
	if _, code := h.Sync(ctx); code != contract.ExitOK {
		t.Fatalf("record %d", code)
	}
	rm := roadmap.Open(h.Root)
	if _, err := rm.Mutate(roadmap.Authority{Write: true}, "", func(r *contract.Roadmap) error {
		r.Initiatives = append(r.Initiatives, contract.Initiative{ID: "I-1", Title: "Goal", Status: contract.StatusPlanned})
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	rep, err := rm.Inspect()
	if err != nil {
		t.Fatal(err)
	}
	// Simulate a crash after the journaled roadmap write but before the
	// pending entry was retired.
	f := contract.Feature{ID: "F-1", Path: "docs/features/one", Initiative: "I-1"}
	b, _ := json.Marshal(f)
	in := contract.ActionIntent{Kind: contract.ActionRoadmapWrite, Repository: "repo", Revision: "rev", Artifact: "F-1", Destination: "docs/roadmap.json", Params: map[string]string{"operation": "resolve_pending", "expected_digest": rep.JSONDigest, "feature": string(b)}}
	st, err := state.Open(h.State, state.Options{})
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err = st.RecordIntent(in); err != nil {
		t.Fatal(err)
	}
	if _, err = st.BeginAttempt(in.ID()); err != nil {
		t.Fatal(err)
	}
	if _, err = rm.MutateWith(roadmap.Authority{Write: true}, roadmap.MutateOptions{Expect: rep.JSONDigest}, func(r *contract.Roadmap) error { r.Features = append(r.Features, f); return nil }); err != nil {
		t.Fatal(err)
	}
	h.Lookup = func(p contract.PendingReconciliation) tracker.Candidate {
		return tracker.Candidate{Feature: f, ExpectedDigest: rep.JSONDigest}
	}
	for i := 0; i < 2; i++ {
		o, code := h.Sync(ctx)
		if code != contract.ExitOK || len(o.Pending) != 0 || len(o.Problems) != 0 {
			t.Fatalf("run %d: %d %+v", i, code, o)
		}
	}
	if _, err = st.GetPending("F-1"); !errors.Is(err, state.ErrPendingResolved) {
		t.Fatalf("not retired: %v", err)
	}
	after, err := rm.Inspect()
	if err != nil || len(after.Roadmap.Features) != 1 {
		t.Fatalf("features %v %v", after, err)
	}
}

func TestTrackerOutcomeIsBounded(t *testing.T) {
	h, _, a := trackerFixture(t)
	a.records = nil
	for i := 0; i < 500; i++ {
		id := strconv.Itoa(i + 1)
		a.records = append(a.records, tracker.Record{Ref: contract.TrackerRef{Connection: "c", Project: "P", ID: id}, Repository: "repo", Kind: "Epic", Title: strings.Repeat("é", 4096)})
	}
	o, _ := h.BootstrapPreview(context.Background())
	got := encodeBounded(t, o)
	if o.Truncated != 2*(500-maxTrackerItems) || len(o.Preview.Records) != maxTrackerItems || strings.Contains(got, strings.Repeat("é", maxTrackerText)) {
		t.Fatalf("list caps not applied: truncated %d records %d", o.Truncated, len(o.Preview.Records))
	}
	// Oversized provider identities trip the last-resort cap.
	for i := range a.records {
		a.records[i].Ref.ID = strconv.Itoa(i+1) + strings.Repeat("x", 4096)
	}
	o, _ = h.BootstrapPreview(context.Background())
	encodeBounded(t, o)
	if len(o.Preview.Records) != 0 || o.Truncated == 0 {
		t.Fatalf("fallback not applied: %d", o.Truncated)
	}
}

func TestLocalTrackerSyncReportOnly(t *testing.T) {
	h, _, _ := trackerFixture(t)
	src := pendingSource("F-1")
	payload := func(complete, offline, duplicate bool) []byte {
		records := []tracker.Record{{Ref: contract.TrackerRef{Connection: "c", Project: "P", ID: "10"}, Repository: "repo", Kind: "Epic"}}
		if duplicate {
			records = append(records, records[0])
		}
		b, err := json.Marshal(localTrackerInput{SchemaVersion: 1, Scope: jiraScope, Snapshot: &tracker.Snapshot{Complete: complete, Offline: offline, Records: records}, Sources: []contract.PendingReconciliation{src}})
		if err != nil {
			t.Fatal(err)
		}
		return b
	}
	before := tree(t, h.Root)
	run := func(input []byte) (contract.ExitCode, TrackerOutcome) {
		var out bytes.Buffer
		code := Run(context.Background(), []string{"tracker", "sync", "--local", "--root", h.Root, "--state", h.State}, bytes.NewReader(input), &out)
		var result TrackerOutcome
		if err := json.Unmarshal(out.Bytes(), &result); err != nil {
			t.Fatal(err)
		}
		return code, result
	}
	if runtime.GOOS == "windows" {
		if code, _ := run(payload(true, false, false)); code != contract.ExitRefused {
			t.Fatalf("local tracker sync did not refuse unverified Windows state: %d", code)
		}
		if _, err := os.Lstat(h.State); !errors.Is(err, fs.ErrNotExist) {
			t.Fatalf("refused sync touched state: %v", err)
		}
		sameTree(t, before, tree(t, h.Root))
		return
	}
	for i := 0; i < 2; i++ {
		code, r := run(payload(true, false, false))
		if code != contract.ExitOK || len(r.Pending) != 1 || len(r.Unrecorded) != 0 {
			t.Fatalf("%d %+v", code, r)
		}
	}
	if code, _ := run(payload(false, true, false)); code != contract.ExitWaiting {
		t.Fatalf("offline: %d", code)
	}
	if code, _ := run(payload(true, false, true)); code != contract.ExitDecisionRequired {
		t.Fatalf("conflict: %d", code)
	}
	sameTree(t, before, tree(t, h.Root))
	if code, _ := run([]byte(`{"schemaVersion":1,"unknown":true}`)); code != contract.ExitFailure {
		t.Fatalf("unknown: %d", code)
	}
	if code, _ := run(append(payload(true, false, false), []byte(` {}`)...)); code != contract.ExitFailure {
		t.Fatalf("trailing: %d", code)
	}
	var out bytes.Buffer
	if code := Run(context.Background(), []string{"tracker", "sync"}, bytes.NewReader(nil), &out); code != contract.ExitRefused {
		t.Fatalf("unqualified: %d", code)
	}
	out.Reset()
	if code := Run(context.Background(), []string{"tracker", "sync", "--local", "--root", h.Root, "--state", filepath.Join(h.Root, "private")}, bytes.NewReader(payload(true, false, false)), &out); code != contract.ExitFailure {
		t.Fatalf("inside root: %d", code)
	}
}

func TestLocalTrackerSourceConflictNeverClaimedSaved(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("local tracker writes require private state ACL verification on Windows")
	}
	h, _, _ := trackerFixture(t)
	s, err := state.Open(h.State, state.Options{})
	if err != nil {
		t.Fatal(err)
	}
	p := pendingSource("F-1")
	if _, _, err = s.RecordPending(p); err != nil {
		t.Fatal(err)
	}
	p.Source.Ref = "docs/features/different.md"
	b, _ := json.Marshal(localTrackerInput{SchemaVersion: 1, Scope: jiraScope, Snapshot: &tracker.Snapshot{Complete: true}, Sources: []contract.PendingReconciliation{p}})
	var out bytes.Buffer
	code := Run(context.Background(), []string{"tracker", "sync", "--local", "--root", h.Root, "--state", h.State}, bytes.NewReader(b), &out)
	var r TrackerOutcome
	if err = json.Unmarshal(out.Bytes(), &r); err != nil {
		t.Fatal(err)
	}
	if code != contract.ExitWaiting || len(r.Unrecorded) != 1 || len(r.Pending) != 1 || r.Pending[0].Source == p.Source {
		t.Fatalf("%d %+v", code, r)
	}
}

func TestLocalSyncReusesOnlyVerifiedRoadmapDisposition(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("local tracker writes require private state ACL verification on Windows")
	}
	for _, tc := range []struct {
		name                                             string
		operational, pending, offline, conflict, missing bool
		wantPending                                      int
	}{
		{name: "initiative"}, {name: "operational", operational: true},
		{name: "existing pending retained", pending: true, wantPending: 1},
		{name: "offline remains pending", offline: true, wantPending: 1},
		{name: "external reassignment remains pending", conflict: true, wantPending: 1},
		{name: "missing tracker record remains pending", missing: true, wantPending: 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h, _, _ := trackerFixture(t)
			epic := contract.TrackerRef{Connection: "c", Project: "P", ID: "10"}
			other := contract.TrackerRef{Connection: "c", Project: "P", ID: "11"}
			story := contract.TrackerRef{Connection: "c", Project: "P", ID: "20"}
			_, err := roadmap.Open(h.Root).Mutate(roadmap.Authority{Write: true}, "", func(r *contract.Roadmap) error {
				r.Initiatives = append(r.Initiatives, contract.Initiative{ID: "I-1", Title: "Goal", Status: contract.StatusPlanned, TrackerRefs: []contract.TrackerRef{epic}}, contract.Initiative{ID: "I-2", Title: "Other", Status: contract.StatusPlanned, TrackerRefs: []contract.TrackerRef{other}})
				f := contract.Feature{ID: "F-1", Path: "docs/features/one", Initiative: "I-1", TrackerRefs: []contract.TrackerRef{story}}
				if tc.operational {
					f.Initiative = ""
					f.Classification = contract.ClassificationOperational
					f.TrackerRefs = nil
				}
				r.Features = append(r.Features, f)
				return nil
			})
			if err != nil {
				t.Fatal(err)
			}
			src := pendingSource("F-1")
			if tc.pending {
				st, e := state.Open(h.State, state.Options{})
				if e != nil {
					t.Fatal(e)
				}
				if _, _, e = st.RecordPending(src); e != nil {
					t.Fatal(e)
				}
			}
			parent := "10"
			if tc.conflict {
				parent = "11"
			}
			records := []tracker.Record{{Ref: epic, Repository: "repo", Kind: "Epic"}, {Ref: other, Repository: "repo", Kind: "Epic"}}
			if !tc.missing {
				records = append(records, tracker.Record{Ref: story, Repository: "repo", Kind: "Story", ParentID: parent})
			}
			snapshot := &tracker.Snapshot{Complete: !tc.offline, Offline: tc.offline, Records: records}
			b, _ := json.Marshal(localTrackerInput{SchemaVersion: 1, Scope: jiraScope, Snapshot: snapshot, Sources: []contract.PendingReconciliation{src}})
			before := tree(t, h.Root)
			for i := 0; i < 2; i++ {
				var out bytes.Buffer
				Run(context.Background(), []string{"tracker", "sync", "--local", "--root", h.Root, "--state", h.State}, bytes.NewReader(b), &out)
				var result TrackerOutcome
				if e := json.Unmarshal(out.Bytes(), &result); e != nil {
					t.Fatal(e)
				}
				if len(result.Pending) != tc.wantPending || len(result.Unrecorded) != 0 {
					t.Fatalf("iteration %d: %+v", i, result)
				}
			}
			sameTree(t, before, tree(t, h.Root))
		})
	}
}
