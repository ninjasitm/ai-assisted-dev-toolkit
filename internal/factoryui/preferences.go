package factoryui

// Display settings: the only thing the local UI writes itself. They live in one
// file of the main checkout, which the user may commit. A file that is linked,
// malformed or holds anything else is left alone and the defaults are shown.

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"time"
	"unicode/utf8"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/filereplace"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
)

const (
	prefsDir      = ".nitm"
	prefsFile     = "factory-ui.json"
	prefsLockFile = "factory-ui.lock"
)

type preferences struct {
	Theme      string   `json:"theme"`
	View       string   `json:"view"`
	ShowClosed bool     `json:"showClosed"`
	Collapsed  []string `json:"collapsed"`
	// NeedsView came later: a file or a request without it means a list.
	NeedsView string `json:"needsView"`
	// A phone's own List or Board, there only once chosen on one.
	PhoneView      string `json:"phoneView,omitempty"`
	PhoneNeedsView string `json:"phoneNeedsView,omitempty"`
}

type preferencesResponse struct {
	Writable    bool        `json:"writable"`
	Preferences preferences `json:"preferences"`
}

// prefsStages are what can be folded: the job stages, the approach review shown
// as its own, and the columns of Needs you.
var prefsStages = []string{"spec", "awaiting-spec", "plan", "awaiting-plan", "approach", "build", "review",
	"approve", "awaiting-human", "needs-human", "merged", "abandoned",
	// The columns of Needs you.
	"needs-decide", "needs-stuck", "needs-cant", "needs-resume", "needs-answered"}

var errPrefs = errors.New("settings are not understood")

func defaultPreferences() preferences {
	return preferences{Theme: "system", View: "list", Collapsed: []string{}, NeedsView: "list"}
}

