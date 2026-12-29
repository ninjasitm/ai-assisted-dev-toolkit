package engine

// private_files.go stops links, but a mount looks like any other folder. So a
// command that writes, moves or deletes asks the system what is mounted before
// it does anything, a stopped run's work included, again with the lock of the
// private data (holdPrivate), and a cleanup at the start of each phase that writes
// or deletes (phase). The limit: something mounted during a phase, after its
// check, is not seen until the next one. The store may itself be on a mount, or be one: only what is in it counts.

import (
	"errors"
	"io/fs"
	"path/filepath"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
)

// mountedError refuses to work where something is mounted. Without a path it is
// the system's list that does not read.
type mountedError struct {
	path string
	err  error
}

func (e *mountedError) Error() string {
	if e.path == "" {
		return "the system's list of what is mounted cannot be read (on Linux, /proc/self/mountinfo), so nothing was changed. Make it readable, then try again"
	}
	return "something is mounted at " + e.path + ", inside Factory's own folders; nothing was changed. Unmount it (umount), then try again"
}

func (e *mountedError) Unwrap() error { return e.err }

// As makes it the refusal a cleanup reports and the error a command answers.
func (e *mountedError) As(target any) bool {
	switch t := target.(type) {
	case **refusal:
		*t = &refusal{skipMount, e.path}
		if e.path == "" {
			(*t).reason = skipUnreadable
		}
	case **factoryError:
		*t = &factoryError{contract.ExitFailure, "state_unsafe", e.Error()}
	default:
		return false
	}
	return true
}

// readMounts is a variable for tests.
var readMounts = mountPoints

// storeUnmounted refuses while something is mounted in the store, or on or in the
// folders beside it.
func storeUnmounted(stateDir string) error {
	mounts, err := readMounts()
	if err != nil {
		return &mountedError{err: err}
	}
	top := filepath.Dir(stateDir)
	// The system names the real path.
	real, err := filepath.EvalSymlinks(top)
	if errors.Is(err, fs.ErrNotExist) {
		return nil // nor is anything in it
	}
	if err != nil {
		return err
	}
	store := filepath.Join(real, filepath.Base(stateDir))
	for _, m := range mounts {
		if m != store && inside(store, m) || inside(store+".delivery", m) || inside(filepath.Join(real, "index"), m) {
			rel, _ := filepath.Rel(real, m)
			return &mountedError{path: filepath.Join(top, rel)}
		}
	}
	return nil
}

// phase ends one phase of a cleanup and checks the store for the next.
func (f *factoryRun) phase(ended string) error {
	if err := cleanupStep(ended); err != nil {
		return err
	}
	return storeUnmounted(f.stateDir)
}

// jobWritable adds the job's folder in the checkout, asked as a cleanup asks. Any
// refusal stops the command: it may also be all that is seen of a mount below.
func (f *factoryRun) jobWritable(id string) error {
	if err := storeUnmounted(f.stateDir); err != nil {
		return err
	}
	err := plainBelow(f.repo.Main, "factory/jobs/"+id)
	var r *refusal
	if !errors.As(err, &r) {
		return err
	}
	p := filepath.Join(f.repo.Main, filepath.FromSlash(r.path))
	unsafe := func(why string) error {
		return &factoryError{contract.ExitFailure, "state_unsafe", p + " " + why + "; nothing was changed. Put it right, then try again"}
	}
	switch r.reason {
	case skipMount:
		return &mountedError{path: p}
	case skipCheckout:
		return unsafe("makes the job's folder part of another Git checkout")
	case skipMismatch:
		return refuse("job_file_unsafe", p+" is a link, or not a folder; nothing was changed. Put the real folder back, then try again")
	}
	return unsafe("cannot be read")
}
