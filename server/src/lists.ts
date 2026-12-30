import { membershipVersion, type MembershipEdit } from "./offline-membership.js";
import { randomBytes } from "node:crypto";
import { AppError } from "./errors.js";
import { MEDIA_SERVER_KINDS, type MediaServerKind } from "./media-server-types.js";
import type { AppDatabase, Statement } from "./storage/app-database.js";
import type { UserRecord } from "./users.js";

export type ListSort = "manual" | "added" | "year" | "name";
export const LIST_SORTS: readonly ListSort[] = ["manual", "added", "year", "name"];
export const LIST_LIMITS = { lists: 200, items: 1000, name: 100, description: 1000 } as const;
export const newListId = (): string => `lst_${randomBytes(6).toString("hex")}`;

export interface ListOrigins {
  catalog: boolean;
  remote: string[];
}

export interface MdblistListSource {
  kind: "mdblist";
  id: number;
  url: string;
  mediatype?: "movie" | "show";
  syncedAt?: string;
  error?: "unavailable" | "notFound" | "quota" | "noKey";
  errorAt?: string;
  skipped?: number;
  truncated?: boolean;
}

export interface TraktListSource {
  kind: "trakt";
  id: 1;
  url: string;
  syncedAt?: string;
  error?: "unavailable";
  errorAt?: string;
  skipped?: number;
  truncated?: boolean;
}

export type ListSource = MdblistListSource | TraktListSource;

export interface StoredList {
  id: string;
  ownerId: string;
  name: string;
  description?: string;
  sort: ListSort;
  pinned: boolean;
  createdAt: string;
  updatedAt: string;
  source?: ListSource;
}

export interface StoredListItem {
  type: "movie" | "series";
  titleId: string;
  name: string;
  year?: string;
  poster?: string;
  origins: ListOrigins;
  position: number;
  addedAt: string;
}

export type NewListItem = Omit<StoredListItem, "position" | "addedAt">;

export interface ListSummary {
  id: string;
  name: string;
  description?: string;
  sort: ListSort;
  own: boolean;
  editable: boolean;
  owner: { id: string; name: string };
  pinned: boolean;
  count: number;
  posters: string[];
  updatedAt: string;
  shares?: Array<{ id: string; name: string }>;
  source?:
    | {
      kind: "mdblist";
      url: string;
      syncedAt?: string;
      error?: MdblistListSource["error"];
      skipped?: number;
      truncated?: boolean;
    }
    | {
      kind: "trakt";
      url: string;
      syncedAt?: string;
      error?: TraktListSource["error"];
      skipped?: number;
      truncated?: boolean;
    };
}

export interface ListItemView {
  type: "movie" | "series";
  id: string;
  name: string;
  year?: string;
  poster?: string;
  addedAt: string;
  available: Array<"local" | MediaServerKind>;
}

interface ListRow {
  id: string;
  owner_user_id: string;
  name: string;
  description: string | null;
  sort: string;
  pinned: number;
  created_at: string;
  updated_at: string;
  source: string | null;
}

interface ItemRow {
  list_id: string;
  type: string;
  title_id: string;
  name: string;
  year: string | null;
  poster: string | null;
  origins: string;
  position: number;
  added_at: string;
}

interface ShareRow {
  list_id: string;
  user_id: string;
  pinned: number;
}

const LIST_INSERT = "INSERT INTO lists (id, owner_user_id, name, description, sort, pinned, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)";
const LIST_UPDATE = "UPDATE lists SET name = ?, description = ?, sort = ?, updated_at = ? WHERE id = ?";
const LIST_SOURCE_UPDATE = "UPDATE lists SET source = ? WHERE id = ?";
const ITEM_UPSERT = "INSERT INTO list_items (list_id, type, title_id, name, year, poster, origins, position, added_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)";
const SYNC_SOURCE_UPDATE = "UPDATE lists SET source = ? WHERE id = ? AND json_extract(source, '$.id') = ?";
const listNotFound = () => new AppError("This list does not exist.", "err.listNotFound", 404);

const cloneOrigins = (origins: ListOrigins): ListOrigins => ({
  catalog: origins.catalog,
  remote: [...origins.remote],
});

