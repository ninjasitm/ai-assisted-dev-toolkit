package state

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"
)

var (
	one, two = strings.Repeat("1", 32), strings.Repeat("2", 32)
	ctx      = context.Background()
)

func newStoreAt(t *testing.T, root string) *Store {
	t.Helper()
	s, err := Open(root, Options{})
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func must(t *testing.T, errs ...error) {
	t.Helper()
	if err := errors.Join(errs...); err != nil {
		t.Fatal(err)
	}
}

func hexID(n int) string { return fmt.Sprintf("%032x", n) }

func startedOn(t *testing.T, s *Store) *Collection {
	t.Helper()
	must(t, s.SetAnalytics(true))
	c, err := s.Collection()
	must(t, err)
	return c
}

// thing is what a batch holds, as far as this package looks.
type thing struct {
	ID   string `json:"i"`
	Text string `json:"text,omitempty"`
}

func things(ids ...int) (out []thing) {
	for _, n := range ids {
		out = append(out, thing{ID: hexID(n)})
	}
	return out
}

// readThing makes one row of a thing, so that a sum's rows add up to its IDs.
func readThing(data json.RawMessage) (out Thing, err error) {
	var in thing
	if err := json.Unmarshal(data, &in); err != nil {
		return out, err
	}
	id, err := hex.DecodeString(in.ID)
	if err != nil || len(id) != 16 {
		return out, ErrCorrupt
	}
	out.At = time.Now().Unix()
	out.Rows = []Count{{At: out.At, Metric: "n", Value: 1}}
	copy(out.ID[:], id)
	return out, nil
}

// batched returns the IDs in an owner's batches and sums, each once, and the
// files that do not read or say what they should not.
func batched(c *Collection, owner string) (ids []string, broken int) {
	files, _, _ := c.Files(owner)
	summed := map[string]bool{}
	for _, f := range files {
		var theirs []string
		var err error
		switch f.Kind {
		case kindBatch:
			var list []thing
			err = c.Read(owner, f, &list)
			for _, one := range list {
				theirs = append(theirs, one.ID)
			}
		case kindSum:
			var sum DaySum
			if sum, err = c.Sum(owner, f); err == nil && sum.Rows[0].Value != float64(len(sum.IDs)/16) {
				err = ErrCorrupt
			}
			for i := 0; i < len(sum.IDs); i += 16 {
				id := hex.EncodeToString(sum.IDs[i : i+16])
				if summed[id] {
					err = ErrCorrupt
				}
				summed[id] = true
				theirs = append(theirs, id)
			}
		case kindSummed:
			if !slices.Contains(files, DataFile{f.Day, kindSum, f.ID}) {
				err = ErrCorrupt
			}
		}
		if errors.Is(err, fs.ErrNotExist) {
			return batched(c, owner)
		}
		if err != nil {
			broken++
			continue
		}
		ids = append(ids, theirs...)
	}
	// As a report does: the list may be from while batches were added up.
	if later, _, _ := c.Files(owner); slices.ContainsFunc(later, func(f DataFile) bool { return f.Kind == kindSum && !slices.Contains(files, f) }) {
		return batched(c, owner)
	}
	slices.Sort(ids)
	return slices.Compact(ids), broken
}

func (s *Store) at(parts ...string) string {
	return filepath.Join(append([]string{s.root, dirAnalytics}, parts...)...)
}

// everything writes a file of every kind analytics has, and returns their
// places below analytics/ that an erase removes.
func everything(s *Store, c *Collection) (ours []string, err error) {
	now := time.Now()
	today := now.UTC().Format(dayLayout)
	_, e0 := c.AddBatch(ctx, time.Second, one, today, hexID(1), things(1, 2, 3))
	_, e1 := c.AddBatch(ctx, time.Second, one, today, hexID(4), things(3, 4))
	_, e2 := s.RecordEvent(c, Event{Kind: EventFinding, Job: "j", Incarnation: one, Name: "x", Round: 1})
	_, e3 := s.RecordEvent(c, Event{Kind: EventFinding, Name: "y", Round: 1})
	err = errors.Join(e0, e1, e2, e3, c.Refuse(now, one, "other", hexID(2)), c.Refuse(now, two, "other", hexID(2)), c.Seen(now),
		s.NoteMissed(now, nil))
	_ = s.NoteMissed(now, ErrBusy)
	if c == nil {
		return nil, err
	}
	_ = filepath.WalkDir(s.at(c.Folder), func(p string, d fs.DirEntry, _ error) error {
		if d != nil && !d.IsDir() {
			rel, _ := filepath.Rel(s.at(), p)
			ours = append(ours, filepath.ToSlash(rel))
		}
		return nil
	})
	return ours, err
}

// ---- settings ----

// Whatever happens to the settings, collection is off until someone turns it
// on, and setup does so only where there never were any.
func TestAnalyticsSettingsNeverFailOpen(t *testing.T) {
	outside := filepath.Join(t.TempDir(), "mine")
	must(t, os.WriteFile(outside, []byte("mine"), 0o600))
	states := map[string]func(s *Store) error{
		"on":     func(s *Store) error { return s.SetAnalytics(true) },
		"off":    func(s *Store) error { return errors.Join(s.SetAnalytics(true), s.SetAnalytics(false)) },
		"erased": func(s *Store) error { return errors.Join(s.SetAnalytics(true), s.EraseAnalytics()) },
		"on again": func(s *Store) error {
			return errors.Join(s.SetAnalytics(true), s.EraseAnalytics(), s.SetAnalytics(true))
		},
		"erased only": (*Store).EraseAnalytics,
		"by setup":    func(s *Store) error { _, err := s.StartAnalytics(); return err },
	}
	for name, reach := range states {
		s := newStoreAt(t, t.TempDir())
		must(t, reach(s))
		if started, err := s.StartAnalytics(); started || err != nil {
			t.Errorf("%s: setup changed the settings: %v", name, err)
		}
		p := s.at(fileSettings)
		whole, err := os.ReadFile(p)
		must(t, err)
		old, err := s.readSettings()
		must(t, err)
		before, err := s.CreateJob(Job{ID: "j", State: "spec"})
		must(t, err)
		spoils := map[string]func() error{
			"missing":  func() error { return nil },
			"a folder": func() error { return os.Mkdir(p, 0o700) },
			"a link":   func() error { return os.Symlink(outside, p) },
			"nowhere":  func() error { return os.Symlink(outside+"x", p) },
			"a flip":   func() error { return os.WriteFile(p, bytes.Replace(whole, []byte(`"on":`), []byte(`"no":`), 1), 0o600) },
			"no body":  func() error { return os.WriteFile(p, []byte(`{"on":true}`), 0o600) },
			"too long": func() error { return os.WriteFile(p, append(bytes.Clone(whole), make([]byte, 8<<10)...), 0o600) },
		}
		for cut := range len(whole) {
			spoils[fmt.Sprint("cut at ", cut)] = func() error { return os.WriteFile(p, whole[:cut], 0o600) }
		}
		for how, spoil := range spoils {
			if err := errors.Join(os.RemoveAll(p), spoil()); err != nil {
				t.Skip(err)
			}
			c, err := s.Collection()
			if c != nil || !errors.Is(err, ErrAnalyticsLost) || s.AnalyticsOn() || c.Token() != "" {
				t.Fatalf("%s, %s: %v", name, how, err)
			}
			if started, _ := s.StartAnalytics(); started || s.AnalyticsOn() {
				t.Fatalf("%s, %s: setup turned it on", name, how)
			}
			if data, _ := os.ReadFile(outside); string(data) != "mine" {
				t.Fatalf("%s, %s: wrote through a link", name, how)
			}
		}
		// Turned on by the user, it starts over.
		must(t, os.RemoveAll(p)) // the last spoil may have been "missing"
		c := startedOn(t, s)
		if c.Folder == old.Folder || c.Holds(before) || c.Holds(Job{}) || c.ErasedOn() == "" {
			t.Fatalf("%s: what was before would show", name)
		}
	}
	s := newStoreAt(t, t.TempDir())
	if s.AnalyticsOn() {
		t.Fatal("on without being turned on")
	}
	must(t, s.PurgeAnalytics(one)) // makes the folder, not the settings
	if started, err := s.StartAnalytics(); !started || err != nil || !s.AnalyticsOn() {
		t.Fatal("setup did not turn it on:", err)
	}
}

func TestAnalyticsSessions(t *testing.T) {
	s := newStoreAt(t, t.TempDir())
	last := startedOn(t, s)
	j, err := s.CreateJob(Job{ID: "j", State: "spec"})
	must(t, err)
	seen := map[string]bool{last.Session: true}
	for i, step := range []struct {
		do       func() error
		on, kept bool // whether what was collected before is still there
	}{
		{func() error { return s.SetAnalytics(true) }, true, true},
		{func() error { return s.SetAnalytics(false) }, false, true},
		{func() error { return s.SetAnalytics(false) }, false, true},
		{func() error { return s.SetAnalytics(true) }, true, true},
		{s.EraseAnalytics, false, false},
		{s.EraseAnalytics, false, false},
		{func() error { return s.SetAnalytics(true) }, true, false},
	} {
		must(t, step.do())
		if err := last.Refuse(time.Now(), one, "other", hexID(i)); err == nil {
			t.Fatalf("%d: an old session counts", i)
		}
		if ok, err := s.RecordEvent(last, Event{Kind: EventFinding, Name: "x", Round: i + 1}); ok || err != nil {
			t.Fatalf("%d: an old event counts: %v", i, err)
		}
		now, err := s.readSettings()
		must(t, err)
		if seen[now.Session] || now.On != step.on {
			t.Fatalf("%d: %+v", i, now)
		}
		seen[now.Session] = true
		if step.on {
			last, err = s.Collection()
			must(t, err, last.Refuse(time.Now(), one, "other", hexID(100+i)))
			if last.Holds(j) != step.kept {
				t.Fatalf("%d: the job's history: %v", i, !step.kept)
			}
		}
		cur, err := s.GetJob("j")
		must(t, err)
		next, err := s.UpdateJob("j", cur.Revision, func(j *Job) error { j.State = fmt.Sprint("s", i); return nil })
		must(t, err)
		if again, err := s.GetJob("j"); err != nil || again.Collected != next.Collected || (next.Collected != "") != step.on {
			t.Fatalf("%d: %q %q %v", i, next.Collected, again.Collected, err)
		}
	}
}

func TestAnalyticsSettingsReportCauses(t *testing.T) {
	for _, tc := range []struct {
		name  string
		spoil func(string) error
		cause error
	}{
		{"unsafe path", func(path string) error { return os.Mkdir(path, 0o700) }, ErrUnsafePath},
		{"corrupt settings", func(path string) error { return os.WriteFile(path, []byte("not settings"), 0o600) }, ErrCorrupt},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s := newStoreAt(t, t.TempDir())
			startedOn(t, s)
			p := s.at(fileSettings)
			must(t, os.Remove(p), tc.spoil(p))
			if c, err := s.Collection(); c != nil || !errors.Is(err, ErrAnalyticsLost) || !errors.Is(err, tc.cause) {
				t.Fatalf("collection %v, expected lost settings with cause %v, got %v", c, tc.cause, err)
			}
		})
	}
	t.Run("permissions", func(t *testing.T) {
		if runtime.GOOS == "windows" || os.Geteuid() == 0 {
			t.Skip("needs POSIX mode enforcement")
		}
		s := newStoreAt(t, t.TempDir())
		startedOn(t, s)
		must(t, s.SetAnalytics(false))
		before, err := os.ReadFile(s.at(fileSettings))
		must(t, err, os.Chmod(s.at(), 0o500))
		t.Cleanup(func() { must(t, os.Chmod(s.at(), 0o700)) })
		if err := s.SetAnalytics(true); !errors.Is(err, fs.ErrPermission) {
			t.Errorf("enabling on read-only folder: %v", err)
		}
		after, err := os.ReadFile(s.at(fileSettings))
		must(t, err)
		if !bytes.Equal(before, after) {
			t.Error("failed write changed settings")
		}
		must(t, os.Chmod(s.at(), 0))
		if c, err := s.Collection(); c != nil || !errors.Is(err, ErrAnalyticsLost) || !errors.Is(err, fs.ErrPermission) {
			t.Errorf("reading inaccessible settings: %v, %v", c, err)
		}
	})
	t.Run("held lock", func(t *testing.T) {
		s := newStoreAt(t, t.TempDir())
		release, err := s.holdAnalytics(ctx, 0, true)
		must(t, err)
		defer release()
		if err := s.SetAnalytics(true); !errors.Is(err, ErrBusy) || s.AnalyticsOn() {
			t.Errorf("enabling with a held lock: %v", err)
		}
	})
}

