---
name: bkt-cli
description: Manage Bitbucket pull requests, repositories, and pipelines from the command line using the bkt CLI. Use when the user asks about Bitbucket PRs, repos, branches, or pipelines.
---

# Bitbucket CLI (bkt)

## Project context

Before project-specific operations, read the applicable `AGENTS.md` files (including the affected app or package), the project's `issue-tracker` skill and any `devops-config` or equivalent file if present, linked or not. Repository host, issue tracker and CI are separate roles (e.g. Bitbucket repository, Jira issues); use the right tool for each. If sources disagree, ask; never silently take the nearest. With no project context, give generic help; act on a target the user names only as session permissions allow, otherwise ask for it. Never reuse another project's values.

For Bitbucket Cloud and Data Center, using [bkt](https://github.com/avivsinai/bitbucket-cli) ([install](https://github.com/avivsinai/bitbucket-cli#installation)) when Bitbucket MCP tools are unavailable or failing, or for batch work. Some commands differ between Cloud and Data Center; check `bkt <command> --help`. Commands below follow bkt 0.47 documentation.

Bitbucket has no issues (Cloud removed them, Data Center never had them): use the project's configured tracker.

**Remote writes** (create, edit, comment, resolve, transition, merge, close, delete, push, run) need a user request or an accepted step that covers them; reading does not.

## Authentication and context

Log in, then create and activate a context before anything else.

```bash
bkt auth login https://bitbucket.mycorp.example --web-token        # Data Center
bkt auth login https://bitbucket.org --kind cloud --web            # Cloud
bkt context create dc --host bitbucket.mycorp.example --project ABC --set-active
bkt context create cloud --host api.bitbucket.org --workspace myteam --set-active
bkt context list
bkt auth status
```

Do not pass tokens in command-line arguments (history and process listings expose them); use an independently verified interactive or credential-store method documented by bkt.

Environment overrides: `BKT_TOKEN` (bypasses the keyring), `BKT_HOST`, `BKT_USERNAME`, `BKT_PROJECT`, `BKT_WORKSPACE`, `BKT_REPO`, `BKT_CONFIG_DIR`, `BKT_HTTP_DEBUG=1`.

## Pull requests

```bash
bkt pr list --state OPEN --limit 20 --json --jq '.'   # also MERGED, DECLINED; `--json` takes no field list, filter with `--jq`
bkt pr create --title "..." --source feature/x --target main --reviewer alice --description "..."
bkt pr view 42 --json --jq '.'
bkt pr checks 42 --wait --timeout 5m
bkt pr comments 42 --details
bkt pr comments resolve 42 <thread-id>     # also reopen; top-level comment ID; only addressed and verified
bkt pr comments delete 42 <thread-id>      # destructive
bkt pr merge 42 --message "..."
bkt pr decline 42 --comment "..."
```

`--project` and `--repo` target another repository.

## Other

```bash
bkt repo list --workspace myteam          # also view, clone <repo> --ssh, browse
bkt repo create name --project DATA       # Cloud: --workspace w --cloud-project KEY
bkt branch list                           # branch create release/1.9 --from main (Data Center)
bkt perms repo list --project DATA --repo r   # Data Center
bkt webhook create --name CI --url https://... --event repo:refs_changed
bkt pipeline run --workspace w --repo r --ref main --var ENV=staging
bkt status pipeline {uuid}                # also: bkt status rate-limit
bkt api /repositories/myteam --param pagelen=50   # --field or --input sends a POST
bkt extension install <git-url>           # runs third-party code: confirm the source first
bkt extension exec <name> -- --flag=1
```
