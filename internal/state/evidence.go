package state

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
)

var (
	// ErrEvidenceMissing reports evidence whose file no longer exists.
	ErrEvidenceMissing = errors.New("state: evidence missing")
	// ErrEvidenceMismatch reports evidence whose content digest changed.
	ErrEvidenceMismatch = errors.New("state: evidence digest mismatch")
	// ErrEvidenceUnverifiable reports evidence that cannot be checked locally
	// (a URI, or a path without a digest). Callers must not treat it as
	// verified.
	ErrEvidenceUnverifiable = errors.New("state: evidence not locally verifiable")
)

// maxEvidenceBytes bounds how much of an evidence file CheckEvidence reads.
const maxEvidenceBytes = 64 << 20

// CheckEvidence verifies that a repository-relative evidence reference still
// exists inside repoRoot and, when it has a digest, that its content is
// unchanged. It refuses paths that escape repoRoot, including through
// symlinks. Removed or altered evidence yields an error, never success.
func CheckEvidence(repoRoot string, ref contract.EvidenceRef) error {
	if err := ref.Validate(); err != nil {
		return fmt.Errorf("%w: %v", ErrInvalid, err)
	}
	if strings.Contains(ref.Ref, "://") {
		return fmt.Errorf("%w: %s is a URI", ErrEvidenceUnverifiable, ref.Ref)
	}
	if !contract.ValidRepoPath(ref.Ref) {
		return fmt.Errorf("%w: evidence path %q", ErrUnsafePath, ref.Ref)
	}
	root, err := filepath.EvalSymlinks(repoRoot)
	if err != nil {
		return fmt.Errorf("state: evidence root: %w", err)
	}
	root, err = filepath.Abs(root)
	if err != nil {
		return fmt.Errorf("state: evidence root: %w", err)
	}
	real, err := filepath.EvalSymlinks(filepath.Join(root, filepath.FromSlash(ref.Ref)))
	if errors.Is(err, fs.ErrNotExist) {
		return fmt.Errorf("%w: %s", ErrEvidenceMissing, ref.Ref)
	}
	if err != nil {
		return fmt.Errorf("state: evidence: %w", err)
	}
	if rel, err := filepath.Rel(root, real); err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) || filepath.IsAbs(rel) {
		return fmt.Errorf("%w: %s resolves outside the repository", ErrUnsafePath, ref.Ref)
	}
	fi, err := os.Stat(real)
	if err != nil {
		return fmt.Errorf("state: evidence: %w", err)
	}
	if !fi.Mode().IsRegular() {
		return fmt.Errorf("%w: %s is not a regular file", ErrEvidenceUnverifiable, ref.Ref)
	}
	if ref.Digest == "" {
		return fmt.Errorf("%w: %s has no digest", ErrEvidenceUnverifiable, ref.Ref)
	}
	if fi.Size() > maxEvidenceBytes {
		return fmt.Errorf("%w: %s exceeds %d bytes", ErrEvidenceUnverifiable, ref.Ref, maxEvidenceBytes)
	}
	data, err := ReadRegular(real, maxEvidenceBytes)
	if err != nil {
		return fmt.Errorf("state: evidence: %w", err)
	}
	if contract.Digest(data) != ref.Digest {
		return fmt.Errorf("%w: %s", ErrEvidenceMismatch, ref.Ref)
	}
	return nil
}

// RecoveryReport summarizes Recover.
type RecoveryReport struct {
	// RemovedTemps counts orphaned temporary files from interrupted commits.
	RemovedTemps int `json:"removedTemps"`
	// Corrupt lists records whose latest revision fails verification. They
	// need operator attention; the store does not roll back to older
	// revisions on its own.
	Corrupt []string `json:"corrupt,omitempty"`
	// Incompatible lists jobs left untouched for another toolkit version.
	Incompatible []string `json:"incompatible,omitempty"`
	// Uncertain lists in-flight actions whose outcome must be reconciled
	// against the external system before any retry.
	Uncertain []contract.ActionID `json:"uncertain,omitempty"`
}

// Recover cleans up after interrupted processes and reports what needs
// reconciliation. It is safe to run concurrently with normal use: temporary
// files younger than Options.TempGrace are left alone, and committed
// revisions are never modified.
func (s *Store) Recover() (RecoveryReport, error) {
	var rep RecoveryReport
	tmpDir, err := s.dir(dirTmp)
	if err != nil {
		return rep, err
	}
	entries, err := os.ReadDir(tmpDir)
	if err != nil {
		return rep, fmt.Errorf("state: recover: %w", err)
	}
	cutoff := s.now().Add(-s.opts.TempGrace)
	for _, e := range entries {
		if !strings.HasSuffix(e.Name(), ".tmp") {
			continue
		}
		fi, err := e.Info()
		if err != nil || !fi.Mode().IsRegular() || fi.ModTime().After(cutoff) {
			continue
		}
		if s.removeTemp(e.Name()) == nil {
			rep.RemovedTemps++
		}
	}
	for _, d := range []string{dirJobs, dirActions, dirPending} {
		cells, err := os.ReadDir(filepath.Join(s.root, d))
		if err != nil {
			return rep, fmt.Errorf("state: recover: %w", err)
		}
		for _, c := range cells {
			name := c.Name()
			var cerr error
			switch d {
			case dirJobs:
				if ValidJobID(name) {
					_, cerr = s.GetJob(name)
					// Another version's job cannot be recovered here, but
					// it must not prevent recovery of this version's jobs.
					if errors.Is(cerr, contract.ErrUnsupportedVersion) {
						rep.Incompatible = append(rep.Incompatible, name)
						continue
					}
				}
			case dirActions:
				if id := contract.ActionID(name); id.Valid() {
					var a ActionEntry
					a, cerr = s.GetAction(id)
					if cerr == nil && a.Status == ActionInFlight {
						rep.Uncertain = append(rep.Uncertain, id)
					}
				}
			case dirPending:
				if f := contract.FeatureID(name); f.Valid() {
					_, cerr = s.latestPending(f, false)
				}
			}
			if cerr != nil && !errors.Is(cerr, ErrNotFound) {
				rep.Corrupt = append(rep.Corrupt, d+"/"+name)
			}
		}
	}
	return rep, nil
}
