import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parse } from "yaml";
import { decide, follow, github, MAX_ATTEMPTS } from "./retry-lost-runners.mjs";

const LOST = "The job was not acquired by Runner of type hosted even after multiple attempts";
const run = (overrides = {}) => ({ status: "completed", conclusion: "failure", run_attempt: 1, event: "push", ...overrides });
const lost = { id: 1, name: "desktop", conclusion: "cancelled", steps: [] };
const fine = { id: 2, name: "android", conclusion: "success", steps: [{}] };
const says = (message) => async () => [message];
const newest = async () => false;

test("a job that never got a machine is started again, with what waited for it", async () => {
  const jobs = [fine, lost, { id: 3, name: "release-macos", conclusion: "skipped", steps: [] }];
  assert.deepEqual(await decide(run(), jobs, says(LOST), newest), { action: "rerun", jobs: ["desktop"] });
});

test("any other failure is left alone, even beside a lost job", async () => {
  const broken = { id: 4, name: "windows", conclusion: "failure", steps: [{}] };
  for (const jobs of [[broken], [lost, broken], [{ ...lost, steps: [{}] }]]) {
    assert.equal((await decide(run(), jobs, says(LOST), newest)).action, "stop");
  }
  assert.equal((await decide(run(), [lost], says("Canceling since a higher priority waiting request exists"), newest)).action, "stop");
  assert.equal((await decide(run(), [fine], says(LOST), newest)).action, "stop");
});

test("it waits for a run to end, gives up after the last attempt and lets a newer run be", async () => {
  assert.equal((await decide(run({ status: "queued" }), [], says(LOST), newest)).action, "wait");
  const last = await decide(run({ run_attempt: MAX_ATTEMPTS }), [lost], says(LOST), newest);
  assert.deepEqual([last.action, last.gaveUp], ["stop", true]);
  assert.equal((await decide(run(), [lost], says(LOST), async () => true)).action, "stop");
});

/** GitHub with `misses` attempts that get no machine before one does. */
function stage(misses, { stale = 0, broken = 0 } = {}) {
  const state = { attempt: 1, reruns: 0, stale: 0, broken };
  return {
    state,
    run: async () => {
      if (state.broken > 0) { state.broken -= 1; throw new Error("HTTP 502"); }
      if (state.stale > 0) { state.stale -= 1; return run({ run_attempt: state.attempt - 1 }); }
      return run({ run_attempt: state.attempt });
    },
    jobs: async () => [state.attempt > misses ? fine : lost],
    annotations: says(LOST),
    isSuperseded: newest,
    rerun: async () => {
      if (state.stale > 0) throw new Error("started again before the last start showed");
      state.reruns += 1; 
      state.attempt += 1;
      state.stale = stale;
    },
  };
}
const quiet = { pause: async () => {}, log: () => {} };

test("a run is followed until it gets a machine, and each miss starts it once", async () => {
  for (const options of [{}, { stale: 2 }, { broken: 3 }]) {
    const lines = [];
    const api = stage(2, options);
    assert.equal(await follow(api, { ...quiet, log: (line) => lines.push(line) }), true);
    assert.equal(api.state.reruns, 2);
    assert.equal(lines.filter((line) => /did not answer/.test(line)).length, options.broken ?? 0, lines.join("\n"));
  }
});

test("it stops with a failure when there never is a machine or GitHub stays silent", async () => {
  const api = stage(Infinity);
  assert.equal(await follow(api, quiet), false);
  assert.equal(api.state.reruns, MAX_ATTEMPTS - 1);
  await assert.rejects(follow(stage(1, { broken: Infinity }), quiet), /502/);
});

test("only the lost jobs are started again, never the whole run", async () => {
  const calls = [];
  await github("o/r", "9", (args) => { calls.push(args); return ""; }).rerun();
  assert.deepEqual(calls, [["-X", "POST", "repos/o/r/actions/runs/9/rerun-failed-jobs"]]);
});

test("only a newer run of the same branch takes the place of a run", async () => {
  const mine = { ...run({ event: "pull_request" }), workflow_id: 7, run_number: 5, head_branch: "a&b", head_repository: { full_name: "o/r" } };
  const asked = [];
  const answer = (runs) => github("o/r", "9", (args) => { asked.push(args[0]); return JSON.stringify({ workflow_runs: runs }); });
  assert.equal(await answer([mine]).isSuperseded(mine), false);
  assert.match(asked[0], /workflows\/7\/runs\?branch=a%26b&event=pull_request/);
  assert.equal(await answer([{ ...mine, run_number: 6 }]).isSuperseded(mine), true);
  assert.equal(await answer([{ ...mine, run_number: 6, head_repository: { full_name: "x/r" } }]).isSuperseded(mine), false);
  const pushed = { ...mine, event: "push", head_branch: "main" };
  assert.equal(await answer([{ ...pushed, run_number: 6 }]).isSuperseded(pushed), true);
  assert.equal(await answer([{ ...pushed, run_number: 6 }]).isSuperseded({ ...pushed, event: "workflow_dispatch" }), false);
});

test("the workflow follows every workflow that needs a Mac and can do nothing but start runs", () => {
  const read = (name) => parse(readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), "utf8"));
  const retry = read("retry-lost-runners.yml");
  const names = ["release.yml", "testflight.yml", "apple.yml", "desktop-package-mac.yml"].map((file) => read(file).name);
  assert.deepEqual([...retry.on.workflow_run.workflows].sort(), names.sort());
  assert.deepEqual(retry.jobs.retry.permissions, { actions: "write", checks: "read", contents: "read" });
});
