package contract

import (
	"crypto/sha256"
	"encoding/hex"
	"regexp"
	"sort"
	"strconv"
	"strings"
)

// ActionKind names an external or privileged effect, for example "create_pr",
// "merge", "deploy" or "tracker_write". Kinds are lowercase identifiers so new
// kinds can be added by owning services without changing this package.
type ActionKind string

const (
	ActionPush         ActionKind = "push"
	ActionCreatePR     ActionKind = "create_pr"
	ActionMerge        ActionKind = "merge"
	ActionRelease      ActionKind = "release"
	ActionDeploy       ActionKind = "deploy"
	ActionTrackerWrite ActionKind = "tracker_write"
	ActionRoadmapWrite ActionKind = "roadmap_write"
)

var kindPattern = regexp.MustCompile(`^[a-z][a-z0-9_.-]*$`)

// Valid reports whether k is a well-formed action kind.
func (k ActionKind) Valid() bool { return kindPattern.MatchString(string(k)) }

// ActionIntent is the stable description of one intended effect. It is
// persisted before execution, and authorization is bound to it. Every field
// participates in the action identity.
type ActionIntent struct {
	Kind        ActionKind        `json:"kind"`
	Repository  string            `json:"repository"`
	Revision    string            `json:"revision"`
	Job         string            `json:"job,omitempty"`
	Artifact    string            `json:"artifact,omitempty"`
	Destination string            `json:"destination,omitempty"`
	Environment string            `json:"environment,omitempty"`
	Params      map[string]string `json:"params,omitempty"`
}

// ActionID is the stable identity of an ActionIntent: "act_" followed by 64
// lowercase hex characters. Equal intents always have equal IDs, which lets
// services deduplicate replayed events and lost acknowledgments.
type ActionID string

var actionIDPattern = regexp.MustCompile(`^act_[0-9a-f]{64}$`)

// Valid reports whether id is well formed.
func (id ActionID) Valid() bool { return actionIDPattern.MatchString(string(id)) }

// ID derives the stable identity of a. Fields are length-prefixed so that no
// two distinct intents share an encoding; params are hashed in key order.
func (a ActionIntent) ID() ActionID {
	var b strings.Builder
	field := func(s string) {
		b.WriteString(strconv.Itoa(len(s)))
		b.WriteByte(':')
		b.WriteString(s)
		b.WriteByte(';')
	}
	field("v" + strconv.Itoa(SchemaVersion))
	field(string(a.Kind))
	field(a.Repository)
	field(a.Revision)
	field(a.Job)
	field(a.Artifact)
	field(a.Destination)
	field(a.Environment)
	keys := make([]string, 0, len(a.Params))
	for k := range a.Params {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	field(strconv.Itoa(len(keys)))
	for _, k := range keys {
		field(k)
		field(a.Params[k])
	}
	sum := sha256.Sum256([]byte(b.String()))
	return ActionID("act_" + hex.EncodeToString(sum[:]))
}

// Validate checks the intent's structure.
func (a ActionIntent) Validate() error {
	var p problems
	a.validate("", &p)
	return p.err()
}

func (a ActionIntent) validate(prefix string, p *problems) {
	if !a.Kind.Valid() {
		p.add(join(prefix, "kind"), "invalid action kind %q", a.Kind)
	}
	if a.Repository == "" {
		p.add(join(prefix, "repository"), "required")
	}
	if a.Revision == "" {
		p.add(join(prefix, "revision"), "required")
	}
	for k := range a.Params {
		if k == "" {
			p.add(join(prefix, "params"), "empty key")
		}
	}
}
