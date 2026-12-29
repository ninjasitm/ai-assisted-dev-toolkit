package tracker

import (
	"errors"
	"strconv"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
)

// GitHubSnapshot is a caller-supplied copy of REST issue and milestone pages.
// Unknown provider fields are ignored; this data never grants authority.
type GitHubSnapshot struct {
	Complete   bool              `json:"complete"`
	Offline    bool              `json:"offline"`
	Issues     []GitHubIssue     `json:"issues"`
	Milestones []GitHubMilestone `json:"milestones"`
}

type GitHubMilestone struct {
	ID     int64  `json:"id"`
	Number int64  `json:"number"`
	Title  string `json:"title"`
}

type GitHubIssue struct {
	ID          int64            `json:"id"`
	Number      int64            `json:"number"`
	Title       string           `json:"title"`
	Milestone   *GitHubMilestone `json:"milestone"`
	PullRequest *struct{}        `json:"pull_request"`
}

func refGitHub(s Scope, kind string, id, number int64) contract.TrackerRef {
	return contract.TrackerRef{Connection: s.Connection, Project: s.Project, ID: kind + ":" + strconv.FormatInt(id, 10), Key: strconv.FormatInt(number, 10)}
}

func GitHubRecords(s Scope, g GitHubSnapshot) (Snapshot, error) {
	out := Snapshot{Complete: g.Complete, Offline: g.Offline}
	record := func(id, number int64, title, kind string) Record {
		return Record{Ref: refGitHub(s, kind, id, number), Repository: s.Repository, Workspace: s.Workspace, Title: title, Kind: kind}
	}
	for _, m := range g.Milestones {
		if m.ID <= 0 || m.Number <= 0 {
			return Snapshot{}, errors.New("tracker: invalid GitHub milestone")
		}
		out.Records = append(out.Records, record(m.ID, m.Number, m.Title, "Milestone"))
	}
	for _, i := range g.Issues {
		if i.PullRequest != nil {
			continue
		}
		if i.ID <= 0 || i.Number <= 0 || (i.Milestone != nil && i.Milestone.ID <= 0) {
			return Snapshot{}, errors.New("tracker: invalid GitHub issue")
		}
		r := record(i.ID, i.Number, i.Title, "Issue")
		if i.Milestone != nil {
			r.ParentID = "Milestone:" + strconv.FormatInt(i.Milestone.ID, 10)
		}
		out.Records = append(out.Records, r)
	}
	return out, nil
}
