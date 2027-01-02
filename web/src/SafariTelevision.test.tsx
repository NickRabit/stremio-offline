// @vitest-environment jsdom
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { AirPlayFilm } from "./airplay";
import { api } from "./api";
import { forgetTelevision, SafariTelevision, type TelevisionControls } from "./SafariTelevision";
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

let wireless = false, start: ReturnType<typeof vi.fn>, stop: ReturnType<typeof vi.fn>, place = 0, hdrScreen = true, standing = true, fetched: number | undefined = 20, reads = { asked: 0, took: 0 }, conversion = "running";
const plays = vi.fn(), pauses = vi.fn(), picker = vi.fn();
const tracks = [{ mode: "disabled" }, { mode: "disabled" }];
const proto = HTMLMediaElement.prototype as unknown as Record<string, unknown>;

beforeEach(() => {
  vi.useFakeTimers();
  forgetTelevision();
  wireless = false; place = 0; hdrScreen = true; standing = true; fetched = 20; reads = { asked: 0, took: 0 }; conversion = "running";
  for (const track of tracks) track.mode = "disabled";
  for (const spy of [plays, pauses, picker]) spy.mockClear();
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(async () => { standing = false; plays(); });
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => { standing = true; pauses(); });
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => undefined);
  Object.defineProperty(proto, "currentTime", { configurable: true, get: () => place, set: (value: number) => { place = value; } });
  Object.defineProperty(proto, "paused", { configurable: true, get: () => standing });
  Object.defineProperty(proto, "textTracks", { configurable: true, get: () => tracks });
  Object.defineProperty(proto, "webkitCurrentPlaybackTargetIsWireless", { configurable: true, get: () => wireless });
  proto.webkitShowPlaybackTargetPicker = picker;
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("dynamic-range") && hdrScreen, addEventListener() {}, removeEventListener() {} }));
  start = vi.spyOn(api, "startForTelevision").mockImplementation(async () => made() as never) as never;
  stop = vi.spyOn(api, "stopPlayback").mockResolvedValue(undefined as never) as never;
  vi.spyOn(api, "playbackStatus").mockImplementation(async () => ({ generation: 1, conversion, fetched, television: reads }) as never);
  vi.spyOn(api, "pingPlayback").mockResolvedValue(undefined as never);
});
afterEach(() => { act(() => root?.unmount()); root = null; document.body.textContent = ""; vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); delete proto.webkitShowPlaybackTargetPicker; delete proto.webkitCurrentPlaybackTargetIsWireless; delete proto.textTracks; delete proto.currentTime; delete proto.paused; });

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

test("the film plays here aloud while the television is chosen and starts there where it stood", async () => {
  await open();
  expect(asked()[0]).toMatchObject({ time: 100, audioTrack: 0, ordinaryPicture: false });
  expect(place).toBe(100);
  expect(plays).not.toHaveBeenCalled();
  await click("Choose a television");
  expect(picker).toHaveBeenCalledOnce();
  // Safari takes a film without a sound for one nobody plays, and sends the television only what stands behind it.
  expect(video().muted, "aloud").toBe(false);
  expect(plays.mock.invocationCallOrder[0]).toBeLessThan(picker.mock.invocationCallOrder[0]!);
  expect(video().className).toContain("shown");
  place = 109;
  await television();
  expect(place).toBe(100);
  expect(says("Playing on the television")).toBe(true);
});

/** The film moves here and nothing was chosen. */
const moves = async (seconds: number) => { for (let n = 0; n < seconds; n += 1) { if (!standing) place += 1; await act(async () => { await vi.advanceTimersByTimeAsync(1000); }); } };

