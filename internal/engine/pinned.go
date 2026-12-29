package engine

// An in-place job builds in the main checkout. Once that checkout has left the
// job's branch to merge it, its files are another branch's: the job's documents
// and evidence are then the ones in the reviewed commit.

import (
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
)

// pin sets r to read the reviewed commit, at the stages that only check work
// already reviewed. A job that went back to earlier work reads its files.
// Whether the branch still points at that commit is atCommit's check.
func pin(j state.Job, r gitRepo) gitRepo {
	branch, reviewed := text(j.Factory, "branch"), text(j.Factory, "reviewedSha")
	late := j.State == "approve" || j.State == "awaiting-human" || j.State == "merged" || inPreview(j)
	if late && text(j.Factory, "worktree_path") == "" && branch != "" && objectName.MatchString(reviewed) {
		if current := r.branch(); r.gitFailure() == nil && current != branch {
			r.At = reviewed
		}
	}
	return r
}

// entry is the regular file rel in the pinned commit, as its object and size.
// Links and directories are not files, and nothing is followed.
func (r gitRepo) entry(rel string) (object string, size int64, ok bool) {
	out, err := r.git("--no-replace-objects", "--literal-pathspecs", "ls-tree", "--full-tree", "-l", r.At, "--", rel)
	meta, name, _ := strings.Cut(out, "\t")
	f := strings.Fields(meta)
	if err != nil || len(f) != 4 || f[1] != "blob" || (f[0] != "100644" && f[0] != "100755") || name == "" {
		return "", 0, false
	}
	size, err = strconv.ParseInt(f[3], 10, 64)
	return f[2], size, err == nil
}

// read is readArtifact on the job's files: the checkout's, or the pinned
// commit's.
func (r gitRepo) read(rel string) ([]byte, bool) {
	if r.At == "" {
		return readArtifact(r.Checkout, rel)
	}
	if !contract.ValidRepoPath(rel) {
		return nil, false
	}
	object, size, ok := r.entry(rel)
	if !ok || size > maxArtifactBytes {
		return nil, false
	}
	data, err := r.output("--no-replace-objects", "cat-file", "blob", object)
	return data, err == nil && int64(len(data)) == size
}

// absent reports that rel is certainly not there.
func (r gitRepo) absent(rel string) bool {
	if r.At == "" {
		_, err := os.Lstat(filepath.Join(r.Checkout, filepath.FromSlash(rel)))
		return os.IsNotExist(err)
	}
	out, err := r.git("--no-replace-objects", "--literal-pathspecs", "ls-tree", "--full-tree", r.At, "--", rel)
	return err == nil && out == ""
}
