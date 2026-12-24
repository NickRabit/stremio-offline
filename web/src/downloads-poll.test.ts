import { describe, expect, it } from "vitest";
import { mergeUnfinished, sameJobs } from "./downloads-poll";
import type { Download } from "./types";

const job = (id: string, status: Download["status"], order: number, received = 0): Download =>
  ({ id, title: id, status, order, received, speed: 0, target: "", createdAt: "2026-01-01T00:00:00Z" }) as Download;

describe("mergeUnfinished", () => {
  const done = job("done", "completed", 0);
  const failed = job("failed", "failed", 1);
  const running = job("running", "downloading", 2, 10);

  it("keeps the finished rows and takes the running ones from the answer", () => {
    const next = job("running", "downloading", 2, 20);
    const added = job("added", "queued", 3);
    const merged = mergeUnfinished([done, failed, running], [next, added])!;
    expect(merged).toEqual([done, failed, next, added]);
    expect(merged[0]).toBe(done);
  });

  it("asks for the whole list once a running job is gone from the answer", () => {
    expect(mergeUnfinished([done, running], [])).toBeNull();
    expect(mergeUnfinished([done, job("paused", "paused", 2)], [])).toBeNull();
  });

  it("moves a failed job that was tried again out of the finished ones", () => {
    const again = job("failed", "queued", 1);
    expect(mergeUnfinished([done, failed], [again])).toEqual([done, again]);
  });

  it("needs no whole list while nothing runs", () => {
    expect(mergeUnfinished([done, failed], [])).toEqual([done, failed]);
  });
});

it("sameJobs tells a changed row and a changed length", () => {
  const rows = [job("a", "completed", 0), job("b", "downloading", 1, 5)];
  expect(sameJobs(rows, rows.map((row) => ({ ...row })))).toBe(true);
  expect(sameJobs(rows, [rows[0]!, job("b", "downloading", 1, 6)])).toBe(false);
  expect(sameJobs(rows, [rows[0]!])).toBe(false);
});
