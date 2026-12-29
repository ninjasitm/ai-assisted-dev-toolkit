# Fixes & Bug Documentation

## How to Document Fixes

- **Complex fix** (multi-file, architectural, or affects several features): folder `{{ISSUE_ID}}-FIX-NAME/` with `spec.md` (root cause) and `plan.md`.
- **Anything else:** a section in the monthly log `{{YYYY-MM}}.md`. ❌ Never create an individual `.md` file for a simple fix.

## Creating Fix Documentation

### For Simple Fixes (Use Monthly Log)

A new calendar month gets a new file; never append to the previous month's.

```bash
# Creates this month's log only if missing; never overwrite an existing one
[ -f docs/fixes/$(date +%Y-%m).md ] || cp templates/monthly-fix-log.template.md docs/fixes/$(date +%Y-%m).md
```

Then add a section such as `## [2025-10-24] - Database Connection Fix` with date, description, root cause, solution and impact. The log also holds a summary, patterns and learnings, and technical debt, in [Keep a Changelog](https://keepachangelog.com/) format.

### For Complex Fixes (Use Folder)

```bash
mkdir -p docs/fixes/{{ISSUE_ID}}-FIX-NAME
cp templates/complex-fix-spec.template.md docs/fixes/{{ISSUE_ID}}-FIX-NAME/spec.md
cp templates/complex-fix-plan.template.md docs/fixes/{{ISSUE_ID}}-FIX-NAME/plan.md
```

## Index of Fixes

### Monthly Logs

- `2026-01.md` - January 2026 fixes

### Complex Fixes

- [{{ISSUE_ID}}-COMPLEX-FIX]({{ISSUE_ID}}-COMPLEX-FIX/) - Brief description

---

**Last Updated**: {{DATE}}
