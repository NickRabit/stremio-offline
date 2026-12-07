import { describe, expect, it } from "vitest";
import { t } from "./i18n";
import { isKnownMediaServerProvider, mediaServerLabel, mediaServerLabelKey } from "./media-server-kinds";

// The server sends lowercase kinds. The type guard stays exact, so "Emby" is not a
// KnownMediaServerProvider. Display labels fold case, so "Emby" still reads as Emby
// and only a kind the client does not know (or no kind at all) is the neutral label.
describe("media server labels", () => {
  it("names jellyfin and emby, including a capitalised emby", () => {
    expect(mediaServerLabel("jellyfin")).toBe("Jellyfin");
    expect(mediaServerLabel("emby")).toBe("Emby");
    expect(mediaServerLabel("Emby")).toBe("Emby");
    expect(mediaServerLabelKey("Emby")).toBe("mediaServer.provider.emby");
    expect(isKnownMediaServerProvider("emby")).toBe(true);
    expect(isKnownMediaServerProvider("jellyfin")).toBe(true);
    expect(isKnownMediaServerProvider("Emby")).toBe(false);
  });

  it("reads plex and an absent provider as the unknown label", () => {
    expect(mediaServerLabel("plex")).toBe(t("mediaServer.provider.unknown"));
    expect(mediaServerLabel(undefined)).toBe(t("mediaServer.provider.unknown"));
    expect(mediaServerLabelKey("plex")).toBe("mediaServer.provider.unknown");
    expect(isKnownMediaServerProvider("plex")).toBe(false);
    expect(isKnownMediaServerProvider(undefined)).toBe(false);
  });
});
