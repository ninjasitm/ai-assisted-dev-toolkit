// Package roadmap implements the repository-root roadmap authority
// (docs/roadmap.json) and its engine-generated view (docs/roadmap.md).
//
// Boundaries: this package never grants or infers execution, approval,
// acceptance or publication authority. Changing an initiative to "active" has
// no side effect. Every write requires an explicit Authority; read-only
// inspection (Repo.Inspect, Repo.Check) never touches the filesystem except to
// read. Pending feature reconciliation entries belong to the T4 job/pending
// store and are intentionally not modeled here; resolving one is expressed as
// an authorized AssociateFeature or operational RegisterFeature mutation.
package roadmap

import (
	"errors"
	"fmt"
	"sort"
	"strconv"
	"strings"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
)

// Repository-relative locations of the roadmap pair.
const (
	JSONPath     = "docs/roadmap.json"
	MarkdownPath = "docs/roadmap.md"
	lockPath     = "docs/.roadmap.lock"
)

// Sentinel errors. Use ErrorOutcome to map them to engine outcomes.
var (
	// ErrNotAuthorized: a write was required but Authority.Write is false.
	ErrNotAuthorized = errors.New("roadmap: write not authorized")
	// ErrConflict: existing content must be explicitly resolved; nothing was changed.
	ErrConflict = errors.New("roadmap: conflict requires explicit resolution")
	// ErrInvalid: roadmap JSON or a requested mutation fails validation.
	ErrInvalid = errors.New("roadmap: invalid")
	// ErrLocked: another writer holds the roadmap lock.
	ErrLocked = errors.New("roadmap: locked by another writer")
	// ErrStale: the caller's expected digest no longer matches (concurrent edit).
	ErrStale = errors.New("roadmap: concurrent change detected")
	// ErrInconsistent: the JSON/Markdown pair is not consistent.
	ErrInconsistent = errors.New("roadmap: JSON and Markdown are not consistent")
	// ErrUnsafePath: a roadmap path is a symlink or not a regular file/dir.
	ErrUnsafePath = errors.New("roadmap: unsafe path")
	// ErrNoEvidence: delivery requires verification evidence.
	ErrNoEvidence = errors.New("roadmap: delivery requires verification evidence")
)

// ErrorOutcome maps a roadmap error to a contract outcome (and thus exit
// code). nil maps to OutcomeOK.
func ErrorOutcome(err error) contract.Outcome {
	switch {
	case err == nil:
		return contract.OutcomeOK
	case errors.Is(err, ErrNotAuthorized):
		return contract.OutcomeRefused
	case errors.Is(err, ErrConflict):
		return contract.OutcomeDecisionRequired
	case errors.Is(err, ErrLocked), errors.Is(err, ErrStale):
		return contract.OutcomeWaiting
	default:
		return contract.OutcomeFailure
	}
}

// Authority is the explicit permission to write. The zero value is read-only.
// Callers (T11) derive it from protected authority; this package does not
// verify provenance and never infers it from file permissions.
type Authority struct {
	// Write permits creating or updating the roadmap pair.
	Write bool
	// ResolveConflicts additionally permits ResolveMarkdown to replace a
	// conflicting Markdown file (after preserving it).
	ResolveConflicts bool
}

// Finding is one reported inconsistency.
type Finding struct {
	Code    string `json:"code"`
	Subject string `json:"subject,omitempty"`
	Message string `json:"message"`
}

