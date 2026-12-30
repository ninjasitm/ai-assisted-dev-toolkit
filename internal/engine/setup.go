package engine

// Setup checks: does the toolkit fit this checkout? Node's doctor says what is
// installed and what applies, the checks here read the rest, and the last 50
// results stay in a private file outside the repository. Nothing in a checkout
// is run, no network is used and no model is asked.

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
)

const (
	// setupChecks counts changes in what a check means.
	setupChecks   = 3
	maxSetupRuns  = 50
	maxSetupStore = 32 << 20
	setupFile     = "setup.json"
	setupErased   = "erased" // changes with every erase
	setupTime     = 4 * time.Second
)

// SetupHelper is what the process that owns the facts says it is. The zero
// value means there is none.
type SetupHelper struct {
	Package     string
	Definitions string
}

// SetupReport is what the Evals page and doctor show.
type SetupReport struct {
	SchemaVersion int         `json:"schemaVersion"`
	Checkout      string      `json:"checkout"`
	Harness       string      `json:"harness"`
	Version       string      `json:"version"`
	CheckedOn     *string     `json:"checkedOn"`
	Setup         *SetupState `json:"setup"` // null before the first check
	History       []SetupRun  `json:"history"`
	Practice      []any       `json:"practice"`
	// Project names the served checkout; the server sets it.
	Project string `json:"project,omitempty"`
	// Removal is there only in the answer to a removal.
	Removal *SetupRemoval `json:"removal,omitempty"`
}

// SetupRun is one earlier check. Fixed and Added are titles.
type SetupRun struct {
	ID            string   `json:"id"`
	Day           string   `json:"day"`
	Version       string   `json:"version"`
	Gaps          int      `json:"gaps"`
	Unchecked     *int     `json:"unchecked"` // null when an older run lacks evidence
	Fixed         []string `json:"fixed"`
	Added         []string `json:"added"`
	Bytes         *int     `json:"bytes"`
	ChecksChanged bool     `json:"checksChanged"`
	First         bool     `json:"first"`
}

type savedRun struct {
	ID        int      `json:"id"`
	Day       string   `json:"day"`
	Version   string   `json:"version"`
	Bytes     *int     `json:"bytes"`
	Gaps      []string `json:"gaps"`
	Unchecked []string `json:"unchecked"`
	Passed    []string `json:"passed"`
	Scope     string   `json:"scope"`  // what was checked and how, as a digest
	Result    string   `json:"result"` // digest of all that was saved with it
}

// savedSetup is the private file: check ids, counts and digests. No source and
// no prompt is kept.
type savedSetup struct {
	Schema      int              `json:"schema"`
	Checks      string           `json:"checks"`
	Definitions string           `json:"definitions"`
	Harnesses   []string         `json:"harnesses"`
	Findings    setupFindings    `json:"findings"`
	Prints      map[place]string `json:"prints"`
	Runs        []savedRun       `json:"runs"`
}

// setupVersionOfChecks changes whenever this engine checks something else.
func setupVersionOfChecks() string {
	return fmt.Sprintf("%d-%x", setupChecks, sha256.Sum256([]byte(setupCheckNames())))
}

// CheckoutRoot is the top of the checkout that holds root.
func CheckoutRoot(root string) (string, error) {
	r, err := findRepo(root)
	return r.Checkout, err
}

// setupDir is the private folder of one checkout. Each worktree has its own.
func setupDir(root, stateDir string) (string, error) {
	common := ""
	repo, err := findRepo(root)
	if err == nil {
		common = repo.Common
	} else if errors.Is(err, errPractice) {
		return "", err
	} else {
		repo = gitRepo{Main: root, Checkout: root}
	}
	if stateDir == "" {
		config, err := os.UserConfigDir()
		if err != nil {
			return "", err
		}
		stateDir = filepath.Join(config, "nitm", "setup")
	}
	if stateDir, err = filepath.Abs(stateDir); err != nil {
		return "", err
	}
	return factoryStateDir(repo, filepath.Join(stateDir, fmt.Sprintf("%x", sha256.Sum256([]byte(root+"\x00"+common)))))
}

// loadSetup reads the saved state. One that does not read is as good as none.
func loadSetup(dir string) (*savedSetup, error) {
	at := filepath.Join(dir, setupFile)
	info, err := lstatPrivate(dir, at)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, errSetupUnsafe
	}
	data, err := readPrivate(dir, at, maxSetupStore)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return parseSetup(data), nil
}

