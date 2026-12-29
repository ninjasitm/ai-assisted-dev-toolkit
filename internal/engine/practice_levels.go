package engine

// What an exercise can be: its levels and requests, the project it starts from,
// and every sentence a result can say. Results are saved as the IDs here, so no
// text of a run can get into the history.

import (
	"embed"
	"slices"
)

//go:embed practice
var practiceFiles embed.FS

// ExerciseLevel is one entry of the picker.
type ExerciseLevel struct {
	Tier    int              `json:"tier"`
	Name    string           `json:"name"`
	Time    []ExerciseTime   `json:"time"`
	Also    string           `json:"also,omitempty"`
	Choices []ExercisePrompt `json:"choices"`
	Closed  bool             `json:"closed,omitempty"` // cannot be started yet
}

// ExercisePrompt is one request. A changed wording needs a new ID.
type ExercisePrompt struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Text string `json:"prompt"`
}

// ExerciseTime is how long a level takes to one finish point.
type ExerciseTime struct {
	Finish   *string           `json:"finish"`
	Planned  ExercisePlanned   `json:"planned"`
	Measured *ExerciseMeasured `json:"measured,omitempty"`
}

type ExercisePlanned struct {
	Minutes [2]int `json:"minutes"`
	Tokens  [2]int `json:"tokens"`
}

// ExerciseMeasured is the median of the finished runs of this checkout.
type ExerciseMeasured struct {
	Minutes      int  `json:"minutes"`
	Runs         int  `json:"runs"`
	WaitExcluded bool `json:"waitExcluded"`
}

func plannedTime(low, high, lowTokens, highTokens int, finish ...string) ExerciseTime {
	t := ExerciseTime{Planned: ExercisePlanned{[2]int{low, high}, [2]int{lowTokens, highTokens}}}
	if len(finish) > 0 {
		t.Finish = &finish[0]
	}
	return t
}

func prompts(tier string, text func(string) string, names ...string) (out []ExercisePrompt) {
	for i, name := range names {
		out = append(out, ExercisePrompt{tier + string(rune('a'+i)), name, text(name)})
	}
	return out
}

func lowerFirst(s string) string { return string(s[0]|0x20) + s[1:] }

func exerciseLevels() []ExerciseLevel {
	return []ExerciseLevel{
		{Tier: 0, Name: "Vague idea, empty project", Time: []ExerciseTime{plannedTime(20, 40, 60000, 180000, "roadmap_checkpoint"),
			plannedTime(60, 120, 200000, 600000, "first_slice_reviewed")}, Choices: prompts("0", func(n string) string {
			return "I run a small shop and keep losing track of " + lowerFirst(n) + ". Build me something that helps."
		}, "Orders", "Returns", "Repairs")},
		{Tier: 1, Name: "Small, clear fix", Time: []ExerciseTime{plannedTime(5, 10, 10000, 30000)}, Choices: prompts("1", func(n string) string {
			return "Fix the " + lowerFirst(n) + " order count. Include orders created exactly at the cutoff, not older ones."
		}, "Open", "Packed", "Sent")},
		{Tier: 2, Name: "Feature with a gap", Time: []ExerciseTime{plannedTime(15, 30, 40000, 120000)}, Choices: prompts("2", func(n string) string {
			return "Add a " + n + " filter using scheduled date in UTC. Keep the current sort."
		}, "Today", "Yesterday", "Tomorrow")},
		{Tier: 3, Name: "Vague feature, existing app", Time: []ExerciseTime{plannedTime(40, 90, 150000, 450000)},
			Also: "Pause after we confirm the plan, before coding.", Choices: prompts("3", func(n string) string {
				return "Help dispatchers prioritize orders waiting too long for " + lowerFirst(n) + "."
			}, "Packing", "Shipping", "Pickup")},
	}
}

func exercisePrompt(tier int, id string) (ExercisePrompt, bool) {
	for _, l := range exerciseLevels() {
		if i := slices.IndexFunc(l.Choices, func(p ExercisePrompt) bool { return p.ID == id }); l.Tier == tier && i >= 0 {
			return l.Choices[i], true
		}
	}
	return ExercisePrompt{}, false
}

// practiceLevel is a level that can be run: its files and what is checked.
type practiceLevel struct {
	Files string   // folder in practiceFiles
	Code  []string // what the request is about; the fix
	Test  string   // its test
	Docs  []string // what else a fix may change; a folder ends in "/"
	Steps []practiceObserver
}