// Validate performs structural validation (contract) plus cross-record
// validation: dependency resolution and cycles, feature initiative/phase
// resolution and conflicting story allocations. Problems from both are merged
// into one *contract.ValidationError wrapped with ErrInvalid.
func Validate(r contract.Roadmap) error {
	var probs []contract.Problem
	if err := r.Validate(); err != nil {
		var ve *contract.ValidationError
		if errors.As(err, &ve) {
			probs = append(probs, ve.Problems...)
		} else {
			return err
		}
	}
	add := func(field, f string, a ...any) {
		probs = append(probs, contract.Problem{Field: field, Message: fmt.Sprintf(f, a...)})
	}
	initIdx := map[string]int{}
	for i, in := range r.Initiatives {
		if _, dup := initIdx[in.ID]; !dup {
			initIdx[in.ID] = i
		}
	}
	// Initiative dependencies.
	order := make([]string, 0, len(r.Initiatives))
	edges := map[string][]string{}
	for i, in := range r.Initiatives {
		order = append(order, in.ID)
		for j, d := range in.DependsOn {
			fp := fmt.Sprintf("initiatives[%d].dependsOn[%d]", i, j)
			if _, ok := initIdx[d]; !ok {
				add(fp, "unresolved initiative %q", d)
				continue
			}
			edges[in.ID] = append(edges[in.ID], d)
		}
	}
	if c := findCycle(order, edges); c != nil {
		add("initiatives", "dependency cycle: %s", strings.Join(c, " -> "))
	}
	// Phase dependencies and story allocations.
	alloc := map[string]string{}
	// One global phase graph over qualified IDs (I-n/P-n) so same- and
	// cross-initiative dependencies share cycle detection.
	phaseSet := map[string]bool{}
	for _, in := range r.Initiatives {
		for _, ph := range in.Phases {
			phaseSet[in.ID+"/"+ph.ID] = true
		}
	}
	var pord []string
	pedges := map[string][]string{}
	for i, in := range r.Initiatives {
		for j, ph := range in.Phases {
			node := in.ID + "/" + ph.ID
			pord = append(pord, node)
			for k, d := range ph.DependsOn {
				fp := fmt.Sprintf("initiatives[%d].phases[%d].dependsOn[%d]", i, j, k)
				qi, qp, ok := contract.ParsePhaseRef(d)
				if !ok {
					continue // structural error already reported
				}
				if qi == "" {
					qi = in.ID
				}
				target := qi + "/" + qp
				if _, known := initIdx[qi]; !known {
					add(fp, "unresolved initiative %q in phase dependency %q", qi, d)
					continue
				}
				if !phaseSet[target] {
					add(fp, "unresolved phase %q", target)
					continue
				}
				pedges[node] = append(pedges[node], target)
			}
			for k, s := range ph.Stories {
				prd, story, ok := s.Parse()
				if !ok {
					continue
				}
				if prd == "" {
					if len(in.PRDs) == 1 {
						prd = in.PRDs[0]
					} else {
						prd = "initiative:" + in.ID
					}
				}
				key := prd + "#" + story
				loc := in.ID + "/" + ph.ID
				if prev, dup := alloc[key]; dup {
					add(fmt.Sprintf("initiatives[%d].phases[%d].stories[%d]", i, j, k),
						"conflicting allocation: %s already allocated to %s", key, prev)
				} else {
					alloc[key] = loc
				}
			}
		}
	}
	if c := findCycle(pord, pedges); c != nil {
		add("initiatives", "phase dependency cycle: %s", strings.Join(c, " -> "))
	}
	// Feature resolution.
	for i, f := range r.Features {
		if f.Initiative == "" {
			continue
		}
		fp := fmt.Sprintf("features[%d]", i)
		idx, ok := initIdx[f.Initiative]
		if !ok {
			add(fp+".initiative", "unresolved initiative %q", f.Initiative)
			continue
		}
		have := map[string]bool{}
		for _, ph := range r.Initiatives[idx].Phases {
			have[ph.ID] = true
		}
		for j, ph := range f.Phases {
			if !have[ph] {
				add(fmt.Sprintf("%s.phases[%d]", fp, j), "phase %q does not exist in initiative %s", ph, f.Initiative)
			}
		}
	}
	if len(probs) == 0 {
		return nil
	}
	return fmt.Errorf("%w: %w", ErrInvalid, &contract.ValidationError{Problems: probs})
}