const cloneSource = (source: ListSource): ListSource => ({ ...source });
const cloneList = (list: StoredList): StoredList => ({
  ...list,
  ...(list.source === undefined ? {} : { source: cloneSource(list.source) }),
});
const cloneItem = (item: StoredListItem): StoredListItem => ({ ...item, origins: cloneOrigins(item.origins) });
const itemKey = (item: Pick<StoredListItem, "type" | "titleId">) => `${item.type}:${item.titleId}`;
const sameOrigins = (left: ListOrigins, right: ListOrigins) =>
  left.catalog === right.catalog
  && left.remote.length === right.remote.length
  && left.remote.every((id, index) => id === right.remote[index]);

const parseOrigins = (value: string): ListOrigins => {
  try {
    const parsed = JSON.parse(value) as { catalog?: unknown; remote?: unknown } | null;
    return {
      catalog: parsed?.catalog === true,
      remote: Array.isArray(parsed?.remote)
        ? [...new Set(parsed.remote.filter((id): id is string => typeof id === "string" && id.length > 0))]
        : [],
    };
  } catch {
    return { catalog: false, remote: [] };
  }
};

const parseSource = (value: string | null): ListSource | undefined => {
  if (value === null) return undefined;
  try {
    const parsed = JSON.parse(value) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || typeof parsed.url !== "string") {
      return undefined;
    }
    if (parsed.kind === "trakt") {
      if (parsed.id !== 1) return undefined;
      return {
        kind: "trakt",
        id: 1,
        url: parsed.url,
        ...(typeof parsed.syncedAt === "string" ? { syncedAt: parsed.syncedAt } : {}),
        ...(parsed.error === "unavailable" ? { error: parsed.error } : {}),
        ...(typeof parsed.errorAt === "string" ? { errorAt: parsed.errorAt } : {}),
        ...(typeof parsed.skipped === "number" && Number.isSafeInteger(parsed.skipped) && parsed.skipped >= 0 ? { skipped: parsed.skipped } : {}),
        ...(typeof parsed.truncated === "boolean" ? { truncated: parsed.truncated } : {}),
      };
    }
    if (parsed.kind !== "mdblist" || !Number.isSafeInteger(parsed.id) || Number(parsed.id) <= 0) return undefined;
    return {
      kind: "mdblist",
      id: Number(parsed.id),
      url: parsed.url,
      ...(parsed.mediatype === "movie" || parsed.mediatype === "show" ? { mediatype: parsed.mediatype } : {}),
      ...(typeof parsed.syncedAt === "string" ? { syncedAt: parsed.syncedAt } : {}),
      ...(parsed.error === "unavailable" || parsed.error === "notFound" || parsed.error === "quota" || parsed.error === "noKey"
        ? { error: parsed.error }
        : {}),
      ...(typeof parsed.errorAt === "string" ? { errorAt: parsed.errorAt } : {}),
      ...(typeof parsed.skipped === "number" && Number.isSafeInteger(parsed.skipped) && parsed.skipped >= 0 ? { skipped: parsed.skipped } : {}),
      ...(typeof parsed.truncated === "boolean" ? { truncated: parsed.truncated } : {}),
    };
  } catch {
    return undefined;
  }
};

export function listName(value: unknown): string {
  const name = typeof value === "string" ? value.trim() : "";
  if (!name || Array.from(name).length > LIST_LIMITS.name) {
    throw new AppError("A list name needs 1 to 100 characters.", "err.listName");
  }
  return name;
}

export function listDescription(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    throw new AppError("A list description can have at most 1,000 characters.", "err.listDescription");
  }
  const description = value.trim();
  if (Array.from(description).length > LIST_LIMITS.description) {
    throw new AppError("A list description can have at most 1,000 characters.", "err.listDescription");
  }
  return description || undefined;
}

export function listSort(value: unknown): ListSort {
  if (typeof value === "string" && LIST_SORTS.includes(value as ListSort)) return value as ListSort;
  throw new AppError("Unknown list order.", "err.listSort");
}

export function listYear(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  const year = String(value);
  return /^\d{4}$/.test(year) ? year : undefined;
}

export class ListStore {
  private readonly listsById = new Map<string, StoredList>();
  private readonly itemsByList = new Map<string, StoredListItem[]>();
  private readonly sharesByList = new Map<string, Map<string, boolean>>();
  private database?: AppDatabase;
  private loaded = false;
  private writeTail: Promise<void> = Promise.resolve();