test("nobody chose a television, so the film behind the list stops", async () => {
  await open();
  await click("Choose a television");
  pauses.mockClear();
  await moves(59);
  expect(pauses).not.toHaveBeenCalled();
  await moves(3);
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

const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const film2hdr = () => start.mockImplementation(async (_id: string, body: { ordinaryPicture: boolean }) => made({ playing: body.ordinaryPicture ? {} : { hdr: "hdr10" }, ordinaryPicture: true }));
/** The television plays on for so many seconds. */
const runs = async (seconds: number) => { for (let n = 0; n < seconds; n += 1) { place += 1; await emit("timeupdate"); await pass(1000); } };

test("a pause from the television's own remote stays a pause, and so does a play", async () => {
  const { onPlace } = await open();
  await television();
  await runs(5);
  standing = true;
  await emit("pause");
  expect(buttons("Play")).toHaveLength(1);
  expect(onPlace).toHaveBeenLastCalledWith(place, true);
  await pass(120_000);
  expect(start).toHaveBeenCalledTimes(1);
  standing = false;
  await emit("play");
  expect(buttons("Pause")).toHaveLength(1);
});

test("a television lost while another sound is prepared lets the film play here only for a moment", async () => {
  const { onPlace } = await open();
  await television();
  await choose("Sound", "1");
  await television(false);
  await loaded();
  expect(says("Playing on the television")).toBe(false);
  await moves(10);
  expect(standing).toBe(true);
  expect(onPlace).toHaveBeenLastCalledWith(100, true);
  expect(buttons("Choose a television")).toHaveLength(1);
});

test("a television that takes the next stream only once it plays gets it back", async () => {
  await open();
  await television();
  await choose("Sound", "1");
  wireless = false;
  await loaded();
  place = 103;
  await television();
  expect(place).toBe(100);
  expect(says("Playing on the television")).toBe(true);
});

test("an HDR film that has played and then waits for the server is not taken as refused", async () => {
  film2hdr();
  await open();
  await television();
  await runs(5);
  await pass(30_000);
  expect(start).toHaveBeenCalledTimes(1);
});

test("a television that has got nothing of the film yet has refused nothing", async () => {
  film2hdr();
  fetched = 0;
  await open();
  await television();
  await pass(30_000);
  expect(start).toHaveBeenCalledTimes(1);
  fetched = 12;
  await pass(3000);
  expect(asked().at(-1)).toMatchObject({ ordinaryPicture: true });
});

test("what the stream before says while the next one is made does not count", async () => {
  await open();
  await television();
  let give: (value: unknown) => void = () => undefined;
  start.mockImplementation(() => new Promise((ready) => { give = ready; }));
  await choose("Sound", "1");
  await emit("error");
  await emit("error");
  expect(start).toHaveBeenCalledTimes(2);
  give(made({ id: "next" }));
  await loaded();
  expect(says("Playing on the television")).toBe(true);
});

test("a second break gets its own repair once the film has played well, and a failure ends the playback", async () => {
  await open();
  await television();
  await runs(3);
  await emit("error");
  await loaded();
  await runs(40);
  await emit("error");
  await loaded();
  expect(start).toHaveBeenCalledTimes(3);
  expect(asked().at(-1)).toMatchObject({ time: place });
  stop.mockClear();
  await emit("error");
  expect(buttons("Try again")).toHaveLength(1);
  expect(stop).toHaveBeenCalledOnce();
  vi.mocked(api.pingPlayback).mockClear();
  await pass(120_000);
  expect(api.pingPlayback).not.toHaveBeenCalled();
});

test("a row of quick steps makes one new conversion", async () => {
  start.mockImplementation(async () => made({ whole: undefined, offset: 100 }));
  await open();
  await television();
  for (let n = 0; n < 9; n += 1) await click("Forward 10 seconds");
  await pass(600);
  expect(asked().slice(1).map(({ time }) => time)).toEqual([190]);
});

test("turning the subtitles off leaves an ordinary film as it is", async () => {
  hdrScreen = false;
  await open(film({ texts: { ...film().texts!, wanted: "embedded:0" } }));
  await television();
  await choose("Subtitles", "");
  await settle();
  expect(start).toHaveBeenCalledTimes(1);
});

test("the sleep timer stops the film on the television and it stays so after the way back", async () => {
  const stopsIt = { current: null as TelevisionControls | null }, onDone = vi.fn();
  render(<SafariTelevision film={film()} sounds={[]} soundLabel={() => ""} controlsRef={stopsIt} onPlace={vi.fn()} onDone={onDone}/>);
  await loaded();
  await television();
  act(() => stopsIt.current!.sleep());
  expect(standing).toBe(true);
  await click("Continue here");
  expect(onDone).toHaveBeenCalledWith(expect.objectContaining({ playing: false }));
});

test("the keys stay with the dialog when its button goes", async () => {
  await open();
  act(() => buttons("Choose a television")[0]!.focus());
  await television();
  expect(document.querySelector("[role=dialog]")!.contains(document.activeElement)).toBe(true);
});

test("the keys of the phone and of the television's remote reach the film on the television", async () => {
  const keys = { current: null as TelevisionControls | null };
  render(<SafariTelevision film={film()} sounds={[]} soundLabel={() => ""} controlsRef={keys} onPlace={vi.fn()} onDone={vi.fn()}/>);
  await loaded();
  await television();
  act(() => keys.current!.pause());
  expect(standing).toBe(true);
  expect(buttons("Play")).toHaveLength(1);
  act(() => keys.current!.play());
  expect(standing).toBe(false);
  act(() => keys.current!.seek(500));
  expect(place).toBe(500);
});

const wantsText = () => film({ texts: { ...film().texts!, wanted: "embedded:0" } });

test("a television that stays black without a word gets the film in ordinary colours, and so does the next film", async () => {
  film2hdr();
  await open(wantsText());
  await click("Choose a television");
  reads = { asked: 3, took: 0 };
  await moves(2);
  await pass(4000);
  expect(says("up to ten seconds")).toBe(true);
  await pass(6000);
  expect(asked().at(-1)).toMatchObject({ ordinaryPicture: true, time: 100 });
  await loaded();
  expect(standing).toBe(false);
  await television();
  expect(says("Playing on the television")).toBe(true);
  act(() => root!.unmount());
  wireless = false;
  await open(wantsText());
  expect(asked().at(-1)).toMatchObject({ ordinaryPicture: true });
});

test("a film that stands because the server has not sent it was refused by nobody", async () => {
  film2hdr();
  fetched = 1;
  await open(wantsText());
  await click("Choose a television");
  await pass(30_000);
  expect(start).toHaveBeenCalledTimes(1);
});

test("a television that takes no form of the film is said to have failed", async () => {
  await open();
  await click("Choose a television");
  reads = { asked: 3, took: 0 };
  await pass(25_000);
  expect(start).toHaveBeenCalledTimes(2);
  await loaded();
  await pass(25_000);
  expect(says("did not take the film")).toBe(true);
});

const onPhone = () => vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X)");

test("an iPhone offers the list to bring the sound back, and goes on once the television is left", async () => {
  onPhone();
  const { onDone } = await open();
  await television();
  await click("Continue here");
  expect(onDone).not.toHaveBeenCalled();
  expect(standing).toBe(true);
  expect(says("Pick this device in the list")).toBe(true);
  await click("Bring the sound back here");
  expect(picker).toHaveBeenCalledOnce();
  await television(false);
  expect(onDone).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ position: 100, playing: true }));
});

