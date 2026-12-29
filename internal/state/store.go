package state

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
)

var (
	// ErrNotFound reports a missing (or deleted) record.
	ErrNotFound = errors.New("state: not found")
	// ErrExists reports a create of a record that already exists.
	ErrExists = errors.New("state: already exists")
	// ErrConflict reports a stale expected revision or a lost commit race.
	// Re-read, re-evaluate and retry; never retry blindly.
	ErrConflict = errors.New("state: revision conflict")
	// ErrCorrupt reports a revision file that does not decode or verify.
	// The store refuses to infer state from older revisions.
	ErrCorrupt = errors.New("state: corrupt record")
	// ErrInvalid reports a record or argument that fails validation.
	ErrInvalid = errors.New("state: invalid")
	// ErrUnsafePath reports a path component that is a symlink, not a
	// directory, or otherwise escapes the store.
	ErrUnsafePath = errors.New("state: unsafe path")
)

// TryFileLock takes the existing nonblocking exclusive file lock. Closing the
// file releases it, including when its process exits.
func TryFileLock(file *os.File) (bool, error) { return tryLock(file, true) }

// ConflictError carries the revision the caller expected and the current one.
// errors.Is(err, ErrConflict) is true.
type ConflictError struct {
	Key      string
	Expected string
	Current  string
}

func (e *ConflictError) Error() string {
	return fmt.Sprintf("state: revision conflict on %s: expected %q, current %q", e.Key, e.Expected, e.Current)
}

// Is makes ConflictError match ErrConflict.
func (e *ConflictError) Is(target error) bool { return target == ErrConflict }

// Options configure a Store. The zero value is usable.
type Options struct {
	// Now returns the current time; defaults to time.Now. Times are stored in
	// UTC.
	Now func() time.Time
	// CheckTransition, when set, is called on every job update with the
	// current and proposed records. A non-nil error rejects the update and is
	// wrapped with ErrTransition. The workflow service owns the rules.
	CheckTransition func(from, to Job) error
	// PrepareJob records host-owned metadata before a changed job is saved.
	// A nil previous job denotes creation.
	PrepareJob func(previous *Job, next *Job, now time.Time)
	// TempGrace is how old an orphaned temporary file must be before Recover
	// removes it. Defaults to one hour, so in-flight commits are not disturbed.
	TempGrace time.Duration
}

// Store is a handle on one state directory. It is safe for concurrent use by
// multiple goroutines and processes.
type Store struct {
	root string
	opts Options
}

const (
	dirJobs      = "jobs"
	dirActions   = "actions"
	dirPending   = "pending"
	dirAnalytics = "analytics"
	dirTmp       = "tmp"
)

// Open opens (creating when missing) the state directory at root. The root
// itself may be reached through a symlink chosen by the operator; every
// directory the store creates beneath it must be a real directory. Analytics
// makes its own, so that a broken one never stops a job.
func Open(root string, opts Options) (*Store, error) {
	if root == "" {
		return nil, fmt.Errorf("%w: empty root", ErrInvalid)
	}
	abs, err := filepath.Abs(root)
	if err != nil {
		return nil, fmt.Errorf("state: open: %w", err)
	}
	if err := os.MkdirAll(abs, 0o700); err != nil {
		return nil, fmt.Errorf("state: open: %w", err)
	}
	if opts.Now == nil {
		opts.Now = time.Now
	}
	if opts.TempGrace <= 0 {
		opts.TempGrace = time.Hour
	}
	s := &Store{root: abs, opts: opts}
	for _, d := range []string{dirJobs, dirActions, dirPending, dirTmp} {
		if _, err := s.dir(d); err != nil {
			return nil, err
		}
	}
	return s, nil
}

// OpenExisting opens an existing state directory without creating anything.
// It returns ErrNotFound when the root or any store subdirectory is missing.
// Use it for strictly read-only callers.
func OpenExisting(root string, opts Options) (*Store, error) {
	if root == "" {
		return nil, fmt.Errorf("%w: empty root", ErrInvalid)
	}
	abs, err := filepath.Abs(root)
	if err != nil {
		return nil, fmt.Errorf("state: open: %w", err)
	}
	fi, err := os.Stat(abs)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, fmt.Errorf("state: open: %w", err)
	}
	if !fi.IsDir() {
		return nil, fmt.Errorf("%w: %s is not a directory", ErrUnsafePath, abs)
	}
	if opts.Now == nil {
		opts.Now = time.Now
	}
	if opts.TempGrace <= 0 {
		opts.TempGrace = time.Hour
	}
	s := &Store{root: abs, opts: opts}
	for _, d := range []string{dirJobs, dirActions, dirPending, dirTmp} {
		if _, err := s.existingDir(d); err != nil {
			return nil, err
		}
	}
	return s, nil
}