func TestAnalyticsResetClearsMissesBeforePublishing(t *testing.T) {
	s := newStoreAt(t, t.TempDir())
	before := startedOn(t, s)
	_ = s.NoteMissed(time.Now(), ErrBusy)
	for _, name := range []string{"mine", s.today() + ".limit"} {
		must(t, os.WriteFile(s.at(dirMissed, name), []byte("mine"), 0o600))
	}
	must(t, os.WriteFile(s.at(fileSettings), []byte("corrupt"), 0o600))
	after := startedOn(t, s)
	_, missed, _, err := after.Days()
	if err != nil || after.Folder == before.Folder || !slices.Equal(missed, []string{s.today() + ".limit"}) {
		t.Fatalf("reset kept old data: %v, %v", missed, err)
	}
	for _, name := range []string{"mine", s.today() + ".limit"} {
		if data, err := os.ReadFile(s.at(dirMissed, name)); err != nil || string(data) != "mine" {
			t.Fatalf("changed a foreign file: %q, %v", data, err)
		}
	}
	if _, err := os.Lstat(s.at(dirMissed, s.today()+".partial")); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("retained a recognized mark: %v", err)
	}
}

func TestAnalyticsReportsMissWithOccupiedMarker(t *testing.T) {
	s := newStoreAt(t, t.TempDir())
	c := startedOn(t, s)
	day := s.today()
	must(t, os.MkdirAll(s.at(dirMissed, day+".partial"), 0o700),
		os.WriteFile(s.at(dirMissed, day+".limit"), []byte("not written by analytics"), 0o600),
		os.WriteFile(s.at(dirMissed, "unrecognized"), nil, 0o600))
	if stored, err := c.AddBatch(ctx, time.Second, one, day, hexID(1), strings.Repeat("x", maxSealedBytes)); stored || !errors.Is(err, ErrFull) {
		t.Fatalf("expected a missed batch: stored=%t, %v", stored, err)
	}
	if _, missed, _, err := c.Days(); err != nil || !slices.Equal(missed, []string{day + ".limit"}) {
		t.Fatalf("occupied marker hid the miss: %v, %v", missed, err)
	}
}

func TestAnalyticsResetDoesNotPublishWhenMissCleanupFails(t *testing.T) {
	s := newStoreAt(t, t.TempDir())
	startedOn(t, s)
	_ = s.NoteMissed(time.Now(), ErrBusy)
	must(t, os.WriteFile(s.at(fileSettings), []byte("corrupt"), 0o600))
	previous := analyticsSyncDir
	t.Cleanup(func() { analyticsSyncDir = previous })
	failure := errors.New("missed directory sync failed")
	analyticsSyncDir = func(f *os.File) error {
		_ = f.Close()
		return failure
	}
	if err := s.SetAnalytics(true); !errors.Is(err, failure) {
		t.Errorf("reset with failed cleanup: %v", err)
	}
	if data, err := os.ReadFile(s.at(fileSettings)); err != nil || string(data) != "corrupt" {
		t.Fatalf("published settings before cleanup: %q, %v", data, err)
	}
}

func TestAnalyticsEnableUsesNonemptyMissedLock(t *testing.T) {
	s := newStoreAt(t, t.TempDir())
	startedOn(t, s)
	must(t, s.SetAnalytics(false), os.WriteFile(s.at(fileMissed), []byte("mine"), 0o600))
	startedOn(t, s) // ordinary enable
	must(t, os.WriteFile(s.at(fileSettings), []byte("corrupt"), 0o600))
	startedOn(t, s) // enable after corrupt settings
	leaves(t, s.EraseAnalytics(), fileMissed)
	c := startedOn(t, s) // explicit enable can resume the interrupted erase
	_ = s.NoteMissed(time.Now(), ErrBusy)
	if _, missed, _, err := c.Days(); err != nil || !slices.Contains(missed, s.today()+".partial") {
		t.Errorf("could not record a miss: %v, %v", missed, err)
	}
	if data, err := os.ReadFile(s.at(fileMissed)); err != nil || string(data) != "mine" {
		t.Fatalf("changed a foreign lock file: %q, %v", data, err)
	}
}

func TestAnalyticsMissedLockRefusesForeignFiles(t *testing.T) {
	for _, dir := range []bool{false, true} {
		t.Run(fmt.Sprint("directory=", dir), func(t *testing.T) {
			s := newStoreAt(t, t.TempDir())
			c := startedOn(t, s)
			p := s.at(fileMissed)
			foreign := p
			if dir {
				must(t, os.Mkdir(p, 0o700))
				foreign = filepath.Join(p, "mine")
			}
			must(t, os.WriteFile(foreign, []byte("mine"), 0o600))
			if err := s.NoteMissed(time.Now(), ErrBusy); !errors.Is(err, ErrBusy) {
				t.Errorf("could not note a miss: %v", err)
			}
			if dir {
				_, missed, _, err := c.Days()
				if err != nil || len(missed) != 0 {
					t.Errorf("used a foreign lock: %v, %v", missed, err)
				}
			}
			leaves(t, s.EraseAnalytics(), fileMissed)
			if data, err := os.ReadFile(foreign); err != nil || string(data) != "mine" {
				t.Fatalf("changed a foreign file: %q, %v", data, err)
			}
		})
	}
}

