import { t } from "./i18n";

export const MEDIA_SERVER_PROVIDERS = ["jellyfin", "emby", "plex"] as const;
export type KnownMediaServerProvider = typeof MEDIA_SERVER_PROVIDERS[number];
export type MediaServerBrowseMode = "folders" | "titles";
export type MediaServerSort = "name" | "added" | "size";

/** What `GET /api/media-servers` reports for one kind. Registry order is `MEDIA_SERVER_PROVIDERS`. */
export interface MediaServerKindCapabilities {
  kind: KnownMediaServerProvider;
  offered: boolean;
  upstreamSignOut: boolean;
  browseModes: MediaServerBrowseMode[];
  sorts: MediaServerSort[];
}

/**
 * The one fallback table. Members cannot call `GET /api/media-servers`, so the
 * library browser reads sorts and browse modes from here. An older server that
 * omits `kinds` offers only Jellyfin and Emby (Plex stays `offered: false`).
 */
export const MEDIA_SERVER_KIND_FALLBACK: readonly MediaServerKindCapabilities[] = [
  { kind: "jellyfin", offered: true, upstreamSignOut: true, browseModes: ["folders", "titles"], sorts: ["name", "added", "size"] },
  { kind: "emby", offered: true, upstreamSignOut: true, browseModes: ["folders", "titles"], sorts: ["name", "added", "size"] },
  { kind: "plex", offered: false, upstreamSignOut: false, browseModes: ["titles"], sorts: ["name", "added"] },
];

const KNOWN = new Set<string>(MEDIA_SERVER_PROVIDERS);
const OMITTED_KINDS = MEDIA_SERVER_KIND_FALLBACK.filter((row) => row.kind !== "plex");

/** Exact lowercase membership. The server sends these spellings; "Emby" is not this type. */
export const isKnownMediaServerProvider = (value: unknown): value is KnownMediaServerProvider =>
  typeof value === "string" && KNOWN.has(value);

/** Display folds case so a capitalised kind still reads as its brand. Anything else is neutral. */
export const mediaServerLabelKey = (provider: string | undefined):
  "mediaServer.provider.jellyfin" | "mediaServer.provider.emby" | "mediaServer.provider.plex" | "mediaServer.provider.unknown" => {
  switch (provider?.toLowerCase()) {
    case "jellyfin": return "mediaServer.provider.jellyfin";
    case "emby": return "mediaServer.provider.emby";
    case "plex": return "mediaServer.provider.plex";
    default: return "mediaServer.provider.unknown";
  }
};

export const mediaServerLabel = (provider: string | undefined): string => t(mediaServerLabelKey(provider));

const copyKind = (row: MediaServerKindCapabilities): MediaServerKindCapabilities => ({
  ...row,
  browseModes: [...row.browseModes],
  sorts: [...row.sorts],
});

/** Kinds in registry order. An omitted answer is Jellyfin and Emby, both offered. */
export function resolveMediaServerKinds(kinds: readonly MediaServerKindCapabilities[] | undefined): MediaServerKindCapabilities[] {
  const source = kinds ?? OMITTED_KINDS;
  return MEDIA_SERVER_PROVIDERS.flatMap((kind) => {
    const row = source.find((item) => item.kind === kind);
    return row ? [copyKind(row)] : [];
  });
}

export const offeredMediaServerKinds = (kinds: readonly MediaServerKindCapabilities[] | undefined): MediaServerKindCapabilities[] =>
  resolveMediaServerKinds(kinds).filter((row) => row.offered);

/** Browse modes the settings field may offer. A kind the answer does not name uses the fallback table. */
export function browseModesFor(kinds: readonly MediaServerKindCapabilities[] | undefined, provider: string | undefined): MediaServerBrowseMode[] {
  const key = provider?.toLowerCase();
  const resolved = resolveMediaServerKinds(kinds).find((row) => row.kind === key);
  const modes = resolved?.browseModes.length
    ? resolved.browseModes
    : MEDIA_SERVER_KIND_FALLBACK.find((row) => row.kind === key)?.browseModes;
  return modes?.length ? [...modes] : ["folders", "titles"];
}

/** True unless the kinds answer says this kind cannot sign the device out upstream. */
export function mediaServerSignsOut(kinds: readonly MediaServerKindCapabilities[] | undefined, provider: string | undefined): boolean {
  const row = resolveMediaServerKinds(kinds).find((item) => item.kind === provider?.toLowerCase());
  return row ? row.upstreamSignOut : true;
}

/** Sorts a member may ask for. The browser cannot read the admin kinds answer. */
export function memberMediaServerSorts(provider: string | undefined): MediaServerSort[] {
  const sorts = MEDIA_SERVER_KIND_FALLBACK.find((row) => row.kind === provider?.toLowerCase())?.sorts;
  return sorts?.length ? [...sorts] : ["name", "added", "size"];
}

/** A saved or restored sort the kind does not report becomes the first reported sort. */
export function clampMediaServerSort(sort: string, sorts: readonly MediaServerSort[]): MediaServerSort {
  return sorts.includes(sort as MediaServerSort) ? sort as MediaServerSort : (sorts[0] ?? "name");
}
