package engine

import (
	"encoding/json"
	"fmt"
	"strconv"
	"strings"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
)

const practiceReviewBindings = "practiceReviewBindings"

func practiceReviewRecords(j state.Job) map[string]string {
	var records map[string]string
	if json.Unmarshal(j.Factory[practiceReviewBindings], &records) != nil || records == nil {
		return map[string]string{}
	}
	return records
}

func (f *factoryRun) practiceReviewDigest(j state.Job, round, lens, verdict string) string {
	n, _ := strconv.Atoi(round)
	ref := fmt.Sprintf("factory/jobs/%s/round-%d/review-%s.md", j.ID, n, lens)
	data, ok := readArtifact(f.repo.Main, ref)
	first, _, _ := strings.Cut(string(data), "\n")
	if !ok || strings.TrimSpace(first) != "VERDICT: "+verdict {
		return ""
	}
	return contract.Digest(data)
}

// Capture each verdict in the same private CAS as the verdict update.
// Within the job, each report's bytes belong to its first commit forever.
func (f *factoryRun) bindPracticeReviews(j *state.Job) {
	if f.req.Op != "update" || f.req.Set["reviews"] == nil || !isPractice(f.repo) {
		return
	}
	sha := text(j.Factory, "reviewedSha")
	if head, err := f.repo.head(); err != nil || head != sha {
		return
	}
	round, lenses, verdicts := reviews(j.Factory)
	records := practiceReviewRecords(*j)
	for _, lens := range lenses {
		verdict := verdicts[lens]
		if verdict != "PASS" && verdict != "CHANGES" {
			continue
		}
		digest := f.practiceReviewDigest(*j, round, lens, verdict)
		if digest != "" && records[digest] == "" {
			records[digest] = sha
		}
	}
	if len(records) > 0 {
		if data, err := json.Marshal(records); err == nil && len(data) < 64<<10 {
			j.Factory[practiceReviewBindings] = data
		}
	}
}

func (f *factoryRun) practiceReviewStatus(j state.Job) string {
	round, lenses, verdicts := reviews(j.Factory)
	records := practiceReviewRecords(j)
	sha, status := text(j.Factory, "reviewedSha"), "recorded"
	for _, lens := range lenses {
		digest := f.practiceReviewDigest(j, round, lens, verdicts[lens])
		switch commit := records[digest]; {
		case commit == "":
			if status == "recorded" {
				status = "unseen"
			}
		case commit != sha:
			status = "reused"
		}
	}
	return status
}
