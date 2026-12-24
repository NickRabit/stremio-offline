import { afterEach, describe, expect, it, vi } from "vitest";
import { releaseMediaElement, HLS_PLAYER_CONFIG, canRecoverDecode, ignoreHlsErrorDuringRestart, planDecodeRecovery, planSeek, recordDecodeRecover, recordMediaReset, watchDirectStart, watchRemuxStart, waitForSeekable, DIRECT_START_TIMEOUT_MS, endedByJump, playlistSeconds, reloadOnceListed } from "./player-hls";

describe("HLS_PLAYER_CONFIG", () => {
  it("keeps the forward buffer short enough that an 8x remux burst should not fill MSE", () => {
    expect(HLS_PLAYER_CONFIG.maxBufferLength).toBeLessThanOrEqual(30);
    expect(HLS_PLAYER_CONFIG.maxMaxBufferLength).toBeLessThanOrEqual(60);
    expect(HLS_PLAYER_CONFIG.maxBufferSize).toBeLessThanOrEqual(60 * 1000 * 1000);
  });

  it("keeps enough of a growing EVENT playlist behind its edge to survive startup", () => {
    expect(HLS_PLAYER_CONFIG.liveDurationInfinity).toBe(true);
    expect(HLS_PLAYER_CONFIG.liveSyncDurationCount).toBeGreaterThanOrEqual(3);
    expect(HLS_PLAYER_CONFIG.startOnSegmentBoundary).toBe(true);
    expect(HLS_PLAYER_CONFIG.testBandwidth).toBe(false);
  });
});

describe("ignoreHlsErrorDuringRestart", () => {
  it("swallows errors only while a seek or track switch is replacing the playlist", () => {
    expect(ignoreHlsErrorDuringRestart(true)).toBe(true);
    expect(ignoreHlsErrorDuringRestart(false)).toBe(false);
  });
});

describe("planSeek", () => {
  it("uses the current playlist for skips already converted", () => {
    expect(planSeek(5, 12)).toBe("native");
    expect(planSeek(11.4, 12)).toBe("native");
  });

  it("waits for FFmpeg on a short skip just ahead of the playlist", () => {
    expect(planSeek(10, 2)).toBe("wait");
    expect(planSeek(21.5, 2)).toBe("wait");
  });

  it("restarts conversion for a jump backward or far ahead", () => {
    expect(planSeek(-1, 12)).toBe("restart");
    expect(planSeek(40, 2)).toBe("restart");
  });
});

describe("waitForSeekable", () => {
  it("resolves once the playlist covers the target", async () => {
    let end = 2;
    const ok = waitForSeekable(() => end, 10, 1000, () => false, Date.now, async () => { end = 12; });
    await expect(ok).resolves.toBe(true);
  });

  it("stops when a newer seek supersedes the wait", async () => {
    const ok = await waitForSeekable(() => 2, 10, 1000, () => true, Date.now, async () => undefined);
    expect(ok).toBe(false);
  });
});

describe("reloadOnceListed", () => {
  const list = (segments: number) => "#EXTM3U\n#EXT-X-TARGETDURATION:10\n" + "#EXTINF:10.416667,\nseg.m4s\n".repeat(segments);
  const stream = (live = true) => {
    const details = { url: "/index-0.m3u8", live, requestScheduled: 9_999 };
    const starts: number[] = [];
    return { details, starts, levels: [{ details }], loadLevel: 0, startLoad: (position: number) => { starts.push(position); } };
  };

  it("adds up what a playlist lists", () => {
    expect(playlistSeconds(list(2))).toBeCloseTo(20.83, 2);
    expect(playlistSeconds("")).toBe(0);
  });

  it("sends hls.js for the playlist once, as soon as the place is listed", async () => {
    const hls = stream();
    const answers = [list(1), "", list(3)];
    await reloadOnceListed(hls, 21, () => 1.5, () => false, async () => answers.shift()!, async () => undefined);
    expect(answers).toEqual([]);
    expect(hls.details.requestScheduled).toBe(0);
    expect(hls.starts).toEqual([1.5]);
  });

  it("goes on after a playlist it could not read", async () => {
    const hls = stream();
    let reads = 0;
    await reloadOnceListed(hls, 5, () => 0, () => false, async () => { if (++reads === 1) throw new Error("offline"); return list(1); }, async () => undefined);
    expect(hls.starts).toEqual([0]);
  });

  it("leaves hls.js alone once the wait is over or the playlist is complete", async () => {
    const hls = stream();
    let over = false;
    await reloadOnceListed(hls, 5, () => 0, () => over, async () => { over = true; return list(1); }, async () => undefined);
    expect(hls.starts).toEqual([]);
    const complete = stream(false);
    await reloadOnceListed(complete, 5, () => 0, () => false, async () => list(1), async () => undefined);
    expect(complete.starts).toEqual([]);
  });
});

