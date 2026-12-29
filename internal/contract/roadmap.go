package contract

import "strings"

// RoadmapStatus is an initiative's strategic lifecycle status. Exactly five
// statuses exist; "unplanned" and "pending" are not statuses.
type RoadmapStatus string

// StatusPlanned is the default for new initiatives. StatusDelivered requires
// verification evidence and implies neither acceptance nor outcome
// achievement. StatusArchived is historical and excluded from the default
// active view.
const (
	StatusPlanned   RoadmapStatus = "planned"
	StatusActive    RoadmapStatus = "active"
	StatusDeferred  RoadmapStatus = "deferred"
	StatusDelivered RoadmapStatus = "delivered"
	StatusArchived  RoadmapStatus = "archived"
)

// RoadmapStatuses lists every status in lifecycle order.
var RoadmapStatuses = []RoadmapStatus{StatusPlanned, StatusActive, StatusDeferred, StatusDelivered, StatusArchived}

// Valid reports whether s is one of the five statuses.
func (s RoadmapStatus) Valid() bool {
	for _, v := range RoadmapStatuses {
		if s == v {
			return true
		}
	}
	return false
}

// StoryRef allocates a PRD story to a phase: "US-<n>", or "<prd path>#US-<n>"
// when the initiative references more than one PRD.
type StoryRef string

// Parse splits r into its PRD path (empty when unqualified) and story ID.
func (r StoryRef) Parse() (prd, story string, ok bool) {
	s := string(r)
	if i := strings.LastIndexByte(s, '#'); i >= 0 {
		prd, story = s[:i], s[i+1:]
		if !ValidRepoPath(prd) {
			return "", "", false
		}
	} else {
		story = s
	}
	return prd, story, storyIDPattern.MatchString(story)
}

// PhaseRef is a phase dependency reference: "P-<n>" (a phase of the same
// initiative) or the qualified "I-<n>/P-<n>" (a phase of any initiative,
// including the same one). Feature.Phases stays locally scoped to the
// feature's initiative and uses bare "P-<n>" IDs only.
type PhaseRef = string

// ParsePhaseRef splits ref into its optional initiative qualifier and phase ID.
func ParsePhaseRef(ref PhaseRef) (initiative, phase string, ok bool) {
	if i := strings.IndexByte(ref, '/'); i >= 0 {
		initiative, phase = ref[:i], ref[i+1:]
		if !initiativeIDPattern.MatchString(initiative) {
			return "", "", false
		}
	} else {
		phase = ref
	}
	return initiative, phase, phaseIDPattern.MatchString(phase)
}

// Phase is a delivery phase of an initiative. DependsOn entries are
// PhaseRefs; resolution and cycle detection belong to the roadmap service.
type Phase struct {
	ID        string     `json:"id"`
	Title     string     `json:"title"`
	DependsOn []string   `json:"dependsOn"`
	Stories   []StoryRef `json:"stories"`
}

// Initiative is a strategic roadmap entry.
type Initiative struct {
	ID          string        `json:"id"`
	Title       string        `json:"title"`
	Status      RoadmapStatus `json:"status"`
	PRDs        []string      `json:"prds"`
	TrackerRefs []TrackerRef  `json:"trackerRefs"`
	DependsOn   []string      `json:"dependsOn"`
	Phases      []Phase       `json:"phases"`
}

