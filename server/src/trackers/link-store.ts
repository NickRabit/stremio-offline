import { log } from "../logger.js";
import type { AppDatabase } from "../storage/app-database.js";
import type { TrackerSecrets } from "../tracker-secrets.js";
import type {
  TrackerLink,
  TrackerLinkState,
  TrackerProvider,
  TrackerSyncState,
  TrackerTokens,
} from "./types.js";

const LINK_UPSERT = "INSERT INTO tracker_links (user_id, provider, data) VALUES (?, ?, ?) ON CONFLICT (user_id, provider) DO UPDATE SET data = excluded.data";
const LINK_DELETE = "DELETE FROM tracker_links WHERE user_id = ? AND provider = ?";

const keyOf = (userId: string, provider: TrackerProvider): string => JSON.stringify([userId, provider]);

function syncOf(value: unknown): TrackerSyncState | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const sync = value as Record<string, unknown>;
  if (typeof sync.at !== "string"
    || (sync.moviesWatchedAt !== undefined && typeof sync.moviesWatchedAt !== "string")
    || (sync.episodesWatchedAt !== undefined && typeof sync.episodesWatchedAt !== "string")
    || (sync.watchlistAt !== undefined && typeof sync.watchlistAt !== "string")
    || typeof sync.imported !== "number" || !Number.isInteger(sync.imported) || sync.imported < 0
    || typeof sync.skipped !== "number" || !Number.isInteger(sync.skipped) || sync.skipped < 0) {
    return undefined;
  }
  return {
    at: sync.at,
    ...(sync.moviesWatchedAt !== undefined ? { moviesWatchedAt: sync.moviesWatchedAt } : {}),
    ...(sync.episodesWatchedAt !== undefined ? { episodesWatchedAt: sync.episodesWatchedAt } : {}),
    ...(sync.watchlistAt !== undefined ? { watchlistAt: sync.watchlistAt } : {}),
    imported: sync.imported,
    skipped: sync.skipped,
  };
}

function linkOfRow(row: { user_id: string; provider: string; data: string }): TrackerLink {
  let value: unknown;
  try { value = JSON.parse(row.data); }
  catch { throw new Error("A tracker link row is malformed."); }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("A tracker link row is malformed.");
  const stored = value as Record<string, unknown>;
  if (row.provider !== "trakt"
    || typeof stored.serviceUserId !== "string"
    || typeof stored.serviceUserName !== "string"
    || typeof stored.secretRef !== "string"
    || typeof stored.expiresAt !== "string"
    || (stored.state !== "ok" && stored.state !== "needs-sign-in" && stored.state !== "limit")
    || typeof stored.linkedAt !== "string"
    || (stored.watchlistListId !== undefined
      && (typeof stored.watchlistListId !== "string" || stored.watchlistListId.length === 0))) {
    throw new Error("A tracker link row is malformed.");
  }
  const sync = syncOf(stored.sync);
  return {
    userId: row.user_id,
    provider: row.provider,
    serviceUserId: stored.serviceUserId,
    serviceUserName: stored.serviceUserName,
    secretRef: stored.secretRef,
    expiresAt: stored.expiresAt,
    state: stored.state,
    linkedAt: stored.linkedAt,
    ...(stored.watchlistListId !== undefined ? { watchlistListId: stored.watchlistListId } : {}),
    ...(sync ? { sync } : {}),
  };
}

const storedLink = (link: TrackerLink): string => JSON.stringify({
  serviceUserId: link.serviceUserId,
  serviceUserName: link.serviceUserName,
  secretRef: link.secretRef,
  expiresAt: link.expiresAt,
  state: link.state,
  linkedAt: link.linkedAt,
  ...(link.watchlistListId !== undefined ? { watchlistListId: link.watchlistListId } : {}),
  ...(link.sync ? { sync: link.sync } : {}),
});

