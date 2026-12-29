package factoryui

// One pairing code and one token exist at a time. Renewing revokes both.

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"net/http"
	"time"
)

const (
	codeLife      = 5 * time.Minute
	maxFailures   = 10
	failureWindow = time.Minute
	maxPairBytes  = 256
	tokenHeader   = "X-Factory-Token"
)

func newSecret() (string, error) {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(b), nil
}

// same compares in constant time, whatever the lengths.
func same(a, b string) bool {
	x, y := sha256.Sum256([]byte(a)), sha256.Sum256([]byte(b))
	return subtle.ConstantTimeCompare(x[:], y[:]) == 1
}

// renew returns a new pairing code, or in launcher mode a new token, and
// revokes every earlier code and token.
func (s *server) renew() (string, error) {
	secret, err := newSecret()
	s.mu.Lock()
	defer s.mu.Unlock()
	s.code, s.token, s.failures = "", "", nil
	if err != nil {
		return "", err
	}
	if s.launcher {
		s.token = secret
	} else {
		s.code, s.expires = secret, s.now().Add(codeLife)
	}
	return secret, nil
}

func (s *server) authorized(r *http.Request) bool {
	sent := r.Header.Values(tokenHeader)
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(sent) == 1 && s.token != "" && same(sent[0], s.token)
}

// pair exchanges the code for a token, atomically and once.
func (s *server) pair(w http.ResponseWriter, data []byte) {
	body, ok := object(data, "code")
	code, isText := body["code"].(string)
	if !ok || !isText {
		fail(w, errInvalid)
		return
	}
	token, problem := s.exchange(code)
	if problem != nil {
		fail(w, *problem)
		return
	}
	send(w, 200, map[string]string{"token": token})
}

func (s *server) exchange(code string) (string, *apiError) {
	token, err := newSecret()
	if err != nil {
		return "", &errInternal
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now()
	for len(s.failures) > 0 && now.Sub(s.failures[0]) >= failureWindow {
		s.failures = s.failures[1:]
	}
	if len(s.failures) >= maxFailures {
		return "", &errSlowDown
	}
	if s.code == "" || !now.Before(s.expires) || !same(code, s.code) {
		s.failures = append(s.failures, now)
		return "", &errPair
	}
	s.code, s.token = "", token
	return token, nil
}
