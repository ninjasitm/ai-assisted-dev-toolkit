package contract

import (
	"bytes"
	"errors"
	"strings"
	"testing"
	"time"
)

var t0 = time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)

func wantProblem(t *testing.T, err error, field, substr string) {
	t.Helper()
	var ve *ValidationError
	if !errors.As(err, &ve) {
		t.Fatalf("want ValidationError with %s, got %v", field, err)
	}
	for _, p := range ve.Problems {
		if p.Field == field && strings.Contains(p.Message, substr) {
			return
		}
	}
	t.Fatalf("no problem %s ~ %q in %v", field, substr, ve.Problems)
}

func TestExitCodesAreStable(t *testing.T) {
	cases := []struct {
		o    Outcome
		code ExitCode
	}{
		{OutcomeOK, 0}, {OutcomeFailure, 1}, {OutcomeWaiting, 2},
		{OutcomeDecisionRequired, 3}, {OutcomeRefused, 4},
	}
	for _, c := range cases {
		if got := c.o.ExitCode(); got != c.code {
			t.Errorf("%s: exit %d, want %d", c.o, got, c.code)
		}
		if got := c.code.Outcome(); got != c.o {
			t.Errorf("exit %d: outcome %s, want %s", c.code, got, c.o)
		}
		if !c.o.Valid() || !c.code.Valid() {
			t.Errorf("%s/%d should be valid", c.o, c.code)
		}
	}
	if Outcome("bogus").ExitCode() != ExitFailure {
		t.Error("unknown outcome must fail closed with exit 1")
	}
	if ExitCode(5).Valid() || ExitCode(-1).Valid() {
		t.Error("only 0-4 are defined")
	}
}

func intent() ActionIntent {
	return ActionIntent{
		Kind: ActionDeploy, Repository: "github.com/o/r", Revision: "abc123",
		Job: "job-1", Destination: "prod", Environment: "production",
		Params: map[string]string{"b": "2", "a": "1"},
	}
}

func TestActionIDDeterministicAndSensitive(t *testing.T) {
	a := intent()
	id := a.ID()
	if !id.Valid() {
		t.Fatalf("malformed id %q", id)
	}
	b := intent()
	b.Params = map[string]string{"a": "1", "b": "2"}
	if b.ID() != id {
		t.Error("param order must not affect identity")
	}
	mutations := []func(*ActionIntent){
		func(x *ActionIntent) { x.Kind = ActionMerge },
		func(x *ActionIntent) { x.Repository = "github.com/o/other" },
		func(x *ActionIntent) { x.Revision = "def456" },
		func(x *ActionIntent) { x.Job = "job-2" },
		func(x *ActionIntent) { x.Artifact = "dist.tgz" },
		func(x *ActionIntent) { x.Destination = "staging" },
		func(x *ActionIntent) { x.Environment = "staging" },
		func(x *ActionIntent) { x.Params["a"] = "9" },
		func(x *ActionIntent) { delete(x.Params, "b") },
	}
	for i, m := range mutations {
		x := intent()
		m(&x)
		if x.ID() == id {
			t.Errorf("mutation %d did not change identity", i)
		}
	}
	// Length prefixing prevents field-boundary collisions.
	c := ActionIntent{Kind: "k", Repository: "ab", Revision: "c"}
	d := ActionIntent{Kind: "k", Repository: "a", Revision: "bc"}
	if c.ID() == d.ID() {
		t.Error("field boundary collision")
	}
}

func TestActionIntentValidate(t *testing.T) {
	if err := intent().Validate(); err != nil {
		t.Fatal(err)
	}
	err := ActionIntent{Kind: "Bad Kind"}.Validate()
	wantProblem(t, err, "kind", "invalid")
	wantProblem(t, err, "repository", "required")
	wantProblem(t, err, "revision", "required")
}

func TestEvidenceIdentity(t *testing.T) {
	d := Digest([]byte("report"))
	e := NewEvidenceRef(EvidenceTest, "test/out.json", d, "abc")
	if err := e.Validate(); err != nil {
		t.Fatal(err)
	}
	if NewEvidenceRef(EvidenceTest, "test/out.json", d, "abc").ID != e.ID {
		t.Error("evidence id not stable")
	}
	tampered := e
	tampered.Digest = Digest([]byte("other"))
	wantProblem(t, tampered.Validate(), "id", "does not match")
	bad := NewEvidenceRef(EvidenceTest, "x", "md5:00", "")
	wantProblem(t, bad.Validate(), "digest", "sha256")
}

