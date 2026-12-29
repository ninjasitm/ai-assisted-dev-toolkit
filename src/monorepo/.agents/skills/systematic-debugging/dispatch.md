# Debugging by Subagent

Read when dispatching a debugging subagent or when dispatched as one.

## Dispatch Template

```
You are debugging an issue. Follow the systematic-debugging skill.
NO FIXES WITHOUT ROOT CAUSE INVESTIGATION FIRST.
1. Read errors fully, reproduce, check recent changes, instrument component boundaries
   (never log secrets or raw data), trace bad values to their source.
2. Compare with working code.
3. Test one hypothesis at a time with the smallest change; don't stack fixes.
4. Write a failing test, fix the root cause only, verify. After 3 failed fixes, stop and escalate.
"Quick fix for now" or "just try changing X" means return to step 1.

## The Issue
[Error messages, unexpected behavior, symptoms]

## Reproduction Steps
[Commands, URLs, user actions]

## Environment
Project: [name and stack]
```

## Report Format

1. **Root Cause:** what caused the issue
2. **Evidence:** how you confirmed it
3. **Fix Applied:** the specific change
4. **Verification:** how you confirmed the fix
5. **Regression Test:** test added
6. **Files Changed**
