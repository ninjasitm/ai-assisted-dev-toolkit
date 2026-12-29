package engine

// Which jobs may act on the world. A job is closed (merged or abandoned),
// stopped (needs-human outside a preview) or working; only the stages named
// here may merge or publish, and previews are their own state.

import (
	"encoding/json"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
)

// effectStages are where ordinary merge and publication are eligible.
var effectStages = setOf("approve awaiting-human")

func closedStage(stage string) bool { return stage == "merged" || stage == "abandoned" }

func stoppedDoc(doc map[string]json.RawMessage) bool {
	return text(doc, "stage") == "needs-human" && text(doc, "substate") != "preview"
}

func inPreview(j state.Job) bool {
	return j.State == "needs-human" && text(j.Factory, "substate") == "preview"
}

func stopCount(doc map[string]json.RawMessage) (n int) {
	_ = json.Unmarshal(doc[stopCountKey], &n)
	return n
}

// retried reports the user's "Try again" for the stop the job is in now.
func retried(j state.Job, list []decision) bool {
	d, ok := newest(list, func(d decision) bool { return d.Kind == kindStuck && d.Stop == stopCount(j.Factory) })
	return ok && d.selected(effectRetry)
}

const (
	nextStopped = "The job is stopped: publish a stuck decision and get the user's Try again, then move it on."
	nextStage   = "Merge and publication need the job at stage approve or awaiting-human."
)
