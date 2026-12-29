package engine

import (
	"bytes"
	"context"
	"errors"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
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
	failed  error
}

func (r gitRepo) gitFailure() error {
	if r.check != nil {
		return r.check.failed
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
	gitPipeDelay      = 2 * time.Second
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
	cmd.Dir = r.Common
	for _, v := range os.Environ() {
		if !strings.HasPrefix(v, "GIT_") {
			cmd.Env = append(cmd.Env, v)
		}
	}
	var out bytes.Buffer
	err := runGitOutput(ctx, cmd, &out)
	if fault := gitInterruption(ctx, err); fault != nil {
		if r.check != nil {
			r.check.failed = fault
		}
		return nil, fault
	}
	return out.Bytes(), err
}

// Own the pipe so EOF can have both a grace period after Git exits and a hard
// caller deadline. Cmd.WaitDelay alone can outlive the context after exit.
func runGitOutput(ctx context.Context, cmd *exec.Cmd, out io.Writer) error {
	read, write, err := os.Pipe()
	if err != nil {
		return err
	}
	defer read.Close()
	cmd.Stdout = write
	err = cmd.Start()
	_ = write.Close()
	if err != nil {
		return err
	}
	copied := make(chan error, 1)
	go func() {
		_, err := io.Copy(out, read)
		_ = read.Close()
		copied <- err
	}()
	waitErr := cmd.Wait()
	timer := time.NewTimer(gitPipeDelay)
	defer timer.Stop()
	select {
	case err := <-copied:
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if err != nil {
			return err
		}
		// Some callers accept ordinary exit codes, but only with complete output.
		return waitErr
	case <-ctx.Done():
		err = ctx.Err()
	case <-timer.C:
		err = exec.ErrWaitDelay
	}
	_ = read.Close()
	<-copied
	return err
}

type gitFailureReason struct{ error }

func (e gitFailureReason) Is(target error) bool { return target == ErrGitUnavailable }
func (e gitFailureReason) Unwrap() error        { return e.error }

// Keep only a fixed reason: process errors can carry paths, arguments or stderr.
func gitInterruption(ctx context.Context, err error) error {
	if err == nil {
		return nil
	}
	var exit *exec.ExitError
	var reason string
	switch {
	case ctx.Err() == context.DeadlineExceeded:
		reason = "deadline exceeded"
	case ctx.Err() == context.Canceled:
		reason = "cancelled"
	case errors.Is(err, exec.ErrWaitDelay):
		reason = "output pipe stayed open"
	case errors.Is(err, exec.ErrNotFound):
		reason = "Git executable not found"
	case errors.Is(err, syscall.EAGAIN):
		reason = "resources temporarily unavailable (EAGAIN)"
	case errors.Is(err, syscall.ETXTBSY):
		reason = "executable busy (ETXTBSY)"
	case errors.Is(err, syscall.EMFILE), errors.Is(err, syscall.ENFILE):
		reason = "too many open files"
	case !errors.As(err, &exit):
		reason = "could not start or communicate with Git"
	case exit.ExitCode() < 0:
		reason = "terminated by a signal"
	case exit.ExitCode() == 126:
		reason = "launcher could not execute Git (exit 126)"
	case exit.ExitCode() == 127:
		reason = "launcher could not find Git (exit 127)"
	default:
		return nil
	}
	return gitFailureReason{waiting("git_unavailable", ErrGitUnavailable.Error()+" Reason: "+reason+".")}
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
