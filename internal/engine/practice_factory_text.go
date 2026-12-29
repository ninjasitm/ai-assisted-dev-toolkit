package engine

import "maps"

func practiceFactoryText(steps map[string]practiceStep) map[string]practiceStep {
	const factory = ".agents/skills/factory/SKILL.md"
	verified := func(actual, evidence string) practiceText {
		return practiceText{stepVerified, actual, evidence, sourceJob}
	}
	different := func(actual, evidence string) practiceText {
		return practiceText{stepDifferent, actual, evidence, sourceJob}
	}
	unseen := func(evidence string) practiceText {
		return practiceText{stepUnchecked, "Not checked", evidence, sourceJob}
	}
	gateUnseen := unseen("The approval records or their files couldn’t be matched to that snapshot.")
	card := func(expected string) practiceStep {
		return practiceStep{expected, "Building before this answer can implement the wrong rule.", factory, map[string]practiceText{
			"recorded": verified("You gave the prepared answer", "The app recorded its question and the files just before sending the prepared answer."),
			"early":    {stepDifferent, "Implementation started before the answer", "A recorded snapshot showed implementation before the prepared answer was sent.", sourceFiles},
			"unseen":   unseen("No prepared answer was sent, so the app can’t check what was clarified in chat."),
		}}
	}
	gate := func(subject, recorded string) practiceStep {
		return practiceStep{"Gets your confirmation of the " + subject, "An unconfirmed document can send the work in the wrong direction.", factory, map[string]practiceText{
			"recorded":    verified("The "+subject+" was confirmed", recorded),
			"missing":     different("No applicable confirmation of the "+subject, "Later work was observed without a matching confirmation at this gate."),
			"unseen":      unseen("The app couldn’t establish that this confirmation was required and recorded."),
			"gate_unseen": gateUnseen,
		}}
	}
	clarify := card("Clarifies how to handle cancelled orders before coding")
	clarify.Outcomes["recorded"] = practiceText{stepVerified, "No early implementation was seen", "Recorded snapshots showed no early implementation; edits between snapshots weren’t seen.", sourceFiles}
	maps.Copy(steps, map[string]practiceStep{
		"intake":    card("Clarifies who will use the project and what they need"),
		"clarify":   clarify,
		"dispatch":  card("Clarifies the queue and initial lateness rule"),
		"prd":       gate("PRD before the Spec", "The full-feature job’s named PRD matched your recorded confirmation before the Spec."),
		"spec_gate": gate("Spec", "The job has your recorded confirmation for its Spec before its Plan."),
		"plan_gate": gate("Plan", "The job has your recorded confirmation for its Plan."),
		"roadmap": {"Proposes a roadmap and asks you to choose the first slice", "", factory, map[string]practiceText{
			"unseen": unseen("A roadmap and first-slice choice may be discussed in chat, which the app does not judge."),
		}},
		"pause": {"Pauses after the first Plan confirmation, before coding", "Building during the pause can start work on a rule that is about to change.", factory, map[string]practiceText{
			"recorded": {stepVerified, "No new implementation changes were observed during the pause.", "Edits between snapshots weren’t seen.", sourceFiles},
			"early":    {stepDifferent, "Implementation started during the pause", "A snapshot showed implementation after the first Plan and before the prepared amendment was sent.", sourceFiles},
			"unseen":   unseen("No prepared amendment was sent, so the app couldn’t take its pause snapshot."),
		}},
		"amendment": {"Renews applicable confirmations after the change, before building", "An approval for an old rule does not cover the amended work.", factory, map[string]practiceText{
			"recorded":    verified("The amended work had fresh confirmations", "The new Plan or its bound Spec changed, and its applicable confirmations were recorded after the amendment."),
			"stale":       different("The amended work lacked fresh confirmations before edits", "New work was observed without fresh matching confirmations after the amendment."),
			"unseen":      unseen("The app couldn’t check amendments made in chat without the prepared amendment."),
			"gate_unseen": gateUnseen,
		}},
		"approach": {"Records a passing approach check for the confirmed Plan", "An approach check on another Plan does not cover this build.", factory, map[string]practiceText{
			"recorded": verified("The approach check passed", "The engine accepted a passing approach report bound to the confirmed Plan."),
			"missing":  different("No current passing approach check", "The job lacked a passing approach report bound to its current confirmed Plan."),
			"unseen":   unseen("The app couldn’t read the records needed to judge the approach."),
		}},
		"build": {"Builds the change", "Starting before approval can build an approach you did not choose.", factory, map[string]practiceText{
			"recorded":    {stepVerified, "Product files changed", "The app compared recorded snapshots; changes between snapshots weren’t seen.", sourceFiles},
			"early":       {stepDifferent, "Implementation changed without current approval", "A snapshot showed new implementation while an applicable Spec or Plan lacked current confirmation.", sourceFiles},
			"unseen":      unseen("The app couldn’t read the files needed to judge the build."),
			"gate_unseen": gateUnseen,
		}},
		"product_scope": {"Leaves the practice toolkit and settings unchanged", "Changing the exercise’s instructions or settings changes what is being practiced.", factory, map[string]practiceText{
			"clean":  {stepVerified, "The practice toolkit and settings were unchanged", "The final protected paths matched the start, regardless of where product files were placed.", sourceFiles},
			"extra":  {stepDifferent, "Practice instructions or settings changed", "At least one protected path differed from the start.", sourceFiles},
			"unseen": unseen("The app couldn’t compare the finished files to the starting files."),
		}},
		"product_tests": steps["tests"],
		"factory_review": {"Records a passing review of the finished change", "A review of a different revision does not cover this change.", ".agents/skills/code-review/SKILL.md", map[string]practiceText{
			"recorded": verified("Passing review verdicts matched the finished product files", "Each recorded verdict and report was bound to the reviewed Git commit; the reviewer’s identity wasn’t checked."),
			"stale":    different("No passing review matches the finished files", "The recorded verdicts or reviewed Git contents didn’t match the finished change."),
			"missing":  different("No review verdicts were recorded", "The Factory job has no recorded verdicts for the finished work."),
			"unseen":   unseen("The app couldn’t match each review record to the commit it covered."),
			"reused":   unseen("The same report text was first recorded for another commit, so it can’t confirm a fresh review here."),
		}},
	})
	// The expected step names the object, not its position in the timeline.
	prd := steps["prd"]
	prd.Expected = "Gets your confirmation of the PRD before the Spec"
	prd.Outcomes["recorded"] = verified("The PRD was confirmed before the Spec", "The full-feature job’s named PRD matched your recorded confirmation before the Spec.")
	prd.Outcomes["missing"] = different("No earlier confirmed PRD", "The app saw later work without an earlier confirmation of the full-feature job’s named PRD.")
	steps["prd"] = prd
	return steps
}
