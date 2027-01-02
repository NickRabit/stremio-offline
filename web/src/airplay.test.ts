import { act, createElement, Fragment } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cs } from "./i18n/cs";
import { de } from "./i18n/de";
import { en } from "./i18n/en";
import { es } from "./i18n/es";
import { fr } from "./i18n/fr";
import { it as it_ } from "./i18n/it";
import { pl } from "./i18n/pl";
import { ptBR } from "./i18n/ptBR";
import { ru } from "./i18n/ru";
import { sk } from "./i18n/sk";
import { airPlaySkill, allowAirPlay, handOver, useAirPlay, type AirPlayFilm } from "./airplay";

function UsesAirPlay() {
  return createElement("span", null, useAirPlay() ? "on" : "off");
}

function insideAirPlay(postMessage: (message: unknown) => Promise<unknown>) {
  vi.stubGlobal("navigator", { userAgent: "StremioOfflinePhone/1" });
  vi.stubGlobal("webkit", { messageHandlers: { stremioAirPlay: { postMessage } } });
  window.stremioOfflineApp = { airPlay: true };
}

const film: AirPlayFilm = {
  saved: null,
  source: { sourceId: "source", kind: "remote", stableKey: "stable" },
  position: 42,
  duration: 3600,
  playing: false,
  sound: 0,
  subtitle: null,
  title: "One",
  line: "",
  poster: null,
  progress: { key: "movie:tt1" },
};

let root: Root;
let host: HTMLDivElement;
const flush = async () => {
  for (let pass = 0; pass < 4; pass += 1) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
};
const show = async () => {
  await act(async () => { root.render(createElement(Fragment, null, createElement(UsesAirPlay), createElement(UsesAirPlay))); });
  await flush();
};

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  delete window.stremioOfflineApp;
  vi.unstubAllGlobals();
});

it("offers a film of the Mac's own server too, whose page is not the app's", () => {
  insideAirPlay(async () => ({ on: true }));
  vi.stubGlobal("navigator", { userAgent: "StremioOfflineMacServer/1" });
  expect(airPlaySkill()).toBe(true);
});

it("names the switch of the Mac app as its settings do", () => {
  for (const catalogue of [cs, de, en, es, fr, it_, pl, ptBR, ru, sk]) {
    expect(catalogue["airplay.shareNeededText"]).toContain(catalogue["desktop.share"]);
  }
});

describe("AirPlay", () => {
  it("asks nothing in a browser", async () => {
    const postMessage = vi.fn();
    vi.stubGlobal("navigator", { userAgent: "Safari" });
    vi.stubGlobal("webkit", { messageHandlers: { stremioAirPlay: { postMessage } } });
    await show();
    expect(airPlaySkill()).toBe(false);
    expect([...host.querySelectorAll("span")].map((node) => node.textContent)).toEqual(["off", "off"]);
    expect(postMessage).not.toHaveBeenCalled();
  });

  it("asks once for every user and shares a change made by the switch", async () => {
    const postMessage = vi.fn(async (message: { ask?: boolean; allow?: boolean }) =>
      message.allow === undefined ? { on: false } : { on: message.allow });
    insideAirPlay(postMessage as unknown as (message: unknown) => Promise<unknown>);
    await show();
    expect(postMessage).toHaveBeenCalledTimes(1);
    expect(postMessage).toHaveBeenCalledWith({ ask: true });
    expect([...host.querySelectorAll("span")].map((node) => node.textContent)).toEqual(["off", "off"]);
    await act(async () => { await allowAirPlay(true); });
    expect([...host.querySelectorAll("span")].map((node) => node.textContent)).toEqual(["on", "on"]);
    await act(async () => { await allowAirPlay(false); });
    expect([...host.querySelectorAll("span")].map((node) => node.textContent)).toEqual(["off", "off"]);
    expect(postMessage.mock.calls.slice(1).map(([message]) => message)).toEqual([{ allow: true }, { allow: false }]);
  });

  it("counts a rejected question as off", async () => {
    insideAirPlay(vi.fn(async () => { throw new Error("no answer"); }));
    await show();
    expect([...host.querySelectorAll("span")].map((node) => node.textContent)).toEqual(["off", "off"]);
  });

  it("returns a checked answer and throws away a broken one", async () => {
    let answer: unknown = { position: 91.5, playing: true, sound: 1, ended: false };
    const postMessage = vi.fn(async () => answer);
    insideAirPlay(postMessage);
    await expect(handOver(film)).resolves.toEqual({ position: 91.5, playing: true, sound: 1, ended: false });
    for (const broken of [
      { position: Infinity, playing: true, sound: 0, ended: false },
      { position: -1, playing: true, sound: 0, ended: false },
      { position: 1, playing: "yes", sound: 0, ended: false },
      { position: 1, playing: true, sound: 0.5, ended: false },
      { position: 1, playing: true, sound: 0, ended: 0 },
    ]) {
      answer = broken;
      await expect(handOver(film)).rejects.toThrow();
    }
    expect(postMessage).toHaveBeenCalledWith({ film });
  });
});