func findCycle(order []string, edges map[string][]string) []string {
	state := map[string]int{}
	var stack []string
	var cycle []string
	var visit func(n string) bool
	visit = func(n string) bool {
		state[n] = 1
		stack = append(stack, n)
		for _, m := range edges[n] {
			switch state[m] {
			case 1:
				for i, s := range stack {
					if s == m {
						cycle = append(append([]string{}, stack[i:]...), m)
						return true
					}
				}
			case 0:
				if visit(m) {
					return true
				}
			}
		}
		stack = stack[:len(stack)-1]
		state[n] = 2
		return false
	}
	for _, n := range order {
		if state[n] == 0 && visit(n) {
			return cycle
		}
	}
	return nil
}

// PRDSource resolves the story IDs defined by a PRD (repository-relative
// path). found is false when the PRD does not exist.
type PRDSource func(path string) (stories []string, found bool, err error)

// Reconcile compares roadmap allocations with PRD story definitions in both
// directions and reports affected records. It never mutates either side and
// never redefines approved scope: PRDs own stories, the roadmap owns
// allocation. Findings are deterministic in roadmap order.
func Reconcile(r contract.Roadmap, src PRDSource) ([]Finding, error) {
	var out []Finding
	cache := map[string]map[string]bool{}
	missing := map[string]bool{}
	load := func(p string) (map[string]bool, bool, error) {
		if m, ok := cache[p]; ok {
			return m, true, nil
		}
		if missing[p] {
			return nil, false, nil
		}
		st, found, err := src(p)
		if err != nil {
			return nil, false, err
		}
		if !found {
			missing[p] = true
			return nil, false, nil
		}
		m := map[string]bool{}
		for _, s := range st {
			m[s] = true
		}
		cache[p] = m
		return m, true, nil
	}
	for _, in := range r.Initiatives {
		allocated := map[string]bool{}
		for _, p := range in.PRDs {
			if _, found, err := load(p); err != nil {
				return nil, err
			} else if !found {
				out = append(out, Finding{"prd_missing", in.ID, fmt.Sprintf("PRD %s referenced by %s was not found", p, in.ID)})
			}
		}
		for _, ph := range in.Phases {
			for _, s := range ph.Stories {
				prd, story, ok := s.Parse()
				if !ok {
					continue
				}
				if prd == "" && len(in.PRDs) == 1 {
					prd = in.PRDs[0]
				}
				if prd == "" {
					continue
				}
				allocated[prd+"#"+story] = true
				if m, found, _ := load(prd); found && !m[story] {
					out = append(out, Finding{"allocation_story_missing", in.ID + "/" + ph.ID,
						fmt.Sprintf("story %s allocated to %s/%s is not defined in %s", story, in.ID, ph.ID, prd)})
				}
			}
		}
		if len(in.Phases) == 0 {
			continue
		}
		for _, p := range in.PRDs {
			m, found, _ := load(p)
			if !found {
				continue
			}
			ids := make([]string, 0, len(m))
			for s := range m {
				ids = append(ids, s)
			}
			sort.Strings(ids)
			for _, s := range ids {
				if !allocated[p+"#"+s] {
					out = append(out, Finding{"story_unallocated", in.ID,
						fmt.Sprintf("story %s of %s has no phase allocation in %s", s, p, in.ID)})
				}
			}
		}
	}
	return out, nil
}

// RequireDeliveryEvidence returns nil only when ev contains at least one
// valid, digest-bound verification record. Test results, tickets or approvals
// alone are insufficient, and delivery never implies acceptance.
func RequireDeliveryEvidence(ev []contract.EvidenceRef) error {
	for _, e := range ev {
		if e.Kind == contract.EvidenceVerification && e.Digest != "" && e.Validate() == nil {
			return nil
		}
	}
	return ErrNoEvidence
}

