# Retro and learn

Both are opt-in, advisory, never change a gate, stage or merge, and never block cleanup.

**Retro** (`retro` set, or the user says yes): offered once, only after recorded acceptance. Follow the [retro](../../retro/SKILL.md) skill and save `round-<N>/retro-approve.md`, headed by `Decision:` and `Tested commit:` from `decision.md`; do not overwrite one for another decision. Job files only; redact secrets and personal data.

**Learn** (`learn` `true`): once, after the merge is recorded and before cleanup, only for an `APPROVE` decision of the current round and with no `learn.md`. Use only evidence that provably belongs to this job (its branch or merge commit, matching `tested_commit`); name what is missing. Follow [learn](../../learn/SKILL.md), which writes `learn.md` and only proposes. On failure print `Learn skipped: <reason>`.