// Root returns the absolute state directory.
func (s *Store) Root() string { return s.root }

func (s *Store) now() time.Time { return s.opts.Now().UTC() }

// dir returns root/parts..., creating missing components with mode 0700 and
// refusing any component that is a symlink or not a directory. Callers
// validate parts before calling.
func (s *Store) dir(parts ...string) (string, error) {
	p := s.root
	for _, part := range parts {
		if part == "" || part == "." || part == ".." || strings.ContainsAny(part, `/\`) {
			return "", fmt.Errorf("%w: component %q", ErrUnsafePath, part)
		}
		p = filepath.Join(p, part)
	}
	if err := InFolder(s.root, filepath.Join(p, "x"), true, func(*os.Root, string) error { return nil }); err != nil {
		return "", fmt.Errorf("state: folder: %w", err)
	}
	return p, nil
}

// existingDir is dir without creation; it returns ErrNotFound when missing.
func (s *Store) existingDir(parts ...string) (string, error) {
	p := s.root
	for _, part := range parts {
		if part == "" || part == "." || part == ".." || strings.ContainsAny(part, `/\`) {
			return "", fmt.Errorf("%w: component %q", ErrUnsafePath, part)
		}
		p = filepath.Join(p, part)
		fi, err := os.Lstat(p)
		if errors.Is(err, fs.ErrNotExist) {
			return "", ErrNotFound
		}
		if err != nil {
			return "", fmt.Errorf("state: stat: %w", err)
		}
		if fi.Mode()&fs.ModeSymlink != 0 || !fi.IsDir() {
			return "", fmt.Errorf("%w: %s is not a plain directory", ErrUnsafePath, p)
		}
	}
	return p, nil
}

// ---- cells: append-only revision directories ----

const seqDigits = 20

// envelope is the on-disk form of one revision.
type envelope struct {
	SchemaVersion int             `json:"schemaVersion"`
	Seq           uint64          `json:"seq"`
	Tombstone     bool            `json:"tombstone,omitempty"`
	Digest        string          `json:"digest"`
	Record        json.RawMessage `json:"record"`
	// Collected says which analytics data was being collected when a job
	// revision was committed; it is no part of the job.
	Collected string `json:"collected,omitempty"`
}

// revision is the opaque revision string: sequence plus a digest prefix, so
// it differs across incarnations even at equal sequence numbers.
func (e *envelope) revision() string {
	return strconv.FormatUint(e.Seq, 10) + "-" + strings.TrimPrefix(e.Digest, "sha256:")[:16]
}

func seqName(n uint64) string { return fmt.Sprintf("%0*d.json", seqDigits, n) }

func parseSeqName(name string) (uint64, bool) {
	if len(name) != seqDigits+5 || !strings.HasSuffix(name, ".json") {
		return 0, false
	}
	n, err := strconv.ParseUint(name[:seqDigits], 10, 64)
	return n, err == nil && n > 0
}

// latestSeq returns the highest committed sequence in dir (0 when none).
func latestSeq(dir string) (uint64, error) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return 0, nil
		}
		return 0, fmt.Errorf("state: list: %w", err)
	}
	var max uint64
	for _, e := range entries {
		if n, ok := parseSeqName(e.Name()); ok && n > max && e.Type().IsRegular() {
			max = n
		}
	}
	return max, nil
}

// readLatest returns the newest revision in dir, or ErrNotFound.
func readLatest(dir string) (*envelope, error) {
	seq, err := latestSeq(dir)
	if err != nil {
		return nil, err
	}
	if seq == 0 {
		return nil, ErrNotFound
	}
	return readSeq(dir, seq)
}

func readSeq(dir string, seq uint64) (*envelope, error) {
	p := filepath.Join(dir, seqName(seq))
	data, err := ReadRegular(p, maxRecordBytes)
	if err != nil {
		return nil, fmt.Errorf("state: read %s: %w", p, err)
	}
	return decodeEnvelope(data, seq, p)
}

// CheckJobRevision proves the opened store file is a revision of this job,
// even after the record directory has been renamed out of jobs/.
func CheckJobRevision(dir *os.Root, name, id, incarnation string) error {
	seq, ok := parseSeqName(name)
	if !ok {
		return ErrUnsafePath
	}
	f, err := OpenRegular(dir, name, os.O_RDONLY)
	if err != nil {
		return err
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, maxRecordBytes+1))
	if err != nil || len(data) > maxRecordBytes {
		return errors.Join(err, ErrNotSmallFile)
	}
	env, err := decodeEnvelope(data, seq, name)
	if err != nil || env.Tombstone {
		return errors.Join(err, ErrUnsafePath)
	}
	job, err := decodeJob(env)
	if err != nil || job.ID != id || job.Incarnation != incarnation {
		return errors.Join(err, ErrUnsafePath)
	}
	return nil
}

func decodeEnvelope(data []byte, seq uint64, p string) (*envelope, error) {
	var env envelope
	if err := json.Unmarshal(data, &env); err != nil {
		return nil, fmt.Errorf("%w: %s: %v", ErrCorrupt, p, err)
	}
	if env.SchemaVersion != contract.SchemaVersion {
		return nil, fmt.Errorf("%w: %s: schemaVersion %d", contract.ErrUnsupportedVersion, p, env.SchemaVersion)
	}
	var compact bytes.Buffer
	if err := json.Compact(&compact, env.Record); err != nil || env.Seq != seq || contract.Digest(compact.Bytes()) != env.Digest {
		return nil, fmt.Errorf("%w: %s: digest or sequence mismatch", ErrCorrupt, p)
	}
	env.Record = compact.Bytes()
	return &env, nil
}

// commit atomically creates revision seq in dir holding record. It fails with
// ErrConflict when that revision already exists.
func (s *Store) commit(dir string, seq uint64, tombstone bool, record any) (*envelope, error) {
	raw, err := json.Marshal(record)
	if err != nil {
		return nil, fmt.Errorf("state: encode: %w", err)
	}
	env := &envelope{SchemaVersion: contract.SchemaVersion, Seq: seq, Tombstone: tombstone, Digest: contract.Digest(raw), Record: raw}
	if _, isJob := record.(Job); isJob {
		if c, err := s.Collection(); err == nil { // never waits, and never fails a commit
			env.Collected = c.Folder
		}
	}
	data, err := json.Marshal(env)
	if err != nil {
		return nil, fmt.Errorf("state: encode: %w", err)
	}
	if err := s.createExclusive(filepath.Join(dir, seqName(seq)), append(data, '\n')); err != nil {
		return nil, err
	}
	return env, nil
}

// createExclusive durably writes data to target, failing with ErrConflict if
// target exists. The file appears complete or not at all.
func (s *Store) createExclusive(target string, data []byte) error {
	name := "w-" + newToken() + ".tmp"
	tmp := filepath.Join(s.root, dirTmp, name)
	err := InFolder(s.root, tmp, true, func(dir *os.Root, name string) error {
		f, err := dir.OpenFile(name, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
		if err != nil {
			return err
		}
		_, err = f.Write(data)
		if err = errors.Join(err, f.Sync(), f.Close()); err != nil {
			_ = RemoveFile(dir, name)
		}
		return err
	})
	if err != nil {
		return fmt.Errorf("state: write: %w", err)
	}
	defer func() { _ = s.removeTemp(name) }()
	rel, err := filepath.Rel(s.root, target)
	if err != nil {
		return fmt.Errorf("state: commit: %w", err)
	}
	// Both folders were just seen to be real ones. One swapped for a link since can
	// only lead to another place in the store: os.Root lets none lead out.
	if err := InFolder(s.root, target, false, func(*os.Root, string) error { return nil }); err != nil {
		return fmt.Errorf("state: commit: %w", err)
	}
	root, err := os.OpenRoot(s.root)
	if err != nil {
		return fmt.Errorf("state: commit: %w", err)
	}
	defer func() { _ = root.Close() }()
	if err := root.Link(filepath.Join(dirTmp, name), rel); err != nil {
		if errors.Is(err, fs.ErrExist) {
			return &ConflictError{Key: target, Expected: "absent", Current: "exists"}
		}
		return fmt.Errorf("state: commit (hard links required): %w", err)
	}
	syncDir(filepath.Dir(target))
	return nil
}

func (s *Store) removeTemp(name string) error {
	return InFolder(s.root, filepath.Join(s.root, dirTmp, name), false, RemoveFile)
}

// syncDir makes a directory entry durable where the platform supports it.
func syncDir(dir string) {
	if runtime.GOOS == "windows" {
		return
	}
	if d, err := os.Open(dir); err == nil {
		_ = syncFolder(d)
	}
}

func syncFolder(d *os.File) error {
	if runtime.GOOS == "windows" {
		return d.Close() // Windows directory handles do not support Sync.
	}
	return errors.Join(d.Sync(), d.Close())
}

func newToken() string {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		panic("state: crypto/rand: " + err.Error())
	}
	return hex.EncodeToString(b[:])
}

// maxRetries bounds internal re-evaluation after losing a commit race in
// state-checked journal and pending transitions.
const maxRetries = 8
