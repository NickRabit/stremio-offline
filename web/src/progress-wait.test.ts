import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { reserveProgressSave, resetProgressWaitsForTests, trackProgressSave, waitForProgressSaves } from "./progress-wait";

beforeEach(() => {
  vi.useFakeTimers();
  resetProgressWaitsForTests();
});

afterEach(() => {
  vi.useRealTimers();
  resetProgressWaitsForTests();
});

describe("waiting for a progress save", () => {
  it("ends when the last save is answered", async () => {
    let answer!: () => void;
    trackProgressSave(new Promise<void>((resolve) => { answer = resolve; }));
    let waited = false;
    const waiting = waitForProgressSaves().then(() => { waited = true; });
    await Promise.resolve();
    expect(waited).toBe(false);
    answer();
    await waiting;
    expect(waited).toBe(true);
  });

  it("waits for every save on its way", async () => {
    let first!: () => void;
    trackProgressSave(new Promise<void>((resolve) => { first = resolve; }));
    trackProgressSave(Promise.resolve());
    await Promise.resolve();
    await Promise.resolve();
    let waited = false;
    const waiting = waitForProgressSaves().then(() => { waited = true; });
    await Promise.resolve();
    expect(waited).toBe(false);
    first();
    await waiting;
    expect(waited).toBe(true);
  });

  it("waits while a live player still owns its final save", async () => {
    const handOver = reserveProgressSave();
    let waited = false;
    const waiting = waitForProgressSaves().then(() => { waited = true; });
    await Promise.resolve();
    expect(waited).toBe(false);
    let answer!: () => void;
    trackProgressSave(new Promise<void>((resolve) => { answer = resolve; }));
    handOver();
    await Promise.resolve();
    expect(waited).toBe(false);
    answer();
    await waiting;
    expect(waited).toBe(true);
  });

  it("ends when the save fails", async () => {
    trackProgressSave(Promise.reject(new Error("offline")));
    await expect(waitForProgressSaves()).resolves.toBeUndefined();
  });

  it("gives up after four seconds", async () => {
    trackProgressSave(new Promise<void>(() => undefined));
    let waited = false;
    const waiting = waitForProgressSaves().then(() => { waited = true; });
    await vi.advanceTimersByTimeAsync(3_999);
    expect(waited).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await waiting;
    expect(waited).toBe(true);
  });
});
