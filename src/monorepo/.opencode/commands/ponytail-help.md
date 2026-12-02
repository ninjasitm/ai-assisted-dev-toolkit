---

---

## Agent Dispatch

> **Recommended agent:** `fixer`
> Quick-reference display

## Project input or bundled fallback

If `.claude/prompt-snippets/ponytail-help.md` exists in the current project, read and follow it instead of the primary bundled fallback below. Otherwise follow the primary bundled fallback. For each supporting input named below, use the project's file when present; otherwise use its bundled fallback. Resolve project paths from the project root. Load named skills by skill ID, not by a project-local path.

## Primary bundled fallback

---
description: Quick reference for ponytail levels, skills, and commands
---

Show the ponytail quick reference. One shot, change nothing: do not switch mode, write flag files, or persist anything. Levels: /ponytail lite (build what's asked, name the lazier alternative in one line), /ponytail (full, the default ladder: YAGNI then stdlib then native then one line then minimum), /ponytail ultra (deletion before addition, challenges the requirement before building). Commands: /ponytail-review (over-engineering review of the current changes), /ponytail-audit (whole-repo over-engineering audit), /ponytail-debt (harvest ponytail: comments into a tracked ledger), /ponytail-gain (measured-impact scoreboard), /ponytail-help (this card). Deactivate with 'stop ponytail', 'normal mode', or /ponytail off; resume anytime with /ponytail. Default mode is full; change it with the PONYTAIL_DEFAULT_MODE environment variable (off|lite|full|ultra) or a config file at ~/.config/ponytail/config.json (Windows: %APPDATA%\ponytail\config.json) with {"defaultMode": "lite"}. Resolution order: env var, then config file, then full.
