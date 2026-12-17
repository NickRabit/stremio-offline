import { describe, expect, it } from "vitest";
import { pickReplaySubtitle, replayAfterSkip, replayAtPosition, replayShowing } from "./subtitle-replay";

describe("replayAfterSkip", () => {
  it("keeps the current replay for a forward skip", () => {
    const current = { until: 100, reached: true };
    expect(replayAfterSkip(current, 70, 80)).toBe(current);
  });

  it("arms a ten-second skip", () => {
    expect(replayAfterSkip(null, 100, 90)).toEqual({ until: 100, reached: false });
  });

  it("keeps the first position through three chained skips and drops the fourth", () => {
    const first = replayAfterSkip(null, 100, 90);
    const second = replayAfterSkip(first, 90, 80);
    const third = replayAfterSkip(second, 80, 70);
    expect(second).toEqual({ until: 100, reached: false });
    expect(third).toEqual({ until: 100, reached: false });
    expect(replayAfterSkip(third, 70, 60)).toBeNull();
  });

  it("ends the chain when a backward skip still lands at or after its first position", () => {
    expect(replayAfterSkip({ until: 100, reached: false }, 110, 100)).toBeNull();
  });
});

describe("replayAtPosition", () => {
  it("waits below the skipped-from position before marking the replay reached", () => {
    const current = { until: 100, reached: false };
    expect(replayAtPosition(current, 100)).toBe(current);
    expect(replayAtPosition(current, 110)).toBe(current);

    const reached = replayAtPosition(current, 90);
    expect(reached).toEqual({ until: 100, reached: true });
    expect(reached).not.toBe(current);
    expect(replayAtPosition(reached, 80)).toBe(reached);
    expect(replayAtPosition(reached, 100)).toBeNull();
  });
});

describe("replayShowing", () => {
  it("shows only after the replay is reached and before its end", () => {
    const current = { until: 100, reached: true };
    expect(replayShowing(current, 90)).toBe(true);
    expect(replayShowing(current, 100)).toBe(false);
    expect(replayShowing({ until: 100, reached: false }, 90)).toBe(false);
    expect(replayShowing(null, 90)).toBe(false);
  });
});

describe("pickReplaySubtitle", () => {
  it("prefers the account language, then the spoken language, and never falls back to English", () => {
    const items = [
      { subtitleId: "fr", lang: "fr" },
      { subtitleId: "spoken", lang: "cs" },
      { subtitleId: "preferred", lang: "en" },
    ];
    expect(pickReplaySubtitle(items, "en", "cs")?.subtitleId).toBe("preferred");
    expect(pickReplaySubtitle(items, "de", "cs")?.subtitleId).toBe("spoken");
    expect(pickReplaySubtitle(items.slice(0, 2), "en", "de")).toBeNull();
  });

  it("puts the account's second subtitle language between preferred and spoken", () => {
    const items = [
      { subtitleId: "spoken", lang: "cs" },
      { subtitleId: "second", lang: "eng" },
    ];
    expect(pickReplaySubtitle(items, "de", "cs", "en")?.subtitleId).toBe("second");
  });

  it("never matches a blank language", () => {
    expect(pickReplaySubtitle([{ subtitleId: "blank", lang: "" }], "", "")).toBeNull();
    expect(pickReplaySubtitle([{ subtitleId: "blank", lang: "  " }], "en")).toBeNull();
  });

  it("reads three-letter and regional codes as the account's two letters", () => {
    const items = [{ subtitleId: "en", lang: "eng" }, { subtitleId: "cs", lang: "cze" }];
    expect(pickReplaySubtitle(items, "cs")?.subtitleId).toBe("cs");
    expect(pickReplaySubtitle([{ subtitleId: "br", lang: "pt-BR" }], "pt")?.subtitleId).toBe("br");
    expect(pickReplaySubtitle(items, "de", "en")?.subtitleId).toBe("en");
  });
});
