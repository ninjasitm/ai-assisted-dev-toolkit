# Environment and tooling

- Tailor commands to the user's OS and shell. The npm installer needs Node 18 or later.
- Use the setup and verification commands in `AGENTS.md`; this repository has no lockfile, dev server, lint or build script.
- Never change the operator's global configuration. Run global-install tests with an isolated temporary home.
