package engine

// The report the app's Analytics page reads: a period, the equal one before it
// and what is open now.

import (
	"cmp"
	"context"
	"encoding/hex"
	"errors"
	"io/fs"
	"math"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
)

const maxReportRows = 100000

var reportRanges = map[string]int{"day": 1, "week": 7, "month": 30, "year": 365}

// ErrReportRange reports a range or end date the report does not have.
var ErrReportRange = errors.New("analytics: unknown range or date")

// analyticsFinalCheck leaves the terminal's historical off-report behavior intact.
func analyticsFinalCheck(err error, reportErrors bool) error {
	if reportErrors && err != nil && !errors.Is(err, state.ErrAnalyticsOff) {
		return err
	}
	return nil
}

// AnalyticsReport is the whole answer. A row is
// [day, metric, key, job index, value].
type AnalyticsReport struct {
	SchemaVersion int           `json:"schemaVersion"`
	Range         string        `json:"range"`
	End           string        `json:"end"`
	Today         string        `json:"today"`
	Enabled       bool          `json:"enabled"`
	Warnings      []string      `json:"warnings"`
	Sources       reportSources `json:"sources"`
	Jobs          []reportJob   `json:"jobs"`
	Now           reportNow     `json:"now"`
	Rows          [][]any       `json:"rows"`
}

type reportSources struct {
	History    bool   `json:"history"`
	Reported   bool   `json:"reported"`
	PluginDays [2]int `json:"pluginDays"`
	// RepeatsUnknown: some refusals came without a tool-call ID, so one that was
	// asked twice counts twice.
	RepeatsUnknown bool `json:"repeatsUnknown"`
	// CompleteFrom: what the plugin saw before this day was dropped to make
	// room, all or part of it. "" when neither period is affected.
	CompleteFrom string `json:"completeFrom"`
}

type reportJob struct {
	ID          string `json:"id"`
	Incarnation string `json:"incarnation"`
	Archived    bool   `json:"archived"`
}

type reportNow struct {
	Open    []int   `json:"open"`
	Stopped []int   `json:"stopped"`
	Pending [][]any `json:"pending"`
}

type rowKey struct {
	day, metric, key string
	job              int
}

type reportBuilder struct {
	out      AnalyticsReport
	from     string // first day of the earlier period
	oldest   string
	seen     map[string]bool // days the plugin was there
	days     map[int64]string
	valid    map[[2]string]bool
	live     map[string]state.Job // by incarnation
	index    map[string]int
	sums     map[rowKey]float64
	order    []rowKey
	warnings map[string]bool
}

// found is what the files of one job hold, kept apart until all are read.
type found struct {
	counts   []state.Count
	events   []state.DatedEvent
	days     map[string]bool
	warnings []string
	unnamed  bool
}

// rowKeys is every kind of row there is, with the keys it may have. What does
// not fit is never shown, whatever a file says.
var rowKeys = map[string]func(key string) bool{
	"merged":    func(k string) bool { return k == "" || jobRoutes[k] },
	"abandoned": noKey,
	"lead":      noKey,
	"stage":     func(k string) bool { _, known := factoryStages[k]; return known || k == "approach" },
	"stopped":   noKey,
	"round":     noKey,
	"request":   func(k string) bool { return decisionKinds[k] },
	"wait":      func(k string) bool { return decisionKinds[k] },
	"answer": func(k string) bool {
		kind, effect, _ := strings.Cut(k, ":")
		return decisionKinds[kind] && answerEffects[effect]
	},
	"review": func(k string) bool {
		l, v, _ := strings.Cut(k, ":")
		return analyticsName.MatchString(l) && oneOf(v, "PASS", "CHANGES")
	},
	"firstApproval": func(k string) bool { return oneOf(k, "APPROVE", "ESCALATE") },
	"repeat":        reportedName.MatchString,
	"failed":        reportedName.MatchString,
	"rework":        func(k string) bool { return contract.ReworkClass(k).Valid() },
	"blocked":       func(k string) bool { return blockReasons[k] },
	"reminder":      func(k string) bool { return k == "docs" },
	"skill":         skillName.MatchString,
	"compaction":    noKey,
	"context":       func(k string) bool { return oneOf(k, "steps", "near", "unmeasured") },
	"tokens": func(k string) bool {
		i := strings.LastIndexByte(k, ':')
		return i > 0 && slices.Contains(tokenKinds[:], k[i+1:]) && validModel(k[:i])
	},
	"cost":     validModel,
	"unpriced": validModel,
}

