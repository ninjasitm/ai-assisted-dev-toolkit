# Condition-Based Waiting

For flaky tests that guess timing with `setTimeout`/`sleep`: wait for the condition itself.

```typescript
// Instead of: await new Promise(r => setTimeout(r, 50));
await waitFor(() => getResult() !== undefined, 'result');

async function waitFor<T>(condition: () => T, description: string, timeoutMs = 5000): Promise<T> {
  const start = Date.now();
  while (true) {
    const result = condition();           // call the getter each time; cached state goes stale
    if (result) return result;
    if (Date.now() - start > timeoutMs) throw new Error(`Timeout waiting for ${description} after ${timeoutMs}ms`);
    await new Promise(r => setTimeout(r, 10));
  }
}
```

The same call waits for an event (`() => events.find(e => e.type === 'DONE')`), a count, a state or a file.

A fixed delay is right only when testing timed behavior (debounce, throttle, tick intervals): first wait for the triggering condition, base the delay on known timing, and comment why.