// parseSetup returns nil unless every field is there and the last result is the
// one the last run counted. A record that lost a part must not look better.
func parseSetup(data []byte) *savedSetup {
	var s savedSetup
	tree, err := setupTree(json.NewDecoder(bytes.NewReader(data)), 0)
	if err != nil || !setupShape(tree, reflect.TypeOf(s)) || json.Unmarshal(data, &s) != nil ||
		s.Schema != setupSchema || len(s.Runs) == 0 || len(s.Runs) > maxSetupRuns {
		return nil
	}
	last, f := s.Runs[len(s.Runs)-1], s.Findings
	if last.Result != s.sum() || last.Version == "" || !setupDigest.MatchString(s.Definitions) || len(s.Prints) == 0 && len(f.Unchecked) == 0 ||
		!slices.Equal(last.Gaps, findingIDs(f.Gaps)) || !slices.Equal(last.Unchecked, findingIDs(f.Unchecked)) || !slices.Equal(last.Passed, f.Passed) {
		return nil
	}
	return &s
}

// sum ties the last run to everything saved about it.
func (s savedSetup) sum() string {
	s.Runs = nil
	data, _ := json.Marshal(s)
	return fmt.Sprintf("%x", sha256.Sum256(data))
}

// setupErasure is the last erase of the record in dir. A check that began
// before one must not write its result after it.
func setupErasure(dir string) string {
	data, err := readPrivate(dir, filepath.Join(dir, setupErased), 64)
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return "unreadable"
	}
	return string(data)
}

func saveSetup(dir string, s *savedSetup) error {
	data, err := json.Marshal(s)
	if err != nil || len(data) > maxSetupStore {
		return errors.Join(err, errSetupUnsafe)
	}
	return writeSetup(dir, setupFile, data)
}

// writeSetup replaces one file of the private folder.
func writeSetup(dir, name string, data []byte) error {
	return writePrivate(dir, filepath.Join(dir, name), data)
}

// lockSetup makes the private folder and holds it for one change.
func lockSetup(dir string) (release func(), err error) {
	if err := makePrivate(dir, dir); err != nil {
		return nil, errors.Join(err, errSetupUnsafe)
	}
	if err := storeUnmounted(dir); err != nil {
		return nil, errors.Join(err, errSetupUnsafe)
	}
	return holdCleanup(dir)
}

// setupBeforeSave lets a test act between a check and its record.
var setupBeforeSave = func() {}

// CheckSetup checks the checkout at root now and saves the result. facts is
// what Node's doctor sent; without valid facts nothing is known, and nothing is
// saved. The error is about the private folder only.
func CheckSetup(ctx context.Context, root, stateDir string, facts []byte) (SetupReport, error) {
	return checkSetup(ctx, root, stateDir, facts, false)
}

func checkSetup(ctx context.Context, root, stateDir string, facts []byte, transient bool) (SetupReport, error) {
	ctx, cancel := context.WithTimeout(ctx, setupTime)
	defer cancel()
	dir, err := setupDir(root, stateDir)
	if err != nil {
		return SetupReport{}, err
	}
	erased := setupErasure(dir)
	c := &setupCheck{setupFiles: newSetupFiles(ctx, root)}
	c.facts, _ = decodeSetupFacts(facts, root)
	c.run()
	if transient {
		r := setupReport(root, nil, c.out.render())
		if c.facts != nil {
			day := time.Now().Format("2006-01-02")
			r.Version, r.Harness, r.CheckedOn, r.Setup.Bytes = c.facts.Package, harnessNames(c.facts.Selection.Harnesses), &day, c.bytes
		}
		return r, nil
	}
	if c.facts == nil {
		saved, err := loadSetup(dir)
		if err != nil {
			return SetupReport{}, err
		}
		// What was saved is about another moment, so only its history is shown.
		r := setupReport(root, saved, nil)
		r.Setup = c.out.render()
		return r, nil
	}
	setupBeforeSave()
	release, err := lockSetup(dir)
	if err != nil {
		return SetupReport{}, err
	}
	defer release()
	day := time.Now().Format("2006-01-02")
	if setupErasure(dir) != erased {
		// The person asked for no record: show the result, keep nothing.
		r := setupReport(root, nil, c.out.render())
		r.Version, r.Harness, r.CheckedOn, r.Setup.Bytes = c.facts.Package, harnessNames(c.facts.Selection.Harnesses), &day, c.bytes
		return r, nil
	}
	saved, err := loadSetup(dir)
	if err != nil {
		return SetupReport{}, err
	}
	if saved == nil {
		saved = &savedSetup{Schema: setupSchema}
	}
	f := c.facts
	saved.Checks, saved.Definitions, saved.Harnesses = setupVersionOfChecks(), f.Definitions, f.Selection.Harnesses
	saved.Findings, saved.Prints = c.out, c.prints
	parts := []string{}
	for _, s := range f.Skills {
		parts = append(parts, "skill "+s.Name+" "+s.Scope+" "+s.Path)
	}
	for _, s := range f.Commands {
		parts = append(parts, "command "+s.Name+" "+s.Harness+" "+s.Scope+" "+s.Path)
	}
	scope, _ := json.Marshal([]any{saved.Checks, f.Definitions, f.Package, f.Type, f.Mode, sorted(f.Selection.Harnesses),
		sorted(f.Selection.Exclude), sorted(f.Selection.Only), f.Factory.Requested, f.Hooks.Requested,
		sorted(parts)}) // not NotRelevant: removing a part is no change of the checks
	run := savedRun{ID: 1, Day: day, Version: f.Package, Bytes: c.bytes,
		Gaps: findingIDs(c.out.Gaps), Unchecked: findingIDs(c.out.Unchecked), Passed: c.out.Passed,
		Scope: fmt.Sprintf("%x", sha256.Sum256(scope))}
	if n := len(saved.Runs); n > 0 {
		run.ID = saved.Runs[n-1].ID + 1
	}
	saved.Runs = append(saved.Runs, run)
	saved.Runs = saved.Runs[max(0, len(saved.Runs)-maxSetupRuns):]
	saved.Runs[len(saved.Runs)-1].Result = saved.sum()
	if err := saveSetup(dir, saved); err != nil {
		return SetupReport{}, err
	}
	return setupReport(root, saved, c.out.render()), nil
}