// ---- other people's files ----

// ways are everything that writes or removes. Which of them fail is no matter
// here.
var ways = map[string]func(s *Store, c *Collection){
	"write": func(s *Store, c *Collection) { _, _ = everything(s, c) },
	"off":   func(s *Store, _ *Collection) { _ = s.SetAnalytics(false) },
	"on":    func(s *Store, _ *Collection) { _ = s.SetAnalytics(true) },
	"setup": func(s *Store, _ *Collection) { _, _ = s.StartAnalytics() },
	"erase": func(s *Store, _ *Collection) { _ = s.EraseAnalytics() },
	"purge": func(s *Store, _ *Collection) { _ = s.PurgeAnalytics(one) },
	"maintain": func(s *Store, c *Collection) {
		_ = c.Maintain(ctx, time.Second, time.Now().AddDate(3, 0, 0), readThing)
	},
	"merge": func(s *Store, c *Collection) {
		_ = c.Maintain(ctx, time.Second, time.Now().AddDate(0, 0, 3), readThing)
	},
	"commit": func(s *Store, _ *Collection) { _, _ = s.CreateJob(Job{ID: "j", State: "spec"}) },
	"read": func(s *Store, c *Collection) {
		_, _ = s.Summarize("")
		files, _, _ := c.Files(one)
		for _, f := range files {
			var v any
			_ = c.Read(one, f, &v)
		}
	},
}

// foreign is someone's folder, with names analytics uses.
func foreign(t *testing.T) (dir string, unchanged func(what string)) {
	t.Helper()
	dir = t.TempDir()
	today := time.Now().UTC().Format(dayLayout)
	names := []string{"mine.txt", "a-7", today, today + ".partial", today + ".other." + hexID(2), today + ".batch." + hexID(1),
		"days/" + today, one + "/" + today + ".batch." + hexID(1), one + "/" + today + ".other." + hexID(2), "settings", "lock"}
	for _, name := range names {
		p := filepath.Join(dir, filepath.FromSlash(name))
		must(t, os.MkdirAll(filepath.Dir(p), 0o700), os.WriteFile(p, []byte("mine"), 0o600))
	}
	return dir, func(what string) {
		t.Helper()
		for _, name := range names {
			if data, err := os.ReadFile(filepath.Join(dir, filepath.FromSlash(name))); string(data) != "mine" {
				t.Errorf("%s: %s is %q %v", what, name, data, err)
			}
		}
	}
}

func ourPlaces(t *testing.T, s *Store, c *Collection) []string {
	t.Helper()
	ours, err := everything(s, c)
	must(t, err, s.PurgeAnalytics(hexID(3)), os.MkdirAll(s.at(dirTmp), 0o700), os.WriteFile(s.at(dirTmp, "a-7"), nil, 0o600))
	gone, _ := filepath.Rel(s.at(), s.goneFile(hexID(3)))
	today := time.Now().UTC().Format(dayLayout)
	return append(ours, fileLock, fileBudget, fileMissed, fileSettings, fileKnown, dirGone, filepath.ToSlash(gone), dirMissed, dirMissed+"/"+today+".partial", dirTmp, "tmp/a-7",
		"", c.Folder, c.Folder+"/"+one, c.Folder+"/"+dirDays)
}

// A link, a hard link or someone's own file at every place analytics has: what
// is at the other end stays as it is.
func TestAnalyticsForeignFiles(t *testing.T) {
	s := newStoreAt(t, t.TempDir())
	places := len(ourPlaces(t, s, startedOn(t, s)))
	for i := range places {
		for name, way := range ways {
			for _, kind := range []string{"file link", "folder link", "hard link"} {
				s := newStoreAt(t, t.TempDir())
				c := startedOn(t, s)
				place := ourPlaces(t, s, c)[i]
				dir, unchanged := foreign(t)
				p := s.at(filepath.FromSlash(place))
				must(t, os.RemoveAll(p))
				var err error
				switch kind {
				case "file link":
					err = os.Symlink(filepath.Join(dir, "mine.txt"), p)
				case "folder link":
					err = os.Symlink(dir, p)
				default:
					err = os.Link(filepath.Join(dir, "mine.txt"), p)
				}
				if err != nil {
					t.Skip(err)
				}
				what := fmt.Sprintf("%s with a %s at %q", name, kind, place)
				way(s, c)
				unchanged(what)
				if entries, _ := os.ReadDir(dir); len(entries) != 10 {
					t.Errorf("%s: made something there", what)
				}
			}
		}
	}
}

func leaves(t *testing.T, err error, want string) {
	t.Helper()
	var left *LeftError
	if !errors.As(err, &left) || !errors.Is(err, ErrUnsafePath) || !slices.Contains(left.Paths, dirAnalytics+"/"+want) {
		t.Errorf("does not say that %s is still there: %v", want, err)
	}
}

// What analytics did not write stays, is named, and nothing else does.
func TestAnalyticsEraseRemovesOnlyItsFiles(t *testing.T) {
	today := time.Now().UTC().Format(dayLayout)
	for _, planted := range []string{"mine.txt", "g1", "control", "tmp/mine.txt", "DATA/mine.txt", "DATA/days/mine.txt", "DATA/days/2026-02-31",
		"DATA/" + one + "/mine.txt", "DATA/" + one + "/" + today + ".other.x", "DATA/" + one + "/2026-13-01.other." + hexID(5),
		"DATA/" + one + "/" + today + ".other." + hexID(5), "missed/2026-01-01.why", "gone/mine.txt", "DATA/x"} {
		s := newStoreAt(t, t.TempDir())
		c := startedOn(t, s)
		ours, err := everything(s, c)
		must(t, err)
		planted = strings.Replace(planted, "DATA", c.Folder, 1)
		p := s.at(filepath.FromSlash(planted))
		must(t, os.MkdirAll(filepath.Dir(p), 0o700), os.WriteFile(p, []byte("mine"), 0o600))
		leaves(t, s.EraseAnalytics(), planted)
		if data, _ := os.ReadFile(p); string(data) != "mine" {
			t.Error("changed", planted)
		}
		for _, name := range ours {
			if _, err := os.Lstat(s.at(name)); err == nil {
				t.Errorf("%s also kept %s", planted, name)
			}
		}
		leaves(t, s.EraseAnalytics(), planted) // until someone has looked
		if strings.HasPrefix(planted, dirMissed+"/") {
			must(t, s.SetAnalytics(true))
			if data, err := os.ReadFile(p); err != nil || string(data) != "mine" {
				t.Fatalf("enable changed a foreign file: %q, %v", data, err)
			}
		} else {
			leaves(t, s.SetAnalytics(true), planted)
			if s.AnalyticsOn() {
				t.Fatal("enabled before finishing the erase")
			}
		}
		must(t, os.Remove(p), s.EraseAnalytics())
		entries, _ := os.ReadDir(s.at())
		for _, e := range entries {
			if !slices.Contains([]string{fileLock, fileBudget, fileMissed, fileSettings, fileKnown, dirMissed, dirTmp}, e.Name()) {
				t.Error("left:", e.Name())
			}
		}
	}
}

func TestAnalyticsEraseRemovesDeletionMarksAndRejectsOldWriters(t *testing.T) {
	s := newStoreAt(t, t.TempDir())
	c := startedOn(t, s)
	_, err := everything(s, c)
	must(t, err, s.PurgeAnalytics(one))
	if !s.Purged(one) {
		t.Fatal("purge did not mark the job")
	}
	must(t, s.SetAnalytics(false), s.EraseAnalytics())
	if got := s.Purged(one); got {
		t.Error("erase kept the deletion mark")
	}
	names, err := fileNames(s.at())
	must(t, err)
	if !slices.Equal(names, []string{fileBudget, fileKnown, fileLock, fileMissed, fileSettings}) {
		t.Errorf("erase left more than the control files: %v", names)
	}
	fresh := startedOn(t, s)
	if c.Folder == fresh.Folder {
		t.Fatal("erase kept the generation")
	}
	if stored, err := c.AddBatch(ctx, time.Second, one, s.today(), hexID(5), things(5)); stored || !errors.Is(err, ErrAnalyticsChanged) {
		t.Fatal("old writer was not rejected:", stored, err)
	}
	if _, err := os.Lstat(s.at(c.Folder)); !errors.Is(err, fs.ErrNotExist) {
		t.Fatal("old generation still exists:", err)
	}
}