func pass(gate Gate) Approval {
	return Approval{
		Kind: ApprovalIndependentVerdict, Gate: gate, Verdict: VerdictPass,
		Subject: "docs/features/x/spec.md", SubjectRevision: "r1",
		Actor: "reviewer-session", Producer: "builder-session", RecordedAt: t0,
	}
}

func TestApprovalValidate(t *testing.T) {
	if err := pass(GateSpecFit).Validate(); err != nil {
		t.Fatal(err)
	}
	self := pass(GateImplementation)
	self.Actor = self.Producer
	wantProblem(t, self.Validate(), "actor", "self-review")

	noGate := pass("")
	wantProblem(t, noGate.Validate(), "gate", "valid gate")

	noProducer := pass(GatePlanFit)
	noProducer.Producer = ""
	wantProblem(t, noProducer.Validate(), "producer", "requires the subject's producer")

	conf := Approval{Kind: ApprovalArtifactConfirmation, Verdict: VerdictPass,
		Subject: "plan.md", SubjectRevision: "r1", Actor: "operator", RecordedAt: t0}
	wantProblem(t, conf.Validate(), "verdict", "only independent")

	wantProblem(t, Approval{Kind: ApprovalAcceptance}.Validate(), "subjectRevision", "required")
}

func TestGrantValidate(t *testing.T) {
	g := Grant{SchemaVersion: 1, ID: "g1", Issuer: "operator",
		Scope:    GrantScope{Action: ActionDeploy, Repository: "github.com/o/r"},
		IssuedAt: t0, ExpiresAt: t0.Add(time.Hour)}
	if err := g.Validate(); err != nil {
		t.Fatal(err)
	}
	g.ExpiresAt = t0
	wantProblem(t, g.Validate(), "expiresAt", "after")
}

func decision(o Outcome, kinds ...BlockerKind) Decision {
	d := Decision{SchemaVersion: 1, Job: JobRef{ID: "job-1", Revision: "3"}, State: "build", Outcome: o}
	for i, k := range kinds {
		d.Blockers = append(d.Blockers, Blocker{ID: string(rune('a' + i)), Kind: k, Message: "m"})
	}
	return d
}

func TestDecisionOutcomeRequiresMatchingBlocker(t *testing.T) {
	ok := []Decision{
		decision(OutcomeOK),
		decision(OutcomeOK, BlockerExternalPrerequisite), // unaffected work continues
		decision(OutcomeFailure, BlockerValidation),
		decision(OutcomeWaiting, BlockerExternalPrerequisite),
		decision(OutcomeDecisionRequired, BlockerHumanDecision),
		decision(OutcomeDecisionRequired, BlockerAuthorization),
		decision(OutcomeRefused, BlockerRefused),
	}
	for _, d := range ok {
		if err := d.Validate(); err != nil {
			t.Errorf("%s: %v", d.Outcome, err)
		}
	}
	bad := []Decision{
		decision(OutcomeWaiting),
		decision(OutcomeWaiting, BlockerHumanDecision), // waiting vs decision distinguishable
		decision(OutcomeDecisionRequired, BlockerExternalPrerequisite),
		decision(OutcomeRefused, BlockerAuthorization),
		decision(OutcomeFailure),
	}
	for _, d := range bad {
		wantProblem(t, d.Validate(), "blockers", "requires a matching blocker")
	}
}

func TestDecisionNextActionIdentity(t *testing.T) {
	in := intent()
	d := decision(OutcomeOK)
	d.NextActions = []NextAction{{Name: "deploy", Intent: &in, ActionID: in.ID()}}
	if err := d.Validate(); err != nil {
		t.Fatal(err)
	}
	d.NextActions[0].ActionID = ActionIntent{Kind: "x", Repository: "r", Revision: "v"}.ID()
	wantProblem(t, d.Validate(), "nextActions[0].actionId", "does not match")
}

