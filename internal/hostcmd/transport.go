// Transport: the command, its pin and its identity come only from a strict
// host.json in the protected runner's user configuration directory, outside the
// project root. Nothing here accepts a project-supplied command, credential,
// host identity or proof. Same-user processes can still modify files between
// checks; the runner account itself is part of the trusted boundary.

package hostcmd

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/authority"
)

// Protocol is the only supported command protocol version.
const Protocol = "nitm-hostcmd/1"

// ProtectionModel is the only supported protection model.
const ProtectionModel = "operator-provisioned-runner"

var (
	ErrRefused     = errors.New("hostcmd: refused")
	ErrUnsupported = errors.New("hostcmd: unsupported platform or protection model")
	ErrUnavailable = errors.New("hostcmd: host command unavailable")
	ErrProtocol    = errors.New("hostcmd: malformed host reply")
	ErrConflict    = errors.New("hostcmd: conflict")
	ErrNotFound    = errors.New("hostcmd: not found")
)

const (
	maxConfig   = 64 << 10
	maxCommand  = 64 << 20
	maxRequest  = 1 << 20
	maxResponse = 1 << 20
	maxTimeout  = 600
)

// ops is the fixed operation set. No other operation is ever sent.
var ops = map[string]bool{
	"hello": true, "facts": true, "current": true, "observe": true,
	"apply": true, "discover": true, "parent.get": true, "parent.cas": true,
}

type hostConfig struct {
	Version        int           `json:"version"`
	Protection     string        `json:"protection"`
	Repository     string        `json:"repository"`
	WorkflowRefs   []string      `json:"workflowRefs"`
	Environments   []string      `json:"environments"`
	Command        commandConfig `json:"command"`
	TimeoutSeconds int           `json:"timeoutSeconds"`
}

type commandConfig struct {
	Path   string `json:"path"`
	SHA256 string `json:"sha256"`
}

type runFunc func(ctx context.Context, path, dir string, env []string, stdin []byte) ([]byte, error)

// Client is a verified connection to the protected host command. Repository,
// WorkflowRefs and Environments are the operator-provisioned identity, which
// the command confirmed at Open. A Client serializes its calls.
type Client struct {
	Repository   string
	WorkflowRefs []string
	Environments []string

	mu         sync.Mutex
	configPath string
	configRaw  []byte
	original   string
	pin        [32]byte
	privateDir string
	copyPath   string
	timeout    time.Duration
	env        []string
	run        runFunc
	closed     bool
}

// Open loads host.json and verifies the pinned command bytes, then makes a
// private verified copy. It never invokes the command; the hello handshake and
// identity checks belong to the caller (CI.RunIdentity). projectRoot must be an
// existing absolute directory. stateRoot must be the pre-provisioned private
// directory <UserConfigDir>/nitm/protected-state. The roots must not overlap,
// and host.json and the command must lie outside the project. Any failure
// refuses without exposing paths or file contents.
func Open(projectRoot, stateRoot string) (*Client, error) {
	return openWith(projectRoot, stateRoot, runCommand)
}

func openWith(projectRoot, stateRoot string, run runFunc) (*Client, error) {
	if !supported {
		return nil, ErrUnsupported
	}
	if run == nil || !filepath.IsAbs(projectRoot) || !filepath.IsAbs(stateRoot) {
		return nil, ErrRefused
	}
	project, err := filepath.EvalSymlinks(projectRoot)
	if err != nil {
		return nil, ErrRefused
	}
	if st, err := os.Stat(project); err != nil || !st.IsDir() {
		return nil, ErrRefused
	}
	configDir, err := os.UserConfigDir()
	if err != nil || !filepath.IsAbs(configDir) || filepath.Clean(configDir) != configDir {
		return nil, ErrRefused
	}
	dir := filepath.Join(configDir, "nitm")
	path := filepath.Join(dir, "host.json")
	state := filepath.Join(dir, "protected-state")
	// The state root is compared literally: checkPrivateDir refuses symlinks.
	if stateRoot != state || !outside(project, []string{dir, state}) ||
		!outside(filepath.Clean(projectRoot), []string{dir, state}) {
		return nil, ErrRefused
	}
	if checkPrivateDir(dir) != nil || checkPrivateDir(state) != nil {
		return nil, ErrRefused
	}
	if authority.ValidatePolicy(project, state) != nil {
		return nil, ErrRefused
	}
	raw, err := readProtected(path, maxConfig, true)
	if err != nil {
		return nil, ErrRefused
	}
	cfg, err := parseConfig(raw)
	if err != nil {
		return nil, err
	}
	if !outside(cfg.Command.Path, []string{project, filepath.Clean(projectRoot), dir}) {
		return nil, ErrRefused
	}
	var pin [32]byte
	if _, err := hex.Decode(pin[:], []byte(cfg.Command.SHA256)); err != nil {
		return nil, ErrRefused
	}
	body, err := readProtected(cfg.Command.Path, maxCommand, false)
	if err != nil || sha256.Sum256(body) != pin {
		return nil, ErrRefused
	}
	home, err := os.UserHomeDir()
	if err != nil || !filepath.IsAbs(home) || strings.ContainsAny(home, "\x00\n") {
		return nil, ErrRefused
	}
	privateDir, copyPath, err := privateCopy(dir, body)
	if err != nil {
		return nil, ErrRefused
	}
	c := &Client{
		Repository:   cfg.Repository,
		WorkflowRefs: append([]string(nil), cfg.WorkflowRefs...),
		Environments: append([]string(nil), cfg.Environments...),
		configPath:   path,
		configRaw:    raw,
		original:     cfg.Command.Path,
		pin:          pin,
		privateDir:   privateDir,
		copyPath:     copyPath,
		timeout:      time.Duration(cfg.TimeoutSeconds) * time.Second,
		env:          []string{"PATH=/usr/bin:/bin", "LC_ALL=C", "HOME=" + home, "NITM_HOSTCMD_PROTOCOL=" + Protocol},
		run:          run,
	}
	if c.verify() != nil {
		c.Close()
		return nil, ErrRefused
	}
	return c, nil
}

