# AC-42 instruction walkthrough sheet

**NOT live behaviour proof.** These are textual walkthroughs of shipped instructions, not model runs; the independent instruction-clarity reviewer must record their own result in `qa.md`.

| Scenario | Textual path and expected action |
| --- | --- |
| Tracker lookup, unlinked config | `gh-cli` Project context instructs reading applicable AGENTS and existing devops-config or equivalent even if unlinked. |
| Jira with GitHub | `issue-tracker` Project-Specific Configuration and `gh-cli` Project context distinguish repository host from tracker and CI; choose Jira's tool for tracker work. |
| Disagreeing sources | The same instructions require asking the user, not silently choosing a source. |
| No project context | `gh-cli` Project context gives generic help, uses a user-named target only as session permissions allow, otherwise asks; never reuse another project's values. |
| Factory missing settings | `factory` Project settings and bundled inputs requires reading seven settings and stopping to ask if any is missing or unfilled; no guessed defaults. |
| Merge review: edit and incoming change in another file of the same skill contradict | `bootstrap-patch.md` global review requires comparing the full unit and related incoming plan, asking about unresolved contradictions, and approving before resolve. This review cannot guarantee finding every contradiction. |