function parseTokens(value: string): TrackerTokens {
  let parsed: unknown;
  try { parsed = JSON.parse(value); }
  catch { throw new Error("The stored tracker token pair is malformed."); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("The stored tracker token pair is malformed.");
  const tokens = parsed as Record<string, unknown>;
  if (typeof tokens.accessToken !== "string" || typeof tokens.refreshToken !== "string" || typeof tokens.expiresAt !== "string") {
    throw new Error("The stored tracker token pair is malformed.");
  }
  return tokens as unknown as TrackerTokens;
}

export class TrackerLinkStore {
  private database?: AppDatabase;
  private chain: Promise<unknown> = Promise.resolve();
  private readonly links = new Map<string, TrackerLink>();

  constructor(
    private readonly secrets: TrackerSecrets,
    private readonly clock: () => number = Date.now,
  ) {
    void this.clock;
  }

  attachDatabase(database: AppDatabase): void {
    this.database = database;
  }

  async load(): Promise<void> {
    return this.serialize(async () => {
      const database = this.database;
      this.links.clear();
      if (!database) return;
      const rows = await database.all<{ user_id: string; provider: string; data: string }>(
        "SELECT user_id, provider, data FROM tracker_links ORDER BY user_id, provider",
      );
      let malformed = 0;
      for (const row of rows) {
        try {
          const link = linkOfRow(row);
          this.links.set(keyOf(link.userId, link.provider), link);
        } catch {
          malformed += 1;
        }
      }
      if (malformed) log("WARN", "Tracker links that could not be read were left out", { count: malformed });
      // A vault that cannot be listed or cleaned only defers the cleanup; it must never stop the
      // server from starting. A malformed row keeps its secret until it is read again.
      if (malformed) return;
      try {
        const references = new Set([...this.links.values()].map((link) => link.secretRef));
        for (const ref of await this.secrets.references()) {
          if (!references.has(ref)) await this.secrets.remove(ref);
        }
      } catch {
        log("WARN", "Tracker secret cleanup was deferred");
      }
    });
  }

  flush(): Promise<void> {
    return this.serialize(async () => undefined);
  }

  enabled(): boolean {
    return Boolean(this.database);
  }

  link(userId: string, provider: TrackerProvider): TrackerLink | undefined {
    const link = this.links.get(keyOf(userId, provider));
    return link ? { ...link, ...(link.sync ? { sync: { ...link.sync } } : {}) } : undefined;
  }

  userIds(): string[] {
    return [...new Set([...this.links.values()].map((link) => link.userId))];
  }

  providers(userId: string): TrackerProvider[] {
    return [...this.links.values()]
      .filter((link) => link.userId === userId)
      .map((link) => link.provider);
  }

  save(link: TrackerLink, tokens: TrackerTokens): Promise<void> {
    return this.serialize(async () => {
      const database = this.requireDatabase();
      const previous = this.links.get(keyOf(link.userId, link.provider));
      const secretRef = await this.secrets.put({
        userId: link.userId,
        provider: link.provider,
        serviceUserId: link.serviceUserId,
      }, JSON.stringify(tokens));
      // The list belongs to the Trakt account that filled it, never to another one linked later.
      const watchlistListId = link.watchlistListId
        ?? (previous?.serviceUserId === link.serviceUserId ? previous.watchlistListId : undefined);
      const saved = {
        ...link,
        secretRef,
        ...(watchlistListId === undefined ? {} : { watchlistListId }),
      };
      await database.run(LINK_UPSERT, [saved.userId, saved.provider, storedLink(saved)]);
      this.links.set(keyOf(saved.userId, saved.provider), saved);
      if (previous && previous.secretRef !== secretRef) {
        await this.secrets.remove(previous.secretRef).catch(() => undefined);
      }
    });
  }

  setState(userId: string, provider: TrackerProvider, state: TrackerLinkState): Promise<void> {
    return this.serialize(async () => {
      const current = this.links.get(keyOf(userId, provider));
      if (!current || current.state === state) return;
      const next = { ...current, state };
      await this.requireDatabase().run(LINK_UPSERT, [userId, provider, storedLink(next)]);
      this.links.set(keyOf(userId, provider), next);
    });
  }

  setSync(userId: string, provider: TrackerProvider, sync: TrackerSyncState): Promise<void> {
    return this.serialize(async () => {
      const current = this.links.get(keyOf(userId, provider));
      if (!current) return;
      const next = { ...current, sync: { ...sync } };
      await this.requireDatabase().run(LINK_UPSERT, [userId, provider, storedLink(next)]);
      this.links.set(keyOf(userId, provider), next);
    });
  }

  setWatchlistListId(userId: string, provider: TrackerProvider, listId: string): Promise<void> {
    return this.serialize(async () => {
      const current = this.links.get(keyOf(userId, provider));
      if (!current || current.watchlistListId !== undefined) return;
      const next = { ...current, watchlistListId: listId };
      await this.requireDatabase().run(LINK_UPSERT, [userId, provider, storedLink(next)]);
      this.links.set(keyOf(userId, provider), next);
    });
  }

  async tokens(userId: string, provider: TrackerProvider): Promise<TrackerTokens> {
    const link = this.links.get(keyOf(userId, provider));
    if (!link) throw new Error("The tracker link does not exist.");
    return parseTokens(await this.secrets.get({
      userId,
      provider,
      serviceUserId: link.serviceUserId,
    }, link.secretRef));
  }

  replaceTokens(userId: string, provider: TrackerProvider, tokens: TrackerTokens): Promise<void> {
    return this.serialize(async () => {
      const current = this.links.get(keyOf(userId, provider));
      if (!current) throw new Error("The tracker link does not exist.");
      const secretRef = await this.secrets.put({
        userId,
        provider,
        serviceUserId: current.serviceUserId,
      }, JSON.stringify(tokens));
      const next = { ...current, secretRef, expiresAt: tokens.expiresAt };
      await this.requireDatabase().run(LINK_UPSERT, [userId, provider, storedLink(next)]);
      this.links.set(keyOf(userId, provider), next);
      if (current.secretRef !== secretRef) {
        await this.secrets.remove(current.secretRef).catch(() => undefined);
      }
    });
  }

  remove(userId: string, provider: TrackerProvider): Promise<void> {
    return this.serialize(async () => {
      const current = this.links.get(keyOf(userId, provider));
      await this.requireDatabase().run(LINK_DELETE, [userId, provider]);
      this.links.delete(keyOf(userId, provider));
      if (current) await this.secrets.remove(current.secretRef);
    });
  }

  removeUser(userId: string): Promise<void> {
    return this.serialize(async () => {
      const database = this.requireDatabase();
      const links = [...this.links.values()].filter((link) => link.userId === userId);
      if (links.length) {
        await database.batch(links.map((link) => ({
          sql: LINK_DELETE,
          params: [userId, link.provider],
        })));
      }
      for (const link of links) {
        this.links.delete(keyOf(userId, link.provider));
        await this.secrets.remove(link.secretRef).catch(() => undefined);
      }
    });
  }

  private requireDatabase(): AppDatabase {
    if (!this.database) throw new Error("Tracker links require the application database.");
    return this.database;
  }

  private serialize<T>(work: () => Promise<T>): Promise<T> {
    const run = this.chain.then(work);
    this.chain = run.then(() => undefined, () => undefined);
    return run;
  }
}
