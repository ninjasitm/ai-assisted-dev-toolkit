package roadmap

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strconv"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
)

// Status is the consistency state of the roadmap pair.
type Status string

const (
	// StatusConsistent: valid JSON and byte-current verified generated Markdown.
	StatusConsistent Status = "consistent"
	// StatusMissing: an output (Markdown, or both files) is absent and can be created.
	StatusMissing Status = "missing"
	// StatusStale: Markdown is verified generated output that differs from the
	// current rendering; it can be refreshed safely.
	StatusStale Status = "stale"
	// StatusConflict: existing content (handwritten or independently modified
	// Markdown, orphaned generated Markdown) must be resolved explicitly.
	StatusConflict Status = "conflict"
	// StatusInvalid: roadmap JSON is unreadable, incompatible or invalid.
	StatusInvalid Status = "invalid"
)

// Required-reconciliation actions reported when writes are unavailable.
const (
	ActionCreateBoth         = "create_json_and_markdown"
	ActionCreateMarkdown     = "create_markdown"
	ActionRegenerateMarkdown = "regenerate_markdown"
)

// Report is the result of read-only inspection. It is JSON-serializable for
// CI output; Roadmap is the validated, normalized roadmap when available.
type Report struct {
	Status         Status            `json:"status"`
	Findings       []Finding         `json:"findings"`
	Actions        []string          `json:"requiredActions"`
	JSONDigest     string            `json:"jsonDigest,omitempty"`
	MarkdownDigest string            `json:"markdownDigest,omitempty"`
	Roadmap        *contract.Roadmap `json:"-"`
}

// Consistent reports whether the pair is consistent.
func (r *Report) Consistent() bool { return r.Status == StatusConsistent }

// Outcome maps the report to a contract outcome for noninteractive CI:
// consistent -> ok; missing/stale/invalid -> failure (drift or validation
// failure; reconcile with an authorized Sync); conflict -> decision_required.
func (r *Report) Outcome() contract.Outcome {
	switch r.Status {
	case StatusConsistent:
		return contract.OutcomeOK
	case StatusConflict:
		return contract.OutcomeDecisionRequired
	default:
		return contract.OutcomeFailure
	}
}

// Result describes a write operation. Wrote lists repository-relative files
// written (empty when nothing needed to change).
type Result struct {
	Report *Report  `json:"report"`
	Wrote  []string `json:"wrote"`
}

// Repo is a repository (or worktree) root holding one roadmap pair.
type Repo struct {
	// Root is the repository or worktree root directory.
	Root string
	// write is replaceable in tests to simulate partial writes.
	write func(path string, data []byte) error
}

// Open returns a Repo for root. It performs no I/O.
func Open(root string) *Repo { return &Repo{Root: root, write: atomicWrite} }

func (r *Repo) abs(rel string) string { return filepath.Join(r.Root, filepath.FromSlash(rel)) }

// readRegular reads rel; exists is false when absent. Symlinks and
// non-regular files are refused, including a symlinked docs directory.
func (r *Repo) readRegular(rel string) (data []byte, exists bool, err error) {
	if fi, e := os.Lstat(r.abs("docs")); e == nil {
		if !fi.IsDir() {
			return nil, false, fmt.Errorf("%w: docs is not a directory", ErrUnsafePath)
		}
	} else if !errors.Is(e, fs.ErrNotExist) {
		return nil, false, e
	}
	fi, e := os.Lstat(r.abs(rel))
	if errors.Is(e, fs.ErrNotExist) {
		return nil, false, nil
	}
	if e != nil {
		return nil, false, e
	}
	if !fi.Mode().IsRegular() {
		return nil, true, fmt.Errorf("%w: %s", ErrUnsafePath, rel)
	}
	data, e = os.ReadFile(r.abs(rel))
	return data, true, e
}

