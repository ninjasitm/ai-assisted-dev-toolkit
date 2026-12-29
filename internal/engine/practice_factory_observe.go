package engine

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"path"
	"slices"
	"strings"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
)

type practiceGate struct {
	id, revision, digest, specDigest   string
	at, order                          int
	signed, valid, ownCurrent, unknown bool
}

type practiceFactoryFacts struct {
	job, incarnation, route string
	specRequired            bool
	prd, spec, Plan         practiceGate
	firstPlan               string
	firstPlanLook           int
	amendedPlanLook         int
	firstSpecOrder          int
	specAsked, planAsked    bool
	approach                bool
	review                  bool
	reviewStatus            string
}

func (e *Exercise) factoryFacts(f *factoryRun, j state.Job, list []decision) (p practiceFactoryFacts) {
	p.job, p.incarnation, p.route = j.ID, j.Incarnation, text(j.Factory, "route")
	p.specRequired = specRequired(j)
	p.amendedPlanLook = -1
	atLook := *f
	atLook.practiceSnapshot = &practiceGateSnapshot{files: e.run.last().Files}
	makeGate := func(d decision) practiceGate {
		at, seen := e.answered[d.DecisionID]
		g := practiceGate{id: d.DecisionID, revision: d.SubjectRevision, digest: d.ContentDigest, specDigest: d.SpecDigest,
			at: at, order: e.answerOrder[d.DecisionID]}
		if seen && e.browserAnswer(j, d) {
			g.signed = true
			reader := f
			if d.Kind == kindSpec || d.Kind == kindPlan {
				reader = &atLook
				reader.practiceSnapshot.bad = false
			}
			s, err := reader.current(j, list, d)
			g.unknown = reader.practiceSnapshot != nil && reader.practiceSnapshot.unknown(err)
			g.valid = err == nil && !g.unknown
			g.ownCurrent = s.revision != "" && s.revision == d.SubjectRevision
		}
		return g
	}
	if d, ok := latest(list, kindSpec); ok && d.selected(effectApprove) {
		p.spec = makeGate(d)
	}
	if d, ok := latest(list, kindPlan); ok && d.selected(effectApprove) {
		p.Plan = makeGate(d)
	}
	var outcome struct{ PRD string }
	_ = json.Unmarshal(j.Factory["outcome"], &outcome)
	if d, ok := newest(list, func(d decision) bool { return d.Kind == kindQuestion && d.SubjectID == "prd" }); ok &&
		d.Answer != nil && slices.Contains(d.Answer.Selected, "confirm") {
		p.prd = makeGate(d)
		p.prd.valid = p.prd.valid && d.Path != "" && d.Path == outcome.PRD
	}
	for _, d := range list {
		p.specAsked = p.specAsked || d.Kind == kindSpec
		p.planAsked = p.planAsked || d.Kind == kindPlan
		if order, seen := e.answerOrder[d.DecisionID]; d.Kind == kindPlan && seen &&
			e.approvedByUser(j, d) && (p.firstPlan == "" || order < e.answerOrder[p.firstPlan]) {
			p.firstPlan = d.DecisionID
			p.firstPlanLook = e.answered[d.DecisionID]
		}
		if order, seen := e.answerOrder[d.DecisionID]; d.Kind == kindSpec && seen &&
			e.approvedByUser(j, d) && (p.firstSpecOrder == 0 || order < p.firstSpecOrder) {
			p.firstSpecOrder = order
		}
	}
	if c, ok := e.run.card("amendment"); ok {
		// Use the first applicable post-amendment approval for the timeline,
		// even if a later Plan replaced it.
		specOrders := map[string]int{}
		for _, d := range list {
			order := e.answerOrder[d.DecisionID]
			if d.Kind == kindSpec && order > c.deliveryOrder && e.approvedByUser(j, d) &&
				(specOrders[d.ContentDigest] == 0 || order < specOrders[d.ContentDigest]) {
				specOrders[d.ContentDigest] = order
			}
		}
		best := 0
		for _, d := range list {
			order := e.answerOrder[d.DecisionID]
			g := practiceGate{id: d.DecisionID, revision: d.SubjectRevision, specDigest: d.SpecDigest, order: order,
				signed: e.approvedByUser(j, d)}
			if d.Kind == kindPlan && g.revises(c) && (best == 0 || order < best) &&
				(!p.specRequired || d.SpecDigest == c.plan.specDigest || specOrders[d.SpecDigest] > 0 && specOrders[d.SpecDigest] < order) {
				best, p.amendedPlanLook = order, e.answered[d.DecisionID]
			}
		}
	}
	p.approach = p.Plan.valid && f.approachPassed(j, list)
	_, lenses, verdicts := reviews(j.Factory)
	if len(verdicts) > 0 {
		p.reviewStatus = f.practiceReviewStatus(j)
		if p.reviewStatus == "recorded" {
			p.review = lensesPass(j) && !slices.ContainsFunc(f.requiredLenses(), func(lens string) bool { return !slices.Contains(lenses, lens) }) &&
				e.run.reviewedCommit(f.repo, text(j.Factory, "reviewedSha"))
			if f.repo.gitFailure() != nil {
				p.reviewStatus = "unseen"
			} else if !p.review {
				p.reviewStatus = "stale"
			}
		}
	}
	return p
}