describe("endedByJump", () => {
  const end = { position: 3600, at: 10_250, duration: 3600, rate: 1 };
  it("tells a file cut short from one that played out", () => {
    expect(endedByJump({ position: 1200, at: 10_000 }, end)).toBe(true);
    expect(endedByJump({ position: 3599.8, at: 10_000 }, end)).toBe(false);
  });
  it("lets a late tick, a faster speed and a length a little too long pass", () => {
    expect(endedByJump({ position: 3000, at: 0 }, { ...end, at: 600_000 })).toBe(false);
    expect(endedByJump({ position: 3000, at: 0 }, { ...end, at: 300_000, rate: 2 })).toBe(false);
    expect(endedByJump({ position: 3300, at: 10_000 }, end)).toBe(false);
  });
});

describe("canRecoverDecode", () => {
  it("allows two restarts in a minute, then stops", () => {
    const t = 1_000_000;
    expect(canRecoverDecode([], t)).toBe(true);
    const once = recordDecodeRecover([], t);
    const twice = recordDecodeRecover(once, t + 1000);
    expect(canRecoverDecode(twice, t + 2000)).toBe(false);
    expect(canRecoverDecode(twice, t + 61_000)).toBe(true);
  });
});

describe("recordMediaReset", () => {
  const t = 1_000_000;
  const after = (...resets: [position: number, seconds: number][]) => {
    let noted: ReturnType<typeof recordMediaReset> = { resets: [], stuck: false };
    for (const [position, seconds] of resets) noted = recordMediaReset(noted.resets, { position, at: t + seconds * 1000 });
    return noted.stuck;
  };

  it("lets one reset pass", () => expect(after([12, 0])).toBe(false));
  it("finds a second one at the same place", () => expect(after([12, 0], [13, 5])).toBe(true));
  it("lets a place that failed long ago fail again", () => expect(after([12, 0], [12, 90])).toBe(false));
  it("lets resets pass while playback gets further", () => expect(after([12, 0], [60, 50], [110, 100])).toBe(false));
  it("gives up on a stream that fails wherever it is", () => expect(after([12, 0], [40, 10], [80, 20], [120, 30])).toBe(true));
});

describe("planDecodeRecovery", () => {
  const t = 1_000_000;

  it("escalates a copied stream the browser refused to a real transcode", () => {
    expect(planDecodeRecovery("remux", [], t)).toBe("escalate");
    expect(planDecodeRecovery("direct", [], t)).toBe("escalate");
  });

  it("only restarts when the server already transcodes: there is nothing left to drop", () => {
    expect(planDecodeRecovery("transcode", [], t)).toBe("restart");
  });

  it("gives up once the restarts are spent, so the player stops looping on the error", () => {
    const spent = recordDecodeRecover(recordDecodeRecover([], t), t + 1000);
    expect(planDecodeRecovery("remux", spent, t + 2000)).toBe("give-up");
    expect(planDecodeRecovery("transcode", spent, t + 2000)).toBe("give-up");
  });
});

describe("releaseMediaElement", () => {
  const element = () => {
    const calls: string[] = [];
    return { calls, video: {
      pause: () => { calls.push("pause"); },
      removeAttribute: (name: string) => { calls.push(`remove:${name}`); },
      load: () => { calls.push("load"); },
    } };
  };

  it("clears the element, so the next stream does not append into a MediaSource that has ended", () => {
    const { calls, video } = element();
    releaseMediaElement(video);
    expect(calls).toEqual(["pause", "remove:src", "load"]);
  });

  it("survives an element that will not do any of it", () => {
    const calls: string[] = [];
    expect(() => releaseMediaElement({
      pause: () => { throw new Error("never started"); },
      removeAttribute: (name: string) => { calls.push(name); },
      load: () => { throw new Error("nothing to load"); },
    })).not.toThrow();
    expect(calls).toEqual(["src"]);
    expect(() => releaseMediaElement(null)).not.toThrow();
  });
});


describe("watchDirectStart", () => {
  afterEach(() => vi.useRealTimers());
  const element = () => Object.assign(new EventTarget(), { readyState: 0, error: null as MediaError | null });

  it("calls a start that never reaches its metadata stuck, once", () => {
    vi.useFakeTimers();
    const stuck = vi.fn();
    watchDirectStart(element(), () => true, () => true, stuck);
    vi.advanceTimersByTime(DIRECT_START_TIMEOUT_MS - 500);
    expect(stuck).not.toHaveBeenCalled();
    vi.advanceTimersByTime(500);
    expect(stuck).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(60_000);
    expect(stuck).toHaveBeenCalledTimes(1);
  });

  it("lets a start that reaches its metadata late alone", () => {
    vi.useFakeTimers();
    const video = element();
    const stuck = vi.fn();
    watchDirectStart(video, () => true, () => true, stuck);
    vi.advanceTimersByTime(19_000);
    video.readyState = 1;
    vi.advanceTimersByTime(60_000);
    expect(stuck).not.toHaveBeenCalled();
  });

  it("counts only the time the viewer wants to play", () => {
    vi.useFakeTimers();
    let playing = false;
    const stuck = vi.fn();
    const video = element();
    watchDirectStart(video, () => true, () => playing, stuck);
    vi.advanceTimersByTime(120_000);
    expect(stuck).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    playing = true;
    video.dispatchEvent(new Event("play"));
    vi.advanceTimersByTime(DIRECT_START_TIMEOUT_MS);
    expect(stuck).toHaveBeenCalledTimes(1);
  });

  it.each(["error", "replaced", "cancelled"])("stays quiet after %s", (change) => {
    vi.useFakeTimers();
    const video = element();
    let current = true;
    const stuck = vi.fn();
    const cancel = watchDirectStart(video, () => current, () => true, stuck);
    if (change === "error") Object.assign(video, { error: { code: 4 } });
    if (change === "replaced") current = false;
    if (change === "cancelled") cancel();
    vi.advanceTimersByTime(60_000);
    expect(stuck).not.toHaveBeenCalled();
  });
});

