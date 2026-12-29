package contract

import (
	"path"
	"regexp"
	"strings"
	"time"
)

var (
	initiativeIDPattern = regexp.MustCompile(`^I-[1-9][0-9]*$`)
	phaseIDPattern      = regexp.MustCompile(`^P-[1-9][0-9]*$`)
	featureIDPattern    = regexp.MustCompile(`^F-[1-9][0-9]*$`)
	storyIDPattern      = regexp.MustCompile(`^US-[1-9][0-9]*$`)
)

// FeatureID is a stable repository-wide feature identity ("F-<n>"). It
// survives folder renames, ticket-key changes and application moves.
type FeatureID string

// Valid reports whether id is well formed.
func (id FeatureID) Valid() bool { return featureIDPattern.MatchString(string(id)) }

// Classification is an explicit non-initiative disposition.
type Classification string

// ClassificationOperational is reserved for genuinely non-product work.
const ClassificationOperational Classification = "operational"

// Disposition is the recorded disposition of a feature.
type Disposition string

const (
	DispositionNone        Disposition = ""            // invalid for a registered feature
	DispositionInitiative  Disposition = "initiative"  // associated with an initiative
	DispositionOperational Disposition = "operational" // explicit operational classification
	DispositionConflict    Disposition = "conflict"    // both set; invalid
)

// Feature is one entry of the roadmap's repository-wide feature registry.
// Exactly one of Initiative or Classification is set.
type Feature struct {
	ID             FeatureID      `json:"id"`
	Path           string         `json:"path"`
	Initiative     string         `json:"initiative,omitempty"`
	Phases         []string       `json:"phases,omitempty"`
	Classification Classification `json:"classification,omitempty"`
	TrackerRefs    []TrackerRef   `json:"trackerRefs,omitempty"`
}

// Disposition reports f's recorded disposition.
func (f Feature) Disposition() Disposition {
	switch {
	case f.Initiative != "" && f.Classification != "":
		return DispositionConflict
	case f.Initiative != "":
		return DispositionInitiative
	case f.Classification == ClassificationOperational:
		return DispositionOperational
	}
	return DispositionNone
}

// Validate checks structure and that f has exactly one disposition. Phase
// resolution within the initiative belongs to the roadmap service.
func (f Feature) Validate() error {
	var p problems
	f.validate("", &p)
	return p.err()
}

func (f Feature) validate(prefix string, p *problems) {
	if !f.ID.Valid() {
		p.add(join(prefix, "id"), "want F-<n>, got %q", f.ID)
	}
	if !ValidRepoPath(f.Path) {
		p.add(join(prefix, "path"), "want clean repository-relative path, got %q", f.Path)
	}
	if f.Classification != "" && f.Classification != ClassificationOperational {
		p.add(join(prefix, "classification"), "invalid classification %q", f.Classification)
	}
	if f.Initiative != "" && !initiativeIDPattern.MatchString(f.Initiative) {
		p.add(join(prefix, "initiative"), "want I-<n>, got %q", f.Initiative)
	}
	switch f.Disposition() {
	case DispositionNone:
		p.add(prefix, "requires an initiative association or operational classification")
	case DispositionConflict:
		p.add(prefix, "has both an initiative association and a classification")
	}
	if len(f.Phases) > 0 && f.Initiative == "" {
		p.add(join(prefix, "phases"), "phase allocations require an initiative")
	}
	for i, ph := range f.Phases {
		if !phaseIDPattern.MatchString(ph) {
			p.add(index(join(prefix, "phases"), i), "want P-<n>, got %q", ph)
		}
	}
	for i, r := range f.TrackerRefs {
		r.validate(index(join(prefix, "trackerRefs"), i), p)
	}
}

// SourceKind classifies the authoritative source of directly supplied work.
type SourceKind string

const (
	SourceTask        SourceKind = "task"
	SourceTicket      SourceKind = "ticket"
	SourceDocument    SourceKind = "document"
	SourceInstruction SourceKind = "instruction"
)

// Valid reports whether k is a defined source kind.
func (k SourceKind) Valid() bool {
	switch k {
	case SourceTask, SourceTicket, SourceDocument, SourceInstruction:
		return true
	}
	return false
}

// SourceRef references an authoritative request or source artifact.
type SourceRef struct {
	Kind   SourceKind `json:"kind"`
	Ref    string     `json:"ref"`
	Digest string     `json:"digest,omitempty"`
}

func (s SourceRef) validate(prefix string, p *problems) {
	if !s.Kind.Valid() {
		p.add(join(prefix, "kind"), "invalid source kind %q", s.Kind)
	}
	if s.Ref == "" {
		p.add(join(prefix, "ref"), "required")
	}
	if s.Digest != "" && !ValidDigest(s.Digest) {
		p.add(join(prefix, "digest"), "want sha256:<64 hex>")
	}
}

// ReconcileResult records why the last reconciliation attempt left an entry
// unresolved.
type ReconcileResult string

const (
	ReconcileOffline      ReconcileResult = "offline"
	ReconcileUnauthorized ReconcileResult = "unauthorized"
	ReconcileAmbiguous    ReconcileResult = "ambiguous"
	ReconcileConflict     ReconcileResult = "conflict"
	ReconcileIncomplete   ReconcileResult = "incomplete"
	ReconcileNoMatch      ReconcileResult = "no_match"
)

// Valid reports whether r is a defined result.
func (r ReconcileResult) Valid() bool {
	switch r {
	case ReconcileOffline, ReconcileUnauthorized, ReconcileAmbiguous,
		ReconcileConflict, ReconcileIncomplete, ReconcileNoMatch:
		return true
	}
	return false
}

// PendingReconciliation records a directly supplied feature that lacks an
// authoritative initiative association. It is keyed by Feature for
// idempotency, persists independently of Factory jobs, is neither an
// initiative association nor an operational classification, and never blocks
// otherwise authorized publication by itself.
type PendingReconciliation struct {
	SchemaVersion int             `json:"schemaVersion"`
	Feature       FeatureID       `json:"feature"`
	Source        SourceRef       `json:"source"`
	RecordedAt    time.Time       `json:"recordedAt"`
	Attempts      int             `json:"attempts,omitempty"`
	LastAttemptAt *time.Time      `json:"lastAttemptAt,omitempty"`
	LastResult    ReconcileResult `json:"lastResult,omitempty"`
}

// Validate checks the entry's structure.
func (r PendingReconciliation) Validate() error {
	var p problems
	checkVersion(&p, r.SchemaVersion)
	if !r.Feature.Valid() {
		p.add("feature", "want F-<n>, got %q", r.Feature)
	}
	r.Source.validate("source", &p)
	if r.RecordedAt.IsZero() {
		p.add("recordedAt", "required")
	}
	if r.Attempts < 0 {
		p.add("attempts", "must not be negative")
	}
	if r.LastResult != "" && !r.LastResult.Valid() {
		p.add("lastResult", "invalid result %q", r.LastResult)
	}
	return p.err()
}

// ValidRepoPath reports whether s is a clean, forward-slash,
// repository-relative path that does not escape the repository.
func ValidRepoPath(s string) bool {
	if s == "" || strings.Contains(s, `\`) || strings.HasPrefix(s, "/") {
		return false
	}
	if len(s) >= 2 && s[1] == ':' { // Windows drive letter
		return false
	}
	if path.Clean(s) != s || s == "." {
		return false
	}
	return s != ".." && !strings.HasPrefix(s, "../")
}
