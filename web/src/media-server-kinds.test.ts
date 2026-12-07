import { describe, expect, it } from "vitest";
import { t } from "./i18n";
import { clampMediaServerSort, isKnownMediaServerProvider, mediaServerLabel, mediaServerLabelKey, mediaServerSignsOut, memberMediaServerSorts, offeredMediaServerKinds, resolveMediaServerKinds } from "./media-server-kinds";

// The server sends lowercase kinds. The type guard stays exact, so "Emby" is not a
// KnownMediaServerProvider. Display labels fold case, so "Emby" still reads as Emby
// and only a kind the client does not know (or no kind at all) is the neutral label.
describe("media server labels", () => {
  it("names jellyfin, emby and plex, including a capitalised spelling", () => {
    expect(mediaServerLabel("jellyfin")).toBe("Jellyfin");
    expect(mediaServerLabel("emby")).toBe("Emby");
    expect(mediaServerLabel("Emby")).toBe("Emby");
    expect(mediaServerLabel("plex")).toBe("Plex");
    expect(mediaServerLabel("Plex")).toBe("Plex");
    expect(mediaServerLabelKey("Emby")).toBe("mediaServer.provider.emby");
    expect(mediaServerLabelKey("plex")).toBe("mediaServer.provider.plex");
    expect(isKnownMediaServerProvider("emby")).toBe(true);
    expect(isKnownMediaServerProvider("jellyfin")).toBe(true);
    expect(isKnownMediaServerProvider("plex")).toBe(true);
    expect(isKnownMediaServerProvider("Emby")).toBe(false);
    expect(isKnownMediaServerProvider("Plex")).toBe(false);
  });

  it("reads an unknown or absent provider as the neutral label", () => {
    expect(mediaServerLabel("kodi")).toBe(t("mediaServer.provider.unknown"));
    expect(mediaServerLabel(undefined)).toBe(t("mediaServer.provider.unknown"));
    expect(mediaServerLabelKey("kodi")).toBe("mediaServer.provider.unknown");
    expect(isKnownMediaServerProvider(undefined)).toBe(false);
  });

  it("offers only jellyfin and emby when the server omits kinds", () => {
    expect(offeredMediaServerKinds(undefined).map((row) => row.kind)).toEqual(["jellyfin", "emby"]);
    expect(resolveMediaServerKinds(undefined).every((row) => row.upstreamSignOut)).toBe(true);
    expect(mediaServerSignsOut(undefined, "plex")).toBe(true);
  });

  it("keeps registry order and the member sort fallback", () => {
    const offered = offeredMediaServerKinds([
      { kind: "plex", offered: true, upstreamSignOut: false, browseModes: ["titles"], sorts: ["name", "added"] },
      { kind: "emby", offered: true, upstreamSignOut: true, browseModes: ["folders", "titles"], sorts: ["name", "added", "size"] },
    ]);
    expect(offered.map((row) => row.kind)).toEqual(["emby", "plex"]);
    expect(memberMediaServerSorts("plex")).toEqual(["name", "added"]);
    expect(memberMediaServerSorts("jellyfin")).toEqual(["name", "added", "size"]);
    expect(memberMediaServerSorts("kodi")).toEqual(["name", "added", "size"]);
    expect(clampMediaServerSort("size", memberMediaServerSorts("plex"))).toBe("name");
    expect(clampMediaServerSort("added", memberMediaServerSorts("plex"))).toBe("added");
    expect(mediaServerSignsOut(offered, "plex")).toBe(false);
  });
});
