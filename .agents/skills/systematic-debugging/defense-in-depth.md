# Defense-in-Depth Validation

After fixing a bug caused by bad data, one check can still be bypassed by other code paths, mocks or refactoring. Validate at every layer the data passes through:

1. **Entry point:** reject invalid input at the API boundary (empty, missing, not a directory).
2. **Business logic:** check the data makes sense for this operation.
3. **Environment guard:** refuse dangerous operations in the wrong context, e.g. in tests, no `git init` outside the temp directory.
4. **Debug logging:** record the arguments, cwd and stack before the dangerous operation.

Trace the data flow, list each checkpoint, add the checks, then test each by bypassing the layer above it.
