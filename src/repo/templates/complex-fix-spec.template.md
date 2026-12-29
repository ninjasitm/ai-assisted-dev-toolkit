# Fix Specification: {{FIX_NAME}}

**Issue:** {{ISSUE_ID}}
**Author:** {{AUTHOR}}
**Created:** {{DATE}}
**Severity:** Critical | High | Medium | Low
**Status:** Investigating | Root Cause Found | Fix In Progress | Resolved

## Problem Summary

[One paragraph.]

## Symptoms

### Observed Behavior

### Expected Behavior

### Reproduction Steps

1. Step
2. Observe: [the bug]

### Environment

- **Environment:** Production / Staging / Development
- **Version:** {{VERSION}}
- **Browser/OS:** (if applicable)
- **User Impact:** X users affected

## Root Cause Analysis

### Investigation Timeline

| Time | Action | Finding |
| --- | --- | --- |
| {{TIME}} | | |

### Root Cause

```
[Code or configuration showing the cause]
```

**Why it happened:**

### Contributing Factors

## Impact Assessment

### Affected Components

| Component | Impact Level | Description |
| --- | --- | --- |
| {{COMPONENT_1}} | High/Med/Low | |
| {{COMPONENT_2}} | High/Med/Low | |

### Data Impact

- Data corrupted? Yes / No. If yes: scope and recovery plan.

### Business Impact

- Users affected: X
- Revenue impact: $X or N/A
- SLA breach: Yes / No

## Proposed Solution

### Approach

### Code Changes

**File:** `path/to/file.{{FILE_EXTENSION}}`

Before:

```{{FILE_EXTENSION}}
// Problematic code
```

After:

```{{FILE_EXTENSION}}
// Fixed code
```

### Additional Changes

- [ ] Database migration required
- [ ] Configuration change required
- [ ] Cache invalidation required

## Testing Requirements

### Regression Tests

- [ ] The specific bug is fixed
- [ ] Related functionality still works
- [ ] Edge cases

### Test Cases

| Test Case | Input | Expected Output |
| --- | --- | --- |
| Original bug scenario | X | Y (fixed behavior) |
| Edge case | A | B |

## Prevention

### How to Prevent Recurrence

- [ ] Validation, error handling, monitoring/alerting, documentation

### Process Improvements

## References

- [Issue Tracker]({{ISSUE_TRACKER_URL}})
- Related PR: `link`
- Error Logs: `link`
- Monitoring Dashboard: `link`

---

## Changelog

| Date | Author | Change Description |
| --- | --- | --- |
| {{DATE}} | {{AUTHOR}} | Initial investigation |
