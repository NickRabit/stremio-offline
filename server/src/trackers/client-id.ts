/** The project's own Trakt app. Empty until the owner registers it; an administrator's
 *  `traktClientId` in Settings → Services always wins. */
export const SHIPPED_TRAKT_CLIENT_ID = "";

export const traktClientId = (settings: { traktClientId?: string }): string | undefined =>
  settings.traktClientId?.trim() || SHIPPED_TRAKT_CLIENT_ID || undefined;