  get persistent(): boolean {
    return this.database !== undefined;
  }

  attachDatabase(database: AppDatabase): void {
    if (this.loaded) throw new Error("The lists database must be attached before load.");
    this.database = database;
  }

  async load(): Promise<void> {
    this.loaded = true;
    this.listsById.clear();
    this.itemsByList.clear();
    this.sharesByList.clear();
    if (!this.database) return;

    const [listRows, itemRows, shareRows] = await Promise.all([
      this.database.all<ListRow>("SELECT id, owner_user_id, name, description, sort, pinned, created_at, updated_at, source FROM lists"),
      this.database.all<ItemRow>("SELECT list_id, type, title_id, name, year, poster, origins, position, added_at FROM list_items ORDER BY list_id, position"),
      this.database.all<ShareRow>("SELECT list_id, user_id, pinned FROM list_shares"),
    ]);

    for (const row of listRows) {
      const sort = LIST_SORTS.includes(row.sort as ListSort) ? row.sort as ListSort : "manual";
      const source = parseSource(row.source);
      this.listsById.set(row.id, {
        id: row.id,
        ownerId: row.owner_user_id,
        name: row.name,
        ...(row.description === null ? {} : { description: row.description }),
        sort,
        pinned: row.pinned !== 0,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        ...(source === undefined ? {} : { source }),
      });
    }
    for (const row of itemRows) {
      if (row.type !== "movie" && row.type !== "series") continue;
      const items = this.itemsByList.get(row.list_id) ?? [];
      items.push({
        type: row.type,
        titleId: row.title_id,
        name: row.name,
        ...(row.year === null ? {} : { year: row.year }),
        ...(row.poster === null ? {} : { poster: row.poster }),
        origins: parseOrigins(row.origins),
        position: row.position,
        addedAt: row.added_at,
      });
      this.itemsByList.set(row.list_id, items);
    }
    for (const row of shareRows) {
      const shares = this.sharesByList.get(row.list_id) ?? new Map<string, boolean>();
      shares.set(row.user_id, row.pinned !== 0);
      this.sharesByList.set(row.list_id, shares);
    }
  }

  ownedBy(userId: string): StoredList[] {
    return [...this.listsById.values()].filter((list) => list.ownerId === userId).map(cloneList);
  }

  sharedWith(userId: string): Array<{ list: StoredList; pinned: boolean }> {
    const shared: Array<{ list: StoredList; pinned: boolean }> = [];
    for (const list of this.listsById.values()) {
      const pinned = this.sharesByList.get(list.id)?.get(userId);
      if (pinned !== undefined) shared.push({ list: cloneList(list), pinned });
    }
    return shared;
  }

  get(listId: string): StoredList | undefined {
    const list = this.listsById.get(listId);
    return list ? cloneList(list) : undefined;
  }

  items(listId: string): StoredListItem[] {
    return (this.itemsByList.get(listId) ?? [])
      .slice()
      .sort((left, right) => left.position - right.position)
      .map(cloneItem);
  }

  /** Whether a list holds a title, without copying its items. */
  has(listId: string, type: string, titleId: string): boolean {
    return (this.itemsByList.get(listId) ?? []).some((item) => item.type === type && item.titleId === titleId);
  }

  shares(listId: string): Array<{ userId: string; pinned: boolean }> {
    return [...(this.sharesByList.get(listId) ?? new Map<string, boolean>())]
      .map(([userId, pinned]) => ({ userId, pinned }))
      .sort((left, right) => left.userId.localeCompare(right.userId));
  }

