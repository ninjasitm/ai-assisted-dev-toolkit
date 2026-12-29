package engine

// Which folder is a practice folder. An exercise has one folder of its own under
// the engine's private folder:
//
//	<config>/nitm/practice/jobs/<id>/project   what the agent works in
//	<config>/nitm/practice/jobs/<id>/state     its records, outside the agent's reach
//
// That place alone makes a folder practice, whatever is left in it, and so does
// the marker in its .git. Then everything must match the record written at start,
// or every command refuses: a practice folder is never taken for a real project,
// and a real project never for practice. findRepo and factoryStateDir check this,
// so nothing that opens a record can go around it.
//
// Nobody here can approve anything. An answer needs the capability, which only
// the Exercise in the app's own memory has.

import (
	"crypto/sha256"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

const (
	practiceMarker   = "nitm-practice" // in .git and in the store: the exercise's ID
	practiceRecord   = "practice.json" // in the state folder
	practiceProject  = "project"
	practiceState    = "state"
	practiceSchema   = 1
	maxPracticeBytes = 4096
)

var (
	errPractice        = refuse("practice_mismatch", "this is not the practice folder of a running exercise")
	errPracticeCommand = refuse("not_in_practice", "practice has no such command")
	errPracticeAnswer  = refuse("person_answers", "in practice the user answers in the app; run factory wait")
	errPracticeStep    = refuse("not_in_practice", "practice builds in the practice folder and stops before worktrees, previews, publishing and merging")

	practicePath = regexp.MustCompile(`^(.*/nitm/practice/jobs/[0-9a-f]{32})(?:/.*)?$`)

	// practiceCommands are the ones an agent may run in practice.
	practiceCommands = map[string]bool{"factory transition": true, "factory wait": true, "evidence ref": true,
		"roadmap status": true, "roadmap sync": true}
)

// practiceIdentity is written once, before the agent starts.
type practiceIdentity struct {
	Schema     int    `json:"schema"`
	ID         string `json:"id"`
	Capability string `json:"capability"` // its SHA-256
	Project    string `json:"project"`
	Git        string `json:"git"`
	Store      string `json:"store"`
}

// practiceDir is the folder of the exercise that p, a real path, lies in, or "".
func practiceDir(p string) string {
	m := practicePath.FindStringSubmatch(filepath.ToSlash(p))
	if m == nil {
		return ""
	}
	return filepath.FromSlash(m[1])
}

func practiceStore(dir string) string { return filepath.Join(dir, practiceState, "store") }

// checkPractice refuses a repository that is partly, or no longer, practice.
// start is the real path it was looked up from.
func checkPractice(start string, r gitRepo) error {
	found := false
	for _, p := range []string{start, r.Checkout, r.GitDir, r.Common, r.Main} {
		found = found || practiceDir(p) != ""
	}
	if _, err := os.Lstat(filepath.Join(r.Common, practiceMarker)); !errors.Is(err, fs.ErrNotExist) {
		found = true
	}
	if !found {
		return nil
	}
	dir := practiceDir(start)
	project := filepath.Join(dir, practiceProject)
	git := filepath.Join(project, ".git")
	if dir == "" || start != project || r.Checkout != project || r.Main != project || r.GitDir != git || r.Common != git {
		return errPractice
	}
	_, err := readPractice(dir)
	return err
}

// readPractice returns the record of the exercise in dir if all of it is still
// what was there at the start.
func readPractice(dir string) (practiceIdentity, error) {
	var p practiceIdentity
	project, store := filepath.Join(dir, practiceProject), practiceStore(dir)
	id := filepath.Base(dir)
	data, err := readPrivate(dir, filepath.Join(dir, practiceState, practiceRecord), maxPracticeBytes)
	if err != nil || json.Unmarshal(data, &p) != nil || p.Schema != practiceSchema || p.ID != id {
		return p, errPractice
	}
	for _, m := range []string{filepath.Join(project, ".git"), store} {
		if mark, err := readPrivate(dir, filepath.Join(m, practiceMarker), maxPracticeBytes); err != nil || string(mark) != id {
			return p, errPractice
		}
	}
	for at, want := range map[string]string{project: p.Project, filepath.Join(project, ".git"): p.Git, store: p.Store} {
		if got, err := folderID(dir, at); err != nil || got != want {
			return p, errPractice
		}
	}
	return p, nil
}

// folderID is the identity of the folder p of the exercise in dir.
func folderID(dir, p string) (string, error) {
	info, err := lstatPrivate(dir, p)
	if err != nil {
		return "", err
	}
	return fileID(info)
}

// practiceStateDir is where the records of a practice repository are, or "" for
// an ordinary one. No other place can be named for it.
func practiceStateDir(r gitRepo, named string) (string, error) {
	dir := practiceDir(r.Main)
	if dir == "" {
		return "", nil
	}
	own := practiceStore(dir)
	if r.Common == "" || (named != "" && filepath.Clean(named) != own) {
		return "", errPractice
	}
	return own, nil
}

// practiceOnly is the rule for the command line: in a practice folder only its
// own commands on its own records, and those records for nobody else.
func practiceOnly(command, root string, store *string) error {
	_, err := findRepo(root)
	if errors.Is(err, errPractice) {
		return err
	}
	if dir := practiceDir(root); dir != "" {
		if err != nil || (*store != "" && filepath.Clean(*store) != practiceStore(dir)) {
			return errPractice
		}
		if !practiceCommands[command] {
			return errPracticeCommand
		}
		*store = practiceStore(dir)
		return nil
	}
	if *store != "" {
		if _, at, err := (TrackerHost{Root: root, State: absolute(*store)}).paths(); err == nil && practiceDir(at) != "" {
			return errPractice
		}
	}
	return nil
}

func absolute(p string) string {
	if at, err := filepath.Abs(p); err == nil {
		return at
	}
	return p
}

func isPractice(r gitRepo) bool { return practiceDir(r.Main) != "" }

// practiceRules is what a request may not do in practice. e is the app's own
// exercise when the request is an answer from its page.
func (f *factoryRun) practiceRules(e *Exercise) error {
	if !isPractice(f.repo) {
		if e != nil {
			return errPractice
		}
		return nil
	}
	switch f.req.Op {
	case "answer":
		if e == nil || f.source != browserSource {
			return errPracticeAnswer
		}
		if !e.holds(f.repo.Main) {
			return errPractice
		}
		f.exercise = e
	case "adopt": // it would start at whatever stage its file claims
		return errPractice
	}
	for _, doc := range []map[string]json.RawMessage{f.req.Record, f.req.Set} {
		for key, value := range doc {
			switch v := string(value); {
			case v == "null" || v == "false" || v == `""`:
			case key == "worktree" || key == "worktree_path" || key == "pushedSha" || key == "mr" ||
				strings.HasPrefix(key, "merge") || strings.HasPrefix(key, "preview"),
				key == "stage" && v == `"merged"`, key == "substate" && v == `"preview"`:
				return errPracticeStep
			}
		}
	}
	return nil
}

// holds reports that e is the exercise of the project folder at main, now.
func (e *Exercise) holds(main string) bool {
	if len(e.capability) == 0 || main != e.Project() {
		return false
	}
	p, err := readPractice(e.dir)
	return err == nil && subtle.ConstantTimeCompare([]byte(p.Capability), []byte(capabilityDigest(e.capability))) == 1
}

func capabilityDigest(capability []byte) string { return fmt.Sprintf("%x", sha256.Sum256(capability)) }
