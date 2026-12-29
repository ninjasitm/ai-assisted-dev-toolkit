package engine

import (
	"path/filepath"
	"strconv"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
)

// gates records the user's confirmations a job needs before stage, the way the
// skill does, and leaves the job at stage.
func (r *frig) gates(stage string) {
	r.t.Helper()
	if stageRank[stage] >= 1 && specRequired(r.job()) {
		r.set(map[string]any{"stage": "awaiting-spec"})
		r.approve("gate-spec-"+r.job().Revision, "spec_confirmation")
	}
	if stageRank[stage] >= 2 {
		r.set(map[string]any{"stage": "awaiting-plan"})
		r.approve("gate-plan-"+r.job().Revision, "plan_confirmation")
		r.approach("PASS", 1)
	}
	if r.job().State != stage {
		r.set(map[string]any{"stage": stage})
	}
}

// inPlace takes a job without a worktree to its final review at head.
func (r *frig) inPlace(head string) contract.EvidenceRef {
	r.t.Helper()
	r.create("build")
	write(r.t, filepath.Join(r.main, "report.txt"), "ok\n")
	ev := contract.NewEvidenceRef(contract.EvidenceTest, "report.txt", contract.Digest([]byte("ok\n")), head)
	r.reviewFiles("code")
	r.set(map[string]any{"stage": "awaiting-human", "reviewedSha": head, "round": 1,
		"lenses": []string{"code"}, "reviews": map[string]any{"code": "PASS"}})
	return ev
}

// reviewFiles saves the round 1 report of each lens.
// reported writes the reports a round's recorded verdicts need.
func (r *frig) reported(round int, verdicts map[string]string) {
	r.t.Helper()
	for lens, verdict := range verdicts {
		write(r.t, filepath.Join(r.main, "factory/jobs", fjob, "round-"+strconv.Itoa(round), "review-"+lens+".md"), "VERDICT: "+verdict+"\n")
	}
}

func (r *frig) reviewFiles(lenses ...string) {
	r.t.Helper()
	for _, lens := range lenses {
		write(r.t, filepath.Join(r.main, "factory/jobs", fjob, "round-1", "review-"+lens+".md"), "VERDICT: PASS\n")
	}
}
