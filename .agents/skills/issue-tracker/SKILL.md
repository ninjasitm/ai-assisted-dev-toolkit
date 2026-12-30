---
name: issue-tracker
description: Strategy and tool resolution for interacting with issue trackers (Jira, GitHub Issues, Linear). Defines the MCP-first, CLI-fallback approach and provides the MCP tools reference. For CLI-specific commands, see the dedicated tracker skill (acli, gh-cli, or linear-cli).
---

# Issue Tracker Integration

## Tool Resolution Order

1. **MCP tools** (preferred).
2. **CLI**, when MCP is unavailable or fails; load the matching skill.

| Tracker | MCP prefix and key tools | CLI skill | Sign in |
| --- | --- | --- | --- |
| GitHub Issues | `mcp_github_*`: `list_issues`, `search_issues`, `issue_read`, `issue_write` | `gh-cli` | `gh auth login` |

## Tracker Configuration

Repository host, issue tracker and CI provider are independent roles. Also consult applicable `AGENTS.md` and `devops-config` or equivalent files; if sources disagree, ask rather than choosing silently.

- Tracker: GitHub Issues, https://github.com/ninjasitm/ai-assisted-dev-toolkit/issues
- Issue key format: `#<number>`; no separate project key.

## Epic Discovery

All stories and tasks MUST belong to an Epic. Before creating tickets:

1. **Explicit parent:** use the Epic the requirement names or is linked from.
2. **Search** for a matching Epic (MCP first, then CLI), in priority order: same feature area (domain), same system component, current or upcoming sprint/release, related keywords in title or description.
3. **Fallback:** use an existing "Maintenance" or "Tech Debt" Epic; if none exists, create one (`Maintenance & Improvements - <current quarter>`: technical improvements, bug fixes and maintenance; labels `maintenance`, `tech-debt`). If discovery was offline or incomplete, create nothing and report it. Tracker writes, this Epic included, need the calling flow's approval.
4. **Report** in every creation report:

```
Parent Epic: [EPIC-123] Epic Title
Assignment Reason: Domain match (Authentication) | Maintenance fallback
```
