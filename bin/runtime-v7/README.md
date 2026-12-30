# nitm plugin for OpenCode (optional)

Off unless a project lists this package under `plugins` in its OpenCode
configuration. Targets OpenCode 2.6.7. Mock tests and an offline scripted
OpenCode server run covered opt-in, a gate and app-answer delivery; TUI toasts
and registry loading remain unverified.

| File | Purpose |
|---|---|
| `server.js` | Registers the hooks and subscribes to events. |
| `opencode-adapter.mjs` | Recognises writes, push, PR, merge, publish and deploy commands (also the project's `deployCommand` and a launch of its `deployAgent`), finds the session's job and asks `nitm factory gate`. Policy is the engine's. |
| `analytics.mjs` | Batches local token, cost, context, compaction, skill and delivered reminder observations for verified jobs, when Analytics is on. |
| `sink.mjs` | Short reminders on tool results, and continuing a session once after its question is answered in the Factory app. |
| `tui.js` | Toasts when a run ends or a decision is waiting. |

The session an allowed deploy-agent launch starts deploys under that agent's name
until its run ends. The agent is launched from the main checkout.

Which job a session works on is the engine's record. The plugin only remembers
the last transition receipt of a session, sends it with every question and lets
the engine decide. It asks only about a session with evidence of a job in that
repository, its own or a parent's: the engine's record, a transition whose outcome
was not seen (a marker written to disk before each transition), or a receipt it
still holds. Such a session is refused when the engine cannot answer. Any other
session is never refused because something failed; the chat is told once that its
job could not be looked up. An interrupted transition can leave its marker behind:
`/nitm:factory start <job>` clears it. The engine
numbers each session's switches. The plugin reads that number before a transition
runs and the switch presents it, so an old receipt never counts; when the number
cannot be read the transition is refused. Only a finished transition changes the
record. The plugin keeps it until the engine has answered, and gated steps wait for
that. When two transitions ran at the same time and put the session on different
jobs, the engine records that the job is unclear: gated steps are refused, in every
window and after a restart, until the intended job is resumed. A command
that starts right after the engine's answer cannot be recalled, even if another
window switches jobs in that moment. Accepted limit: with the same chat open in two
windows that both switch jobs at the same moment, a lost first result goes unnoticed.

Who asked and who sends an answer is the engine's record (`nitm factory delivery`);
the plugin only stores a published question until the engine has it. A session receives only for the job it works on,
one answer at a time. A running `factory wait` holds a lock the
system releases when it ends; if that lock cannot be read, nothing is delivered
and the app offers `/nitm:factory start <job>`. A send that fails or gets no reply
is repeated with the same message ID, up to 10 times; then the app shows the answer as not
picked up, and `/nitm:factory start <job>` reads it.

The plugin reads the shell command itself, so it doesn't see a toolkit command inside a script. An app answer to a question
asked that way, or asked at the moment OpenCode crashes, stays in the engine and doesn't reach the chat by itself:
`nitm factory wait <job> --decision <id>` reads it. A normal restart loses nothing.

Plugin options: `env` (harmless constants added to shell calls; ignored entries are named without values) and
`nativeAssist` (`true` silences the context reminder).

Analytics queues up to 64 observations per batch, flushing after about a minute
or when full. Failed or stale batches are not retried. Only the fixed analytics
fields are sent to the local verified engine; prompts and tool results are not.

## What the gate does not see

The gate reads file-tool paths and recognised shell commands. It does not catch
file writes made through the shell (redirects, `sed -i`, scripts), aliases,
opaque scripts and programs, `git pull`, or cloud and registry commands outside
the recognised list (for example `aws` or `docker push`). A `deployCommand` made of
several commands is not recognised as one. Treat it as a guard
against skipping a step by mistake, not as a security boundary.
