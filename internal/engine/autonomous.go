package engine

import (
	"context"
	"io"
	"maps"
	"slices"
	"strings"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
)

type autonomousRun struct {
	ID        string               `json:"id,omitempty"`
	Request   string               `json:"request"`
	StartedAt time.Time            `json:"startedAt"`
	Until     time.Time            `json:"until"`
	Allow     []string             `json:"allow"`
	Withdrawn map[string]time.Time `json:"withdrawn,omitempty"`
	Store     string               `json:"store"`
	Session   string               `json:"session,omitempty"`
	Questions []deployQuestion     `json:"questions,omitempty"`
}

func (r *autonomousRun) active(store string) bool {
	return r != nil && r.Store == store && time.Now().Before(r.Until)
}

func (f *factoryRun) runStore() string { return contract.Digest([]byte(f.stateDir)) }

func (f *factoryRun) requireAutonomous() error {
	saved, err := f.readConsent()
	if err == nil && !saved.Run.active(f.runStore()) {
		err = refuse("no_autonomous_run", "only an active autonomous run can record Oracle answers")
	}
	return err
}

type deployQuestion struct {
	ID          string   `json:"id"`
	Kind        string   `json:"kind"`
	Environment string   `json:"environment,omitempty"`
	Text        string   `json:"text"`
	Items       []string `json:"items,omitempty"`
	Choices     []choice `json:"choices,omitempty"`
}

func (f *factoryRun) autonomous(ctx context.Context, action string, in io.Reader) (map[string]any, error) {
	out := map[string]any{"waiting": []any{}, "decided": []any{}, "published": []any{}, "active": false}
	if isPractice(f.repo) {
		return out, errPracticeCommand
	}
	if action != "status" {
		release, err := f.holdPublish()
		if err != nil {
			return out, err
		}
		defer release()
	}
	saved, err := f.readConsent()
	if err != nil {
		return out, err
	}
	now := time.Now().UTC()
	session := runSessionID()
	describeRun := func(r *autonomousRun) {
		out["request"], out["startedAt"], out["until"] = r.Request, r.StartedAt, r.Until
		out["active"] = r.active(f.runStore())
		out["belongsToSession"] = r.Session != "" && r.Session == session
	}
	switch action {
	case "on":
		var req struct {
			SchemaVersion int       `json:"schemaVersion"`
			Request       string    `json:"request"`
			Until         time.Time `json:"until"`
			Allow         []string  `json:"allow"`
			Replace       time.Time `json:"replace,omitempty"`
		}
		if contract.Decode(in, &req) != nil || !now.Before(req.Until) || req.Until.After(now.Add(7*24*time.Hour)) ||
			len(req.Request) > maxFeedbackBytes || len(req.Allow) > 50 {
			return out, invalid("invalid_request", "give the user's words and an exact end time within seven days")
		}
		if err := checkDeploySecrets(req); err != nil {
			return out, err
		}
		for _, name := range req.Allow {
			if !validDeployEnvironment(name) || name == "merging" || name == "rules" {
				return out, invalid("invalid_request", "allow entries must be merge or valid DEPLOY.md environment names")
			}
		}
		if r := saved.Run; r.active(f.runStore()) && session != r.Session && !req.Replace.Equal(r.StartedAt) {
			describeRun(r)
			return out, decisionRequired("run_already_active", "Ask whether to replace the active run. After the user's typed decision, repeat with replace set to its exact startedAt.")
		}
		id, startedAt := "", now
		if r := saved.Run; r.active(f.runStore()) && r.Session == session {
			id, startedAt = r.ID, r.StartedAt
		}
		if id == "" {
			id, err = newID()
			if err != nil {
				return out, err
			}
		}
		sha, err := f.deployBase(ctx)
		if err != nil {
			return out, err
		}
		allow, questions := runPermissions(f.guideAt(sha), req.Allow)
		var withdrawn map[string]time.Time
		if old := saved.Run; old != nil && old.Store == f.runStore() {
			withdrawn = old.Withdrawn
			for _, env := range old.Allow {
				if old.ID == id && !slices.Contains(allow, env) {
					if withdrawn == nil {
						withdrawn = map[string]time.Time{}
					}
					withdrawn[env] = now
				}
			}
		}
		saved.Run = &autonomousRun{ID: id, Request: req.Request, StartedAt: startedAt, Until: req.Until, Allow: allow, Withdrawn: withdrawn, Store: f.runStore(), Session: session, Questions: questions}
		base, mode, next := f.destination()
		if next == "" && mode == "push-mr" {
			if to, err := f.publishTo(base); err == nil {
				standing := f.standing(to, base)
				// A run is not a new standing grant for the approver agent alone.
				standing.ByApprover = saved.Auto.covers(standing.publication) && standing.ByApprover
				saved.Auto = standing
			}
		}
	case "off":
		if r := saved.Run; r.active(f.runStore()) {
			if r.Session != "" && session != "" && r.Session != session {
				var req struct {
					SchemaVersion int       `json:"schemaVersion"`
					End           time.Time `json:"end"`
				}
				if contract.Decode(in, &req) != nil || !req.End.Equal(r.StartedAt) {
					describeRun(r)
					return out, decisionRequired("run_belongs_to_another_session", "This run belongs to another session. Only after the user asks here, send end with its exact startedAt.")
				}
			}
			r.Until = now
		}
	}
	if action != "status" {
		if err := f.storeConsent(&saved); err != nil {
			return out, err
		}
	}
	if r := saved.Run; r != nil && r.Store == f.runStore() {
		describeRun(r)
		out["allow"] = r.Allow
		f.deployStatus(ctx, out, saved, r)
		v, err := ReadFactory(f.repo.Main, f.stateDir)
		if err != nil {
			return out, err
		}
		var waiting, unread, decided, published, merged []any
		var answersWaiting []answerNotice
		var activeRun *autonomousRun
		if r.active(f.runStore()) && r.Session != "" {
			activeRun = r
		}
		for _, j := range v.Jobs {
			if rec, err := f.store.GetJob(j.ID); err == nil {
				list := readDecisions(rec)
				canRead := func(id string) bool {
					i := slices.IndexFunc(list, func(d decision) bool { return d.DecisionID == id })
					if i < 0 {
						return false
					}
					route, err := f.answerReceiver(activeRun, rec, list, i)
					return err == nil && route.permits(session)
				}
				for _, p := range j.Pending {
					if p.Kind == kindAcceptance {
						continue
					}
					if p.Advice != "" && !canRead(p.DecisionID) {
						p.Advice = ""
					}
					p.PriorRequests = slices.DeleteFunc(p.PriorRequests, func(req priorRequest) bool { return !canRead(req.RequestID) })
					waiting = append(waiting, map[string]any{"job": j.ID, "decision": p})
				}
				for i, d := range list {
					saved := requiresPickup(rec, d)
					oracle := d.Status == statusRecorded && d.Receipt != nil && d.Receipt.Actor == "oracle"
					if saved || oracle {
						route, err := f.answerReceiver(activeRun, rec, list, i)
						allowed := err == nil && route.permits(session)
						if saved && allowed {
							unread = append(unread, map[string]any{"job": j.ID, "decision": d.input()})
						} else if saved {
							answersWaiting = append(answersWaiting, route.notice(d.DecisionID))
						}
						if oracle && allowed {
							h := slices.IndexFunc(j.History, func(h HistoryView) bool { return h.DecisionID == d.DecisionID })
							if at, _ := time.Parse(time.RFC3339Nano, d.Receipt.Timestamp); h >= 0 && !at.Before(r.StartedAt) && !at.After(r.Until) {
								decided = append(decided, map[string]any{"job": j.ID, "decision": j.History[h]})
							}
						}
					}
				}
				if p := readPublication(rec); p.URL != "" && !p.At.Before(r.StartedAt) && !p.At.After(r.Until) {
					published = append(published, map[string]string{"job": j.ID, "url": p.URL})
				}
				updated, _ := time.Parse(time.RFC3339Nano, j.UpdatedAt)
				if _, commit, _ := f.delivered(rec, list); commit != "" && j.Merged &&
					!updated.Before(r.StartedAt.Truncate(time.Second)) && !updated.After(r.Until) {
					merged = append(merged, map[string]string{"job": j.ID, "commit": commit})
				}
			}
		}
		out["waiting"], out["answered"], out["decided"], out["published"] = waiting, unread, decided, published
		if len(answersWaiting) != 0 {
			out["answersWaiting"] = answersWaiting
		}
		out["merged"] = merged
	}
	return out, nil
}