// Inspect examines the pair without writing anything (no lock, no temp
// files, no directory creation). It is the engine of read-only CI.
func (r *Repo) Inspect() (*Report, error) {
	rep := &Report{Status: StatusConsistent, Findings: []Finding{}, Actions: []string{}}
	jdata, jok, err := r.readRegular(JSONPath)
	if err != nil {
		if errors.Is(err, ErrUnsafePath) {
			rep.Status = StatusConflict
			rep.Findings = append(rep.Findings, Finding{"unsafe_path", JSONPath, err.Error()})
			return rep, nil
		}
		return nil, err
	}
	mdata, mok, err := r.readRegular(MarkdownPath)
	if err != nil {
		if errors.Is(err, ErrUnsafePath) {
			rep.Status = StatusConflict
			rep.Findings = append(rep.Findings, Finding{"unsafe_path", MarkdownPath, err.Error()})
			return rep, nil
		}
		return nil, err
	}
	if mok {
		rep.MarkdownDigest = contract.Digest(mdata)
	}
	var h mdHeader
	mdVerified, reason := false, ""
	if mok {
		h, mdVerified, reason = parseGenerated(mdata)
	}
	if !jok {
		switch {
		case !mok:
			rep.Status = StatusMissing
			rep.Actions = append(rep.Actions, ActionCreateBoth)
			rep.Findings = append(rep.Findings, Finding{"missing_pair", JSONPath, "roadmap pair does not exist; bootstrap required"})
		default:
			rep.Status = StatusConflict
			rep.Findings = append(rep.Findings, Finding{"orphaned_markdown", MarkdownPath, "Markdown exists without " + JSONPath + "; preserved, resolution required"})
		}
		return rep, nil
	}
	rep.JSONDigest = contract.Digest(jdata)
	var rm contract.Roadmap
	if err := contract.Decode(bytes.NewReader(jdata), &rm); err != nil {
		rep.Status = StatusInvalid
		rep.Findings = append(rep.Findings, Finding{"invalid_json", JSONPath, err.Error()})
		return rep, nil
	}
	rm.Normalize()
	if err := Validate(rm); err != nil {
		rep.Status = StatusInvalid
		rep.Findings = append(rep.Findings, Finding{"invalid_roadmap", JSONPath, err.Error()})
		return rep, nil
	}
	rep.Roadmap = &rm
	switch {
	case !mok:
		rep.Status = StatusMissing
		rep.Actions = append(rep.Actions, ActionCreateMarkdown)
		rep.Findings = append(rep.Findings, Finding{"missing_markdown", MarkdownPath, "generated Markdown is missing"})
	case !mdVerified:
		rep.Status = StatusConflict
		rep.Findings = append(rep.Findings, Finding{"markdown_" + reason, MarkdownPath,
			"Markdown is not verifiable generated output; preserved, explicit resolution required"})
	case !bytes.Equal(mdata, Render(rm, rep.JSONDigest)):
		rep.Status = StatusStale
		rep.Actions = append(rep.Actions, ActionRegenerateMarkdown)
		msg := "generated Markdown does not match current roadmap.json"
		if h.source != rep.JSONDigest {
			msg = "generated Markdown was produced from an earlier roadmap.json"
		}
		rep.Findings = append(rep.Findings, Finding{"stale_markdown", MarkdownPath, msg})
	}
	return rep, nil
}

// Check is the strictly read-only CI entry point. It is Inspect by another
// name, kept separate so callers and tests can assert the no-write contract.
func (r *Repo) Check() (*Report, error) { return r.Inspect() }

// StagePaths returns the repository-relative paths that may be staged or
// published (exactly the pair) and refuses with ErrInconsistent unless the
// pair is consistent. It never runs git and so never stages unrelated edits.
func (r *Repo) StagePaths() ([]string, error) {
	rep, err := r.Inspect()
	if err != nil {
		return nil, err
	}
	if !rep.Consistent() {
		return nil, fmt.Errorf("%w: %s", ErrInconsistent, rep.Status)
	}
	return []string{JSONPath, MarkdownPath}, nil
}

