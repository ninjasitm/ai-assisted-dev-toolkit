package engine

// `nitm analytics`: the private switch, what the OpenCode plugin reports in
// batches, and the events an agent reports.

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
)

const (
	maxObservations = 128
	maxTokens       = 1_000_000_000_000
	maxCost         = 1_000_000
	nearLimit       = 0.9
	clockSlack      = 5 * time.Minute
)

var (
	providerName = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`)
	modelName    = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$`)
	skillName    = regexp.MustCompile(`^[a-z0-9][a-z0-9_.:-]{0,63}$`)
)

func analyticsLabel(s string) string {
	if secretText(s) {
		return "other"
	}
	return s
}

// tokenCounts are all required: a missing number is not a zero.
type tokenCounts struct {
	Input      *int64 `json:"input"`
	Output     *int64 `json:"output"`
	CacheRead  *int64 `json:"cacheRead"`
	CacheWrite *int64 `json:"cacheWrite"`
}

// all returns the four numbers, or false when one is missing or out of range.
func (t *tokenCounts) all() (out [4]int64, ok bool) {
	if t == nil {
		return out, false
	}
	for i, n := range []*int64{t.Input, t.Output, t.CacheRead, t.CacheWrite} {
		if n == nil || *n < 0 || *n > maxTokens {
			return out, false
		}
		out[i] = *n
	}
	return out, true
}

type observation struct {
	Type        string       `json:"type"`
	Job         string       `json:"job"`
	Incarnation string       `json:"incarnation"`
	ID          string       `json:"id"`
	At          string       `json:"at"`
	Name        string       `json:"name,omitempty"`
	Provider    string       `json:"provider,omitempty"`
	Model       string       `json:"model,omitempty"`
	Tokens      *tokenCounts `json:"tokens,omitempty"`
	Cost        *float64     `json:"cost,omitempty"`
	Limit       int64        `json:"limit,omitempty"`
}

type observationBatch struct {
	SchemaVersion int `json:"schemaVersion"`
	// Generation is the session the plugin had been given when these happened.
	Generation   string        `json:"generation"`
	Observations []observation `json:"observations"`
}

type batchResult struct {
	SchemaVersion int  `json:"schemaVersion"`
	Enabled       bool `json:"enabled"`
	// Generation is for what happens after this reply; "" while off.
	Generation string `json:"generation"`
	Recorded   int    `json:"recorded"`
	Duplicate  int    `json:"duplicate"`
	// Dropped: no such job, another generation, a day no report has, or not
	// stored; the report says when that last one happened. Duplicate knows only
	// this batch and the very same one; a report counts each ID once.
	Dropped int `json:"dropped"`
}

// logged is what an observation leaves in a batch file. A step keeps its
// numbers together, and rows makes the report's rows of them.
type logged struct {
	ID      string    `json:"i"` // of the type and the plugin's ID
	At      int64     `json:"t"`
	Metric  string    `json:"m"`
	Key     string    `json:"k,omitempty"`
	Tokens  *[4]int64 `json:"u,omitempty"` // input, output, cache read and write
	Cost    float64   `json:"c,omitempty"`
	Context int       `json:"x,omitempty"` // of the context: 0 not measured, 1 room left, 2 near the limit
}

const loggedStep = "step"

// Money is counted in whole billionths, so that it adds up the same in any order.
const moneyUnit = 1e9

func digestID(of string) string {
	sum := sha256.Sum256([]byte(of))
	return hex.EncodeToString(sum[:16])
}

// rows returns the report's rows of a stored observation.
func (l logged) rows() (out []state.Count) {
	add := func(metric, key string, value float64) {
		out = append(out, state.Count{At: l.At, Metric: metric, Key: key, Value: value})
	}
	if l.Metric != loggedStep {
		add(l.Metric, l.Key, 1)
	} else if l.Tokens != nil {
		for i, kind := range tokenKinds {
			add("tokens", l.Key+":"+kind, float64(l.Tokens[i]))
		}
		if l.Cost > 0 {
			add("cost", l.Key, math.Round(l.Cost*moneyUnit))
		} else {
			add("unpriced", l.Key, 1)
		}
		if l.Context == 0 {
			add("context", "unmeasured", 1)
		} else {
			add("context", "steps", 1)
		}
		if l.Context == 2 {
			add("context", "near", 1)
		}
	}
	return out
}

