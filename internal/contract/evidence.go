package contract

import (
	"crypto/sha256"
	"encoding/hex"
	"regexp"
	"strconv"
	"strings"
)

// EvidenceKind classifies an evidence record.
type EvidenceKind string

const (
	EvidenceTest         EvidenceKind = "test"
	EvidenceVerification EvidenceKind = "verification"
	EvidenceReview       EvidenceKind = "review"
	EvidenceApproval     EvidenceKind = "approval"
	EvidenceOperation    EvidenceKind = "operation"
	EvidenceArtifact     EvidenceKind = "artifact"
	EvidenceRequest      EvidenceKind = "request"
)

// Valid reports whether k is a defined evidence kind.
func (k EvidenceKind) Valid() bool {
	switch k {
	case EvidenceTest, EvidenceVerification, EvidenceReview, EvidenceApproval,
		EvidenceOperation, EvidenceArtifact, EvidenceRequest:
		return true
	}
	return false
}

// EvidenceRef points at evidence without embedding it. Ref is a
// repository-relative path or a URI. Digest, when present, binds the reference
// to exact content ("sha256:<hex>").
type EvidenceRef struct {
	ID       string       `json:"id"`
	Kind     EvidenceKind `json:"kind"`
	Ref      string       `json:"ref"`
	Digest   string       `json:"digest,omitempty"`
	Revision string       `json:"revision,omitempty"`
}

var (
	digestPattern     = regexp.MustCompile(`^sha256:[0-9a-f]{64}$`)
	evidenceIDPattern = regexp.MustCompile(`^ev_[0-9a-f]{64}$`)
)

// Digest returns the content digest of b in "sha256:<hex>" form.
func Digest(b []byte) string {
	sum := sha256.Sum256(b)
	return "sha256:" + hex.EncodeToString(sum[:])
}

// ValidDigest reports whether d is a well-formed digest.
func ValidDigest(d string) bool { return digestPattern.MatchString(d) }

// NewEvidenceRef builds a reference whose ID is derived from its kind, ref,
// digest and revision, so the same evidence always has the same ID.
func NewEvidenceRef(kind EvidenceKind, ref, digest, revision string) EvidenceRef {
	e := EvidenceRef{Kind: kind, Ref: ref, Digest: digest, Revision: revision}
	e.ID = e.DerivedID()
	return e
}

// DerivedID computes the stable ID for e's content fields.
func (e EvidenceRef) DerivedID() string {
	var b strings.Builder
	for _, s := range []string{string(e.Kind), e.Ref, e.Digest, e.Revision} {
		b.WriteString(strconv.Itoa(len(s)))
		b.WriteByte(':')
		b.WriteString(s)
		b.WriteByte(';')
	}
	sum := sha256.Sum256([]byte(b.String()))
	return "ev_" + hex.EncodeToString(sum[:])
}

// Validate checks structure and that ID matches the derived identity.
func (e EvidenceRef) Validate() error {
	var p problems
	e.validate("", &p)
	return p.err()
}

func (e EvidenceRef) validate(prefix string, p *problems) {
	if !evidenceIDPattern.MatchString(e.ID) {
		p.add(join(prefix, "id"), "malformed evidence id")
	} else if e.ID != e.DerivedID() {
		p.add(join(prefix, "id"), "does not match content fields")
	}
	if !e.Kind.Valid() {
		p.add(join(prefix, "kind"), "invalid evidence kind %q", e.Kind)
	}
	if e.Ref == "" {
		p.add(join(prefix, "ref"), "required")
	}
	if e.Digest != "" && !ValidDigest(e.Digest) {
		p.add(join(prefix, "digest"), "want sha256:<64 hex>")
	}
}
