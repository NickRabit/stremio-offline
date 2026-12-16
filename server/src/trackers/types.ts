export type TrackerProvider = "trakt";
export type TrackerLinkState = "ok" | "needs-sign-in" | "limit";

export interface TrackerSyncState {
  at: string;
  moviesWatchedAt?: string;
  episodesWatchedAt?: string;
  watchlistAt?: string;
  imported: number;
  skipped: number;
}

export interface TrackerLink {
  userId: string;
  provider: TrackerProvider;
  serviceUserId: string;
  serviceUserName: string;
  secretRef: string;
  expiresAt: string;
  state: TrackerLinkState;
  linkedAt: string;
  watchlistListId?: string;
  sync?: TrackerSyncState;
}

export interface TrackerTokens {
  accessToken: string;
  refreshToken: string;
  expiresAt: string;
}

export interface OutboxEntry {
  provider: TrackerProvider;
  kind: "movie" | "episode" | "show";
  ids: { imdb?: string; tmdb?: number };
  season: number;
  episode: number;
  watchedAt: string | "released";
  queuedAt: string;
  /** Absent means "add" (rows queued before this field existed). */
  action?: "remove" | "watchlist-add" | "watchlist-remove";
}