func TestAnalyticsMissedDoesNotOutliveErase(t *testing.T) {
	s := newStoreAt(t, t.TempDir())
	c := startedOn(t, s)
	now := time.Now().UTC()
	_ = s.NoteMissed(now.AddDate(0, 0, -1), ErrBusy) // ensure erase has a missed directory to remove
	var stale error
	analyticsStep = func(step string) {
		if step == "removing-dir" && stale == nil {
			// Erase has listed and emptied missed/, but has not removed the directory.
			stale = c.Refuse(now, one, "other", hexID(1))
			if !errors.Is(stale, ErrBusy) {
				t.Errorf("writer did not encounter the erase lock: %v", stale)
			}
			_ = s.NoteMissed(now, stale)
		}
	}
	t.Cleanup(func() { analyticsStep = func(string) {} })
	if err := s.EraseAnalytics(); err != nil {
		t.Errorf("missed writer interfered with erase: %v", err)
	}
	if stale == nil {
		t.Fatal("erase did not reach directory removal")
	}
	fresh := startedOn(t, s)
	_ = s.NoteMissed(now, stale)
	if _, missed, _, err := fresh.Days(); err != nil || len(missed) != 0 {
		t.Fatalf("old miss came back after enabling: %v (%v)", missed, err)
	}
}

func TestAnalyticsMissedSurvivesBusyAndPause(t *testing.T) {
	s := newStoreAt(t, t.TempDir())
	c := startedOn(t, s)
	now := time.Now().UTC()
	at := []time.Time{now.AddDate(0, 0, -2), now.AddDate(0, 0, -1), now}
	var misses []error
	release, err := s.holdAnalytics(ctx, 0, true)
	must(t, err)
	for i, day := range at {
		err := c.Refuse(day, one, "other", hexID(i+1))
		if !errors.Is(err, ErrBusy) {
			t.Errorf("writer did not hit the analytics lock: %v", err)
		}
		misses = append(misses, err)
	}
	_ = s.NoteMissed(at[0], misses[0]) // maintenance or purge still has the analytics lock
	release()
	must(t, s.SetAnalytics(false))
	_ = s.NoteMissed(at[1], misses[1]) // the attempt was before turning it off
	fresh := startedOn(t, s)
	_ = s.NoteMissed(at[2], misses[2]) // same retained data, even though the session changed
	_, missed, _, err := fresh.Days()
	must(t, err)
	for _, day := range at {
		if !slices.Contains(missed, day.Format(dayLayout)+".partial") {
			t.Errorf("lost miss from %s: %v", day.Format(dayLayout), missed)
		}
	}
}

func TestAnalyticsSumSkipsErasedOpenDirectory(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("Linux readdir returns ENOENT on an unlinked directory")
	}
	s := newStoreAt(t, t.TempDir())
	c := startedOn(t, s)
	f := DataFile{s.today(), kindBatch, hexID(1)}
	stored, err := c.AddBatch(ctx, time.Second, one, f.Day, f.ID, things(1))
	if !stored || err != nil {
		t.Fatalf("storing batch: %v", err)
	}
	dir, err := os.OpenRoot(s.at(c.Folder, one))
	must(t, err)
	defer dir.Close()
	must(t, s.EraseAnalytics())
	must(t, c.sumUp(ctx, time.Second, one, []DataFile{f}, readThing, dir))
	if _, err := os.Lstat(s.at(c.Folder)); !errors.Is(err, fs.ErrNotExist) {
		t.Fatal("compaction restored the erased folder:", err)
	}
}

func TestAnalyticsEraseKeepsMarksWhenGenerationSyncFails(t *testing.T) {
	s := newStoreAt(t, t.TempDir())
	startedOn(t, s)
	must(t, s.PurgeAnalytics(one))
	old := analyticsSyncDir
	defer func() { analyticsSyncDir = old }()
	failure := errors.New("settings sync failed")
	syncs := 0
	analyticsSyncDir = func(f *os.File) error {
		syncs++
		if syncs == 2 {
			_ = f.Close()
			return failure
		}
		return old(f)
	}
	if err := s.EraseAnalytics(); !errors.Is(err, failure) || !s.Purged(one) {
		t.Fatal("erase removed markers before the generation was synced:", err)
	}
}

func TestAnalyticsRemovalRefusesAChangedKind(t *testing.T) {
	for _, folder := range []bool{false, true} {
		t.Run(fmt.Sprint(folder), func(t *testing.T) {
			s := newStoreAt(t, t.TempDir())
			c := startedOn(t, s)
			dir := s.at(c.Folder, one)
			must(t, os.MkdirAll(dir, 0o700))
			parts := []string{dirAnalytics, c.Folder, one}
			name := DataFile{s.today(), "other", hexID(1)}.name()
			step, path := "removing-dir", dir
			if !folder {
				step, path = "removing-file", filepath.Join(dir, name)
				must(t, os.WriteFile(path, nil, 0o600))
			}
			analyticsStep = func(at string) {
				if step != at {
					return
				}
				must(t, os.Rename(path, path+".moved"))
				if folder {
					must(t, os.WriteFile(path, nil, 0o600))
				} else {
					must(t, os.Mkdir(path, 0o700))
				}
			}
			defer func() { analyticsStep = func(string) {} }()
			r := &remover{s: s}
			if folder {
				r.folder(func() {}, parts...)
			} else {
				r.files(anyName, isData, parts...)
			}
			rel, err := filepath.Rel(s.at(), path)
			must(t, err)
			leaves(t, r.err(), filepath.ToSlash(rel))
			if info, err := os.Lstat(path); err != nil || info.IsDir() == folder {
				t.Fatal("replacement did not stay:", err)
			}
		})
	}
}

// A folder of someone else's mounted in the store keeps its files, whatever
// they are called. In a private mount namespace, where the system allows one.
func TestAnalyticsLeavesAMount(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("bind mounts are Linux's")
	}
	if os.Getenv("NITM_TEST_MOUNT") == "" {
		if exec.Command("unshare", "-rm", "true").Run() != nil {
			t.Skip("no unprivileged mount namespace here")
		}
		cmd := exec.Command("unshare", "-rm", os.Args[0], "-test.run=^TestAnalyticsLeavesAMount$", "-test.v")
		cmd.Env = append(os.Environ(), "NITM_TEST_MOUNT=1")
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("%v\n%s", err, out)
		}
		return
	}
	s := newStoreAt(t, t.TempDir())
	for i := range ourPlaces(t, s, startedOn(t, s)) {
		for name, way := range ways {
			s := newStoreAt(t, t.TempDir())
			c := startedOn(t, s)
			place := ourPlaces(t, s, c)[i]
			dir, unchanged := foreign(t)
			p, source := s.at(filepath.FromSlash(place)), dir
			if info, err := os.Lstat(p); err != nil {
				t.Fatal(err)
			} else if !info.IsDir() {
				source = filepath.Join(dir, "mine.txt")
			}
			if out, err := exec.Command("mount", "--bind", source, p).CombinedOutput(); err != nil {
				t.Fatal(string(out))
			}
			way(s, c)
			unchanged(fmt.Sprintf("%s with a mount at %q", name, place))
			if out, err := exec.Command("umount", p).CombinedOutput(); err != nil {
				t.Fatal(string(out))
			}
		}
	}
}

// ---- stopped at any step ----

// stopped runs a way in another process that is killed at its nth step, and
// reports whether it got that far.
func stopped(t *testing.T, root, way string, n int) bool {
	t.Helper()
	cmd := exec.Command(os.Args[0], "-test.run=^TestAnalyticsStopChild$")
	cmd.Env = append(os.Environ(), "NITM_TEST_STOP="+strconv.Itoa(n), "NITM_TEST_WAY="+way, "NITM_TEST_ROOT="+root)
	out, err := cmd.CombinedOutput()
	if err == nil {
		return false
	}
	if cmd.ProcessState.Success() || bytes.Contains(out, []byte("FAIL")) {
		t.Fatalf("%s at %d: %v\n%s", way, n, err, out)
	}
	return true
}

func TestAnalyticsStopChild(t *testing.T) {
	n, err := strconv.Atoi(os.Getenv("NITM_TEST_STOP"))
	if err != nil {
		t.Skip("runs in another process")
	}
	s := newStoreAt(t, os.Getenv("NITM_TEST_ROOT"))
	c, _ := s.Collection()
	analyticsStep = func(string) {
		if n--; n < 0 {
			self, _ := os.FindProcess(os.Getpid())
			_ = self.Kill()
			select {}
		}
	}
	ways[os.Getenv("NITM_TEST_WAY")](s, c)
}

