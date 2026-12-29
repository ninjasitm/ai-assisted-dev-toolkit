package engine

// Project-scoped consent recorded by the agent from a user's typed command.

import (
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"maps"
	"os"
	"os/user"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
)

// publication is one act of publishing, as consent names it.
type publication struct {
	Repository  string `json:"repository"`
	Store       string `json:"store"`       // the job records it was approved in
	Destination string `json:"destination"` // digest of the remote's address
	Base        string `json:"base"`
	ByApprover  bool   `json:"byApprover,omitempty"` // approved by the approver, not the user
	OracleAt    string `json:"-"`
	Job         string `json:"job,omitempty"`
	Incarnation string `json:"incarnation,omitempty"`
	SHA         string `json:"sha,omitempty"`
	BaseSHA     string `json:"baseSha,omitempty"`
}

// standing is consent for every approved job of the project.
type standing struct {
	publication
	GivenAt string `json:"givenAt"`
}

// covers reports that p goes where the person agreed to, from the same records.
// Agreeing with ByApprover set includes what the user approved.
func (s *standing) covers(p publication) bool {
	return s != nil && s.Repository == p.Repository && s.Store == p.Store && s.Destination == p.Destination &&
		s.Base == p.Base && (s.ByApprover || !p.ByApprover)
}

type consents struct {
	Auto           *standing            `json:"auto,omitempty"`
	Run            *autonomousRun       `json:"run,omitempty"`
	Deploys        []deployEntry        `json:"deploys,omitempty"`
	Answers        []deployAnswer       `json:"deployAnswers,omitempty"`
	HoldAllSince   time.Time            `json:"holdAllSince,omitzero"` // Retain holds already written by older versions.
	ResolvedHolds  map[string]time.Time `json:"resolvedHolds,omitempty"`
	PrunedVerified map[string]bool      `json:"prunedVerified,omitempty"`
}

func (c consents) empty() bool {
	return c.Auto == nil && c.Run == nil && len(c.Deploys) == 0 && len(c.Answers) == 0 && c.HoldAllSince.IsZero() &&
		len(c.ResolvedHolds) == 0 && len(c.PrunedVerified) == 0
}

func (c consents) deployHoldSince(environment string) time.Time {
	if at := c.ResolvedHolds[environment]; at.After(c.HoldAllSince) {
		return at
	}
	return c.HoldAllSince
}

func (c consents) cover(p publication) bool {
	if p.OracleAt != "" {
		at, _ := time.Parse(time.RFC3339Nano, p.OracleAt)
		if !c.Run.active(p.Store) || at.Before(c.Run.StartedAt) {
			return false
		}
		p.ByApprover = false
	}
	return c.Auto.covers(p)
}

// accountHome is the user's home as the system has it, whatever HOME says.
var accountHome = passwdHome

func passwdHome() (string, error) {
	// Current falls back to the environment, LookupId does not.
	u, err := user.Current()
	if runtime.GOOS != "windows" {
		u, err = user.LookupId(strconv.Itoa(os.Getuid()))
	}
	if err != nil || !filepath.IsAbs(u.HomeDir) {
		return "", refuse("no_account", "the system names no home folder for this user, so consent cannot be kept safely; push and open the request yourself")
	}
	return u.HomeDir, nil
}

// consentStore is the folder of this repository's consent. Its name is that of
// the default job store, so private_files.go treats it as one.
func (f *factoryRun) consentStore() (string, error) {
	home, err := accountHome()
	if err != nil {
		return "", err
	}
	config := []string{".config"}
	switch runtime.GOOS {
	case "darwin":
		config = []string{"Library", "Application Support"}
	case "windows":
		config = []string{"AppData", "Roaming"}
	}
	name := fmt.Sprintf("%x.consent", sha256.Sum256([]byte(f.repo.Common)))
	return filepath.Join(append(append([]string{home}, config...), "nitm", "factory", name)...), nil
}

func (f *factoryRun) consentPath() (string, error) {
	dir, err := f.consentStore()
	return filepath.Join(dir, "publish.json"), err
}

const maxConsentBytes = 2 << 20
const consentGrantReserve = 128 << 10

