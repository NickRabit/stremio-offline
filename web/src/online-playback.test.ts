import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { browserDevice, drmFor, forgetBrowserDrm, offerOnline, onlineRefusal, pickOnlineTracks, sameTrack, variantFor } from "./online-playback";
import { setLocale } from "./i18n";
import { en } from "./i18n/en";
import { canQueue, isAddonNotice, noticeText, streamBadge } from "./streams";
import type { OnlineDrm, Stream, Track } from "./types";

const online = (over: Partial<Stream> = {}): Stream => ({
  sourceId: "o1", kind: "unsupported", playable: false, name: "Demo", onlineOnly: true, addonName: "Demo",
  online: { version: 1, kind: "online-drm", provider: "demo", assetId: "one", sourceId: "film", drm: ["widevine", "fairplay"] }, ...over,
});
const supports = (...systems: string[]) => vi.stubGlobal("navigator", {
  requestMediaKeySystemAccess: vi.fn((system: string) => systems.includes(system) ? Promise.resolve({}) : Promise.reject(new Error("no"))),
});
const track = (index: number, language?: string, forced = false): Track => ({ index, codec: "", ...(language ? { language } : {}), ...(forced ? { forced } : {}) }) as Track;

beforeEach(() => { setLocale("en"); forgetBrowserDrm(); });
afterEach(() => { vi.unstubAllGlobals(); forgetBrowserDrm(); });

describe("offering online films", () => {
  it.each([["com.widevine.alpha", "widevine"], ["com.apple.fps", "fairplay"]] as [string, OnlineDrm][])("offers one where %s plays", async (system, drm) => {
    supports(system);
    const [offered] = await offerOnline([online()]);
    expect(offered).toMatchObject({ kind: "online", playable: true });
    expect(drmFor(offered!, [drm])).toBe(drm);
  });

  it("offers nothing the film does not come in", async () => {
    supports("com.apple.fps");
    const [offered] = await offerOnline([online({ online: { version: 1, kind: "online-drm", provider: "demo", assetId: "one", sourceId: "film", drm: ["widevine"] } })]);
    expect(offered!.playable).toBe(false);
  });

  it("takes an older addon's film, which names no protection, for Widevine", async () => {
    const { drm: _, ...handle } = online().online!;
    expect(drmFor(online({ online: handle }), ["widevine"])).toBe("widevine");
    expect(drmFor(online({ online: handle }), ["fairplay"])).toBeUndefined();
  });

  it("uses the protocol an addon offered without changing older handles", () => {
    expect(variantFor(online(), ["fairplay"])).toEqual({ drm: "fairplay", protocol: "hls" });
    const fairplayDash = online({
      online: {
        version: 1, kind: "online-drm", provider: "demo", assetId: "one", sourceId: "film",
        drm: ["widevine", "fairplay"], variants: [{ drm: "fairplay", protocol: "dash" }],
      },
    });
    expect(variantFor(fairplayDash, ["fairplay"])).toEqual({ drm: "fairplay", protocol: "dash" });
    expect(variantFor(fairplayDash, ["widevine"])).toBeUndefined();
  });

  it("asks the browser nothing without an online source, and only once with one", async () => {
    supports("com.widevine.alpha");
    const other: Stream = { sourceId: "a", kind: "remote", playable: true };
    expect(await offerOnline([other])).toEqual([other]);
    expect(navigator.requestMediaKeySystemAccess).not.toHaveBeenCalled();
    await offerOnline([online()]);
    await offerOnline([online()]);
    expect(navigator.requestMediaKeySystemAccess).toHaveBeenCalledTimes(2);
  });

  it("plays Widevine from HLS lists where the addon has them so", () => {
    const lists = online({ online: { version: 1, kind: "online-drm", provider: "demo", assetId: "one", sourceId: "film", drm: ["fairplay"], variants: [{ drm: "widevine", protocol: "hls" }, { drm: "fairplay", protocol: "hls" }] } });
    expect(variantFor(lists, ["widevine"])).toEqual({ drm: "widevine", protocol: "hls" });
    expect(variantFor(lists, ["fairplay"])).toEqual({ drm: "fairplay", protocol: "hls" });
  });

  it("says what Safari can show, and claims nothing for a browser's Widevine", async () => {
    const access = vi.fn((_system: string, [asked]: { videoCapabilities: { contentType: string }[] }[]) => asked.videoCapabilities[0].contentType.includes("hvc1") ? Promise.resolve({}) : Promise.reject(new Error("no")));
    vi.stubGlobal("navigator", { requestMediaKeySystemAccess: access });
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === "(dynamic-range: high)" }));
    expect(await browserDevice("widevine")).toBeUndefined();
    expect(access).not.toHaveBeenCalled();
    expect(await browserDevice("fairplay")).toEqual({ secure: true, hevc: true, hdr: ["hdr10"] });
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    expect(await browserDevice("fairplay")).toEqual({ secure: true, hevc: true });
    supports();
    expect(await browserDevice("fairplay")).toEqual({ secure: true });
  });

  it("leaves nothing to save or download", async () => {
    supports("com.widevine.alpha");
    const [offered] = await offerOnline([online()]);
    expect(canQueue(offered!, true)).toBe(false);
    expect(offered!.capabilities).toMatchObject({ downloadToLibrary: false, downloadToDevice: false });
    expect(streamBadge(offered!)).toBe("ONLINE");
  });

  it("says why it is not on offer", () => {
    expect(isAddonNotice(online())).toBe(true);
    vi.stubGlobal("isSecureContext", true);
    expect(noticeText(online())).toBe(en["sources.onlineNoProtection"]);
    vi.stubGlobal("isSecureContext", false);
    vi.stubGlobal("navigator", {});
    expect(noticeText(online())).toBe(en["sources.onlineNeedsHttps"]);
  });

  it("sends to HTTPS only where that would help", async () => {
    vi.stubGlobal("isSecureContext", false);
    const only = (drm: OnlineDrm) => online({ online: { ...online().online!, drm: [drm] } });
    // Safari keeps its protection on plain HTTP, and has no Widevine at any address.
    supports("com.apple.fps");
    const [refused] = await offerOnline([only("widevine")]);
    expect(noticeText(refused!)).toBe(en["sources.onlineNoProtection"]);
    // Chrome hides Widevine there, and has no FairPlay at any address.
    vi.stubGlobal("navigator", {});
    expect(noticeText(only("widevine"))).toBe(en["sources.onlineNeedsHttps"]);
    expect(noticeText(only("fairplay"))).toBe(en["sources.onlineNoProtection"]);
    // Widevine in HLS lists is named among the variants alone.
    const listed = online({ online: { ...online().online!, drm: ["fairplay"], variants: [{ drm: "widevine", protocol: "hls" }, { drm: "fairplay", protocol: "hls" }] } });
    expect(noticeText(listed)).toBe(en["sources.onlineNeedsHttps"]);
  });

  it("names the switch, not the browser, while the server plays no such films", async () => {
    vi.stubGlobal("isSecureContext", false);
    const off = online({ online: undefined });
    expect(await offerOnline([off])).toEqual([off]);
    expect(isAddonNotice(off)).toBe(true);
    expect(noticeText(off)).toBe(en["sources.onlineOff"].replace("{setting}", en["settings.protectedPlayback"]));
    expect(onlineRefusal(online({ kind: "online", playable: true }))).toBeUndefined();
  });
});

