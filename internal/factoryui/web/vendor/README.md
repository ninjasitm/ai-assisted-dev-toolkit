# Vendored: Mermaid (tiny build)

Draws ```mermaid blocks in the Factory app and panel. Served from here, never from the network.

- Package: `@mermaid-js/tiny` 12.4.1, MIT (`LICENSE-mermaid.txt`)
- `dist/mermaid.tiny.js` SHA-256: `b600fd4cc8927eb4f8f0b2883bfcd864d3575a983d07a44e243c949bdd3ea27f`
- `mermaid.tiny.js.gz` SHA-256: `560be678ab1f7b451c7acf5aef99c67801f613664c4df497484cdce8b621176f`
- No mind maps, architecture diagrams or KaTeX.

## Update

1. In an empty folder: `npm pack @mermaid-js/tiny@<version>`, check it against `npm view … dist.integrity`, then unpack.
2. `gzip -9 -n -c package/dist/mermaid.tiny.js > mermaid.tiny.js.gz`
3. Replace `LICENSE-mermaid.txt` with the package's `LICENSE` and `THIRD_PARTY_NOTICES`.
4. Change the version and digests here and in `embed_test.go`.
5. Read that version's security settings (`securityLevel`, `secure`, `htmlLabels`) and check `app/diagram-frame.js` still applies.
6. Run `go test ./internal/factoryui`, then draw each diagram type and the hostile cases in a browser.
