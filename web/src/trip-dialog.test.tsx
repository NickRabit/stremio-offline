import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { listenToPocket } from "./pocket";
import { TripCard } from "./TripCard";
import type { Trip } from "./trip";
import type { SourceProfile } from "./types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLElement, root: Root;
const postMessage = vi.fn(), fetching = vi.fn();
let stop = () => undefined as void;
const render = (element: ReactElement) => act(async () => { root.render(element); });
const say = (trip: Trip | null, titles: unknown[] = []) => act(() => {
  window.dispatchEvent(new CustomEvent("stremio-offline-pocket-trip", { detail: trip }));
  window.dispatchEvent(new CustomEvent("stremio-offline-pocket-network", { detail: { mobileAllowed: false, onMobile: false, free: 50_000_000_000 } }));
  window.dispatchEvent(new CustomEvent("stremio-offline-pocket", { detail: titles }));
});
const button = (text: string) => [...document.querySelectorAll("button")].find((one) => one.textContent?.trim() === text)!;
const press = (one: HTMLElement) => act(async () => { one.click(); });
const type = (field: HTMLInputElement | HTMLSelectElement, value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, value);
  field.dispatchEvent(new Event(field instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
});
const offer = {
  titles: [
    { type: "movie", id: "tt1", ids: ["tt1"], title: "Sintel", minutes: 120, path: "films/Sintel.mkv", size: 4_000_000_000 },
    { type: "series", id: "tt5", ids: ["tt5"], title: "Show", episodes: [1, 2, 3, 4].map((number) => ({ season: 1, episode: number, videoId: `tt5:1:${number}`, minutes: 60, path: `shows/${number}.mkv`, size: 1_000_000_000 })) },
  ],
};
const sent = () => postMessage.mock.calls.map(([message]) => message as { type: string; trip?: { bytes: number; until?: string; items: Array<{ id: string; episode?: number }> } }).filter(({ type }) => type.startsWith("trip"));
const packed = (more: Partial<Trip> = {}): Trip => ({
  bytes: 40_000_000_000, until: "2099-01-04", opensUntil: "always",
  items: [{ type: "movie", id: "tt1", title: "Sintel", minutes: 120, state: "ready", size: 4_000_000_000, own: true, download: "a", file: "films/Sintel.mkv" }], ...more,
});

beforeEach(() => {
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  vi.stubGlobal("navigator", { userAgent: "StremioOfflinePhone/1", language: "en" });
  vi.stubGlobal("fetch", fetching.mockImplementation(async () => new Response(JSON.stringify(offer), { headers: { "content-type": "application/json" } })));
  vi.stubGlobal("confirm", () => true);
  Object.defineProperty(window, "webkit", { configurable: true, value: { messageHandlers: { stremioOffline: { postMessage }, stremioPocket: { postMessage: async () => ({ status: 404 }) } } } });
  stop = listenToPocket();
});
afterEach(() => { stop(); act(() => root.unmount()); host.remove(); postMessage.mockReset(); fetching.mockReset(); Reflect.deleteProperty(window, "webkit"); vi.unstubAllGlobals(); });

it("offers no trip in an app that does not know them", async () => {
  await render(<TripCard profiles={[]}/>);
  expect(host.textContent).toBe("");
});

it("packs what fills the hours, and the person changes it", async () => {
  say(null);
  await render(<TripCard profiles={[]}/>);
  await press(host.querySelector("button")!);
  expect(String(fetching.mock.calls[0]![0])).toContain("/api/device-trip");
  const [hours, limit, until] = [...document.querySelectorAll<HTMLInputElement>(".trip-fields input")];
  expect([hours!.value, limit!.value]).toEqual(["8", "40"]);
  await type(hours!, "4");
  await type(until!, "2099-01-04");
  await type(document.querySelector<HTMLSelectElement>(".trip-titles select")!, "4");
  await type(hours!, "1");
  await press(button("Save to this device"));
  expect(sent()).toHaveLength(1);
  expect(sent()[0]!.trip).toMatchObject({ bytes: 40_000_000_000, until: "2099-01-04" });
  expect(sent()[0]!.trip!.items.map((item) => [item.id, item.episode])).toEqual([["tt1", undefined], ["tt5", 1], ["tt5", 2], ["tt5", 3], ["tt5", 4]]);
});