  async create(
    ownerId: string,
    input: { name: string; description?: string; sort: ListSort },
    now: string,
    id: string,
    extra: { source?: ListSource; items?: NewListItem[] } = {},
  ): Promise<StoredList> {
    return this.serialized(async () => {
      this.requireDatabase();
      const list: StoredList = {
        id,
        ownerId,
        name: input.name,
        ...(input.description === undefined ? {} : { description: input.description }),
        sort: input.sort,
        pinned: false,
        createdAt: now,
        updatedAt: now,
        ...(extra.source === undefined ? {} : { source: cloneSource(extra.source) }),
      };
      const statements: Statement[] = [];
      if (extra.source === undefined) {
        statements.push({
          sql: LIST_INSERT,
          params: [list.id, list.ownerId, list.name, list.description ?? null, list.sort, 0, list.createdAt, list.updatedAt],
        });
      } else {
        statements.push({
          sql: "INSERT INTO lists (id, owner_user_id, name, description, sort, pinned, created_at, updated_at, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
          params: [list.id, list.ownerId, list.name, list.description ?? null, list.sort, 0, list.createdAt, list.updatedAt, JSON.stringify(extra.source)],
        });
      }
      const items = (extra.items ?? []).slice(0, LIST_LIMITS.items).map((item, position): StoredListItem => ({
        ...item,
        origins: cloneOrigins(item.origins),
        position,
        addedAt: now,
      }));
      for (const item of items) {
        statements.push({
          sql: ITEM_UPSERT,
          params: [list.id, item.type, item.titleId, item.name, item.year ?? null, item.poster ?? null, JSON.stringify(item.origins), item.position, item.addedAt],
        });
      }
      await this.database!.batch(statements);
      this.listsById.set(list.id, list);
      if (items.length) this.itemsByList.set(list.id, items);
      return cloneList(list);
    });
  }

  async update(
    listId: string,
    patch: { name?: string; description?: string | null; sort?: ListSort },
    now: string,
  ): Promise<StoredList> {
    return this.serialized(async () => {
      this.requireDatabase();
      const current = this.listOrThrow(listId);
      const name = patch.name === undefined ? current.name : patch.name;
      const description = patch.description === undefined
        ? current.description
        : patch.description === null || patch.description === ""
          ? undefined
          : patch.description;
      const sort = patch.sort ?? current.sort;
      if (name === current.name && description === current.description && sort === current.sort) return cloneList(current);

      const next: StoredList = {
        id: current.id,
        ownerId: current.ownerId,
        name,
        ...(description === undefined ? {} : { description }),
        sort,
        pinned: current.pinned,
        createdAt: current.createdAt,
        updatedAt: now,
        ...(current.source === undefined ? {} : { source: cloneSource(current.source) }),
      };
      await this.database!.batch([{
        sql: LIST_UPDATE,
        params: [next.name, next.description ?? null, next.sort, next.updatedAt, next.id],
      }]);
      this.listsById.set(next.id, next);
      return cloneList(next);
    });
  }

  async setSource(listId: string, source: ListSource | undefined): Promise<StoredList> {
    return this.serialized(async () => {
      this.requireDatabase();
      const current = this.listOrThrow(listId);
      await this.database!.batch([{
        sql: LIST_SOURCE_UPDATE,
        params: [source === undefined ? null : JSON.stringify(source), listId],
      }]);
      const next: StoredList = {
        ...current,
        ...(source === undefined ? { source: undefined } : { source: cloneSource(source) }),
      };
      this.listsById.set(listId, next);
      return cloneList(next);
    });
  }

