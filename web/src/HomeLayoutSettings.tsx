import { useCallback, useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronUp, LayoutList, Pencil, Plus, RotateCcw, Trash2 } from "lucide-react";
import { api } from "./api";
import { HomeFilterDialog } from "./HomeFilterDialog";
import { normalizeSearchText, SettingsLoad, SettingsSectionHead } from "./settings-ui";
import { t, useI18n, type Key } from "./i18n";
import { homeFeedTitle } from "./home-state";
import type { HomeFilterRow, HomeLayout, HomeLayoutEntry, HomeLayoutResponse } from "../../server/src/home";
import { HOME_FILTER_LIMIT, HOME_SPOTLIGHT_LIMIT, homeFeedSelectionKey, parseHomeCatalogRowId } from "../../server/src/home";

/** A row's own feed key, so "Remove" can name it in `feeds`. */
const feedKeyOf = (id: string): string | undefined => {
  const parsed = parseHomeCatalogRowId(id);
  return parsed ? homeFeedSelectionKey(parsed.addonKey, parsed.type, parsed.id) : undefined;
};

const labelTextOf = (row: HomeLayoutEntry): string =>
  row.kind === "builtin" ? t(row.label as Key) : row.kind === "feed" ? homeFeedTitle(row.id, row.label) : row.label;

const labelOf = (row: HomeLayoutEntry) => row.kind === "filter" || row.kind === "list"
  ? <>{row.label}<span className="home-layout-badge">{t(row.kind === "filter" ? "settings.homeFilterKind" : "settings.homeListKind")}</span></>
  : labelTextOf(row);

/** How long a change waits before it is written, so flipping two switches is one save. */
export const HOME_LAYOUT_SAVE_MS = 300;

type HomeLayoutDraft = Omit<HomeLayout, "filters"> & {
  filters?: Array<HomeFilterRow | Omit<HomeFilterRow, "id">>;
};

const isSavedFilter = (filter: HomeFilterRow | Omit<HomeFilterRow, "id">): filter is HomeFilterRow =>
  typeof (filter as { id?: unknown }).id === "string";

/** The account's own Home arrangement: every row it may have, the ones it shows, the order
 *  they sit in, and the catalogue feeds it added for itself. Personal, so an ordinary account
 *  gets it too; the instance-level Show on Home switches stay the default every account starts
 *  from. Every change saves on its own, coalesced, and the page redraws from the answer. */