func TestDecisionBound(t *testing.T) {
	d := decision(OutcomeOK)
	for i := 0; i < MaxListItems+5; i++ {
		d.Questions = append(d.Questions, "q")
	}
	wantProblem(t, d.Validate(), "questions", "exceeds bound")
	d.Bound()
	if len(d.Questions) != MaxListItems || d.Omitted == nil || d.Omitted.Questions != 5 {
		t.Fatalf("bound: len=%d omitted=%+v", len(d.Questions), d.Omitted)
	}
	if err := d.Validate(); err != nil {
		t.Fatal(err)
	}
	small := decision(OutcomeOK)
	small.Bound()
	if small.Omitted != nil {
		t.Error("no omission expected")
	}
}

func TestDecisionCodecRoundTrip(t *testing.T) {
	d := decision(OutcomeWaiting, BlockerExternalPrerequisite)
	d.Evidence = []EvidenceRef{NewEvidenceRef(EvidenceTest, "t.json", "", "abc")}
	var a, b bytes.Buffer
	if err := Encode(&a, d); err != nil {
		t.Fatal(err)
	}
	if err := Encode(&b, d); err != nil {
		t.Fatal(err)
	}
	if a.String() != b.String() {
		t.Error("encoding not deterministic")
	}
	var got Decision
	if err := Decode(strings.NewReader(a.String()), &got); err != nil {
		t.Fatal(err)
	}
	if got.ExitCode() != ExitWaiting {
		t.Errorf("exit %d", got.ExitCode())
	}
}

func TestDecodeRefusals(t *testing.T) {
	var d Decision
	cases := map[string]string{
		"missing version": `{"job":{"id":"j"}}`,
		"future version":  `{"schemaVersion":2}`,
	}
	for name, in := range cases {
		if err := Decode(strings.NewReader(in), &d); !errors.Is(err, ErrUnsupportedVersion) {
			t.Errorf("%s: want ErrUnsupportedVersion, got %v", name, err)
		}
	}
	valid := `{"schemaVersion":1,"job":{"id":"j","revision":"1"},"state":"s","outcome":"ok"}`
	if err := Decode(strings.NewReader(valid), &d); err != nil {
		t.Fatal(err)
	}
	if err := Decode(strings.NewReader(strings.Replace(valid, `"ok"`, `"ok","extra":1`, 1)), &d); err == nil {
		t.Error("unknown field accepted")
	}
	if err := Decode(strings.NewReader(valid+valid), &d); err == nil {
		t.Error("trailing document accepted")
	}
	if err := Encode(&bytes.Buffer{}, Decision{}); err == nil {
		t.Error("invalid decision encoded")
	}
}

// specExample is the normative roadmap example from Specification Revision 6.
const specExample = `{
  "schemaVersion": 1,
  "initiatives": [
    {
      "id": "I-1",
      "title": "Improve onboarding",
      "status": "active",
      "prds": ["docs/features/onboarding/prd.md"],
      "trackerRefs": [{"connection": "jira-main", "project": "ONB", "id": "10001", "key": "ONB-100"}],
      "dependsOn": [],
      "phases": [{"id": "P-1", "title": "Initial setup", "dependsOn": [], "stories": ["US-1"]}]
    }
  ],
  "features": [
    {
      "id": "F-1",
      "path": "docs/features/guided-setup",
      "initiative": "I-1",
      "phases": ["P-1"],
      "trackerRefs": [{"connection": "jira-main", "project": "ONB", "id": "10002", "key": "ONB-101"}]
    },
    {"id": "F-2", "path": "docs/features/runtime-maintenance", "classification": "operational"}
  ]
}`

func TestRoadmapSpecExample(t *testing.T) {
	var r Roadmap
	if err := Decode(strings.NewReader(specExample), &r); err != nil {
		t.Fatal(err)
	}
	if r.Features[0].Disposition() != DispositionInitiative || r.Features[1].Disposition() != DispositionOperational {
		t.Error("dispositions")
	}
	var a, b bytes.Buffer
	if err := Encode(&a, r); err != nil {
		t.Fatal(err)
	}
	var r2 Roadmap
	if err := Decode(bytes.NewReader(a.Bytes()), &r2); err != nil {
		t.Fatal(err)
	}
	if err := Encode(&b, r2); err != nil {
		t.Fatal(err)
	}
	if a.String() != b.String() {
		t.Error("roadmap round trip not stable")
	}
}

