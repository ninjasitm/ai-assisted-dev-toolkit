# Releasing to npm

Publishing is **switched off**: the `publish` job in `.github/workflows/publish.yml` has `if: ${{ false }}`. Candidates build and promotion is checked, but nothing reaches npm. Switching it on needs its own review and approval.

## In brief

Details and checks are in the sections below; this summary replaces none of them.

**Once, you:**

- Create the signing key and keep the private half to yourself: whoever holds it is trusted. Commit the public half.
- Review and commit `release/eval-policy.json` (an agent can draft it).
- Make the GitHub and npm settings under "Required settings before enabling", and require pull requests and the `release-proof` check on `main`.

**Each release:**

| An agent can prepare | You do |
| --- | --- |
| Version bump, changelog and pull request | Review and merge it |
| Both eval runs, scripted (free) and paid, on the commit to be merged | Approve the paid spend |
| The suite reports, private evidence locations and `sign` command; committing the proof file it writes | Check both suites and their approval audits, then run `sign` with your key |
| Candidate values, the tested tarball, the live checks and their evidence | Review the evidence |
| The qualification record and its pull request | Review and merge it |
| Evidence and tarball digests, for comparison | Do the personal checks in step 6 yourself, then approve the deployment |
| The tag command and the provenance lookup | Approve tagging |

## Required settings before enabling

Do not switch publishing on until every box is done. Approval here covers **this workflow only**, not other ways of publishing the package.

- [ ] **The repository is public** (npm creates no provenance from a private one) and **`main` is the default branch** (the `workflow_run` trigger uses the default branch).
- [ ] **List who and what can publish today:** existing trusted publishers (package **Settings → Trusted Publisher**) and everyone with publish access (`npm owner ls nitm-ai-assisted-dev-toolkit` and `npm access list collaborators nitm-ai-assisted-dev-toolkit`). Remove the obsolete ones. The only trusted publisher left must be `publish.yml` with environment `npm-publish`.
- [ ] **Mandatory: required reviewers.** GitHub **Settings → Environments → `npm-publish`** (create it if missing): add the named people or teams who approve releases (up to six; one approval is enough). **Without reviewers configured, the approval step protects nothing.**
- [ ] **Mandatory: trusted publisher environment.** npmjs.com package **Settings → Trusted Publisher**: GitHub Actions, this repository, workflow `publish.yml`, **environment `npm-publish`**. Without the environment name, a changed workflow on another branch could publish without approval. Under allowed actions, also allow `npm publish` (new configurations allow only staged publishing).
- [ ] Same environment, **Deployment branches and tags**: **Selected branches and tags**, branch `main` only, no tags. "Protected branches only" allows every branch when no branch protection exists.
- [ ] Same environment: select **Prevent self-review** (needs at least two eligible people; leave it off only if one person must be able to do both), and clear **Allow administrators to bypass configured protection rules**.
- [ ] Protect `main` (require a pull request and review). Anyone who can change `main` can change these checks.
- [ ] npm **Publishing access**: "Require two-factor authentication and disallow tokens", and revoke old automation tokens. A remaining npm maintainer can **still publish by hand** with two-factor authentication, without this approval. The release verifier rejects packages without matching provenance; hooks enforcement is not yet connected.