func runPermissions(g deployGuide, named []string) ([]string, []deployQuestion) {
	allow := []string{}
	var questions []deployQuestion
	named = slices.Clone(named)
	for _, name := range slices.Clone(named) {
		first := strings.ToLower(g[name]["First"])
		if first != "" && first != "none" && g[first] != nil && !slices.Contains(named, first) {
			named = append(named, first)
		}
	}
	if !slices.Contains(named, "merge") && slices.ContainsFunc(named, func(env string) bool {
		mode := g.runDirective(env)
		return env != "merge" && (mode == "yes" || mode == "ask")
	}) {
		named = append(named, "merge")
	}
	names := append(slices.Collect(maps.Keys(g)), append(named, "merge")...)
	slices.Sort(names)
	for _, name := range slices.Compact(names) {
		if name == "merging" || name == "rules" {
			continue
		}
		mode := g.runDirective(name)
		if !validRunDirective(mode) {
			questions = append(questions, deployQuestion{ID: "permission:" + name, Kind: "permission", Environment: name,
				Text: "DEPLOY.md does not allow this in an autonomous run. Check the directive before starting another run."})
			continue
		}
		if mode != "yes" && !slices.Contains(named, name) {
			continue
		}
		if name == "merge" || mode != "" {
			allow = append(allow, name)
		}
		if name == "merge" && g["merging"]["Merging into the default branch deploys to"] == "" {
			questions = append(questions, deployQuestion{ID: "guide:merge", Kind: "guide", Environment: "merge",
				Text: "What does merging deploy? Set up DEPLOY.md, or decide whether to merge without it.", Choices: deployChoices("guide")})
		} else if name != "merge" && (mode == "" || len(g.missing(name)) > 0) {
			questions = append(questions, deployQuestion{ID: "guide:" + name, Kind: "guide", Environment: name,
				Text: "Set up DEPLOY.md, or decide whether to deploy without it.", Items: g.missing(name), Choices: deployChoices("guide")})
		}
	}
	return allow, questions
}