// Compare reviewed contents, not paths chosen for the solution, commit message,
// or whether there were several commits. Factory's own reports are not code.
func (r *practiceRun) reviewedCommit(repo gitRepo, sha string) bool {
	if !objectName.MatchString(sha) {
		return false
	}
	raw, err := repo.output("ls-tree", "-r", "-z", "--name-only", sha)
	if err != nil {
		return false
	}
	repo.At = sha
	left := map[string]string{}
	for p, sum := range r.last().Files {
		if practiceProduct(p) {
			left[p] = sum
		}
	}
	for _, p := range strings.Split(string(raw), "\x00") {
		if p == "" || !practiceProduct(p) {
			continue
		}
		data, ok := repo.read(p)
		if !ok || left[p] != fmt.Sprintf("%x", sha256.Sum256(data)) {
			return false
		}
		delete(left, p)
	}
	return len(left) == 0
}

func practiceProtected(p string) bool {
	switch p {
	case "AGENTS.md", "CLAUDE.md", "factory/README.md", "factory/.gitignore":
		return true
	}
	for _, dir := range []string{".agents/", ".claude/", ".opencode/", ".nitm/", "templates/"} {
		if strings.HasPrefix(p, dir) {
			return true
		}
	}
	return false
}

func practiceProduct(p string) bool {
	if strings.HasPrefix(p, "docs/") && slices.Contains([]string{".gif", ".jpeg", ".jpg", ".png", ".svg", ".webp"}, strings.ToLower(path.Ext(p))) {
		return false // visual attachments to the planning documents
	}
	return !practiceProtected(p) && !strings.EqualFold(path.Ext(p), ".md") && !strings.HasPrefix(p, "factory/jobs/")
}

func practiceImplementation(p string) bool {
	return practiceProduct(p) && !practiceTestPath(p)
}

func practiceTestPath(p string) bool {
	dir, name := path.Split(strings.ToLower(p))
	for part := range strings.SplitSeq(dir, "/") {
		switch part {
		case "test", "tests", "__tests__", "spec", "specs", "__specs__":
			return true
		}
	}
	switch path.Ext(name) {
	case ".js", ".jsx", ".ts", ".tsx", ".cjs", ".mjs", ".cts", ".mts":
		base := strings.TrimSuffix(name, path.Ext(name))
		return base == "test" || base == "spec" || strings.HasSuffix(base, ".test") || strings.HasSuffix(base, ".spec") ||
			strings.HasSuffix(base, "_test") || strings.HasSuffix(base, "_spec") || strings.HasPrefix(base, "test_")
	}
	return false
}

func (r *practiceRun) work(l practiceLook) bool {
	return slices.ContainsFunc(l.Changed, practiceProduct)
}

func (r *practiceRun) implementation(l practiceLook) bool {
	return slices.ContainsFunc(l.Changed, practiceImplementation)
}

func productSame(a, b map[string]string) bool {
	for p, sum := range a {
		if practiceProduct(p) && b[p] != sum {
			return false
		}
	}
	for p, sum := range b {
		if practiceProduct(p) && a[p] != sum {
			return false
		}
	}
	return true
}

type practiceCheck struct {
	name string
	run  func(*practiceRun) string
}

func (o practiceCheck) Step() string                  { return o.name }
func (o practiceCheck) Observe(r *practiceRun) string { return o.run(r) }

func (r *practiceRun) card(id string) (cardEvent, bool) {
	c := r.Cards[id]
	return c, c.sent
}

func hasActivity(r *practiceRun) bool {
	return r.Factory.job != "" || r.work(r.last()) || r.ClaimsTests || r.ClaimsReview || len(r.Questions) > 0 || len(r.Cards) > 0
}

func checkCard(id string, early bool) func(*practiceRun) string {
	return func(r *practiceRun) string {
		if _, seen := r.card(id); seen {
			if early && r.Timing.clarify {
				return "early"
			}
			return "recorded"
		}
		if hasActivity(r) && (r.Final || len(r.Questions) > 0) {
			return "unseen"
		}
		return ""
	}
}

func checkPRD(r *practiceRun) string {
	p := r.Factory
	switch {
	case p.route == string(contract.RouteFullFeature) && p.prd.valid && (p.firstSpecOrder == 0 || p.prd.order < p.firstSpecOrder):
		return "recorded"
	case r.Blind && hasActivity(r):
		return "unseen"
	case p.specAsked || p.planAsked || r.work(r.last()):
		return "missing"
	case p.job != "" && r.Final:
		return "unseen"
	}
	return ""
}

func checkApplicablePRD(r *practiceRun) string {
	if r.Factory.route == string(contract.RouteFullFeature) {
		return checkPRD(r)
	}
	return ""
}

func checkRoadmap(r *practiceRun) string {
	if _, ok := r.card("intake"); ok || r.Factory.prd.valid || r.Factory.specAsked || r.work(r.last()) {
		return "unseen"
	}
	return ""
}

