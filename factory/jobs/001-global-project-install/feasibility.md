# T1 feasibility — scope revision pending; T2 blocked

## Scope clarification and status

The user now explicitly leaves configuration and collision resolution to native OpenCode, without toolkit override mechanisms, and considers the prior override work unnecessary scope. Preserve `lsp` and disclose the limits of what has been verified; the fake-provider approach is deferred. Oracle withdrew its earlier recommendations to remove the explicit skill entry and to use a fake provider.

The old T1 G1–G5 behavioral requirements are **superseded by the user's scope clarification and proposed amended spec**, not passed. The amended spec and plan still require independent review and human confirmation. This clarification and diagnostic evidence are **not implementation authorization**; T2 remains blocked. The earlier per-cell observations below remain historical facts, not gate verdicts for the proposed scope.

## Context and previous attempt

The initial unavailable skill-loader issue was resolved by the coordinator's trusted, already-loaded OpenCode V2 guidance. Official V2 intro, documentation index, CLI, web, skills, config, agents, commands, instructions, API and troubleshooting pages were consulted.

The earlier `/tmp/opencode/v6-feasibility/run.GXqAw5oz/` attempt returned a marker failure. Oracle's separately authorized diagnosis (`/tmp/opencode/v6-diagnosis/run.r5LblecJ/probe.py` and `probe.log`) identified asynchronous readiness: built-ins appeared at 104 ms and XDG agent markers at 1,196 ms. Its result alone was not sufficient isolation proof. The original attempt and its logs remain unchanged.

## Isolation: PASS for the approved criteria

`python3 /tmp/opencode/v6-feasibility/resume.ZhqkcN1R/probe.py` from the approved worktree exited **0**; output: `/tmp/opencode/v6-feasibility/resume.ZhqkcN1R/probe.log`. OpenCode **v2.4.3**, binary `/home/nitm/.nvm/versions/node/v24.22.3/bin/opencode`.

