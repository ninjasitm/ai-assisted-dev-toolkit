package factoryui

import (
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/base64"
	"fmt"
	"io"
	"io/fs"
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
	if len(staticFiles) != 34 {
		t.Fatal(len(staticFiles))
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
