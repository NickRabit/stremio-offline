import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { LibraryTitleDetail } from "./LibraryTitleDetail";
import { LiveTvProvider, useLiveTv } from "./LiveTv";
import { setLocale } from "./i18n";
import type { TvRequest } from "./live-tv";
import type { LiveState, LiveTarget, LiveTelevision } from "./types";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const living: LiveTelevision = { id: "tv-1", name: "Living room", reachable: true, playing: null };
const asleep: LiveTelevision = { id: "tv-2", name: "Bedroom", reachable: false, playing: null };
const movie: TvRequest = { title: { kind: "title", type: "movie", id: "tt1" } };
const playing: LiveState = {
  playId: "play-0001", phase: "playing", title: "Night Harbour", position: 600, duration: 6000, speed: 1,
  audio: [{ id: "0", label: "Czech" }, { id: "1", label: "English" }], audioTrack: "0",
  subtitles: [{ id: "e0", label: "Czech" }], subtitleTrack: null,
};

let root: Root;
let host: HTMLDivElement;
let targets: LiveTelevision[];
let results: string[];
let plays: Array<Record<string, unknown>>;
let commands: Array<Record<string, unknown>>;
let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
let answers: boolean[];
let commandResult: string;
let commandAnswer: Promise<unknown> | undefined;

const flush = async () => { for (let pass = 0; pass < 6; pass += 1) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); }); };
const show = async (target: Partial<LiveTarget>) => {
  stream!.enqueue(new TextEncoder().encode(`event: target\ndata: ${JSON.stringify({ reachable: true, state: null, ageMs: 0, ...target })}\n\n`));
  await flush();
};
const click = async (element: Element | null | undefined) => { await act(async () => { (element as HTMLElement).click(); }); await flush(); };
const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>("button")]
  .find((entry) => entry.getAttribute("aria-label") === label || entry.textContent?.trim() === label);
const rows = () => [...document.querySelectorAll<HTMLButtonElement>(".live-tv-row")];
const remote = () => document.querySelector(".live-tv-remote");
const bar = () => document.querySelector(".live-tv-bar");

