package roadmap

import (
	"fmt"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
)

// MutateOptions carries the inputs the engine, not the mutation callback,
// controls.
type MutateOptions struct {
	// Expect, when non-empty, is the JSON digest the caller last read.
	Expect string
	// Evidence maps initiative ID to the evidence supporting a move to
	// delivered in this mutation. Without a valid digest-bound verification
	// record no initiative can become delivered, whether by SetStatus,
	// AddInitiative or a direct field edit.
	Evidence map[string][]contract.EvidenceRef
	// VerifyEvidence optionally checks each evidence reference against its
	// content (for example that Digest matches Ref). Refs that fail are ignored.
	VerifyEvidence func(contract.EvidenceRef) error
	// ApprovedReassignment must reflect an explicit scoped operator approval
	// (or applicable FR-7 grant) for changing an existing story allocation or
	// an existing feature's initiative, classification or phases. Without it
	// such changes are refused with ErrNotAuthorized.
	ApprovedReassignment bool
}

func (o MutateOptions) evidenceFor(id string) []contract.EvidenceRef {
	var out []contract.EvidenceRef
	for _, e := range o.Evidence[id] {
		if o.VerifyEvidence != nil && o.VerifyEvidence(e) != nil {
			continue
		}
		out = append(out, e)
	}
	return out
}

// AuditDelivered reports every delivered initiative lacking verification
// evidence. It is for CI/session audits of roadmaps edited outside the engine;
// Inspect alone cannot know the evidence, which lives in job state.
func AuditDelivered(r contract.Roadmap, ev map[string][]contract.EvidenceRef) []Finding {
	var out []Finding
	for _, in := range r.Initiatives {
		if in.Status == contract.StatusDelivered && RequireDeliveryEvidence(ev[in.ID]) != nil {
			out = append(out, Finding{"delivered_without_evidence", in.ID, in.ID + " is delivered without verification evidence"})
		}
	}
	return out
}

type allocKey struct {
	initiative string
	story      contract.StoryRef
}

// checkChange enforces lifecycle, preservation and approval rules on the
// difference between two valid roadmaps.
func checkChange(old, next contract.Roadmap, o MutateOptions) error {
	oldInit := map[string]contract.Initiative{}
	for _, in := range old.Initiatives {
		oldInit[in.ID] = in
	}
	newInit := map[string]contract.Initiative{}
	for _, in := range next.Initiatives {
		newInit[in.ID] = in
	}
	reassign := func(format string, a ...any) error {
		if o.ApprovedReassignment {
			return nil
		}
		return fmt.Errorf("%w: %s requires explicit approval", ErrNotAuthorized, fmt.Sprintf(format, a...))
	}
	for _, in := range next.Initiatives {
		prev, existed := oldInit[in.ID]
		if existed && prev.Status == in.Status {
			continue
		}
		if existed && !CanTransition(prev.Status, in.Status) {
			return invalid("%s: transition %s -> %s is not permitted", in.ID, prev.Status, in.Status)
		}
		if in.Status == contract.StatusDelivered {
			if err := RequireDeliveryEvidence(o.evidenceFor(in.ID)); err != nil {
				return fmt.Errorf("%w: %s", err, in.ID)
			}
		}
	}
	// Preservation: archived or not, records and identifiers are never dropped.
	oldAlloc := map[allocKey]string{}
	for _, in := range old.Initiatives {
		cur, ok := newInit[in.ID]
		if !ok {
			return invalid("initiative %s removed; archive it instead", in.ID)
		}
		have := map[string]bool{}
		for _, ph := range cur.Phases {
			have[ph.ID] = true
		}
		for _, ph := range in.Phases {
			if !have[ph.ID] {
				return invalid("phase %s/%s removed", in.ID, ph.ID)
			}
			for _, s := range ph.Stories {
				oldAlloc[allocKey{in.ID, s}] = ph.ID
			}
		}
	}
	newAlloc := map[allocKey]string{}
	for _, in := range next.Initiatives {
		for _, ph := range in.Phases {
			for _, s := range ph.Stories {
				newAlloc[allocKey{in.ID, s}] = ph.ID
			}
		}
	}
	for k, ph := range oldAlloc {
		if newAlloc[k] != ph {
			if err := reassign("changing allocation of %s in %s", k.story, k.initiative); err != nil {
				return err
			}
			break
		}
	}
	newFeat := map[contract.FeatureID]contract.Feature{}
	for _, f := range next.Features {
		newFeat[f.ID] = f
	}
	for _, f := range old.Features {
		cur, ok := newFeat[f.ID]
		if !ok {
			return invalid("feature %s removed", f.ID)
		}
		if cur.Initiative != f.Initiative || cur.Classification != f.Classification || !equalStrings(cur.Phases, f.Phases) {
			if err := reassign("changing disposition of feature %s", f.ID); err != nil {
				return err
			}
		}
	}
	return nil
}