func emptyRoadmap() (contract.Roadmap, []byte, error) {
	rm := contract.Roadmap{SchemaVersion: contract.SchemaVersion}
	rm.Normalize()
	var buf bytes.Buffer
	if err := contract.Encode(&buf, rm); err != nil {
		return rm, nil, err
	}
	return rm, buf.Bytes(), nil
}

// Bootstrap idempotently establishes the pair: it creates what is missing,
// refreshes verifiably stale Markdown and leaves a consistent pair untouched
// (no writes). Existing valid JSON is preserved byte-for-byte. Conflicting or
// invalid content is never overwritten (ErrConflict / ErrInvalid). Without
// Authority.Write and with writes needed it returns ErrNotAuthorized and the
// required actions in Result.Report.
func (r *Repo) Bootstrap(a Authority) (*Result, error) { return r.sync(a) }

// Sync reconciles generated Markdown with roadmap.json (same semantics as
// Bootstrap). Call it at the supported triggers: bootstrap, upgrades, after
// authorized mutations, and at session start/resume after external JSON edits.
func (r *Repo) Sync(a Authority) (*Result, error) { return r.sync(a) }

func (r *Repo) sync(a Authority) (*Result, error) {
	rep, err := r.Inspect()
	if err != nil {
		return nil, err
	}
	res := &Result{Report: rep, Wrote: []string{}}
	if err := gate(rep); err != nil {
		return res, err
	}
	if rep.Consistent() {
		return res, nil
	}
	if !a.Write {
		return res, fmt.Errorf("%w: required: %v", ErrNotAuthorized, rep.Actions)
	}
	unlock, err := r.lock()
	if err != nil {
		return res, err
	}
	defer unlock()
	rep, err = r.Inspect() // re-evaluate under the lock
	if err != nil {
		return res, err
	}
	res.Report = rep
	if err := gate(rep); err != nil {
		return res, err
	}
	if rep.Consistent() {
		return res, nil
	}
	if rep.JSONDigest == "" { // both files absent
		_, jb, err := emptyRoadmap()
		if err != nil {
			return res, err
		}
		if err := r.writePair(res, jb, nil, ""); err != nil {
			return res, err
		}
	} else if err := r.writePair(res, nil, rep.Roadmap, rep.JSONDigest); err != nil {
		return res, err
	}
	res.Report, err = r.Inspect()
	return res, err
}

// SyncExpected is Sync bound to an approved pre-state: under the writer lock
// the pair must still have exactly jsonDigest and markdownDigest (empty for
// absent Markdown), otherwise ErrStale and nothing is written. It only
// regenerates Markdown from existing valid JSON; it never creates JSON, and
// conflicting or invalid content is refused as by Sync. The Markdown is
// rendered from the JSON read under the lock, never from a later reload.
func (r *Repo) SyncExpected(a Authority, jsonDigest, markdownDigest string) (*Result, error) {
	if !a.Write {
		rep, _ := r.Inspect()
		return &Result{Report: rep, Wrote: []string{}}, fmt.Errorf("%w: roadmap sync", ErrNotAuthorized)
	}
	if jsonDigest == "" {
		return nil, fmt.Errorf("%w: expected roadmap.json digest required", ErrInvalid)
	}
	unlock, err := r.lock()
	if err != nil {
		return nil, err
	}
	defer unlock()
	rep, err := r.Inspect()
	if err != nil {
		return nil, err
	}
	res := &Result{Report: rep, Wrote: []string{}}
	if err := gate(rep); err != nil {
		return res, err
	}
	if rep.JSONDigest != jsonDigest || rep.MarkdownDigest != markdownDigest {
		return res, fmt.Errorf("%w: approved roadmap pair changed", ErrStale)
	}
	if rep.Consistent() {
		return res, nil
	}
	if rep.Roadmap == nil {
		return res, fmt.Errorf("%w: roadmap.json missing", ErrInvalid)
	}
	if err := r.writePair(res, nil, rep.Roadmap, rep.JSONDigest); err != nil {
		return res, err
	}
	res.Report, err = r.Inspect()
	return res, err
}