export function HomeLayoutSettings({ disabled = false, onError }: { disabled?: boolean; onError: (error: unknown) => void }) {
  useI18n();
  const [view, setView] = useState<HomeLayoutResponse | null>(null);
  const [draft, setDraft] = useState<HomeLayoutDraft | null>(null);
  const [failed, setFailed] = useState(false);
  const [dialog, setDialog] = useState<{ filter?: HomeFilterRow } | null>(null);
  const [addSearch, setAddSearch] = useState("");
  // Kept so the picker stays where it is after its last offer is added and the layout reloads.
  const [addOpen, setAddOpen] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const pending = useRef<HomeLayoutDraft | null>(null);
  const sequence = useRef(0);
  const stored = useRef<HomeLayout | null>(null);
  const report = useRef(onError);
  report.current = onError;

  const load = useCallback(async (token: number) => {
    setFailed(false);
    try {
      const next = await api.homeLayout();
      // A newer edit bumps the sequence, so an answer that lands after it must not overwrite the draft.
      if (token !== sequence.current) return;
      stored.current = next.layout;
      setView(next); setDraft(next.layout);
    }
    catch (error) { if (token !== sequence.current) return; setFailed(true); report.current(error); }
  }, []);

  useEffect(() => { void load(++sequence.current); return () => { sequence.current += 1; }; }, [load]);
  useEffect(() => () => {
    if (timer.current) { clearTimeout(timer.current); timer.current = undefined; }
    const next = pending.current;
    pending.current = null;
    // A change made just before leaving Settings is sent rather than dropped with the timer.
    if (next) void api.updateSettings({ homeLayout: next as HomeLayout }).catch((error) => report.current(error));
  }, []);

  /** The switches go back to what the server holds; the write may have reached it all the same. */
  const refused = (token: number, error: unknown) => {
    report.current(error);
    if (token !== sequence.current) return;
    if (stored.current) setDraft(stored.current);
    api.homeLayout().then((next) => {
      if (token !== sequence.current) return;
      stored.current = next.layout;
      setView(next); setDraft(next.layout);
    }, () => undefined);
  };

  /** Shows the change at once and writes it shortly after; the answer is read back so the
   *  arrangement, hidden rows and feeds stay the server's canonical answer. */
  const save = (next: HomeLayoutDraft) => {
    setDraft(next);
    // A retry now would read the arrangement from before this change; the save reads it back itself.
    setFailed(false);
    pending.current = next;
    if (timer.current) clearTimeout(timer.current);
    const token = ++sequence.current;
    timer.current = setTimeout(() => {
      timer.current = undefined;
      pending.current = null;
      api.updateSettings({ homeLayout: next as HomeLayout })
        .then(() => { if (token === sequence.current) return load(token); }, (error) => refused(token, error))
        .catch(() => undefined);
    }, HOME_LAYOUT_SAVE_MS);
  };

  const reset = () => {
    if (timer.current) { clearTimeout(timer.current); timer.current = undefined; }
    pending.current = null;
    const token = ++sequence.current;
    setDraft({ order: [], hidden: [], feeds: [] });
    setFailed(false);
    api.updateSettings({ homeLayout: null })
      .then(() => { if (token === sequence.current) return load(token); }, (error) => refused(token, error))
      .catch(() => undefined);
  };

  if (!view || !draft) return <section className="panel settings-section home-layout-section">
    <SettingsSectionHead icon={<LayoutList/>} title={t("settings.homeTitle")} text={t("settings.homeText")}/>
    <SettingsLoad failed={failed} onRetry={() => void load(++sequence.current)}/>
  </section>;

  const added = new Set(view.rows.filter((row) => row.added).map((row) => row.id));
  const byId = new Map(view.rows.map((row) => [row.id, row]));
  const orderIndex = (id: string) => { const index = draft.order.indexOf(id); return index < 0 ? Number.MAX_SAFE_INTEGER : index; };
  const arranged = [...added].map((id) => byId.get(id)!).sort((a, b) => orderIndex(a.id) - orderIndex(b.id));
  const offered = view.rows.filter((row) => row.kind === "feed" && !row.added);
  const addNeedle = normalizeSearchText(addSearch);
  const matchingOffered = offered.filter((row) => normalizeSearchText(labelTextOf(row)).includes(addNeedle));
  const personal = new Set(draft.feeds);
  const shownOf = (id: string) => !draft.hidden.includes(id);
  const spotlight = draft.spotlight ?? [];
  const spotlightOffered = arranged.filter((row) => row.id !== "confirm" && shownOf(row.id));
  const spotlightShown = spotlightOffered.filter((row) => spotlight.includes(row.id));
  const spotlightFull = spotlightShown.length >= HOME_SPOTLIGHT_LIMIT;

  const move = (id: string, direction: -1 | 1) => {
    const ids = arranged.map((row) => row.id);
    const index = ids.findIndex((held) => held === id);
    const next = index + direction;
    if (index < 0 || next < 0 || next >= ids.length) return;
    const [moved] = ids.splice(index, 1);
    ids.splice(next, 0, moved!);
    save({ ...draft, order: ids });
  };
  const toggle = (id: string) => save({ ...draft, hidden: shownOf(id) ? [...draft.hidden, id] : draft.hidden.filter((held) => held !== id) });
  const toggleSpotlight = (id: string) => {
    const checked = spotlight.includes(id);
    if (!checked && spotlightShown.length >= HOME_SPOTLIGHT_LIMIT) return;
    const next = checked
      ? spotlight.filter((held) => held !== id)
      : [...spotlightShown.map((row) => row.id), id, ...spotlight.filter((held) => held !== id && !spotlightShown.some((row) => row.id === held))];
    save({ ...draft, spotlight: next });
  };
  const add = (id: string) => { const key = feedKeyOf(id); if (key) save({ ...draft, feeds: [...draft.feeds, key] }); };
  const removeFeed = (id: string) => {
    const key = feedKeyOf(id);
    save({
      ...draft,
      feeds: draft.feeds.filter((held) => held !== key),
      order: draft.order.filter((held) => held !== id),
      hidden: draft.hidden.filter((held) => held !== id),
      ...(draft.spotlight ? { spotlight: draft.spotlight.filter((held) => held !== id) } : {}),
    });
  };
  const saveFilter = (filter: HomeFilterRow | Omit<HomeFilterRow, "id">) => {
    const filters = draft.filters ?? [];
    save({
      ...draft,
      filters: isSavedFilter(filter)
        ? filters.map((held) => isSavedFilter(held) && held.id === filter.id ? filter : held)
        : [...filters, filter],
    });
  };
  const removeFilter = (filter: HomeFilterRow) => {
    const id = `filter:${filter.id}`;
    save({
      ...draft,
      filters: (draft.filters ?? []).filter((held) => !isSavedFilter(held) || held.id !== filter.id),
      order: draft.order.filter((held) => held !== id),
      hidden: draft.hidden.filter((held) => held !== id),
      ...(draft.spotlight ? { spotlight: draft.spotlight.filter((held) => held !== id) } : {}),
    });
  };
  const filterCount = draft.filters?.length ?? 0;
  const filterLimitReached = filterCount >= HOME_FILTER_LIMIT;
  const savedFilters = (draft.filters ?? []).filter(isSavedFilter);

  return <section className="panel settings-section home-layout-section">
    <SettingsSectionHead icon={<LayoutList/>} title={t("settings.homeTitle")} text={t("settings.homeText")}/>
    {failed && <SettingsLoad failed onRetry={() => void load(++sequence.current)}/>}
    <ul className="home-layout-list">
      {arranged.map((row, index) => {
        // `confirm` is a count in Home's heading, never a shelf, so its position cannot move.
        const movable = row.id !== "confirm";
        return <li key={row.id} className={`home-layout-row${shownOf(row.id) ? "" : " hidden"}`}>
          <span className="home-layout-label">{labelOf(row)}</span>
          <span className="home-layout-controls">
          {movable && <button type="button" className="icon home-layout-up" disabled={disabled || index === 0}
            aria-label={t("settings.homeMoveUp", { row: labelTextOf(row) })} title={t("settings.homeMoveUp", { row: labelTextOf(row) })}
            onClick={() => move(row.id, -1)}><ChevronUp/></button>}
          {movable && <button type="button" className="icon home-layout-down" disabled={disabled || index === arranged.length - 1}
            aria-label={t("settings.homeMoveDown", { row: labelTextOf(row) })} title={t("settings.homeMoveDown", { row: labelTextOf(row) })}
            onClick={() => move(row.id, 1)}><ChevronDown/></button>}
          <label className="switch home-layout-switch"><input type="checkbox" role="switch" checked={shownOf(row.id)} disabled={disabled}
            aria-label={t("settings.homeShowRow", { row: labelTextOf(row) })} onChange={() => toggle(row.id)}/><span/></label>
          {row.kind === "filter" && <button type="button" className="icon home-layout-edit" disabled={disabled}
            aria-label={t("settings.homeFilterEdit")} title={t("settings.homeFilterEdit")}
            onClick={() => setDialog({ filter: savedFilters.find((held) => `filter:${held.id}` === row.id) })}><Pencil/></button>}
          {row.kind === "filter" && <button type="button" className="danger icon home-layout-remove" disabled={disabled}
            aria-label={t("settings.homeFilterDelete")} title={t("settings.homeFilterDelete")}
            onClick={() => { const filter = savedFilters.find((held) => `filter:${held.id}` === row.id); if (filter) removeFilter(filter); }}><Trash2/></button>}
          {row.kind === "feed" && personal.has(feedKeyOf(row.id) ?? "") && <button type="button" className="danger icon home-layout-remove"
            disabled={disabled} aria-label={t("settings.homeRemove", { row: labelTextOf(row) })} title={t("settings.homeRemove", { row: labelTextOf(row) })}
            onClick={() => removeFeed(row.id)}><Trash2/></button>}
          </span>
        </li>;
      })}
    </ul>
    <div className="home-layout-filter-add">
      <button type="button" disabled={disabled || filterLimitReached} onClick={() => setDialog({})}><Plus/> {t("settings.homeFilterAdd")}</button>
      {filterLimitReached && <small>{t("settings.homeFilterLimit")}</small>}
    </div>
    {(offered.length > 0 || addOpen) && <details className="home-layout-add" open={addOpen}
      onToggle={(event) => setAddOpen(event.currentTarget.open)}>
      <summary>{t("settings.homeAddCount", { count: offered.length })}</summary>
      <small>{t("settings.homeAddCatalogHint")}</small>
      <input type="search" value={addSearch} aria-label={t("settings.homeAddSearch")}
        placeholder={t("settings.homeAddSearch")} onChange={(event) => setAddSearch(event.target.value)}/>
      <ul>{matchingOffered.map((row) => <li key={row.id}><span>{labelOf(row)}</span>
        <button type="button" disabled={disabled} aria-label={t("settings.homeAddRow", { row: labelTextOf(row) })} onClick={() => add(row.id)}><Plus/> {t("settings.homeAdd")}</button>
      </li>)}</ul>
      {(addNeedle || offered.length === 0) && matchingOffered.length === 0 && <small>{t("settings.homeAddNone")}</small>}
    </details>}
    <div className="home-spotlight-settings">
      <h4>{t("settings.homeSpotlight")}</h4>
      <p>{t("settings.homeSpotlightHint")}</p>
      <ul>
        {spotlightOffered.map((row) => {
          const checked = spotlight.includes(row.id);
          return <li key={row.id}>
            <label>
              <input type="checkbox" checked={checked} disabled={disabled || (!checked && spotlightFull)}
                onChange={() => toggleSpotlight(row.id)}/>
              <span>{labelTextOf(row)}</span>
            </label>
          </li>;
        })}
      </ul>
      {spotlightFull && <small>{t("settings.homeSpotlightFull")}</small>}
    </div>
    <div className="setting-actions">
      <button type="button" disabled={disabled} onClick={reset}><RotateCcw/> {t("settings.homeReset")}</button>
    </div>
    {dialog && view.filterOptions && <HomeFilterDialog filter={dialog.filter} options={view.filterOptions}
      onClose={() => setDialog(null)} onSave={saveFilter}/>}
  </section>;
}