func TestRoadmapStatusesExactlyFive(t *testing.T) {
	if len(RoadmapStatuses) != 5 {
		t.Fatalf("%d statuses", len(RoadmapStatuses))
	}
	for _, s := range []RoadmapStatus{"unplanned", "pending", "done", ""} {
		if s.Valid() {
			t.Errorf("%q must not be a status", s)
		}
	}
}

func TestRoadmapMultiplePRDsRequireQualifiedStories(t *testing.T) {
	r := Roadmap{SchemaVersion: 1, Initiatives: []Initiative{{
		ID: "I-1", Title: "t", Status: StatusPlanned,
		PRDs: []string{"apps/a/prd.md", "apps/b/prd.md"},
		Phases: []Phase{{ID: "P-1", Title: "p", Stories: []StoryRef{
			"US-1", "apps/b/prd.md#US-2", "apps/c/prd.md#US-3",
		}}},
	}}}
	err := r.Validate()
	wantProblem(t, err, "initiatives[0].phases[0].stories[0]", "ambiguous")
	wantProblem(t, err, "initiatives[0].phases[0].stories[2]", "not listed")
	var ve *ValidationError
	errors.As(err, &ve)
	if len(ve.Problems) != 2 {
		t.Errorf("want exactly 2 problems, got %v", ve.Problems)
	}
}

func TestRoadmapDuplicatesAndNormalize(t *testing.T) {
	r := Roadmap{SchemaVersion: 1,
		Initiatives: []Initiative{{ID: "I-1", Title: "a", Status: StatusArchived}, {ID: "I-1", Title: "b", Status: StatusPlanned}},
		Features: []Feature{
			{ID: "F-1", Path: "apps/a/feat", Initiative: "I-1"},
			{ID: "F-1", Path: "apps/a/feat", Classification: ClassificationOperational},
		},
	}
	err := r.Validate()
	wantProblem(t, err, "initiatives[1].id", "duplicate")
	wantProblem(t, err, "features[1].id", "duplicate")
	wantProblem(t, err, "features[1].path", "duplicate")
	r.Normalize()
	var buf bytes.Buffer
	if err := Encode(&buf, Roadmap{SchemaVersion: 1}); err != nil {
		t.Fatal(err)
	}
	empty := Roadmap{SchemaVersion: 1}
	empty.Normalize()
	buf.Reset()
	if err := Encode(&buf, empty); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(buf.String(), `"initiatives": []`) || !strings.Contains(buf.String(), `"features": []`) {
		t.Errorf("normalize should emit empty collections: %s", buf.String())
	}
	if r.Initiatives[0].Phases == nil || r.Initiatives[0].PRDs == nil {
		t.Error("nested collections not normalized")
	}
}

func TestFeatureDisposition(t *testing.T) {
	wantProblem(t, Feature{ID: "F-1", Path: "a"}.Validate(), "", "requires an initiative")
	wantProblem(t, Feature{ID: "F-1", Path: "a", Initiative: "I-1", Classification: ClassificationOperational}.Validate(), "", "both")
	wantProblem(t, Feature{ID: "F-1", Path: "a", Classification: "product"}.Validate(), "classification", "invalid")
	wantProblem(t, Feature{ID: "F-1", Path: "a", Classification: ClassificationOperational, Phases: []string{"P-1"}}.Validate(), "phases", "require an initiative")
	wantProblem(t, Feature{ID: "feature-1", Path: "a", Initiative: "I-1"}.Validate(), "id", "F-<n>")
}

func TestValidRepoPath(t *testing.T) {
	for _, s := range []string{"docs/features/x", "apps/a/prd.md", "a"} {
		if !ValidRepoPath(s) {
			t.Errorf("%q should be valid", s)
		}
	}
	for _, s := range []string{"", ".", "..", "../x", "/abs", `a\b`, "C:/x", "a/../b", "a/", "./a", "a//b"} {
		if ValidRepoPath(s) {
			t.Errorf("%q should be invalid", s)
		}
	}
}

func TestTrackerIdentityIgnoresDisplayMetadata(t *testing.T) {
	a := TrackerRef{Connection: "jira-main", Project: "ONB", ID: "10002", Key: "ONB-101"}
	b := TrackerRef{Connection: "jira-main", Project: "NEW", ID: "10002", Key: "NEW-7"}
	if a.Identity() != b.Identity() {
		t.Error("rename must preserve identity")
	}
	c := a
	c.Connection = "jira-other"
	if a.Identity() == c.Identity() {
		t.Error("connection is part of identity")
	}
}