// gate maps non-writable report states to errors.
func gate(rep *Report) error {
	switch rep.Status {
	case StatusConflict:
		return fmt.Errorf("%w: %s", ErrConflict, firstMessage(rep))
	case StatusInvalid:
		return fmt.Errorf("%w: %s", ErrInvalid, firstMessage(rep))
	}
	return nil
}

func firstMessage(rep *Report) string {
	if len(rep.Findings) == 0 {
		return string(rep.Status)
	}
	return rep.Findings[0].Code + ": " + rep.Findings[0].Message
}

// writePair writes JSON (when jb != nil) then Markdown, JSON first so a crash
// between the two leaves verifiably stale (recoverable) Markdown, never
// Markdown ahead of its source. With rm, digest must be the digest of the
// JSON rm was decoded from (Report.JSONDigest); the file is not re-read, so
// the rendered identity cannot drift from the rendered content.
func (r *Repo) writePair(res *Result, jb []byte, rm *contract.Roadmap, digest string) error {
	if err := r.ensureDocs(); err != nil {
		return err
	}
	var src contract.Roadmap
	if jb != nil {
		if err := contract.Decode(bytes.NewReader(jb), &src); err != nil {
			return err
		}
		src.Normalize()
		digest = contract.Digest(jb)
		if err := r.write(r.abs(JSONPath), jb); err != nil {
			return err
		}
		res.Wrote = append(res.Wrote, JSONPath)
	} else {
		if rm == nil || digest == "" {
			return fmt.Errorf("%w: render source required", ErrInvalid)
		}
		src = *rm
	}
	if err := r.write(r.abs(MarkdownPath), Render(src, digest)); err != nil {
		return err
	}
	res.Wrote = append(res.Wrote, MarkdownPath)
	return nil
}

func (r *Repo) ensureDocs() error {
	d := r.abs("docs")
	if fi, err := os.Lstat(d); err == nil {
		if !fi.IsDir() {
			return fmt.Errorf("%w: docs is not a directory", ErrUnsafePath)
		}
		return nil
	}
	return os.MkdirAll(d, 0o755)
}

// Mutate applies fn to a copy of the roadmap under the writer lock, validates
// the result, and writes JSON then Markdown only if the roadmap changed (or
// the Markdown is not current). expect, when non-empty, must equal the current
// JSON digest (Report.JSONDigest from the caller's earlier read); otherwise
// ErrStale is returned and nothing is written, preventing lost updates.
// A missing pair is created from the empty roadmap first. Conflicting or
// invalid existing content is never overwritten.
func (r *Repo) Mutate(a Authority, expect string, fn func(*contract.Roadmap) error) (*Result, error) {
	return r.MutateWith(a, MutateOptions{Expect: expect}, fn)
}

// WithLockedConsistent holds the writer lock while fn observes a freshly read
// consistent roadmap. fn must not call a roadmap writer or retain the report.
func (r *Repo) WithLockedConsistent(a Authority, fn func(*Report) error) error {
	if !a.Write {
		return fmt.Errorf("%w: locked roadmap callback", ErrNotAuthorized)
	}
	if fn == nil {
		return fmt.Errorf("%w: nil roadmap callback", ErrInvalid)
	}
	unlock, err := r.lock()
	if err != nil {
		return err
	}
	defer unlock()
	rep, err := r.Inspect()
	if err != nil {
		return err
	}
	if !rep.Consistent() || rep.Roadmap == nil {
		return fmt.Errorf("%w: roadmap is not consistent", ErrInconsistent)
	}
	return fn(rep)
}

