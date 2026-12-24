import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "./api";
import { StartReads } from "./start-reads";

describe("StartReads", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("asks again after a growing wait until an answer comes", async () => {
    const read = vi.fn().mockRejectedValueOnce(new Error("x")).mockRejectedValueOnce(new ApiError("x", 502)).mockResolvedValue("here");
    const apply = vi.fn(), missed = vi.fn();
    await new StartReads().run(read, apply, missed);
    expect(missed).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(read).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(3_999);
    expect(read).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(apply.mock.calls).toEqual([["here"]]);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(read).toHaveBeenCalledTimes(3);
  });

  it("stops at a refusal", async () => {
    const read = vi.fn().mockRejectedValue(new ApiError("x", 403));
    await new StartReads().run(read, vi.fn());
    await vi.advanceTimersByTimeAsync(300_000);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("drops an answer and a wait of the account before", async () => {
    const reads = new StartReads();
    let answer!: (value: string) => void;
    const apply = vi.fn(), failing = vi.fn().mockRejectedValue(new Error("x"));
    const late = reads.run(() => new Promise<string>((resolve) => { answer = resolve; }), apply);
    await reads.run(failing, apply);
    reads.reset();
    answer("somebody else's");
    await late;
    await vi.advanceTimersByTimeAsync(300_000);
    expect(apply).not.toHaveBeenCalled();
    expect(failing).toHaveBeenCalledTimes(1);
  });
});