describe("watchRemuxStart", () => {
  afterEach(() => vi.useRealTimers());
  const stalledVideo = () => ({ currentTime: 0.0666667, paused: false, seeking: false, ended: false,
    buffered: { length: 1, start: () => 0.0666666667, end: () => 12.0047 },
  });

  it("nudges the logged buffered-start stall once, after allowing normal recovery", () => {
    vi.useFakeTimers();
    const video = stalledVideo();
    const report = vi.fn();
    watchRemuxStart(video, () => true, report);
    vi.advanceTimersByTime(1499);
    expect(video.currentTime).toBe(0.0666667);
    vi.advanceTimersByTime(1);
    expect(video.currentTime).toBeCloseTo(0.1666667);
    vi.advanceTimersByTime(10_000);
    expect(report).toHaveBeenCalledTimes(1);
  });

  it.each(["progress", "pause", "seeking", "ended", "replaced", "destroyed", "empty"])("does not interfere after %s", (change) => {
    vi.useFakeTimers();
    const video = stalledVideo();
    const report = vi.fn();
    let current = true;
    const cancel = watchRemuxStart(video, () => current, report);
    if (change === "progress") video.currentTime = 1;
    if (change === "pause") video.paused = true;
    if (change === "seeking") video.seeking = true;
    if (change === "ended") video.ended = true;
    if (change === "replaced") current = false;
    if (change === "destroyed") cancel?.();
    if (change === "empty") video.buffered.length = 0;
    const at = video.currentTime;
    vi.advanceTimersByTime(2000);
    expect(video.currentTime).toBe(at);
    expect(report).not.toHaveBeenCalled();
  });

  it.each([0, 0.08, 0.1166667, 0.13])("recovers a stationary start at %s without an HLS error", (at) => {
    vi.useFakeTimers();
    const video = { ...stalledVideo(), currentTime: at };
    const report = vi.fn();
    watchRemuxStart(video, () => true, report);
    vi.advanceTimersByTime(1500);
    expect(video.currentTime).toBeCloseTo(Math.max(at, video.buffered.start()) + 0.1);
    expect(report).toHaveBeenCalledTimes(1);
  });

  it("waits for delayed buffering instead of losing the recovery opportunity", () => {
    vi.useFakeTimers();
    const video = stalledVideo();
    video.buffered.length = 0;
    const report = vi.fn();
    watchRemuxStart(video, () => true, report);
    vi.advanceTimersByTime(5000);
    expect(report).not.toHaveBeenCalled();
    video.buffered.length = 1;
    vi.advanceTimersByTime(1500);
    expect(report).toHaveBeenCalledTimes(1);
  });

  it("allows hls.js to cross the initial gap, then recovers if the first frame still sticks", () => {
    vi.useFakeTimers();
    const video = { ...stalledVideo(), currentTime: 0 };
    const report = vi.fn();
    watchRemuxStart(video, () => true, report);
    vi.advanceTimersByTime(1000);
    video.currentTime = 0.1166667;
    vi.advanceTimersByTime(1500);
    expect(report).not.toHaveBeenCalled();
    vi.advanceTimersByTime(250);
    expect(report).toHaveBeenCalledTimes(1);
    expect(video.currentTime).toBeCloseTo(0.2166667);
  });

  it("does not mistake normal playback for a stuck first frame", () => {
    vi.useFakeTimers();
    const video = stalledVideo();
    const report = vi.fn();
    watchRemuxStart(video, () => true, report);
    for (let i = 0; i < 20; i++) {
      video.currentTime += 0.04;
      vi.advanceTimersByTime(250);
    }
    vi.advanceTimersByTime(5000);
    expect(report).not.toHaveBeenCalled();
  });

  it("leaves later stalls, large gaps and insufficient buffer alone", () => {
    vi.useFakeTimers();
    for (const video of [
      { ...stalledVideo(), currentTime: 4 },
      { ...stalledVideo(), buffered: { length: 1, start: () => 2, end: () => 12 } },
      { ...stalledVideo(), buffered: { length: 1, start: () => 0.0666667, end: () => 1 } },
    ]) {
      const report = vi.fn();
      const cancel = watchRemuxStart(video, () => true, report);
      vi.advanceTimersByTime(5000);
      expect(report).not.toHaveBeenCalled();
      cancel();
    }
  });
});
