package engine

// A recorded verdict counts only while the report file says the same on its
// first line, in the form the role files require.

import (
	"fmt"
	"slices"
	"strconv"
	"strings"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
)

func (f *factoryRun) firstLine(name string) (string, bool) {
	data, ok := readArtifact(f.repo.Main, name)
	first, _, _ := strings.Cut(string(data), "\n")
	return strings.TrimSpace(first), ok
}

// reviewMismatch names the first review report that does not say what the
// record says for its lens, or "". A lens without a verdict owes no report.
func (f *factoryRun) reviewMismatch(j state.Job) string {
	round, lenses, verdicts := reviews(j.Factory)
	n, _ := strconv.Atoi(round)
	for _, lens := range lenses {
		verdict := verdicts[lens]
		if !slices.Contains([]string{"PASS", "CHANGES"}, verdict) {
			continue
		}
		name := fmt.Sprintf("factory/jobs/%s/round-%d/review-%s.md", j.ID, n, lens)
		if first, ok := f.firstLine(name); !ok || first != "VERDICT: "+verdict {
			return fmt.Sprintf("%s must exist with first line \"VERDICT: %s\", as recorded in reviews.", clip(name), verdict)
		}
	}
	return ""
}

// approverMismatch is the same for the approver's report. Its role file asks
// for the VERDICT: form; the bare word is read too for existing jobs.
func (f *factoryRun) approverMismatch(j state.Job, verdict string) string {
	name := "factory/jobs/" + j.ID + "/decision.md"
	if first, ok := f.firstLine(name); !ok || strings.TrimPrefix(first, "VERDICT: ") != verdict {
		return fmt.Sprintf("%s must exist with first line %q, the approver's verdict.", name, "VERDICT: "+verdict)
	}
	return ""
}