func (in Initiative) validate(prefix string, p *problems) {
	if !initiativeIDPattern.MatchString(in.ID) {
		p.add(join(prefix, "id"), "want I-<n>, got %q", in.ID)
	}
	if in.Title == "" {
		p.add(join(prefix, "title"), "required")
	}
	if !in.Status.Valid() {
		p.add(join(prefix, "status"), "invalid status %q", in.Status)
	}
	prds := map[string]bool{}
	for i, d := range in.PRDs {
		if !ValidRepoPath(d) {
			p.add(index(join(prefix, "prds"), i), "want clean repository-relative path, got %q", d)
		}
		prds[d] = true
	}
	for i, r := range in.TrackerRefs {
		r.validate(index(join(prefix, "trackerRefs"), i), p)
	}
	for i, dep := range in.DependsOn {
		if !initiativeIDPattern.MatchString(dep) {
			p.add(index(join(prefix, "dependsOn"), i), "want I-<n>, got %q", dep)
		}
	}
	for i, ph := range in.Phases {
		pp := index(join(prefix, "phases"), i)
		if !phaseIDPattern.MatchString(ph.ID) {
			p.add(join(pp, "id"), "want P-<n>, got %q", ph.ID)
		}
		for j, dep := range ph.DependsOn {
			if _, _, ok := ParsePhaseRef(dep); !ok {
				p.add(index(join(pp, "dependsOn"), j), "want P-<n> or I-<n>/P-<n>, got %q", dep)
			}
		}
		for j, s := range ph.Stories {
			sp := index(join(pp, "stories"), j)
			prd, _, ok := s.Parse()
			switch {
			case !ok:
				p.add(sp, "want US-<n> or <prd path>#US-<n>, got %q", s)
			case prd == "" && len(in.PRDs) > 1:
				p.add(sp, "ambiguous: initiative has multiple PRDs, qualify as <prd path>#%s", s)
			case prd != "" && !prds[prd]:
				p.add(sp, "PRD %q is not listed in the initiative's prds", prd)
			}
		}
	}
}

// Roadmap is the repository-root docs/roadmap.json authority.
type Roadmap struct {
	SchemaVersion int          `json:"schemaVersion"`
	Initiatives   []Initiative `json:"initiatives"`
	Features      []Feature    `json:"features"`
}

// Normalize replaces missing optional collections with empty ones so output
// is deterministic. It does not reorder anything.
func (r *Roadmap) Normalize() {
	if r.Initiatives == nil {
		r.Initiatives = []Initiative{}
	}
	if r.Features == nil {
		r.Features = []Feature{}
	}
	for i := range r.Initiatives {
		in := &r.Initiatives[i]
		if in.PRDs == nil {
			in.PRDs = []string{}
		}
		if in.TrackerRefs == nil {
			in.TrackerRefs = []TrackerRef{}
		}
		if in.DependsOn == nil {
			in.DependsOn = []string{}
		}
		if in.Phases == nil {
			in.Phases = []Phase{}
		}
		for j := range in.Phases {
			ph := &in.Phases[j]
			if ph.DependsOn == nil {
				ph.DependsOn = []string{}
			}
			if ph.Stories == nil {
				ph.Stories = []StoryRef{}
			}
		}
	}
}

// Validate checks schema version, per-record structure, unique IDs and
// unambiguous story allocation. Cross-record resolution (dependencies, cycles,
// feature phase membership, PRD story existence, delivery evidence) belongs to
// the roadmap service.
func (r Roadmap) Validate() error {
	var p problems
	checkVersion(&p, r.SchemaVersion)
	seen := map[string]bool{}
	for i, in := range r.Initiatives {
		ip := index("initiatives", i)
		in.validate(ip, &p)
		if seen[in.ID] {
			p.add(join(ip, "id"), "duplicate id %q", in.ID)
		}
		seen[in.ID] = true
		phases := map[string]bool{}
		for j, ph := range in.Phases {
			if phases[ph.ID] {
				p.add(join(index(join(ip, "phases"), j), "id"), "duplicate phase id %q", ph.ID)
			}
			phases[ph.ID] = true
		}
	}
	paths := map[string]bool{}
	for i, f := range r.Features {
		fp := index("features", i)
		f.validate(fp, &p)
		if seen[string(f.ID)] {
			p.add(join(fp, "id"), "duplicate id %q", f.ID)
		}
		seen[string(f.ID)] = true
		if paths[f.Path] {
			p.add(join(fp, "path"), "duplicate path %q", f.Path)
		}
		paths[f.Path] = true
	}
	return p.err()
}