const unknownModel = "unknown"

var (
	// jobRoutes are the ones checkFields lets a job have.
	jobRoutes = map[string]bool{string(contract.RoutePlanOnly): true, string(contract.RouteFullFeature): true,
		string(contract.RouteAdjustment): true, string(contract.RouteOther): true}
	tokenKinds    = [4]string{"input", "output", "cache_read", "cache_write"}
	decisionKinds = map[string]bool{kindSpec: true, kindPlan: true, kindAcceptance: true, kindQuestion: true, kindStuck: true, kindApproval: true}
	answerEffects = map[string]bool{effectApprove: true, effectChanges: true, effectAccept: true, effectAnswer: true, effectRetry: true, effectLeave: true, replyFeedback: true}
	blockReasons  = setOf("spec_unconfirmed plan_unconfirmed outcome_unconfirmed approval_missing verification_required documentation_required " +
		"job_stopped approach_unreviewed reviews_missing direct_publish protected_file other")
	reportedName = regexp.MustCompile(`^[a-z0-9][a-z0-9._:-]{0,79}$`)
)

func noKey(k string) bool { return k == "" }

func validModel(k string) bool {
	provider, model, ok := strings.Cut(k, "/")
	return k == unknownModel || ok && providerName.MatchString(provider) && modelName.MatchString(model)
}

func validRow(c state.Count) bool { return validKey(c.Metric, c.Key) && c.ValidCount() }

func validKey(metric, key string) bool {
	valid := rowKeys[metric]
	return valid != nil && valid(key)
}

func (b *reportBuilder) job(j state.Job) int {
	n, ok := b.index[j.Incarnation]
	if !ok {
		n = len(b.out.Jobs)
		b.index[j.Incarnation] = n
		b.out.Jobs = append(b.out.Jobs, reportJob{ID: j.ID, Incarnation: j.Incarnation, Archived: cleaned(j)})
	}
	return n
}

// day is the UTC day of a time.
func (b *reportBuilder) day(at int64) string {
	day, ok := b.days[at/86400]
	if !ok {
		day = dayOf(at)
		b.days[at/86400] = day
	}
	return day
}

// inside reports a day of either period.
func (b *reportBuilder) inside(day string) bool {
	return day >= b.from && day <= b.out.End && day >= b.oldest
}

// add takes one count of a job when it falls in either period.
func (b *reportBuilder) add(j state.Job, c state.Count) {
	day := b.day(c.At)
	if !b.inside(day) {
		return
	}
	// A report holds many counts of a few kinds.
	kind := [2]string{c.Metric, c.Key}
	valid, known := b.valid[kind]
	if !known {
		valid = validKey(c.Metric, c.Key)
		b.valid[kind] = valid
	}
	if !valid || !c.ValidCount() {
		b.warnings["corrupt"] = true
		return
	}
	k := rowKey{day, c.Metric, c.Key, b.job(j)}
	switch c.Metric {
	case "lead", "stage", "wait": // one row each: the page takes their middle
		if len(b.out.Rows) >= maxReportRows {
			b.warnings["limit"] = true
			return
		}
		b.out.Rows = append(b.out.Rows, []any{k.day, k.metric, k.key, k.job, c.Value})
	default:
		if _, ok := b.sums[k]; !ok {
			b.order = append(b.order, k)
		}
		b.sums[k] += c.Value
	}
}

// ReadAnalytics builds the report for a range ending on end ("latest" is
// yesterday, UTC). It changes no job.
func ReadAnalytics(ctx context.Context, root, stateDir, span, end string) (AnalyticsReport, error) {
	return readAnalytics(ctx, root, stateDir, span, end, false)
}

