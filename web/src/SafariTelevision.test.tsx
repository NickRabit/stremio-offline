// @vitest-environment jsdom
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { AirPlayFilm } from "./airplay";
import { api } from "./api";
import { forgetTelevision, SafariTelevision } from "./SafariTelevision";
import type { AirPlayVideo } from "./safari-airplay";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | null = null;
const render = (element: ReactElement) => act(() => { root = createRoot(document.body.appendChild(document.createElement("div"))); root.render(element); });
const says = (text: string) => document.body.textContent!.includes(text);
const buttons = (name: string) => [...document.querySelectorAll("button")].filter((one) => (one.getAttribute("aria-label") ?? one.textContent!.trim()) === name);
const click = (name: string) => act(async () => { buttons(name).at(-1)!.click(); });
const choose = (label: string, value: string) => act(async () => {
  const select = [...document.querySelectorAll("label")].find((one) => one.textContent!.startsWith(label))!.querySelector("select")!;
  select.value = value;
  select.dispatchEvent(new Event("change", { bubbles: true }));
});
const emit = (name: string) => act(async () => { video().dispatchEvent(new Event(name)); });

const film = (over: Partial<AirPlayFilm> = {}): AirPlayFilm => ({
  saved: null, source: { sourceId: "s", kind: "library" }, position: 100, duration: 1000, playing: true, sound: 0, subtitle: null,
  texts: { wanted: null, delay: 0, list: [{ id: "embedded:0", label: "Čeština", embedded: 0 }, { id: "addon:0", label: "English", subtitleId: "x" }] },
  title: "Film", line: "", poster: null, progress: null, ...over,
});
const made = (over: object = {}) => ({
  id: "p", mode: "remux", url: "/p/1/texts.m3u8?airplay=k", offset: 0, whole: true, duration: 1000, audioTracks: [], subtitleTracks: [], audioTrack: 0,
  texts: [{ id: "embedded:0", label: "Čeština" }, { id: "addon:0", label: "English" }], ...over,
});

let wireless = false, start: ReturnType<typeof vi.fn>, stop: ReturnType<typeof vi.fn>, place = 0, hdrScreen = true;
const plays = vi.fn(), pauses = vi.fn(), picker = vi.fn();
const tracks = [{ mode: "disabled" }, { mode: "disabled" }];
const proto = HTMLMediaElement.prototype as unknown as Record<string, unknown>;

beforeEach(() => {
  vi.useFakeTimers();
  forgetTelevision();
  wireless = false; place = 0; hdrScreen = true;
  for (const track of tracks) track.mode = "disabled";
  for (const spy of [plays, pauses, picker]) spy.mockClear();
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(async () => { plays(); });
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => { pauses(); });
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => undefined);
  Object.defineProperty(proto, "currentTime", { configurable: true, get: () => place, set: (value: number) => { place = value; } });
  Object.defineProperty(proto, "textTracks", { configurable: true, get: () => tracks });
  Object.defineProperty(proto, "webkitCurrentPlaybackTargetIsWireless", { configurable: true, get: () => wireless });
  proto.webkitShowPlaybackTargetPicker = picker;
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("dynamic-range") && hdrScreen, addEventListener() {}, removeEventListener() {} }));
  start = vi.spyOn(api, "startForTelevision").mockImplementation(async () => made() as never) as never;
  stop = vi.spyOn(api, "stopPlayback").mockResolvedValue(undefined as never) as never;
  vi.spyOn(api, "pingPlayback").mockResolvedValue(undefined as never);
});
afterEach(() => { act(() => root?.unmount()); root = null; document.body.textContent = ""; vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); delete proto.webkitShowPlaybackTargetPicker; delete proto.webkitCurrentPlaybackTargetIsWireless; delete proto.textTracks; delete proto.currentTime; });

const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(0); });
const video = () => document.querySelector("video") as AirPlayVideo;
const loaded = async () => { await settle(); await act(async () => { video().dispatchEvent(new Event("loadedmetadata")); }); };
const television = async (on = true) => { wireless = on; await act(async () => { video().dispatchEvent(new Event("webkitcurrentplaybacktargetiswirelesschanged")); }); };
const open = async (given = film()) => {
  const onDone = vi.fn(), onPlace = vi.fn();
  render(<SafariTelevision film={given} sounds={[{ index: 0 }, { index: 1 }] as never} soundLabel={(track) => `Sound ${track.index}`} onPlace={onPlace} onDone={onDone}/>);
  await loaded();
  return { onDone, onPlace };
};
const src = () => video().getAttribute("src");
const asked = () => start.mock.calls.map(([, body]) => body as Record<string, any>);

test("the film waits for the television without a sound and starts there where it stood", async () => {
  await open();
  expect(asked()[0]).toMatchObject({ time: 100, audioTrack: 0, ordinaryPicture: false });
  expect(place).toBe(100);
  expect(plays).not.toHaveBeenCalled();
  await click("Choose a television");
  expect(picker).toHaveBeenCalledOnce();
  expect(video().muted).toBe(true);
  place = 109;
  await television();
  expect(video().muted).toBe(false);
  expect(place).toBe(100);
  expect(says("Playing on the television")).toBe(true);
});

