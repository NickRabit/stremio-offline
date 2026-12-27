import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { api } from "./api";
import { setLocale } from "./i18n";
import { partyLink, partyLinkCode, PartyProvider, useParty } from "./Party";
import { Player } from "./Player";
import type { LiveTitle, PartyCommand, PartyListed, PartyPreview, PartyTitle, PartyView, Stream } from "./types";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const film: LiveTitle = { kind: "title", type: "movie", id: "tt1" };
const other: LiveTitle = { kind: "title", type: "movie", id: "tt2" };
const row = (id = "one"): Stream => ({ sourceId: id, kind: "remote", playable: true, name: "4K", stableKey: `key-${id}`, addonKey: "a", addonName: "A" });
const view = (over: Partial<PartyView> = {}): PartyView => ({
  id: "p1", you: "m1", host: true, canControl: true, canInvite: true, control: "all",
  own: { title: film, name: "Night Harbour" },
  timeline: { revision: 1, state: "paused", position: 60, at: Date.now() },
  waitingFor: [], members: [
    { id: "m1", name: "Ann", you: true, host: true, child: false, status: "ready" },
    { id: "m2", name: "Ben", you: false, host: false, child: false, status: "ready" },
  ], now: Date.now(), ...over,
});
const alone = { members: [view().members[0]!] };

let root: Root;
let host: HTMLDivElement;
let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
let listed: PartyListed[];
let started: Array<Record<string, unknown>>;
let refused: string[];
let commands: PartyCommand[];
let reports: Array<Record<string, unknown>>;
let changes: Array<Record<string, unknown>>;
let plays: Array<Record<string, unknown>>;
let progress: Array<{ party: string | null }>;
let requests: string[];
let opened: Array<[PartyTitle, string | undefined]>;
let notes: string[];
let session: Record<string, unknown>;
let party: ReturnType<typeof useParty>;
let playing: boolean;
let failing: boolean;
let rate: number;

const flush = async () => { for (let pass = 0; pass < 8; pass += 1) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); }); };
const later = async (ms: number) => { await act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); }); await flush(); };
const show = async (over: Partial<PartyView> = {}) => {
  stream!.enqueue(new TextEncoder().encode(`event: party\ndata: ${JSON.stringify(view(over))}\n\n`));
  await flush();
};
const end = async (reason: string) => { stream!.enqueue(new TextEncoder().encode(`event: party-end\ndata: ${JSON.stringify({ reason })}\n\n`)); await flush(); };
const click = async (element: Element | null | undefined) => { await act(async () => { (element as HTMLElement).click(); }); await flush(); };
const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>("button")]
  .find((entry) => entry.getAttribute("aria-label") === label || entry.textContent?.trim() === label);
const bar = () => document.querySelector(".party-bar");
const video = () => document.querySelector("video")!;

