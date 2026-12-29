package contract

// MaxListItems bounds every list in a Decision so default engine output stays
// independent of accumulated history (FR-12). Use Bound to trim.
const MaxListItems = 16

// JobRef identifies a job at an exact persisted revision.
type JobRef struct {
	ID       string `json:"id"`
	Revision string `json:"revision"`
}

// BlockerKind classifies why work cannot proceed.
type BlockerKind string

const (
	BlockerExternalPrerequisite BlockerKind = "external_prerequisite" // recoverable wait (exit 2)
	BlockerHumanDecision        BlockerKind = "human_decision"        // human decision (exit 3)
	BlockerAuthorization        BlockerKind = "authorization"         // authority required (exit 3)
	BlockerRefused              BlockerKind = "refused"               // outside applicable authority (exit 4)
	BlockerValidation           BlockerKind = "validation"            // execution, validation or integrity failure (exit 1)
)

// Valid reports whether k is a defined blocker kind.
func (k BlockerKind) Valid() bool {
	switch k {
	case BlockerExternalPrerequisite, BlockerHumanDecision, BlockerAuthorization,
		BlockerRefused, BlockerValidation:
		return true
	}
	return false
}

// Blocker is one reason a task or its dependents cannot proceed. Evidence
// holds EvidenceRef IDs.
type Blocker struct {
	ID       string      `json:"id"`
	Kind     BlockerKind `json:"kind"`
	Message  string      `json:"message"`
	Evidence []string    `json:"evidence,omitempty"`
}

func (b Blocker) validate(prefix string, p *problems) {
	if b.ID == "" {
		p.add(join(prefix, "id"), "required")
	}
	if !b.Kind.Valid() {
		p.add(join(prefix, "kind"), "invalid blocker kind %q", b.Kind)
	}
	if b.Message == "" {
		p.add(join(prefix, "message"), "required")
	}
}

// NextAction is a permitted next step. Name is a workflow step identifier
// (for example "review_gate_B"). Intent and ActionID are set only for external
// or privileged effects; ActionID must equal Intent.ID().
type NextAction struct {
	Name        string        `json:"name"`
	Instruction string        `json:"instruction,omitempty"`
	Intent      *ActionIntent `json:"intent,omitempty"`
	ActionID    ActionID      `json:"actionId,omitempty"`
}

func (n NextAction) validate(prefix string, p *problems) {
	if n.Name == "" {
		p.add(join(prefix, "name"), "required")
	}
	if n.Intent == nil {
		if n.ActionID != "" {
			p.add(join(prefix, "actionId"), "set without intent")
		}
		return
	}
	n.Intent.validate(join(prefix, "intent"), p)
	if n.ActionID != n.Intent.ID() {
		p.add(join(prefix, "actionId"), "does not match intent identity")
	}
}

// Omitted counts list items trimmed by Bound.
type Omitted struct {
	NextActions int `json:"nextActions,omitempty"`
	Blockers    int `json:"blockers,omitempty"`
	Questions   int `json:"questions,omitempty"`
	Evidence    int `json:"evidence,omitempty"`
}

func (o Omitted) any() bool {
	return o.NextActions+o.Blockers+o.Questions+o.Evidence > 0
}

// Decision is the versioned machine-readable outcome of an engine command,
// including noninteractive CI continuation. Its exit code is
// Outcome.ExitCode().
type Decision struct {
	SchemaVersion int           `json:"schemaVersion"`
	Job           JobRef        `json:"job"`
	State         string        `json:"state"`
	Route         Route         `json:"route,omitempty"`
	Outcome       Outcome       `json:"outcome"`
	NextActions   []NextAction  `json:"nextActions,omitempty"`
	Blockers      []Blocker     `json:"blockers,omitempty"`
	Questions     []string      `json:"questions,omitempty"`
	Evidence      []EvidenceRef `json:"evidence,omitempty"`
	Omitted       *Omitted      `json:"omitted,omitempty"`
}

// ExitCode returns the process exit code for d.
func (d Decision) ExitCode() ExitCode { return d.Outcome.ExitCode() }

// Bound trims every list to MaxListItems, keeping the first items, and
// records the trimmed counts. Callers order items by priority first.
func (d *Decision) Bound() {
	var o Omitted
	if d.Omitted != nil {
		o = *d.Omitted
	}
	if n := len(d.NextActions) - MaxListItems; n > 0 {
		d.NextActions, o.NextActions = d.NextActions[:MaxListItems], o.NextActions+n
	}
	if n := len(d.Blockers) - MaxListItems; n > 0 {
		d.Blockers, o.Blockers = d.Blockers[:MaxListItems], o.Blockers+n
	}
	if n := len(d.Questions) - MaxListItems; n > 0 {
		d.Questions, o.Questions = d.Questions[:MaxListItems], o.Questions+n
	}
	if n := len(d.Evidence) - MaxListItems; n > 0 {
		d.Evidence, o.Evidence = d.Evidence[:MaxListItems], o.Evidence+n
	}
	if o.any() {
		d.Omitted = &o
	}
}

// requiredBlocker is the blocker kind a non-ok outcome must carry.
var requiredBlocker = map[Outcome]BlockerKind{
	OutcomeFailure:          BlockerValidation,
	OutcomeWaiting:          BlockerExternalPrerequisite,
	OutcomeRefused:          BlockerRefused,
	OutcomeDecisionRequired: "", // human_decision or authorization
}

// Validate checks structure, bounds and outcome consistency: every non-ok
// outcome carries at least one blocker of the matching kind.
func (d Decision) Validate() error {
	var p problems
	checkVersion(&p, d.SchemaVersion)
	if d.Job.ID == "" {
		p.add("job.id", "required")
	}
	if d.State == "" {
		p.add("state", "required")
	}
	if d.Route != "" && !d.Route.Valid() {
		p.add("route", "invalid route %q", d.Route)
	}
	if !d.Outcome.Valid() {
		p.add("outcome", "invalid outcome %q", d.Outcome)
	}
	for _, l := range []struct {
		name string
		n    int
	}{
		{"nextActions", len(d.NextActions)}, {"blockers", len(d.Blockers)},
		{"questions", len(d.Questions)}, {"evidence", len(d.Evidence)},
	} {
		if l.n > MaxListItems {
			p.add(l.name, "%d items exceeds bound %d", l.n, MaxListItems)
		}
	}
	for i, n := range d.NextActions {
		n.validate(index("nextActions", i), &p)
	}
	for i, b := range d.Blockers {
		b.validate(index("blockers", i), &p)
	}
	for i, e := range d.Evidence {
		e.validate(index("evidence", i), &p)
	}
	if want, ok := requiredBlocker[d.Outcome]; ok {
		found := false
		for _, b := range d.Blockers {
			if b.Kind == want || (want == "" && (b.Kind == BlockerHumanDecision || b.Kind == BlockerAuthorization)) {
				found = true
				break
			}
		}
		if !found {
			p.add("blockers", "outcome %q requires a matching blocker", d.Outcome)
		}
	}
	return p.err()
}