// thingOf is how maintenance reads a batch: only what log lets in, in rows that
// can be added up.
func thingOf(data json.RawMessage) (out state.Thing, err error) {
	var l logged
	if err := json.Unmarshal(data, &l); err != nil {
		return out, err
	}
	out.At, out.Rows = l.At, l.rows()
	id, err := hex.DecodeString(l.ID)
	if err != nil || len(id) != len(out.ID) || !oneOf(l.Metric, loggedStep, "compaction", "skill", "reminder") || len(out.Rows) == 0 ||
		slices.ContainsFunc(out.Rows, func(n state.Count) bool { return !validRow(n) }) {
		return out, state.ErrCorrupt
	}
	copy(out.ID[:], id)
	return out, nil
}

// log validates one observation and turns it into what is stored.
func (o observation) log() (l logged, at time.Time, ok bool) {
	at, err := parseTime(o.At)
	if err != nil || at.Unix() <= 0 || !state.ValidJobID(o.Job) || !incarnationPattern.MatchString(o.Incarnation) || o.ID == "" || len(o.ID) > 256 {
		return l, at, false
	}
	l = logged{ID: digestID(o.Type + "\x00" + o.ID), At: at.Unix(), Metric: o.Type, Key: analyticsLabel(o.Name)}
	if o.Type == loggedStep {
		t, whole := o.Tokens.all()
		if o.Name != "" || !whole || o.Limit < 0 || o.Limit > maxTokens ||
			(o.Cost != nil && (math.IsNaN(*o.Cost) || *o.Cost < 0 || *o.Cost > maxCost)) {
			return l, at, false
		}
		l.Key, l.Tokens = unknownModel, &t
		provider, model := analyticsLabel(o.Provider), analyticsLabel(o.Model)
		if providerName.MatchString(provider) && modelName.MatchString(model) {
			l.Key = provider + "/" + model
		}
		if o.Cost != nil {
			l.Cost = *o.Cost
		}
		// Without a limit the step is not measured, and counted as such.
		if read := t[0] + t[2] + t[3]; o.Limit > 0 && read > 0 {
			l.Context = 1
			if float64(read) >= nearLimit*float64(o.Limit) {
				l.Context = 2
			}
		}
	} else if !oneOf(o.Type, "compaction", "skill", "reminder") || o.Provider != "" || o.Model != "" || o.Tokens != nil || o.Cost != nil || o.Limit != 0 {
		return l, at, false
	}
	return l, at, !slices.ContainsFunc(l.rows(), func(n state.Count) bool { return !validRow(n) })
}

// batchWait bounds what a plugin's batch waits; no one waits for the batch.
const batchWait = 2 * time.Second

// observe stores a plugin's batch. One invalid observation refuses the batch.
func observe(store *state.Store, data []byte) (batchResult, contract.ExitCode, error) {
	out := batchResult{SchemaVersion: contract.SchemaVersion}
	var in observationBatch
	if len(data) > maxGateBytes || contract.Decode(bytes.NewReader(data), &in) != nil || len(in.Observations) > maxObservations {
		return out, contract.ExitFailure, errors.New("invalid batch")
	}
	now := time.Now()
	byJob := map[string][]logged{} // by incarnation
	live := map[string]string{}    // id to incarnation
	seen := map[string]bool{}
	for _, o := range in.Observations {
		l, at, ok := o.log()
		if !ok {
			return out, contract.ExitFailure, errors.New("invalid batch")
		}
		if _, known := live[o.Job]; !known {
			live[o.Job] = ""
			if j, err := store.GetJob(o.Job); err == nil && j.Factory != nil {
				live[o.Job] = j.Incarnation
			}
		}
		if live[o.Job] != o.Incarnation || at.After(now.Add(clockSlack)) || at.Before(now.AddDate(0, 0, 1-state.RetentionDays)) {
			continue
		}
		if key := o.Incarnation + l.ID; seen[key] {
			out.Duplicate++
		} else {
			seen[key] = true
			byJob[o.Incarnation] = append(byJob[o.Incarnation], l)
		}
	}
	ctx, col := context.Background(), collecting(store)
	if col.Token() != in.Generation {
		col, out.Duplicate = nil, 0
	}
	for incarnation, list := range byJob {
		var ids []string
		newest := int64(0)
		for _, l := range list {
			ids, newest = append(ids, l.ID), max(newest, l.At)
		}
		stored, err := col.AddBatch(ctx, batchWait, incarnation, dayOf(newest), state.BatchID(ids), list)
		switch {
		case stored:
			out.Recorded += len(list)
		case err == nil:
			out.Duplicate += len(list)
		}
		if errors.Is(err, state.ErrFull) {
			days := map[string]bool{}
			for _, l := range list {
				if day := dayOf(l.At); !days[day] {
					_ = store.NoteMissed(time.Unix(l.At, 0), err)
					days[day] = true
				}
			}
		} else {
			_ = store.NoteMissed(now, err)
		}
	}
	_ = store.MaintainAnalytics(ctx, batchWait, now, thingOf)
	out.Generation = collecting(store).Token()
	out.Enabled = out.Generation != ""
	out.Dropped = len(in.Observations) - out.Recorded - out.Duplicate
	return out, contract.ExitOK, nil
}