test("the way back asks for the list also from a black television, and a second press leaves at once", async () => {
  onPhone();
  const { onDone } = await open();
  await click("Choose a television");
  await pass(4000);
  await click("Continue here");
  expect(onDone).not.toHaveBeenCalled();
  await click("Continue here");
  expect(onDone).toHaveBeenCalledOnce();
});

test("an iPhone where the list was never opened goes back at once, and after the list it asks about the sound", async () => {
  onPhone();
  const first = await open();
  await click("Continue here");
  expect(first.onDone).toHaveBeenCalledOnce();
  act(() => root!.unmount());
  const { onDone } = await open();
  await click("Choose a television");
  await moves(4);
  await click("Continue here");
  expect(says("If the sound plays elsewhere")).toBe(true);
  await click("Continue here");
  expect(onDone).toHaveBeenCalledOnce();
});

test("a television that WebKit says nothing of is known from the server, and the film goes on where it is", async () => {
  onPhone();
  const { onDone } = await open();
  await click("Choose a television");
  await moves(3);
  reads = { asked: 4, took: 2 };
  await moves(3);
  expect(says("Playing on the television")).toBe(false);
  await moves(5);
  expect(says("Playing on the television")).toBe(true);
  expect(place).toBe(111);
  await emit("timeupdate");
  await click("Pause");
  expect(standing).toBe(true);
  await click("Continue here");
  expect(says("The sound still goes to the television")).toBe(true);
  await click("Continue here");
  expect(onDone).toHaveBeenCalledWith(expect.objectContaining({ position: 111 }));
});