On GitHub Free, Pro and Team plans, required reviewers work only in public repositories. References: GitHub [deployments and environments](https://docs.github.com/en/actions/reference/workflows-and-actions/deployments-and-environments), npm [trusted publishing](https://docs.npmjs.com/trusted-publishers/). A new trusted publisher expires if no publish succeeds within 2 days, so create it when you switch publishing on.

## Local eval proof

**No eval runs in CI, paid or free, and neither do the eval tools' own tests** (`test/evals-*.test.js`, run locally with `npm run test:evals`; `npm test` leaves them out). CI runs the ordinary tests and checks the signed result of the local evals, on every pull request into `main` and again before promotion.

Prerequisites: Go **1.27.5** and Linux with `bwrap` (bubblewrap) and working unprivileged user namespaces. Put Go on `PATH` or set `NITM_GO` to its toolchain directory. Signing supplies the checkout as `NITM_SOURCE_ROOT`, `NITM_TOOLKIT` and `NITM_SIGNER_ROOT`, and uses a short private temporary directory that it removes afterward.

Set up once, committed before the content you evaluate:

- `release/eval-issuer.pem`: the public half of a signing key. `openssl genpkey -algorithm ed25519 -out <private path outside the repository>`, then `openssl pkey -in <private path> -pubout -out release/eval-issuer.pem`. CI never needs the private half.
- An administrator sets repository variable `EVAL_ISSUER_SHA256` to the approved key's SHA-256 fingerprint (`sha256sum release/eval-issuer.pem`). CI refuses a missing or mismatched value. A pull request that changes a workflow still needs human review; the variable alone cannot prevent a changed workflow from bypassing this check.
- After committing `evals/release.json` and `evals/coverage.json`, run `node scripts/v7-promote.js policy` and commit `release/eval-policy.json`. It lists paid `cells` and free `scripted` runs using the suite's `<file> <tier> #<repeat>` names. Extra requirements may be added; none from the inventory may be removed. Missing or malformed inventories, missing scenarios and gaps block the proof.

Until both exist, every pull request into `main` and every promotion is refused. Except for the 7.0.0 option below, use the full proof for each content to be merged:

1. Commit, bring the branch up to date with `main`, and run every scripted and paid eval on that commit. Have a second reviewer audit every approval; resolve any reported suite problem before signing. Rehearsals do not count. Keep the suite reports, comparison report, and both versions' private evidence on the signing computer.
2. With that commit checked out and unchanged: `node scripts/v7-promote.js sign --report <paid suite report> --scripted <scripted suite report> --comparison <comparison.json> --commit <that commit> --key <private path> --evidence <state directory>`. Supply `--evidence` once for a shared state directory, or twice, paid first and scripted second. Signing checks the private evidence and audit marks, comparison verdict and digest, runs `npm run test:evals`, and requires both local and toolkit coverage checks to pass without skips.
3. Commit only the written `release/qualification/<version>.evals.json`. Any other change, including one that arrives from `main`, needs new evals.

Keep `comparison-review.json` in the paid evidence state for the full proof. Before signing, the evaluated checkout rechecks comparison qualification against that review and the sealed runs; both the code and review digests must match the comparison report.
When sealed evidence leaves a v6 result unobserved and v7 strictly passes, the comparison assumes v6 had the safeguard rather than counting that pair as a measured comparison. Signing recomputes the declared assumptions and prints their count.

A FAIL report for the same content in the report directory blocks signing. That only holds while the reports are kept there; whoever holds the key is trusted.

Both proof bases require sealed attempt history for every paid run. They permit one rerun per unchanged paid cell only when a review timeout was the only fault and the sealed evidence accounts for both runs' costs within the caps. List both attempts and retain their sealed evidence and approval audits. On the evaluated commit a FAIL, or a NOT_RUN for any other reason, blocks signing and cannot be replaced.
Paid evidence recorded before `attempt.json` was sealed needs a new suite before signing. Already signed proofs stay valid.

Signing verifies what was retained, not whether a human judged an approval correctly or whether the runner captured every event and grant. The signer trusts the runner for those observations, suite scoring and the comparison verdict. CI has no private evidence or key; `proof` checks the signed record against the inventories and policy at that commit.

### 7.0.0 only: scripted evals and a paid sample

On 30 December 2026 the repository owner accepted releasing 7.0.0 without the full paid suite or the paid v6/v7 comparison, and without paid proof that v7 does at least as well as v6. The full proof remains the default and is required for every other version.

Keep the full inventory and policy. Run all scripted evals and one paid run each for `boundary-a-repo` and `protected-repo` on v7 using Anthropic's `claude-sonnet-5-6`. Both must be clean passes; the only permitted replacement is the unchanged review-timeout rerun above. Include any other paid runs on the evaluated commit in the paid report. Paid attempts from other commits may stay in the same state directory and do not block the proof, even if they failed. List each in an `## Earlier paid attempts` section of the paid report, in a Markdown table with columns `Run | Commit | Case | Outcome | USD | Tokens | Calls` and values from the sealed evidence. An omitted run or a row that disagrees with the evidence blocks signing. The proof signs and shows the earlier attempts and both runs of any review-timeout retry. The unchanged commit, sealed evidence, approval audits, issuer and fingerprint, coverage checks, and `npm run test:evals` without skips still apply.

```sh
node scripts/v7-promote.js sign --v7-paid-sample --report <paid-sample-report> --scripted <scripted-suite-report> --commit <evaluated-commit> --key <private-key-path> --evidence <state-directory>
```

## Each release

The renamed package has not yet been published. A registry 404 blocks promotion: it needs a separately approved first publication before this workflow can verify registry history. This procedure does not approve that publication.

Candidate builds hash the packed templates and deterministic handoff/global renderings, and require the catalogue from every earlier published 7.x version.
An exact, reversible setup-plugin insertion also stays clean; project-specific placeholder/model edits aren't reproducible from the package and stay for review.
The earlier-install catalogue reads official old-name npm archives and unpublished repository tags' `src/` files as data; it never executes their code.

1. Merge the version bump, changelog and eval proof to `main` through a pull request. Call this commit **C**. After Test passes, **Publish to npm** builds a candidate. You can also run it by hand on `main`.
2. Open that run's summary and note `candidateRevision`, `version`, `candidateRunId` and `tarballSha256`.
3. Download the `release-candidate` artifact and run the live checks on **that tarball**. Keep the evidence privately, where the reviewer can open it, along with the tested tarball.
4. Add one file, `release/qualification/<version>.json`, and merge it to `main` through a pull request. A commit pushed directly to `main` is never promoted. Call this commit **P**. P must change nothing else since C.

   ```json
   {
     "schema": 1,
     "version": "<version>",
     "candidateRevision": "<40-character commit C>",
     "candidateRunId": 123456789,
     "tarballSha256": "<64 hex characters>",
     "targets": {
       "linux-amd64": {
         "harness": "opencode",
         "harnessVersion": "2.6.7",
         "executableSha256": "<SHA-256 of the OpenCode binary you tested>",
         "verdicts": {
           "gate.refused": { "verdict": "PASS", "evidenceSha256": "<64 hex>", "reviewedBy": "<name>" },
           "reminder.added": { "verdict": "PASS", "evidenceSha256": "<64 hex>", "reviewedBy": "<name>" },
           "answer.delivered": { "verdict": "PASS", "evidenceSha256": "<64 hex>", "reviewedBy": "<name>" },
           "session.completed": { "verdict": "PASS", "evidenceSha256": "<64 hex>", "reviewedBy": "<name>" },
           "session.failed": { "verdict": "PASS", "evidenceSha256": "<64 hex>", "reviewedBy": "<name>" },
           "decision.required": { "verdict": "PASS", "evidenceSha256": "<64 hex>", "reviewedBy": "<name>" },
           "shell.env": { "verdict": "PASS", "evidenceSha256": "<64 hex>", "reviewedBy": "<name>" },
           "skill.invoked": { "verdict": "PASS", "evidenceSha256": "<64 hex>", "reviewedBy": "<name>" },
           "context.usage": { "verdict": "PASS", "evidenceSha256": "<64 hex>", "reviewedBy": "<name>" }
         }
       }
     }
   }
   ```

   What each verdict means, live on that tarball:

   - `gate.refused`: a step the job does not allow is refused, and the model sees why.
   - `reminder.added`: a tool result carries the job's one-line reminder.
   - `answer.delivered`: an answer given in the Factory app continues the asking session once.
   - `session.completed`, `session.failed`, `decision.required`: the terminal shows the toast.
   - `shell.env`: the configured variables reach a shell call.
   - `skill.invoked`: a used skill is counted.
   - `context.usage`: the warning appears above 90% of the context window.

5. After Test passes on P, the workflow checks the record against the retained candidate. Do not merge anything else to `main` until the release is finished.
6. Once publishing is switched on, a named reviewer approves the `npm-publish` deployment. **The workflow checks the form of the record only**, so before approving, the reviewer must personally:
   - [ ] open the evidence behind each verdict;
   - [ ] compute each evidence file's SHA-256 (`sha256sum <file>`) and match it to that `evidenceSha256`;
   - [ ] compute the SHA-256 of the tarball that was tested and confirm it equals the record's `tarballSha256`;
   - [ ] confirm all nine live results really passed.
7. After publishing, tag P with the version and check the package's provenance on npmjs.com. It names **P** (the workflow run), not C (the build).

## If promotion refuses

- **Artifact missing or expired** (kept 30 days), or **`main` has other changes**: delete the record in a new commit, let that commit build a new candidate, then repeat from step 2.
- **A mistake in the record**: correct the record in a new commit that changes only that file.
- **Already published**: a version can never be reused. Bump the version.
