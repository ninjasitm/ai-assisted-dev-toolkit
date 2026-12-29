---
name: design-system
description: Use when building or changing UI so it reuses the project's existing design system (tokens, shared components, design references) instead of inventing new styles. Applies only to projects or apps that have a UI.
---

# Design System

Make UI work match what the project has; this skill sets no visual style. Applies to screens, components, styles and user-visible copy; skip backend-only or non-visual changes.

1. **Find the source of truth** and name the files used: design or style docs (`DESIGN.md` first, then `docs/`, app or package README, `AGENTS.md`, Storybook), tokens (theme files, CSS variables, config), shared components or UI package, the nearest similar screen, linked design references. In a monorepo, the changed app and its shared UI package come before the root.
2. **Reuse before adding.** No hard-coded value where a token exists; follow component conventions and naming. Add a component or token only when nothing fits, where shared ones live.
3. **Cover the states** where relevant: loading, empty, error, disabled, focus, hover; narrow and wide viewports; the project's accessibility rules.
4. **Verify in proportion.** With a dev server and browser tool, view the change narrow and wide; for a small change, tests or a code read can do.
5. **Flag gaps.** With no documented token, pattern or reference, say so and ask. Never present an invented standard as the project's. Link existing docs instead of copying them.

**Report:** sources used, what was reused, anything new and why, gaps and unchecked states.
