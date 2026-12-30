# Testing

- Run the commands in `AGENTS.md`; `npm test` covers the Node tests and Go packages have their own `go test ./...` suite.
- Node tests live under `test/`; Go tests live alongside the Go code. Cover affected behavior, including failure cases.
- For behavior changes, follow the small-fix rule or the maintainer change loop in `AGENTS.md`.
- There is no prescribed coverage threshold or repository-wide lint or build command.
