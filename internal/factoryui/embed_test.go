package factoryui

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"fmt"
	"io"
	"io/fs"
	"net"
	"net/http"
	"net/http/httptest"
	"path"
	"regexp"
	"strings"
	"testing"
)

func TestStaticAllowlistAndPolicy(t *testing.T) {
	r := newRig(t, false)
	r.token = "" // static files carry no data
	for target, kind := range staticFiles {
		res := r.do("GET", target, "", nil)
		if _, err := fs.Stat(webFiles, webName(target)); err != nil && target != diagramPath {
			r.want(res, 404, "not_found")
			continue
		}
		csp := res.header.Get("Content-Security-Policy")
		if res.status != 200 || res.header.Get("Content-Type") != kind || len(res.body) > 1<<20 ||
			res.header.Get("Cache-Control") != "no-store" || res.header.Get("X-Content-Type-Options") != "nosniff" ||
			res.header.Get("Referrer-Policy") != "no-referrer" || res.header.Get("Set-Cookie") != "" ||
			!strings.HasPrefix(csp, "default-src 'none'") {
			t.Fatal(target, res.status, res.header)
		}
		preview, diagram := target == "/preview.html", target == diagramPath
		framed := preview || diagram
		if strings.Contains(csp, "'unsafe-inline'") != framed || strings.Contains(csp, "frame-ancestors 'self'") != framed ||
			strings.Contains(csp, "frame-ancestors 'none'") == framed || strings.Contains(csp, "unsafe-eval") {
			t.Fatal(target, csp)
		}
		// Fonts come from the engine alone, and only the app asks for them.
		if strings.Contains(csp, "font-src 'self';") == framed || strings.Count(csp, "font-src") > 1 {
			t.Fatal(target, csp)
		}
	}
	if len(staticFiles) != 35 {
		t.Fatal(len(staticFiles))
	}
}

func TestBrowserModuleGraphIsServed(t *testing.T) {
	s := &server{}
	local := &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 4321}
	get := func(target, kind string) string {
		t.Helper()
		req := httptest.NewRequest(http.MethodGet, target, nil)
		req.Host = local.String()
		res := httptest.NewRecorder()
		s.ServeHTTP(res, req.WithContext(context.WithValue(req.Context(), http.LocalAddrContextKey, local)))
		if res.Code != http.StatusOK || res.Header().Get("Content-Type") != kind || res.Body.Len() == 0 {
			t.Fatalf("GET %s: got status %d, content type %q and %d bytes; want 200 with non-empty %s", target, res.Code, res.Header().Get("Content-Type"), res.Body.Len(), kind)
		}
		return res.Body.String()
	}

	entry := regexp.MustCompile(`<script type="module" src="([^"]+)"`).FindStringSubmatch(get("/", htmlType))
	if entry == nil {
		t.Fatal("index has no browser module entry")
	}
	// Match the app's static import and re-export declarations, not arbitrary JavaScript expressions.
	imports := regexp.MustCompile(`(?m)^[ \t]*(?:import\s+(?:[^;'"]*?\bfrom\s+)?|export\s+[*{][^;'"]*?\bfrom\s+)['"](\.\.?/[^'"\r\n]+)['"]`)
	seen := map[string]bool{}
	var visit func(string)
	visit = func(target string) {
		if seen[target] {
			return
		}
		seen[target] = true
		for _, match := range imports.FindAllStringSubmatch(get(target, scriptType), -1) {
			visit(path.Join(path.Dir(target), match[1]))
		}
	}
	visit(entry[1])
	if len(seen) < 2 {
		t.Fatal("did not discover any relative imports from the browser entry")
	}
}

// The vendored library is exactly the recorded one, and its frame reaches nothing.
func TestVendoredDiagramLibrary(t *testing.T) {
	const packed = "560be678ab1f7b451c7acf5aef99c67801f613664c4df497484cdce8b621176f"
	const plain = "b600fd4cc8927eb4f8f0b2883bfcd864d3575a983d07a44e243c949bdd3ea27f"
	data, err := webFiles.ReadFile(libraryFile)
	if err != nil || len(data) > maxStaticBytes || fmt.Sprintf("%x", sha256.Sum256(data)) != packed {
		t.Fatal("packed library differs", err, len(data))
	}
	reader, err := gzip.NewReader(bytes.NewReader(data))
	if err != nil {
		t.Fatal(err)
	}
	library, err := io.ReadAll(reader)
	if err != nil || fmt.Sprintf("%x", sha256.Sum256(library)) != plain {
		t.Fatal("library differs", err)
	}
	note, err := webFiles.ReadFile("web/vendor/README.md")
	if err != nil || !strings.Contains(string(note), packed) || !strings.Contains(string(note), plain) {
		t.Fatal("record differs", err)
	}
	if licence, err := webFiles.ReadFile("web/vendor/LICENSE-mermaid.txt"); err != nil || !strings.Contains(string(licence), "MIT") {
		t.Fatal("licence missing", err)
	}
	r := newRig(t, false)
	r.token = ""
	licence := r.do("GET", "/vendor/LICENSE-mermaid.txt", "", nil)
	if licence.status != 200 || !strings.Contains(string(licence.body), "Knut Sveidqvist") {
		t.Fatal("engine does not expose the embedded Mermaid licence", licence.status)
	}
	page, policy := diagramPage()
	sum := sha256.Sum256(library)
	for _, part := range []string{"default-src 'none'", "sandbox allow-scripts;", base64.StdEncoding.EncodeToString(sum[:])} {
		if !strings.Contains(policy, part) {
			t.Fatal(policy)
		}
	}
	if strings.Contains(policy, "allow-same-origin") || strings.Contains(policy, "connect-src") ||
		strings.Contains(policy, "'self';") != strings.HasSuffix(policy, "frame-ancestors 'self';") ||
		!strings.Contains(string(page), "diagramFrame();") || strings.Contains(string(page), "export ") {
		t.Fatal(policy)
	}
}
