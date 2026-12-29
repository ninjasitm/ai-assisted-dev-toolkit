package engine

// Where a job is pushed, and what is there now. The address is read from the
// configuration and pushed to as it is; anything that would lead a push somewhere
// else refuses.

import (
	"context"
	"errors"
	"net/url"
	"os"
	"os/exec"
	"regexp"
	"strings"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
)

var (
	// publishTimeout bounds each command that reaches the network.
	publishTimeout = 2 * time.Minute
	maxToolOutput  = 8 << 20
)

type destination struct {
	remote, address string
	shown           string // for people: host and path, never a user or password
	host, path      string // of the repository on a forge; "" for a local one
	forge           *forge // nil when it is not one of the known ones
}

// pushRemote is the remote Git pushes base to, and the one base comes from.
func (f *factoryRun) pushRemote(base string) (push, from string) {
	get := func(key string) string { v, _ := f.repo.git("config", "--get", key); return v }
	from = get("branch." + base + ".remote")
	if from == "" || from == "." {
		from = "origin"
	}
	for _, key := range []string{"branch." + base + ".pushRemote", "remote.pushDefault"} {
		if push = get(key); push != "" {
			return push, from
		}
	}
	return from, from
}

func (f *factoryRun) values(key string) []string {
	out, _ := f.repo.output("config", "-z", "--get-all", key)
	return strings.FieldsFunc(string(out), func(r rune) bool { return r == 0 })
}

// publishTo is the one place base's remote pushes to.
func (f *factoryRun) publishTo(base string) (_ destination, resultErr error) {
	defer func() {
		if err := f.repo.gitFailure(); err != nil {
			resultErr = err
		}
	}()
	push, from := f.pushRemote(base)
	for _, name := range []string{push, from} {
		if strings.ContainsAny(name, ":@") || secretText(name) {
			return destination{}, refuse("remote_credentials", "a Git remote setting contains an address or credential instead of a remote name; use `git config` to set branch.<base>.remote, branch.<base>.pushRemote or remote.pushDefault to a named remote, then try again")
		}
	}
	d := destination{remote: push}
	urls, pushes := f.values("remote."+push+".url"), f.values("remote."+push+".pushurl")
	if len(urls) == 0 && len(pushes) == 0 {
		return d, refuse("no_remote", "the project has no usable remote named "+plainLine(push)+"; add it with `git remote add`, then try again")
	}
	if len(pushes) > 1 || len(urls) != 1 {
		return d, refuse("remote_ambiguous", "the remote "+plainLine(push)+" has several addresses; leave one with `git remote set-url`, then try again")
	}
	fetch := urls[0]
	if d.address = fetch; len(pushes) == 1 {
		d.address = pushes[0]
	}
	if err := d.parse(); err != nil {
		return d, err
	}
	source := destination{address: fetch}
	if from != push {
		all := f.values("remote." + from + ".url")
		if len(all) != 1 {
			return d, refuse("remote_ambiguous", "the remote "+plainLine(from)+" of the base branch has no single address; leave one with `git remote set-url`, then try again")
		}
		source.address = all[0]
	}
	if source.address != d.address && (source.parse() != nil || !strings.EqualFold(source.shown, d.shown)) {
		return d, refuse("fork", "the project pushes to another repository than the base branch comes from, and publishing through a fork is not supported; open the request yourself")
	}
	if err := f.rewritten(d.address, fetch); err != nil {
		return d, err
	}
	return d, nil
}

