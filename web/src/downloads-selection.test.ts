import { describe, expect, it } from "vitest";
import type { Download, DownloadBulkResponse } from "./types";
import {
  chunk,
  eligible,
  queuePositions,
  sectionOf,
  selectionCounts,
  summarizeBulk,
} from "./downloads-selection";

const job = (over: Partial<Download> = {}): Download => ({
  id: "job",
  title: "Film",
  status: "queued",
  target: "Film/Film.mkv",
  received: 0,
  speed: 0,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  pending: false,
  order: 0,
  ...over,
});

describe("downloads-selection", () => {
  it("maps every status and pause reason to one section", () => {
    expect(sectionOf(job({ status: "failed" }))).toBe("attention");
    expect(sectionOf(job({ status: "paused", pauseReason: "permission" }))).toBe("attention");
    expect(sectionOf(job({ status: "checking" }))).toBe("active");
    expect(sectionOf(job({ status: "downloading" }))).toBe("active");
    expect(sectionOf(job({ status: "queued" }))).toBe("queued");
    expect(sectionOf(job({ status: "waiting" }))).toBe("queued");
    expect(sectionOf(job({ status: "paused" }))).toBe("paused");
    for (const pauseReason of ["user", "library", "storage", "schedule"] as const) {
      expect(sectionOf(job({ status: "paused", pauseReason }))).toBe("paused");
    }
    expect(sectionOf(job({ status: "completed" }))).toBe("completed");
  });

  it("applies the action eligibility table", () => {
    const window = { start: "01:00", end: "07:00", open: false, timeZone: "Europe/Prague" };
    expect(eligible.now(job(), window)).toBe(true);
    expect(eligible.now(job({ windowExempt: true }), window)).toBe(false);
    expect(eligible.now(job({ status: "paused", pauseReason: "schedule" }), { ...window, open: true })).toBe(true);
    for (const status of ["queued", "waiting", "checking", "downloading"] as const) {
      expect(eligible.pause(job({ status }))).toBe(true);
    }
    expect(eligible.pause(job({ status: "paused" }))).toBe(false);
    expect(eligible.resume(job({ status: "paused" }))).toBe(true);
    expect(eligible.resume(job({ status: "paused", pauseReason: "user" }))).toBe(true);
    expect(eligible.resume(job({ status: "paused", pauseReason: "permission" }))).toBe(true);
    for (const pauseReason of ["library", "storage", "schedule"] as const) {
      expect(eligible.resume(job({ status: "paused", pauseReason }))).toBe(false);
    }
    expect(eligible.retry(job({ status: "failed" }))).toBe(true);
    expect(eligible.retry(job({ status: "paused" }))).toBe(false);
    expect(eligible.move(job({ status: "checking" }), true)).toBe(false);
    expect(eligible.move(job({ status: "downloading" }), true)).toBe(false);
    expect(eligible.move(job({ status: "completed" }), true)).toBe(false);
    expect(eligible.move(job({ status: "queued" }), true)).toBe(true);
    expect(eligible.move(job({ status: "queued" }), false)).toBe(false);
  });

  it("ranks only queued and waiting jobs by order", () => {
    const positions = queuePositions([
      job({ id: "done", status: "completed", order: 0 }),
      job({ id: "third", status: "queued", order: 30 }),
      job({ id: "first", status: "waiting", order: 10 }),
      job({ id: "second", status: "queued", order: 20 }),
    ]);
    expect([...positions]).toEqual([["first", 1], ["second", 2], ["third", 3]]);
  });

  it("splits a large id list into 500, 500 and 201", () => {
    const chunks = chunk(Array.from({ length: 1201 }, (_, index) => String(index)), 500);
    expect(chunks.map((items) => items.length)).toEqual([500, 500, 201]);
  });

  it("sums several bulk responses", () => {
    const response = (applied: number, skipped: number, failed: number, notFound: number): DownloadBulkResponse => ({
      applied, skipped, failed, notFound, results: [{ id: String(applied), outcome: "applied" }],
    });
    expect(summarizeBulk([response(2, 1, 0, 1), response(3, 0, 2, 0)])).toEqual({
      applied: 5,
      skipped: 1,
      failed: 2,
      notFound: 1,
      results: [
        { id: "2", outcome: "applied" },
        { id: "3", outcome: "applied" },
      ],
    });
  });

  it("counts the selected jobs eligible for each action", () => {
    const jobs = [
      job({ id: "queued" }),
      job({ id: "running", status: "downloading" }),
      job({ id: "paused", status: "paused", pauseReason: "user" }),
      job({ id: "library", status: "paused", pauseReason: "library" }),
      job({ id: "failed", status: "failed" }),
      job({ id: "completed", status: "completed" }),
    ];
    expect(selectionCounts(jobs, new Set(["queued", "running", "paused", "library", "failed", "completed"]), true, null)).toEqual({
      selected: 6,
      pause: 2,
      resume: 1,
      retry: 1,
      move: 4,
    });
  });
});
