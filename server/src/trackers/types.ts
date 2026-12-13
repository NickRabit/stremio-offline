export type TrackerProvider = "trakt";
export type TrackerLinkState = "ok" | "needs-sign-in" | "limit";

export interface TrackerLink {
  userId: string;
  provider: TrackerProvider;
  serviceUserId: string;
  serviceUserName: string;
  secretRef: string;
  expiresAt: string;
  state: TrackerLinkState;
  linkedAt: string;
}

export interface TrackerTokens {
  accessToken: string;
  refreshToken: string;
  expiresAt: string;
}

export interface OutboxEntry {
  provider: TrackerProvider;
  kind: "movie" | "episode";
  ids: { imdb?: string; tmdb?: number };
  season: number;
  episode: number;
  watchedAt: string | "released";
  queuedAt: string;
}
