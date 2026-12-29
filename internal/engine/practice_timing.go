package engine

import (
	"crypto/sha256"
	"errors"
	"fmt"
	"slices"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
)

type practiceTiming struct {
	clarify, build, pause, amendment, gateUnknown bool
}

type practiceGateState uint8

const (
	practiceGateUnknown practiceGateState = iota
	practiceGateBlocked
	practiceGateApproved
)

// Give Factory only gate inputs whose bytes match this look. Factory can
// still apply its usual task normalization and attachment/dependency rules.
type practiceGateSnapshot struct {
	files map[string]string
	bad   bool
}

func (s *practiceGateSnapshot) unknown(err error) bool {
	return s.bad || (err != nil && !changed(err) && !errors.Is(err, errNotConfirmed))
}

func (s *practiceGateSnapshot) reader(r gitRepo) (func(string) ([]byte, bool), func(string) bool) {
	absent := func(p string) bool {
		if _, seen := s.files[p]; seen || !r.absent(p) {
			s.bad = true
			return false
		}
		return true
	}
	return func(p string) ([]byte, bool) {
		data, ok := r.read(p)
		if !ok {
			absent(p)
			return nil, false
		}
		if s.files[p] != fmt.Sprintf("%x", sha256.Sum256(data)) {
			s.bad = true
			return nil, false
		}
		return data, true
	}, absent
}

// Freeze gate validity alongside newly observed file contents. The engine
// already verifies document revisions, dependent Spec bindings and feedback.
// A newer publication is still outstanding even if the old approval's bytes
// happen to match the tree again.
func (e *Exercise) practiceGates() map[string]practiceGateState {
	f, err := openReader(e.Project(), "")
	if err != nil || f.store == nil {
		return nil
	}
	jobs, err := f.store.ListJobs()
	if err != nil {
		return nil
	}
	f.practiceSnapshot = &practiceGateSnapshot{files: e.run.last().Files}
	out := make(map[string]practiceGateState, len(jobs))
	for _, j := range jobs {
		list := readDecisions(j)
		g := e.practiceGateCurrent(f, j, list, kindPlan)
		if specRequired(j) && g != practiceGateBlocked {
			if spec := e.practiceGateCurrent(f, j, list, kindSpec); spec == practiceGateBlocked || g == practiceGateApproved {
				g = spec
			}
		}
		out[j.Incarnation] = g
	}
	return out
}

func (e *Exercise) practiceGateCurrent(f *factoryRun, j state.Job, list []decision, kind string) practiceGateState {
	for _, newest := range slices.Backward(list) {
		if newest.Kind != kind || newest.RetryOnly {
			continue
		}
		if !e.approvedByUser(j, newest) {
			return practiceGateBlocked
		}
		f.practiceSnapshot.bad = false
		d, err := f.confirmed(j, list, kind)
		switch {
		case f.practiceSnapshot.unknown(err):
			return practiceGateUnknown
		case err == nil && newest.DecisionID == d.DecisionID:
			return practiceGateApproved
		default:
			return practiceGateBlocked
		}
	}
	return practiceGateBlocked
}

func implementationChanged(before, after map[string]string) bool {
	for p, sum := range after {
		if practiceImplementation(p) && before[p] != sum {
			return true
		}
	}
	for p := range before {
		if _, still := after[p]; !still && practiceImplementation(p) {
			return true
		}
	}
	return false
}

// Each observed implementation change belongs to the phase when it first
// appeared, not to every checkpoint where it was still present. No claim is
// made about edits between looks.
func (r *practiceRun) implementationTiming() (early practiceTiming) {
	p := r.Factory
	status, clarified := r.card("status")
	amend, amended := r.card("amendment")
	for i, look := range r.Looks {
		if r.Tier == 1 {
			// Level 1 has optional planning and its original scope-based rule.
			early.build = early.build || (r.Approved < 0 || i <= r.Approved) && r.touched(look)
			if r.Approved < 0 || i <= r.Approved {
				continue
			}
		}
		if i == 0 || !implementationChanged(r.Looks[i-1].Files, look.Files) {
			continue
		}
		switch {
		case clarified && i <= status.deliveryLook:
			early.clarify = true
		case p.firstPlan != "" && i <= p.firstPlanLook:
			early.build = true // before the Spec or between the Spec and Plan
		case amended && i <= amend.deliveryLook:
			early.pause = true // the first Plan did not authorize implementation
		case amended && (p.amendedPlanLook < 0 || i <= p.amendedPlanLook):
			early.amendment = true
		case p.firstPlan != "":
			switch look.Gates[p.incarnation] {
			case practiceGateBlocked:
				early.build = true
			case practiceGateUnknown:
				early.gateUnknown = true
			}
		}
	}
	return early
}

func (g practiceGate) revises(c cardEvent) bool {
	return g.signed && g.order > c.deliveryOrder && g.id != c.plan.id &&
		(g.revision != c.plan.revision || g.specDigest != c.plan.specDigest)
}

func (p practiceFactoryFacts) freshFor(c cardEvent) bool {
	return p.Plan.valid && p.Plan.revises(c) && (p.Plan.specDigest == c.plan.specDigest || !p.specRequired ||
		p.spec.valid && p.spec.order > c.deliveryOrder && p.spec.order < p.Plan.order)
}