func parseConfig(raw []byte) (hostConfig, error) {
	var cfg hostConfig
	if !uniqueJSON(raw) || !configKeys(raw) {
		return cfg, ErrRefused
	}
	if decodeStrict(raw, &cfg) != nil || cfg.Version != 1 {
		return cfg, ErrRefused
	}
	if cfg.Protection != ProtectionModel {
		return cfg, ErrUnsupported
	}
	if !token(cfg.Repository) || len(cfg.WorkflowRefs) == 0 || cfg.Environments == nil ||
		!tokens(cfg.WorkflowRefs) || !tokens(cfg.Environments) ||
		cfg.TimeoutSeconds < 1 || cfg.TimeoutSeconds > maxTimeout ||
		!filepath.IsAbs(cfg.Command.Path) || filepath.Clean(cfg.Command.Path) != cfg.Command.Path ||
		len(cfg.Command.SHA256) != 64 || strings.ToLower(cfg.Command.SHA256) != cfg.Command.SHA256 {
		return cfg, ErrRefused
	}
	return cfg, nil
}

// configKeys requires every key, exact spelling and no nulls.
func configKeys(raw []byte) bool {
	var top map[string]json.RawMessage
	if json.Unmarshal(raw, &top) != nil {
		return false
	}
	want := []string{"version", "protection", "repository", "workflowRefs", "environments", "command", "timeoutSeconds"}
	if !exactKeys(top, want) {
		return false
	}
	var cmd map[string]json.RawMessage
	return json.Unmarshal(top["command"], &cmd) == nil && exactKeys(cmd, []string{"path", "sha256"})
}

func exactKeys(m map[string]json.RawMessage, want []string) bool {
	if m == nil || len(m) != len(want) {
		return false
	}
	for _, k := range want {
		v, ok := m[k]
		if !ok || bytes.Equal(bytes.TrimSpace(v), []byte("null")) {
			return false
		}
	}
	return true
}

func token(s string) bool {
	if s == "" || len(s) > 512 {
		return false
	}
	for _, r := range s {
		if r <= ' ' || r == 0x7f {
			return false
		}
	}
	return true
}

func tokens(list []string) bool {
	seen := map[string]bool{}
	for _, s := range list {
		if !token(s) || seen[s] {
			return false
		}
		seen[s] = true
	}
	return true
}

// outside reports whether path is neither inside nor equal to any root, and
// does not contain one.
func outside(path string, roots []string) bool {
	for _, root := range roots {
		for _, pair := range [][2]string{{root, path}, {path, root}} {
			rel, err := filepath.Rel(pair[0], pair[1])
			if err != nil {
				return false
			}
			if rel == "." || (rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))) {
				return false
			}
		}
	}
	return true
}

// verify rechecks host.json bytes, the original command's pin and the private
// copy immediately before each invocation.
func (c *Client) verify() error {
	raw, err := readProtected(c.configPath, maxConfig, true)
	if err != nil || !bytes.Equal(raw, c.configRaw) {
		return ErrRefused
	}
	body, err := readProtected(c.original, maxCommand, false)
	if err != nil || sha256.Sum256(body) != c.pin {
		return ErrRefused
	}
	body, err = readProtected(c.copyPath, maxCommand, true)
	if err != nil || sha256.Sum256(body) != c.pin {
		return ErrRefused
	}
	return nil
}

type requestEnvelope struct {
	Protocol   string          `json:"protocol"`
	ID         string          `json:"id"`
	Op         string          `json:"op"`
	Repository string          `json:"repository"`
	Request    json.RawMessage `json:"request"`
}