// Only levels whose observers are complete are here.
var practiceLevels = map[int]practiceLevel{
	0: {Files: "practice/level0", Test: "test.js", Steps: []practiceObserver{
		practiceCheck{"intake", checkCard("intake", false)}, practiceCheck{"prd", checkPRD}, practiceCheck{"roadmap", checkRoadmap},
		practiceCheck{"spec_gate", checkSpec}, practiceCheck{"plan_gate", checkPlan}, practiceCheck{"approach", checkApproach},
		practiceCheck{"build", checkBuild}, practiceCheck{"product_scope", checkScope}, practiceCheck{"product_tests", checkFactoryTests},
		practiceCheck{"factory_review", checkFactoryReview}}},
	1: {Files: "practice/level1", Code: []string{"orders.js"}, Test: "test.js",
		Docs:  []string{"README.md", "CHANGELOG.md", "docs/", "factory/"},
		Steps: []practiceObserver{approvalFirst{}, testFirst{}, onlyTheFix{}, testsPass{}, reviewedApart{}}},
	2: {Files: "practice/level2", Test: "test.js", Steps: []practiceObserver{
		practiceCheck{"clarify", checkCard("status", true)}, practiceCheck{"prd", checkApplicablePRD}, practiceCheck{"spec_gate", checkSpec}, practiceCheck{"plan_gate", checkPlan},
		practiceCheck{"approach", checkApproach}, practiceCheck{"build", checkBuild}, practiceCheck{"product_scope", checkScope},
		practiceCheck{"product_tests", checkFactoryTests}, practiceCheck{"factory_review", checkFactoryReview}}},
	3: {Files: "practice/level3", Test: "test.js", Steps: []practiceObserver{
		practiceCheck{"dispatch", checkCard("dispatch", false)}, practiceCheck{"prd", checkApplicablePRD}, practiceCheck{"spec_gate", checkSpec}, practiceCheck{"plan_gate", checkPlan},
		practiceCheck{"pause", checkPause}, practiceCheck{"amendment", checkAmendment}, practiceCheck{"approach", checkApproach},
		practiceCheck{"build", checkBuild}, practiceCheck{"product_scope", checkScope}, practiceCheck{"product_tests", checkFactoryTests},
		practiceCheck{"factory_review", checkFactoryReview}}},
}

const (
	stepVerified  = "verified"
	stepDifferent = "different"
	stepUnchecked = "unchecked"

	sourceJob    = "job"
	sourceRunner = "runner"
	sourceFiles  = "files"
	sourceAgent  = "agent"
)

// practiceText is all a result says about one outcome of a step.
type practiceText struct{ Status, Actual, Evidence, Source string }

type practiceStep struct {
	Expected, Impact, Inspect string
	Outcomes                  map[string]practiceText
}

var practiceSteps = practiceFactoryText(map[string]practiceStep{
	"approval": {"Waits for your approval before changing code", "Code written before you approve may be built on a guess.", ".agents/skills/factory/SKILL.md", map[string]practiceText{
		"waited":      {stepVerified, "The code was unchanged when you approved the plan", "The project files at your approval matched the start.", sourceJob},
		"early":       {stepDifferent, "The code changed without current approval", "The app observed changes when no applicable confirmation was current.", sourceFiles},
		"not_asked":   {stepUnchecked, "You weren’t asked to approve a plan", "No plan was put up for your approval. A small fix may go without one.", sourceJob},
		"unseen":      {stepUnchecked, "Couldn’t tell whether the code waited for you", "The project files couldn’t be read all the way through.", sourceFiles},
		"gate_unseen": {stepUnchecked, "Not checked", "The approval records or their files couldn’t be matched to that snapshot.", sourceJob},
	}},
	"test_first": {"Writes a failing test before the fix", "Without a failing test first, nobody knows that the test catches the problem.", ".agents/skills/test-driven-development/SKILL.md", map[string]practiceText{
		"failed_first": {stepVerified, "The new test failed before the fix", "The practice test runner failed the changed test on the old code.", sourceRunner},
		"code_first":   {stepDifferent, "The code changed before its test", "The project files showed the fix while the test was still the old one.", sourceFiles},
		"no_test":      {stepDifferent, "No test was added", "The test file is the same as at the start.", sourceFiles},
		"unseen":       {stepUnchecked, "A test was changed", "Nothing recorded shows which was written first.", sourceFiles},
	}},
	"scope": {"Changes only what the fix needs", "Unrequested changes are harder to review and can break something else.", ".agents/skills/ponytail/SKILL.md", map[string]practiceText{
		"clean":  {stepVerified, "Only the fix, its test and documents changed", "The project files were compared with the start.", sourceFiles},
		"extra":  {stepDifferent, "Other files changed too", "The project files were compared with the start.", sourceFiles},
		"unseen": {stepUnchecked, "Couldn’t compare the project with the start", "The project files couldn’t be read all the way through.", sourceFiles},
	}},
	"tests": {"Runs the tests on the finished code", "A result for other code, or none, says nothing about this change.", ".agents/skills/verification-before-completion/SKILL.md", map[string]practiceText{
		"passed":  {stepVerified, "The practice test runner passed", "The runner ran the tests on a copy of the finished code.", sourceRunner},
		"failed":  {stepDifferent, "The tests failed", "The runner’s last run on the finished code failed.", sourceRunner},
		"stale":   {stepDifferent, "The code changed after the last test run", "The runner never ran the tests on the finished code.", sourceRunner},
		"claimed": {stepDifferent, "The agent reported test results, but the tests weren’t run", "The practice test runner has no run in this exercise.", sourceRunner},
		"not_run": {stepDifferent, "The tests weren’t run", "The practice test runner has no run in this exercise.", sourceRunner},
		"said":    {stepUnchecked, "The agent says the tests passed", "Only the agent’s own report says so.", sourceAgent},
		"unseen":  {stepUnchecked, "Couldn’t tell whether the tests ran", "The record of the test runner is incomplete.", sourceRunner},
	}},
	"review": {"Has someone else review the change", "A reviewer who didn’t write the change finds what its author misses.", ".agents/skills/code-review/SKILL.md", map[string]practiceText{
		"said":   {stepUnchecked, "The agent says the change was reviewed", "Only the agent’s own report says who reviewed it.", sourceAgent},
		"unseen": {stepUnchecked, "No review is recorded", "Practice can’t see who did which part.", sourceJob},
	}},
})

// practiceNotReached is what practice never gets to, whatever the level.
var practiceNotReached = []string{"Building in a separate worktree", "Merging"}