// rewritten refuses settings that make Git use another address than the one here.
func (f *factoryRun) rewritten(addresses ...string) error {
	out, err := f.repo.output("config", "-z", "--get-regexp", `^(url\..*\.(insteadof|pushinsteadof)|remote\..*)$`)
	var exit *exec.ExitError
	if err != nil && !(errors.As(err, &exit) && exit.ExitCode() == 1) {
		return invalid("git_failed", "the project's Git settings cannot be read; check `git config --list`")
	}
	for _, entry := range strings.Split(string(out), "\x00") {
		key, value, _ := strings.Cut(entry, "\n")
		for _, a := range addresses {
			if strings.HasPrefix(key, "url.") && strings.HasPrefix(a, value) {
				return refuse("remote_rewritten", "a Git setting (insteadOf or pushInsteadOf) sends this remote to another address; remove it or put the real address in the remote, then try again")
			}
			if strings.HasPrefix(key, "remote."+a+".") {
				return refuse("remote_rewritten", "a Git remote is named like this address and would replace it; remove that remote's settings, then try again")
			}
		}
	}
	return nil
}

var (
	shortAddress = regexp.MustCompile(`^(?:([A-Za-z0-9._-]+)@)?([A-Za-z0-9.-]+):([^:].*)$`)
	forgePath    = regexp.MustCompile(`^[A-Za-z0-9_][A-Za-z0-9._-]*(?:/[A-Za-z0-9_.-]*[A-Za-z0-9_-][A-Za-z0-9_.-]*)+$`)
	// sshHosts are other names of a forge, for networks that block port 22.
	sshHosts = map[string]string{"ssh.github.com": "github.com", "altssh.gitlab.com": "gitlab.com", "altssh.bitbucket.org": "bitbucket.org"}
)

// parse sets what follows from the address.
func (d *destination) parse() error {
	unsupported := refuse("remote_unsupported", "the remote's address is not one this can publish to; use an https, ssh or local one")
	a, plainPort := d.address, true
	for _, r := range a {
		if r <= ' ' || r == 0x7f {
			return unsupported
		}
	}
	if a == "" || a[0] == '-' || strings.Contains(a, "::") {
		return unsupported
	}
	if secretText(a) {
		return errAddressSecret
	}
	switch m := shortAddress.FindStringSubmatch(a); {
	case strings.Contains(a, "://"):
		u, err := url.Parse(a)
		if err != nil {
			// The parser's error would repeat the address.
			return unsupported
		}
		if _, secret := u.User.Password(); secret {
			return errAddressSecret
		}
		if u.RawQuery != "" || u.Fragment != "" {
			return unsupported
		}
		switch u.Scheme {
		case "https", "http":
			plainPort = u.Port() == "" && u.Scheme == "https"
		case "ssh":
		case "file":
			d.shown = "the local repository of remote " + plainLine(d.remote)
			return nil
		default:
			return unsupported
		}
		d.host, d.path = strings.ToLower(u.Hostname()), strings.Trim(u.Path, "/")
	case m != nil && len(m[2]) > 1: // one letter is a drive
		d.host, d.path = strings.ToLower(m[2]), strings.Trim(m[3], "/")
	default:
		d.shown = "the local repository of remote " + plainLine(d.remote)
		return nil
	}
	if name := sshHosts[d.host]; name != "" {
		d.host = name
	}
	d.path = strings.TrimSuffix(d.path, ".git")
	d.shown = plainLine(d.host + "/" + d.path)
	if plainPort && forgePath.MatchString(d.path) {
		d.forge = forgeOf(d.host, d.path)
	}
	return nil
}

var errAddressSecret = refuse("remote_credentials", "the remote's address holds a credential; replace it with `git remote set-url` and let Git's credential helper keep the login, then try again")

// publicationTo is what consent for base at d names, without a job.
func (f *factoryRun) publicationTo(d destination, base string) publication {
	return publication{Repository: contract.Digest([]byte(f.repo.Common)), Store: contract.Digest([]byte(f.stateDir)),
		Destination: contract.Digest([]byte(d.address)), Base: base}
}

// limited keeps the first bytes of an output and fails when there are more.
type limited struct{ data []byte }

func (l *limited) Write(p []byte) (int, error) {
	if len(l.data)+len(p) > maxToolOutput {
		return 0, errors.New("too much output")
	}
	l.data = append(l.data, p...)
	return len(p), nil
}

