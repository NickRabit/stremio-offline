// Starts a run again when GitHub had no machine for its job. Such a job ends after about sixteen
// minutes without a single step, and nothing is wrong with the code. A run with any other failure
// is left alone. See .github/workflows/retry-lost-runners.yml.
import { execFileSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";

/** The first attempt counts. GitHub itself allows fifty. */
export const MAX_ATTEMPTS = 8;
const NO_MACHINE = /job was not acquired by Runner/i;
const FINE = new Set(["success", "skipped", "neutral"]);

/**
 * What to do with a run: `wait` until it ends, `rerun` it, or `stop` with the reason.
 * @param annotationsOf the messages GitHub left on a job
 */
export async function decide(run, jobs, annotationsOf, isSuperseded) {
  if (run.status !== "completed") return { action: "wait" };
  const failed = jobs.filter((job) => !FINE.has(job.conclusion));
  if (!failed.length) return { action: "stop", reason: "nothing failed" };
  for (const job of failed) {
    // A job that got a machine has steps, so nothing it printed is read as GitHub's own message.
    const lost = !job.steps?.length && (await annotationsOf(job)).some((message) => NO_MACHINE.test(message));
    if (!lost) return { action: "stop", reason: `"${job.name}" ended for another reason` };
  }
  if (run.run_attempt >= MAX_ATTEMPTS) return { action: "stop", reason: `no machine in ${run.run_attempt} attempts`, gaveUp: true };
  // An older run of a pull request or of main shares a concurrency group with the newer one: it would
  // cancel it, or take the Mac it waits for.
  if (await isSuperseded(run)) return { action: "stop", reason: "a newer run took its place" };
  return { action: "rerun", jobs: failed.map((job) => job.name) };
}

/** Follows one run until it is done. A rerun made with the workflow's own token starts no new
 *  workflow when it ends, so this one has to stay and look. */
export async function follow(api, { pause = () => sleep(60_000), log = console.log } = {}) {
  let refused = 0;
  let started = 0;
  for (;;) {
    let step;
    try {
      const run = await api.run();
      // GitHub shows the finished attempt for a moment after a new one was asked for.
      step = run.run_attempt < started ? { action: "wait" }
        : await decide(run, run.status === "completed" ? await api.jobs() : [], api.annotations, api.isSuperseded);
      if (step.action === "rerun") {
        await api.rerun();
        started = run.run_attempt + 1;
        log(`attempt ${started}: GitHub had no machine for ${step.jobs.join(", ")}`);
      }
      refused = 0;
    } catch (error) {
      refused += 1;
      log(`GitHub did not answer: ${error.message}`);
      if (refused >= 10) throw error;
      step = { action: "wait" };
    }
    if (step.action === "stop") {
      log(step.reason);
      return !step.gaveUp;
    }
    await pause();
  }
}

export function github(repository, id, call) {
  const get = (path) => JSON.parse(call([`repos/${repository}/${path}`]));
  return {
    run: async () => get(`actions/runs/${id}`),
    jobs: async () => get(`actions/runs/${id}/jobs?per_page=100`).jobs,
    annotations: async (job) => get(`check-runs/${job.id}/annotations`).map(({ message }) => message),
    isSuperseded: async (run) => {
      // Runs started by hand are each for something else, though all of them are on main.
      if (!["pull_request", "push"].includes(run.event)) return false;
      const query = new URLSearchParams({ branch: run.head_branch, event: run.event, per_page: "20" });
      const { workflow_runs: runs } = get(`actions/workflows/${run.workflow_id}/runs?${query}`);
      return runs.some((other) => other.run_number > run.run_number
        && other.head_repository?.full_name === run.head_repository?.full_name);
    },
    rerun: async () => { call(["-X", "POST", `repos/${repository}/actions/runs/${id}/rerun-failed-jobs`]); },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const id = process.argv[2] ?? "";
  if (!/^\d+$/.test(id)) throw new Error("usage: retry-lost-runners.mjs <run id>");
  const call = (args) => execFileSync("gh", ["api", ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (!await follow(github(process.env.GITHUB_REPOSITORY, id, call))) {
    console.error("::error::GitHub never had a machine for this run. Start it again later with \"Re-run failed jobs\".");
    process.exitCode = 1;
  }
}
