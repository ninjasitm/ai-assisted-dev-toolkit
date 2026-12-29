package factoryui

// What ties a removal to the dialog that showed it: opening the dialog gets a
// one-time digest for exactly those items in the project being served, and the
// removal has to send it back within a few minutes. The click itself can only be
// checked by the page, as with approvals.

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"net/http"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/engine"
)

// confirmFor is how long a confirmation lasts. A test build shortens it.
var confirmFor = "5m"

// maxConfirms bounds what is remembered; past it, all are forgotten.
const maxConfirms = 32

var (
	errOtherProject = apiError{409, "other_project", "This list is from another project. Nothing was removed."}
	errExpired      = apiError{409, "expired", "This confirmation can’t be used. Nothing was removed."}
)

type confirmation struct {
	items, token string // what it is for, and the session it was given to
	until        time.Time
}

type confirmations struct {
	mu     sync.Mutex
	issued map[string]confirmation
}

// projectID names the checkout being served without telling where it is.
func projectID(root string) string {
	if real, err := filepath.EvalSymlinks(root); err == nil {
		root = real
	}
	sum := sha256.Sum256([]byte(root))
	return hex.EncodeToString(sum[:])
}

// items is the same for the same parts in any order.
func items(topics []engine.SetupTopicRef) string {
	list := make([]string, len(topics))
	for i, t := range topics {
		list[i] = t.ID + " " + t.Digest
	}
	slices.Sort(list)
	return strings.Join(list, "\n")
}

func (s *server) session() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.token
}

// evalsRemovePreview hands out the confirmation for what a dialog shows. It
// reads nothing of the files: the parent plans again before removing.
func (s *server) evalsRemovePreview(w http.ResponseWriter, data []byte) {
	project, _, topics, ok := removalRequest(data, false)
	if !ok {
		fail(w, errInvalid)
		return
	}
	root, err := engine.CheckoutRoot(s.root)
	life, lifeErr := time.ParseDuration(confirmFor)
	b := make([]byte, 32)
	if _, randErr := rand.Read(b); err != nil || lifeErr != nil || randErr != nil {
		fail(w, errUnavailable)
		return
	}
	if project != projectID(root) {
		fail(w, errOtherProject)
		return
	}
	digest, token := hex.EncodeToString(b), s.session()
	s.confirms.mu.Lock()
	if s.confirms.issued == nil || len(s.confirms.issued) >= maxConfirms {
		s.confirms.issued = map[string]confirmation{}
	}
	s.confirms.issued[digest] = confirmation{items(topics), token, s.now().Add(life)}
	s.confirms.mu.Unlock()
	s.sendView(w, map[string]string{"digest": digest})
}

// spend says whether digest was handed out for exactly these topics and still
// holds. Asking uses it up.
func (s *server) spend(digest string, topics []engine.SetupTopicRef) bool {
	token := s.session()
	s.confirms.mu.Lock()
	defer s.confirms.mu.Unlock()
	found, ok := s.confirms.issued[digest]
	delete(s.confirms.issued, digest)
	return ok && found.token == token && found.items == items(topics) && s.now().Before(found.until)
}
