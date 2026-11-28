import { describe, expect, it } from "vitest";
import { loadedSettings, mergeSettings, SettingsSaves, withoutAccountSettings } from "./settings-merge";
import type { Settings } from "./types";

const style = { size: 150, color: "yellow", textOpacity: 100, background: "none", backgroundOpacity: 75, edge: "shadow", position: 0 } as const;
const current = { uiLanguage: "en", subtitleStyle: style, subtitleStyleHdr: style } as unknown as Settings;

describe("mergeSettings", () => {
  it("drops styles the patch cleared even when the server answer leaves them out", () => {
    const saved = { uiLanguage: "en" } as Partial<Settings>;
    const next = mergeSettings(current, saved, { subtitleStyle: null, subtitleStyleHdr: null });
    expect("subtitleStyle" in next).toBe(false);
    expect("subtitleStyleHdr" in next).toBe(false);
  });

  it("keeps keys the patch did not clear", () => {
    const next = mergeSettings(current, {}, { subtitleStyleHdr: null });
    expect(next.subtitleStyle).toEqual(style);
    expect("subtitleStyleHdr" in next).toBe(false);
  });
});

describe("loadedSettings", () => {
  it("does not keep the previous account's subtitle styles when the new account has none", () => {
    const next = loadedSettings(current, { uiLanguage: "cs" } as Settings);
    expect(next.uiLanguage).toBe("cs");
    expect("subtitleStyle" in next).toBe(false);
    expect("subtitleStyleHdr" in next).toBe(false);
  });

  it("takes the styles the answer carries", () => {
    const hdr = { ...style, color: "grey" } as const;
    const next = loadedSettings(current, { uiLanguage: "en", subtitleStyleHdr: hdr } as unknown as Settings);
    expect("subtitleStyle" in next).toBe(false);
    expect(next.subtitleStyleHdr).toEqual(hdr);
  });

  it("clears the styles before an answer arrives or when none will", () => {
    const next = withoutAccountSettings(current);
    expect("subtitleStyle" in next).toBe(false);
    expect("subtitleStyleHdr" in next).toBe(false);
    expect(next.uiLanguage).toBe("en");
  });
});

describe("SettingsSaves", () => {
  type Style = NonNullable<Settings["subtitleStyle"]>;
  const white = { ...style, color: "white" } as Style;
  const yellow = { ...style, color: "yellow" } as Style;
  const cyan = { ...style, color: "cyan" } as Style;
  const start = { uiLanguage: "en", subtitleStyle: white } as unknown as Settings;
  type Sent = { seq: number; patch: { subtitleStyle: Style } };

  /** Two quick edits, white → yellow → cyan, both still in flight. */
  function twoEdits() {
    const saves = new SettingsSaves();
    let screen = start;
    const send = (value: Style): Sent => {
      const seq = saves.next();
      const patch = { subtitleStyle: value } as Sent["patch"];
      screen = saves.begin(seq, screen, patch as never, patch as never);
      return { seq, patch };
    };
    const first = send(yellow);
    const second = send(cyan);
    return { saves, first, second, get screen() { return screen; }, set screen(v: Settings) { screen = v; } };
  }
  const answer = (value: Style) => ({ uiLanguage: "en", subtitleStyle: value }) as unknown as Settings;

  it("falls back to the confirmed style when both saves fail, in either order", () => {
    for (const order of [[0, 1], [1, 0]]) {
      const run = twoEdits();
      const sent = [run.first, run.second];
      expect(run.screen.subtitleStyle).toEqual(cyan);
      for (const i of order) run.screen = run.saves.failed(sent[i].seq, run.screen);
      expect(run.screen.subtitleStyle).toEqual(white);
    }
  });

  it("keeps the later edit when the earlier answer arrives last", () => {
    const run = twoEdits();
    run.screen = run.saves.saved(run.second.seq, run.screen, answer(cyan), run.second.patch as never);
    run.screen = run.saves.saved(run.first.seq, run.screen, answer(yellow), run.first.patch as never);
    expect(run.screen.subtitleStyle).toEqual(cyan);
  });

  it("shows the earlier edit when it went through and the later one failed", () => {
    const run = twoEdits();
    run.screen = run.saves.failed(run.second.seq, run.screen);
    expect(run.screen.subtitleStyle).toEqual(white);
    run.screen = run.saves.saved(run.first.seq, run.screen, answer(yellow), run.first.patch as never);
    expect(run.screen.subtitleStyle).toEqual(yellow);
  });

  it("falls back to the earlier confirmed edit when the later one fails", () => {
    const run = twoEdits();
    run.screen = run.saves.saved(run.first.seq, run.screen, answer(yellow), run.first.patch as never);
    run.screen = run.saves.failed(run.second.seq, run.screen);
    expect(run.screen.subtitleStyle).toEqual(yellow);
  });

  it("puts back a style a failed reset removed", () => {
    const saves = new SettingsSaves();
    const seq = saves.next();
    const patch = { subtitleStyle: null };
    let screen = saves.begin(seq, start, patch, {});
    expect("subtitleStyle" in screen).toBe(false);
    screen = saves.failed(seq, screen);
    expect(screen.subtitleStyle).toEqual(white);
  });

  it("drops a cleared style the answer leaves out", () => {
    const saves = new SettingsSaves();
    const seq = saves.next();
    const patch = { subtitleStyle: null };
    let screen = saves.begin(seq, start, patch, {});
    screen = saves.saved(seq, screen, { uiLanguage: "en" } as Settings, patch);
    expect("subtitleStyle" in screen).toBe(false);
  });

  it("ignores answers and failures for the account signed in before", () => {
    const run = twoEdits();
    run.saves.reset();
    expect(run.saves.counts(run.first.seq)).toBe(false);
    const other = withoutAccountSettings(run.screen);
    expect(run.saves.saved(run.first.seq, other, answer(yellow), run.first.patch as never)).toBe(other);
    expect(run.saves.failed(run.second.seq, other)).toBe(other);
    expect("subtitleStyle" in other).toBe(false);
  });

  it("gives every call the same result when React runs an updater twice", () => {
    const run = twoEdits();
    const once = run.saves.failed(run.second.seq, run.screen);
    const twice = run.saves.failed(run.second.seq, run.screen);
    expect(twice).toEqual(once);
  });
});