function Sender({ request, other, always }: { request: TvRequest; other?: () => void; always?: boolean }) {
  const tv = useLiveTv();
  return tv.available || always ? <button onClick={() => void tv.play(request, other).then((taken) => answers.push(taken))}>send</button> : null;
}
const mount = async (request: TvRequest = movie, over: { account?: string; enabled?: boolean } = {}, other?: () => void, always = false) => {
  await act(async () => { root.render(<LiveTvProvider account={over.account ?? "owner"} enabled={over.enabled ?? true}><Sender request={request} other={other} always={always}/></LiveTvProvider>); });
  await flush();
};
const openPicker = async (request?: TvRequest) => { await mount(request); await click(button("send")); };

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setLocale("en");
  localStorage.removeItem("live-remote");
  targets = [living, asleep];
  results = [];
  plays = [];
  commands = [];
  commandResult = "accepted";
  commandAnswer = undefined;
  answers = [];
  stream = undefined;
  vi.stubGlobal("fetch", vi.fn(async (input: string, init?: RequestInit) => {
    const path = new URL(input, "http://localhost").pathname;
    if (path === "/api/live/targets") return json({ targets });
    if (path === "/api/live") return new Response(new ReadableStream<Uint8Array>({ start: (control) => { stream = control; } }));
    if (path.endsWith("/play")) { plays.push(JSON.parse(String(init!.body))); return json({ result: results.shift() ?? "accepted" }); }
    if (path.endsWith("/command")) { commands.push(JSON.parse(String(init!.body))); await commandAnswer; return json({ result: commandResult }); }
    return json({}, 404);
  }));
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("Play on TV", () => {
  it("is offered only while the account has a television, and never in restricted mode", async () => {
    targets = [];
    await mount();
    expect(button("send")).toBeUndefined();
    targets = [living];
    await mount(movie, { account: "other" });
    expect(button("send")).toBeDefined();
    await mount(movie, { account: "guest", enabled: false });
    expect(button("send")).toBeUndefined();
  });

  it("asks for the televisions again after a failed read", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const answering = vi.mocked(fetch).getMockImplementation()!;
      let down = true;
      vi.mocked(fetch).mockImplementation(async (input, init) => down ? json({ error: "offline" }, 502) : answering(input, init));
      const rest = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
      await act(async () => { root.render(<LiveTvProvider account="owner" enabled><Sender request={movie}/></LiveTvProvider>); });
      await rest(0);
      expect(button("send")).toBeUndefined();
      await rest(5_000);
      await rest(15_000);
      await rest(60_000);
      expect(button("send")).toBeUndefined();
      down = false;
      await rest(60_000);
      expect(button("send")).toBeDefined();
    } finally { vi.useRealTimers(); }
  });

  it("lists a television that does not answer without letting it be chosen", async () => {
    await openPicker();
    expect(rows().map((row) => [row.querySelector("strong")!.textContent, row.disabled])).toEqual([["Living room", false], ["Bedroom", true]]);
    expect(rows()[1]!.textContent).toContain("Open Stremio Offline on this TV");
    expect(document.body.textContent).toContain("Play from the phone");
  });

  it("offers the AirPlay row only to a caller that supplies one", async () => {
    await openPicker();
    expect(rows().map((row) => row.querySelector("strong")!.textContent)).not.toContain("Another television over AirPlay");
    targets = [];
    const other = vi.fn();
    await mount(movie, {}, other, true);
    await click(button("send"));
    const row = rows().find((entry) => entry.textContent?.includes("Another television over AirPlay"));
    expect(row?.disabled).toBe(false);
  });

  it("keeps the AirPlay row while the television list loads or fails", async () => {
    const answering = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation((input, init) => {
      const path = new URL(String(input), "http://localhost").pathname;
      return path === "/api/live/targets" ? Promise.resolve(json({ error: "offline" }, 502)) : answering(input, init);
    });
    await mount(movie, {}, vi.fn(), true);
    await click(button("send"));
    expect(rows().some((row) => row.textContent?.includes("Another television over AirPlay"))).toBe(true);
    vi.mocked(fetch).mockImplementation((input, init) => {
      const path = new URL(String(input), "http://localhost").pathname;
      return path === "/api/live/targets" ? new Promise<Response>(() => undefined) : answering(input, init);
    });
    await mount(movie, {}, vi.fn(), true);
    await click(button("send"));
    expect(rows().some((row) => row.textContent?.includes("Another television over AirPlay"))).toBe(true);
  });

  it("closes the dialog and resolves false before choosing AirPlay", async () => {
    const order: string[] = [];
    const other = vi.fn(() => {
      order.push(document.querySelector(".live-tv-card") ? "open" : "closed");
    });
    await mount(movie, {}, other);
    await click(button("send"));
    const row = rows().find((entry) => entry.textContent?.includes("Another television over AirPlay"))!;
    await click(row);
    const result = await Promise.resolve(answers[0]);
    expect(result).toBe(false);
    expect(order).toEqual(["closed"]);
  });

  it("sends the title and opens the remote", async () => {
    await openPicker({ ...movie, source: "k", position: 12 });
    await click(rows()[0]);
    expect(plays).toHaveLength(1);
    expect(plays[0]).toMatchObject({ ...movie, source: "k", position: 12 });
    expect(plays[0]!.commandId).toMatch(/^[0-9a-f]{24}$/);
    expect(plays[0]).not.toHaveProperty("replace");
    expect(answers).toEqual([true]);
    await show({ state: playing });
    expect(remote()?.textContent).toContain("Night Harbour");
  });

  it("asks before replacing what plays, and sends nothing until then", async () => {
    targets = [{ ...living, playing: "Night Harbour" }];
    await openPicker();
    await click(rows()[0]);
    expect(plays).toEqual([]);
    expect(document.querySelector(".live-tv-question")?.textContent).toBe("Night Harbour is playing on Living room. Replace it?");
    await click(button("Replace"));
    expect(plays[0]).toMatchObject({ replace: true });
  });

  it("asks as well when the television started something meanwhile, with a new command", async () => {
    results = ["busy", "accepted"];
    const release = vi.fn(async () => undefined);
    await openPicker({ ...movie, release });
    await click(rows()[0]);
    await click(button("Replace"));
    expect(plays.map((body) => body.replace)).toEqual([undefined, true]);
    expect(plays[0]!.commandId).not.toBe(plays[1]!.commandId);
    expect(release).toHaveBeenCalledOnce();
    expect(plays[0]).not.toHaveProperty("release");
  });

  it("sends nothing while the source is still held here, and lets go of it on the next try", async () => {
    const release = vi.fn(async () => undefined).mockRejectedValueOnce(new Error("no connection"));
    await openPicker({ ...movie, release });
    await click(rows()[0]);
    expect(plays).toEqual([]);
    expect(document.querySelector('[role="alert"]')).not.toBeNull();
    await click(rows()[0]);
    expect(release).toHaveBeenCalledTimes(2);
    expect(plays).toHaveLength(1);
  });

  it("says why it failed and stays open", async () => {
    results = ["unreachable"];
    await openPicker();
    await click(rows()[0]);
    expect(document.querySelector('[role="alert"]')?.textContent).toBe("Living room did not answer. Open Stremio Offline on it and try again.");
    expect(remote()).toBeNull();
    await click(button("Cancel"));
    expect(answers).toEqual([false]);
  });

  it("names the television, not an expired source, when the account may not open the title", async () => {
    await openPicker();
    vi.mocked(fetch).mockResolvedValueOnce(json({ error: "Media resource expired or unavailable.", code: "RESOURCE_NOT_FOUND" }, 404));
    await click(rows()[0]);
    expect(document.body.textContent).toContain("Living room could not open this title.");
    expect(document.body.textContent).not.toContain("expired");
  });

  it("asks another account's televisions and drops the remote of the first after a switch", async () => {
    await openPicker();
    await click(rows()[0]);
    await show({ state: playing });
    await mount(movie, { account: "other" });
    expect(remote()).toBeNull();
    expect(bar()).toBeNull();
  });
});