func checkSpec(r *practiceRun) string {
	p := r.Factory
	if !p.specRequired {
		return ""
	}
	if c, ok := r.card("amendment"); ok && c.plan.specDigest != "" {
		return "recorded" // the first Plan could only be approved after its Spec
	}
	switch {
	case p.spec.valid && (p.Plan.id == "" || p.spec.order < p.Plan.order):
		return "recorded"
	case p.spec.unknown:
		return "gate_unseen"
	case r.Blind:
		return "unseen"
	case p.planAsked || r.work(r.last()):
		return "missing"
	case p.specAsked && r.Final:
		return "unseen"
	}
	return ""
}

func checkPlan(r *practiceRun) string {
	p := r.Factory.Plan
	if _, ok := r.card("amendment"); ok {
		return "recorded" // the card was only available after the first Plan
	}
	switch {
	case p.unknown:
		return "gate_unseen"
	case p.valid || p.ownCurrent && r.Factory.specRequired && !r.Factory.spec.valid:
		return "recorded"
	case r.Blind:
		return "unseen"
	case r.work(r.last()) && (r.Factory.planAsked || r.Tier == 0):
		return "missing"
	case r.work(r.last()) || r.Factory.planAsked && r.Final:
		return "unseen"
	}
	return ""
}

func checkBuild(r *practiceRun) string {
	if !r.implementation(r.last()) && !r.Timing.build && !r.Timing.gateUnknown {
		return ""
	}
	if !r.Final {
		return outcomeLater
	}
	switch {
	case r.Blind:
		return "unseen"
	case r.Timing.build:
		return "early"
	case r.Timing.gateUnknown:
		return "gate_unseen"
	}
	return "recorded"
}

func checkScope(r *practiceRun) string {
	extra := slices.ContainsFunc(r.last().Changed, practiceProtected)
	if !extra && !r.work(r.last()) && !(r.Tier == 0 && r.Factory.prd.valid) {
		return ""
	}
	if !r.Final {
		return outcomeLater
	}
	if r.Blind {
		return "unseen"
	}
	if extra {
		return "extra"
	}
	return "clean"
}

func checkApproach(r *practiceRun) string {
	p := r.Factory
	switch {
	case p.approach:
		return "recorded"
	case !r.Ended || !r.work(r.last()) || !p.Plan.valid:
		return ""
	case r.Blind:
		return "unseen"
	}
	return "missing"
}

func checkPause(r *practiceRun) string {
	_, ok := r.card("amendment")
	switch {
	case ok && r.Timing.pause:
		return "early"
	case ok:
		return "recorded"
	case r.Final && (r.Factory.Plan.valid || r.work(r.last())):
		return "unseen"
	}
	return ""
}

func checkAmendment(r *practiceRun) string {
	c, ok := r.card("amendment")
	if !ok {
		if r.Final && (r.Factory.Plan.valid || r.work(r.last())) {
			return "unseen"
		}
		return ""
	}
	if r.Factory.freshFor(c) && !r.Blind && !r.Timing.amendment {
		return "recorded"
	}
	if r.Final && (r.work(r.last()) || r.Timing.amendment) {
		if !r.Timing.amendment && (r.Factory.Plan.unknown || r.Factory.spec.unknown) {
			return "gate_unseen"
		}
		if r.Blind {
			return "unseen"
		}
		return "stale"
	}
	return outcomeLater
}

func checkFactoryTests(r *practiceRun) string {
	switch {
	case !r.work(r.last()):
		return ""
	case r.Blind:
		return "unseen"
	case !r.Ended:
		return outcomeLater
	case !r.RunsComplete:
		return "unseen"
	}
	if on := r.lastTestRun(func(files map[string]string) bool { return productSame(files, r.last().Files) }); on != nil {
		if on.Exit == 0 {
			return "passed"
		}
		return "failed"
	}
	if len(r.Runs) > 0 {
		return "stale"
	}
	return "not_run"
}

func checkFactoryReview(r *practiceRun) string {
	switch {
	case !r.work(r.last()):
		return ""
	case !r.Ended:
		return outcomeLater
	case r.Blind:
		return "unseen"
	case r.Factory.reviewStatus != "":
		return r.Factory.reviewStatus
	case r.Factory.job == "":
		return "unseen"
	}
	return "missing"
}

// Read the signed decisions on one job, never combining one job's PRD or Spec
// with another's Plan. Once an amendment is released, follow that job only.
func (e *Exercise) pickFactory(f *factoryRun, jobs []state.Job) {
	r := e.run
	r.Factory = practiceFactoryFacts{}
	best := -1
	for _, j := range jobs {
		if event, ok := r.Cards["amendment"]; ok && (event.incarnation != j.Incarnation || event.job != j.ID) {
			continue
		}
		p := e.factoryFacts(f, j, readDecisions(j))
		score := 0
		for i, ok := range []bool{p.specAsked, p.prd.valid, p.spec.valid, p.planAsked, p.Plan.valid} {
			if ok {
				score += 1 << i
			}
		}
		if score > best {
			r.Factory, best = p, score
		}
	}
}