// ReadAnalyticsUI reports settings errors to the local UI rather than hiding them.
func ReadAnalyticsUI(ctx context.Context, root, stateDir, span, end string) (AnalyticsReport, error) {
	return readAnalytics(ctx, root, stateDir, span, end, true)
}

func readAnalytics(ctx context.Context, root, stateDir, span, end string, reportErrors bool) (AnalyticsReport, error) {
	now := time.Now().UTC()
	today := now.Format("2006-01-02")
	days := reportRanges[span]
	if end == "latest" {
		end = now.AddDate(0, 0, -1).Format("2006-01-02")
	}
	last, err := time.Parse("2006-01-02", end)
	if days == 0 || err != nil || end > today || last.Year() < 2000 {
		return AnalyticsReport{}, ErrReportRange
	}
	b := &reportBuilder{
		out: AnalyticsReport{SchemaVersion: contract.SchemaVersion, Range: span, End: end, Today: today, Enabled: true,
			Warnings: []string{}, Jobs: []reportJob{}, Rows: [][]any{},
			Now: reportNow{Open: []int{}, Stopped: []int{}, Pending: [][]any{}}},
		from:   last.AddDate(0, 0, 1-2*days).Format("2006-01-02"),
		oldest: now.AddDate(0, 0, 1-state.RetentionDays).Format("2006-01-02"),
		seen:   map[string]bool{}, live: map[string]state.Job{}, index: map[string]int{}, days: map[int64]string{}, valid: map[[2]string]bool{},
		sums: map[rowKey]float64{}, warnings: map[string]bool{},
	}
	empty := b.out // for when nothing may be shown
	f, err := openReader(root, stateDir)
	if err != nil {
		return b.out, err
	}
	empty.Enabled = false
	if f.store == nil {
		return empty, nil
	}
	col, err := f.store.Collection()
	if err != nil {
		if errors.Is(err, state.ErrAnalyticsOff) {
			return empty, nil
		}
		if !reportErrors {
			if errors.Is(err, state.ErrAnalyticsLost) {
				empty.Warnings = []string{"corrupt"}
			}
			return empty, nil
		}
		return empty, err
	}
	b.out.Sources.History = true
	jobs, err := f.store.ListJobs()
	if err != nil && !errors.Is(err, state.ErrNotFound) {
		b.warnings["corrupt"] = true
	}
	for _, j := range jobs {
		if ctx.Err() != nil {
			b.warnings["partial"] = true
			break
		}
		if j.Factory != nil && !f.store.Purged(j.Incarnation) {
			b.live[j.Incarnation] = j
			b.read(ctx, f.store, col, j, now)
		}
	}
	b.plugin(col, last, days)
	// Files are never changed, so what was read is right unless it was removed.
	switch err := col.Check(); {
	case errors.Is(err, state.ErrAnalyticsChanged):
		empty.Enabled, empty.Warnings = true, []string{"reset"}
		return empty, nil
	case err != nil:
		return empty, analyticsFinalCheck(err, reportErrors)
	}
	for incarnation := range b.live {
		if f.store.Purged(incarnation) {
			return readAnalytics(ctx, root, stateDir, span, end, reportErrors) // without it
		}
	}

	slices.SortStableFunc(b.order, func(x, y rowKey) int {
		return cmp.Or(cmp.Compare(x.day, y.day), cmp.Compare(x.metric, y.metric), cmp.Compare(x.key, y.key), cmp.Compare(x.job, y.job))
	})
	for _, k := range b.order {
		if len(b.out.Rows) >= maxReportRows {
			b.warnings["limit"] = true
			break
		}
		value := b.sums[k]
		if k.metric == "cost" { // money, to the millionth
			value = math.Round(value/(moneyUnit/1e6)) / 1e6
		}
		b.out.Rows = append(b.out.Rows, []any{k.day, k.metric, k.key, k.job, value})
	}
	if col.ErasedOn() != "" && col.ErasedOn() >= b.from {
		b.warnings["reset"] = true
	}
	if ctx.Err() == nil {
		b.current(root, stateDir, now)
	}
	for _, w := range []string{"partial", "clock", "corrupt", "limit", "reset"} {
		if b.warnings[w] {
			b.out.Warnings = append(b.out.Warnings, w)
		}
	}
	return b.out, nil
}