The script constructs an allowlisted environment from scratch: `PATH=/usr/bin:/bin`, `HOME`, `TMPDIR`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_CACHE_HOME`, `XDG_STATE_HOME`, and `XDG_RUNTIME_DIR` all under its unique temporary directory. It asserts no inherited `OPENCODE_*` keys and generates a fresh private `OPENCODE_PASSWORD` in memory. It disables HTTP proxies, verifies exact loopback listening socket ownership in `/proc/<child>/fd` and `/proc/net/tcp` before sending the password, and rechecks ownership on every request. `/api/info` PID matches the direct child.

The marked server, PID 2057402 at `127.0.0.1:55871`, returned the exact randomized agent ID and description from `XDG_CONFIG_HOME/opencode/agents/`, and the exact randomized skill ID, description, content and path from `HOME/.agents/skills/`, at the intended temporary project location. Neither was observed in the first sample at 0.300 s; both were observed at 0.928 s. The independent no-marker control PID 2057427 at `127.0.0.1:38717` remained negative for **15.008 s**. Both children were terminated by their parent and reaped, exit 143. See `marked/agents.json`, `marked/skills.json`, and the probe log for exact IDs and assertions.

This establishes the plan's private-process, endpoint, clean-environment and observed-temporary-home criteria. It does **not** prove zero real-home reads or zero outbound runtime traffic: no syscall or network trace was performed. No shared service was addressed or stopped. Temporary fixtures/logs remain; cleanup of any shared process or database was not attempted.

## Historical gate evidence

`python3 /tmp/opencode/v6-feasibility/resume.ZhqkcN1R/gates.py` exited **0**, output `gates.log`. Its separate direct child PID 2058017 at `127.0.0.1:55253` used the same constructed environment, proxy bypass, exact socket ownership before authentication, PID check, bounded positive readiness checks and owned shutdown/reap (143). Fixtures and API results are in `gates/`. `python3 - <<'PY' ...` assertions in `assertions.log` exited **0**; the heredoc checked each exact marker and agent permission ordering from `root.json` and `nested.json`.

| Gate | Verdict | Observed and remaining proof |
| --- | --- | --- |
| G1 | **PARTIAL** | `/api/skill` returned actual paths, descriptions and bodies for root and `apps/web`: global wins over kept `.agents/skills` compatibility copy; project `.opencode/skills` wins for customized and project-mode collision; project-only skill wins from `.agents/skills`. See `gates/root.json`, `gates/nested.json`. This exercises candidate A/B placement, but does not verify every FR-15 condition, including the exact shipped project config and a separate project-mode configuration/control. |
| G2 | **PARTIAL / NOT RUN** | Same-ID agent output shows global description plus project system and ordered appended global deny/project allow permissions at root and nested. `/api/command` returned the command name only, not its effective body; command replacement is **NOT RUN**. Both-rule effective loading is **NOT RUN**. |
| G3 | **NOT RUN — blocks T2** | `gates/config.json` reports `lsp: true` and the global instructions glob as configuration sources. This is parser/config acceptance only: neither an observable LSP effect nor actual global-rule injection at root/nested was established. |
| G4 | **PARTIAL / NOT RUN** | `/api/config` reports the temporary XDG config directory and `/api/skill` discovers the global skill in that same directory at both locations. A default-root control and a complete clean-leaving root-probe procedure were not established; no custom root is approved on this evidence. The plan's default-only fallback remains available after its own proof. |
| G5 | **PARTIAL / NOT RUN** | No-model `/api/skill` exposes effective ID, path and content; `/api/agent` exposes merged fields and ordered permissions. The private server's `openapi.json` documents `/api/command` as a registry and the experimental instructions route as API-managed session entries; the observed command result contains only a name. Effective command body, ambient instruction injection, actual permission enforcement and LSP effect remain unobserved. No model self-report is treated as evidence. |

The gate script retained both matching-source positive controls before evaluating outputs. It did not run bounded negative assertions for gate scenarios, so none are claimed for that script. The skill results are a focused fixture, not the full runtime acceptance suite. `gates/openapi.json` is the private server's actual schema.

## Subsequent Oracle diagnostic

The separate diagnostic command exited **1**, with **39 passes and 2 failures**, as reported in `/tmp/opencode/v6-diagnosis/matrix.hMCEqYw5/matrix.log`. The retained script is `/tmp/opencode/v6-diagnosis/matrix.hMCEqYw5/matrix.py`; it takes the matrix output directory and worktree as arguments and requires a dedicated PID/network namespace. The exact outer shell invocation is not recorded in the supplied artifacts, so it is not reconstructed as an observed command.

The two failures are mismatches between the previous test expectations and native OpenCode precedence, **not an OpenCode fault**: the shipped 5.x fixture selected the global copy in the nested directory, and candidate B with the explicit project skill entry retained selected the `.agents/skills` copy at the root rather than the expected override. The matrix tested shipped config minus plugins; its other A/B cells are observations, not authorization to alter project config. See `matrix.log` lines 1–11 and `main/snapshots.json`.

Additional bounded observations from that diagnostic:

- **Commands:** recorded user-message bodies demonstrate global/project/nearer command selection for the tested root and nested locations (`matrix.log` lines 24–36; `main/commands.json`). The sessions report `provider.no-route`; no assistant response or model delivery is established.
- **Permissions:** the tested evaluator returned decisions for global, project, conflict and skill cases (`matrix.log` lines 12–19). Registry listing of an excluded skill persisted. These are decision results, not proof of actual tool enforcement or model-visible hiding.
- **Default and XDG roots:** the isolated probes reported and discovered their selected roots at root and nested, observed the competing root absent for 15 seconds, and removed their probe leaves (`matrix.log` lines 38–51; `default.strace`, `custom.strace`). These are bounded fixture results, not an implemented production root probe. Trace claims are confined to the events and exceptions recorded in that log.

Neither these results nor config acceptance establish global-rule delivery to a model, LSP functionality, or actual tool enforcement. No fake provider was used for such proof.

## Required next action

**T2 remains blocked.** Reconcile the proposed amended spec and plan with the user's clarification, obtain the applicable independent reviews and human confirmations, then follow the newly approved plan. No old gate is retroactively marked PASS, and no further model-credential or fake-provider run is implied by this record.

No model calls, credential copies, real-home writes, feature implementation, commits, publication, full suite, or shared-service control occurred.
