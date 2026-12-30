'use strict';

const { appendFileSync } = require('node:fs');

const QUEUE_ONLY = new Set(['queued', 'waiting', 'pending', 'requested']);
const isQueued = item => QUEUE_ONLY.has(item.status) && item.conclusion === null;
const isCancelled = item => item.status === 'completed' && item.conclusion === 'cancelled';

function hasNoRunner(job) {
  // Queued GitHub jobs get a started_at and runner ID 0. Some unassigned
  // jobs instead have null. Actual assignment or step execution stops fallback.
  return (job.runner_id === null || job.runner_id === 0) && (job.runner_name === null || job.runner_name === '') &&
    (job.steps === undefined || (Array.isArray(job.steps) && job.steps.every(step =>
      step && step.started_at == null && (step.status === 'queued' ||
        (step.status === 'completed' && ['cancelled', 'skipped'].includes(step.conclusion))))));
}

// Cancellation and subsequent checks cannot be atomic with GitHub starting a job.
async function watch({ api, branch, sha, now = Date.now, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), waitMs = 600000, pollMs = 15000 }) {
  try {
    let id;
    // 'ready': act on it; 'wait': look again; 'stop': no fallback.
    const check = async cancelling => {
      if (await api.head(branch) !== sha) return 'stop';
      const run = await api.latest(branch);
      if (run !== null && (!Number.isSafeInteger(run.id) || run.id <= 0 || typeof run.head_sha !== 'string')) return 'stop';
      // GitHub can briefly list no run, or the previous push's run, before it lists this one.
      if (run === null || run.head_sha !== sha) return id === undefined ? 'wait' : 'stop';
      if (run.run_attempt !== 1 || (id !== undefined && id !== run.id)) return 'stop';
      if (!isQueued(run) && !(cancelling && isCancelled(run))) return 'stop';
      id = run.id;
      const jobs = await api.jobs(id);
      const cancelled = cancelling && isCancelled(run);
      const unstarted = Array.isArray(jobs) && jobs.every(job => {
        if (!job || typeof job !== 'object') return false;
        const skipped = job.status === 'completed' && job.conclusion === 'skipped';
        if (skipped && job.name === 'release-proof') return true;
        // GitHub may skip a downstream job after cancelling its prerequisite.
        return hasNoRunner(job) && (isQueued(job) || (cancelled && (skipped || isCancelled(job))));
      });
      if (!unstarted) return 'stop';
      // A queued run may take a short time to reach completed/cancelled.
      return cancelling && (!cancelled || jobs.some(isQueued)) ? 'wait' : 'ready';
    };
    const deadline = now() + waitMs;
    while (now() < deadline) {
      if (await check(false) === 'stop') return false;
      await sleep(Math.min(pollMs, deadline - now()));
    }
    // Cancel straight after a fresh look at the branch, the run and its jobs.
    if (await check(false) !== 'ready' || await api.head(branch) !== sha || !await api.cancel(id)) return false;
    const confirmDeadline = now() + 30000;
    do {
      const state = await check(true);
      if (state !== 'wait') return state === 'ready';
      await sleep(Math.min(pollMs, confirmDeadline - now()));
    } while (now() < confirmDeadline);
  } catch {
    // Fail closed without printing API response bodies or credentials.
  }
  return false;
}

function githubApi({ token, repository, apiUrl }) {
  if (!token || !/^[^/]+\/[^/]+$/.test(repository) || !apiUrl) throw new Error('Missing GitHub configuration');
  const base = `${apiUrl}/repos/${repository}`;
  async function request(path, method = 'GET') {
    const response = await fetch(base + path, {
      method,
      headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' },
      signal: AbortSignal.timeout(15000),
    });
    if (method === 'POST') return response.status === 202;
    if (!response.ok) throw new Error('GitHub API request failed');
    return response.json();
  }
  return {
    async head(branch) {
      const data = await request(`/branches/${encodeURIComponent(branch)}`);
      if (!/^[a-f0-9]{40}$/i.test(data?.commit?.sha || '')) throw new Error('Malformed branch');
      return data.commit.sha;
    },
    async latest(branch) {
      const data = await request(`/actions/workflows/test.yml/runs?event=push&branch=${encodeURIComponent(branch)}&per_page=1&page=1`);
      const runs = data?.workflow_runs, total = data?.total_count;
      if (!Array.isArray(runs) || !Number.isSafeInteger(total) || total < 0 || runs.length !== Math.min(total, 1)) throw new Error('Malformed runs');
      if (total === 0) return null;
      const run = runs[0];
      if (run?.event !== 'push' || run.head_branch !== branch) throw new Error('Unexpected run');
      return run;
    },
    async jobs(id) {
      const jobs = [];
      for (let page = 1; page <= 10; page++) {
        const data = await request(`/actions/runs/${id}/attempts/1/jobs?per_page=100&page=${page}`);
        if (!Array.isArray(data?.jobs) || !Number.isSafeInteger(data.total_count) || data.total_count < 0 || data.jobs.length > 100) throw new Error('Malformed jobs');
        jobs.push(...data.jobs);
        if (jobs.length === data.total_count) return jobs;
        if (jobs.length > data.total_count || data.jobs.length < 100) throw new Error('Incomplete jobs');
      }
      throw new Error('Jobs pagination limit');
    },
    cancel(id) { return request(`/actions/runs/${id}/cancel`, 'POST'); },
  };
}

if (require.main === module) {
  (async () => {
    let allowed = false;
    try {
      const { GH_TOKEN, REPOSITORY, API_URL, BRANCH, SHA } = process.env;
      if (!BRANCH || !/^[a-f0-9]{40}$/i.test(SHA || '')) throw new Error('Missing push');
      allowed = await watch({ api: githubApi({ token: GH_TOKEN, repository: REPOSITORY, apiUrl: API_URL }), branch: BRANCH, sha: SHA });
    } catch { /* Fail closed. */ }
    appendFileSync(process.env.GITHUB_OUTPUT, `fallback=${allowed}\n`);
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## Blacksmith fallback\n${allowed ? 'Fallback authorized.' : 'Fallback not authorized.'}\n\nOn dev only: 4-vCPU x64 Linux and Windows test suites; 2-vCPU watcher and short jobs, including one native Linux ARM check. Test jobs may wait up to 24 hours for spare capacity; the watcher does not use flex. No macOS or Windows ARM coverage. Release proof is not run on pushes.\n`);
  })().catch(() => { process.exitCode = 1; });
}

module.exports = { watch };
