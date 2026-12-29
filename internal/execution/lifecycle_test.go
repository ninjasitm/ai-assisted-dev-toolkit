package execution

import (
	"errors"
	"path/filepath"
	"testing"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
)

func TestSyncRequestedAndObservedResync(t *testing.T) {
	r := newRig(t)
	lc := &Lifecycle{Store: r.store, Repository: "github.com/o/r", RepoRoot: r.dir}
	job, err := r.store.CreateJob(state.Job{ID: "j1", State: "complete", Route: contract.RouteSuppliedTask})
	if err != nil {
		t.Fatal(err)
	}
	pr, deploy := intent(contract.ActionCreatePR, "j1"), intent(contract.ActionDeploy, "j1")
	r.host.grant(pr)
	r.host.grant(deploy)
	run(t, r, pr)

	// The deploy was never journaled: the request stays pending.
	if job, err = lc.SyncRequested("j1", job.Revision, pr.ID(), deploy.ID()); err != nil || job.Publication != contract.PublicationPending {
		t.Fatalf("%v %+v", err, job)
	}
	again, err := lc.SyncRequested("j1", job.Revision, pr.ID(), deploy.ID())
	if err != nil || again.Revision != job.Revision {
		t.Fatal("replayed SyncRequested must be a no-op")
	}
	if j, err := lc.ResyncPublication("j1", job.Revision); err != nil || j.Revision != job.Revision {
		t.Fatalf("resync without new results changed the job: %v", err)
	}

	// A later observed success settles the recorded request: no effect, no retry.
	run(t, r, deploy)
	if job, err = lc.ResyncPublication("j1", job.Revision); err != nil || job.Publication != contract.PublicationPublished {
		t.Fatalf("%v %+v", err, job)
	}
	if applies, effects := r.prov.counts(); applies != 2 || effects != 2 {
		t.Fatalf("resync performed an effect: %d %d", applies, effects)
	}
	if _, err := lc.ResyncPublication("j1", "stale"); err == nil {
		t.Fatal("stale revision accepted")
	}
	if _, err := lc.SyncRequested("j1", job.Revision, intent(contract.ActionDeploy, "j2").ID(), "act_x,y"); !errors.Is(err, ErrForeignAction) {
		t.Fatalf("malformed id accepted: %v", err)
	}
	foreign := intent(contract.ActionMerge, "j2")
	r.host.grant(foreign)
	run(t, r, foreign)
	if _, err := lc.SyncRequested("j1", job.Revision, foreign.ID()); !errors.Is(err, ErrForeignAction) {
		t.Fatalf("foreign action accepted: %v", err)
	}
}

func TestHandoffCarriesApplicableApprovalsNotAcceptance(t *testing.T) {
	r := newRig(t)
	lc := &Lifecycle{Store: r.store, Repository: "github.com/o/r", RepoRoot: r.dir}
	if _, err := r.store.CreateJob(state.Job{ID: "j1", State: "spec", Route: contract.RouteOther}); err != nil {
		t.Fatal(err)
	}
	verdict := contract.Approval{Kind: contract.ApprovalIndependentVerdict, Gate: contract.GateSpecFit, Verdict: contract.VerdictPass,
		Subject: "spec", SubjectRevision: "s1", Producer: "builder", Actor: "reviewer", RecordedAt: time.Now(),
		Evidence: []contract.EvidenceRef{contract.NewEvidenceRef(contract.EvidenceReview, "review", "", "s1")}}
	forged := contract.Approval{Kind: contract.ApprovalAcceptance, Subject: "job:j1", SubjectRevision: "x", Actor: "op", RecordedAt: time.Now()}
	view, err := lc.Handoff("j1", HandoffInput{Requests: []contract.SourceRef{{Kind: contract.SourceTask, Ref: "t.md"}},
		Questions: []string{"confirm_spec: confirm_spec"}, Decisions: []string{"gate A PASS"}, Approvals: []contract.Approval{verdict, forged}})
	if err != nil {
		t.Fatal(err)
	}
	h := view.Handoff
	if len(h.Approvals) != 1 || h.Approvals[0].Kind != contract.ApprovalIndependentVerdict || h.Acceptance != contract.AcceptanceUnaccepted ||
		len(h.Questions) != 1 || len(h.Decisions) != 1 {
		t.Fatalf("%+v", h)
	}
}