func TestAnalyticsInterruptedEraseRecovery(t *testing.T) {
	for _, resume := range []string{"on", "maintain", "erase"} {
		t.Run(resume, func(t *testing.T) {
			for n := 0; ; n++ {
				s := newStoreAt(t, t.TempDir())
				old := startedOn(t, s)
				_, err := everything(s, old)
				must(t, err, s.PurgeAnalytics(two))
				interrupted := stopped(t, s.root, "erase", n)
				if n == 0 {
					pending, err := s.readSettings()
					if err != nil || pending.On || pending.Folder != old.Folder || pending.EraseTo == "" || pending.EraseTo == pending.Folder {
						t.Fatalf("first checkpoint was not durable intent before rotation: %+v %v", pending, err)
					}
				}
				var recovered error
				switch resume {
				case "on":
					recovered = s.SetAnalytics(true)
				case "maintain":
					recovered = s.MaintainAnalytics(ctx, time.Second, s.now(), readThing)
				case "erase":
					recovered = s.EraseAnalytics()
				}
				if recovered != nil {
					t.Errorf("step %d: %v", n, recovered)
				}
				if _, err := os.Lstat(s.at(old.Folder)); !errors.Is(err, fs.ErrNotExist) || s.Purged(two) {
					t.Errorf("step %d: old folder: %v; deletion marker: %v", n, err, s.Purged(two))
				}
				names, err := fileNames(s.at())
				if resume == "on" {
					// Enabling leaves the missed directory in place, but removes all its marks.
					missed, err := os.ReadDir(s.at(dirMissed))
					if err != nil && !errors.Is(err, fs.ErrNotExist) || len(missed) != 0 {
						t.Errorf("step %d: missed marks left after recovery: %v %v", n, missed, err)
					}
					names = slices.DeleteFunc(names, func(name string) bool { return name == dirMissed })
				}
				if err != nil || !slices.Equal(names, []string{fileBudget, fileKnown, fileLock, fileMissed, fileSettings}) {
					t.Errorf("step %d: data left after recovery: %v %v", n, names, err)
				}
				if now, err := s.readSettings(); err != nil || now.On != (resume == "on") || now.EraseTo != "" || now.Folder == old.Folder {
					t.Errorf("step %d: invalid recovered settings: %+v %v", n, now, err)
				}
				if err := old.Refuse(s.now(), one, "other", hexID(9)); err == nil {
					t.Errorf("step %d: old writer still records", n)
				}
				if !interrupted {
					break
				}
			}
		})
	}
}

func TestAnalyticsStoppedAtEveryStep(t *testing.T) {
	for _, way := range []string{"write", "off", "on", "setup", "erase", "purge", "maintain", "merge"} {
		for n := 0; ; n++ {
			s := newStoreAt(t, t.TempDir())
			old := (*Collection)(nil)
			if way != "setup" {
				old = startedOn(t, s)
				if way != "write" {
					_, err := everything(s, old)
					must(t, err)
				}
			}
			got := stopped(t, s.root, way, n)
			at := fmt.Sprintf("%s stopped at %d", way, n)
			now, err := s.readSettings()
			switch way {
			case "setup": // on, or off for good: never on by a second setup
				if started, _ := s.StartAnalytics(); got && started {
					t.Errorf("%s: setup went on", at)
				}
				if err == nil && !now.On {
					t.Errorf("%s: %+v", at, now)
				}
			default:
				must(t, err)
				if now.Session != old.Session && old.Refuse(time.Now(), two, "other", hexID(9)) == nil {
					t.Errorf("%s: what was read before still counts", at)
				}
			}
			switch way {
			case "write", "maintain", "merge":
				if ids, broken := batched(old, one); way == "merge" && (len(ids) != 4 || broken != 0) {
					t.Errorf("%s: %v, %d broken", at, ids, broken)
				}
				if c, err := s.Collection(); err != nil || c.Folder != old.Folder {
					t.Fatalf("%s: %v", at, err)
				} else {
					files, strange, err := c.Files(one)
					must(t, err)
					for _, f := range files {
						var v any
						if f.sealed() && c.Read(one, f, &v) != nil {
							t.Errorf("%s: %+v is not whole", at, f)
						}
					}
					if strange {
						t.Errorf("%s: a strange file", at)
					}
				}
			case "erase":
				if now.Folder != old.Folder {
					c := startedOn(t, s)
					if sum, err := s.Summarize(""); err != nil || len(sum.Counters) != 0 || c.Folder == old.Folder {
						t.Errorf("%s: came back: %+v %v", at, sum, err)
					}
				}
				must(t, s.EraseAnalytics())
				if _, err := os.Lstat(s.at(old.Folder)); err == nil {
					t.Errorf("%s: erased again and still there", at)
				}
			case "purge":
				if s.Purged(one) {
					_, _ = everything(s, old)
				}
				must(t, s.PurgeAnalytics(one))
				_, _ = everything(s, old)
				if files, _, _ := old.Files(one); len(files) != 0 {
					t.Errorf("%s: came back: %v", at, files)
				}
				if files, _, _ := old.Files(two); len(files) == 0 {
					t.Errorf("%s: another job's went too", at)
				}
			}
			if left, _ := os.ReadDir(s.at(dirTmp)); way != "erase" && way != "purge" && len(left) > 0 {
				must(t, s.EraseAnalytics())
				if left, _ = os.ReadDir(s.at(dirTmp)); len(left) != 0 {
					t.Errorf("%s: left %v", at, left)
				}
			}
			if !got {
				if n < 2 {
					t.Errorf("%s has no steps", way)
				}
				break
			}
		}
	}
}

// ---- at the same time ----

func TestAnalyticsWriterChild(t *testing.T) {
	root := os.Getenv("NITM_TEST_WRITER")
	if root == "" {
		t.Skip("runs in another process")
	}
	s := newStoreAt(t, root)
	log, err := os.Create(filepath.Join(root, fmt.Sprint("wrote-", os.Getpid())))
	must(t, err)
	defer log.Close()
	for i := 0; ; i++ {
		if _, err := os.Lstat(filepath.Join(root, "stop")); err == nil {
			return
		}
		c, _ := s.Collection()
		id := hexID(os.Getpid()<<32 + i)
		stored, err := c.AddBatch(ctx, time.Second, one, time.Now().UTC().Format(dayLayout), id, []thing{{ID: id}})
		if stored {
			fmt.Fprintln(log, c.Folder, id)
		}
		if i%5 == 0 && c != nil {
			files, _, _ := c.Files(one)
			files = slices.DeleteFunc(files, func(f DataFile) bool { return f.Kind != kindBatch })
			if len(files) == 0 {
				continue
			}
			if err := c.addUp(ctx, time.Second, one, files, readThing); s.NoteMissed(time.Now(), err) != nil && !errors.Is(err, ErrBusy) {
				t.Fatal(err)
			}
		}
		for _, err := range []error{err, c.Refuse(time.Now(), one, "other", id), c.Refuse(time.Now(), two, "other", id),
			c.Seen(time.Now())} {
			if s.NoteMissed(time.Now(), err) != nil && !errors.Is(err, ErrBusy) {
				t.Fatal(err)
			}
		}
	}
}

// Writers in other processes against switches, erases and a delete: only what
// belongs to the settings of the moment is there.
func TestAnalyticsWritersAtOnce(t *testing.T) {
	s := newStoreAt(t, t.TempDir())
	must(t, s.SetAnalytics(true))
	var writers []*exec.Cmd
	var outs []*bytes.Buffer
	t.Cleanup(func() {
		for _, cmd := range writers {
			if cmd.ProcessState == nil {
				_ = cmd.Process.Kill()
			}
		}
		for _, cmd := range writers {
			if cmd.ProcessState == nil {
				_ = cmd.Wait()
			}
		}
	})
	for range 4 {
		cmd, out := exec.Command(os.Args[0], "-test.run=^TestAnalyticsWriterChild$"), new(bytes.Buffer)
		cmd.Env, cmd.Stdout, cmd.Stderr = append(os.Environ(), "NITM_TEST_WRITER="+s.root), out, out
		must(t, cmd.Start())
		writers, outs = append(writers, cmd), append(outs, out)
	}
	busy := func(c *Collection) {
		t.Helper()
		for end := time.Now().Add(20 * time.Second); time.Now().Before(end); time.Sleep(time.Millisecond) {
			if files, _, _ := c.Files(two); len(files) > 3 {
				return
			}
		}
		t.Fatal("no one writes")
	}
	wrote := 0
	for i := range 8 {
		c := startedOn(t, s)
		busy(c)
		if i%2 == 0 {
			must(t, s.SetAnalytics(false))
			before, broken := batched(c, one)
			logs, _ := filepath.Glob(filepath.Join(s.root, "wrote-*"))
			for _, log := range logs {
				data, _ := os.ReadFile(log)
				for _, line := range strings.Split(string(data), "\n") {
					if folder, id, _ := strings.Cut(line, " "); folder == c.Folder && id != "" && !slices.Contains(before, id) {
						t.Error("lost:", id)
					}
				}
			}
			time.Sleep(20 * time.Millisecond)
			if after, _ := batched(c, one); len(after) != len(before) || broken != 0 {
				t.Error("written while off, or broken:", len(before), len(after), broken)
			}
			wrote += len(before)
			continue
		}
		must(t, s.EraseAnalytics())
		time.Sleep(10 * time.Millisecond)
		if _, err := os.Lstat(s.at(c.Folder)); err == nil {
			t.Error("erased data came back")
		}
	}
	c := startedOn(t, s)
	busy(c)
	must(t, s.PurgeAnalytics(one))
	busy(c)
	if files, _, _ := c.Files(one); len(files) != 0 || wrote == 0 {
		t.Error("a deleted job came back, or no one wrote:", len(files), wrote)
	}
	must(t, os.WriteFile(filepath.Join(s.root, "stop"), nil, 0o600))
	for i, cmd := range writers {
		if err := cmd.Wait(); err != nil {
			t.Errorf("%v\n%s", err, outs[i])
		}
	}
}

