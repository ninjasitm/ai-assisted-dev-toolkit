# QA: global and project install modes (6.0.0)

Settled tree on branch `factory/001-global-project-install` (base `f3a952c`), uncommitted, after review repair round 3. All runs used an isolated temporary home; the maintainer's real home and global OpenCode configuration were not touched.

| Check | Command | Exit | Result |
| --- | --- | --- | --- |
| Full suite | `HOME=/tmp/opencode/r3-home XDG_CONFIG_HOME=/tmp/opencode/r3-home/.config TMPDIR=/tmp/opencode npm test` | 0 | 1674 tests: 1672 pass, 0 fail, 2 skipped. Log `/tmp/opencode/r3-npm-test.log` |
| Parity | `bash scripts/check-parity.sh` | 0 | Pass |
| Skill integrity | `npm run skills:check` | 0 | 162 packaged skill files match the manifest |
| Runtime smoke (AC-41) | `NITM_RUNTIME_SMOKE=1 TMPDIR=/tmp/opencode node --test test/runtime-smoke.test.js` | 0 | 1 pass against OpenCode `v2.4.3`, no model call |
| Shipped config unchanged | `git diff --quiet -- src/*/.opencode/opencode.jsonc` | 0 | Byte-identical |

## Skipped in the full suite

- `handoff: the shipped 5.3.1 table matches the published 5.3.1 package`: needs `NITM_531_PACKAGE` (pre-existing opt-in).
- `OpenCode accepts installed global content`: opt-in; run separately above and passed.

## Repairs made during T12

The first full run failed 47 of 1664. Triage found one real regression and 46 stale assertions:

- **Regression, fixed:** `install` and `global resolve` silently accepted `--skip-path`. `bin/cli.js` now refuses it; covered in `test/patch-skip-review.test.js`.
- **Stale, updated:** assertions that expected pre-portability fixed paths or byte-identical historical bodies, in `alignment-checkpoints`, `clarification-handoffs`, `code-review`, `fit-review`, `factory-preview-merge`, `learn`, `opencode-agents` and `parallel-dispatch-skills`. Each now checks project-first selection, a resolving bundled fallback, or skill-ID activation while keeping the original intent (merge exclusivity, evidence boundaries, native V2 frontmatter). No shipped source changed for these.

## Repairs made during maintainer review

- Project→global switch no longer removes `.opencode/opencode.jsonc`; switch removals are limited to inventoried global skills, agents and commands (repo and monorepo tests).
- `install --force` in a global-mode project, including the first global install without `.nitm/toolkit.json`, preserves and reports unowned or customized project files and the handoff.
- Switch removals honour `--skip-path` for the whole skill.
- Project writes are staged in the same directory, rechecked and renamed atomically, with a crash-recovery test.
- Switch-back (project-only plan) is not blocked by the global downgrade refusal; global downgrades are still refused.
- README discloses that older project snippets take priority over newer bundled inputs, that writes are not atomic against concurrent editors, and that the optional rules loader can duplicate retained project guidance (`test/readme-global-disclosures.test.js`).

## Follow-up (non-blocking)

- A SIGKILL during a project write can leave an untracked staging file `.nitm/.nitm-*`. Recovery still works and no hash check is bypassed.

## Not tested live (AC-42)

Delivery of global rules to the model, hiding of a denied skill, LSP function, and live agent behaviour for tracker, Factory and merge-review instructions. Contract tests and `walkthrough.md` show the instruction text, not runtime behaviour. The smoke check shows OpenCode accepts the installed content and loader config, not that rules reach the model.

Rerun this table after any review repair.
