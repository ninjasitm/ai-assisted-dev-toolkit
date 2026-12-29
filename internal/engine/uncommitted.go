package engine

import (
	"errors"
	"strings"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
)

const maxUncommitted = 20

// uncommitted is the unsaved work a resume found where the job builds.
type uncommitted struct {
	Checkout string   `json:"checkout"`
	Paths    []string `json:"paths,omitempty"`
	Omitted  int      `json:"omitted,omitempty"`
	Note     string   `json:"note"`
}

// uncommitted reports uncommitted files of the job's worktree or in-place
// branch, or nil. It informs and blocks nothing.
func (f *factoryRun) uncommitted(j state.Job) *uncommitted {
	if closedStage(j.State) || (text(j.Factory, "worktree_path") == "" && text(j.Factory, "branch") == "") {
		return nil
	}
	r, err := f.buildRepo(j.Factory)
	if err != nil {
		return nil
	}
	u := &uncommitted{Checkout: r.Checkout, Note: "Stop before building: find out who these uncommitted changes belong to."}
	out, err := r.git("--work-tree="+r.Checkout, "status", "--porcelain", "--", ":(top)", ":(top,exclude)factory/jobs")
	if err != nil {
		u.Note = "Uncommitted changes could not be checked; run git status there and find out who owns any."
		if errors.Is(err, ErrGitUnavailable) {
			u.Note = err.Error() + " Uncommitted changes were not checked."
		}
		return u
	}
	for _, line := range strings.Split(out, "\n") {
		// The status letters; git() trimmed a leading space off the first line.
		if _, name, ok := strings.Cut(strings.TrimSpace(line), " "); ok {
			if len(u.Paths) == maxUncommitted {
				u.Omitted++
				continue
			}
			u.Paths = append(u.Paths, strings.TrimSpace(name))
		}
	}
	if len(u.Paths) == 0 {
		return nil
	}
	return u
}