// MutateWith is Mutate with explicit guard inputs (see MutateOptions). Every
// mutation, however expressed, is checked against the before/after roadmap:
// callers cannot bypass delivery evidence or approved-reassignment rules by
// editing the roadmap directly instead of using the helper functions.
func (r *Repo) MutateWith(a Authority, o MutateOptions, fn func(*contract.Roadmap) error) (*Result, error) {
	expect := o.Expect
	if !a.Write {
		rep, _ := r.Inspect()
		return &Result{Report: rep, Wrote: []string{}}, fmt.Errorf("%w: roadmap mutation", ErrNotAuthorized)
	}
	unlock, err := r.lock()
	if err != nil {
		return nil, err
	}
	defer unlock()
	rep, err := r.Inspect()
	if err != nil {
		return nil, err
	}
	res := &Result{Report: rep, Wrote: []string{}}
	if err := gate(rep); err != nil {
		return res, err
	}
	if expect != "" && rep.JSONDigest != expect {
		return res, fmt.Errorf("%w: expected %s, found %s", ErrStale, expect, rep.JSONDigest)
	}
	var cur contract.Roadmap
	switch {
	case rep.Roadmap != nil:
		cur = *rep.Roadmap
	default:
		cur, _, err = emptyRoadmap()
		if err != nil {
			return res, err
		}
	}
	// Deep copy so a failing fn cannot alias the inspected value.
	raw, err := json.Marshal(cur)
	if err != nil {
		return res, err
	}
	var next contract.Roadmap
	if err := json.Unmarshal(raw, &next); err != nil {
		return res, err
	}
	if err := fn(&next); err != nil {
		return res, err
	}
	next.Normalize()
	if err := Validate(next); err != nil {
		return res, err
	}
	if err := checkChange(cur, next, o); err != nil {
		return res, err
	}
	var nb, cb bytes.Buffer
	if err := contract.Encode(&nb, next); err != nil {
		return res, err
	}
	if err := contract.Encode(&cb, cur); err != nil {
		return res, err
	}
	if rep.Roadmap != nil && bytes.Equal(nb.Bytes(), cb.Bytes()) {
		// Semantically unchanged: keep existing JSON bytes, refresh Markdown only if needed.
		if rep.Consistent() {
			return res, nil
		}
		if err := r.writePair(res, nil, rep.Roadmap, rep.JSONDigest); err != nil {
			return res, err
		}
	} else if err := r.writePair(res, nb.Bytes(), nil, ""); err != nil {
		return res, err
	}
	res.Report, err = r.Inspect()
	return res, err
}

// ResolveMarkdown explicitly resolves a Markdown conflict for valid JSON: the
// existing file is first preserved as docs/roadmap.md.preserved-<digest12>,
// then regenerated. Requires Authority.Write and Authority.ResolveConflicts.
func (r *Repo) ResolveMarkdown(a Authority) (*Result, error) {
	if !a.Write || !a.ResolveConflicts {
		rep, _ := r.Inspect()
		return &Result{Report: rep, Wrote: []string{}}, fmt.Errorf("%w: conflict resolution", ErrNotAuthorized)
	}
	unlock, err := r.lock()
	if err != nil {
		return nil, err
	}
	defer unlock()
	rep, err := r.Inspect()
	if err != nil {
		return nil, err
	}
	res := &Result{Report: rep, Wrote: []string{}}
	if rep.Roadmap == nil {
		return res, fmt.Errorf("%w: roadmap.json must be valid before Markdown can be resolved", ErrInvalid)
	}
	if rep.Status != StatusConflict {
		return res, r.syncLocked(res)
	}
	md, _, err := r.readRegular(MarkdownPath)
	if err != nil {
		return res, err
	}
	keep := MarkdownPath + ".preserved-" + contract.Digest(md)[len("sha256:"):][:12]
	if err := r.write(r.abs(keep), md); err != nil {
		return res, err
	}
	res.Wrote = append(res.Wrote, keep)
	if err := r.writePair(res, nil, rep.Roadmap, rep.JSONDigest); err != nil {
		return res, err
	}
	res.Report, err = r.Inspect()
	return res, err
}