describe("the tracks a film starts with", () => {
  const audio = [track(0, "en"), track(1, "cs")];
  it("takes the viewer's language and only forced lines with it", () => {
    expect(pickOnlineTracks(audio, 0, [track(0, "cs"), track(1, "cs", true)], { audio: "cs", understood: "cs", subtitles: "cs" })).toEqual({ audioTrack: 1, subtitleTrack: 1 });
    expect(pickOnlineTracks(audio, 0, [track(0, "cs")], { audio: "cs", understood: "cs", subtitles: "cs" })).toEqual({ audioTrack: 1, subtitleTrack: null });
  });
  it("adds subtitles to speech the viewer does not follow, the first language before the second", () => {
    const heard = [track(0, "de"), track(1, "en")];
    expect(pickOnlineTracks(heard, 0, [], { audio: "cs", secondAudio: "en" }).audioTrack).toBe(1);
    expect(pickOnlineTracks(heard, 0, [], { audio: "de", secondAudio: "en" }).audioTrack).toBe(0);
    expect(pickOnlineTracks(heard, 0, [], { audio: "cs", secondAudio: "none" }).audioTrack).toBe(0);
    const wanted = { audio: "cs", understood: "cs", subtitles: "cs", secondSubtitles: "en" };
    expect(pickOnlineTracks([track(0, "en")], 0, [track(0, "en"), track(1, "cs")], wanted)).toEqual({ audioTrack: 0, subtitleTrack: 1 });
    expect(pickOnlineTracks([track(0, "en")], 0, [track(0, "en")], wanted)).toEqual({ audioTrack: 0, subtitleTrack: 0 });
    expect(pickOnlineTracks([track(0, "en")], 0, [track(0, "en")], { ...wanted, secondSubtitles: "none" }).subtitleTrack).toBeNull();
  });
  it("leaves the first language to an addon before settling for the second", () => {
    expect(pickOnlineTracks([track(0, "en")], 0, [track(0, "en")], { audio: "cs", understood: "cs", subtitles: "cs", secondSubtitles: "en", addonLanguages: ["cze"] }).subtitleTrack).toBeNull();
  });
  it("shows none to somebody who switched them off", () => {
    expect(pickOnlineTracks([track(0, "en")], 0, [track(0, "cs")], { audio: "cs", understood: "cs", subtitles: null }).subtitleTrack).toBeNull();
  });
  it("keeps the sound the film starts with when it already speaks the language", () => {
    expect(pickOnlineTracks([track(0, "cs"), track(1, "cs")], 1, [], { audio: "cs" }).audioTrack).toBe(1);
  });
});

describe("finding a track again", () => {
  it("goes by what it is, not by where it stood", () => {
    const wide = { ...track(0, "cs"), channels: 6 } as Track, stereo = { ...track(1, "cs"), channels: 2 } as Track;
    expect(sameTrack([track(0, "en"), wide, stereo], stereo)).toBe(2);
    expect(sameTrack([track(0, "en"), wide], stereo)).toBe(1);
    expect(sameTrack([track(0, "cs", true), track(1, "cs")], track(0, "cs"))).toBe(1);
    expect(sameTrack([track(0, "en")], stereo)).toBeUndefined();
  });
});
