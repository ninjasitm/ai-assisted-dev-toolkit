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
| Jira | `mcp_atlassian_atl_*`: `searchJiraIssuesUsingJql`, `createJiraIssue`, `getJiraIssue`, `editJiraIssue`, `getVisibleJiraProjects` | `acli` | `acli jira auth login --web`, or `--site "{{PM_URL}}" --email <email> --token < token.txt` |
| GitHub Issues | `mcp_github_*`: `list_issues`, `search_issues`, `issue_read`, `issue_write` | `gh-cli` | `gh auth login` |
| Linear | `mcp_linear_*`: `searchIssues`, `createIssue`, `listTeams`, `listProjects` | `linear-cli` | `linear auth login` or `LINEAR_API_KEY` |

## Tracker Configuration

Repository host, issue tracker and CI provider are independent roles. Also consult applicable `AGENTS.md` and `devops-config` or equivalent files; if sources disagree, ask rather than choosing silently.

- Tracker: `{{ISSUE_TRACKER}}`
- Tracker URL: `{{PM_URL}}`
- Project/team key: `{{PROJECT_KEY}}`
- Issue key format: `{{PM_ISSUE_KEY}}`

## Epic Discovery

All stories and tasks MUST belong to an Epic. Before creating tickets:

1. **Explicit parent:** use the Epic the requirement names or is linked from.
2. **Search** for a matching Epic (MCP first, then CLI), in priority order: same feature area (domain), same system component, current or upcoming sprint/release, related keywords in title or description.
3. **Fallback:** use an existing "Maintenance" or "Tech Debt" Epic; if none exists, create one (`Maintenance & Improvements - <current quarter>`: technical improvements, bug fixes and maintenance; labels `maintenance`, `tech-debt`). If discovery was offline or incomplete, create nothing and report it. Creating this Epic follows the calling flow's approval and the Consent rule in AGENTS.md.
4. **Report** in every creation report:

```
Parent Epic: [EPIC-123] Epic Title
Assignment Reason: Domain match (Authentication) | Maintenance fallback
```
