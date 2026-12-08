import { MediaServerError } from "./media-server-types.js";

export interface PlexDevOverrides {
  readonly plexTvUrl: string | undefined;
  readonly allowHttp: boolean;
}

const INACTIVE: PlexDevOverrides = Object.freeze({ plexTvUrl: undefined, allowHttp: false });

const originOf = (raw: string | undefined): string | undefined => {
  if (raw === undefined || raw.trim() === "") return undefined;
  let url: URL;
  try { url = new URL(raw.trim()); }
  catch { throw new MediaServerError("invalid-input", "PLEX_DEV_PLEXTV_URL must be an http(s) origin."); }
  if ((url.protocol !== "http:" && url.protocol !== "https:")
    || url.username !== "" || url.password !== ""
    || url.search !== "" || url.hash !== ""
    || (url.pathname !== "/" && url.pathname !== "")) {
    throw new MediaServerError("invalid-input", "PLEX_DEV_PLEXTV_URL must be an http(s) origin.");
  }
  return url.origin;
};

/** One read of the two development variables. Any other `NODE_ENV`, including unset, ignores them. */
export function readPlexDevOverrides(env: NodeJS.ProcessEnv = process.env): PlexDevOverrides {
  if (env.NODE_ENV !== "development") return INACTIVE;
  const plexTvUrl = originOf(env.PLEX_DEV_PLEXTV_URL);
  const allowHttp = env.PLEX_DEV_ALLOW_HTTP === "1";
  if (plexTvUrl === undefined && !allowHttp) return INACTIVE;
  return Object.freeze({ plexTvUrl, allowHttp });
}

/** Read once at process start. Callers receive this object; they do not read the environment again. */
export const plexDevOverrides: PlexDevOverrides = readPlexDevOverrides();

export const plexDevOverridesActive = (dev: PlexDevOverrides): boolean =>
  dev.plexTvUrl !== undefined || dev.allowHttp;