func sorted(list []string) []string {
	list = slices.Clone(list)
	slices.Sort(list)
	return list
}

func findingIDs(list []setupFinding) []string {
	ids := []string{}
	for _, f := range list {
		ids = append(ids, f.ID)
	}
	return ids
}

// ReadSetup returns the last result, or says that it no longer holds. helper is
// nil when the caller does not know who would send the facts.
func ReadSetup(ctx context.Context, root, stateDir string, helper *SetupHelper) (SetupReport, error) {
	ctx, cancel := context.WithTimeout(ctx, setupTime)
	defer cancel()
	dir, err := setupDir(root, stateDir)
	if err != nil {
		return SetupReport{}, err
	}
	saved, err := loadSetup(dir)
	if err != nil || saved == nil {
		return setupReport(root, nil, nil), err
	}
	last := saved.Runs[len(saved.Runs)-1]
	scope, valid := recordedSetupHarnesses(root)
	if saved.Checks != setupVersionOfChecks() ||
		helper != nil && (helper.Definitions != saved.Definitions || helper.Package != last.Version) ||
		!valid || !slices.Equal(sorted(scope), sorted(saved.Harnesses)) ||
		newSetupFiles(ctx, root).changed(saved.Prints) {
		stale := setupFindings{}.render()
		stale.Status, stale.Stale, stale.Unchecked = "unknown", true, []SetupUnchecked{}
		return setupReport(root, saved, stale), nil
	}
	return setupReport(root, saved, saved.Findings.render()), nil
}

// The app never reuses a result for a different or damaged recorded selection.
func recordedSetupHarnesses(root string) ([]string, bool) {
	read := func(name string) (map[string]json.RawMessage, bool) {
		b, err := setupRead(root, name, maxSetupFile)
		if errors.Is(err, fs.ErrNotExist) {
			return map[string]json.RawMessage{}, true
		}
		if err != nil {
			return nil, false
		}
		decoder := json.NewDecoder(bytes.NewReader(b))
		_, err = setupTree(decoder, 0)
		if err != nil {
			return nil, false
		}
		if _, err = decoder.Token(); err != io.EOF {
			return nil, false
		}
		var result map[string]json.RawMessage
		ok := json.Unmarshal(b, &result) == nil && result != nil
		return result, ok
	}
	manifest, ok := read(".nitm/manifest.json")
	if !ok {
		return nil, false
	}
	var names []string
	if raw, present := manifest["harnesses"]; present {
		if json.Unmarshal(raw, &names) != nil || names == nil {
			return nil, false
		}
		seen := map[string]bool{}
		for _, name := range names {
			if setupHarnesses[name] == "" || seen[name] {
				return nil, false
			}
			seen[name] = true
		}
	}
	config, ok := read(".nitm/toolkit.json")
	if !ok || !validPlaceholderDocs(root, config["placeholderDocs"]) {
		return nil, false
	}
	lists := make(map[string][]string)
	for _, key := range []string{"exclude", "only"} {
		if raw, present := config[key]; present {
			var values []string
			if json.Unmarshal(raw, &values) != nil || values == nil {
				return nil, false
			}
			for _, value := range values {
				if setupHarnesses[value] == "" && !oneOf(value, "factory", "prisma",
					"bkt-cli", "gh-cli", "glab-cli", "acli", "linear-cli") {
					return nil, false
				}
			}
			lists[key] = values
		}
	}
	result := []string{}
	for _, name := range names {
		if !slices.Contains(lists["exclude"], name) && (len(lists["only"]) == 0 || slices.Contains(lists["only"], name)) {
			result = append(result, name)
		}
	}
	return result, true
}

