package contract

// CompletionState: implementation plus required passing tests establishes
// complete.
type CompletionState string

const (
	CompletionInProgress CompletionState = "in_progress"
	CompletionComplete   CompletionState = "complete"
)

// AcceptanceState: only explicit operator confirmation establishes accepted.
type AcceptanceState string

const (
	AcceptanceUnaccepted AcceptanceState = "unaccepted"
	AcceptanceAccepted   AcceptanceState = "accepted"
)

// PublicationState is independent of acceptance.
type PublicationState string

const (
	PublicationNone      PublicationState = "none"
	PublicationPending   PublicationState = "pending"
	PublicationPublished PublicationState = "published"
)

// Handoff is a lightweight, read-only summary of a job. It links to
// authority and evidence; it never carries or grants authority itself.
type Handoff struct {
	SchemaVersion int              `json:"schemaVersion"`
	Requests      []SourceRef      `json:"requests"`
	Repository    string           `json:"repository"`
	Job           JobRef           `json:"job"`
	Route         Route            `json:"route,omitempty"`
	Completion    CompletionState  `json:"completion"`
	Acceptance    AcceptanceState  `json:"acceptance"`
	Publication   PublicationState `json:"publication"`
	Questions     []string         `json:"questions,omitempty"`
	Decisions     []string         `json:"decisions,omitempty"`
	Blockers      []Blocker        `json:"blockers,omitempty"`
	Approvals     []Approval       `json:"approvals,omitempty"`
	Evidence      []EvidenceRef    `json:"evidence,omitempty"`
}

// Validate checks structure and that states are not contradictory: accepted
// requires complete work and a recorded acceptance approval whose Subject is
// AcceptanceSubject(Job.ID) and whose SubjectRevision is Job.Revision. Any
// acceptance approval bound to another job or an earlier revision is
// rejected, whatever the acceptance state.
func (h Handoff) Validate() error {
	var p problems
	checkVersion(&p, h.SchemaVersion)
	if len(h.Requests) == 0 {
		p.add("requests", "at least one authoritative request reference required")
	}
	for i, s := range h.Requests {
		s.validate(index("requests", i), &p)
	}
	if h.Repository == "" {
		p.add("repository", "required")
	}
	if h.Job.ID == "" {
		p.add("job.id", "required")
	}
	if h.Job.Revision == "" {
		p.add("job.revision", "required")
	}
	if h.Route != "" && !h.Route.Valid() {
		p.add("route", "invalid route %q", h.Route)
	}
	switch h.Completion {
	case CompletionInProgress, CompletionComplete:
	default:
		p.add("completion", "invalid completion state %q", h.Completion)
	}
	switch h.Publication {
	case PublicationNone, PublicationPending, PublicationPublished:
	default:
		p.add("publication", "invalid publication state %q", h.Publication)
	}
	switch h.Acceptance {
	case AcceptanceUnaccepted:
	case AcceptanceAccepted:
		if h.Completion != CompletionComplete {
			p.add("acceptance", "accepted requires completion %q", CompletionComplete)
		}
		found := false
		for _, a := range h.Approvals {
			if a.Kind == ApprovalAcceptance && a.Subject == AcceptanceSubject(h.Job.ID) &&
				a.SubjectRevision == h.Job.Revision {
				found = true
				break
			}
		}
		if !found {
			p.add("acceptance", "accepted requires an explicit acceptance approval for %s at revision %q",
				AcceptanceSubject(h.Job.ID), h.Job.Revision)
		}
	default:
		p.add("acceptance", "invalid acceptance state %q", h.Acceptance)
	}
	// Every acceptance approval must bind to this job at its current revision;
	// stale or wrong-job acceptance is never carried forward.
	for i, a := range h.Approvals {
		if a.Kind != ApprovalAcceptance {
			continue
		}
		ap := index("approvals", i)
		if a.Subject != AcceptanceSubject(h.Job.ID) {
			p.add(join(ap, "subject"), "wrong job: want %q, got %q", AcceptanceSubject(h.Job.ID), a.Subject)
		}
		if a.SubjectRevision != h.Job.Revision {
			p.add(join(ap, "subjectRevision"), "stale: want current job revision %q, got %q",
				h.Job.Revision, a.SubjectRevision)
		}
	}
	for i, b := range h.Blockers {
		b.validate(index("blockers", i), &p)
	}
	for i, a := range h.Approvals {
		a.validate(index("approvals", i), &p)
	}
	for i, e := range h.Evidence {
		e.validate(index("evidence", i), &p)
	}
	return p.err()
}
