package engine

import (
	"context"
	"errors"
	"strings"
)

type deployGuide map[string]map[string]string

func parseDeployGuide(text string) deployGuide {
	g := deployGuide{}
	var section map[string]string
	for _, line := range strings.Split(strings.ReplaceAll(text, "\r\n", "\n"), "\n") {
		if name, ok := strings.CutPrefix(line, "## "); ok {
			name = strings.ToLower(name)
			if _, duplicate := g[name]; duplicate || strings.TrimSpace(name) != name || name == "" {
				g[name], section = nil, nil
			} else {
				section = map[string]string{}
				g[name] = section
			}
		} else if key, ok := strings.CutPrefix(line, "- **"); ok && section != nil {
			if key, value, ok := strings.Cut(key, ":** "); ok {
				if _, duplicate := section[key]; duplicate || strings.HasPrefix(value, "not known yet") {
					value = ""
				}
				if key != "In autonomous runs" && key != "Pull requests in autonomous runs" {
					value = strings.TrimSpace(value)
				}
				section[key] = value
			}
		}
	}
	return g
}

func (f *factoryRun) deployBase(ctx context.Context) (string, error) {
	sha, _, err := f.deploySource(ctx, false)
	return sha, err
}

func (f *factoryRun) deploySource(ctx context.Context, starting bool) (string, destination, error) {
	base, mode, _ := f.destination()
	var to destination
	if starting || mode == "push-mr" {
		var err error
		to, err = f.publishTo(base)
		if err != nil {
			var failure *factoryError
			if !errors.As(err, &failure) || failure.code != "no_remote" {
				return "", to, err
			}
		}
	}
	if mode != "push-mr" || to.address == "" {
		sha, err := f.repo.rev("refs/heads/" + base)
		return sha, to, err
	}
	sha, _, err := f.remoteHeads(ctx, to, base, base)
	if err != nil {
		return "", to, err
	}
	if sha == "" {
		return "", to, waiting("base_unknown", "the remote did not show the default branch")
	}
	if _, err = f.repo.rev(sha); err != nil {
		if errors.Is(err, ErrGitUnavailable) {
			return "", to, err
		}
		_, err = f.network(ctx, "fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "--", to.address, sha)
	}
	return sha, to, err
}

func (f *factoryRun) guideAt(sha string) deployGuide {
	if !objectName.MatchString(sha) {
		return nil
	}
	r := f.repo
	r.At = sha
	text, _ := r.read("DEPLOY.md")
	return parseDeployGuide(string(text))
}

var deployGuideFields = []string{"Deploys", "Starts when", "First", "Checks before", "Proof"}

func (g deployGuide) missing(environment string) (out []string) {
	for _, key := range deployGuideFields {
		if g[environment][key] == "" {
			out = append(out, key)
		}
	}
	return out
}

func (g deployGuide) runDirective(environment string) string {
	name := "In autonomous runs"
	if environment == "merge" {
		environment, name = "merging", "Pull requests in autonomous runs"
	}
	value, present := g[environment][name]
	if present && value == "" {
		return "invalid"
	}
	return value
}

func validRunDirective(mode string) bool { return mode == "" || mode == "yes" || mode == "ask" }