// EraseSetup removes the history of the checkout at root and its last result.
func EraseSetup(root, stateDir string) error {
	dir, err := setupDir(root, stateDir)
	if err != nil {
		return err
	}
	release, err := lockSetup(dir)
	if err != nil {
		return err
	}
	defer release()
	// The mark first, so a check that is running now finds it.
	mark := make([]byte, 16)
	if _, err := rand.Read(mark); err != nil {
		return err
	}
	if err := writeSetup(dir, setupErased, []byte(fmt.Sprintf("%x", mark))); err != nil {
		return err
	}
	if err := removePrivate(dir, filepath.Join(dir, setupFile)); !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	return nil
}

func harnessNames(ids []string) string {
	var names []string
	for _, h := range ids {
		if name := setupHarnesses[h]; name != "" {
			names = append(names, name)
		}
	}
	return strings.Join(names, ", ")
}

func setupReport(root string, saved *savedSetup, setup *SetupState) SetupReport {
	r := SetupReport{SchemaVersion: contract.SchemaVersion, Checkout: projectName(root), Setup: setup, History: []SetupRun{}, Practice: []any{}}
	if saved == nil {
		return r
	}
	r.Harness = harnessNames(saved.Harnesses)
	titles := func(ids []string, keep func(string) bool) []string {
		out := []string{}
		for _, id := range ids {
			if title := setupGaps[id].title; title != "" && keep(id) {
				out = append(out, title)
			}
		}
		return out
	}
	for i, run := range saved.Runs {
		out := SetupRun{ID: strconv.Itoa(run.ID), Day: run.Day, Version: run.Version, Gaps: len(run.Gaps), Bytes: run.Bytes,
			Fixed: []string{}, Added: []string{}, First: run.ID == 1}
		if run.Unchecked != nil {
			count, known := 0, true
			for _, id := range run.Unchecked {
				text, ok := setupUnchecked[id]
				if !ok {
					known = false
				} else if text.required {
					count++
				}
			}
			if known {
				out.Unchecked = &count
			}
		}
		if i > 0 {
			before := saved.Runs[i-1]
			if out.ChecksChanged = run.Scope != before.Scope; !out.ChecksChanged {
				// Fixed is proven by a pass, and new by an earlier one.
				out.Fixed = titles(before.Gaps, func(id string) bool { return slices.Contains(run.Passed, id) })
				out.Added = titles(run.Gaps, func(id string) bool { return slices.Contains(before.Passed, id) })
			}
			if i == len(saved.Runs)-1 && !out.ChecksChanged && run.Bytes != nil && before.Bytes != nil && setup != nil && !setup.Stale {
				delta := *run.Bytes - *before.Bytes
				setup.Delta = &delta
			}
		}
		r.History = append(r.History, out)
	}
	last := saved.Runs[len(saved.Runs)-1]
	r.Version, r.CheckedOn = last.Version, &last.Day
	if setup != nil {
		setup.Bytes = last.Bytes
	}
	return r
}

// setupCommand is `nitm setup check|history|erase`.
func setupCommand(ctx context.Context, args []string, stdin io.Reader) (any, contract.ExitCode, error) {
	flags := flag.NewFlagSet("nitm", flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	root := flags.String("root", ".", "checkout")
	store := flags.String("state", "", "private local state directory")
	transient := flags.Bool("transient", false, "do not save this check")
	if len(args) == 0 || !oneOf(args[0], "check", "history", "erase") || flags.Parse(args[1:]) != nil || flags.NArg() != 0 {
		return nil, contract.ExitFailure, usage
	}
	if *transient && args[0] != "check" {
		return nil, contract.ExitFailure, usage
	}
	at, err := filepath.Abs(*root)
	if err == nil {
		at, err = filepath.EvalSymlinks(at)
	}
	if err != nil {
		return nil, contract.ExitFailure, err
	}
	var r SetupReport
	switch args[0] {
	case "check":
		facts, readErr := io.ReadAll(io.LimitReader(stdin, MaxSetupFacts+1))
		if readErr != nil {
			facts = nil
		}
		r, err = checkSetup(ctx, at, *store, facts, *transient)
	case "history":
		r, err = ReadSetup(ctx, at, *store, nil)
	case "erase":
		if err = EraseSetup(at, *store); err == nil {
			return map[string]any{"schemaVersion": contract.SchemaVersion, "outcome": contract.OutcomeOK, "erased": true}, contract.ExitOK, nil
		}
	}
	if err != nil {
		return nil, contract.ExitFailure, err
	}
	return r, contract.ExitOK, nil
}
