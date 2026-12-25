import type { DeletionRight } from "./remote-deletion.js";
import { MediaServerError } from "./media-server-types.js";

/** What the connected account may do with titles on its server at all. */
export interface ChangeRights { delete: DeletionRight; identify: boolean; refresh: boolean }

export interface MatchQuery { title: string; year?: number }

/** One title the server's own search offers. It stays on this side: a client gets a number. */
export interface ProviderMatch {
  name: string;
  year?: number;
  overview?: string;
  /** The picture's address on the internet, never one of the media server. */
  image?: string;
  /** Which of the server's sources found it. */
  source?: string;
  /** Jellyfin and Emby take the ids back, Plex its own address of the title. */
  ids?: Record<string, string>;
  guid?: string;
}

export const MATCHES_MAX = 20;
/** A film of many sources carries a dozen ids; more than this is not a title. */
export const MATCH_IDS_MAX = 32;
export const MATCH_ID_NAME = /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,63}$/;
export const PLEX_MATCH_GUID = /^plex:\/\/(movie|show)\/[0-9a-f]{1,64}$/;

/** An IMDb number typed in place of a name. */
export const imdbNumber = (title: string): string | undefined => /^tt\d{5,12}$/i.test(title.trim()) ? title.trim().toLowerCase() : undefined;

export const changeNotAllowed = () => new MediaServerError("change-not-allowed", "The media server does not let the connected account change titles.");

/** The https address of a picture, as a search result names one. */
export const internetPicture = (value: unknown): string | undefined => {
  if (typeof value !== "string" || value.length > 2048 || !URL.canParse(value)) return undefined;
  const url = new URL(value);
  return url.protocol === "https:" && !url.username && !url.password ? url.href : undefined;
};