// read adds what is known of one job: what its revisions say and what its files
// hold.
func (b *reportBuilder) read(ctx context.Context, store *state.Store, col *state.Collection, j state.Job, now time.Time) {
	counts, done, damaged := countHistory(ctx, store, col, j)
	before := len(b.out.Rows) + len(b.order)
	for _, count := range counts.Counts {
		b.add(j, count)
	}
	if counts.Clock && len(b.out.Rows)+len(b.order) > before {
		b.warnings["clock"] = true
	}
	if damaged {
		b.warnings["corrupt"] = true
	}
	if counts.Unknown || !done && !damaged {
		b.warnings["partial"] = true
	}
	f, again := b.files(ctx, col, j, now)
	for again && ctx.Err() == nil {
		f, again = b.files(ctx, col, j, now)
	}
	if again {
		b.warnings["partial"] = true
	}
	for _, count := range f.counts {
		b.add(j, count)
	}
	for day := range f.days {
		b.seen[day] = true
	}
	for _, w := range f.warnings {
		b.warnings[w] = true
	}
	b.out.Sources.RepeatsUnknown = b.out.Sources.RepeatsUnknown || f.unnamed
	b.reported(j, f.events)
}

// files reads a job's files, each thing once and on the first day it was seen.
// again says that maintenance added up batches while they were read, so that
// some may have been missed.
func (b *reportBuilder) files(ctx context.Context, col *state.Collection, j state.Job, now time.Time) (out found, again bool) {
	out.days = map[string]bool{}
	warn := func(w string) { out.warnings = append(out.warnings, w) }
	files, foreign, err := col.Files(j.Incarnation)
	if foreign || err != nil {
		warn("partial")
	}
	soon := now.Add(clockSlack).Unix()
	seen := map[[16]byte]bool{}
	sums := map[state.DataFile]bool{} // that are there
	for _, f := range files {
		if f.Kind != "sum" {
			continue
		}
		sums[f] = true
		if f.Day < b.from { // the day is its newest
			continue
		}
		var sum state.DaySum
		err := ctx.Err()
		if err == nil {
			sum, err = col.Sum(j.Incarnation, f)
		}
		if errors.Is(err, fs.ErrNotExist) {
			return found{}, true
		}
		for ids := sum.IDs; err == nil && len(ids) > 0; ids = ids[16:] {
			if seen[[16]byte(ids)] { // no two have one, so something is wrong with it
				err = state.ErrCorrupt
			}
		}
		if err != nil {
			warn("partial")
			continue
		}
		for ids := sum.IDs; len(ids) > 0; ids = ids[16:] {
			seen[[16]byte(ids)] = true
		}
		if sum.Newest > soon {
			warn("clock")
		}
		for _, n := range sum.Rows {
			if day := b.day(n.At); b.inside(day) {
				out.days[day] = true
				out.counts = append(out.counts, n)
			}
		}
	}
	calls := map[string]bool{}
	for _, f := range files {
		switch f.Kind {
		case "sum", "event", "cache": // read elsewhere
		case "summed":
			if f.Day >= b.from && !sums[state.DataFile{Day: f.Day, Kind: "sum", ID: f.ID}] {
				warn("partial") // it was lost
			}
		case "batch":
			if f.Day < b.from {
				continue
			}
			var list []logged
			err := ctx.Err()
			if err == nil {
				err = col.Read(j.Incarnation, f, &list)
			}
			if errors.Is(err, fs.ErrNotExist) {
				return found{}, true
			}
			if err != nil {
				warn("partial")
				continue
			}
			for _, l := range list {
				id, err := hex.DecodeString(l.ID)
				if err != nil || len(id) != 16 {
					warn("partial")
					continue
				}
				if seen[[16]byte(id)] {
					continue
				}
				seen[[16]byte(id)] = true
				if l.At > soon {
					warn("clock")
					continue
				}
				if day := b.day(l.At); b.inside(day) {
					out.days[day] = true
					out.counts = append(out.counts, l.rows()...)
				}
			}
		default:
			if calls[f.ID] {
				continue // the same call, asked again on another day
			}
			calls[f.ID] = true
			if !b.inside(f.Day) {
				continue
			}
			at, _ := time.Parse("2006-01-02", f.Day)
			out.days[f.Day] = true
			out.counts = append(out.counts, state.Count{At: at.Unix(), Metric: "blocked", Key: f.Kind, Value: 1})
			out.unnamed = out.unnamed || strings.HasPrefix(f.ID, state.Unnamed)
		}
	}
	// A list made while batches were added up may have neither them nor the sum.
	later, _, _ := col.Files(j.Incarnation)
	if slices.ContainsFunc(later, func(f state.DataFile) bool { return f.Kind == "sum" && !sums[f] }) {
		return found{}, true
	}
	unread := 0
	if out.events, unread = col.Events(j.Incarnation, files); unread > 0 {
		warn("partial")
	}
	return out, false
}