func dayOf(at int64) string { return time.Unix(at, 0).UTC().Format("2006-01-02") }

// analyticsStore is the repository's factory record, where analytics lives. It
// is "" outside a checkout.
func analyticsStore(root string) (string, error) {
	repo, err := findRepo(root)
	if err != nil {
		if inCheckout(root) {
			return "", err
		}
		return "", nil
	}
	return factoryStateDir(repo, "")
}

// ProjectStateFolder returns the protected Factory state folder for a checkout.
func ProjectStateFolder(root string) (string, error) {
	dir, err := analyticsStore(root)
	if err != nil {
		return "", err
	}
	if dir == "" {
		return "", errors.New("not a project checkout")
	}
	err = inPrivate(dir, filepath.Join(dir, "placeholder"), true, func(*os.Root, string) error { return nil })
	return dir, err
}

// EnableAnalytics applies the same project-scoped switch as analytics on.
func EnableAnalytics(root string) (any, contract.ExitCode, error) {
	dir, err := analyticsStore(root)
	if err != nil {
		return nil, contract.ExitFailure, err
	}
	if dir == "" {
		return nil, contract.ExitFailure, errors.New("not a repository")
	}
	return switchAnalytics(dir, "on")
}

// switchAnalytics is `analytics off|on|erase`.
func switchAnalytics(dir, what string) (any, contract.ExitCode, error) {
	s, err := state.Open(dir, state.Options{})
	if err != nil {
		return nil, contract.ExitFailure, err
	}
	switch what {
	case "off":
		err = s.SetAnalytics(false)
	case "on":
		err = s.SetAnalytics(true)
	case "erase":
		err = s.EraseAnalytics()
	}
	out := map[string]any{"schemaVersion": contract.SchemaVersion, "enabled": s.AnalyticsOn(), "erased": what == "erase"}
	var left *state.LeftError
	switch {
	case errors.As(err, &left):
		// An unfinished erase also blocks switching on.
		out["left"] = left.Paths[:min(len(left.Paths), 20)]
		if what == "erase" {
			out["erased"] = false
			out["error"] = "not everything could be removed; look at what is left, then erase again"
			return out, contract.ExitFailure, nil
		}
		if what == "on" {
			out["error"] = "analytics remains off until the erase finishes; look at what is left, then erase again"
			return out, contract.ExitFailure, nil
		}
	case err != nil:
		return nil, contract.ExitFailure, err
	}
	return out, contract.ExitOK, nil
}

// setUpAnalytics is `analytics setup`: the user's decision was that setup turns
// it on and says so. It does that only in a project that never had settings, and
// leaves every other as it is. With dryRun it says what it would do.
func setUpAnalytics(dir string, dryRun bool) (any, contract.ExitCode, error) {
	known := state.KnownAnalytics(dir)
	enabled, changed := !known, !known
	if known || !dryRun {
		open := state.Open
		if known {
			open = state.OpenExisting
		}
		s, err := open(dir, state.Options{})
		if err == nil && !known {
			changed, err = s.StartAnalytics()
		}
		if err != nil && !errors.Is(err, state.ErrNotFound) {
			return nil, contract.ExitFailure, err
		}
		enabled = s != nil && s.AnalyticsOn()
	}
	return map[string]any{"schemaVersion": contract.SchemaVersion, "enabled": enabled, "changed": changed}, contract.ExitOK, nil
}

// recordEvent is `analytics record`. A job's event is bound to the job that
// has the id now.
func recordEvent(s *state.Store, e state.Event) (any, contract.ExitCode, error) {
	col := collecting(s)
	if e.Job != "" {
		j, err := s.GetJob(e.Job)
		_, retired := os.Lstat(filepath.Join(s.Root(), "retired", e.Job))
		switch {
		case errors.Is(err, state.ErrNotFound) && retired == nil: // deleted for good
			return map[string]any{"recorded": false}, contract.ExitRefused, nil
		case err == nil && e.Incarnation != "" && e.Incarnation != j.Incarnation:
			return map[string]any{"recorded": false}, contract.ExitRefused, nil
		case err == nil:
			e.Incarnation = j.Incarnation
		}
	}
	e.Name = analyticsLabel(e.Name)
	recorded, err := s.RecordEvent(col, e)
	if errors.Is(err, state.ErrFull) || errors.Is(err, state.ErrBusy) {
		err = nil // the report says so
	}
	_ = s.MaintainAnalytics(context.Background(), batchWait, time.Now(), thingOf)
	return map[string]any{"recorded": recorded}, contract.ExitOK, err
}