  async commitSync(
    listId: string,
    expectedSourceId: number,
    result:
      | { ok: true; items: NewListItem[]; skipped: number; truncated: boolean }
      | { ok: false; error: ListSource["error"] },
    now: string,
  ): Promise<{ committed: boolean; added: number; removed: number; changed: number }> {
    return this.serialized(async () => {
      this.requireDatabase();
      const current = this.listsById.get(listId);
      if (!current?.source || current.source.id !== expectedSourceId) {
        return { committed: false, added: 0, removed: 0, changed: 0 };
      }

      if (!result.ok) {
        let source: ListSource;
        if (current.source.kind === "trakt") {
          if (result.error !== "unavailable") throw new Error("A Trakt list can fail only as unavailable.");
          source = { ...current.source, error: result.error, errorAt: now };
        } else {
          source = { ...current.source, error: result.error, errorAt: now };
        }
        const [changed] = await this.database!.batch([{
          sql: SYNC_SOURCE_UPDATE,
          params: [JSON.stringify(source), listId, expectedSourceId],
        }]);
        if (!changed) return { committed: false, added: 0, removed: 0, changed: 0 };
        this.listsById.set(listId, { ...current, source });
        return { committed: true, added: 0, removed: 0, changed: 0 };
      }

      const stored = this.itemsByList.get(listId) ?? [];
      const existing = new Map(stored.map((item) => [itemKey(item), item]));
      const wantedKeys = new Set(result.items.map(itemKey));
      const statements: Statement[] = [];
      const nextItems: StoredListItem[] = [];
      let added = 0;
      let changed = 0;
      for (const [position, item] of result.items.slice(0, LIST_LIMITS.items).entries()) {
        const key = itemKey(item);
        const previous = existing.get(key);
        if (!previous) {
          const next: StoredListItem = {
            ...item,
            origins: cloneOrigins(item.origins),
            position,
            addedAt: now,
          };
          statements.push({
            sql: "INSERT INTO list_items (list_id, type, title_id, name, year, poster, origins, position, added_at) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM lists WHERE id = ? AND json_extract(source, '$.id') = ?)",
            params: [listId, next.type, next.titleId, next.name, next.year ?? null, next.poster ?? null, JSON.stringify(next.origins), next.position, next.addedAt, listId, expectedSourceId],
          });
          nextItems.push(next);
          added += 1;
          continue;
        }
        const differs = previous.name !== item.name
          || previous.year !== item.year
          || previous.poster !== item.poster
          || previous.position !== position;
        const next = differs
          ? { ...previous, name: item.name, year: item.year, poster: item.poster, position }
          : previous;
        if (differs) {
          statements.push({
            sql: "UPDATE list_items SET name = ?, year = ?, poster = ?, position = ? WHERE list_id = ? AND type = ? AND title_id = ? AND EXISTS (SELECT 1 FROM lists WHERE id = ? AND json_extract(source, '$.id') = ?)",
            params: [next.name, next.year ?? null, next.poster ?? null, next.position, listId, next.type, next.titleId, listId, expectedSourceId],
          });
          changed += 1;
        }
        nextItems.push(next);
      }
      let removed = 0;
      for (const item of stored) {
        if (wantedKeys.has(itemKey(item))) continue;
        statements.push({
          sql: "DELETE FROM list_items WHERE list_id = ? AND type = ? AND title_id = ? AND EXISTS (SELECT 1 FROM lists WHERE id = ? AND json_extract(source, '$.id') = ?)",
          params: [listId, item.type, item.titleId, listId, expectedSourceId],
        });
        removed += 1;
      }
      const source: ListSource = {
        ...current.source,
        syncedAt: now,
        error: undefined,
        errorAt: undefined,
        skipped: result.skipped,
        truncated: result.truncated,
      };
      statements.push({ sql: SYNC_SOURCE_UPDATE, params: [JSON.stringify(source), listId, expectedSourceId] });
      const changes = await this.database!.batch(statements);
      if (changes.at(-1) === 0) return { committed: false, added: 0, removed: 0, changed: 0 };
      this.itemsByList.set(listId, nextItems);
      this.listsById.set(listId, { ...current, source });
      return { committed: true, added, removed, changed };
    });
  }

  async setShares(listId: string, userIds: string[], now: string): Promise<void> {
    await this.serialized(async () => {
      this.requireDatabase();
      const current = this.listOrThrow(listId);
      const wanted = new Set(userIds);
      const existing = this.sharesByList.get(listId) ?? new Map<string, boolean>();
      const removed = [...existing.keys()].filter((userId) => !wanted.has(userId));
      const added = [...wanted].filter((userId) => !existing.has(userId));
      if (!removed.length && !added.length) return;

      const statements: Statement[] = [
        ...removed.map((userId) => ({
          sql: "DELETE FROM list_shares WHERE list_id = ? AND user_id = ?",
          params: [listId, userId],
        })),
        ...added.map((userId) => ({
          sql: "INSERT INTO list_shares (list_id, user_id, pinned) VALUES (?, ?, 0)",
          params: [listId, userId],
        })),
        { sql: "UPDATE lists SET updated_at = ? WHERE id = ?", params: [now, listId] },
      ];
      await this.database!.batch(statements);

      const next = new Map(existing);
      for (const userId of removed) next.delete(userId);
      for (const userId of added) next.set(userId, false);
      this.sharesByList.set(listId, next);
      this.listsById.set(listId, { ...current, updatedAt: now });
    });
  }

  async remove(listId: string): Promise<void> {
    await this.serialized(async () => {
      this.requireDatabase();
      this.listOrThrow(listId);
      await this.database!.batch([
        { sql: "DELETE FROM list_items WHERE list_id = ?", params: [listId] },
        { sql: "DELETE FROM list_shares WHERE list_id = ?", params: [listId] },
        { sql: "DELETE FROM lists WHERE id = ?", params: [listId] },
      ]);
      this.listsById.delete(listId);
      this.itemsByList.delete(listId);
      this.sharesByList.delete(listId);
    });
  }