var allowedTransitions = map[contract.RoadmapStatus][]contract.RoadmapStatus{
	contract.StatusPlanned:   {contract.StatusActive, contract.StatusDeferred, contract.StatusArchived},
	contract.StatusActive:    {contract.StatusPlanned, contract.StatusDeferred, contract.StatusDelivered, contract.StatusArchived},
	contract.StatusDeferred:  {contract.StatusPlanned, contract.StatusActive, contract.StatusArchived},
	contract.StatusDelivered: {contract.StatusActive, contract.StatusArchived},
	contract.StatusArchived:  {}, // terminal: archives retain history
}

// CanTransition reports whether from -> to is a permitted lifecycle move.
// Same-status moves are permitted (no-ops).
func CanTransition(from, to contract.RoadmapStatus) bool {
	if from == to {
		return true
	}
	for _, t := range allowedTransitions[from] {
		if t == to {
			return true
		}
	}
	return false
}

func numSuffix(id string) int {
	if len(id) < 3 {
		return 0
	}
	n, _ := strconv.Atoi(id[2:])
	return n
}

func findInitiative(r *contract.Roadmap, id string) *contract.Initiative {
	for i := range r.Initiatives {
		if r.Initiatives[i].ID == id {
			return &r.Initiatives[i]
		}
	}
	return nil
}

func findFeature(r *contract.Roadmap, id contract.FeatureID) *contract.Feature {
	for i := range r.Features {
		if r.Features[i].ID == id {
			return &r.Features[i]
		}
	}
	return nil
}

func invalid(format string, a ...any) error {
	return fmt.Errorf("%w: %s", ErrInvalid, fmt.Sprintf(format, a...))
}

// AddInitiative appends in to r. A blank ID is allocated (max+1, never
// reused); a blank status defaults to planned. Adding an existing ID is an
// error. Dependencies are validated by Validate when the mutation is applied.
func AddInitiative(r *contract.Roadmap, in contract.Initiative) (string, error) {
	if in.ID == "" {
		n := 0
		for _, x := range r.Initiatives {
			if v := numSuffix(x.ID); v > n {
				n = v
			}
		}
		in.ID = "I-" + strconv.Itoa(n+1)
	} else if findInitiative(r, in.ID) != nil {
		return "", invalid("initiative %s already exists", in.ID)
	}
	if in.Status == "" {
		in.Status = contract.StatusPlanned
	}
	r.Initiatives = append(r.Initiatives, in)
	return in.ID, nil
}

// SetStatus moves an initiative through the lifecycle. Moving to delivered
// requires verification evidence (RequireDeliveryEvidence). Setting active
// has no side effect and confers no execution or approval authority.
func SetStatus(r *contract.Roadmap, id string, to contract.RoadmapStatus, ev []contract.EvidenceRef) error {
	in := findInitiative(r, id)
	if in == nil {
		return invalid("unknown initiative %q", id)
	}
	if !to.Valid() {
		return invalid("invalid status %q", to)
	}
	if !CanTransition(in.Status, to) {
		return invalid("transition %s -> %s is not permitted", in.Status, to)
	}
	if to == contract.StatusDelivered && in.Status != to {
		if err := RequireDeliveryEvidence(ev); err != nil {
			return err
		}
	}
	in.Status = to
	return nil
}

// RegisterFeature registers a managed feature by path and returns its stable
// ID. It is idempotent: an existing path returns its ID if the requested
// disposition matches, and ErrConflict otherwise (never overwritten). Exactly
// one of initiative or operational must be given. Callers must not classify
// product work as operational to satisfy validation.
func RegisterFeature(r *contract.Roadmap, path, initiative string, phases []string, operational bool) (contract.FeatureID, error) {
	if (initiative != "") == operational {
		return "", invalid("exactly one of initiative or operational classification is required")
	}
	for i := range r.Features {
		f := &r.Features[i]
		if f.Path != path {
			continue
		}
		same := (operational && f.Classification == contract.ClassificationOperational) ||
			(initiative != "" && f.Initiative == initiative && equalStrings(f.Phases, phases))
		if !same {
			return f.ID, fmt.Errorf("%w: feature %s already has a different disposition", ErrConflict, f.ID)
		}
		return f.ID, nil
	}
	n := 0
	for _, f := range r.Features {
		if v := numSuffix(string(f.ID)); v > n {
			n = v
		}
	}
	f := contract.Feature{ID: contract.FeatureID("F-" + strconv.Itoa(n+1)), Path: path}
	if operational {
		f.Classification = contract.ClassificationOperational
	} else {
		f.Initiative = initiative
		f.Phases = append([]string(nil), phases...)
	}
	r.Features = append(r.Features, f)
	return f.ID, nil
}

