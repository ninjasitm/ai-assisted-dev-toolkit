package factoryui

import (
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"embed"
	"encoding/base64"
	"io"
	"net/http"
	"strings"
	"sync"
)

//go:embed web
var webFiles embed.FS

const (
	htmlType   = "text/html; charset=utf-8"
	cssType    = "text/css; charset=utf-8"
	scriptType = "text/javascript; charset=utf-8"
	textType   = "text/plain; charset=utf-8"
	gzipType   = "application/gzip"
	fontType   = "font/woff2"
	// The app loads only its own files; blob: and data: are validated images.
	appPolicy = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob: data:; font-src 'self'; " +
		"connect-src 'self'; frame-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
	// The preview shell alone allows inline styles, and only the app frames it.
	// Its srcdoc frame inherits this policy.
	previewPolicy = "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src data:; " +
		"frame-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'"
	maxStaticBytes = 1 << 20

	diagramPath = "/diagram.html"
	libraryFile = "web/vendor/mermaid.tiny.js.gz"
)

// diagramPage is the frame that draws one Mermaid diagram, and its policy: no origin, no network, and
// only two scripts, by digest: the frame's own and the vendored library the app hands it.
var diagramPage = sync.OnceValues(func() ([]byte, string) {
	source, err := webFiles.ReadFile("web/app/diagram-frame.js")
	if err != nil {
		return nil, ""
	}
	packed, err := webFiles.ReadFile(libraryFile)
	if err != nil {
		return nil, ""
	}
	reader, err := gzip.NewReader(bytes.NewReader(packed))
	if err != nil {
		return nil, ""
	}
	library, err := io.ReadAll(reader)
	if err != nil {
		return nil, ""
	}
	// A browser reads CRLF as LF before it takes the digest.
	script := strings.Replace(strings.ReplaceAll(string(source), "\r\n", "\n"), "export function", "function", 1) + "diagramFrame();\n"
	digest := func(data []byte) string {
		sum := sha256.Sum256(data)
		return "'sha256-" + base64.StdEncoding.EncodeToString(sum[:]) + "'"
	}
	policy := "default-src 'none'; sandbox allow-scripts; script-src " + digest([]byte(script)) + " " + digest(library) +
		"; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'"
	return []byte("<!doctype html><meta charset=\"utf-8\"><title>Diagram</title><body><script>" + script + "</script>"), policy
})

// staticFiles is everything served from web, by exact path.
var staticFiles = map[string]string{
	"/": htmlType, "/app.css": cssType, "/brand.css": cssType,
	"/fonts/inter.woff2": fontType, "/fonts/archivo.woff2": fontType,
	"/fonts/LICENSE-Inter.txt": textType, "/fonts/LICENSE-Archivo.txt": textType, "/preview.html": htmlType, "/preview.js": scriptType,
	"/app/app.js": scriptType, "/app/motion.js": scriptType, "/app/drag-scroll.js": scriptType, "/app/ui.js": scriptType, "/app/icons.js": scriptType,
	"/app/decision.js": scriptType, "/app/panel.js": scriptType, "/app/drafts.js": scriptType,
	diagramPath: htmlType, "/vendor/mermaid.tiny.js.gz": gzipType, "/vendor/LICENSE-mermaid.txt": textType,
	"/app/diagram.js": scriptType, "/app/diagram-frame.js": scriptType,
	"/app/viewer.js": scriptType, "/app/client.js": scriptType, "/app/browser.js": scriptType, "/app/routes.js": scriptType,
	"/app/views/analytics.js": scriptType, "/app/views/charts.js": scriptType, "/app/views/job-time.js": scriptType, "/app/views/report.js": scriptType, "/app/views/evals.js": scriptType, "/app/views/board.js": scriptType, "/app/views/jobs.js": scriptType, "/app/views/needs.js": scriptType, "/app/views/pairing.js": scriptType,
}

func webName(path string) string {
	if path == "/" {
		return "web/index.html"
	}
	return "web/" + strings.TrimPrefix(path, "/")
}

// serveStatic serves one allowlisted path.
func serveStatic(w http.ResponseWriter, path, kind string) {
	var data []byte
	var err error
	policy := appPolicy
	if path == diagramPath {
		data, policy = diagramPage()
	} else {
		data, err = webFiles.ReadFile(webName(path))
	}
	if err != nil || data == nil || len(data) > maxStaticBytes {
		fail(w, errNotFound)
		return
	}
	if path == "/preview.html" {
		policy = previewPolicy
	}
	w.Header().Set("Content-Security-Policy", policy)
	sendBytes(w, 200, kind, data)
}