// holdPreferences serializes writes from the app and independently running panels.
func holdPreferences(main string) (func(), error) {
	dir := filepath.Join(main, prefsDir)
	if err := os.Mkdir(dir, 0o755); err != nil && !errors.Is(err, fs.ErrExist) {
		return nil, err
	}
	if info, err := os.Lstat(dir); err != nil || !info.IsDir() {
		return nil, errPrefs
	}
	path := filepath.Join(dir, prefsLockFile)
	if info, err := os.Lstat(path); err == nil && (!info.Mode().IsRegular() || hardLinked(info)) {
		return nil, errPrefs
	} else if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return nil, errPrefs
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_RDWR, 0o644)
	created := err == nil
	if errors.Is(err, fs.ErrExist) {
		f, err = os.OpenFile(path, os.O_RDWR, 0)
	}
	if err != nil {
		return nil, err
	}
	info, err := os.Lstat(path)
	opened, openErr := f.Stat()
	if err != nil || openErr != nil || !info.Mode().IsRegular() || hardLinked(info) || !os.SameFile(info, opened) {
		f.Close()
		return nil, errPrefs
	}
	if created && os.PathSeparator != '\\' {
		if err := f.Chmod(0o644); err != nil {
			f.Close()
			return nil, err
		}
	}
	deadline := time.Now().Add(time.Second)
	for {
		ok, err := state.TryFileLock(f)
		if err != nil {
			f.Close()
			return nil, err
		}
		if ok {
			return func() { _ = f.Close() }, nil
		}
		if !time.Now().Before(deadline) {
			f.Close()
			return nil, errors.New("settings lock is busy")
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// parsePreferences accepts exactly one object holding the four keys, and
// needsView, phoneView and phoneNeedsView or not.
func parsePreferences(data []byte) (preferences, error) {
	p := preferences{NeedsView: "list"}
	d := json.NewDecoder(bytes.NewReader(data))
	if t, err := d.Token(); !utf8.Valid(data) || err != nil || t != json.Delim('{') {
		return p, errPrefs
	}
	seen := map[string]bool{}
	for d.More() {
		t, err := d.Token()
		key, ok := t.(string)
		var raw json.RawMessage
		if err != nil || !ok || seen[key] || d.Decode(&raw) != nil || string(raw) == "null" {
			return p, errPrefs
		}
		seen[key] = true
		switch key {
		case "theme":
			err = json.Unmarshal(raw, &p.Theme)
		case "view":
			err = json.Unmarshal(raw, &p.View)
		case "showClosed":
			err = json.Unmarshal(raw, &p.ShowClosed)
		case "collapsed":
			err = json.Unmarshal(raw, &p.Collapsed)
		case "needsView":
			err = json.Unmarshal(raw, &p.NeedsView)
		case "phoneView":
			err = json.Unmarshal(raw, &p.PhoneView)
		case "phoneNeedsView":
			err = json.Unmarshal(raw, &p.PhoneNeedsView)
		default:
			return p, errPrefs
		}
		if err != nil {
			return p, errPrefs
		}
	}
	if t, err := d.Token(); err != nil || t != json.Delim('}') {
		return p, errPrefs
	}
	required := len(seen)
	for key, value := range map[string]string{"needsView": p.NeedsView, "phoneView": p.PhoneView, "phoneNeedsView": p.PhoneNeedsView} {
		if !seen[key] {
			continue
		}
		required--
		if value != "list" && value != "board" {
			return p, errPrefs
		}
	}
	if _, err := d.Token(); err != io.EOF || required != 4 ||
		!slices.Contains([]string{"system", "light", "dark"}, p.Theme) ||
		!slices.Contains([]string{"list", "board"}, p.View) {
		return p, errPrefs
	}
	used := map[string]bool{}
	for _, stage := range p.Collapsed {
		if used[stage] || !slices.Contains(prefsStages, stage) {
			return p, errPrefs
		}
		used[stage] = true
	}
	return p, nil
}

// applyPreferences applies only named changes; fold changes each column separately.
func applyPreferences(p preferences, data []byte) (preferences, error) {
	d := json.NewDecoder(bytes.NewReader(data))
	if token, err := d.Token(); !utf8.Valid(data) || err != nil || token != json.Delim('{') {
		return p, errPrefs
	}
	seen := map[string]bool{}
	for d.More() {
		token, err := d.Token()
		key, ok := token.(string)
		var raw json.RawMessage
		if err != nil || !ok || seen[key] || d.Decode(&raw) != nil || string(raw) == "null" {
			return p, errPrefs
		}
		seen[key] = true
		switch key {
		case "theme":
			err = json.Unmarshal(raw, &p.Theme)
		case "view":
			err = json.Unmarshal(raw, &p.View)
		case "showClosed":
			err = json.Unmarshal(raw, &p.ShowClosed)
		case "needsView":
			err = json.Unmarshal(raw, &p.NeedsView)
		case "phoneView":
			err = json.Unmarshal(raw, &p.PhoneView)
			if p.PhoneView != "list" && p.PhoneView != "board" {
				return p, errPrefs
			}
		case "phoneNeedsView":
			err = json.Unmarshal(raw, &p.PhoneNeedsView)
			if p.PhoneNeedsView != "list" && p.PhoneNeedsView != "board" {
				return p, errPrefs
			}
		case "fold":
			err = applyFolds(&p, raw)
		default:
			return p, errPrefs
		}
		if err != nil {
			return p, errPrefs
		}
	}
	if token, err := d.Token(); err != nil || token != json.Delim('}') {
		return p, errPrefs
	}
	if _, err := d.Token(); err != io.EOF || len(seen) == 0 {
		return p, errPrefs
	}
	raw, _ := json.Marshal(p)
	return parsePreferences(raw)
}

func applyFolds(p *preferences, raw json.RawMessage) error {
	d := json.NewDecoder(bytes.NewReader(raw))
	if token, err := d.Token(); err != nil || token != json.Delim('{') {
		return errPrefs
	}
	seen := map[string]bool{}
	for d.More() {
		token, err := d.Token()
		key, ok := token.(string)
		var value json.RawMessage
		if err != nil || !ok || seen[key] || !slices.Contains(prefsStages, key) || d.Decode(&value) != nil ||
			(string(value) != "true" && string(value) != "false") {
			return errPrefs
		}
		seen[key] = true
		if string(value) == "false" {
			p.Collapsed = slices.DeleteFunc(p.Collapsed, func(stage string) bool { return stage == key })
		} else if !slices.Contains(p.Collapsed, key) {
			p.Collapsed = append(p.Collapsed, key)
		}
	}
	if token, err := d.Token(); err != nil || token != json.Delim('}') || len(seen) == 0 {
		return errPrefs
	}
	if _, err := d.Token(); err != io.EOF {
		return errPrefs
	}
	return nil
}

// hardLinked reports a second name for the file where the system says so
// without a further call (not on Windows; a rename never writes through it).
func hardLinked(info fs.FileInfo) bool {
	v := reflect.ValueOf(info.Sys())
	if v.Kind() != reflect.Pointer || v.Elem().Kind() != reflect.Struct {
		return false
	}
	n := v.Elem().FieldByName("Nlink")
	return n.IsValid() && n.CanUint() && n.Uint() > 1
}

// loadPreferences reads the settings without following a link. No file gives
// the defaults and no error; anything it does not understand gives errPrefs.
func loadPreferences(main string) (preferences, error) {
	dir := filepath.Join(main, prefsDir)
	info, err := os.Lstat(dir)
	if errors.Is(err, fs.ErrNotExist) {
		return defaultPreferences(), nil
	}
	// A symbolic link or junction is not a directory to Lstat.
	if err != nil || !info.IsDir() {
		return defaultPreferences(), errPrefs
	}
	path := filepath.Join(dir, prefsFile)
	info, err = os.Lstat(path)
	if errors.Is(err, fs.ErrNotExist) {
		return defaultPreferences(), nil
	}
	if err != nil || !info.Mode().IsRegular() || hardLinked(info) || info.Size() > maxPreferenceBytes {
		return defaultPreferences(), errPrefs
	}
	f, err := os.Open(path)
	if err != nil {
		return defaultPreferences(), errPrefs
	}
	defer f.Close()
	if opened, err := f.Stat(); err != nil || !os.SameFile(info, opened) {
		return defaultPreferences(), errPrefs
	}
	data, err := io.ReadAll(io.LimitReader(f, maxPreferenceBytes+1))
	if err != nil || len(data) > maxPreferenceBytes {
		return defaultPreferences(), errPrefs
	}
	p, err := parsePreferences(data)
	if err != nil {
		return defaultPreferences(), errPrefs
	}
	return p, nil
}

// savePreferences replaces the file atomically. It writes nothing when the
// settings already are what was asked for.
func savePreferences(ctx context.Context, main string, p preferences) error {
	current, err := loadPreferences(main)
	if err != nil {
		return err
	}
	if reflect.DeepEqual(current, p) {
		return nil
	}
	data, err := json.Marshal(p)
	if err != nil {
		return err
	}
	dir := filepath.Join(main, prefsDir)
	if err := os.Mkdir(dir, 0o755); err != nil && !errors.Is(err, fs.ErrExist) {
		return err
	}
	if info, err := os.Lstat(dir); err != nil || !info.IsDir() {
		return errPrefs
	}
	tmp, err := os.CreateTemp(dir, ".factory-ui-*.tmp")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name()) // gone already after the rename
	_, err = tmp.Write(append(data, '\n'))
	if err == nil && os.PathSeparator != '\\' { // Windows has no modes to set
		err = tmp.Chmod(0o644)
	}
	if err == nil {
		err = tmp.Sync()
	}
	if closeErr := tmp.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	return filereplace.Replace(ctx, tmp.Name(), filepath.Join(dir, prefsFile), filereplace.DefaultWait)
}

var errPrefsKept = apiError{409, "changed", "The settings file was left as it is. Fix or remove .nitm/factory-ui.json."}

// servePreferences answers GET and PUT /api/preferences. The server has
// already checked the caller, the method, the media type and the size.
func servePreferences(w http.ResponseWriter, r *http.Request, main string) {
	switch r.Method {
	case http.MethodGet:
		p, err := loadPreferences(main)
		send(w, http.StatusOK, preferencesResponse{err == nil, p})
	case http.MethodPut:
		data, err := io.ReadAll(io.LimitReader(r.Body, maxPreferenceBytes+1))
		_, parseErr := applyPreferences(defaultPreferences(), data)
		if err != nil || parseErr != nil || len(data) > maxPreferenceBytes {
			fail(w, errInvalid)
			return
		}
		release, err := holdPreferences(main)
		var p preferences
		if err == nil {
			defer release()
			p, err = loadPreferences(main)
		}
		if err == nil {
			p, err = applyPreferences(p, data)
		}
		if err == nil {
			err = savePreferences(r.Context(), main, p)
		}
		switch {
		case errors.Is(err, errPrefs):
			fail(w, errPrefsKept)
		case err != nil:
			fail(w, errInternal)
		default:
			send(w, http.StatusOK, preferencesResponse{true, p})
		}
	default:
		fail(w, errMethod)
	}
}
