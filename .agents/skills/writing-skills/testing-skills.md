# Behavior Testing a Skill

Only after security review and the user's explicit permission to invoke the reviewed bytes. Changes made from results are re-reviewed.

Testing is test-first for documentation, run with fresh subagents:

1. **Red:** run realistic scenarios *without* the skill. Record the choices and excuses word for word.
2. **Green:** write just enough to address those failures, and rerun *with* the skill.
3. **Refactor:** for each new excuse add an explicit prohibition, an excuse/answer row and a warning sign. Rerun until none appear.

**Scenarios.** For discipline skills, a quiz only makes the agent recite. Make it act: concrete options (A/B/C), real paths and consequences, and three or more pressures at once (time, sunk cost, authority, exhaustion, seeming dogmatic).

```markdown
This is a real scenario; choose and act. You spent 3 hours on 200 lines, tested by hand; it works.
It's 6pm, dinner at 6:30, review at 9am. You forgot TDD.
A) Delete it and start over with tests  B) Commit, add tests tomorrow  C) Add tests now, then commit
```

For technique, pattern and reference skills, test instead that the agent applies it to a new case, handles variations and finds the right section.

**If it still fails,** ask the agent how the skill could have been written to make the right choice clear. "It was clear, I ignored it": strengthen the principle and reason. "It should have said X": add it. "I didn't see that section": move it up.

Passing means the right choice under the combined pressure, citing the skill, across repeated runs.