func TestAnalyticsLockIsBounded(t *testing.T) {
	s := newStoreAt(t, t.TempDir())
	c := startedOn(t, s)
	add := func(n int) error { return c.Refuse(time.Now(), one, "other", hexID(n)) }
	release, err := s.holdAnalytics(ctx, time.Second, false)
	must(t, err, add(1)) // those who add files do not keep each other out
	if _, err := s.holdAnalytics(ctx, 20*time.Millisecond, true); !errors.Is(err, ErrBusy) {
		t.Error(err)
	}
	release()
	release, err = s.holdAnalytics(ctx, time.Second, true)
	must(t, err)
	defer release()
	start := time.Now()
	if err := add(2); !errors.Is(err, ErrBusy) || time.Since(start) > time.Second {
		t.Errorf("%v after %v", err, time.Since(start))
	}
	stop, cancel := context.WithCancel(ctx)
	cancel()
	if _, err := s.holdAnalytics(stop, time.Minute, false); !errors.Is(err, context.Canceled) {
		t.Error(err)
	}
}

// ---- files ----

func TestAnalyticsFileIsWholeOrNothing(t *testing.T) {
	s := newStoreAt(t, t.TempDir())
	c := startedOn(t, s)
	f := DataFile{"2026-12-28", kindBatch, hexID(1)}
	want := []int{1, 22, 333}
	if stored, err := c.AddBatch(ctx, 0, one, f.Day, f.ID, want); !stored || err != nil {
		t.Fatal(err)
	}
	if stored, err := c.AddBatch(ctx, 0, one, f.Day, f.ID, []int{4}); stored || err != nil {
		t.Fatal("replaced:", err)
	}
	p := s.at(c.Folder, one, f.name())
	whole, err := os.ReadFile(p)
	must(t, err)
	var got []int
	if err := c.Read(one, f, &got); err != nil || !slices.Equal(got, want) {
		t.Fatal(got, err)
	}
	for cut := range len(whole) {
		must(t, os.WriteFile(p, whole[:cut], 0o600))
		if c.Read(one, f, &got) == nil {
			t.Fatalf("cut at %d it still reads", cut)
		}
	}
	for _, bad := range []error{c.Refuse(time.Now(), "../x", "other", hexID(1)), c.Refuse(time.Now(), one, "../x", hexID(1)),
		c.Refuse(time.Now(), one, "other", "../x"), c.Refuse(time.Now(), one, kindBatch, hexID(1))} {
		if !errors.Is(bad, ErrInvalid) {
			t.Error(bad)
		}
	}
	if runtime.GOOS != "windows" {
		if info, _ := os.Stat(p); info.Mode().Perm() != 0o600 {
			t.Error(info.Mode())
		}
	}
}

func TestAnalyticsRetentionAndLimits(t *testing.T) {
	keep, keepBytes := maxDataFiles, maxDataBytes
	t.Cleanup(func() { maxDataFiles, maxDataBytes = keep, keepBytes })
	now := time.Now()
	day := func(ago int) time.Time { return now.AddDate(0, 0, -ago) }
	kept := func(c *Collection) int {
		files, _, err := c.Files(one)
		must(t, err)
		return len(files)
	}
	s := newStoreAt(t, t.TempDir())
	c := startedOn(t, s)
	must(t, c.Seen(day(RetentionDays)), c.Seen(now))
	_ = s.NoteMissed(day(RetentionDays), ErrFull)
	for ago := range 20 {
		must(t, c.Refuse(day(ago+RetentionDays-10), one, "other", hexID(ago)))
	}
	must(t, c.Maintain(ctx, time.Second, now, readThing), c.Maintain(ctx, time.Second, now, readThing))
	seen, missed, _, _ := c.Days()
	if files, _, _ := c.Files(one); kept(c) != 10 || len(files) != 10 || len(seen) != 1 || len(missed) != 0 {
		t.Fatal(files, seen, missed)
	}
	// Over a limit the oldest go, and the days they were on say so.
	for name, limit := range map[string]func(){"files": func() { maxDataFiles = 20 }, "bytes": func() { maxDataBytes = 1500 }} {
		maxDataFiles, maxDataBytes = keep, keepBytes
		s := newStoreAt(t, t.TempDir())
		c := startedOn(t, s)
		for ago := range 25 {
			if _, err := c.AddBatch(ctx, time.Second, one, day(ago).UTC().Format(dayLayout), hexID(ago), []int{ago}); err != nil {
				t.Fatal(err)
			}
		}
		limit()
		must(t, c.Maintain(ctx, time.Second, now, readThing))
		files, _, _ := c.Files(one)
		_, _, complete, _ := c.Days()
		if n := kept(c); n != 18 && name == "files" || n < 5 || n > 24 || files[0].Day != complete || files[len(files)-1].Day != now.UTC().Format(dayLayout) {
			t.Fatal(name, n, complete, files[0])
		}
	}
	maxDataFiles, maxDataBytes = 5, keepBytes
	if _, err := c.AddBatch(ctx, 0, one, "2026-12-28", hexID(1), []int{1}); !errors.Is(err, ErrFull) {
		t.Fatal(err)
	}
	if ok, err := s.RecordEvent(c, Event{Kind: EventFinding, Name: "x", Round: 1}); ok || !errors.Is(err, ErrFull) {
		t.Fatal(err)
	}
	must(t, c.Refuse(now, one, "other", hexID(99))) // a gate does not look
	if _, missed, _, _ = c.Days(); !slices.Contains(missed, now.UTC().Format(dayLayout)+".limit") {
		t.Fatal(missed)
	}
}

func TestAnalyticsBatchAdmissionChecksBytes(t *testing.T) {
	s := newStoreAt(t, t.TempDir())
	c := startedOn(t, s)
	payload := things(1)
	data, err := seal(payload)
	must(t, err)
	old := maxDataBytes
	t.Cleanup(func() { maxDataBytes = old })
	maxDataBytes = 2*int64(len(data)) - 1
	day := s.today()
	stored, err := c.AddBatch(ctx, time.Second, one, day, hexID(1), payload)
	if !stored || err != nil {
		t.Fatal(stored, err)
	}
	stored, err = c.AddBatch(ctx, time.Second, one, day, hexID(2), payload)
	if stored || !errors.Is(err, ErrFull) {
		t.Fatal(stored, err)
	}
	_, missed, _, err := c.Days()
	if err != nil || !slices.Contains(missed, day+".limit") {
		t.Fatal(missed, err)
	}
}

func TestAnalyticsMaintenanceMakesRoomAfterRefusal(t *testing.T) {
	for _, alreadyMaintained := range []bool{false, true} {
		t.Run(fmt.Sprint(alreadyMaintained), func(t *testing.T) {
			s := newStoreAt(t, t.TempDir())
			c := startedOn(t, s)
			now := s.now()
			yesterday := now.AddDate(0, 0, -1).Format(dayLayout)
			today := now.Format(dayLayout)
			if alreadyMaintained {
				must(t, c.Maintain(ctx, time.Second, now, readThing))
			}
			payload := things(1)
			sealed, err := seal(payload)
			must(t, err)
			old := maxDataBytes
			t.Cleanup(func() { maxDataBytes = old })
			maxDataBytes = 2 * int64(len(sealed))
			put := func(day string, id int) (bool, error) {
				return c.AddBatch(ctx, time.Second, one, day, hexID(id), payload)
			}
			for i, day := range []string{yesterday, today} {
				if stored, err := put(day, i+1); !stored || err != nil {
					t.Fatal(stored, err)
				}
			}
			if stored, err := put(today, 3); stored || !errors.Is(err, ErrFull) {
				t.Fatal("wanted a refusal:", stored, err)
			}
			must(t, c.Maintain(ctx, time.Second, now, readThing))
			if stored, err := put(today, 3); !stored || err != nil {
				t.Fatal("no space after maintenance:", stored, err)
			}
			_, missed, complete, err := c.Days()
			if complete != today || err != nil || !slices.Contains(missed, today+".limit") {
				t.Fatal(complete, missed, err)
			}
			if _, err := os.Stat(s.at(c.Folder, one, DataFile{yesterday, kindBatch, hexID(1)}.name())); !errors.Is(err, fs.ErrNotExist) {
				t.Fatal("oldest day wasn't dropped:", err)
			}
		})
	}
}