// AssociateFeature records an initiative association for an existing feature
// (the roadmap-side retirement of a pending reconciliation). Idempotent for an
// identical association; a different existing disposition is ErrConflict.
func AssociateFeature(r *contract.Roadmap, id contract.FeatureID, initiative string, phases []string) error {
	f := findFeature(r, id)
	if f == nil {
		return invalid("unknown feature %q", id)
	}
	if f.Initiative == initiative && f.Classification == "" && equalStrings(f.Phases, phases) {
		return nil
	}
	if f.Initiative != "" || f.Classification != "" {
		return fmt.Errorf("%w: feature %s already has a different disposition", ErrConflict, id)
	}
	f.Initiative, f.Phases = initiative, append([]string(nil), phases...)
	return nil
}

// RenameFeaturePath changes a feature's path while preserving its ID,
// associations and allocations.
func RenameFeaturePath(r *contract.Roadmap, id contract.FeatureID, newPath string) error {
	f := findFeature(r, id)
	if f == nil {
		return invalid("unknown feature %q", id)
	}
	f.Path = newPath
	return nil
}

func storyLoc(r *contract.Roadmap, in *contract.Initiative, s contract.StoryRef) (phase string, idx int) {
	for _, ph := range in.Phases {
		for i, x := range ph.Stories {
			if x == s {
				return ph.ID, i
			}
		}
	}
	return "", -1
}

// AllocateStory allocates a story to a phase. Idempotent when already in that
// phase; an allocation elsewhere in the initiative is ErrConflict (use
// ReallocateStory with explicit approval).
func AllocateStory(r *contract.Roadmap, initiative, phase string, story contract.StoryRef) error {
	in := findInitiative(r, initiative)
	if in == nil {
		return invalid("unknown initiative %q", initiative)
	}
	if cur, _ := storyLoc(r, in, story); cur != "" {
		if cur == phase {
			return nil
		}
		return fmt.Errorf("%w: story %s is already allocated to %s/%s", ErrConflict, story, initiative, cur)
	}
	for i := range in.Phases {
		if in.Phases[i].ID == phase {
			in.Phases[i].Stories = append(in.Phases[i].Stories, story)
			return nil
		}
	}
	return invalid("unknown phase %s/%s", initiative, phase)
}

// ReallocateStory moves a story to another phase. approved must reflect an
// explicit operator decision; without it the call is refused.
func ReallocateStory(r *contract.Roadmap, initiative, phase string, story contract.StoryRef, approved bool) error {
	if !approved {
		return fmt.Errorf("%w: reallocation requires explicit approval", ErrNotAuthorized)
	}
	in := findInitiative(r, initiative)
	if in == nil {
		return invalid("unknown initiative %q", initiative)
	}
	target := -1
	for i := range in.Phases {
		if in.Phases[i].ID == phase {
			target = i
		}
	}
	if target < 0 {
		return invalid("unknown phase %s/%s", initiative, phase)
	}
	for i := range in.Phases {
		ss := in.Phases[i].Stories[:0:0]
		for _, s := range in.Phases[i].Stories {
			if s != story {
				ss = append(ss, s)
			}
		}
		in.Phases[i].Stories = ss
	}
	in.Phases[target].Stories = append(in.Phases[target].Stories, story)
	return nil
}

func equalStrings(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}