function Reader() { party = useParty(); return null; }
const mount = async (player?: Partial<Parameters<typeof Player>[0]>, over: { child?: boolean } = {}) => {
  await act(async () => {
    root.render(<PartyProvider account="ann" child={over.child ?? false} enabled onOpen={(own, source) => opened.push([own, source])} onNotify={(text) => notes.push(text)}>
      <Reader/>
      {player && <Player open title="Night Harbour" stream={row()} subtitles={[]} subtitleLanguage="en" audioLanguage="en" catalogueKey="movie:tt1"
        progressKey="movie:tt1" onDownload={async () => true} onDeviceDownload={async () => true} onClose={() => undefined} {...player}/>}
    </PartyProvider>);
  });
  await flush();
};
const start = async (over: Partial<PartyView> = {}, title: LiveTitle = film) => {
  let answer: Promise<boolean>;
  await act(async () => { answer = party.start({ title, position: 60, source: "key-one" }); });
  await flush();
  await show(over);
  return answer!;
};
const loaded = async () => { await act(async () => { video().dispatchEvent(new Event("loadedmetadata")); video().dispatchEvent(new Event("canplay", { bubbles: true })); }); await flush(); };

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setLocale("en");
  localStorage.clear();
  history.replaceState(null, "", "/");
  listed = []; started = []; refused = []; commands = []; reports = []; changes = []; plays = []; progress = []; requests = []; opened = []; notes = [];
  session = {};
  playing = false;
  failing = false;
  rate = 1;
  stream = undefined;
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} }));
  const media = HTMLMediaElement.prototype;
  const tracks = { length: 0, addEventListener() {}, removeEventListener() {}, [Symbol.iterator]: [][Symbol.iterator] };
  vi.spyOn(media, "textTracks", "get").mockReturnValue(tracks as unknown as TextTrackList);
  vi.spyOn(media, "readyState", "get").mockReturnValue(4);
  vi.spyOn(media, "paused", "get").mockImplementation(() => !playing);
  vi.spyOn(media, "playbackRate", "get").mockImplementation(() => rate);
  vi.spyOn(media, "playbackRate", "set").mockImplementation((value) => { rate = value; });
  vi.spyOn(media, "play").mockImplementation(async () => { playing = true; });
  vi.spyOn(media, "pause").mockImplementation(() => { playing = false; });
  vi.spyOn(media, "load").mockImplementation(() => undefined);
  vi.stubGlobal("fetch", vi.fn(async (input: string, init?: RequestInit) => {
    const url = new URL(input, "http://localhost");
    const path = url.pathname;
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    requests.push(`${method} ${path}`);
    if (path === "/api/live/clock") return json({ now: Date.now() });
    if (path === "/api/live") return new Response(new ReadableStream<Uint8Array>({ start: (control) => { stream = control; } }));
    if (path === "/api/live/targets") return json({ targets: [{ id: "tv", name: "Living room", reachable: true, playing: null }] });
    if (path === "/api/live/targets/tv/join") return json({ result: "accepted" });
    if (path === "/api/parties" && method === "GET") return json({ parties: listed });
    if (path === "/api/parties") {
      started.push(body);
      const key = refused.shift();
      return key ? json({ error: "no", messageKey: key }, 403) : json({ id: "p1", code: "ABCD2345", expiresIn: 600 });
    }
    if (path === "/api/parties/inspect") {
      const answer: PartyPreview = { nonce: "n1", host: "Ben", members: ["Ben", "Cid"], position: 754, state: "playing", name: "Night Harbour" };
      return body.code === "WRONG" ? json({ error: "no", messageKey: "err.partyCode" }, 410) : json(answer);
    }
    if (path === "/api/parties/join") return json({ id: "p1" });
    if (path === "/api/parties/p1/code") return json({ code: "WXYZ2345", expiresIn: 600 });
    if (path === "/api/parties/p1/command") { commands.push(body); return failing ? json({ error: "no" }, 500) : json({ timeline: view().timeline }); }
    if (path === "/api/parties/p1/member" && method === "PUT") { reports.push(body); return json({ timeline: view().timeline }); }
    if (path === "/api/parties/p1/member") return new Response(null, { status: 204 });
    if (path === "/api/parties/p1") { changes.push(body); return new Response(null, { status: 204 }); }
    if (path === "/api/progress" && method === "POST") { progress.push({ party: new Headers(init!.headers).get("x-party") }); return new Response(null, { status: 204 }); }
    if (path === "/api/playback") {
      plays.push(body);
      return json({ id: "s1", mode: "direct", url: "/api/stream/s1", offset: 0, duration: 3600, hardware: false, acceleration: false,
        audioTracks: [], subtitleTracks: [], audioTrack: 0, subtitleTrack: null, quality: null, ...session });
    }
    if (/\/seek$/.test(path)) return json({ id: "s1", mode: "remux", url: "/api/stream/s1", offset: body.time, streamStart: body.time - 2, duration: 3600,
      hardware: false, acceleration: false, audioTracks: [], subtitleTracks: [], audioTrack: 0, subtitleTrack: null, quality: null });
    return json(null);
  }));
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Watching together", () => {
  it("says what somebody else did right after one's own step, and never one's own", async () => {
    await mount();
    await start();
    await act(async () => { void party.send({ action: "resume" }); });
    await show({ last: { seq: 5, by: "Ann", deed: "resume" } });
    expect(party.notice).toBe("");
    await show({ last: { seq: 6, by: "Ben", deed: "seek" } });
    expect(party.notice).toContain("Ben");
  });

  it("starts a party and says so only once its time line is here", async () => {
    await mount();
    expect(await start()).toBe(true);
    expect(started).toEqual([{ title: film, source: "key-one", position: 60 }]);
    expect(party.owns([film])).toBe(true);
    expect(party.owns([other, null])).toBe(false);
    expect(opened).toEqual([]);
  });

  it("falls back to the very file when the title cannot be answered for", async () => {
    await mount();
    refused = ["err.partyTitle"];
    await act(async () => { void party.start({ title: film, fallback: { kind: "file", path: "a.mkv" }, position: 0 }); });
    await flush();
    expect(started.map((entry) => entry.title)).toEqual([film, { kind: "file", path: "a.mkv" }]);
    refused = ["err.partyTitle"];
    let answer: boolean | undefined;
    await act(async () => { answer = await party.start({ title: film, position: 0 }); });
    expect(answer).toBe(false);
    expect(notes).toEqual(["Your account cannot open what this party is playing."]);
  });

  it("does not open again a title it has just given the party, whatever the account calls it", async () => {
    await mount();
    await start();
    const file: LiveTitle = { kind: "file", path: "a.mkv" };
    const own = { own: { title: file, name: "A" }, last: { seq: 5, by: "Ann", deed: "title" as const }, timeline: { revision: 9, state: "paused" as const, position: 0, at: Date.now() } };
    const serve = globalThis.fetch;
    let answer!: () => void;
    vi.stubGlobal("fetch", vi.fn((input: string, init?: RequestInit) => new URL(input, "http://localhost").pathname === "/api/parties/p1" && init?.method === "PATCH"
      ? new Promise((resolve) => { answer = () => resolve(new Response(null, { status: 204 })); }) : serve(input, init)));
    await act(async () => { void party.start({ title: other, position: 0 }); });
    await flush();
    await show(own);
    await act(async () => { answer(); });
    await flush();
    await show(own);
    expect(opened).toEqual([]);
    await show({ own: { title: other, name: "Second" }, timeline: { ...own.timeline, revision: 10 } });
    expect(opened).toHaveLength(1);
  });

  it("opens what somebody else chose while this device's own choice was still on its way", async () => {
    await mount();
    await start();
    const serve = globalThis.fetch;
    let answer!: () => void;
    vi.stubGlobal("fetch", vi.fn((input: string, init?: RequestInit) => new URL(input, "http://localhost").pathname === "/api/parties/p1" && init?.method === "PATCH"
      ? new Promise((resolve) => { answer = () => resolve(json({ error: "late" }, 409)); }) : serve(input, init)));
    await act(async () => { void party.start({ title: { kind: "file", path: "a.mkv" }, position: 0 }); });
    await flush();
    await show({ own: { title: other, name: "Second" }, last: { seq: 5, by: "Ben", deed: "title" }, timeline: { revision: 9, state: "paused", position: 0, at: Date.now() } });
    await act(async () => { answer(); });
    await flush();
    expect(opened).toEqual([[{ title: other, name: "Second" }, undefined]]);
  });

  it("opens what the party plays when the answer to this device's own change got lost", async () => {
    await mount();
    await start();
    const serve = globalThis.fetch;
    let lose!: () => void;
    vi.stubGlobal("fetch", vi.fn((input: string, init?: RequestInit) => new URL(input, "http://localhost").pathname === "/api/parties/p1" && init?.method === "PATCH"
      ? new Promise((_, reject) => { lose = () => reject(new TypeError("lost")); }) : serve(input, init)));
    await act(async () => { void party.start({ title: other, position: 0 }); });
    await flush();
    await show({ own: { title: other, name: "Second" }, last: { seq: 5, by: "Ann", deed: "title" }, timeline: { revision: 9, state: "paused", position: 0, at: Date.now() } });
    expect(opened).toEqual([]);
    await act(async () => { lose(); });
    await flush();
    expect(opened).toEqual([[{ title: other, name: "Second" }, undefined]]);

    await act(async () => { void party.start({ title: film, position: 0 }); });
    await flush();
    await show({ last: { seq: 6, by: "Ann", deed: "title" }, timeline: { revision: 10, state: "paused", position: 0, at: Date.now() } });
    await show({ own: { title: other, name: "Second" }, last: { seq: 7, by: "Ben", deed: "title" }, timeline: { revision: 11, state: "paused", position: 0, at: Date.now() } });
    expect(opened).toHaveLength(2);
    await act(async () => { lose(); });
    await flush();
    expect(opened).toHaveLength(2);
  });

  it("follows the next title after this device gave the party the one it already had", async () => {
    await mount();
    await start();
    const timeline = { revision: 9, state: "paused" as const, position: 0, at: Date.now() };
    await act(async () => { void party.start({ title: film, position: 0 }); });
    await flush();
    await show({ timeline, last: { seq: 5, by: "Ann", deed: "title" } });
    await show({ own: { title: other, name: "Second" }, last: { seq: 6, by: "Ben", deed: "title" }, timeline: { ...timeline, revision: 10 } });
    expect(opened).toEqual([[{ title: other, name: "Second" }, undefined]]);
  });

  it("offers the party this account already watches elsewhere before starting another", async () => {
    listed = [{ id: "p1", own: { title: film, name: "Night Harbour" }, here: false, members: ["Ann"] }];
    await mount();
    await act(async () => { void party.start({ title: film, position: 0 }); });
    await flush();
    expect(started).toEqual([]);
    expect(document.body.textContent).toContain("You are already watching this on another device.");
    await click(button("Start a new one"));
    expect(started).toHaveLength(1);
  });

  it("joins from a link and opens the title as this account has it", async () => {
    history.replaceState(null, "", "/?party=ABCD2345&x=1");
    await mount();
    expect(location.search).toBe("?x=1");
    expect(document.body.textContent).toContain("Invitation from: Ben");
    expect(document.body.textContent).toContain("Playing, at 12:34");
    await click(button("Watch here"));
    await show({ host: false, own: { title: { kind: "file", path: "Films/One.mkv" }, name: "One" }, source: "key-9" });
    expect(opened).toEqual([[{ title: { kind: "file", path: "Films/One.mkv" }, name: "One" }, "key-9"]]);
    await show({ host: false, own: { title: { kind: "file", path: "Films/One.mkv" }, name: "One" } });
    expect(opened).toHaveLength(1);
  });

  it("joins on a television without leaving anything open here", async () => {
    await mount();
    await act(async () => party.askToJoin());
    const input = document.querySelector<HTMLInputElement>(".party-card input")!;
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "WRONG"); input.dispatchEvent(new Event("input", { bubbles: true })); });
    await click(button("Continue"));
    expect(document.querySelector("[role=alert]")?.textContent).toContain("not valid any more");
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "ABCD 2345"); input.dispatchEvent(new Event("input", { bubbles: true })); });
    await click(button("Continue"));
    await click(document.querySelector(".party-card .live-tv-row"));
    expect(requests).toContain("POST /api/live/targets/tv/join");
    expect(notes).toEqual(["Living room is joining"]);
    expect(document.querySelector(".party-card")).toBeNull();
  });

  it("opens the next title when it changes, and names who changed it", async () => {
    await mount();
    await start();
    await show({ own: { title: other, name: "Second" }, last: { seq: 5, by: "Ben", deed: "title" } });
    expect(opened).toEqual([[{ title: other, name: "Second" }, undefined]]);
    expect(party.notice).toBe("Ben: playing Second");
  });

  it("keeps the party in a bar after the player closes, and leaves it when nobody else is there", async () => {
    await mount();
    await start();
    await act(async () => party.closed(false));
    await flush();
    expect(bar()?.textContent).toContain("Night Harbour");
    await show({ own: { title: other, name: "Second" } });
    expect(opened).toEqual([]);
    await click(button("Return"));
    expect(opened.at(-1)![0].name).toBe("Second");
    expect(bar()).toBeNull();
    await show(alone);
    await act(async () => party.closed(false));
    await flush();
    expect(requests).toContain("DELETE /api/parties/p1/member");
    expect(bar()).toBeNull();
  });

  it("comes back to its party after a reload, and only as the same account", async () => {
    localStorage.setItem("party", JSON.stringify({ account: "ann", id: "p1" }));
    listed = [{ id: "p1", own: { title: film, name: "Night Harbour" }, here: true, members: ["Ann", "Ben"] }];
    await mount();
    await later(500);
    await show({ members: view().members.map((member) => ({ ...member, status: "loading" })) });
    expect(bar()?.textContent).toContain("Watching: Ben");
    // Its account may be watching on another device, which records then.
    expect(reports.at(-1)).toMatchObject({ status: "apart" });
    await end("ended");
    expect(bar()).toBeNull();
    expect(notes).toEqual(["Watching together has ended."]);
    localStorage.setItem("party", JSON.stringify({ account: "someone", id: "p1" }));
    requests = [];
    act(() => root.unmount());
    root = createRoot(host);
    await mount();
    await later(500);
    expect(requests).toEqual([]);
  });

  it("leaves the party to the tab that is in it, and gives it up to one that takes it", async () => {
    const other = new BroadcastChannel("party");
    const busy = ({ data }: MessageEvent) => { if (data.asked === "p1") other.postMessage({ taken: "p1" }); };
    try {
      other.addEventListener("message", busy);
      localStorage.setItem("party", JSON.stringify({ account: "ann", id: "p1" }));
      listed = [{ id: "p1", own: { title: film, name: "Night Harbour" }, here: true, members: ["Ann", "Ben"] }];
      await mount();
      await later(500);
      expect(requests).not.toContain("GET /api/live");
      other.removeEventListener("message", busy);
      await start();
      expect(party.party?.id).toBe("p1");
      other.postMessage({ taken: "p1" });
      await later(50);
      expect(party.party).toBeNull();
      expect(requests).not.toContain("DELETE /api/parties/p1/member");
      expect(localStorage.getItem("party")).toContain("p1");
    } finally { other.close(); }
  });

  it("answers whoever asked to start when the choice is closed", async () => {
    listed = [{ id: "p1", own: { title: film, name: "Night Harbour" }, here: false, members: ["Ann"] }];
    await mount();
    let answer: boolean | undefined;
    await act(async () => { void party.start({ title: film, position: 0 }).then((value) => { answer = value; }); });
    await flush();
    await click(button("Close"));
    expect(answer).toBe(false);
  });

  it("still follows when the first message comes late", async () => {
    await mount();
    await act(async () => { void party.start({ title: film, position: 60 }); });
    await later(3_300);
    await show();
    expect(party.owns([film])).toBe(true);
  });

  it("is not offered to a child, who may still join", async () => {
    await mount(undefined, { child: true });
    expect([party.available, party.canJoin]).toEqual([false, true]);
  });

  it("says when the account may not play what follows", async () => {
    await mount();
    await start();
    await end("access");
    expect(notes[0]).toContain("cannot play this title");
    expect(party.party).toBeNull();
  });

  it("makes links others can open", () => {
    expect(partyLink("AB", new URL("https://films.example/app/?x=1"))).toBe("https://films.example/app/?party=AB");
    expect(partyLink("AB", new URL("http://localhost:8080/"))).toBeNull();
    expect(partyLinkCode("?party=ABCD2345")).toBe("ABCD2345");
    expect(partyLinkCode(`?party=${"A".repeat(30)}`)).toBeNull();
  });
});