it("packs nothing found by other rules than the chosen ones", async () => {
  const rules = ["one", "two"].map((id) => ({ id, name: id, revision: 1, template: "rules", operations: ["downloadToDevice"], sizeLimits: {}, policy: {
    schemaVersion: 1, scope: { mode: "allAvailable" }, criteria: [], nextEpisode: "profile", existingLocalCopy: "meetsRequirements",
    constraints: { sourceKinds: ["localFile"], audio: { mode: "optional", preferred: { code: "en" } }, subtitles: { mode: "optional", preferred: { code: "en" } }, heightPixels: {}, bytes: {} },
  } })) as unknown as SourceProfile[];
  say(null);
  await render(<TripCard profiles={rules} preferredProfileId="one"/>);
  await press(host.querySelector("button")!);
  const choose = document.querySelector<HTMLSelectElement>(".bulk-language-grid select")!;
  expect(choose.value).toBe("one");
  expect(button("Save to this device").disabled).toBe(false);
  fetching.mockImplementationOnce(() => new Promise(() => undefined));
  await type(choose, "two");
  expect(button("Save to this device").disabled).toBe(true);
});

it("says that the hours are a guess when the minutes are not known", async () => {
  fetching.mockImplementationOnce(async () => new Response(JSON.stringify({ titles: [{ ...offer.titles[0], minutes: undefined }] }), { headers: { "content-type": "application/json" } }));
  say(null);
  await render(<TripCard profiles={[]}/>);
  await press(host.querySelector("button")!);
  expect(document.querySelector(".dialog-foot")!.textContent).toContain("About 1 h 40 min altogether");
});

it("changes only the limit of a trip without packing more", async () => {
  say(packed());
  await render(<TripCard profiles={[]}/>);
  await press(button("Add or change"));
  await type(document.querySelectorAll<HTMLInputElement>(".trip-fields input")[1]!, "10");
  await press(button("Save"));
  expect(sent()[0]!.trip).toEqual({ bytes: 10_000_000_000, until: "2099-01-04", items: [] });
});

it("says why it could not look, and looks again", async () => {
  fetching.mockImplementationOnce(async () => new Response(JSON.stringify({ message: "No.", messageKey: "err.notAllowed" }), { status: 403, headers: { "content-type": "application/json" } }));
  say(null);
  await render(<TripCard profiles={[]}/>);
  await press(host.querySelector("button")!);
  expect(document.querySelector(".trip-titles li")).toBeNull();
  await press(button("Retry") ?? document.querySelector<HTMLElement>("[role=alert] button")!);
  expect(document.querySelectorAll(".trip-titles li")).toHaveLength(2);
});

it("says it is ready only when it is", async () => {
  say(packed());
  await render(<TripCard profiles={[]}/>);
  expect(host.querySelector("[role=status]")!.textContent).toBe("Ready for the trip");
  say(packed({ opensUntil: "2098-12-01T00:00:00.000Z" }));
  expect(host.querySelector("[role=status]")!.textContent).toBe("All titles are in this device");
  expect(host.textContent).toContain("stops opening on");
  say(packed({ items: [...packed().items, { type: "movie", id: "tt2", title: "Tears", state: "failed", reason: "err.tripFull", file: "x", download: "b" }] }));
  expect(host.querySelector("[role=status]")!.textContent).toBe("1 of 2 ready");
  await press(button("Titles: 2"));
  expect(host.textContent).toContain("No longer fits into the trip.");
});

it("asks after the return and ends the trip either way", async () => {
  say(packed({ until: "2020-01-04" }));
  await render(<TripCard profiles={[]}/>);
  expect(host.querySelector("[role=status]")!.textContent).toContain("The trip is over");
  await press(button("Remove the trip"));
  await press(button("Keep in this device"));
  expect(sent()).toEqual([{ type: "tripOff", keep: false }, { type: "tripOff", keep: true }]);
});
