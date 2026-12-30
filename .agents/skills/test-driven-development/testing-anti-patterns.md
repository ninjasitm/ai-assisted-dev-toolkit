# Testing Anti-Patterns

Read when writing tests with mocks, or when tempted to add test-only methods to production code. Test what the code does, not what the mocks do.

- **Asserting on a mock** (e.g. a `sidebar-mock` test ID). Test the real component, or assert the parent's behavior rather than the mock's presence.
- **Test-only methods in production classes** (a `destroy()` only tests call). Put cleanup in test utilities. Also check the class owns that resource's lifecycle.
- **Mocking without understanding.** First learn the real method's side effects and whether the test depends on them (mocking a method that writes the config breaks duplicate detection). If unsure, run with the real implementation first, then mock only the slow or external part, at the lowest level. "Mock it to be safe" is a warning sign.
- **Incomplete mocks.** Mirror the whole real response structure, not just the fields this test reads; downstream code may use the rest.
- **Over-complex mocks** (setup longer than the test, breaks when the mock changes). An integration test with real components is often simpler.
- **Tests as an afterthought.** Testing is part of implementation.
