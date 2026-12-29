package engine

import (
	"strings"
	"time"
)

func (c consents) latestDeploy(env string) *deployEntry {
	for i := len(c.Deploys) - 1; i >= 0; i-- {
		if c.Deploys[i].Environment == env {
			return &c.Deploys[i]
		}
	}
	return nil
}

func (d *deployEntry) uncertainOutcome() bool {
	return d.Result == "failed" && d.Health != "ok" && d.Health != "degraded" && d.Health != "down"
}

func deployOutcomeQuestion(d *deployEntry) deployQuestion {
	q := deployQuestion{Kind: "outcome", Environment: d.Environment,
		Text:    "Close deploy " + d.ID + " to " + d.Environment + " at " + d.Commit + " even though its outcome is not established?",
		Choices: []choice{{ID: "deploy", Label: "Close this deploy"}, {ID: "hold", Label: "Keep waiting"}}}
	q.ID = "deploy:outcome:" + d.ID
	return q
}

func (f *factoryRun) requireDeployOutcome(d *deployEntry) error {
	if d.OutcomeAccepted && d.OutcomeAt.After(d.Started) {
		return nil
	}
	if d.OutcomeDecision != "" {
		answer, at := f.deployReply(deployAnswer{deployQuestion: deployOutcomeQuestion(d),
			Job: d.OutcomeJob, Decision: d.OutcomeDecision, At: d.Started})
		if err := f.repo.gitFailure(); err != nil {
			return err
		}
		if answer == "deploy" && at.After(d.Started) {
			d.OutcomeAccepted, d.OutcomeAt = true, at
			return nil
		}
	}
	return refuse("outcome_not_established", "Outcome not established; find out from the pipeline and the running version, or ask the user. Use `deploy-log` op `ask`, kind `outcome`, with deploy ID "+d.ID+".")
}

func (f *factoryRun) askDeployOutcome(c consents, req deployInput) (map[string]any, error) {
	out := map[string]any{}
	for i := range c.Deploys {
		d := &c.Deploys[i]
		if d.ID != req.ID || d.Result != "" && (!d.uncertainOutcome() || c.latestDeploy(d.Environment) != d) {
			continue
		}
		q := deployOutcomeQuestion(d)
		if req.Choice != "" {
			// As with other typed deploy answers, these are the user's words.
			now := time.Now().UTC()
			if (req.Choice != "deploy" && req.Choice != "hold") || strings.TrimSpace(req.Words) == "" || !now.After(d.Started) {
				return out, invalid("invalid_question", "use the user's choice and words given after this deploy started")
			}
			d.OutcomeAccepted, d.OutcomeAt, d.OutcomeWords = req.Choice == "deploy", now, req.Words
			d.OutcomeJob, d.OutcomeDecision = "", ""
			out["question"], out["choice"], out["words"] = q, req.Choice, req.Words
			return out, f.writeConsent(c)
		}
		if d.OutcomeAccepted || d.OutcomeDecision != "" {
			if err := f.requireDeployOutcome(d); err == nil {
				out["question"], out["choice"] = q, "deploy"
				return out, nil
			}
			if err := f.repo.gitFailure(); err != nil {
				return out, err
			}
		}
		if req.Job == "" || req.Words != "" {
			out["question"] = q
			return out, nil
		}
		j, err := f.jobOf(req.Job)
		if err != nil {
			return out, invalid("invalid_question", "name a Factory job for the App question about this deploy")
		}
		f.req = factoryRequest{Job: j.ID, Incarnation: j.Incarnation,
			Decision: &decisionRequest{Kind: kindQuestion, SubjectID: q.ID, Prompt: q.Text, Choices: q.Choices, Selection: "one"}}
		j, err = f.publish(j)
		if err != nil {
			return out, err
		}
		d.OutcomeJob, d.OutcomeDecision = j.ID, f.out.Decision.DecisionID
		if err := f.writeConsent(c); err != nil {
			return out, err
		}
		out["question"], out["decision"], out["job"] = q, f.out.Decision, factoryRef{j.ID, j.Incarnation, j.Revision}
		return out, nil
	}
	return out, invalid("invalid_question", "name an open deploy or the latest deploy with an unknown outcome")
}
