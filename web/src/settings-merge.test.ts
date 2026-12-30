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

  it("drops home networks and a default limit cleared elsewhere", () => {
    const admin = { ...current, homeNetworks: ["192.168.0.0/16"], remoteQualityDefault: 720 } as unknown as Settings;
    const next = loadedSettings(admin, { uiLanguage: "en" } as Settings);
    expect("homeNetworks" in next).toBe(false);
    expect("remoteQualityDefault" in next).toBe(false);
  });

  it("clears the styles before an answer arrives or when none will", () => {
    const next = withoutAccountSettings(current);
    expect("subtitleStyle" in next).toBe(false);
    expect("subtitleStyleHdr" in next).toBe(false);
    expect(next.uiLanguage).toBe("en");
  });

  it("does not carry automatic subtitle timing into an account whose answer leaves it off", () => {
    const before = { ...current, subtitleAutoSync: true } as unknown as Settings;
    expect("subtitleAutoSync" in loadedSettings(before, { uiLanguage: "en" } as Settings)).toBe(false);
    expect("subtitleAutoSync" in withoutAccountSettings(before)).toBe(false);
  });
});

describe("SettingsSaves and the home network ranges", () => {
  it("drops the ranges once a save that emptied them is answered without the key", () => {
    const saves = new SettingsSaves();
    const start = { uiLanguage: "en", homeNetworks: ["100.101.0.0/16"] } as unknown as Settings;
    const seq = saves.next();
    const patch = { homeNetworks: [] } as never;
    const shown = saves.begin(seq, start, patch, {} as never);
    const done = saves.saved(seq, shown, { uiLanguage: "en" } as unknown as Settings, patch);
    expect("homeNetworks" in done).toBe(false);
  });
});

describe("the picture limit away from home", () => {
  it("does not keep the previous account's own limit when the new account inherits", () => {
    const before = { uiLanguage: "en", remoteQuality: 480 } as unknown as Settings;
    expect("remoteQuality" in loadedSettings(before, { uiLanguage: "en" } as Settings)).toBe(false);
    expect("remoteQuality" in withoutAccountSettings(before)).toBe(false);
  });

  it("drops both limits once a save that cleared them is answered without the keys", () => {
    const saves = new SettingsSaves();
    const start = { uiLanguage: "en", remoteQuality: 720, remoteQualityDefault: 1080 } as unknown as Settings;
    const seq = saves.next();
    const patch = { remoteQuality: null, remoteQualityDefault: null } as never;
    const shown = saves.begin(seq, start, patch, patch);
    expect("remoteQuality" in shown).toBe(false);
    const done = saves.saved(seq, shown, { uiLanguage: "en" } as unknown as Settings, patch);
    expect("remoteQuality" in done).toBe(false);
    expect("remoteQualityDefault" in done).toBe(false);
  });
});

describe("the source order away from home", () => {
  it("does not carry the previous account's away order into a new account", () => {
    const before = { uiLanguage: "en", streamSortAway: "size-asc" } as unknown as Settings;
    expect("streamSortAway" in loadedSettings(before, { uiLanguage: "en" } as Settings)).toBe(false);
    expect("streamSortAway" in withoutAccountSettings(before)).toBe(false);
  });

  it("drops the away order once a clearing save is answered without the key", () => {
    const saves = new SettingsSaves();
    const start = { uiLanguage: "en", streamSortAway: "size-asc" } as unknown as Settings;
    const seq = saves.next();
    const patch = { streamSortAway: null };
    const shown = saves.begin(seq, start, patch, patch as never);
    expect("streamSortAway" in shown).toBe(false);
    const done = saves.saved(seq, shown, { uiLanguage: "en" } as Settings, patch);
    expect("streamSortAway" in done).toBe(false);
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

  it("takes a refused choice back when the save before it was answered without that key", () => {
    const saves = new SettingsSaves();
    const start = { uiLanguage: "en" } as unknown as Settings;
    const first = saves.next();
    let shown = saves.begin(first, start, { uiLanguage: "cs" } as never, { uiLanguage: "cs" } as never);
    const second = saves.next();
    shown = saves.begin(second, shown, { askUnderstood: true }, { askUnderstood: true });
    shown = saves.saved(first, shown, { uiLanguage: "cs" } as Settings, { uiLanguage: "cs" } as never);
    expect(shown.askUnderstood).toBe(true);
    shown = saves.failed(second, shown);
    expect(shown.askUnderstood).toBeUndefined();
    expect(shown.uiLanguage).toBe("cs");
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

  it("keeps a confirmed style when a third edit begins before the oldest snapshot arrives", () => {
    const saves = new SettingsSaves();
    const first = saves.next();
    const skip = { skipSegmentsAuto: true };
    let screen = saves.begin(first, start, skip, skip);
    const second = saves.next();
    const style = { subtitleStyle: cyan };
    screen = saves.begin(second, screen, style, style);
    screen = saves.saved(second, screen, { ...start, ...skip, ...style }, style);
    const third = saves.next();
    const spoilers = { hideSpoilers: true };
    screen = saves.begin(third, screen, spoilers, spoilers);
    screen = saves.saved(first, screen, { ...start, ...skip }, skip);
    expect(screen.subtitleStyle).toEqual(cyan);
    expect(screen.hideSpoilers).toBe(true);
  });

  it("dispatches writes in order and continues after a rejection", async () => {
    const saves = new SettingsSaves();
    const started: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const first = saves.request(saves.next(), async () => { started.push("first"); await gate; throw Error("offline"); });
    const second = saves.request(saves.next(), async () => { started.push("second"); return cyan; });
    await Promise.resolve();
    expect(started).toEqual(["first"]);
    release();
    await expect(first).rejects.toThrow("offline");
    await expect(second).resolves.toEqual(cyan);
    expect(started).toEqual(["first", "second"]);
  });

  it("discards the old account's GET and queued PATCH while a new account can load", async () => {
    const saves = new SettingsSaves();
    let answer!: (value: Settings) => void;
    const first = saves.request(saves.next(), () => new Promise<Settings>((resolve) => { answer = resolve; }));
    let sent = false;
    const queued = saves.request(saves.next(), async () => { sent = true; });
    await Promise.resolve();
    saves.reset();
    const other = withoutAccountSettings(start);
    await expect(saves.request(saves.next(), async () => other)).resolves.toBe(other);
    answer(start);
    await expect(first).resolves.toBeUndefined();
    await queued;
    expect(sent).toBe(false);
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