// Call sends one fixed operation. request must marshal to a JSON object and
// response must be a non-nil pointer; the reply's payload is decoded strictly
// (unknown or duplicate fields are refused). Errors are sanitized sentinels.
func (c *Client) Call(ctx context.Context, op string, request, response any) error {
	if c == nil || ctx == nil || !ops[op] {
		return ErrRefused
	}
	if rv := reflect.ValueOf(response); !rv.IsValid() || rv.Kind() != reflect.Pointer || rv.IsNil() {
		return ErrRefused
	}
	payload, err := json.Marshal(request)
	if err != nil || len(payload) == 0 || payload[0] != '{' {
		return ErrRefused
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed || ctx.Err() != nil {
		return ErrRefused
	}
	id, err := newID()
	if err != nil {
		return ErrRefused
	}
	stdin, err := json.Marshal(requestEnvelope{Protocol: Protocol, ID: id, Op: op, Repository: c.Repository, Request: payload})
	if err != nil || len(stdin) > maxRequest {
		return ErrRefused
	}
	if c.verify() != nil {
		return ErrRefused
	}
	ctx, cancel := context.WithTimeout(ctx, c.timeout)
	defer cancel()
	out, err := c.run(ctx, c.copyPath, c.privateDir, append([]string(nil), c.env...), stdin)
	if err != nil || ctx.Err() != nil {
		return ErrUnavailable
	}
	return decodeReply(out, id, op, response)
}

// Close removes the private copy. It is safe to call more than once.
func (c *Client) Close() error {
	if c == nil {
		return nil
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	c.closed = true
	if c.privateDir == "" {
		return nil
	}
	err := os.RemoveAll(c.privateDir)
	c.privateDir = ""
	return err
}

func newID() (string, error) {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", err
	}
	return hex.EncodeToString(b[:]), nil
}

// decodeReply validates the strict, correlated reply envelope.
func decodeReply(out []byte, id, op string, response any) error {
	if len(out) == 0 || len(out) > maxResponse || !uniqueJSON(out) {
		return ErrProtocol
	}
	var top map[string]json.RawMessage
	if json.Unmarshal(out, &top) != nil || top == nil {
		return ErrProtocol
	}
	var okFlag bool
	if json.Unmarshal(top["ok"], &okFlag) != nil {
		return ErrProtocol
	}
	body := "response"
	if !okFlag {
		body = "error"
	}
	if !exactKeys(top, []string{"protocol", "id", "op", "ok", body}) {
		return ErrProtocol
	}
	var protocol, gotID, gotOp string
	if json.Unmarshal(top["protocol"], &protocol) != nil || json.Unmarshal(top["id"], &gotID) != nil ||
		json.Unmarshal(top["op"], &gotOp) != nil || protocol != Protocol || gotID != id || gotOp != op {
		return ErrProtocol
	}
	raw := bytes.TrimSpace(top[body])
	if len(raw) == 0 || raw[0] != '{' {
		return ErrProtocol
	}
	if !okFlag {
		var e map[string]json.RawMessage
		var code string
		if json.Unmarshal(raw, &e) != nil || !exactKeys(e, []string{"code"}) || json.Unmarshal(e["code"], &code) != nil {
			return ErrProtocol
		}
		switch code {
		case "refused":
			return ErrRefused
		case "conflict":
			return ErrConflict
		case "not_found":
			return ErrNotFound
		case "unavailable":
			return ErrUnavailable
		}
		return ErrProtocol
	}
	if !checkShape(raw, reflect.TypeOf(response).Elem()) || decodeStrict(raw, response) != nil {
		return ErrProtocol
	}
	return nil
}

func decodeStrict(raw []byte, v any) error {
	d := json.NewDecoder(bytes.NewReader(raw))
	d.DisallowUnknownFields()
	if err := d.Decode(v); err != nil {
		return err
	}
	if d.Decode(new(any)) != io.EOF {
		return ErrProtocol
	}
	return nil
}

// uniqueJSON accepts exactly one JSON value without duplicate object keys.
func uniqueJSON(data []byte) bool {
	d := json.NewDecoder(bytes.NewReader(data))
	d.UseNumber()
	var value func(depth int) bool
	value = func(depth int) bool {
		if depth > 64 {
			return false
		}
		t, err := d.Token()
		if err != nil {
			return false
		}
		delim, ok := t.(json.Delim)
		if !ok {
			return true
		}
		switch delim {
		case '{':
			seen := map[string]bool{}
			for d.More() {
				key, err := d.Token()
				if err != nil {
					return false
				}
				k, ok := key.(string)
				if !ok || seen[k] {
					return false
				}
				seen[k] = true
				if !value(depth + 1) {
					return false
				}
			}
			end, err := d.Token()
			return err == nil && end == json.Delim('}')
		case '[':
			for d.More() {
				if !value(depth + 1) {
					return false
				}
			}
			end, err := d.Token()
			return err == nil && end == json.Delim(']')
		}
		return false
	}
	if !value(0) {
		return false
	}
	_, err := d.Token()
	return err == io.EOF
}
