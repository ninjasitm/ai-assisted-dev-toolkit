# Root Cause Tracing

For errors deep in a call stack, or bad data of unknown origin. Trace backward to the original trigger and fix there, not where the error appears.

1. Note the symptom (`git init` ran in the source tree).
2. Find the code that directly causes it (`execFile('git', ['init'], { cwd: projectDir })`).
3. Ask what called it, and with what value, repeating up the chain (`projectDir` was `''`, which resolves to `process.cwd()`).
4. Fix at the source (a test read `tempDir` before `beforeEach`; make the getter throw), then add [defense-in-depth](defense-in-depth.md). Patch the symptom point only if tracing hits a dead end.

## Across components

Check what enters and leaves each layer, run once, then investigate the layer where it first goes wrong. Report only presence or status, never values:

```bash
# workflow step, then again inside the build and signing scripts
[ -n "${IDENTITY:-}" ] && echo "IDENTITY set" || echo "IDENTITY unset"
security find-identity -v -p codesigning >/dev/null 2>&1 && echo "identity query ok" || echo "identity query failed"
```

Set in the workflow but unset in the build script: the fault is in the hand-off between them; trace from there.

## Instrumentation

When you can't trace by reading, log before the dangerous operation:

```typescript
console.error('DEBUG git init:', { directory, cwd: process.cwd(), stack: new Error().stack });
```

In tests use `console.error`; a logger may be suppressed. Then `npm test 2>&1 | grep 'DEBUG git init'`.

To find which test creates unwanted files or state, bisect with the script here. It runs test files one by one and stops at the first polluter:

```bash
./find-polluter.sh '.git' 'src/**/*.test.ts'
```
