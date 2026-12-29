package engine

import (
	"encoding/json"
	"slices"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
)

const nextPRD = "Set outcome.prd to the PRD. If it adds or changes the confirmed outcome, scope, users, or success measures, ask the prd question and get a confirm answer before the Spec."

// prdUnconfirmed names why a full feature may not reach its Spec, or "". The
// full_feature route needs outcome.prd set to a readable PRD. A PRD that
// only records the confirmed intake needs no second question; an asked prd
// question must have been answered confirm.
func (f *factoryRun) prdUnconfirmed(j state.Job, list []decision) string {
	if contract.Route(text(j.Factory, "route")) != contract.RouteFullFeature {
		return ""
	}
	var outcome struct{ PRD string }
	if json.Unmarshal(j.Factory["outcome"], &outcome) != nil || outcome.PRD == "" {
		return nextPRD
	}
	var asked *decision
	for i := range list {
		if list[i].Kind == kindQuestion && list[i].SubjectID == "prd" {
			asked = &list[i]
		}
	}
	if asked != nil && (asked.Status != statusRecorded || asked.Answer == nil || !slices.Contains(asked.Answer.Selected, "confirm")) {
		return nextPRD
	}
	// It may still be only in the main checkout.
	if r, _, err := f.location(j); err == nil {
		if _, ok := r.read(outcome.PRD); ok {
			return ""
		}
	}
	if err := f.repo.gitFailure(); err != nil {
		return err.Error()
	}
	if _, ok := readArtifact(f.repo.Main, outcome.PRD); ok {
		return ""
	}
	return nextPRD + " The file outcome.prd names, " + clip(outcome.PRD) + ", cannot be read."
}
