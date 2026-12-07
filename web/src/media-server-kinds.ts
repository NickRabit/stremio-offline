import { t } from "./i18n";

export const MEDIA_SERVER_PROVIDERS = ["jellyfin", "emby"] as const;
export type KnownMediaServerProvider = typeof MEDIA_SERVER_PROVIDERS[number];

const KNOWN = new Set<string>(MEDIA_SERVER_PROVIDERS);

/** Exact lowercase membership. The server sends these two spellings; "Emby" is not this type. */
export const isKnownMediaServerProvider = (value: unknown): value is KnownMediaServerProvider =>
  typeof value === "string" && KNOWN.has(value);

/** Display folds case so a capitalised kind still reads as its brand. Anything else is neutral. */
export const mediaServerLabelKey = (provider: string | undefined):
  "mediaServer.provider.jellyfin" | "mediaServer.provider.emby" | "mediaServer.provider.unknown" => {
  switch (provider?.toLowerCase()) {
    case "jellyfin": return "mediaServer.provider.jellyfin";
    case "emby": return "mediaServer.provider.emby";
    default: return "mediaServer.provider.unknown";
  }
};

export const mediaServerLabel = (provider: string | undefined): string => t(mediaServerLabelKey(provider));
