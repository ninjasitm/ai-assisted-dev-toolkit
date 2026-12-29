package contract

import "time"

// Gate names an independent semantic checkpoint.
type Gate string

const (
	GateSpecFit        Gate = "A" // Spec outcome-fit
	GatePlanFit        Gate = "B" // Plan outcome-fit
	GateApproach       Gate = "C" // approach before applicable builds
	GateImplementation Gate = "D" // implementation after build and repairs
	GateRework         Gate = "R" // rework classification
)

// Valid reports whether g is a defined gate.
func (g Gate) Valid() bool {
	switch g {
	case GateSpecFit, GatePlanFit, GateApproach, GateImplementation, GateRework:
		return true
	}
	return false
}

// ApprovalKind keeps the four distinct approval concepts separate. None of
// them implies another.
type ApprovalKind string

const (
	// ApprovalArtifactConfirmation: explicit human confirmation of a Spec,
	// Plan or outcome definition.
	ApprovalArtifactConfirmation ApprovalKind = "artifact_confirmation"
	// ApprovalIndependentVerdict: fresh independent semantic review result.
	ApprovalIndependentVerdict ApprovalKind = "independent_verdict"
	// ApprovalPublicationAuthorization: record that publication was
	// authorized. It is not itself a grant; grants live in trusted storage.
	ApprovalPublicationAuthorization ApprovalKind = "publication_authorization"
	// ApprovalAcceptance: explicit operator acceptance.
	ApprovalAcceptance ApprovalKind = "acceptance"
)

// Valid reports whether k is a defined approval kind.
func (k ApprovalKind) Valid() bool {
	switch k {
	case ApprovalArtifactConfirmation, ApprovalIndependentVerdict,
		ApprovalPublicationAuthorization, ApprovalAcceptance:
		return true
	}
	return false
}

// Verdict is an independent review result.
type Verdict string

const (
	VerdictPass    Verdict = "PASS"
	VerdictChanges Verdict = "CHANGES"
)

// Valid reports whether v is a defined verdict.
func (v Verdict) Valid() bool { return v == VerdictPass || v == VerdictChanges }

// Approval is a progress record bound to an exact subject revision. A change
// to SubjectRevision invalidates it; services compare, never infer.
//
// Producer is the session or actor that produced the subject. Independent
// verdicts require a nonempty Producer; one whose Actor equals its Producer
// is self-review and is invalid.
//
// SpecRevision binds a Plan verdict (gate B) or Plan confirmation to the Spec
// revision it was made against. Where a route requires a Spec, a Plan record
// without it does not count.
//
// Acceptance approvals use the canonical subject AcceptanceSubject(jobID)
// ("job:<id>") with SubjectRevision set to the job revision being accepted.
type Approval struct {
	Kind            ApprovalKind  `json:"kind"`
	Gate            Gate          `json:"gate,omitempty"`
	Verdict         Verdict       `json:"verdict,omitempty"`
	Subject         string        `json:"subject"`
	SubjectRevision string        `json:"subjectRevision"`
	Actor           string        `json:"actor"`
	Producer        string        `json:"producer,omitempty"`
	RecordedAt      time.Time     `json:"recordedAt"`
	Evidence        []EvidenceRef `json:"evidence,omitempty"`
	SpecRevision    string        `json:"specRevision,omitempty"`
}

// AcceptanceSubject returns the canonical acceptance subject for a job:
// "job:<id>".
func AcceptanceSubject(jobID string) string { return "job:" + jobID }

// Validate checks the approval's structure.
func (a Approval) Validate() error {
	var p problems
	a.validate("", &p)
	return p.err()
}

func (a Approval) validate(prefix string, p *problems) {
	if !a.Kind.Valid() {
		p.add(join(prefix, "kind"), "invalid approval kind %q", a.Kind)
	}
	if a.Subject == "" {
		p.add(join(prefix, "subject"), "required")
	}
	if a.SubjectRevision == "" {
		p.add(join(prefix, "subjectRevision"), "required")
	}
	if a.Actor == "" {
		p.add(join(prefix, "actor"), "required")
	}
	if a.RecordedAt.IsZero() {
		p.add(join(prefix, "recordedAt"), "required")
	}
	if a.Kind == ApprovalIndependentVerdict {
		if !a.Gate.Valid() {
			p.add(join(prefix, "gate"), "independent verdict requires a valid gate")
		}
		if !a.Verdict.Valid() {
			p.add(join(prefix, "verdict"), "independent verdict requires PASS or CHANGES")
		}
		if a.Producer == "" {
			p.add(join(prefix, "producer"), "independent verdict requires the subject's producer")
		} else if a.Producer == a.Actor {
			p.add(join(prefix, "actor"), "self-review: actor equals producer")
		}
	} else {
		if a.Gate != "" {
			p.add(join(prefix, "gate"), "only independent verdicts carry a gate")
		}
		if a.Verdict != "" {
			p.add(join(prefix, "verdict"), "only independent verdicts carry a verdict")
		}
	}
	for i, e := range a.Evidence {
		e.validate(index(join(prefix, "evidence"), i), p)
	}
}

// GrantScope binds authority to one action shape. Empty optional fields are
// not wildcards; the authority service decides how scopes match intents.
type GrantScope struct {
	Action      ActionKind `json:"action"`
	Repository  string     `json:"repository"`
	Revision    string     `json:"revision,omitempty"`
	Artifact    string     `json:"artifact,omitempty"`
	Destination string     `json:"destination,omitempty"`
	Environment string     `json:"environment,omitempty"`
}

// Grant is trusted authorization issued by explicit operator action or
// protected CI administration. Grants are read from operator-controlled
// storage only, never from repository content or job records.
type Grant struct {
	SchemaVersion int        `json:"schemaVersion"`
	ID            string     `json:"id"`
	Scope         GrantScope `json:"scope"`
	Issuer        string     `json:"issuer"`
	IssuedAt      time.Time  `json:"issuedAt"`
	ExpiresAt     time.Time  `json:"expiresAt"`
	RevokedAt     *time.Time `json:"revokedAt,omitempty"`
}

// Validate checks the grant's structure. It does not evaluate authority.
func (g Grant) Validate() error {
	var p problems
	checkVersion(&p, g.SchemaVersion)
	if g.ID == "" {
		p.add("id", "required")
	}
	if !g.Scope.Action.Valid() {
		p.add("scope.action", "invalid action kind %q", g.Scope.Action)
	}
	if g.Scope.Repository == "" {
		p.add("scope.repository", "required")
	}
	if g.Issuer == "" {
		p.add("issuer", "required")
	}
	if g.IssuedAt.IsZero() {
		p.add("issuedAt", "required")
	}
	if !g.ExpiresAt.After(g.IssuedAt) {
		p.add("expiresAt", "must be after issuedAt")
	}
	return p.err()
}