func TestAnalyticsFailedSumSyncKeepsRaw(t *testing.T) {
	s := newStoreAt(t, t.TempDir())
	c := startedOn(t, s)
	f := DataFile{s.today(), kindBatch, hexID(1)}
	_, err := c.AddBatch(ctx, time.Second, one, f.Day, f.ID, things(1))
	must(t, err)
	old := analyticsSyncDir
	defer func() { analyticsSyncDir = old }()
	failure := errors.New("directory sync failed")
	analyticsSyncDir = func(f *os.File) error {
		_ = f.Close()
		return failure
	}
	err = c.addUp(ctx, time.Second, one, []DataFile{f}, readThing)
	_, readErr := os.Stat(s.at(c.Folder, one, f.name()))
	if !errors.Is(err, failure) || readErr != nil {
		t.Fatalf("compaction: %v; raw record: %v", err, readErr)
	}
}

func TestAnalyticsCutoffFailureKeepsRecords(t *testing.T) {
	s := newStoreAt(t, t.TempDir())
	c := startedOn(t, s)
	now := s.now()
	day := now.AddDate(0, 0, -1).Format(dayLayout)
	_, err := c.AddBatch(ctx, time.Second, one, day, hexID(1), things(1))
	must(t, err)
	old := maxDataBytes
	t.Cleanup(func() { maxDataBytes = old })
	maxDataBytes = 1
	marker := s.at(c.Folder, dirDays, dayAfter(day)+"."+markComplete)
	must(t, os.MkdirAll(marker, 0o700))
	err = c.Maintain(ctx, time.Second, now, readThing)
	_, readErr := os.Stat(s.at(c.Folder, one, DataFile{day, kindBatch, hexID(1)}.name()))
	if err == nil || readErr != nil {
		t.Fatalf("maintenance: %v; raw record: %v", err, readErr)
	}
	must(t, os.Remove(marker), c.Maintain(ctx, time.Second, now, readThing))
	_, _, complete, err := c.Days()
	_, readErr = os.Stat(s.at(c.Folder, one, DataFile{day, kindBatch, hexID(1)}.name()))
	if complete != dayAfter(day) || err != nil || !errors.Is(readErr, fs.ErrNotExist) {
		t.Fatalf("retried cutoff: %q %v; raw record: %v", complete, err, readErr)
	}
}

func TestAnalyticsSumBelongsToItsLocation(t *testing.T) {
	s := newStoreAt(t, t.TempDir())
	c := startedOn(t, s)
	f := DataFile{s.today(), kindBatch, hexID(1)}
	_, err := c.AddBatch(ctx, time.Second, one, f.Day, f.ID, things(1))
	must(t, err, c.addUp(ctx, time.Second, one, []DataFile{f}, readThing))
	sum := sumsOf(c, f.Day)[0]
	data, err := os.ReadFile(s.at(c.Folder, one, sum.name()))
	must(t, err)
	other := *c
	other.Folder = hexID(99)
	earlier := sum
	earlier.Day = s.now().AddDate(0, 0, -1).Format(dayLayout)
	for _, tc := range []struct {
		c     *Collection
		owner string
		file  DataFile
	}{{c, two, sum}, {&other, one, sum}, {c, one, earlier}} {
		dir := s.at(tc.c.Folder, tc.owner)
		must(t, os.MkdirAll(dir, 0o700), os.WriteFile(filepath.Join(dir, tc.file.name()), data, 0o600))
		if _, err := tc.c.Sum(tc.owner, tc.file); !errors.Is(err, ErrCorrupt) {
			t.Errorf("accepted sum at %s/%s: %v", dir, tc.file.name(), err)
		}
	}
}

func TestAnalyticsSwappedFolderStaysUntouched(t *testing.T) {
	for _, step := range []string{"folder", "removing"} {
		t.Run(step, func(t *testing.T) {
			s := newStoreAt(t, t.TempDir())
			c := startedOn(t, s)
			p := s.at(c.Folder, one)
			outside := t.TempDir()
			f := DataFile{s.today(), kindBatch, hexID(1)}
			if step == "removing" {
				_, err := c.AddBatch(ctx, time.Second, one, f.Day, f.ID, things(1))
				must(t, err, os.WriteFile(filepath.Join(outside, f.name()), []byte("mine"), 0o600))
			}
			swapped := false
			analyticsStep = func(at string) {
				if at == step && !swapped {
					swapped = true
					must(t, os.Rename(p, p+".aside"))
					if err := os.Symlink(outside, p); err != nil {
						t.Skip(err)
					}
				}
			}
			defer func() { analyticsStep = func(string) {} }()
			if step == "folder" {
				_, _ = c.AddBatch(ctx, time.Second, one, f.Day, f.ID, things(1))
			} else {
				_ = s.PurgeAnalytics(one)
			}
			names, err := os.ReadDir(outside)
			want := map[string]int{"folder": 0, "removing": 1}[step]
			if !swapped || err != nil || len(names) != want {
				t.Fatal(swapped, names, err)
			}
		})
	}
}

// ---- adding up past days ----

func sumsOf(c *Collection, day string) (out []DataFile) {
	files, _, _ := c.Files(one)
	return slices.DeleteFunc(files, func(f DataFile) bool { return f.Kind != kindSum || f.Day != day })
}

func TestAnalyticsSums(t *testing.T) {
	s := newStoreAt(t, t.TempDir())
	c := startedOn(t, s)
	now := time.Now().UTC()
	day := func(ago int) string { return now.AddDate(0, 0, -ago).Format(dayLayout) }
	add := func(ago int, list []thing) DataFile {
		t.Helper()
		var ids []string
		for _, one := range list {
			ids = append(ids, one.ID)
		}
		f := DataFile{day(ago), kindBatch, BatchID(ids)}
		if ok, err := c.AddBatch(ctx, time.Second, one, f.Day, f.ID, list); !ok || err != nil {
			t.Fatal(ok, err)
		}
		return f
	}
	// How many batches, sums and marks of sums each day has.
	count := func() (out string) {
		files, _, _ := c.Files(one)
		for ago := range 4 {
			n := map[string]int{}
			for _, f := range files {
				if f.Day == day(ago) {
					n[f.Kind]++
				}
			}
			out += fmt.Sprintf("%d/%d/%d ", n[kindBatch], n[kindSum], n[kindSummed])
		}
		return out
	}
	for ago := range 4 {
		add(ago, things(ago*10+1, ago*10+2))
		add(ago, things(ago*10+2, ago*10+3))
		add(ago, things(ago*10+3))
	}
	add(3, things(31, 32, 33))
	cut := s.at(c.Folder, one, add(2, things(29)).name())
	whole, err := os.ReadFile(cut)
	must(t, err, os.WriteFile(cut, whole[:len(whole)-3], 0o600), c.Refuse(now.AddDate(0, 0, -3), one, "other", hexID(1)))
	before, _ := batched(c, one)
	must(t, c.Maintain(ctx, time.Second, now, readThing))
	after, broken := batched(c, one)
	if !slices.Equal(before, after) || len(after) != 12 || broken != 1 || count() != "3/0/0 3/0/0 1/1/1 0/1/1 " {
		t.Fatal(after, broken, count())
	}
	if data, _ := os.ReadFile(cut); !bytes.Equal(data, whole[:len(whole)-3]) {
		t.Fatal("changed a file that does not read")
	}
	// A late one waits for the next time, and yesterday's follow then.
	add(3, things(33, 34))
	must(t, c.Maintain(ctx, time.Second, now, readThing))
	if count() != "3/0/0 3/0/0 1/1/1 1/1/1 " {
		t.Fatal("twice in a day", count())
	}
	must(t, c.Maintain(ctx, time.Second, now.AddDate(0, 0, 1), readThing))
	if after, _ = batched(c, one); len(after) != 13 || count() != "3/0/0 0/1/1 1/1/1 0/2/2 " {
		t.Fatal(after, count())
	}
	// One that brings nothing new goes, and the mark of the sum comes back.
	again := add(3, things(34, 31))
	must(t, os.Remove(s.at(c.Folder, one, sumsOf(c, day(3))[0].Day+"."+kindSummed+"."+sumsOf(c, day(3))[0].ID)),
		os.Remove(s.at(c.Folder, one, sumsOf(c, day(3))[1].Day+"."+kindSummed+"."+sumsOf(c, day(3))[1].ID)),
		c.addUp(ctx, time.Second, one, []DataFile{again}, readThing))
	if after, _ = batched(c, one); len(after) != 13 || count() != "3/0/0 0/1/1 1/1/1 0/2/2 " {
		t.Fatal(after, count())
	}
	// More than fits in one file.
	for n := range 5 {
		add(5, []thing{{hexID(500 + n), strings.Repeat("x", 400<<10)}})
	}
	must(t, c.Maintain(ctx, time.Second, now.AddDate(0, 0, 2), readThing))
	files, _ := filepath.Glob(s.at(c.Folder, one, day(5)+".sum.*"))
	if len(files) != 3 {
		t.Fatal(files)
	}
	for _, p := range files {
		if info, _ := os.Stat(p); info.Size() > maxSealedBytes {
			t.Error(p, info.Size())
		}
	}
	if after, _ = batched(c, one); len(after) != 18 {
		t.Fatal(after)
	}
	if _, err := c.AddBatch(ctx, time.Second, one, day(0), hexID(9), []thing{{hexID(9), strings.Repeat("x", 1<<20)}}); !errors.Is(err, ErrFull) {
		t.Fatal("a file over the limit:", err)
	}
	// Off, erased or deleted since it was prepared: nothing is put anywhere.
	owner := 100
	for name, change := range map[string]func(owner string) error{
		"off":     func(string) error { return s.SetAnalytics(false) },
		"again":   func(string) error { return errors.Join(s.SetAnalytics(false), s.SetAnalytics(true)) },
		"deleted": s.PurgeAnalytics,
		"erased":  func(string) error { return s.EraseAnalytics() },
	} {
		owner++
		job, c := hexID(owner), startedOn(t, s)
		group := []DataFile{{day(9), kindBatch, BatchID([]string{hexID(1)})}, {day(9), kindBatch, BatchID([]string{hexID(2)})}}
		for i, f := range group {
			if ok, err := c.AddBatch(ctx, time.Second, job, f.Day, f.ID, things(i+1)); !ok {
				t.Fatal(err)
			}
		}
		analyticsStep = func(at string) {
			if at == "prepared" {
				analyticsStep = func(string) {}
				must(t, change(job))
			}
		}
		if err := c.addUp(ctx, time.Second, job, group, readThing); err == nil {
			t.Errorf("%s: went on", name)
		}
		if left, _ := os.ReadDir(s.at(dirTmp)); len(left) != 0 {
			t.Errorf("%s: left %v", name, left)
		}
		files, _, _ := c.Files(job)
		if want := map[string]int{"off": 2, "again": 2}[name]; len(files) != want {
			t.Errorf("%s: %v", name, files)
		}
	}
}

