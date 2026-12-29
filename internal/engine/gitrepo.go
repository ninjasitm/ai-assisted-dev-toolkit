package engine

import (
	"context"
	"errors"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
)

// gitRepo locates a checkout from its pointer files, so no repository
// configuration can change which repository it is.
type gitRepo struct {
	Checkout string // top of the given checkout
	GitDir   string // its private Git directory
	Common   string // canonical Git common directory, shared by all worktrees
	Main     string // main checkout; Checkout when there is none to derive
	At       string // when set, the job's files are read from this commit
	check    *gitCheck
}

var errNoRepository = errors.New("not a Git checkout")

// ErrGitUnavailable means no answer was received from the Git process.
var ErrGitUnavailable = waiting("git_unavailable", "Git didn't answer in time or could not start; try again.")

// A Factory operation shares this through its checkouts so a boolean file
// reader cannot turn an unavailable Git process into a definitive answer.
type gitCheck struct {
	ctx     context.Context
	timeout time.Duration
	failed  bool
}

func (r gitRepo) gitFailure() error {
	if r.check != nil && r.check.failed {
		return ErrGitUnavailable
	}
	return nil
}

func (f *factoryRun) useGit(ctx context.Context, timeout time.Duration) {
	f.repo.check = &gitCheck{ctx: ctx, timeout: timeout}
}

// gitPath reads a one-line Git pointer file, resolving it against base.
func gitPath(file, prefix, base string) (string, error) {
	data, err := state.ReadRegular(file, maxPointerBytes)
	if err != nil {
		return "", err
	}
	p, ok := strings.CutPrefix(strings.TrimRight(string(data), "\r\n"), prefix)
	if !ok || p == "" {
		return "", errNoRepository
	}
	if !filepath.IsAbs(p) {
		p = filepath.Join(base, p)
	}
	return filepath.EvalSymlinks(p)
}

func findRepo(start string) (gitRepo, error) {
	dir, err := filepath.EvalSymlinks(start)
	if err != nil {
		return gitRepo{}, err
	}
	start = dir
	var info fs.FileInfo
	for {
		info, err = os.Lstat(filepath.Join(dir, ".git"))
		if err == nil {
			break
		}
		if !errors.Is(err, fs.ErrNotExist) || filepath.Dir(dir) == dir {
			return gitRepo{}, errNoRepository
		}
		dir = filepath.Dir(dir)
	}
	r := gitRepo{Checkout: dir, GitDir: filepath.Join(dir, ".git"), Main: dir}
	switch {
	case info.Mode().IsRegular():
		if r.GitDir, err = gitPath(r.GitDir, "gitdir: ", dir); err != nil {
			return gitRepo{}, errNoRepository
		}
	case !info.IsDir():
		return gitRepo{}, errNoRepository
	}
	r.Common = r.GitDir
	common, err := gitPath(filepath.Join(r.GitDir, "commondir"), "", r.GitDir)
	switch {
	case err == nil:
		// A linked worktree must be registered in the directory it names.
		back, err := gitPath(filepath.Join(r.GitDir, "gitdir"), "", r.GitDir)
		own, ownErr := filepath.EvalSymlinks(filepath.Join(dir, ".git"))
		if err != nil || ownErr != nil || back != own {
			return gitRepo{}, errNoRepository
		}
		r.Common = common
	case !errors.Is(err, fs.ErrNotExist):
		return gitRepo{}, errNoRepository
	}
	if _, err := os.Stat(filepath.Join(r.Common, "HEAD")); err != nil {
		return gitRepo{}, errNoRepository
	}
	if filepath.Base(r.Common) == ".git" {
		r.Main = filepath.Dir(r.Common)
	}
	if err := checkPractice(start, r); err != nil {
		return gitRepo{}, err
	}
	return r, nil
}

var objectName = regexp.MustCompile(`^(?:[0-9a-f]{40}|[0-9a-f]{64})$`)

// gitTimeout stops git; gitPipeDelay then stops waiting for anything it
// started that still holds the output open.
const (
	gitTimeout        = 500 * time.Millisecond
	commandGitTimeout = 10 * time.Second
	gitPipeDelay      = 100 * time.Millisecond
	maxPointerBytes   = 4096 // a path and a prefix
)

// git runs one read-only reference command against r's Git directory, without
// the caller's GIT_ variables. It reads every reference storage Git does.
func (r gitRepo) git(args ...string) (string, error) {
	out, err := r.output(args...)
	return strings.TrimSpace(string(out)), err
}

// output is git with its bytes as they are.
func (r gitRepo) output(args ...string) ([]byte, error) {
	parent, timeout := context.Background(), gitTimeout
	if r.check != nil {
		if err := r.gitFailure(); err != nil {
			return nil, err
		}
		parent, timeout = r.check.ctx, r.check.timeout
	}
	ctx, cancel := context.WithTimeout(parent, timeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, "git", append([]string{"--git-dir=" + r.GitDir, "-c", "core.fsmonitor=false"}, args...)...)
	cmd.Dir, cmd.WaitDelay = r.Common, gitPipeDelay
	for _, v := range os.Environ() {
		if !strings.HasPrefix(v, "GIT_") {
			cmd.Env = append(cmd.Env, v)
		}
	}
	out, err := cmd.Output()
	if gitInterrupted(ctx, err) {
		if r.check != nil {
			r.check.failed = true
		}
		return nil, ErrGitUnavailable
	}
	return out, err
}

func gitInterrupted(ctx context.Context, err error) bool {
	if err == nil {
		return false
	}
	var exit *exec.ExitError
	return ctx.Err() != nil || !errors.As(err, &exit) ||
		exit.ExitCode() < 0 || exit.ExitCode() == 126 || exit.ExitCode() == 127
}

// rev returns the commit a full reference name or HEAD points at.
func (r gitRepo) rev(ref string) (string, error) {
	value, err := r.git("rev-parse", "--verify", "-q", "--end-of-options", ref+"^{commit}")
	if errors.Is(err, ErrGitUnavailable) {
		return "", err
	}
	if err != nil || !objectName.MatchString(value) {
		return "", errors.New("commit cannot be read")
	}
	return value, nil
}

// head returns the commit checked out in r.
func (r gitRepo) head() (string, error) { return r.rev("HEAD") }

// branch is the checked-out branch; check gitFailure before treating "" as detached.
func (r gitRepo) branch() string {
	name, err := r.git("symbolic-ref", "-q", "--short", "HEAD")
	if err != nil {
		return ""
	}
	return name
}