  async addItem(
    listId: string,
    item: Omit<StoredListItem, "position" | "addedAt">,
    now: string,
  ): Promise<StoredListItem> {
    return this.serialized(async () => {
      this.requireDatabase();
      const list = this.listOrThrow(listId);
      const items = this.itemsByList.get(listId) ?? [];
      const key = itemKey(item);
      const existing = items.find((candidate) => itemKey(candidate) === key);
      if (existing) {
        const remote = [...new Set([...existing.origins.remote, ...item.origins.remote])];
        const origins = { catalog: existing.origins.catalog || item.origins.catalog, remote };
        if (sameOrigins(existing.origins, origins)) return cloneItem(existing);
        const merged = { ...existing, origins };
        await this.database!.batch([
          { sql: "UPDATE list_items SET origins = ? WHERE list_id = ? AND type = ? AND title_id = ?", params: [JSON.stringify(origins), listId, item.type, item.titleId] },
          { sql: "UPDATE lists SET updated_at = ? WHERE id = ?", params: [now, listId] },
        ]);
        this.itemsByList.set(listId, items.map((candidate) => itemKey(candidate) === key ? merged : candidate));
        this.listsById.set(listId, { ...list, updatedAt: now });
        return cloneItem(merged);
      }

      if (items.length >= LIST_LIMITS.items) {
        throw new AppError("A list can hold at most 1,000 titles.", "err.listItemLimit");
      }
      const stored: StoredListItem = {
        ...item,
        origins: cloneOrigins(item.origins),
        position: items.reduce((max, candidate) => Math.max(max, candidate.position), -1) + 1,
        addedAt: now,
      };
      await this.database!.batch([
        {
          sql: ITEM_UPSERT,
          params: [listId, stored.type, stored.titleId, stored.name, stored.year ?? null, stored.poster ?? null, JSON.stringify(stored.origins), stored.position, stored.addedAt],
        },
        { sql: "UPDATE lists SET updated_at = ? WHERE id = ?", params: [now, listId] },
      ]);
      this.itemsByList.set(listId, [...items, stored]);
      this.listsById.set(listId, { ...list, updatedAt: now });
      return cloneItem(stored);
    });
  }

  async addItems(listId: string, items: NewListItem[], now: string): Promise<number> {
    return this.serialized(async () => {
      this.requireDatabase();
      const list = this.listOrThrow(listId);
      const stored = this.itemsByList.get(listId) ?? [];
      const keys = new Set(stored.map(itemKey));
      const wanted: StoredListItem[] = [];
      let position = stored.reduce((max, item) => Math.max(max, item.position), -1) + 1;
      for (const item of items) {
        const key = itemKey(item);
        if (keys.has(key) || stored.length + wanted.length >= LIST_LIMITS.items) continue;
        keys.add(key);
        wanted.push({
          ...item,
          origins: cloneOrigins(item.origins),
          position: position++,
          addedAt: now,
        });
      }
      if (!wanted.length) return 0;
      await this.database!.batch([
        ...wanted.map((item): Statement => ({
          sql: ITEM_UPSERT,
          params: [listId, item.type, item.titleId, item.name, item.year ?? null, item.poster ?? null, JSON.stringify(item.origins), item.position, item.addedAt],
        })),
        { sql: "UPDATE lists SET updated_at = ? WHERE id = ?", params: [now, listId] },
      ]);
      this.itemsByList.set(listId, [...stored, ...wanted]);
      this.listsById.set(listId, { ...list, updatedAt: now });
      return wanted.length;
    });
  }

  membershipRevision(listId: string): string {
    const list = this.listOrThrow(listId);
    return membershipVersion(list.ownerId, listId, [list.updatedAt, this.itemsByList.get(listId) ?? []]);
  }

