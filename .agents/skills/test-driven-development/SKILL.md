---
name: test-driven-development
description: Use when implementing any feature or bugfix, before writing implementation code
---

# Test-Driven Development (TDD)

**No production code without a failing test first.** If you didn't watch the test fail, you don't know it tests the right thing. A test written afterwards passes at once, which proves nothing, and it follows what you built rather than what was required.

Applies to features, bug fixes, refactoring and behavior changes. Skipping it (throwaway prototype, generated code, configuration) needs the user's permission.

Code written before its test gets deleted: don't keep it as reference, adapt it or look at it. Explore if you need to, then throw the exploration away and start with the test.

Breaking the letter of this is breaking its spirit. These are reasons to start over, not exceptions: "too simple to test", "I'll test after", "I already tested it by hand" (not repeatable), "deleting hours of work is wasteful" (sunk cost; unverified code is debt), "I'm being pragmatic", "it's the spirit that counts", "this case is different".

## Cycle

1. **Red.** Write one minimal test for one behavior, with a clear name ("and" in the name? split it), against real code (mocks only if unavoidable).
2. **Watch it fail** (mandatory), e.g. `npm test path/to/test.test.ts`. It must fail, not error, with the expected message, because the feature is missing. If it passes, it tests existing behavior: fix the test. If it errors, fix the error and rerun until it fails correctly.
3. **Green.** Write the simplest code that passes. No extra features, options or unrelated refactoring.
4. **Watch it pass** (mandatory). The other tests pass too and output is clean (no errors or warnings). Fix the code, not the test.
5. **Refactor** while green: remove duplication, improve names, extract helpers; add no behavior. Repeat.

Never fix a bug without first writing the failing test that reproduces it. When changing existing code that has no tests, add them.

```typescript
// Red: one behavior, real code
test('rejects empty email', async () => {
  expect((await submitForm({ email: '' })).error).toBe('Email required');
});
// Green: just enough
if (!data.email?.trim()) return { error: 'Email required' };
```

If a test is hard to write, the design is telling you something. Don't know how to test it: write the assertion and the API you wish you had first. Must mock everything: inject dependencies. Huge setup or complicated test: extract helpers, then simplify the interface. Still stuck: ask the user.

## Before marking work complete

- [ ] Every new function has a test that you watched fail for the expected reason
- [ ] All tests pass with clean output
- [ ] Edge cases and errors are covered

When adding mocks or test utilities, or tempted to add a test-only method, read [testing-anti-patterns.md](testing-anti-patterns.md).