describe("The player in a party", () => {
  const together = async (over: Partial<PartyView> = {}, player: Partial<Parameters<typeof Player>[0]> = {}) => {
    await mount(player);
    await loaded();
    await start(over);
    await later(300);
  };

  it("starts one from its own button and shows the invitation", async () => {
    await mount({});
    await loaded();
    await act(async () => { button("Watch together")!.click(); });
    await flush();
    await show(alone);
    expect(started[0]).toMatchObject({ title: film, source: "key-one" });
    expect(document.querySelector("#player-party")?.textContent).toContain("ABCD 2345");
    expect(document.querySelector(".party-members")).toBeNull();
  });

  it("opens the invitation by itself when one was started on the title's page", async () => {
    await together(alone);
    expect(document.querySelector(".player-party .scan-code")?.textContent).toBe("ABCD 2345");
  });

  it("names the device when one account is here twice", async () => {
    await together({ members: view().members.map((entry) => ({ ...entry, name: "Ann", device: entry.you ? "Safari · iOS" : "Living room" })) });
    await click(button("Watch together"));
    expect([...document.querySelectorAll(".party-members small")].map((entry) => entry.textContent)).toEqual(["Safari · iOS · Together with the others", "Living room · Together with the others"]);
  });

  it("keeps the panel closed for somebody who joined", async () => {
    await together({ host: false, members: view().members.map((entry) => ({ ...entry, host: !entry.host })) });
    expect(document.querySelector("#player-party")).toBeNull();
  });

  it("shows the others first once they are here, and the invitation on request", async () => {
    await together();
    await click(button("Watch together"));
    expect([...document.querySelectorAll(".party-members strong")].map((entry) => entry.textContent)).toEqual(["Ann (you)", "Ben"]);
    expect(document.querySelector(".player-party .scan-code")).toBeNull();
    await click(button("Invite"));
    expect(document.querySelector(".player-party .scan-code")?.textContent).toBe("ABCD 2345");
    expect(document.querySelector(".party-members")).toBeNull();
    await click(button("Back"));
    expect(document.querySelectorAll(".party-members li")).toHaveLength(2);
  });

  it("copies the link on a server without HTTPS, and shows it when the browser refuses", async () => {
    const page = (globalThis as unknown as { jsdom: { reconfigure(options: { url: string }): void } }).jsdom;
    const before = location.href;
    let allowed = true;
    let copied = "";
    document.execCommand = vi.fn(() => { copied = [...document.querySelectorAll("textarea")].at(-1)!.value; return allowed; });
    page.reconfigure({ url: "http://nas.example:8080/" });
    try {
      await together(alone);
      await click(button("Copy the link"));
      expect(copied).toBe("http://nas.example:8080/?party=ABCD2345");
      expect(button("Copied")).toBeTruthy();
      await later(2_600);
      allowed = false;
      await click(button("Copy the link"));
      expect(document.querySelector("#player-party [role=alert]")?.textContent).toContain("http://nas.example:8080/?party=ABCD2345");
    } finally { page.reconfigure({ url: before }); }
  });

  it("says over the picture that the version is of another length than the host's, once, and offers another", async () => {
    let asked = 0;
    const sources = { lead: [row()], leadLabel: "This one", groups: [], onOpen: () => { asked += 1; }, onSwitch: () => undefined };
    const guest = { host: false, duration: 3580 };
    const hint = () => document.querySelector(".player-hint")?.textContent ?? "";
    await together(guest, { sources });
    await later(1_600);
    expect(hint()).toContain("not as long as the host");
    await click(button("Choose another source"));
    expect(asked).toBe(1);
    expect(document.querySelector("#player-sources")).toBeTruthy();
    await click(document.querySelector("#player-sources .player-settings-head button"));
    await later(1_800);
    expect(hint()).toBe("");
    await show({ ...guest, duration: 3640 });
    await later(1_600);
    expect(hint()).toContain("not as long as the host");
  });

  it("keeps quiet about a few seconds and about the host's own version", async () => {
    await together({ host: false, duration: 3597 });
    await later(1_700);
    expect(document.querySelector(".player-hint")).toBeNull();
    await show({ host: true, duration: 3000 });
    await later(1_700);
    expect(document.querySelector(".player-hint")).toBeNull();
  });

  it("gives way to a newer move of somebody else, not to its own", async () => {
    const seq = (last: PartyView["last"], revision: number, position: number) => ({ last, timeline: { revision, state: "paused" as const, position, at: Date.now() } });
    await together();
    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })); });
    await show(seq({ seq: 7, by: "Ben", deed: "seek" }, 2, 900));
    await later(450);
    expect(commands).toEqual([]);
    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })); });
    await show(seq({ seq: 8, by: "Ann", deed: "seek" }, 3, 910));
    await later(450);
    expect(commands).toEqual([expect.objectContaining({ action: "seek", revision: 3 })]);
    commands = [];
    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })); });
    await show({ ...seq({ seq: 9, by: "Ann", deed: "title" }, 4, 0), own: { title: other, name: "Other" } });
    await later(450);
    expect(commands).toEqual([]);
  });

  it("asks again after a report that got lost or was overtaken", async () => {
    await together();
    const before = reports.length;
    await show({ members: view().members.map((member) => ({ ...member, status: "loading" })) });
    await later(2_600);
    expect(reports.length).toBeGreaterThan(before);
    expect(reports.at(-1)).toMatchObject({ status: "ready" });
  });

  it("plays on when one leaves while the picture only waits for the others", async () => {
    await together();
    await show({ timeline: { revision: 2, state: "waiting", position: 60, at: Date.now() }, waitingFor: ["Ben"] });
    expect(playing).toBe(false);
    await act(async () => { void party.leave(); });
    await flush();
    expect(playing).toBe(true);
  });

  it("asks Still watching? after episodes that followed by themselves, and does not count one that failed", async () => {
    const line = { state: "playing" as const, position: 3600, at: Date.now() };
    const offered = () => document.querySelector(".player-up-next");
    const ended = async () => { await act(async () => { video().dispatchEvent(new Event("ended")); }); await flush(); };
    await together({ next: "S1 · E2", timeline: { revision: 1, ...line } }, { autoNext: true, upNextAt: "end", stillWatching: "2" });
    failing = true;
    await ended();
    expect(offered()).not.toBeNull();
    await later(5_300);
    expect(commands.at(-1)).toMatchObject({ action: "next" });
    failing = false;
    await ended();
    expect(offered()).not.toBeNull();
    await later(5_300);
    await show({ next: "S1 · E3", timeline: { revision: 2, ...line }, last: { seq: 5, by: "Ann", deed: "title" } });
    await ended();
    expect(document.querySelector(".player-still-watching")).not.toBeNull();
  }, 30_000);

  it("stays paused when one leaves a paused party", async () => {
    await together();
    await act(async () => { void party.leave(); });
    await flush();
    expect(playing).toBe(false);
  });

  it("goes where the time line stands and reports itself ready", async () => {
    await together();
    expect(video().currentTime).toBe(60);
    expect(reports.at(-1)).toEqual({ revision: 1, status: "ready", duration: 3600 });
    expect(playing).toBe(false);
  });

  it("asks the party instead of pausing or moving on its own", async () => {
    await together();
    await click(button("Play"));
    expect(commands).toEqual([{ action: "resume" }]);
    expect(playing).toBe(false);
    await show({ timeline: { revision: 2, state: "playing", position: 60, at: Date.now() } });
    await later(300);
    expect(playing).toBe(true);
    await click(button("Pause"));
    expect(commands.at(-1)).toEqual({ action: "pause" });
    expect(playing).toBe(true);
    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })); });
    await later(700);
    expect(commands.at(-1)).toMatchObject({ action: "seek", revision: 2 });
    const before = commands.length;
    const from = video().currentTime;
    for (let press = 0; press < 3; press += 1) await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })); });
    await later(700);
    expect(commands).toHaveLength(before + 1);
    const { position } = commands.at(-1) as { position: number };
    expect(position - from).toBeGreaterThan(28);
  });

  it("lets a guest without control pause only here, and come back", async () => {
    await together({ host: false, canControl: false, control: "host", timeline: { revision: 2, state: "playing", position: 60, at: Date.now() } });
    await later(1000);
    expect(playing).toBe(true);
    await click(button("Pause"));
    expect(commands).toEqual([]);
    expect(playing).toBe(false);
    expect(reports.at(-1)).toMatchObject({ status: "apart" });
    expect(document.body.textContent).toContain("Paused only for you.");
    await click(button("Catch up"));
    await later(1300);
    expect(playing).toBe(true);
    expect(reports.at(-1)).toMatchObject({ status: "ready" });
  });

  it("plays at the speed of the others whatever this device remembers", async () => {
    localStorage.setItem("player-speed", "1.5");
    await together({ timeline: { revision: 2, state: "playing", position: 60, at: Date.now() } });
    expect(rate).toBe(1);
    await click(button("Player settings") ?? document.querySelector(".player-settings-toggle"));
    expect(document.querySelector<HTMLSelectElement>('select[aria-label="Playback speed"], select[aria-label="Speed"]')?.disabled).toBe(true);
  });

  it("names those who are waited for", async () => {
    await together({ waitingFor: ["Ben"], timeline: { revision: 2, state: "waiting", position: 60, at: Date.now() } });
    expect(document.querySelector(".player-party-says")?.textContent).toContain("Waiting for Ben");
  });

  it("marks the progress it saves, up to the last report before leaving", async () => {
    await together({ timeline: { revision: 2, state: "playing", position: 60, at: Date.now() } });
    await act(async () => { video().currentTime = 400; video().dispatchEvent(new Event("timeupdate", { bubbles: true })); });
    await click(button("Watch together"));
    await click(button("Leave"));
    await later(50);
    await act(async () => { await api.saveProgress({ key: "k", position: 1, duration: 2 } as never); });
    expect(progress.at(-1)).toEqual({ party: null });
    expect(requests).toContain("DELETE /api/parties/p1/member");
    expect(party.party).toBeNull();
  });
});