// plugin sorts out when the plugin was seen and when something was not counted.
func (b *reportBuilder) plugin(col *state.Collection, last time.Time, span int) {
	days, missed, complete, err := col.Days()
	if err != nil {
		b.warnings["partial"] = true
	}
	if complete > b.from {
		b.warnings["partial"], b.out.Sources.CompleteFrom = true, complete
	}
	for _, day := range days {
		b.seen[day] = true
	}
	latest := last.AddDate(0, 0, 1-span).Format("2006-01-02") // first day of the later period
	for day := range b.seen {
		switch {
		case !b.inside(day):
		case day < latest:
			b.out.Sources.PluginDays[1]++
		default:
			b.out.Sources.PluginDays[0]++
		}
	}
	for _, name := range missed {
		if day, reason, _ := strings.Cut(name, "."); b.inside(day) && oneOf(reason, "partial", "limit") {
			b.warnings[reason] = true
			b.warnings["partial"] = true
		}
	}
}

// reported turns the events an agent recorded for a job into rows. A finding
// seen again in a later round is a repeat.
func (b *reportBuilder) reported(j state.Job, events []state.DatedEvent) {
	slices.SortFunc(events, func(x, y state.DatedEvent) int {
		return cmp.Or(cmp.Compare(x.Name, y.Name), cmp.Compare(x.Day, y.Day), cmp.Compare(x.Round, y.Round))
	})
	found := map[string]bool{}
	for _, e := range events {
		metric := map[state.EventKind]string{state.EventFinding: "repeat", state.EventVerificationFailure: "failed", state.EventRework: "rework"}[e.Kind]
		at, err := time.Parse("2006-01-02", e.Day)
		if metric == "" {
			continue
		}
		if e.Round < 1 || err != nil {
			b.warnings["partial"] = true // it belongs to no round, so it cannot be told from a repeat
			continue
		}
		b.out.Sources.Reported = true
		if metric == "repeat" && !found[e.Name] {
			found[e.Name] = true
			continue
		}
		b.add(j, state.Count{At: at.Unix(), Metric: metric, Key: e.Name, Value: 1})
	}
}

// current is what is open now, by the same rules as the jobs list.
func (b *reportBuilder) current(root, stateDir string, now time.Time) {
	v, err := ReadFactory(root, stateDir)
	if err != nil {
		b.warnings["partial"] = true
		return
	}
	for _, j := range v.Jobs {
		var pending []PendingView
		for _, p := range j.Pending {
			if p.Counted {
				pending = append(pending, p)
			}
		}
		live, known := b.live[j.Incarnation]
		open := !closedStage(j.Stage)
		if !known || !open && len(pending) == 0 {
			continue
		}
		n := b.job(live)
		if open {
			b.out.Now.Open = append(b.out.Now.Open, n)
		}
		if stoppedDoc(live.Factory) {
			b.out.Now.Stopped = append(b.out.Now.Stopped, n)
		}
		for _, p := range pending {
			at, err := parseTime(p.PublishedAt)
			if err != nil {
				continue
			}
			b.out.Now.Pending = append(b.out.Now.Pending, []any{n, p.Kind, max(0, int64(now.Sub(at).Seconds()))})
		}
	}
}