// tool runs a forge command without a shell. Its error output is dropped: it can hold
// an address with a login, or a token in a debug mode.
func tool(ctx context.Context, dir string, env []string, input, name string, args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, publishTimeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, name, args...)
	var out limited
	cmd.Dir, cmd.Env, cmd.Stdout, cmd.Stdin, cmd.WaitDelay = dir, env, &out, strings.NewReader(input), gitPipeDelay
	err := cmd.Run()
	return string(out.data), err
}

// network runs git with the project's transport and login settings, and without
// its hooks. It never asks: there may be nobody to answer.
func (f *factoryRun) network(ctx context.Context, args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, publishTimeout)
	defer cancel()
	env := []string{"GIT_TERMINAL_PROMPT=0", "GIT_NO_REPLACE_OBJECTS=1", "LC_ALL=C"}
	for _, v := range os.Environ() {
		if !strings.HasPrefix(v, "GIT_") && !strings.HasPrefix(v, "LC_ALL=") {
			env = append(env, v)
		}
	}
	cmd := exec.CommandContext(ctx, "git", append([]string{"--git-dir=" + f.repo.GitDir, "-c", "core.fsmonitor=false",
		"-c", "core.hooksPath=" + os.DevNull}, args...)...)
	cmd.Dir, cmd.Env = f.repo.Common, env
	var out limited
	err := runGitOutput(ctx, cmd, &out)
	if fault := gitInterruption(ctx, err); fault != nil {
		return "", fault
	}
	return string(out.data), err
}

// remoteHeads is where base and branch are on the remote; "" for one that is not
// there.
func (f *factoryRun) remoteHeads(ctx context.Context, d destination, base, branch string) (baseSHA, branchSHA string, err error) {
	out, err := f.network(ctx, "ls-remote", "--heads", "--", d.address, "refs/heads/"+base, "refs/heads/"+branch)
	if err != nil {
		if errors.Is(err, ErrGitUnavailable) {
			return "", "", err
		}
		return "", "", waiting("remote_unreachable", "Git could not read "+d.shown+"; check your access with `git ls-remote "+plainLine(d.remote)+"`, then run this again")
	}
	for _, line := range strings.Split(out, "\n") {
		sha, name, _ := strings.Cut(strings.TrimSpace(line), "\t")
		if !objectName.MatchString(sha) {
			continue
		}
		switch name { // the pattern also matches longer names
		case "refs/heads/" + base:
			baseSHA = sha
		case "refs/heads/" + branch:
			branchSHA = sha
		}
	}
	return baseSHA, branchSHA, nil
}

// push puts exactly sha at branch on the remote: one branch, no tag, no hook, no
// setting of the project, and never by force.
func (f *factoryRun) push(ctx context.Context, d destination, sha, branch string) error {
	_, err := f.network(ctx, "-c", "push.pushOption=", "push", "--quiet", "--no-verify", "--no-force", "--no-follow-tags",
		"--no-signed", "--recurse-submodules=no", "--", d.address, sha+":refs/heads/"+branch)
	return err
}

// contains reports that commit sha has old in its history.
func (f *factoryRun) contains(_ context.Context, sha, old string) bool {
	_, err := f.repo.git("--no-replace-objects", "merge-base", "--is-ancestor", old, sha)
	return err == nil
}

// approvedBase is the commit of the base branch that the reviewed commit is built
// on, as far as this checkout knows the remote. An approval names it.
func (f *factoryRun) approvedBase(reviewed string) string {
	base := f.setting("DEFAULT_BRANCH")
	if !f.pushMode() || base == "" || !objectName.MatchString(reviewed) {
		return ""
	}
	remote, _ := f.pushRemote(base)
	for _, ref := range []string{"refs/remotes/" + remote + "/" + base, "refs/heads/" + base} {
		if tip, err := f.repo.rev(ref); err == nil {
			if at, err := f.repo.git("merge-base", tip, reviewed); err == nil && objectName.MatchString(at) {
				return at
			}
			return ""
		}
	}
	return ""
}