func (r *Repo) syncLocked(res *Result) error {
	rep := res.Report
	if rep.Consistent() {
		return nil
	}
	if err := r.writePair(res, nil, rep.Roadmap, rep.JSONDigest); err != nil {
		return err
	}
	var err error
	res.Report, err = r.Inspect()
	return err
}

// CopyPair copies a consistent pair from src into dst (for example when
// creating a worktree whose tracked files are not yet present). The pair is
// copied verbatim. dst having an identical pair is a no-op; any other
// existing dst content is ErrConflict and is not overwritten; an inconsistent
// src is ErrInconsistent.
func CopyPair(src, dst *Repo, a Authority) (*Result, error) {
	srep, err := src.Inspect()
	if err != nil {
		return nil, err
	}
	if !srep.Consistent() {
		return &Result{Report: srep, Wrote: []string{}}, fmt.Errorf("%w: source %s", ErrInconsistent, srep.Status)
	}
	drep, err := dst.Inspect()
	if err != nil {
		return nil, err
	}
	res := &Result{Report: drep, Wrote: []string{}}
	if drep.Consistent() && drep.JSONDigest == srep.JSONDigest && drep.MarkdownDigest == srep.MarkdownDigest {
		return res, nil
	}
	if drep.Status != StatusMissing || drep.JSONDigest != "" || drep.MarkdownDigest != "" {
		return res, fmt.Errorf("%w: destination already has different roadmap content", ErrConflict)
	}
	if !a.Write {
		return res, fmt.Errorf("%w: copy roadmap pair", ErrNotAuthorized)
	}
	unlock, err := dst.lock()
	if err != nil {
		return res, err
	}
	defer unlock()
	if d2, _ := dst.Inspect(); d2 == nil || d2.Status != StatusMissing || d2.JSONDigest != "" || d2.MarkdownDigest != "" {
		return res, fmt.Errorf("%w: destination changed concurrently", ErrStale)
	}
	for _, rel := range []string{JSONPath, MarkdownPath} {
		b, _, err := src.readRegular(rel)
		if err != nil {
			return res, err
		}
		if err := dst.write(dst.abs(rel), b); err != nil {
			return res, err
		}
		res.Wrote = append(res.Wrote, rel)
	}
	res.Report, err = dst.Inspect()
	return res, err
}

// lock takes the exclusive writer lock docs/.roadmap.lock (not part of
// StagePaths). It never steals an existing lock; use BreakLock explicitly.
func (r *Repo) lock() (func(), error) {
	if err := r.ensureDocs(); err != nil {
		return nil, err
	}
	p := r.abs(lockPath)
	f, err := os.OpenFile(p, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o644)
	if err != nil {
		if errors.Is(err, fs.ErrExist) {
			return nil, ErrLocked
		}
		return nil, err
	}
	fmt.Fprintf(f, "%d\n", os.Getpid())
	f.Close()
	return func() { os.Remove(p) }, nil
}

// BreakLock removes a lock left by a crashed writer. Requires Authority.Write.
func (r *Repo) BreakLock(a Authority) error {
	if !a.Write {
		return fmt.Errorf("%w: break lock", ErrNotAuthorized)
	}
	err := os.Remove(r.abs(lockPath))
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	return err
}

// atomicWrite writes data to a temp file in the target directory, syncs and
// renames it over path, so readers never observe a partial file.
func atomicWrite(path string, data []byte) error {
	f, err := os.CreateTemp(filepath.Dir(path), ".roadmap-"+strconv.Itoa(os.Getpid())+"-*.tmp")
	if err != nil {
		return err
	}
	tmp := f.Name()
	ok := false
	defer func() {
		if !ok {
			os.Remove(tmp)
		}
	}()
	if _, err := f.Write(data); err != nil {
		f.Close()
		return err
	}
	if err := f.Sync(); err != nil {
		f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	if err := os.Chmod(tmp, 0o644); err != nil {
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		return err
	}
	ok = true
	return nil
}
