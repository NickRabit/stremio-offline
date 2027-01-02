import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deviceFilesOn, deviceFileSkills, openDeviceFile, watchStanding } from "./device-files";
import { DeviceFilesSettings } from "./DeviceFilesSettings";
import { setLocale } from "./i18n";

const skills = { h264: true, containers: ["mkv"], audioDecode: ["aac"] };
const insideTheApp = (answer: unknown = {}) => {
  const postMessage = vi.fn().mockResolvedValue(answer);
  vi.stubGlobal("navigator", { userAgent: "StremioOfflinePhone/1" });
  vi.stubGlobal("webkit", { messageHandlers: { stremioFiles: { postMessage } } });
  window.stremioOfflineApp = { files: skills };
  return postMessage;
};
const insideAirPlay = () => {
  const postMessage = vi.fn(async (message: { ask?: boolean; allow?: boolean }) =>
    message.allow === undefined ? { on: true } : { on: message.allow });
  vi.stubGlobal("navigator", { userAgent: "StremioOfflinePhone/1" });
  vi.stubGlobal("webkit", { messageHandlers: { stremioAirPlay: { postMessage } } });
  window.stremioOfflineApp = { airPlay: true };
  return postMessage;
};
afterEach(() => {
  delete window.stremioOfflineApp;
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("files the app opens itself", () => {
  it("are offered only by an app that can open them", () => {
    window.stremioOfflineApp = { files: skills };
    expect(deviceFileSkills()).toBeNull();
    insideTheApp();
    expect(deviceFileSkills()).toEqual(skills);
    window.stremioOfflineApp = { changesServer: true };
    expect(deviceFileSkills()).toBeNull();
  });

  it("are offered on the page of the server the Mac app runs itself, and not in a browser", () => {
    insideTheApp();
    vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 AppleWebKit/605.1.15 StremioOfflineMacServer/1" });
    expect(deviceFileSkills()).toEqual(skills);
    vi.stubGlobal("webkit", undefined);
    expect(deviceFileSkills()).toBeNull();
  });

  it("play only from an address of the device", async () => {
    const file = { url: "/api/media/a", at: 12, sound: 1, sounds: 2 };
    const postMessage = insideTheApp({ address: "http://127.0.0.1:5000/x/master.m3u8" });
    await expect(openDeviceFile(file)).resolves.toBe("http://127.0.0.1:5000/x/master.m3u8");
    expect(postMessage).toHaveBeenCalledWith({ open: file });
    insideTheApp({ address: "http://elsewhere.example/master.m3u8" });
    await expect(openDeviceFile(file)).rejects.toThrow();
    insideTheApp({});
    await expect(openDeviceFile(file)).rejects.toThrow();
  });

  it("times out even before the device has returned an address", async () => {
    vi.useFakeTimers();
    insideTheApp(new Promise(() => {}));
    const result = expect(openDeviceFile({ url: "/film", at: 0, sound: 0, sounds: 1 })).rejects.toThrow("did not open");
    await vi.advanceTimersByTimeAsync(15_000);
    await result;
  });

  it("requires sustained missing audio while the video advances", () => {
    vi.useFakeTimers();
    const video = { paused: false, ended: false, currentTime: 0, audioTracks: { length: 0 } };
    const silent = vi.fn();
    watchStanding(video, vi.fn(), 15_000, silent);
    for (let n = 1; n <= 10; n++) {
      video.currentTime = n;
      video.audioTracks.length = n === 5 ? 1 : 0;
      vi.advanceTimersByTime(1000);
      expect(silent).toHaveBeenCalledTimes(n === 10 ? 1 : 0);
    }
  });

  it("are given up when the picture stands while it should play", () => {
    vi.useFakeTimers();
    const video = { paused: false, ended: false, currentTime: 0 };
    const standing = vi.fn();
    watchStanding(video, standing);
    vi.advanceTimersByTime(10_000);
    video.currentTime = 4;
    vi.advanceTimersByTime(10_000);
    video.paused = true;
    vi.advanceTimersByTime(60_000);
    video.paused = false;
    vi.advanceTimersByTime(14_000);
    expect(standing).not.toHaveBeenCalled();
    vi.advanceTimersByTime(30_000);
    expect(standing).toHaveBeenCalledOnce();
    standing.mockClear();
    watchStanding(video, standing)();
    vi.advanceTimersByTime(60_000);
    expect(standing).not.toHaveBeenCalled();
  });
});

describe("DeviceFilesSettings", () => {
  let root: Root;
  let host: HTMLDivElement;
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    setLocale("en");
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    return () => { act(() => root.unmount()); host.remove(); };
  });
  const choose = (value: string) => act(async () => {
    const select = host.querySelector("select")!;
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });

  it("is not in a browser", async () => {
    await act(async () => { root.render(<DeviceFilesSettings/>); });
    expect(host.textContent).toBe("");
  });

  it("is on until it is turned off here", async () => {
    insideTheApp();
    await act(async () => { root.render(<DeviceFilesSettings/>); });
    expect(host.querySelector("select")!.value).toBe("1");
    await choose("0");
    expect(deviceFilesOn()).toBe(false);
    expect(host.querySelector("select")!.value).toBe("0");
    await choose("1");
    expect(deviceFilesOn()).toBe(true);
  });

  it("offers AirPlay without direct files and writes its switch", async () => {
    const postMessage = insideAirPlay();
    await act(async () => { root.render(<DeviceFilesSettings/>); });
    expect(host.textContent).toContain("AirPlay to a television");
    const select = host.querySelector<HTMLSelectElement>('select[aria-label="AirPlay to a television (trial)"]')!;
    expect(select.value).toBe("1");
    await choose("0");
    expect(postMessage).toHaveBeenCalledWith({ ask: true });
    expect(postMessage).toHaveBeenCalledWith({ allow: false });
    expect(select.value).toBe("0");
  });
});