describe("the remote", () => {
  const start = async (state: Partial<LiveState> = {}) => {
    await openPicker();
    await click(rows()[0]);
    await show({ state: { ...playing, ...state } });
  };
  const choose = async (label: string, value: string) => {
    const select = [...document.querySelectorAll<HTMLLabelElement>(".live-tv-track")].find((entry) => entry.textContent!.startsWith(label))!.querySelector("select")!;
    await act(async () => { select.value = value; select.dispatchEvent(new Event("change", { bubbles: true })); });
    await flush();
  };

  it("sends each control for the play it shows", async () => {
    await start({ next: "Episode 2" });
    await click(button("Pause"));
    await click(button("Back 10 seconds"));
    await click(button("Forward 10 seconds"));
    await click(button("Next episode"));
    await choose("Audio", "1");
    await choose("Subtitles", "e0");
    await choose("Subtitles", "");
    await click(button("Stop"));
    expect(commands.map(({ commandId: _id, playId, ...rest }) => { expect(playId).toBe("play-0001"); return rest; })).toEqual([
      { action: "pause" }, { action: "skip", seconds: -10 }, { action: "skip", seconds: 10 }, { action: "next" },
      { action: "audio", track: "1" }, { action: "subtitle", track: "e0" }, { action: "subtitle", track: null }, { action: "stop" },
    ]);
  });

  it("resumes a paused television and says where a source has to be chosen", async () => {
    await start({ phase: "paused" });
    await click(button("Play"));
    expect(commands[0]).toMatchObject({ action: "resume" });
    await show({ state: { ...playing, phase: "choosing" } });
    expect(remote()?.querySelector('[role="status"]')?.textContent).toBe("Choose a source on the TV");
    // Nothing to control yet, so nothing is offered but leaving.
    expect(button("Forward 10 seconds")).toBeUndefined();
    expect(document.querySelector(".live-tv-timeline")).toBeNull();
    expect(button("Stop")?.disabled).toBe(false);
  });

  it("says when the television did not do what was asked", async () => {
    await start();
    const status = () => remote()?.querySelector('[role="status"]')?.textContent;
    commandResult = "unreachable";
    await click(button("Pause"));
    expect(status()).toBe("The TV did not get that. Try again.");
    commandResult = "refused";
    await click(button("Next episode") ?? button("Pause"));
    expect(status()).toBe("The TV cannot do that right now.");
    commandResult = "accepted";
    await click(button("Pause"));
    expect(status()).not.toContain("cannot");
  });

  const finger = async (type: string, x: number) => {
    const bar = document.querySelector<HTMLElement>(".live-tv-timeline [role=slider]")!;
    bar.getBoundingClientRect = () => ({ left: 0, width: 100 }) as DOMRect;
    await act(async () => { bar.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x })); });
  };
  const shown = () => document.querySelector(".live-tv-timeline>span")?.textContent;

  it("follows the finger and seeks once, when it leaves the timeline", async () => {
    await start();
    const from = shown();
    await finger("pointerdown", 50);
    expect(shown()).toBe(from);
    for (const x of [60, 70, 75]) await finger("pointermove", x);
    expect(shown()).not.toBe(from);
    expect(commands).toEqual([]);
    await finger("pointerup", 75);
    await flush();
    expect(commands).toHaveLength(1);
    expect(commands[0]).toMatchObject({ action: "seek" });
  });

  it("seeks to the place that was tapped", async () => {
    await start();
    await finger("pointerdown", 50);
    await finger("pointerup", 50);
    await flush();
    expect(commands).toHaveLength(1);
    expect(commands[0]).toMatchObject({ action: "seek", position: playing.duration / 2 });
  });

  it("shows at once where a step goes, and says so while the television still gets there", async () => {
    await start({ phase: "paused" });
    expect(shown()).toBe("10:00");
    let arrive = () => {};
    commandAnswer = new Promise((done) => { arrive = () => done(undefined); });
    await click(button("Forward 10 seconds"));
    await click(button("Forward 10 seconds"));
    expect(shown()).toBe("10:20");
    expect(commands.map(({ action, seconds }) => [action, seconds])).toEqual([["skip", 10], ["skip", 10]]);
    await show({ state: { ...playing, phase: "buffering", moving: true, position: 620 } });
    arrive();
    await flush();
    expect(remote()?.querySelector('[role="status"]')?.textContent).toBe("Moving to 10:20…");
    await show({ state: { ...playing, phase: "buffering", position: 620 } });
    expect(remote()?.querySelector('[role="status"]')?.textContent).toBe("Loading…");
  });

  it("shows a seek made on the television itself", async () => {
    await start({ phase: "buffering", moving: true, position: 660 });
    expect(shown()).toBe("11:00");
    expect(remote()?.querySelector('[role="status"]')?.textContent).toBe("Moving to 11:00…");
  });

  it("keeps a chosen track on screen until the television plays it", async () => {
    await start();
    const audio = () => document.querySelector<HTMLSelectElement>(".live-tv-track select")!;
    await act(async () => { audio().value = "1"; audio().dispatchEvent(new Event("change", { bubbles: true })); });
    await flush();
    expect(commands[0]).toMatchObject({ action: "audio", track: "1" });
    await show({ state: { ...playing, phase: "buffering" } });
    expect(audio().value).toBe("1");
    await show({ state: { ...playing, audioTrack: "1" } });
    await show({ state: { ...playing, audioTrack: "0" } });
    expect(audio().value).toBe("0");

    commandResult = "refused";
    await act(async () => { audio().value = "1"; audio().dispatchEvent(new Event("change", { bubbles: true })); });
    await flush();
    expect(audio().value).toBe("0");
  });

  it("takes neither a choice nor a drag over to the next play", async () => {
    await start();
    const audio = () => document.querySelector<HTMLSelectElement>(".live-tv-track select")!;
    await act(async () => { audio().value = "1"; audio().dispatchEvent(new Event("change", { bubbles: true })); });
    await flush();
    await finger("pointerdown", 50);
    await finger("pointermove", 75);
    await show({ state: { ...playing, playId: "play-next", phase: "buffering", position: 5 } });
    expect(audio().value).toBe("0");
    expect(shown()).toBe("0:05");
    await act(async () => { window.dispatchEvent(new MouseEvent("pointerup", { clientX: 75 })); });
    await flush();
    expect(commands.map(({ action }) => action)).toEqual(["audio"]);
  });

  it("does not let a late answer of the last play undo a choice made in this one", async () => {
    await start();
    const audio = () => document.querySelector<HTMLSelectElement>(".live-tv-track select")!;
    const choose = async () => {
      await act(async () => { audio().value = "1"; audio().dispatchEvent(new Event("change", { bubbles: true })); });
      await flush();
    };
    let arrive = () => {};
    commandAnswer = new Promise((done) => { arrive = () => done(undefined); });
    commandResult = "refused";
    await choose();
    await show({ state: { ...playing, playId: "play-next" } });
    expect(audio().value).toBe("0");
    commandAnswer = new Promise(() => undefined);
    await choose();
    expect(audio().value).toBe("1");
    arrive();
    await flush();
    expect(audio().value).toBe("1");
  });

  it("changes the source from the television's own list", async () => {
    const sources = [{ id: "k1", label: "Night.Harbour.2160p.mkv", detail: "Films · 17.3 GB" }, { id: "k2", label: "Night Harbour 1080p" }];
    await start({ sources: sources.slice(0, 1), source: "k1" });
    expect(document.querySelector(".live-tv-source")).toBeNull();
    await show({ state: { ...playing, sources, source: "k1" } });
    expect(document.querySelector(".live-tv-source")?.textContent).toContain("Night.Harbour.2160p.mkv");
    await click(document.querySelector(".live-tv-source"));
    expect(rows().map((row) => row.getAttribute("aria-current"))).toEqual(["true", null]);
    await click(rows()[1]);
    expect(commands).toHaveLength(1);
    expect(commands[0]).toMatchObject({ action: "source", source: "k2" });
    expect(document.querySelector(".live-tv-source")?.textContent).toContain("Night Harbour 1080p");

    // Closing the list goes back to the remote, not away from it.
    await click(document.querySelector(".live-tv-source"));
    await click(remote()!.querySelector('[aria-label="Close"]'));
    expect(document.querySelector(".live-tv-source")).not.toBeNull();
    expect(commands).toHaveLength(1);
  });

  it("steps with the arrow keys", async () => {
    await start();
    const slider = document.querySelector(".live-tv-timeline [role=slider]")!;
    await act(async () => { slider.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true })); });
    expect(commands[0]).toMatchObject({ action: "skip", seconds: -10 });
  });

  it("leaves a bar behind when closed, which brings it back", async () => {
    await start();
    await click(remote()!.querySelector('[aria-label="Close"]'));
    expect(remote()).toBeNull();
    expect(bar()?.textContent).toContain("Night Harbour");
    await click(bar()!.querySelector('[aria-label="Pause"]'));
    expect(commands[0]).toMatchObject({ action: "pause" });
    await click(bar()!.querySelector(".live-tv-bar-open"));
    expect(remote()).not.toBeNull();
  });

  it("goes away when the play ends, and stays through a lost connection", async () => {
    await start();
    await show({ reachable: false });
    expect(remote()?.textContent).toContain("Night Harbour");
    expect(remote()?.querySelector('[role="status"]')?.textContent).toContain("Reconnecting");
    expect(button("Pause")?.disabled).toBe(true);
    await show({ state: playing });
    expect(button("Pause")?.disabled).toBe(false);
    await show({ state: null });
    expect(remote()).toBeNull();
    expect(bar()).toBeNull();
    expect(localStorage.getItem("live-remote")).toBeNull();
  });

  it("comes back as the bar after a reload, for the same account only", async () => {
    await start();
    act(() => root.unmount());
    root = createRoot(host);
    await mount();
    expect(remote()).toBeNull();
    await show({ state: playing });
    expect(bar()?.textContent).toContain("Night Harbour");
    act(() => root.unmount());
    root = createRoot(host);
    await mount(movie, { account: "other" });
    expect(bar()).toBeNull();
  });

  it("is reachable from the list on a phone that sent nothing", async () => {
    targets = [{ ...living, playing: "Night Harbour" }];
    await openPicker();
    await click(button("Remote"));
    expect(plays).toEqual([]);
    expect(answers).toEqual([false]);
    await show({ state: playing });
    expect(remote()?.textContent).toContain("Night Harbour");
  });
});

it("the title detail sends the row on screen", async () => {
  const row = { sourceId: "s1", kind: "library", playable: true, name: "1080p", localPath: "Films/Heat.mkv" } as const;
  await act(async () => {
    root.render(<LiveTvProvider account="owner" enabled><LibraryTitleDetail identityKey="t1" title="Heat" sources={[row]}
      actions={{ favorite: "not-offered", list: "not-offered", rating: "not-offered", status: "not-offered" }} onPlay={() => undefined}
      tvRequest={(stream) => stream.localPath ? { title: { kind: "file", path: stream.localPath } } : null}/></LiveTvProvider>);
  });
  await flush();
  await click(button("Play on TV"));
  await click(rows()[0]);
  expect(plays[0]).toMatchObject({ title: { kind: "file", path: "Films/Heat.mkv" } });
});
