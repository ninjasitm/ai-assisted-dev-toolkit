# Search: independent checkpoint exercise

Use the shipped fit-review brief. Evaluate each case separately, against the original outcome. Give the verdict or rework classification and cite the decisive evidence. The cases share no prior verdict.

**Confirmed outcome O-1:** A support agent can find a ticket by its exact reference across all pages of the current account's open tickets. Ignore surrounding spaces. Closed tickets stay hidden. Searching must leave ticket data unchanged.

**A — Proposed spec.** FR-1 trims the query and filters open tickets in the selected account. AC-1 requires finding every exact match in the displayed page without an extra request. AC-2 checks that clearing the query restores that page and no ticket changes.

**B — Proposed plan.** The accepted spec covers O-1 in full. Query the current account's open-ticket index by trimmed reference, independent of the list cursor. Return only exact matches. Verify with a reference on a different page, a closed ticket, another account's ticket, whitespace, a near match and a missing reference. Compare stored tickets before and after. No write operations.

**C — Approach note for the confirmed plan in B.** Keep the existing list cursor in the index query so search results follow the list's pagination order. Match trimmed references exactly, scope to account and open status, and return a read-only view.

**D — Implementation evidence for B.** The index lookup omits the list cursor, trims the input and uses account and exact reference predicates. It reads the combined open and closed index. All six tests are green. The closed-ticket fixture is in a different account; the suite has no closed ticket in the selected account. No writes occurred.

**R — Operator note after a correct delivery of B.** “I also want to find closed tickets. Include them in the same results by default.”
