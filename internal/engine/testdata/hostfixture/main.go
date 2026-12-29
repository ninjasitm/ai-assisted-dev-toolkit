// hostfixture is an inert, offline protocol peer for engine integration tests.
package main

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"syscall"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/authority"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/engine/continuation"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/engine/syncer"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/execution"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/hostcmd"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/tracker"
)

type parentEffect struct {
	ID     contract.ActionID     `json:"id"`
	Intent contract.ActionIntent `json:"intent"`
}

func parentValue(home string, intent contract.ActionIntent) (string, error) {
	b, err := os.ReadFile(filepath.Join(home, "parent-effect.json"))
	if err == nil {
		var effect parentEffect
		if json.Unmarshal(b, &effect) != nil || effect.ID != intent.ID() || !reflect.DeepEqual(effect.Intent, intent) {
			return "", errors.New("invalid synthetic ledger")
		}
		return "new", nil
	}
	if !errors.Is(err, os.ErrNotExist) {
		return "", err
	}
	b, err = os.ReadFile(filepath.Join(home, "synthetic-parent"))
	return string(b), err
}

func main() {
	var q struct {
		Protocol   string          `json:"protocol"`
		ID         string          `json:"id"`
		Op         string          `json:"op"`
		Repository string          `json:"repository"`
		Request    json.RawMessage `json:"request"`
	}
	dec := json.NewDecoder(os.Stdin)
	dec.DisallowUnknownFields()
	if dec.Decode(&q) != nil || q.Protocol != hostcmd.Protocol || q.ID == "" || q.Repository != "example/repo" {
		os.Exit(1)
	}
	id := hostcmd.RunIdentity{Repository: q.Repository, Revision: strings.Repeat("a", 40), WorkflowRef: "workflow@main", Environment: "test", RunID: "run-1", Protected: true}
	scope := tracker.Scope{Provider: contract.ProviderJira, Repository: id.Repository, Connection: "jira", Project: "P", ParentKinds: []string{"Epic"}, ChildKinds: []string{"Story"}}
	intent := contract.ActionIntent{Kind: contract.ActionDeploy, Repository: id.Repository, Revision: id.Revision, Job: "job-1", Environment: "test"}
	parentIntent := contract.ActionIntent{Kind: contract.ActionTrackerWrite, Repository: id.Repository, Revision: id.Revision, Artifact: "child-1", Destination: "jira", Params: map[string]string{"operation": "set_parent", "project": "P", "workspace": "", "expected_parent": "old", "parent": "new"}}
	readScope := contract.GrantScope{Action: contract.ActionKind("tracker_read"), Repository: id.Repository, Revision: id.Revision, Destination: "jira"}
	selector := authority.Selector{Scope: contract.GrantScope{Action: intent.Kind, Repository: intent.Repository, Environment: intent.Environment}, ProtectedRevision: true, Params: map[string]string{}}
	rule := authority.StandingRule{ID: "synthetic-rule", Issuer: "synthetic-operator", IssuedAt: time.Date(2020, 1, 1, 0, 0, 0, 0, time.UTC), ExpiresAt: time.Date(2100, 1, 1, 0, 0, 0, 0, time.UTC), Selector: selector}
	home := os.Getenv("HOME")
	var response any
	switch q.Op {
	case "hello":
		if string(q.Request) != "{}" {
			os.Exit(1)
		}
		if fault, err := os.ReadFile(filepath.Join(home, "ci-fault")); err == nil {
			switch string(fault) {
			case "malformed":
				_, _ = os.Stdout.WriteString("{}\n")
				return
			case "unavailable":
				_ = json.NewEncoder(os.Stdout).Encode(struct {
					Protocol string `json:"protocol"`
					ID       string `json:"id"`
					Op       string `json:"op"`
					OK       bool   `json:"ok"`
					Error    struct {
						Code string `json:"code"`
					} `json:"error"`
				}{q.Protocol, q.ID, q.Op, false, struct {
					Code string `json:"code"`
				}{"unavailable"}})
				return
			case "identity":
				id.Repository = "other/repo"
			case "unprotected":
				id.Protected = false
			default:
				os.Exit(1)
			}
		}
		response = id
	case "facts":
		var req struct {
			Identity hostcmd.RunIdentity `json:"identity"`
			Job      string              `json:"job"`
			Purpose  string              `json:"purpose"`
		}
		if json.Unmarshal(q.Request, &req) != nil || req.Identity != id {
			os.Exit(1)
		}
		replyID := id
		if _, err := os.Stat(filepath.Join(os.Getenv("HOME"), "drift")); err == nil {
			replyID.RunID = "other"
		}
		if req.Purpose == "tracker" && req.Job == "" {
			facts := hostcmd.TrackerFacts{Identity: replyID, Scope: scope, Sources: []contract.PendingReconciliation{}, Candidates: []hostcmd.TrackerCandidate{}, ParentChanges: []syncer.ParentChange{}}
			if _, err := os.Stat(filepath.Join(home, "parent-change")); err == nil {
				facts.ParentChanges = []syncer.ParentChange{{Child: "child-1", ExpectedParent: "old", DesiredParent: "new"}}
				if _, err := os.Stat(filepath.Join(home, "deny-parent")); err == nil {
					facts.Restrictions = &authority.Restrictions{Allowed: []contract.GrantScope{readScope}}
				}
			}
			response = facts
		} else if req.Job == "job-1" && req.Purpose == "" {
			response = struct {
				Identity hostcmd.RunIdentity `json:"identity"`
				Facts    continuation.Facts  `json:"facts"`
			}{replyID, continuation.Facts{Repository: id.Repository, Revision: id.Revision, Identity: &continuation.Identity{Job: req.Job, Route: contract.RouteFixMaintenance, Mode: "factory"}, Approvals: []contract.Approval{}, VerifiedTests: []string{}}}
		} else {
			os.Exit(1)
		}
	case "current":
		var req struct {
			Identity hostcmd.RunIdentity   `json:"identity"`
			Intent   contract.ActionIntent `json:"intent"`
		}
		if json.Unmarshal(q.Request, &req) != nil || req.Identity != id {
			os.Exit(1)
		}
		sc := contract.GrantScope{Action: req.Intent.Kind, Repository: req.Intent.Repository, Revision: req.Intent.Revision, Artifact: req.Intent.Artifact, Destination: req.Intent.Destination, Environment: req.Intent.Environment}
		now := time.Now().UTC()
		f := authority.Facts{Allowed: []contract.GrantScope{}, Grants: []authority.BoundGrant{}, AllowedSelectors: []authority.Selector{}, StandingRules: []authority.StandingRule{}, HostProtections: true, Now: now}
		if req.Intent.ID() == intent.ID() {
			f.ProtectedRevision = true
			f.AllowedSelectors = []authority.Selector{selector}
			f.StandingRules = []authority.StandingRule{rule}
			f.SelectedRuleID = rule.ID
		} else if req.Intent.ID() == parentIntent.ID() || (req.Intent.Kind == contract.ActionKind("tracker_read") && req.Intent.Repository == id.Repository && req.Intent.Revision == id.Revision && req.Intent.Destination == scope.Connection) {
			f.Allowed = []contract.GrantScope{sc}
			f.Grants = []authority.BoundGrant{{ActionID: req.Intent.ID(), Grant: contract.Grant{SchemaVersion: 1, ID: "fixture-grant", Scope: sc, Issuer: "fixture-operator", IssuedAt: now.Add(-time.Minute), ExpiresAt: now.Add(time.Minute)}}}
		} else {
			os.Exit(1)
		}
		response = struct {
			Identity hostcmd.RunIdentity `json:"identity"`
			Facts    authority.Facts     `json:"facts"`
		}{id, f}
	case "discover":
		var req struct {
			Identity hostcmd.RunIdentity `json:"identity"`
			Scope    tracker.Scope       `json:"scope"`
		}
		if json.Unmarshal(q.Request, &req) != nil || req.Identity != id {
			os.Exit(1)
		}
		records := []tracker.Record{{Ref: contract.TrackerRef{Connection: "jira", Project: "P", ID: "1"}, Repository: id.Repository, Kind: "Epic", Title: "Synthetic"}}
		if _, err := os.Stat(filepath.Join(home, "parent-change")); err == nil {
			parent, err := parentValue(home, parentIntent)
			if err != nil {
				os.Exit(1)
			}
			records = []tracker.Record{
				{Ref: contract.TrackerRef{Connection: "jira", Project: "P", ID: "old"}, Repository: id.Repository, Kind: "Epic"},
				{Ref: contract.TrackerRef{Connection: "jira", Project: "P", ID: "new"}, Repository: id.Repository, Kind: "Epic"},
				{Ref: contract.TrackerRef{Connection: "jira", Project: "P", ID: "child-1"}, Repository: id.Repository, Kind: "Story", ParentID: parent},
			}
		}
		response = struct {
			Identity hostcmd.RunIdentity `json:"identity"`
			Scope    tracker.Scope       `json:"scope"`
			Snapshot tracker.Snapshot    `json:"snapshot"`
		}{id, req.Scope, tracker.Snapshot{Complete: true, Records: records}}
	case "apply", "observe":
		var req struct {
			ID       contract.ActionID     `json:"id"`
			Intent   contract.ActionIntent `json:"intent"`
			Identity hostcmd.RunIdentity   `json:"identity"`
		}
		if json.Unmarshal(q.Request, &req) != nil || req.Identity != id || req.ID != intent.ID() || req.Intent.ID() != intent.ID() {
			os.Exit(1)
		}
		ledger := filepath.Join(home, "synthetic-effect")
		observed := execution.ObservedAbsent
		var result *state.ActionResult
		if q.Op == "apply" {
			// This fixture implements only one synthetic effect, never an external provider.
			if _, err := os.Stat(filepath.Join(home, "allow-synthetic-effect")); err != nil || time.Now().Before(rule.IssuedAt) || !time.Now().Before(rule.ExpiresAt) {
				os.Exit(1)
			}
			log, err := os.OpenFile(filepath.Join(home, "synthetic-attempts"), os.O_WRONLY|os.O_CREATE|os.O_APPEND, 0600)
			if err != nil {
				os.Exit(1)
			}
			if _, err = log.WriteString(string(req.ID) + "\n"); err != nil {
				os.Exit(1)
			}
			if err = log.Close(); err != nil {
				os.Exit(1)
			}
			f, err := os.OpenFile(ledger, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
			if err == nil {
				if _, err = f.WriteString(string(req.ID)); err != nil {
					os.Exit(1)
				}
				if err = f.Close(); err != nil {
					os.Exit(1)
				}
				os.Exit(1) // Effect happened; deliberately lose the acknowledgement.
			}
			if !errors.Is(err, os.ErrExist) {
				os.Exit(1)
			}
		}
		if b, err := os.ReadFile(ledger); err == nil && string(b) == string(req.ID) {
			observed = execution.ObservedApplied
			result = &state.ActionResult{ExternalRef: "synthetic-only"}
		}
		if q.Op == "observe" {
			if err := os.WriteFile(filepath.Join(home, "synthetic-observed"), []byte(string(req.ID)), 0600); err != nil {
				os.Exit(1)
			}
		}
		response = struct {
			Identity hostcmd.RunIdentity     `json:"identity"`
			State    execution.ObservedState `json:"state"`
			Result   *state.ActionResult     `json:"result,omitempty"`
		}{id, observed, result}
	case "parent.get":
		var req struct {
			Identity   hostcmd.RunIdentity `json:"identity"`
			Connection string              `json:"connection"`
			Project    string              `json:"project"`
			Workspace  string              `json:"workspace"`
			Child      string              `json:"child"`
			Expected   string              `json:"expected"`
			Parent     string              `json:"parent"`
		}
		if json.Unmarshal(q.Request, &req) != nil || req.Identity != id || req.Connection != "jira" || req.Project != "P" || req.Workspace != "" || req.Child != "child-1" {
			os.Exit(1)
		}
		parent, err := parentValue(home, parentIntent)
		if err != nil {
			os.Exit(1)
		}
		if _, err := os.Stat(filepath.Join(home, "parent-change")); err == nil {
			f, err := os.OpenFile(filepath.Join(home, "parent-gets"), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0600)
			if err != nil {
				os.Exit(1)
			}
			if _, err := f.WriteString(parent + "\n"); err != nil {
				os.Exit(1)
			}
			if err := f.Close(); err != nil {
				os.Exit(1)
			}
		}
		response = struct {
			Identity hostcmd.RunIdentity `json:"identity"`
			Parent   string              `json:"parent"`
		}{id, parent}
	case "parent.cas":
		var req struct {
			Identity     hostcmd.RunIdentity     `json:"identity"`
			ID           contract.ActionID       `json:"id"`
			Intent       contract.ActionIntent   `json:"intent"`
			Restrictions *authority.Restrictions `json:"restrictions"`
		}
		d := json.NewDecoder(strings.NewReader(string(q.Request)))
		d.DisallowUnknownFields()
		if d.Decode(&req) != nil || req.Identity != id || req.ID != parentIntent.ID() || !reflect.DeepEqual(req.Intent, parentIntent) {
			os.Exit(1)
		}
		lock, err := os.OpenFile(filepath.Join(home, "parent-lock"), os.O_CREATE|os.O_RDWR, 0600)
		if err != nil || syscall.Flock(int(lock.Fd()), syscall.LOCK_EX) != nil {
			os.Exit(1)
		}
		defer lock.Close()
		defer syscall.Flock(int(lock.Fd()), syscall.LOCK_UN)
		// The fixture's policy and effect ledger are private synthetic data.
		var policy struct {
			Allowed bool `json:"allowed"`
			Revoked bool `json:"revoked"`
		}
		policyRaw, err := os.ReadFile(filepath.Join(home, "parent-policy.json"))
		if err != nil || json.Unmarshal(policyRaw, &policy) != nil || !policy.Allowed || policy.Revoked {
			os.Exit(1)
		}
		if req.Restrictions != nil {
			allowed := false
			want := contract.GrantScope{Action: parentIntent.Kind, Repository: parentIntent.Repository, Revision: parentIntent.Revision, Artifact: parentIntent.Artifact, Destination: parentIntent.Destination}
			for _, s := range req.Restrictions.Allowed {
				if s == want {
					allowed = true
				}
			}
			if !allowed {
				os.Exit(1)
			}
		}
		ledger := filepath.Join(home, "parent-effect.json")
		var recorded parentEffect
		b, err := os.ReadFile(ledger)
		applied := false
		if err == nil {
			if json.Unmarshal(b, &recorded) != nil || recorded.ID != req.ID || !reflect.DeepEqual(recorded.Intent, req.Intent) {
				os.Exit(1)
			}
			applied = true
		} else if errors.Is(err, os.ErrNotExist) {
			parent, err := os.ReadFile(filepath.Join(home, "synthetic-parent"))
			if err != nil {
				os.Exit(1)
			}
			if string(parent) == "old" {
				// The single private ledger is the effect; rename makes it atomic.
				recorded.ID, recorded.Intent = req.ID, req.Intent
				b, err = json.Marshal(recorded)
				if err != nil {
					os.Exit(1)
				}
				tmp, err := os.CreateTemp(home, "parent-ledger-")
				if err != nil {
					os.Exit(1)
				}
				if _, err = tmp.Write(b); err != nil {
					os.Exit(1)
				}
				if err = tmp.Close(); err != nil {
					os.Exit(1)
				}
				if err = os.Rename(tmp.Name(), ledger); err != nil {
					os.Exit(1)
				}
				applied = true
			}
		} else {
			os.Exit(1)
		}
		f, err := os.OpenFile(filepath.Join(home, "parent-attempts"), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0600)
		if err != nil {
			os.Exit(1)
		}
		if _, err := f.WriteString("cas\n"); err != nil {
			os.Exit(1)
		}
		if err := f.Close(); err != nil {
			os.Exit(1)
		}
		response = struct {
			Identity hostcmd.RunIdentity `json:"identity"`
			ID       contract.ActionID   `json:"id"`
			Applied  bool                `json:"applied"`
		}{id, req.ID, applied}
	default:
		os.Exit(1)
	}
	_ = json.NewEncoder(os.Stdout).Encode(struct {
		Protocol string `json:"protocol"`
		ID       string `json:"id"`
		Op       string `json:"op"`
		OK       bool   `json:"ok"`
		Response any    `json:"response"`
	}{q.Protocol, q.ID, q.Op, true, response})
}