test("nobody chose a television, so the film behind the list stops", async () => {
  await open();
  await click("Choose a television");
  pauses.mockClear();
  await act(async () => { await vi.advanceTimersByTimeAsync(89_000); });
  expect(pauses).not.toHaveBeenCalled();
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  expect(pauses).toHaveBeenCalled();
});

test("the way back says the place, the subtitles and whether it played, and ends the playback", async () => {
  const { onDone, onPlace } = await open();
  await television();
  place = 250;
  await emit("timeupdate");
  expect(onPlace).toHaveBeenLastCalledWith(250, expect.any(Boolean));
  await choose("Subtitles", "addon:0");
  expect(tracks.map(({ mode }) => mode)).toEqual(["disabled", "showing"]);
  expect(start).toHaveBeenCalledTimes(1);
  await click("Pause");
  await click("Continue here");
  expect(onDone).toHaveBeenCalledWith({ position: 250, playing: false, sound: 0, ended: false, subtitle: "addon:0" });
  expect(stop).toHaveBeenCalledWith("p");
});

test("an HDR film goes without the list of subtitles until some are wanted", async () => {
  start.mockImplementation(async (_id: string, body: { ordinaryPicture: boolean }) => made({ playing: body.ordinaryPicture ? {} : { hdr: "hdr10" }, ordinaryPicture: true }));
  await open();
  expect(src()).toBe("/p/1/index-0.m3u8?airplay=k");
  await television();
  await choose("Subtitles", "embedded:0");
  await loaded();
  expect(asked()[1]).toMatchObject({ time: 100, ordinaryPicture: false, texts: { wanted: "embedded:0" } });
  expect(src()).toBe("/p/1/texts.m3u8?airplay=k");
  // The television stands over it, which is all it says.
  await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
  await loaded();
  expect(asked().at(-1)).toMatchObject({ ordinaryPicture: true, texts: { wanted: "embedded:0" } });
  expect(says("ordinary colours")).toBe(true);
  const count = start.mock.calls.length;
  await choose("Subtitles", "");
  await loaded();
  expect(asked()[count]).toMatchObject({ ordinaryPicture: false, texts: { wanted: null } });
});

test("a computer without HDR asks for ordinary colours at once, because it would refuse the film itself", async () => {
  hdrScreen = false;
  start.mockImplementation(async () => made({ ordinaryPicture: true }));
  await open(film({ texts: { ...film().texts!, wanted: "embedded:0" } }));
  expect(asked()).toHaveLength(1);
  expect(asked()[0]).toMatchObject({ ordinaryPicture: true });
});

test("when the server cannot make ordinary colours, the film goes in HDR without subtitles and says so", async () => {
  hdrScreen = false;
  start.mockImplementationOnce(async () => { throw new Error("no"); });
  start.mockImplementation(async () => made({ playing: { hdr: "hdr10" } }));
  await open(film({ texts: { ...film().texts!, wanted: "embedded:0" } }));
  expect(asked().map((body) => body.ordinaryPicture)).toEqual([true, false]);
  expect(src()).toBe("/p/1/index-0.m3u8?airplay=k");
  expect(says("cannot get to the television")).toBe(true);
});

test("a film played as it is gets prepared again for its subtitles and for another sound", async () => {
  start.mockImplementation(async (_id: string, body: { texts: { wanted: string | null } }) => made(body.texts.wanted ? {} : { mode: "direct", url: "/m?airplay=k" }));
  await open();
  expect(src()).toBe("/m?airplay=k");
  await choose("Subtitles", "embedded:0");
  await loaded();
  expect(src()).toBe("/p/1/texts.m3u8?airplay=k");
  await choose("Sound", "1");
  await loaded();
  expect(asked().at(-1)).toMatchObject({ audioTrack: 1, texts: { wanted: "embedded:0" } });
  expect(stop).toHaveBeenCalledTimes(2);
});

test("a playback that comes after the viewer went back is ended", async () => {
  let give: (value: unknown) => void = () => undefined;
  start.mockImplementation(() => new Promise((done) => { give = done; }));
  const onDone = vi.fn();
  render(<SafariTelevision film={film()} sounds={[]} soundLabel={() => ""} onPlace={vi.fn()} onDone={onDone}/>);
  await settle();
  await click("Continue here");
  expect(onDone).toHaveBeenCalledWith(expect.objectContaining({ position: 100, playing: true }));
  give(made({ id: "late" }));
  await settle();
  expect(stop).toHaveBeenCalledWith("late");
});

test("a television switched off leaves the film standing at its place", async () => {
  const { onPlace } = await open();
  await television();
  place = 300;
  await emit("timeupdate");
  pauses.mockClear();
  await television(false);
  expect(pauses).toHaveBeenCalled();
  expect(onPlace).toHaveBeenLastCalledWith(300, true);
  expect(buttons("Choose a television")).toHaveLength(1);
});
