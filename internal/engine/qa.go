package engine

import (
	"strings"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
)

func (r gitRepo) qaProblem(featureDir string) string {
	problem := qaProblem(r.read, featureDir)
	if err := r.gitFailure(); err != nil {
		return err.Error()
	}
	return problem
}

// qaProblem says why the job's qa.md does not report passing QA, or "". Its
// first line is the builder's result, like a review report's verdict.
func qaProblem(read func(string) ([]byte, bool), featureDir string) string {
	name := featureDir + "/qa.md"
	data, ok := read(name)
	first, _, _ := strings.Cut(string(data), "\n")
	switch {
	case !ok:
		return named(name, "The job's qa.md") + " must exist with first line \"QA: PASS\"."
	case strings.TrimSpace(first) != "QA: PASS":
		return named(name, "The job's qa.md") + " does not start with \"QA: PASS\"; its first line is QA: PASS or QA: FAIL."
	}
	return ""
}

func (f *factoryRun) humanQARows(j state.Job) (out []string) {
	r, _, err := f.location(j)
	if err != nil {
		return nil
	}
	data, _ := r.read(text(j.Factory, "feature_dir") + "/qa.md")
	for _, line := range strings.Split(string(data), "\n") {
		cells := strings.Split(strings.TrimSpace(line), "|")
		if len(cells) >= 7 && strings.TrimSpace(cells[2]) == "human" {
			out = append(out, strings.TrimSpace(cells[1])+" — "+strings.TrimSpace(cells[3]))
		}
	}
	return out
}
