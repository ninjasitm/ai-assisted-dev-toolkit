// Package secrettext recognizes common credential shapes, not every secret.
package secrettext

import (
	"net/url"
	"regexp"
	"strings"
	"unicode/utf8"
)

const (
	value = `(?:<[^<>\r\n]*>|\$\{\{[^{}\r\n]*\}\}|[^\s"'<>]+)`
	key   = `\b[a-z0-9_]*(?:password|passwd|secret|token|api[_-]?key|secret_(?:access_)?key)\b["']?[ \t]*`
)

var shape = regexp.MustCompile(`(?i)\bgh[pousr]_[a-z0-9]{20,}|\bgithub_pat_[a-z0-9_]{20,}|\bgl(?:pat|dt|rt|cbt|ptt|agent|oas|soat|ft|imt)-[a-z0-9_.-]{16,}|\bAT(?:ATT|CTT|BB)[a-z0-9_=-]{16,}` +
	`|\b(?:sk-|sk_(?:live|test)_|hf_)[a-z0-9_-]{20,}|\bxox[abeprs]-[a-z0-9-]{10,}|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\bAIza[a-z0-9_-]{30,}|\bnpm_[a-z0-9]{30,}` +
	`|\beyJ[a-z0-9_-]{10,}\.eyJ[a-z0-9_-]{10,}|-----BEGIN [A-Z ]*PRIVATE KEY`)

var candidate = regexp.MustCompile(shape.String() +
	`|\bhttps?://[^\s/@"'<>]+@[^\s/@"'<>]+|\b[a-z][a-z0-9+.-]*://[^\s/:@"'<>]*:[^\s/@"'<>]+@[a-z0-9.-]+` +
	`|\bauthorization["']?[ \t]*:[ \t]*["']?(?:bearer|basic)[ \t]+[a-z0-9_.+/~=-]+` +
	`|` + key + `[:=][ \t]*["']?` + value)

var (
	assignment = regexp.MustCompile(`(?i)^` + key + `([:=])[ \t]*["']?`)
	reference  = regexp.MustCompile(`^(?:<[^<>]*>|\$\{\{[^{}]*\}\}|\$\{[a-zA-Z_][a-zA-Z0-9_]*\}|\$[A-Z_][A-Z0-9_]*|[a-zA-Z_]+(?:\.[a-zA-Z_]+)+|[a-zA-Z_][a-zA-Z0-9_]*\(\))$`)
	word       = regexp.MustCompile(`^\pL[\pL_-]*$`)
)

func documented(s string) bool {
	switch strings.ToUpper(s) {
	case "AKIAIOSFODNN7" + "EXAMPLE", "AKIAI44QH8DHB" + "EXAMPLE", "POSTGRES://USER:PASSWORD@LOCALHOST":
		return true
	}
	return false
}

func recognized(v string) bool {
	for _, token := range shape.FindAllString(v, -1) {
		if !documented(token) {
			return true
		}
	}
	return false
}

func example(s string) bool {
	if documented(s) {
		return true
	}
	if idx := assignment.FindStringSubmatchIndex(s); idx != nil {
		v := s[idx[1]:]
		if recognized(v) {
			return false
		}
		v = strings.TrimRight(strings.TrimLeft(v, "`"), "`.,;:")
		plain := strings.TrimRight(v, "!?")
		if documented(plain) || reference.MatchString(plain) {
			return true
		}
		v = strings.Trim(strings.TrimRight(v, ")]}.,;:"), "`([{")
		plain = strings.TrimRight(v, "!?")
		return len(v) < 8 || reference.MatchString(plain) || s[idx[2]] == ':' && word.MatchString(plain)
	}
	if _, rest, ok := strings.Cut(s, "://"); ok {
		userinfo, _, _ := strings.Cut(rest, "@")
		_, password, hasPassword := strings.Cut(userinfo, ":")
		if hasPassword {
			return reference.MatchString(password) && !recognized(password)
		}
		user, err := url.PathUnescape(userinfo)
		return err == nil && utf8.RuneCountInString(user) < 20 && !recognized(user)
	}
	return false
}

// MatchString reports a credential-shaped value, excluding documented examples.
func MatchString(s string) bool {
	for _, match := range candidate.FindAllString(s, -1) {
		if !example(match) {
			return true
		}
	}
	return false
}

// Diagnostic keeps useful context without printing a recognized credential.
func Diagnostic(s string) string {
	return candidate.ReplaceAllStringFunc(s, func(match string) string {
		if example(match) {
			return match
		}
		return "[credential hidden]"
	})
}
