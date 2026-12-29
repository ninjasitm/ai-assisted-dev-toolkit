package engine

// Before marking a job and writing its job.json shared a lock, a late writer
// could bring factory/jobs/<id> back after the job was archived or its folder
// was deleted. That folder would keep the job from ever being cleaned up.

import (
	"bytes"
	"encoding/json"
	"io/fs"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
)

// staleMirror identifies a folder containing only an exact job.json revision,
// or the same folder after a stopped run removed that file.
func (f *factoryRun) staleMirror(j state.Job) string {
	name := "factory/jobs/" + j.ID
	dir := filepath.Join(f.repo.Main, filepath.FromSlash(name))
	entries, err := os.ReadDir(dir)
	if f.inMain(name) != nil || err != nil || len(entries) > 1 {
		return ""
	}
	key, err := folderKeyAt(f.repo.Main, dir)
	if err != nil {
		return ""
	}
	saved, _, err := f.ownedJournal(f.journalPath(j.Incarnation, "leftover"), j.ID, j.Incarnation)
	if err != nil || saved != nil && saved.Root != key {
		return ""
	}
	if len(entries) == 0 && saved != nil || len(entries) == 1 && f.isMirror(j, dir, entries[0]) {
		return key
	}
	return ""
}

func (f *factoryRun) isMirror(j state.Job, dir string, e fs.DirEntry) bool {
	if e.Name() != "job.json" || !e.Type().IsRegular() {
		return false
	}
	data, err := state.ReadRegular(filepath.Join(dir, e.Name()), 4*state.MaxFactoryBytes)
	if err != nil {
		return false
	}
	// A revision starts with its number.
	doc, _ := parseMirror(data)
	number, _, _ := strings.Cut(text(doc, "revision"), "-")
	seq, err := strconv.ParseUint(number, 10, 64)
	if err != nil {
		return false
	}
	was, err := f.store.JobRevision(j.ID, seq)
	if err != nil || was.Incarnation != j.Incarnation {
		return false
	}
	want, err := mirrorBytes(was)
	return err == nil && bytes.Equal(data, want)
}

// dropStaleMirror removes that folder after looking once more. The job is
// marked, so nobody writes it again.
func (f *factoryRun) dropStaleMirror(j state.Job, key string) error {
	name := "factory/jobs/" + j.ID
	dir := filepath.Join(f.repo.Main, filepath.FromSlash(name))
	if f.staleMirror(j) != key {
		return &refusal{skipExtra, name}
	}
	marker := f.journalPath(j.Incarnation, "leftover")
	saved, data, err := f.ownedJournal(marker, j.ID, j.Incarnation)
	if err != nil {
		return err
	}
	list, err := scan(dir)
	if err != nil || len(list) > 1 || len(list) == 1 && (list[0].Kind != "file" || list[0].Path != "job.json") || f.staleMirror(j) != key {
		return &refusal{skipExtra, name}
	}
	if saved == nil {
		if len(list) != 1 {
			return &refusal{skipExtra, name}
		}
		saved = &journal{ID: j.ID, Incarnation: j.Incarnation, Root: key, Entries: list}
		data, err = json.Marshal(saved)
		if err != nil {
			return err
		}
		if err := createPrivate(f.stateDir, marker, data); err != nil {
			return err
		}
	}
	if len(list) == 1 {
		if len(saved.Entries) != 1 || list[0] != saved.Entries[0] {
			return &refusal{skipExtra, name}
		}
		if err := state.InFolder(f.repo.Main, filepath.Join(dir, list[0].Path), false, func(parent *os.Root, leaf string) error {
			opened, err := folderKey(parent)
			if err != nil || opened != key {
				return errMoved
			}
			return removeEntry(parent, leaf, list[0])
		}); err != nil {
			return &refusal{skipExtra, name}
		}
	}
	if err := f.phase("leftover"); err != nil {
		return err
	}
	if err := f.inMain(name); err != nil {
		return err
	}
	if entries, err := os.ReadDir(dir); err != nil || len(entries) != 0 {
		return &refusal{skipExtra, name}
	}
	if err := state.InFolder(f.repo.Main, dir, false, func(parent *os.Root, leaf string) error {
		return removeEntry(parent, leaf, entry{Kind: "dir", Sum: key})
	}); err != nil {
		return &refusal{skipExtra, name}
	}
	return f.removePrivateFile(marker, data)
}
