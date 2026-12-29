package engine

// A job's private data outside its record (deliveries, its index, session
// reports) and its job.json are written by processes that read the job a moment
// earlier. Each write takes this lock and reads the job again under it. A cleanup
// marks the job under it before it touches anything, and a delete holds it again
// from its last look for such data until the record is gone. So a late write finds
// a job that takes no more, instead of leaving something nobody would remove.
//
// It is one lock for a repository's store: a file per job would itself outlive
// the job. It is held for one small write, never while waiting for another lock,
// and the system drops it with the process. Gates do not take it.

import (
	"errors"
	"path/filepath"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
)

var (
	errDeleted     = invalid("job_not_found", "the job was deleted; nothing was saved for it")
	errArchived    = errCleaned()
	errPrivateBusy = errors.New("the job store is in use")
	// privateWait bounds the wait for a holder that is stopped, not dead.
	privateWait = 5 * time.Second
	// privateHeld lets a test act between a caller's read and its write.
	privateHeld = func() {}
)

func holdPrivate(stateDir string, wait time.Duration) (release func(), err error) {
	until := time.Now().Add(wait)
	for {
		release, held, err := tryPrivate(stateDir)
		if err != nil {
			return nil, err
		}
		if !held {
			if err := storeUnmounted(stateDir); err != nil {
				release()
				return nil, err
			}
			return release, nil
		}
		if time.Now().After(until) {
			return nil, errPrivateBusy
		}
		time.Sleep(2 * time.Millisecond)
	}
}

// over reports a write refused because its job was cleaned up.
func over(err error) bool { return errors.Is(err, errDeleted) || errors.Is(err, errArchived) }

// privately runs write unless the job is archived, deleted or being deleted.
func (f *factoryRun) privately(j state.Job, write func() error) error {
	if f.store == nil {
		return errDeleted
	}
	release, err := holdPrivate(f.stateDir, privateWait)
	var mounted *mountedError
	if err != nil && !errors.As(err, &mounted) {
		if _, gone := f.store.GetJob(j.ID); errors.Is(gone, state.ErrNotFound) {
			return errDeleted
		}
	}
	if err != nil {
		return err
	}
	defer release()
	privateHeld()
	now, err := f.store.GetJob(j.ID)
	if errors.Is(err, state.ErrNotFound) {
		return errDeleted
	}
	if err != nil {
		return err
	}
	if now.Incarnation != j.Incarnation || now.Attributes[attrPruning] != "" {
		return errDeleted
	}
	if cleaned(now) {
		return errArchived
	}
	return write()
}

// recordsDir is there for as long as any job is.
func recordsDir(stateDir string) string { return filepath.Join(stateDir, "jobs") }