func TestUpgradeProofPreservesOnlyCurrentAcceptance(t *testing.T) {
	r := newRig(t)
	repo := filepath.Join(r.dir, "repo")
	lc := &Lifecycle{Store: r.store, Repository: "github.com/o/r", RepoRoot: repo}
	const key = "continuation.verification"
	tst := writeEvidence(t, repo, "reports/t.txt", "ok", "c1")
	ver := contract.NewEvidenceRef(contract.EvidenceVerification, tst.Ref, tst.Digest, "c1")
	job, err := r.store.CreateJob(state.Job{ID: "j1", State: "complete", Route: contract.RouteSuppliedTask,
		Attributes: map[string]string{key: tst.ID}})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := lc.UpgradeProof("j1", job.Revision, key, ver); !errors.Is(err, ErrNotComplete) {
		t.Fatalf("incomplete: %v", err)
	}
	if job, err = lc.MarkComplete("j1", job.Revision, tst); err != nil {
		t.Fatal(err)
	}
	ap := acceptance("j1", job.Revision, r.clk.now())
	if job, err = lc.Accept("j1", ap); err != nil {
		t.Fatal(err)
	}

	// Refusals: lifecycle-owned key, forged digest, other revision, non-verification.
	forged := ver
	forged.Digest = contract.Digest([]byte("forged"))
	forged.ID = forged.DerivedID()
	other := writeEvidence(t, repo, "reports/t2.txt", "ok2", "c2")
	otherVer := contract.NewEvidenceRef(contract.EvidenceVerification, other.Ref, other.Digest, "c2")
	for name, tc := range map[string]struct {
		key  string
		ev   contract.EvidenceRef
		want error
	}{
		"owned key": {"execution.acceptance.work", ver, ErrEvidence},
		"forged":    {key, forged, ErrEvidence},
		"weaker":    {key, tst, ErrEvidence},
		"revision":  {key, otherVer, ErrProof},
	} {
		if _, err := lc.UpgradeProof("j1", job.Revision, tc.key, tc.ev); !errors.Is(err, tc.want) {
			t.Fatalf("%s: %v", name, err)
		}
	}

	up, err := lc.UpgradeProof("j1", job.Revision, key, ver)
	if err != nil || up.Attributes[key] != ver.ID || !up.HasEvidence(tst.ID) || up.Attributes[attrAccProof] != tst.ID {
		t.Fatalf("%v %+v", err, up)
	}
	view, err := lc.Handoff("j1", HandoffInput{Requests: []contract.SourceRef{{Kind: contract.SourceTask, Ref: "t.md"}}})
	if err != nil || view.AcceptanceStale || view.Handoff.Acceptance != contract.AcceptanceAccepted || view.Handoff.Job.Revision != ap.SubjectRevision {
		t.Fatalf("%v %+v", err, view)
	}
	if again, err := lc.Accept("j1", ap); err != nil || again.Revision != up.Revision {
		t.Fatalf("acceptance replay after upgrade: %v", err)
	}
	if again, err := lc.UpgradeProof("j1", up.Revision, key, ver); err != nil || again.Revision != up.Revision {
		t.Fatal("replayed upgrade must be a no-op")
	}

	// A stale acceptance (work altered after acceptance) is never revived.
	r2 := newRig(t)
	repo2 := filepath.Join(r2.dir, "repo")
	lc2 := &Lifecycle{Store: r2.store, Repository: "github.com/o/r", RepoRoot: repo2}
	tst2 := writeEvidence(t, repo2, "reports/t.txt", "ok", "c1")
	ver2 := contract.NewEvidenceRef(contract.EvidenceVerification, tst2.Ref, tst2.Digest, "c1")
	j2, _ := r2.store.CreateJob(state.Job{ID: "j1", State: "complete", Route: contract.RouteSuppliedTask, Attributes: map[string]string{key: tst2.ID}})
	j2, _ = lc2.MarkComplete("j1", j2.Revision, tst2)
	if j2, err = lc2.Accept("j1", acceptance("j1", j2.Revision, r2.clk.now())); err != nil {
		t.Fatal(err)
	}
	if j2, err = r2.store.UpdateJob("j1", j2.Revision, func(j *state.Job) error { j.State = "repairing"; return nil }); err != nil {
		t.Fatal(err)
	}
	if j2, err = lc2.UpgradeProof("j1", j2.Revision, key, ver2); err != nil {
		t.Fatal(err)
	}
	if v, _ := lc2.Handoff("j1", HandoffInput{Requests: []contract.SourceRef{{Kind: contract.SourceTask, Ref: "t.md"}}}); !v.AcceptanceStale ||
		j2.Attributes[attrAccProof] != "" {
		t.Fatalf("stale acceptance revived: %+v", v)
	}
}