func (f *factoryRun) readConsent() (c consents, err error) {
	p, err := f.consentPath()
	if err != nil {
		return c, err
	}
	err = inPrivate(filepath.Dir(p), p, false, func(dir *os.Root, name string) error {
		file, err := openPrivate(dir, name, os.O_RDONLY)
		if err != nil {
			return err
		}
		defer file.Close()
		d := json.NewDecoder(file)
		if err := d.Decode(&c); err != nil {
			return err
		}
		if d.Decode(new(json.RawMessage)) != io.EOF {
			return errors.New("trailing consent data")
		}
		return nil
	})
	if errors.Is(err, fs.ErrNotExist) {
		return c, nil
	}
	if err != nil {
		return consents{}, refuse("consent_unreadable", "the saved consent and deploy log cannot be read; restore the private record before continuing")
	}
	f.pruneConsentAnswers(&c)
	return c, nil
}

func (f *factoryRun) writeConsent(c consents) error {
	return f.storeConsent(&c)
}

func (f *factoryRun) storeConsent(c *consents) error {
	if err := f.repo.gitFailure(); err != nil {
		return err
	}
	p, err := f.consentPath()
	if err != nil {
		return err
	}
	data, err := f.makeConsentRoom(c)
	if err != nil {
		return err
	}
	if c.empty() {
		if err = removePrivate(filepath.Dir(p), p); errors.Is(err, fs.ErrNotExist) {
			err = nil
		}
		return err
	}
	return writePrivate(filepath.Dir(p), p, data)
}

// The budget applies to evictable history, not safety state. Keep room for
// recent permissions even when the irreducible records exceed the budget.
func (f *factoryRun) makeConsentRoom(c *consents) ([]byte, error) {
	f.pruneConsentAnswers(c)
	data, err := json.Marshal(c)
	if err != nil || len(data) <= maxConsentBytes {
		return data, err
	}
	c.trimFinishedDeploys(len(data) - maxConsentBytes)
	data, err = json.Marshal(c)
	if err != nil || len(data) <= maxConsentBytes {
		return data, err
	}
	f.evictDeployPermissions(c, len(data)-maxConsentBytes)
	return json.Marshal(c)
}

const deployQuestionLifetime = 7 * 24 * time.Hour

func (f *factoryRun) pruneConsentAnswers(c *consents) {
	cutoff := time.Now().Add(-deployQuestionLifetime)
	c.Answers = slices.DeleteFunc(slices.Clone(c.Answers), func(a deployAnswer) bool {
		if a.Decision == "" || a.Choice != "" || !a.At.Before(cutoff) {
			return false
		}
		if d := c.openDeploy(a.Environment); d != nil && (d.Commit == a.Commit || d.MergeCommit == a.Commit) {
			return false
		}
		j, err := f.jobOf(a.Job)
		if err != nil {
			return errors.Is(err, state.ErrNotFound)
		}
		return !slices.ContainsFunc(readDecisions(j), func(d decision) bool {
			return d.DecisionID == a.Decision && d.SubjectID == a.ID && d.Status == statusRecorded
		})
	})
	f.pruneDeployAnswers(c)
}

func (c *consents) trimFinishedDeploys(excess int) {
	last, verified, verifiedForward := map[string]int{}, map[string]int{}, map[string]int{}
	keep := make(map[int]bool)
	index := make(map[string]int)
	for i, d := range c.Deploys {
		last[d.Environment], index[d.ID] = i, i
		switch d.Result {
		case "":
			keep[i] = true
		case "verified":
			verified[d.Environment] = i
			if !d.Restore {
				verifiedForward[d.Environment] = i
			}
		}
	}
	for _, m := range []map[string]int{last, verified, verifiedForward} {
		for _, i := range m {
			keep[i] = true
		}
	}
	for i := range c.Deploys {
		if keep[i] {
			if parent, ok := index[c.Deploys[i].After]; ok {
				keep[parent] = true
			}
		}
	}
	for i, d := range c.Deploys {
		if parent, ok := index[d.After]; d.Restore && ok && keep[parent] {
			keep[i] = true // Preserve evidence that this failure already had a restore attempt.
		}
	}
	var candidates []int
	for i := range c.Deploys {
		if !keep[i] {
			candidates = append(candidates, i)
		}
	}
	slices.SortStableFunc(candidates, func(a, b int) int { return c.Deploys[a].Started.Compare(c.Deploys[b].Started) })
	c.PrunedVerified = maps.Clone(c.PrunedVerified)
	dropped := map[int]bool{}
	for _, i := range candidates {
		if excess <= 0 {
			break
		}
		d := c.Deploys[i]
		raw, _ := json.Marshal(d)
		excess -= len(raw) + 1
		if d.Result == "verified" && !c.PrunedVerified[d.Environment] {
			if c.PrunedVerified == nil {
				c.PrunedVerified = map[string]bool{}
			}
			c.PrunedVerified[d.Environment] = true
			excess += len(d.Environment) + 24
		}
		dropped[i] = true
	}
	kept := make([]deployEntry, 0, len(c.Deploys)-len(dropped))
	for i, d := range c.Deploys {
		if !dropped[i] {
			kept = append(kept, d)
		}
	}
	c.Deploys = kept
}

