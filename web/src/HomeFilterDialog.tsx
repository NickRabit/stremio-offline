import { useRef, useState } from "react";
import { X } from "lucide-react";
import type { HomeFilterRow, HomeLayoutResponse } from "../../server/src/home";
import { useDialogFocus } from "./dialog-focus";
import { useDialogViewport } from "./dialog-viewport";
import {
  homeFilterDraft,
  homeFilterGenreOptions,
  homeFilterLibraries,
  homeFilterPayload,
  homeFilterProblem,
  homeFilterWithType,
} from "./home-filter";
import { t, useI18n } from "./i18n";

export function HomeFilterDialog(props: {
  filter?: HomeFilterRow;
  options: HomeLayoutResponse["filterOptions"];
  onClose(): void;
  onSave(filter: HomeFilterRow | Omit<HomeFilterRow, "id">): void;
}) {
  useI18n();
  const overlay = useRef<HTMLDivElement>(null);
  useDialogFocus(overlay, props.onClose);
  useDialogViewport(overlay);
  const [draft, setDraft] = useState(() => homeFilterDraft(props.filter));
  const libraries = homeFilterLibraries(props.options.libraries, draft.type);
  const offeredLibraryIds = new Set(libraries.map((library) => library.id));
  const hasUnavailableLibraries = draft.libraries.some((id) => !offeredLibraryIds.has(id));
  const genres = homeFilterGenreOptions(draft.type);
  const problem = homeFilterProblem(draft);
  const patch = (fields: Partial<typeof draft>) => setDraft((current) => ({ ...current, ...fields }));
  const toggle = (values: string[], value: string) =>
    values.includes(value) ? values.filter((held) => held !== value) : [...values, value];
  const save = () => {
    if (problem) return;
    props.onSave(homeFilterPayload(draft));
    props.onClose();
  };

  return <div ref={overlay} tabIndex={-1} className="identify-overlay" role="dialog" aria-modal="true"
    aria-label={t(props.filter ? "settings.homeFilterEditTitle" : "settings.homeFilterNew")}
    onClick={(event) => { if (event.target === event.currentTarget) props.onClose(); }}>
    <form className="panel identify-card dialog-split home-filter-card"
      onSubmit={(event) => { event.preventDefault(); save(); }}>
      <div className="identify-head">
        <h2>{t(props.filter ? "settings.homeFilterEditTitle" : "settings.homeFilterNew")}</h2>
        <button type="button" className="icon-button" aria-label={t("common.close")} title={t("common.close")} onClick={props.onClose}><X/></button>
      </div>
      <div className="dialog-body">
        <label className="user-edit-field"><span>{t("settings.homeFilterName")}</span>
          <input value={draft.name} maxLength={80} autoFocus required
            placeholder={t("settings.homeFilterNamePlaceholder")}
            onChange={(event) => patch({ name: event.target.value })}/>
        </label>

        <div className="user-edit-field">
          <span>{t("settings.homeFilterType")}</span>
          <div className="home-filter-segments" role="radiogroup" aria-label={t("settings.homeFilterType")}>
            {(["movie", "series"] as const).map((type) =>
              <button type="button" role="radio" aria-checked={draft.type === type} key={type}
                className={draft.type === type ? "selected" : undefined}
                onClick={() => setDraft((current) => homeFilterWithType(current, type, props.options.libraries))}>
                {t(type === "movie" ? "settings.homeFilterMovies" : "settings.homeFilterSeries")}
              </button>)}
          </div>
        </div>

        <div className="user-edit-field" role="group" aria-label={t("settings.homeFilterLibraries")}>
          <span>{t("settings.homeFilterLibraries")}</span>
          <div className="check-list">
            {libraries.map((library) => <label key={library.id}>
              <input type="checkbox" checked={draft.libraries.includes(library.id)}
                onChange={() => setDraft((current) => ({ ...current, libraries: toggle(current.libraries, library.id) }))}/>
              <span>{library.name}</span>
            </label>)}
          </div>
          {hasUnavailableLibraries && <button type="button"
            onClick={() => patch({ libraries: draft.libraries.filter((id) => offeredLibraryIds.has(id)) })}>
            {t("settings.homeFilterRemoveUnavailable")}
          </button>}
          {draft.libraries.length === 0 && <p className="identify-hint">{t("settings.homeFilterAllLibraries")}</p>}
        </div>

        <div className="user-edit-field" role="group" aria-label={t("settings.homeFilterGenres")}>
          <span>{t("settings.homeFilterGenres")}</span>
          <div className="home-filter-chips">
            <button type="button" aria-pressed={draft.genres.length === 0} disabled={!props.options.tmdb}
              onClick={() => patch({ genres: [] })}>{t("settings.homeFilterAnyGenre")}</button>
            {genres.map((genre) => <button type="button" key={genre.key} aria-pressed={draft.genres.includes(genre.key)}
              disabled={!props.options.tmdb}
              onClick={() => setDraft((current) => ({ ...current, genres: toggle(current.genres, genre.key) }))}>{genre.label}</button>)}
          </div>
          {!props.options.tmdb && <p className="identify-hint">{t("settings.homeFilterNeedsTmdb")}</p>}
        </div>

        <div className="user-edit-field">
          <span>{t("settings.homeFilterWatched")}</span>
          <div className="home-filter-segments" role="radiogroup" aria-label={t("settings.homeFilterWatched")}>
            {(["any", "unseen", "seen"] as const).map((watched) =>
              <button type="button" role="radio" aria-checked={draft.watched === watched} key={watched}
                className={draft.watched === watched ? "selected" : undefined}
                onClick={() => patch({ watched })}>
                {t(watched === "any" ? "settings.homeFilterWatchedAny" : watched === "unseen"
                  ? "settings.homeFilterUnseen" : "settings.homeFilterSeen")}
              </button>)}
          </div>
        </div>

        {draft.type === "movie" && <label className="user-edit-field"><span>{t("settings.homeFilterMaxMinutes")}</span>
          <input type="number" min={1} max={600} inputMode="numeric" value={draft.maxMinutes}
            disabled={!props.options.tmdb}
            onChange={(event) => patch({ maxMinutes: event.target.value })}/>
        </label>}

        <div className="user-edit-field" role="group" aria-label={t("settings.homeFilterYears")}>
          <span>{t("settings.homeFilterYears")}</span>
          <div className="home-filter-years">
            <label><small>{t("settings.homeFilterYearFrom")}</small>
              <input type="number" min={1870} max={2100} inputMode="numeric" aria-label={t("settings.homeFilterYearFrom")}
                value={draft.yearFrom} onChange={(event) => patch({ yearFrom: event.target.value })}/>
            </label>
            <label><small>{t("settings.homeFilterYearTo")}</small>
              <input type="number" min={1870} max={2100} inputMode="numeric" aria-label={t("settings.homeFilterYearTo")}
                value={draft.yearTo} onChange={(event) => patch({ yearTo: event.target.value })}/>
            </label>
          </div>
        </div>

        <div className="user-edit-field">
          <span>{t("settings.homeFilterSort")}</span>
          <div className="home-filter-segments" role="radiogroup" aria-label={t("settings.homeFilterSort")}>
            {(["added", "year", "random"] as const).map((sort) =>
              <button type="button" role="radio" aria-checked={draft.sort === sort} key={sort}
                className={draft.sort === sort ? "selected" : undefined}
                onClick={() => patch({ sort })}>
                {t(sort === "added" ? "settings.homeFilterSortAdded" : sort === "year"
                  ? "settings.homeFilterSortYear" : "settings.homeFilterSortRandom")}
              </button>)}
          </div>
        </div>
      </div>
      <footer className="dialog-foot">
        {problem && <p className="identify-hint rules-blocker" aria-live="polite">{t(problem)}</p>}
        <button type="button" onClick={props.onClose}>{t("common.cancel")}</button>
        <button type="submit" className="primary" disabled={problem !== null}>{t("common.save")}</button>
      </footer>
    </form>
  </div>;
}