func TestPendingReconciliation(t *testing.T) {
	r := PendingReconciliation{SchemaVersion: 1, Feature: "F-9",
		Source: SourceRef{Kind: SourceTask, Ref: "docs/tasks/x.md"}, RecordedAt: t0}
	if err := r.Validate(); err != nil {
		t.Fatal(err)
	}
	r.LastResult = "linked"
	r.Attempts = -1
	err := r.Validate()
	wantProblem(t, err, "lastResult", "invalid")
	wantProblem(t, err, "attempts", "negative")
}

func TestHandoffStatesIndependent(t *testing.T) {
	h := Handoff{SchemaVersion: 1,
		Requests:   []SourceRef{{Kind: SourceInstruction, Ref: "requirements.md"}},
		Repository: "github.com/o/r", Job: JobRef{ID: "j", Revision: "4"},
		Completion: CompletionComplete, Acceptance: AcceptanceUnaccepted, Publication: PublicationPublished,
	}
	if err := h.Validate(); err != nil {
		t.Fatalf("complete, published, unaccepted must be valid: %v", err)
	}
	h.Acceptance = AcceptanceAccepted
	wantProblem(t, h.Validate(), "acceptance", "explicit acceptance approval")
	h.Approvals = []Approval{{Kind: ApprovalAcceptance, Subject: "job:j", SubjectRevision: "4", Actor: "operator", RecordedAt: t0}}
	if err := h.Validate(); err != nil {
		t.Fatal(err)
	}
	h.Completion = CompletionInProgress
	wantProblem(t, h.Validate(), "acceptance", "requires completion")
}

func TestHandoffRejectsStaleOrWrongJobAcceptance(t *testing.T) {
	if AcceptanceSubject("j") != "job:j" {
		t.Fatalf("canonical subject %q", AcceptanceSubject("j"))
	}
	base := func(subject, rev string) Handoff {
		return Handoff{SchemaVersion: 1,
			Requests:   []SourceRef{{Kind: SourceInstruction, Ref: "requirements.md"}},
			Repository: "github.com/o/r", Job: JobRef{ID: "j", Revision: "4"},
			Completion: CompletionComplete, Acceptance: AcceptanceAccepted, Publication: PublicationNone,
			Approvals: []Approval{{Kind: ApprovalAcceptance, Subject: subject, SubjectRevision: rev,
				Actor: "operator", RecordedAt: t0}},
		}
	}
	if err := base("job:j", "4").Validate(); err != nil {
		t.Fatal(err)
	}

	stale := base("job:j", "3")
	err := stale.Validate()
	wantProblem(t, err, "acceptance", "explicit acceptance approval")
	wantProblem(t, err, "approvals[0].subjectRevision", "stale")

	wrongJob := base("job:other", "4")
	err = wrongJob.Validate()
	wantProblem(t, err, "acceptance", "explicit acceptance approval")
	wantProblem(t, err, "approvals[0].subject", "wrong job")

	nonCanonical := base("j", "4")
	wantProblem(t, nonCanonical.Validate(), "approvals[0].subject", "wrong job")

	// A current acceptance does not excuse a stale one carried alongside it.
	mixed := base("job:j", "4")
	mixed.Approvals = append(mixed.Approvals, Approval{Kind: ApprovalAcceptance, Subject: "job:j",
		SubjectRevision: "2", Actor: "operator", RecordedAt: t0})
	wantProblem(t, mixed.Validate(), "approvals[1].subjectRevision", "stale")

	// Stale acceptance is rejected even when the handoff reports unaccepted.
	unaccepted := base("job:j", "3")
	unaccepted.Acceptance = AcceptanceUnaccepted
	wantProblem(t, unaccepted.Validate(), "approvals[0].subjectRevision", "stale")
}

func TestRouteAndRework(t *testing.T) {
	routes := []Route{RouteResume, RouteAmend, RouteExplore, RouteSuppliedTask, RouteFixMaintenance,
		RouteFullFeature, RouteAdjustment, RoutePlanOnly, RouteOther}
	for _, r := range routes {
		if !r.Valid() {
			t.Errorf("%s invalid", r)
		}
	}
	if Route("heuristic").Valid() || ReworkClass("other").Valid() {
		t.Error("undefined values accepted")
	}
}