  async editOffline(listId: string, owner: string, revision: string, edits: MembershipEdit[], now: string): Promise<boolean> {
    return this.serialized(async () => {
      this.requireDatabase();
      const list = this.listOrThrow(listId);
      if (list.ownerId !== owner || list.source || this.membershipRevision(listId) !== revision) return false;
      const stored = this.itemsByList.get(listId) ?? [];
      let position = stored.reduce((max, row) => Math.max(max, row.position), -1) + 1;
      const next = new Map(stored.map((row) => [itemKey(row), row]));
      const statements: Statement[] = [];
      for (const { type, id: titleId, name, wanted } of edits) {
        const key = itemKey({ type, titleId });
        if (next.has(key) === wanted) continue;
        if (wanted) {
          const row = { type, titleId, name, origins: { catalog: true, remote: [] }, position: position++, addedAt: now };
          next.set(key, row);
          statements.push({ sql: ITEM_UPSERT, params: [listId, type, titleId, name, null, null, JSON.stringify(row.origins), row.position, now] });
        } else {
          next.delete(key);
          statements.push({ sql: "DELETE FROM list_items WHERE list_id = ? AND type = ? AND title_id = ?", params: [listId, type, titleId] });
        }
      }
      if (next.size > LIST_LIMITS.items) return false;
      if (!statements.length) return true;
      statements.push({ sql: "UPDATE lists SET updated_at = ? WHERE id = ?", params: [now, listId] });
      await this.database!.batch(statements);
      this.itemsByList.set(listId, [...next.values()]);
      this.listsById.set(listId, { ...list, updatedAt: now });
      return true;
    });
  }

  async removeItem(listId: string, type: string, titleId: string, now: string): Promise<boolean> {
    return this.serialized(async () => {
      this.requireDatabase();
      const list = this.listOrThrow(listId);
      const items = this.itemsByList.get(listId) ?? [];
      const kept = items.filter((item) => item.type !== type || item.titleId !== titleId);
      if (kept.length === items.length) return false;

      await this.database!.batch([
        { sql: "DELETE FROM list_items WHERE list_id = ? AND type = ? AND title_id = ?", params: [listId, type, titleId] },
        { sql: "UPDATE lists SET updated_at = ? WHERE id = ?", params: [now, listId] },
      ]);
      this.itemsByList.set(listId, kept);
      this.listsById.set(listId, { ...list, updatedAt: now });
      return true;
    });
  }

  async reorder(listId: string, keys: string[], now: string): Promise<void> {
    await this.serialized(async () => {
      this.requireDatabase();
      const list = this.listOrThrow(listId);
      const items = this.itemsByList.get(listId) ?? [];
      const byKey = new Map(items.map((item) => [itemKey(item), item]));
      const seen = new Set<string>();
      for (const key of keys) {
        if (!byKey.has(key) || seen.has(key)) {
          throw new AppError("The order does not match the list.", "err.listOrder");
        }
        seen.add(key);
      }
      if (seen.size !== byKey.size) {
        throw new AppError("The order does not match the list.", "err.listOrder");
      }
      const wanted = new Map(keys.map((key, position) => [key, position]));
      if (items.every((item) => item.position === wanted.get(itemKey(item)))) return;

      const statements: Statement[] = keys.map((key, position) => ({
        sql: "UPDATE list_items SET position = ? WHERE list_id = ? AND type = ? AND title_id = ?",
        params: [position, listId, byKey.get(key)!.type, byKey.get(key)!.titleId],
      }));
      statements.push({ sql: "UPDATE lists SET updated_at = ? WHERE id = ?", params: [now, listId] });
      await this.database!.batch(statements);
      this.itemsByList.set(listId, keys.map((key, position) => ({ ...byKey.get(key)!, position })));
      this.listsById.set(listId, { ...list, updatedAt: now });
    });
  }

  async setPinned(listId: string, userId: string, pinned: boolean): Promise<void> {
    await this.serialized(async () => {
      this.requireDatabase();
      const list = this.listOrThrow(listId);
      if (list.ownerId === userId) {
        if (list.pinned === pinned) return;
        await this.database!.batch([{
          sql: "UPDATE lists SET pinned = ? WHERE id = ?",
          params: [pinned ? 1 : 0, listId],
        }]);
        this.listsById.set(listId, { ...list, pinned });
        return;
      }

      const shares = this.sharesByList.get(listId);
      const current = shares?.get(userId);
      if (current === undefined || current === pinned) return;
      await this.database!.batch([{
        sql: "UPDATE list_shares SET pinned = ? WHERE list_id = ? AND user_id = ?",
        params: [pinned ? 1 : 0, listId, userId],
      }]);
      shares!.set(userId, pinned);
    });
  }

