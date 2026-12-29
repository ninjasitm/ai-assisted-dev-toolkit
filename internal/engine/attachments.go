package engine

// Required attachments are part of what the person is asked to approve: the
// recorded mockups of a subject and every local image its document embeds.

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"net/url"
	"path"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
)

const (
	maxAttachments  = 64
	mockupFilesKey  = "mockup_files"
	digestVersionV1 = "nitm-decision-v1"
)

// attachment identifies one required file. Its revision is its content, so an
// unrelated commit never changes it.
type attachment struct {
	ID       string `json:"id"`
	Path     string `json:"path"`
	Revision string `json:"revision"`
	SHA256   string `json:"sha256"`
}

// errAttachment reports a required file that is missing, unreadable, outside
// the repository or too many to bind.
var errAttachment = errors.New("required file missing")

func attachmentID(p string) string {
	sum := sha256.Sum256([]byte(p))
	return "att_" + hex.EncodeToString(sum[:8])
}

var (
	codeFence = regexp.MustCompile("(?ms)^[ \t]*(```|~~~).*?^[ \t]*(```|~~~)[ \t]*$")
	codeSpan  = regexp.MustCompile("`[^`\n]*`")
	// Alt text may nest one pair of brackets, a destination one of parentheses.
	mdImage    = regexp.MustCompile(`!\[(?:[^\[\]]|\[[^\[\]]*\])*\]\(\s*(<[^>\n]*>|(?:[^()\s]|\([^()\s]*\))+)`)
	refImage   = regexp.MustCompile(`!\[((?:[^\[\]]|\[[^\[\]]*\])*)\](\[([^\]]*)\])?`)
	refTarget  = regexp.MustCompile(`(?m)^[ \t]{0,3}(?:>[ \t]?)*[ \t]{0,3}\[([^\]]+)\]:[ \t]*(?:\r?\n[ \t>]*)?(<[^>\n]*>|\S+)`)
	htmlImage  = regexp.MustCompile(`(?i)<(?:img|source)\b[^>]*?\ssrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))`)
	hasScheme  = regexp.MustCompile(`^(?:[a-zA-Z][a-zA-Z0-9+.-]*:|//)`)
	whitespace = regexp.MustCompile(`\s+`)
)

// localImages lists the repository paths of the images doc embeds. Code is
// skipped, and remote and data URLs are not local files.
func localImages(docPath string, doc []byte) ([]string, error) {
	// In HTML, backticks are ordinary text and only tags embed images.
	isHTML := htmlFile.MatchString(docPath)
	text := string(doc)
	if !isHTML {
		text = codeSpan.ReplaceAllString(codeFence.ReplaceAllString(text, ""), "")
	}
	var targets []string
	for _, m := range mdImage.FindAllStringSubmatch(text, -1) {
		if isHTML {
			break
		}
		targets = append(targets, m[1])
	}
	label := func(s string) string { return strings.ToLower(whitespace.ReplaceAllString(strings.TrimSpace(s), " ")) }
	refs := map[string]string{}
	for _, m := range refTarget.FindAllStringSubmatch(text, -1) {
		refs[label(m[1])] = m[2]
	}
	// Full [x][ref], collapsed [ref][] and shortcut [ref] forms.
	for _, at := range refImage.FindAllStringSubmatchIndex(text, -1) {
		if isHTML || at[4] < 0 && strings.HasPrefix(text[at[1]:], "(") {
			continue
		}
		key := ""
		if at[6] >= 0 {
			key = text[at[6]:at[7]]
		}
		if key == "" {
			key = text[at[2]:at[3]]
		}
		if target, ok := refs[label(key)]; ok {
			targets = append(targets, target)
		}
	}
	for _, m := range htmlImage.FindAllStringSubmatch(text, -1) {
		target := m[1] + m[2] + m[3]
		if isHTML {
			target = html.UnescapeString(target)
		}
		targets = append(targets, target)
	}
	// A bad target is reported; the good ones are still listed.
	var out []string
	var bad error
	for _, target := range targets {
		target = strings.Trim(target, "<>")
		if target == "" || hasScheme.MatchString(target) {
			continue
		}
		target, _, _ = strings.Cut(target, "#")
		target, _, _ = strings.Cut(target, "?")
		decoded, err := url.PathUnescape(target)
		if err != nil {
			bad = fmt.Errorf("%w: %s", errAttachment, target)
			continue
		}
		p := path.Join(path.Dir(docPath), decoded)
		if strings.HasPrefix(decoded, "/") {
			p = strings.TrimPrefix(path.Clean(decoded), "/")
		}
		if !contract.ValidRepoPath(p) {
			bad = fmt.Errorf("%w: %s", errAttachment, target)
			continue
		}
		out = append(out, p)
	}
	return out, bad
}

func mockupFiles(doc map[string]json.RawMessage) (map[string][]string, error) {
	out := map[string][]string{}
	raw, ok := doc[mockupFilesKey]
	if !ok {
		return out, nil
	}
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, err
	}
	for key, list := range out {
		if (key != "spec" && key != "plan") || slices.ContainsFunc(list, func(p string) bool { return !contract.ValidRepoPath(p) }) {
			return nil, errors.New("mockup_files holds lists of repository paths under spec and plan")
		}
	}
	return out, nil
}

// manifest reads every required file of a Spec or Plan subject from root,
// sorted by artifact ID.
func manifest(read func(string) ([]byte, bool), documents map[string][]byte, mockups []string) ([]attachment, error) {
	var paths []string
	for docPath, doc := range documents {
		images, err := localImages(docPath, doc)
		if err != nil {
			return nil, err
		}
		paths = append(paths, images...)
	}
	// One level deep: what a mockup embeds is required too.
	for _, p := range mockups {
		if !documentFile.MatchString(p) {
			continue
		}
		// An unreadable mockup is reported below.
		if doc, ok := read(p); ok {
			images, err := localImages(p, doc)
			if err != nil {
				return nil, err
			}
			paths = append(paths, images...)
		}
	}
	paths = append(paths, mockups...)
	slices.Sort(paths)
	paths = slices.Compact(paths)
	if len(paths) > maxAttachments {
		return nil, fmt.Errorf("%w: more than %d required files", errAttachment, maxAttachments)
	}
	var out []attachment
	for _, p := range paths {
		data, ok := read(p)
		if !ok {
			return nil, fmt.Errorf("%w: %s", errAttachment, p)
		}
		sum := contract.Digest(data)
		out = append(out, attachment{ID: attachmentID(p), Path: p, Revision: sum, SHA256: sum})
	}
	slices.SortFunc(out, func(a, b attachment) int { return strings.Compare(a.ID, b.ID) })
	return out, nil
}

// contentDigest hashes a length-delimited encoding of everything the person is
// shown and can choose, so no two different subjects encode alike.
func contentDigest(source []byte, selection string, choices []choice, files []attachment) string {
	var b []byte
	add := func(s string) { b = append(append(strconv.AppendInt(b, int64(len(s)), 10), ':'), s...) }
	add(digestVersionV1)
	add(string(source))
	add(selection)
	add(strconv.Itoa(len(choices)))
	for _, c := range choices {
		add(c.ID)
		add(c.Label)
		add(c.Effect)
		add(strconv.FormatBool(c.FeedbackRequired))
	}
	add(strconv.Itoa(len(files)))
	for _, a := range files {
		add(a.ID)
		add(a.Revision)
		add(a.SHA256)
	}
	return contract.Digest(b)
}
