import type { HomeCard, HomeResponse, HomeRowId } from "../../server/src/home";
import { HOME_ROWS, homeCatalogRowId, homeCatalogSelectionKey, homeRowOrder, parseHomeCatalogRowId } from "../../server/src/home";
import { catalogTypeTag } from "./catalog-labels";
import { pinnedCatalog } from "./catalog-picker-model";
import { redactCards } from "./home-cache";
import type { Addon } from "./types";

export { HOME_ROWS };

export const isHomeCatalogRow = (row: HomeRowId): boolean => row.startsWith("catalog:");
/** A list or filter row: named only by the server's order. */
export const isHomeOrderRow = (row: HomeRowId): boolean => row.startsWith("list:") || row.startsWith("filter:");

/** A feed row's heading: the add-on and catalogue names with the catalogue's type appended, so
 *  two catalogues that share a name are told apart the way the catalogue picker tells them. */
export const homeFeedTitle = (row: HomeRowId, name: string): string => {
  const parsed = parseHomeCatalogRowId(row);
  return parsed ? `${name} (${catalogTypeTag(parsed.type)})` : name;
};

export interface HomeCatalogShelf { id: HomeRowId; title: string }

export function homeCatalogShelves(addons: Addon[]): HomeCatalogShelf[] {
  const seen = new Set<string>();
  return addons.flatMap((addon) => {
    if (!addon.enabled || addon.role === "source" || addon.showOnHome === false) return [];
    return (addon.manifest.catalogs ?? []).flatMap((catalog) => {
      if (pinnedCatalog(catalog)) return [];
      const selection = homeCatalogSelectionKey(catalog.type, catalog.id);
      if (addon.homeCatalogs !== undefined && !addon.homeCatalogs.includes(selection)) return [];
      const id = homeCatalogRowId(addon.key, catalog.type, catalog.id);
      if (seen.has(id)) return [];
      seen.add(id);
      return [{
        id,
        title: `${addon.manifest.name} · ${catalog.name || catalog.id}`,
      }];
    });
  });
}

/** The rows one account loads. An ordinary account has `confirm` only when the server's
 *  order names it, so its first load omits it and its global empty state must not wait for a row that will never answer. */
export const homeRowsFor = (admin: boolean, addons: Addon[] = []): readonly HomeRowId[] =>
  homeRowOrder(admin, homeCatalogShelves(addons).map((shelf) => ({ id: shelf.id }))).map((entry) => entry.id);

export type HomeRowStatus = "idle" | "loading" | "ok" | "error";

export interface HomeRowState {
  status: HomeRowStatus;
  items: HomeCard[];
  hasMore: boolean;
  /** The source name `because` uses in its heading. */
  title?: string;
  /** The row's exact count, present only where the server computed one (`confirm`). */
  total?: number;
  /** An addon lookup timed out, so a card may be missing but the row is usable. */
  partial: boolean;
  /** The request number this row reflects. A newer request supersedes an older one. */
  request: number;
  /** An answer has landed for this row before, so a refresh of a row that came back empty
   *  draws nothing instead of a skeleton that would only vanish again. */
  settled?: boolean;
}

export type HomeRows = Partial<Record<HomeRowId, HomeRowState>>;

export type HomeAction =
  | { type: "begin"; rows: readonly HomeRowId[]; request: number }
  | { type: "answer"; rows: readonly HomeRowId[]; request: number; response: HomeResponse }
  | { type: "fail"; rows: readonly HomeRowId[]; request: number }
  | { type: "reset" };

/** A refresh that failed keeps the cards the row had, except those a media server has to confirm
 *  each time: the stored Home hides the same ones. */
const failedRow = (row: HomeRowState): HomeRowState => {
  const items = redactCards(row.items);
  return { ...row, status: "error", items, ...(row.items.length > 0 && items.length === 0 ? { settled: false } : {}) };
};

/** The row was empty when it last answered, and the refresh after that failed. */
export const failedWhileEmpty = (row: HomeRowState | undefined): boolean =>
  row?.status === "error" && row.settled === true && row.items.length === 0;

export const emptyHomeRows = (): HomeRows => ({});

/** Per-row state machine. A row keeps its cards while a refresh runs, an answer only lands on
 *  the request that is still current for that row, and one row failing leaves the others alone. */
export function homeReducer(state: HomeRows, action: HomeAction): HomeRows {
  if (action.type === "reset") return emptyHomeRows();
  if (action.type === "begin") {
    const next: HomeRows = { ...state };
    for (const row of action.rows) {
      const current = next[row];
      next[row] = {
        status: "loading",
        items: current?.items ?? [],
        hasMore: current?.hasMore ?? false,
        title: current?.title,
        total: current?.total,
        partial: current?.partial ?? false,
        request: action.request,
        settled: current?.status === "ok" || current?.settled === true,
      };
    }
    return next;
  }
  const next: HomeRows = { ...state };
  for (const row of action.rows) {
    const current = next[row];
    if (!current || current.request !== action.request) continue;
    if (action.type === "fail") {
      next[row] = failedRow(current);
      continue;
    }
    const answered = action.response.rows[row];
    // The server no longer lists the row -- a child's list with nothing in it, a row hidden in the settings -- so there is
    // nothing to draw and nothing went wrong.
    if (!answered && !action.response.order.some((entry) => entry.id === row)) {
      next[row] = { status: "ok", items: [], hasMore: false, partial: false, request: current.request, settled: true };
      continue;
    }
    if (!answered || answered.status === "error") {
      next[row] = failedRow(current);
      continue;
    }
    next[row] = {
      status: "ok",
      items: answered.items,
      hasMore: answered.hasMore,
      ...(answered.title ? { title: answered.title } : {}),
      total: answered.total,
      partial: answered.partial === true,
      request: current.request,
      settled: true,
    };
  }
  return next;
}

/** The page-wide empty state only: every row the account asked for answered and every one is
 *  empty. A row that is still loading or has failed is not an empty account. */
export function homeAllRowsEmpty(rows: HomeRows, asked: readonly HomeRowId[] = HOME_ROWS): boolean {
  return asked.every((row) => rows[row]?.status === "ok" && rows[row]!.items.length === 0 && !rows[row]!.partial);
}