  async removeAccount(userId: string): Promise<void> {
    await this.serialized(async () => {
      this.requireDatabase();
      const owned = [...this.listsById.values()].filter((list) => list.ownerId === userId);
      const ownedIds = new Set(owned.map((list) => list.id));
      const shared = [...this.sharesByList.entries()]
        .filter(([listId, shares]) => !ownedIds.has(listId) && shares.has(userId))
        .map(([listId]) => listId);
      if (!owned.length && !shared.length) return;

      const statements: Statement[] = [];
      for (const list of owned) {
        statements.push(
          { sql: "DELETE FROM list_items WHERE list_id = ?", params: [list.id] },
          { sql: "DELETE FROM list_shares WHERE list_id = ?", params: [list.id] },
          { sql: "DELETE FROM lists WHERE id = ?", params: [list.id] },
        );
      }
      for (const listId of shared) {
        statements.push({ sql: "DELETE FROM list_shares WHERE list_id = ? AND user_id = ?", params: [listId, userId] });
      }
      await this.database!.batch(statements);

      for (const list of owned) {
        this.listsById.delete(list.id);
        this.itemsByList.delete(list.id);
        this.sharesByList.delete(list.id);
      }
      for (const listId of shared) this.sharesByList.get(listId)?.delete(userId);
    });
  }

  private serialized<T>(work: () => Promise<T>): Promise<T> {
    const result = this.writeTail.then(work);
    this.writeTail = result.then(() => undefined, () => undefined);
    return result;
  }

  private requireDatabase(): AppDatabase {
    if (this.database) return this.database;
    throw new AppError("Lists cannot be stored right now.", "err.listsUnavailable", 503);
  }

  private listOrThrow(listId: string): StoredList {
    const list = this.listsById.get(listId);
    if (!list) throw listNotFound();
    return list;
  }
}

export function readableBy(
  list: StoredList,
  user: UserRecord | undefined,
  store: ListStore,
): { own: boolean; pinned: boolean } | undefined {
  if (!user || user.disabled || user.child) return undefined;
  if (list.ownerId === user.id) return { own: true, pinned: list.pinned };
  const share = store.shares(list.id).find((candidate) => candidate.userId === user.id);
  return share ? { own: false, pinned: share.pinned } : undefined;
}

/** A picture of the owner's own library names the library and the file in its address, so
 *  nobody the list is shared with is given it. */
export const listPoster = (item: Pick<StoredListItem, "poster">, own: boolean): string | undefined =>
  !own && item.poster?.startsWith("/api/") ? undefined : item.poster;

export function sortItems(items: StoredListItem[], sort: ListSort): StoredListItem[] {
  const byName = (left: StoredListItem, right: StoredListItem) =>
    left.name.localeCompare(right.name, undefined, { sensitivity: "base" }) || left.position - right.position;
  return items.slice().sort((left, right) => {
    if (sort === "added") return right.addedAt.localeCompare(left.addedAt) || left.position - right.position;
    if (sort === "year") {
      if (left.year === undefined && right.year === undefined) return byName(left, right);
      if (left.year === undefined) return 1;
      if (right.year === undefined) return -1;
      return right.year.localeCompare(left.year) || byName(left, right);
    }
    if (sort === "name") return byName(left, right);
    return left.position - right.position;
  });
}

export function itemVisible(
  item: StoredListItem,
  viewer: { child: boolean },
  localTitles: { has(key: string): boolean },
  remoteEnabled: ReadonlySet<string>,
): boolean {
  if (item.origins.catalog && !viewer.child) return true;
  if (localTitles.has(itemKey(item))) return true;
  return item.origins.remote.some((id) => remoteEnabled.has(id));
}

export function itemAvailability(
  item: StoredListItem,
  localTitles: { has(key: string): boolean },
  remote: ReadonlyMap<string, MediaServerKind>,
): Array<"local" | MediaServerKind> {
  const available: Array<"local" | MediaServerKind> = [];
  if (localTitles.has(itemKey(item))) available.push("local");
  const providers = new Set(item.origins.remote.map((id) => remote.get(id)).filter((provider) => provider !== undefined));
  for (const provider of MEDIA_SERVER_KINDS) {
    if (providers.has(provider)) available.push(provider);
  }
  return available;
}