func (f *factoryRun) evictDeployPermissions(c *consents, excess int) {
	type grant struct {
		index int
		at    time.Time
		size  int
	}
	var grants []grant
	total := 0
	for i, a := range c.Answers {
		if a.Kind != "permission" {
			continue
		}
		choice, at := f.loadDeployReply(a, false)
		if deployYes(choice) {
			raw, _ := json.Marshal(a)
			grants = append(grants, grant{i, at, len(raw) + 1})
			total += len(raw) + 1
		}
	}
	slices.SortStableFunc(grants, func(a, b grant) int { return a.at.Compare(b.at) })
	dropped := make(map[int]bool)
	for i, g := range grants {
		if excess <= 0 || total <= consentGrantReserve || i == len(grants)-1 {
			break
		}
		excess -= g.size
		total -= g.size
		dropped[g.index] = true
	}
	kept := c.Answers[:0]
	for i, a := range c.Answers {
		if !dropped[i] {
			kept = append(kept, a)
		}
	}
	c.Answers = kept
}

// holdPublish lets one publication or change of consent run at a time.
func (f *factoryRun) holdPublish() (release func(), err error) {
	dir, err := f.consentStore()
	if err != nil {
		return nil, err
	}
	// The lock is that of a job store, and on Unix is held on this folder.
	if err = makePrivate(dir, recordsDir(dir)); err != nil {
		return nil, err
	}
	release, err = holdPrivate(dir, 2*time.Second)
	if errors.Is(err, errPrivateBusy) {
		return nil, waiting("publish_running", "another publication or consent question of this project is open; finish it, then run this again")
	}
	return release, err
}

type autoResult struct {
	SchemaVersion int              `json:"schemaVersion"`
	Outcome       contract.Outcome `json:"outcome"`
	Code          string           `json:"code,omitempty"`
	Error         string           `json:"error,omitempty"`
	AutoPR        string           `json:"autoPR,omitempty"` // on or off
	To            string           `json:"to,omitempty"`
	Base          string           `json:"base,omitempty"`
	Since         string           `json:"since,omitempty"`
	Note          string           `json:"note,omitempty"`
}

// autoPR turns consent for every approved job of this project on or off, or says
// which it is. Only a person turns it on.
func autoPR(root, stateDir, action string) (out autoResult, exit contract.ExitCode) {
	out, err := runAutoPR(root, stateDir, action)
	exit, out.Code, out.Error = publishFailure(err)
	out.SchemaVersion, out.Outcome = contract.SchemaVersion, exit.Outcome()
	return out, exit
}

func (f *factoryRun) standing(to destination, base string) *standing {
	p := f.publicationTo(to, base)
	p.ByApprover = f.setting("APPROVAL_MODE") == "auto"
	return &standing{publication: p, GivenAt: time.Now().UTC().Format(time.RFC3339)}
}

func runAutoPR(root, stateDir, action string) (out autoResult, err error) {
	f, err := openReader(root, stateDir)
	if err != nil {
		return out, invalid("not_a_repository", "the project's job records cannot be opened from here")
	}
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
	if action == "off" {
		saved.Auto = nil
		return autoResult{AutoPR: "off"}, f.writeConsent(saved)
	}
	base, mode, next := f.destination()
	if next != "" {
		return out, refuse("settings_incomplete", next)
	}
	to, destErr := f.publishTo(base)
	now := f.standing(to, base)
	if action == "status" {
		scope := now.publication
		scope.ByApprover = false
		out.AutoPR = "off"
		switch {
		case saved.Auto == nil:
		case destErr != nil || mode != "push-mr" || !saved.Auto.covers(scope):
			out.Note = "It was turned on for other settings: the remote, base branch or job records changed. Turn it on again to use it here."
		default:
			out = autoResult{AutoPR: "on", To: to.shown, Base: base, Since: saved.Auto.GivenAt}
			if now.ByApprover && !saved.Auto.ByApprover {
				out.Note = "Approver-only approvals still need your consent."
			}
		}
		return out, nil
	}
	if mode != "push-mr" {
		return out, refuse("merge_local", nextMergeLocal)
	}
	if destErr != nil {
		return out, destErr
	}
	saved.Auto = now
	return autoResult{AutoPR: "on", To: to.shown, Base: base, Since: now.GivenAt}, f.writeConsent(saved)
}