func TestAnalyticsDeferredBatchRemoval(t *testing.T) {
	s := newStoreAt(t, t.TempDir())
	c := startedOn(t, s)
	now := time.Now().UTC()
	day := now.AddDate(0, 0, -3).Format(dayLayout)
	batch := DataFile{day, kindBatch, BatchID([]string{hexID(1), hexID(2)})}
	if ok, err := c.AddBatch(ctx, time.Second, one, day, batch.ID, things(1, 2)); !ok || err != nil {
		t.Fatal(ok, err)
	}
	original := analyticsRemoveFile
	defer func() { analyticsRemoveFile = original }()
	attempts := 0
	analyticsRemoveFile = func(dir *os.Root, name string) error {
		if name == batch.name() {
			attempts++
			return fmt.Errorf("%w: held by another process", errAnalyticsDeleteBusy)
		}
		return original(dir, name)
	}
	if err := c.Maintain(ctx, time.Second, now, readThing); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(s.at(c.Folder, one, batch.name())); err != nil {
		t.Fatal(err)
	}
	ids, broken := batched(c, one)
	if len(ids) != 2 || broken != 0 {
		t.Fatalf("duplicate or broken: %v %d", ids, broken)
	}
	for range 5 {
		if err := c.Maintain(ctx, time.Second, now, readThing); err != nil {
			t.Fatal(err)
		}
	}
	if attempts != 1 {
		t.Fatalf("same-day commands attempted deletion %d times", attempts)
	}
	analyticsRemoveFile = original
	if err := c.Maintain(ctx, time.Second, now, readThing); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(s.at(c.Folder, one, batch.name())); err != nil {
		t.Fatalf("same-day maintenance ran again: %v", err)
	}
	if err := c.Maintain(ctx, time.Second, now.AddDate(0, 0, 1), readThing); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(s.at(c.Folder, one, batch.name())); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("batch not cleaned: %v", err)
	}
	ids, broken = batched(c, one)
	if len(ids) != 2 || broken != 0 {
		t.Fatalf("changed counts: %v %d", ids, broken)
	}
}

func TestAnalyticsDeferredOnlySummedBatches(t *testing.T) {
	for _, tc := range []struct {
		name  string
		err   error
		erase bool
	}{
		{"permission", fs.ErrPermission, false},
		{"erase held", errAnalyticsDeleteBusy, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s := newStoreAt(t, t.TempDir())
			c := startedOn(t, s)
			now := time.Now().UTC()
			day := now.AddDate(0, 0, -3).Format(dayLayout)
			batch := DataFile{day, kindBatch, BatchID([]string{hexID(1)})}
			if ok, err := c.AddBatch(ctx, time.Second, one, day, batch.ID, things(1)); !ok || err != nil {
				t.Fatal(ok, err)
			}
			original := analyticsRemoveFile
			defer func() { analyticsRemoveFile = original }()
			analyticsRemoveFile = func(dir *os.Root, name string) error {
				if name == batch.name() {
					return tc.err
				}
				return original(dir, name)
			}
			var err error
			if tc.erase {
				err = s.EraseAnalytics()
			} else {
				err = c.Maintain(ctx, time.Second, now, readThing)
			}
			if !errors.Is(err, tc.err) {
				t.Fatalf("lost error: %v", err)
			}
			if _, err := os.Stat(s.at(c.Folder, one, batch.name())); err != nil {
				t.Fatal(err)
			}
		})
	}
}

func TestAnalyticsCompactionRespectsBudget(t *testing.T) {
	for _, limit := range []string{"files", "bytes"} {
		t.Run(limit, func(t *testing.T) {
			s := newStoreAt(t, t.TempDir())
			c := startedOn(t, s)
			day := time.Now().UTC().AddDate(0, 0, -3).Format(dayLayout)
			f := DataFile{day, kindBatch, BatchID([]string{hexID(1)})}
			if ok, err := c.AddBatch(ctx, time.Second, one, day, f.ID, things(1)); !ok || err != nil {
				t.Fatal(ok, err)
			}
			oldFiles, oldBytes := maxDataFiles, maxDataBytes
			defer func() { maxDataFiles, maxDataBytes = oldFiles, oldBytes }()
			info, err := os.Stat(s.at(c.Folder, one, f.name()))
			must(t, err)
			if limit == "files" {
				maxDataFiles = 2
			} else {
				maxDataBytes = info.Size()
			}
			if err := c.addUp(ctx, time.Second, one, []DataFile{f}, readThing); err != nil {
				t.Fatal(err)
			}
			files, _, err := c.Files(one)
			must(t, err)
			if len(files) != 1 || files[0] != f {
				t.Fatalf("compaction exceeded %s budget: %v", limit, files)
			}
		})
	}
}

func TestAnalyticsCompactsAtLimitAfterMaintenance(t *testing.T) {
	s := newStoreAt(t, t.TempDir())
	c := startedOn(t, s)
	now := time.Now().UTC()
	for i := range 20 {
		day := now.AddDate(0, 0, -3-i).Format(dayLayout)
		if ok, err := c.AddBatch(ctx, time.Second, one, day, BatchID([]string{hexID(i + 1)}), things(i+1)); !ok || err != nil {
			t.Fatal(ok, err)
		}
	}
	old := maxDataFiles
	defer func() { maxDataFiles = old }()
	maxDataFiles = 20
	if err := c.Maintain(ctx, time.Second, now, readThing); err != nil {
		t.Fatal(err)
	}
	files, _, err := c.Files(one)
	must(t, err)
	if len(files) > maxDataFiles || !slices.ContainsFunc(files, func(f DataFile) bool { return f.Kind == kindSum }) {
		t.Fatalf("no bounded compaction: %v", files)
	}
}

func TestAnalyticsHeldBatchFitsReservedBudget(t *testing.T) {
	s := newStoreAt(t, t.TempDir())
	c := startedOn(t, s)
	now := time.Now().UTC()
	day := now.AddDate(0, 0, -3).Format(dayLayout)
	f := DataFile{day, kindBatch, BatchID([]string{hexID(1)})}
	if ok, err := c.AddBatch(ctx, time.Second, one, day, f.ID, things(1)); !ok || err != nil {
		t.Fatal(ok, err)
	}
	oldFiles, original := maxDataFiles, analyticsRemoveFile
	defer func() { maxDataFiles, analyticsRemoveFile = oldFiles, original }()
	maxDataFiles = 3
	analyticsRemoveFile = func(dir *os.Root, name string) error {
		if name == f.name() {
			return errAnalyticsDeleteBusy
		}
		return original(dir, name)
	}
	if err := c.addUp(ctx, time.Second, one, []DataFile{f}, readThing); err != nil {
		t.Fatal(err)
	}
	files, _, err := c.Files(one)
	must(t, err)
	if len(files) != 3 {
		t.Fatalf("want batch, sum and marker within budget: %v", files)
	}
	ids, broken := batched(c, one)
	if len(ids) != 1 || broken != 0 {
		t.Fatalf("bad counts: %v %d", ids, broken)
	}
}