test("a slider that is let go moves the film once", async () => {
  await open();
  await television();
  const slider = document.querySelector("input[type=range]") as HTMLInputElement;
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  for (const value of ["300", "400"]) act(() => { set.call(slider, value); slider.dispatchEvent(new Event("input", { bubbles: true })); });
  expect(place).toBe(100);
  act(() => { slider.dispatchEvent(new Event("change", { bubbles: true })); });
  expect(place).toBe(400);
});

test("subtitles are found by their name when the browser orders them its own way", async () => {
  Object.assign(tracks[0]!, { label: "English" }); Object.assign(tracks[1]!, { label: "Čeština" });
  await open(wantsText());
  expect(tracks.map(({ mode }) => mode)).toEqual(["disabled", "showing"]);
  for (const track of tracks) delete (track as { label?: string }).label;
});

test("a film that stands with no television near is no refusal, and neither is an error or a broken conversion", async () => {
  film2hdr();
  await open(wantsText());
  await click("Choose a television");
  await pass(20_000);
  expect(start).toHaveBeenCalledTimes(1);
  await pass(50_000);
  expect(standing).toBe(true);
  act(() => root!.unmount());
  await open(wantsText());
  expect(asked().at(-1)).toMatchObject({ ordinaryPicture: false });
  await click("Choose a television");
  conversion = "failed";
  await pass(10_000);
  act(() => root!.unmount());
  conversion = "running";
  await open(wantsText());
  expect(asked().at(-1)).toMatchObject({ ordinaryPicture: false });
  await emit("error");
  act(() => root!.unmount());
  await open(wantsText());
  expect(asked().at(-1)).toMatchObject({ ordinaryPicture: false });
});

test("what a television read before it was left does not count as playing there", async () => {
  await open();
  reads = { asked: 9, took: 6 };
  await television();
  await runs(5);
  await television(false);
  await click("Choose a television");
  await moves(20);
  expect(says("Playing on the television")).toBe(false);
  await moves(45);
  expect(standing).toBe(true);
});

test("a television left again while it is black does not turn the page into its remote", async () => {
  await open();
  await click("Choose a television");
  reads = { asked: 5, took: 2 };
  await pass(3000);
  await click("Choose a television");
  await moves(20);
  expect(says("Playing on the television")).toBe(false);
});

test("a television only the server knows of has time to take the next stream", async () => {
  await open();
  await click("Choose a television");
  reads = { asked: 4, took: 2 };
  await moves(8);
  expect(says("Playing on the television")).toBe(true);
  await choose("Sound", "1");
  reads = { asked: 0, took: 0 };
  await loaded();
  await moves(4);
  reads = { asked: 4, took: 2 };
  await moves(9);
  expect(says("Playing on the television")).toBe(true);
  expect(standing).toBe(false);
});

test("a film paused on the television does not play here after a change of its sound", async () => {
  await open();
  await television();
  await click("Pause");
  await choose("Sound", "1");
  wireless = false;
  plays.mockClear();
  await loaded();
  await pass(5000);
  expect(plays).not.toHaveBeenCalled();
});

test("on the way back the film is said to stand", async () => {
  onPhone();
  const { onPlace } = await open();
  await television();
  await click("Continue here");
  expect(onPlace).toHaveBeenLastCalledWith(100, true);
  await pass(31_000);
  expect(api.pingPlayback).toHaveBeenLastCalledWith("p", { paused: true });
});

test("a slider held while the television goes away follows the film again", async () => {
  await open();
  await television();
  const slider = document.querySelector("input[type=range]") as HTMLInputElement;
  act(() => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(slider, "800"); slider.dispatchEvent(new Event("input", { bubbles: true })); });
  await television(false);
  await television();
  expect((document.querySelector("input[type=range]") as HTMLInputElement).value).toBe("100");
});

test("a step back made while another conversion starts is not lost", async () => {
  start.mockImplementation(async (_id: string, body: { time: number }) => made({ whole: false, offset: body.time }));
  await open(film({ position: 150 }));
  await television();
  await click("Back 10 seconds");
  await pass(600);
  await click("Back 10 seconds");
  await click("Back 10 seconds");
  await loaded();
  await loaded();
  expect(asked().at(-1)).toMatchObject({ time: 120 });
});
