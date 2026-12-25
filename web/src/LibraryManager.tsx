import { useEffect, useState, useRef } from "react";
import { placesOutdated } from "./page-places";
import { useDialogFocus } from "./dialog-focus";
import { ArrowDown, ArrowUp, Check, ChevronRight, CornerLeftUp, FolderOpen, FolderPlus, HardDrive, Plus, RefreshCw, Search, SlidersHorizontal, Sparkles, Split, Trash2, X } from "lucide-react";
import { api, describeError } from "./api";
import { desktopBridge } from "./desktop-bridge";
import { askConfirm } from "./confirm-dialog";
import { t, useI18n } from "./i18n";
import { LibrarySplitDialog } from "./LibrarySplitDialog";
import { canSplitLibrary, offerCandidates, readDismissedIds, writeDismissedIds } from "./library-split";
import { bytes, SettingControl, SettingsLoad, SettingsSectionHead } from "./settings-ui";
import type { GrantBrowse, LibraryEstimate, LibraryGrant, LibraryType, LibraryView, SplitPlan } from "./types";

export const libraryTypeLabel = (type: LibraryType) =>
  t(type === "movie" ? "library.libraryTypeMovie" : type === "series" ? "library.libraryTypeSeries" : "library.libraryTypeMixed");

const TYPES: LibraryType[] = ["movie", "series", "mixed"];

/** Settings panel and, through the wrapper below, the dialog the library tools menu opens.
 *  Restricted mode keeps the list readable and drops every control: the writes are denied
 *  at the API, and a button that only ever answers 403 should not be on screen. */
export function LibraryManager({ restricted = false, onChanged, onError, onNotify }:
  { restricted?: boolean; onChanged?: () => void; onError: (error: unknown) => void; onNotify: (message: string) => void }) {
  useI18n();
  const [libraries, setLibraries] = useState<LibraryView[]>([]);
  const [read, setRead] = useState<"pending" | "ready" | "failed">("pending");
  const [picker, setPicker] = useState<{ reroot?: LibraryView } | null>(null);
  const [editing, setEditing] = useState<LibraryView | null>(null);
  const [splitting, setSplitting] = useState<LibraryView | null>(null);
  const [dismissed, setDismissed] = useState<string[]>(readDismissedIds);
  const [offer, setOffer] = useState<{ library: LibraryView; plan: SplitPlan } | null>(null);
  const [busy, setBusy] = useState(false);

  // Only the last read decides what the list is said to be.
  const reads = useRef(0);
  const load = async () => {
    const mine = ++reads.current;
    setRead((state) => state === "ready" ? state : "pending");
    try {
      const rows = await api.libraries();
      if (mine === reads.current) { setLibraries(rows); setRead("ready"); }
      return rows;
    } catch (error) {
      if (mine === reads.current) setRead("failed");
      throw error;
    }
  };
  // A read that fails once its section is gone has nobody left to tell.
  const shown = useRef(false);
  const readAll = () => void load().catch((error) => { if (shown.current) onError(error); });
  useEffect(() => { shown.current = true; readAll(); return () => { shown.current = false; }; }, []);
  useEffect(() => {
    if (restricted) { setOffer(null); return; }
    const candidates = offerCandidates(libraries).filter((library) => !dismissed.includes(library.id));
    let stale = false;
    void (async () => {
      // One after another, stopping at the first that holds both kinds: plans are not free to
      // compute, and usually the first candidate is the answer.
      for (const candidate of candidates) {
        const plan = await api.librarySplitPlan(candidate.id).catch(() => null);
        if (stale) return;
        if (plan && plan.counts?.movies > 0 && plan.counts.series > 0) { setOffer({ library: candidate, plan }); return; }
      }
      if (!stale) setOffer(null);
    })();
    return () => { stale = true; };
  }, [libraries, dismissed, restricted]);
  const dismissOffer = (id: string) => {
    setDismissed((current) => {
      const next = current.includes(id) ? current : [...current, id];
      writeDismissedIds(next);
      return next;
    });
  };

  /** After a change that is already stored: a list that cannot be read is told as just that, or the
   *  change would be reported as refused and asked for again. */
  const reread = async () => {
    await load().catch(onError);
    onChanged?.();
  };
  const patch = async (library: LibraryView, body: Parameters<typeof api.updateLibrary>[1], done = t("library.updated")) => {
    setBusy(true);
    try { await api.updateLibrary(library.id, body); onNotify(done); await reread(); return true; }
    catch (error) { onError(error); return false; }
    finally { setBusy(false); }
  };
  const scan = async (library: LibraryView) => {
    try { await api.startLibraryScan({ libraryId: library.id }); onNotify(t("library.scanStarted")); }
    catch (error) { onError(error); }
  };
  /** The list is shown in `order`, which nothing set until now. Moving a row rewrites the
   *  whole sequence: existing records can share an order or leave gaps, and swapping two
   *  numbers in that state does not always move anything. */
  const reorder = async (index: number, delta: number) => {
    const next = [...libraries];
    const other = next[index + delta];
    const moved = next[index];
    if (!other || !moved) return;
    next[index + delta] = moved;
    next[index] = other;
    setBusy(true);
    try {
      for (const [position, library] of next.entries()) {
        if (library.order !== position) await api.updateLibrary(library.id, { order: position });
      }
      await reread();
    } catch (error) { onError(error); }
    finally { setBusy(false); }
  };
  const remove = async (library: LibraryView, forget: boolean) => {
    if (!await askConfirm(t(forget ? "library.removeForgetConfirm" : "library.removeConfirm", { name: library.name }), t("common.remove"))) return false;
    setBusy(true);
    try { await api.deleteLibrary(library.id, forget); setLibraries((rows) => rows.filter((row) => row.id !== library.id)); placesOutdated(); onNotify(t("library.removed")); await reread(); return true; }
    catch (error) { onError(error); return false; }
    finally { setBusy(false); }
  };

  return <div className="library-manager">
    {restricted
      ? <p className="identify-hint">{t("library.restrictedHint")}</p>
      : <div className="library-manager-actions">
        <button className="primary" onClick={() => setPicker({})}><Plus/> {t("library.addLibrary")}</button>
        <button onClick={() => readAll()} disabled={busy}><RefreshCw/> {t("common.refresh")}</button>
      </div>}
    {offer && <aside className="library-split-offer">
      <h3>{t("split.offerTitle")}</h3>
      <p>{t("split.offerText", {
        name: offer.library.name,
        movies: t("split.movieCount", { count: offer.plan.counts.movies }),
        series: t("split.seriesCount", { count: offer.plan.counts.series }),
      })}</p>
      <div className="library-split-offer-actions">
        <button type="button" className="primary" onClick={() => setSplitting(offer.library)}>{t("split.action")}</button>
        <button type="button" onClick={() => dismissOffer(offer.library.id)}>{t("split.dismiss")}</button>
      </div>
    </aside>}
    {libraries.length > 0 && read === "failed" && <SettingsLoad failed onRetry={readAll}/>}
    {libraries.map((library, index) => <article className={`library-admin-row${library.unreachable ? " unreachable" : ""}`} key={library.id}>
      <div className="library-admin-head">
        <div className="library-admin-title">
          <strong>{library.name}</strong>
          <small className="library-admin-root" title={library.root}>{library.root}</small>
        </div>
        <span className="library-admin-flags">
          <i className="library-badge">{libraryTypeLabel(library.type)}</i>
          {library.defaultMovie && <i className="library-badge">{t("library.defaultMovie")}</i>}
          {library.defaultSeries && <i className="library-badge">{t("library.defaultSeries")}</i>}
          {!library.enabled && <i className="library-badge off">{t("library.disabled")}</i>}
          {library.unreachable && <i className="library-badge warn">{t("library.unreachable")}</i>}
          {library.readOnly && <i className="library-badge warn">{t("library.readOnly")}</i>}
        </span>
        {!restricted && libraries.length > 1 && <span className="library-admin-order">
          <button type="button" className="icon-button" disabled={busy || index === 0}
            aria-label={t("library.orderUp", { name: library.name })} title={t("library.orderUp", { name: library.name })}
            onClick={() => void reorder(index, -1)}><ArrowUp/></button>
          <button type="button" className="icon-button" disabled={busy || index === libraries.length - 1}
            aria-label={t("library.orderDown", { name: library.name })} title={t("library.orderDown", { name: library.name })}
            onClick={() => void reorder(index, 1)}><ArrowDown/></button>
        </span>}
      </div>
      <small className="library-admin-counts">{t("library.libraryCounts", { titles: t("library.titleCount", { count: library.titles }), files: t("library.fileCount", { count: library.files }), size: bytes(library.bytes) })}</small>
      {!restricted && <footer className="library-admin-footer">
        {canSplitLibrary(library)
          ? <div className="library-admin-buttons">
            <button onClick={() => setEditing(library)} disabled={busy}><SlidersHorizontal/> {t("library.editLibrary")}</button>
            <button onClick={() => setSplitting(library)} disabled={busy}><Split/> {t("split.action")}</button>
          </div>
          : <button onClick={() => setEditing(library)} disabled={busy}><SlidersHorizontal/> {t("library.editLibrary")}</button>}
      </footer>}
    </article>)}
    {!libraries.length && (read === "ready"
      ? <p className="identify-hint">{t("library.emptyText")}</p>
      : <SettingsLoad failed={read === "failed"} onRetry={readAll}/>)}
    {editing && <LibraryEditDialog key={`${editing.id}:${editing.root}`} library={editing} libraryCount={libraries.length} onClose={() => setEditing(null)}
      onSave={async (body) => { if (await patch(editing, body)) setEditing(null); }}
      onScan={() => scan(editing)} onReroot={() => setPicker({ reroot: editing })}
      onRemove={async (forget) => { if (await remove(editing, forget)) setEditing(null); }}/>
    }
    {picker && <RootPicker reroot={picker.reroot} onClose={() => setPicker(null)} onError={onError} onLibrariesChanged={onChanged}
      onDone={async (message) => { setPicker(null); onNotify(message); const rows = await load().catch((error): LibraryView[] => { onError(error); return []; }); const updated = rows.find((row) => row.id === picker.reroot?.id); if (updated) setEditing(updated); onChanged?.(); }}/>
    }
    {splitting && <LibrarySplitDialog library={splitting} onError={onError} onClose={() => setSplitting(null)}
      onApplied={() => { readAll(); onChanged?.(); }}/>}
  </div>;
}

/** The same panel behind an overlay, for the library tools menu. */
export function LibraryManagerDialog({ onClose, ...rest }: Parameters<typeof LibraryManager>[0] & { onClose: () => void }) {
  const dialog = useRef<HTMLDivElement>(null);
  useDialogFocus(dialog, onClose);
  useI18n();
  return <div ref={dialog} tabIndex={-1} className="identify-overlay" role="dialog" aria-modal="true" aria-label={t("library.libraries")}
    onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <div className="panel identify-card dialog-split library-manager-card">
      <div className="identify-head">
        <h2>{t("library.libraries")}</h2>
        <button type="button" className="icon-button" aria-label={t("common.close")} onClick={onClose}><X/></button>
      </div>
      <div className="dialog-body">
        <LibraryManager {...rest} />
      </div>
    </div>
  </div>;
}

type LibrarySettingsPatch = Parameters<typeof api.updateLibrary>[1];

function LibraryEditDialog({ library, libraryCount, onClose, onSave, onScan, onReroot, onRemove }:
  { library: LibraryView; libraryCount: number; onClose: () => void; onSave: (patch: LibrarySettingsPatch) => Promise<void>; onScan: () => Promise<void>; onReroot: () => void; onRemove: (forget: boolean) => Promise<void> }) {
  const dialog = useRef<HTMLDivElement>(null);
  useDialogFocus(dialog);
  useI18n();
  const [draft, setDraft] = useState(() => ({
    name: library.name, type: library.type, enabled: library.enabled, writeArtwork: library.writeArtwork,
    autoScanMetadata: library.autoScanMetadata !== false, readNfo: library.readNfo === true, writeNfo: library.writeNfo === true,
    mosaic: library.mosaic !== false, showInContinueWatching: library.showInContinueWatching !== false,
    showOnHome: library.showOnHome !== false,
    showInFavorites: library.showInFavorites !== false,
    showInSearch: library.showInSearch !== false,
    defaultMovie: library.defaultMovie, defaultSeries: library.defaultSeries,
  }));
  const [busy, setBusy] = useState(false);
  const serves = (kind: "movie" | "series") => draft.type === kind || draft.type === "mixed";
  const dirty = draft.name.trim() !== library.name || draft.type !== library.type || draft.enabled !== library.enabled
    || draft.writeArtwork !== library.writeArtwork || draft.mosaic !== (library.mosaic !== false)
    || draft.autoScanMetadata !== (library.autoScanMetadata !== false) || draft.readNfo !== (library.readNfo === true)
    || draft.writeNfo !== (library.writeNfo === true)
    || draft.showInContinueWatching !== (library.showInContinueWatching !== false)
    || draft.showOnHome !== (library.showOnHome !== false)
    || draft.showInFavorites !== (library.showInFavorites !== false)
    || draft.showInSearch !== (library.showInSearch !== false)
    || draft.defaultMovie !== library.defaultMovie || draft.defaultSeries !== library.defaultSeries;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape" && !busy) onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onClose]);
  const update = (patch: Partial<typeof draft>) => setDraft((current) => ({ ...current, ...patch }));
  const setType = (type: LibraryType) => update({ type, ...(type === "movie" ? { defaultSeries: false } : type === "series" ? { defaultMovie: false } : {}) });
  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    try { await action(); }
    finally { setBusy(false); }
  };
  const save = async () => {
    const name = draft.name.trim();
    if (!name || !dirty) return;
    const patch: LibrarySettingsPatch = {};
    if (name !== library.name) patch.name = name;
    if (draft.type !== library.type) patch.type = draft.type;
    if (draft.enabled !== library.enabled) patch.enabled = draft.enabled;
    if (draft.writeArtwork !== library.writeArtwork) patch.writeArtwork = draft.writeArtwork;
    if (draft.autoScanMetadata !== (library.autoScanMetadata !== false)) patch.autoScanMetadata = draft.autoScanMetadata;
    if (draft.readNfo !== (library.readNfo === true)) patch.readNfo = draft.readNfo;
    if (draft.writeNfo !== (library.writeNfo === true)) patch.writeNfo = draft.writeNfo;
    if (draft.mosaic !== (library.mosaic !== false)) patch.mosaic = draft.mosaic;
    if (draft.showInContinueWatching !== (library.showInContinueWatching !== false)) patch.showInContinueWatching = draft.showInContinueWatching;
    if (draft.showOnHome !== (library.showOnHome !== false)) patch.showOnHome = draft.showOnHome;
    if (draft.showInFavorites !== (library.showInFavorites !== false)) patch.showInFavorites = draft.showInFavorites;
    if (draft.showInSearch !== (library.showInSearch !== false)) patch.showInSearch = draft.showInSearch;
    if (draft.defaultMovie !== library.defaultMovie) patch.defaultMovie = draft.defaultMovie;
    if (draft.defaultSeries !== library.defaultSeries) patch.defaultSeries = draft.defaultSeries;
    await run(() => onSave(patch));
  };
  const toggle = (key: "enabled" | "writeArtwork" | "autoScanMetadata" | "readNfo" | "writeNfo" | "mosaic" | "showInContinueWatching" | "showOnHome" | "showInFavorites" | "showInSearch" | "defaultMovie" | "defaultSeries", label: string, disabled = false, title?: string) =>
    <label className="library-check" title={title}>
      <span className="switch"><input type="checkbox" checked={draft[key]} disabled={busy || disabled}
        onChange={(event) => update({ [key]: event.target.checked } as Partial<typeof draft>)}/><span/></span>
      <span>{label}</span>
    </label>;

  return <div ref={dialog} tabIndex={-1} className="identify-overlay" role="dialog" aria-modal="true" aria-label={t("library.editLibrary")}
    onClick={(event) => { if (event.target === event.currentTarget && !busy) onClose(); }}>
    <form className="panel identify-card dialog-split library-edit-card" onSubmit={(event) => { event.preventDefault(); void save(); }}>
      <div className="identify-head">
        <h2>{t("library.editLibrary")}</h2>
        <button type="button" className="icon-button" aria-label={t("common.close")} disabled={busy} onClick={onClose}><X/></button>
      </div>
      <div className="dialog-body library-edit-body">
        <section className="library-edit-section">
          <div className="library-picker-section-head"><h3>{t("library.detailsHeading")}</h3></div>
          <div className="library-picker-fields">
            <label><span>{t("library.libraryName")}</span><input value={draft.name} autoComplete="off" aria-label={t("library.libraryName")} onChange={(event) => update({ name: event.target.value })}/></label>
            <label><span>{t("library.libraryType")}</span><select value={draft.type} aria-label={t("library.libraryType")} disabled={busy} onChange={(event) => setType(event.target.value as LibraryType)}>{TYPES.map((type) => <option key={type} value={type}>{libraryTypeLabel(type)}</option>)}</select></label>
          </div>
          <div className="library-edit-folder"><span>{t("library.folderHeading")}</span><strong title={library.root}>{library.root}</strong><button type="button" disabled={busy} onClick={onReroot}><FolderOpen/> {t("library.reroot")}</button></div>
          {library.rerootStranded && <p className="library-edit-warning" role="alert">{t("library.rerootStranded", { to: library.rerootStranded })}</p>}
        </section>
        <section className="library-edit-section">
          <div className="library-picker-section-head"><h3>{t("library.availabilityHeading")}</h3></div>
          <div className="library-edit-controls">
            {toggle("enabled", t("library.enabled"))}
            <div className="library-edit-defaults"><strong>{t("library.defaultDestinations")}</strong>
              {toggle("defaultMovie", t("library.defaultMovie"), !serves("movie") || (library.readOnly && !library.defaultMovie), !serves("movie") ? t("library.defaultTypeHint") : undefined)}
              {toggle("defaultSeries", t("library.defaultSeries"), !serves("series") || (library.readOnly && !library.defaultSeries), !serves("series") ? t("library.defaultTypeHint") : undefined)}
              {library.readOnly && <p className="identify-hint">{t("library.defaultReadOnlyHint")}</p>}
            </div>
          </div>
        </section>
        <section className="library-edit-section">
          <div className="library-picker-section-head"><h3>{t("library.presentationHeading")}</h3></div>
          <div className="library-edit-controls">
            {toggle("writeArtwork", t("library.writeArtwork"), library.readOnly)}
            {toggle("mosaic", t("library.mosaic"))}
            {toggle("showInContinueWatching", t("library.showInContinueWatching"))}
            {toggle("showOnHome", t("library.showOnHome"))}
            {toggle("showInFavorites", t("library.showInFavorites"))}
            <p className="identify-hint">{t("library.showInFavoritesHint")}</p>
            {toggle("showInSearch", t("library.showInSearch"))}
            <p className="identify-hint">{t("library.showInSearchHint")}</p>
          </div>
        </section>
        <section className="library-edit-section">
          <div className="library-picker-section-head"><h3>{t("library.actionsHeading")}</h3></div>
          <div className="library-edit-controls">
            {toggle("autoScanMetadata", t("library.autoScanMetadata"))}
            <p className="identify-hint">{t("library.autoScanMetadataHint")}</p>
            {toggle("readNfo", t("library.readNfo"))}
            <p className="identify-hint">{t("library.readNfoHint")}</p>
            {toggle("writeNfo", t("library.writeNfo"), library.readOnly)}
            <p className="identify-hint">{t("library.writeNfoHint")}</p>
          </div>
          <button type="button" className="library-admin-scan" disabled={busy || draft.readNfo !== (library.readNfo === true)} onClick={() => void run(onScan)}><Sparkles/> {t("library.scanThis")}</button>
          <details className="library-admin-danger">
            <summary><Trash2/> {t("library.removeOptions")}</summary>
            <div>{libraryCount > 1
              ? <><button type="button" className="danger" disabled={busy} onClick={() => void run(() => onRemove(false))}><Trash2/> {t("library.removeLibrary")}</button>
                <button type="button" className="danger" disabled={busy} onClick={() => void run(() => onRemove(true))}><Trash2/> {t("library.removeForget")}</button></>
              : <p className="identify-hint">{t("library.removeLastHint")}</p>}</div>
          </details>
        </section>
      </div>
      <footer className="dialog-foot library-edit-footer"><button type="button" disabled={busy} onClick={onClose}>{t("common.cancel")}</button><button className="primary" disabled={busy || !dirty || !draft.name.trim()}>{t("library.saveChanges")}</button></footer>
    </form>
  </div>;
}

/** Picks a root out of the granted folders, or grants a new one by hand: a server has no
 *  native dialog, so the path has to be typeable, and the estimate is what tells the user
 *  what the scan behind the confirmation will cost. */
function RootPicker({ reroot, onClose, onDone, onError, onLibrariesChanged }:
  { reroot?: LibraryView; onClose: () => void; onDone: (message: string) => void; onError: (error: unknown) => void; onLibrariesChanged?: () => void }) {
  const dialog = useRef<HTMLDivElement>(null);
  // What the save answers has to be read here, so the dialog stays until it does.
  const applying = useRef(false);
  const close = () => { if (!applying.current) onClose(); };
  useDialogFocus(dialog, close);
  useI18n();
  const [browse, setBrowse] = useState<GrantBrowse | null>(null);
  const [grants, setGrants] = useState<LibraryGrant[]>([]);
  const [selected, setSelected] = useState(reroot?.root ?? "");
  const [name, setName] = useState(reroot?.name ?? "");
  const [type, setType] = useState<LibraryType>(reroot?.type ?? "mixed");
  const [manual, setManual] = useState("");
  const [manualActive, setManualActive] = useState(false);
  const [newFolder, setNewFolder] = useState("");
  const [newFolderActive, setNewFolderActive] = useState(false);
  const [folderFilter, setFolderFilter] = useState("");
  const [folderFilterActive, setFolderFilterActive] = useState(false);
  // The selection can name a folder that is not on disk yet: the request that applies it
  // makes it, inside the grant the browsed folder sits in.
  const [pendingCreate, setPendingCreate] = useState(false);
  const [estimate, setEstimate] = useState<LibraryEstimate | null>(null);
  const [scanNow, setScanNow] = useState(true);
  const [autoScanMetadata, setAutoScanMetadata] = useState(true);
  const [readNfo, setReadNfo] = useState(false);
  // Pointing at a folder and moving the tree into it are two different intentions with the
  // same destination, so they are one choice rather than two buttons that look alike.
  const [carryContent, setCarryContent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const load = async (target = "") => {
    setBusy(true);
    try { setBrowse(await api.browseGrants(target)); setGrants(await api.libraryGrants()); setFolderFilter(""); setError(""); }
    catch (value) { setError(describeError(value)); }
    finally { setBusy(false); }
  };
  useEffect(() => { void load(); }, []);
  useEffect(() => {
    setEstimate(null);
    if (!selected || pendingCreate) return;
    let stale = false;
    void api.previewLibrary({ root: selected, type })
      .then((value) => { if (!stale) setEstimate(value); })
      .catch(() => undefined);
    return () => { stale = true; };
  }, [selected, type, pendingCreate]);

  const select = (target: string) => { setPendingCreate(false); setSelected(target); };
  /** The folder is named here and created by the request that adds the library, so a
   *  cancelled flow leaves nothing behind on disk. */
  const createFolder = () => {
    const name = newFolder.trim();
    if (!name || !browse?.path) return;
    // Both separators, the characters a name may not carry anywhere, and the two dot names:
    // the server would turn them into something else rather than refuse them.
    if (name === "." || name === ".." || /[/\\:*?"<>|]/.test(name)) { setError(t("library.newFolderInvalid")); return; }
    setError("");
    setNewFolder("");
    setName((current) => current || name);
    setPendingCreate(true);
    setSelected(`${browse.path.replace(/\/+$/, "")}/${name}`);
  };

  const grantAndSelect = async (wanted: string) => {
    setBusy(true);
    try {
      await api.grantLibraryRoot(wanted);
      setManual("");
      select(wanted);
      await load(wanted);
    } catch (value) { setError(describeError(value)); }
    finally { setBusy(false); }
  };
  const grant = async () => {
    const wanted = manual.trim();
    if (wanted) await grantAndSelect(wanted);
  };
  const desktop = desktopBridge();
  /** The desktop app's own backend: the system dialog reaches any folder the person can open, and
   *  choosing one is the same grant as typing its path. */
  const pickOnComputer = async () => {
    if (!desktop) return;
    let chosen: string | null;
    try { chosen = await desktop.pickFolder(); }
    catch (value) { setError(describeError(value)); return; }
    if (chosen) await grantAndSelect(chosen);
  };

  const apply = async () => {
    if (!selected) return;
    applying.current = true;
    setBusy(true);
    setError("");
    try {
      if (reroot && carryContent) {
        // The library follows its content, so there is nothing to scan yet and nothing to
        // report beyond the job having started.
        await api.rerootLibrary(reroot.id, { root: selected, ...(pendingCreate ? { create: true } : {}) });
        onDone(t("library.rerootMoveStarted"));
        return;
      }
      const library = reroot
        ? await api.updateLibrary(reroot.id, { root: selected, ...(pendingCreate ? { create: true } : {}) })
        : await api.createLibrary({ name: name.trim(), type, root: selected, autoScanMetadata, ...(readNfo ? { readNfo } : {}), ...(pendingCreate ? { create: true } : {}) });
      // The library is there by now: a scan that could not start is no reason to make it again.
      const refused = scanNow ? await api.startLibraryScan({ libraryId: library.id }).then(() => null, (error: unknown) => ({ error })) : null;
      onDone(t(reroot ? "library.rerooted" : "library.created"));
      if (refused) onError(refused.error);
    } catch (value) { applying.current = false; setError(describeError(value)); setBusy(false); }
  };

  // The grant the browsed folder sits in, longest match: revoking it is the only way back
  // from a folder that was granted by mistake, and an operator grant is rebuilt on boot.
  const currentGrant = browse?.path
    ? grants.filter((grant) => browse.path === grant.path || browse.path.startsWith(grant.path.endsWith("/") ? grant.path : `${grant.path}/`))
      .sort((a, b) => b.path.length - a.path.length)[0]
    : undefined;
  const revoke = async (grant: LibraryGrant) => {
    if (!await askConfirm(t("library.revokeGrantConfirm", { path: grant.path }), t("common.remove"))) return;
    setBusy(true);
    try { await api.revokeLibraryGrant(grant.path); select(""); await load(""); onLibrariesChanged?.(); }
    catch (value) { setError(describeError(value)); }
    finally { setBusy(false); }
  };
  // Why the confirm is dead, in the user's words. It used to be `disabled` and nothing else,
  // and at phone height the field it was waiting on is scrolled out of sight.
  const blocked = !selected ? t("library.pickerNeedsFolder")
    : !reroot && !name.trim() ? t("library.pickerNeedsName")
    // The re-root dialog opens with the library's current folder already selected, so
    // "move the content here" was live in the state it opens in and the server refused it
    // every time.
    : reroot && carryContent && selected === reroot.root ? t("library.pickerSameFolder")
    : "";
  const crumbs = browse && browse.path ? browse.path.split("/") : [];
  const visibleEntries = browse?.entries.filter((entry) => entry.name.toLocaleLowerCase().includes(folderFilter.trim().toLocaleLowerCase())) ?? [];
  return <div ref={dialog} tabIndex={-1} className="identify-overlay" role="dialog" aria-modal="true" aria-label={t("library.chooseFolder")}
    onClick={(event) => { if (event.target === event.currentTarget) close(); }}>
    <div className="panel identify-card dialog-split library-picker-card">
      <div className="identify-head">
        <h2>{reroot ? t("library.reroot") : t("library.addLibrary")}</h2>
        <button type="button" className="icon-button" aria-label={t("common.close")} onClick={close}><X/></button>
      </div>
      <div className="dialog-body">
      {!reroot && <section className="library-picker-section library-picker-details">
        <div className="library-picker-section-head">
          <h3>{t("library.detailsHeading")}</h3>
          <p>{t("library.detailsHint")}</p>
        </div>
        <div className="library-picker-fields">
        <label><span>{t("library.libraryName")}</span>
          <input value={name} autoComplete="off" aria-label={t("library.libraryName")} placeholder={t("library.libraryNameHint")} onChange={(event) => setName(event.target.value)}/></label>
        <label><span>{t("library.libraryType")}</span>
          <select aria-label={t("library.libraryType")} value={type} onChange={(event) => setType(event.target.value as LibraryType)}>
            {TYPES.map((value) => <option key={value} value={value}>{libraryTypeLabel(value)}</option>)}
          </select></label>
        </div>
      </section>}
      <section className="library-picker-section">
        <div className="library-picker-section-head">
          <h3>{t("library.folderHeading")}</h3>
          <p>{t("library.folderHint")}</p>
        </div>
        <nav className="move-crumbs" aria-label={t("library.chooseFolder")}>
          <button type="button" onClick={() => void load("")}><HardDrive/> {t("library.rootFolder")}</button>
          {crumbs.map((part, index) => <span key={part + index}>
            <ChevronRight aria-hidden="true"/>
            <button type="button" onClick={() => void load(crumbs.slice(0, index + 1).join("/"))}>{part}</button>
          </span>)}
        </nav>
        <label className="library-folder-filter">
          <Search aria-hidden="true"/>
          <input type="search" name="library-folder-filter" value={folderFilter} readOnly={!folderFilterActive} autoComplete="off"
            data-1p-ignore="true" data-lpignore="true" spellCheck={false} onFocus={() => { setFolderFilterActive(true); setFolderFilter(""); }}
            aria-label={t("library.filterFolders")} placeholder={t("library.filterFoldersHint")}
            onChange={(event) => setFolderFilter(event.target.value)}/>
        </label>
        <div className="move-list">
          {browse?.path && <button type="button" className="move-up" onClick={() => void load(browse.parent ?? "")}><CornerLeftUp/> {t("library.moveUp")}</button>}
          {visibleEntries.map((entry) => <div className={`move-row${selected === entry.path ? " picked" : ""}`} key={entry.path}>
            <button type="button" onClick={() => void load(entry.path)}>
              <FolderOpen/> <span>{entry.name}{entry.libraryRoot && <i className="library-badge">{t("library.rootFolder")}</i>}</span>
              <ChevronRight/>
            </button>
            <button type="button" className="move-row-pick" aria-label={t("library.selectFolder", { name: entry.name })}
              title={t("library.selectFolder", { name: entry.name })} onClick={() => select(entry.path)}><Check/></button>
          </div>)}
          {!busy && browse && !browse.entries.length && <p className="identify-hint">{t("library.pickerEmpty")}</p>}
          {!busy && browse && !!browse.entries.length && !visibleEntries.length && <p className="identify-hint">{t("library.noFilteredFolders")}</p>}
        </div>
        {browse?.path
          ? <button type="button" className="library-picker-use" onClick={() => select(browse.path)}>
            <FolderOpen/> {t("library.useThisFolder")}
          </button>
          : <p className="identify-hint">{t("library.pickerGrantHint")}</p>}
        {browse?.path && <div className="library-picker-manual library-picker-create">
          <input value={newFolder} readOnly={!newFolderActive} autoComplete="off" data-1p-ignore="true" data-lpignore="true"
            onFocus={() => { setNewFolderActive(true); setNewFolder(""); }} aria-label={t("library.newFolder")} placeholder={t("library.newFolderHint")}
            onChange={(event) => setNewFolder(event.target.value)}/>
          <button type="button" onClick={createFolder} disabled={busy || !newFolder.trim()}><FolderPlus/> {t("library.newFolder")}</button>
        </div>}
        {desktop && <button type="button" className="library-picker-use" onClick={() => void pickOnComputer()} disabled={busy}>
          <HardDrive/> {t("library.pickOnComputer")}
        </button>}
        <details className="library-picker-advanced">
          <summary>{t("library.folderNotListed")}</summary>
          <p>{t("library.grantExplanation")}</p>
          <div className="library-picker-manual">
            <input value={manual} readOnly={!manualActive} autoComplete="off" data-1p-ignore="true" data-lpignore="true"
              onFocus={() => { setManualActive(true); setManual(""); }} aria-label={t("library.grantFolder")} placeholder={t("library.grantHint")}
              onChange={(event) => setManual(event.target.value)}/>
            <button type="button" onClick={() => void grant()} disabled={busy || !manual.trim()}>{t("library.grantFolder")}</button>
          </div>
          {currentGrant?.source === "user" && <button type="button" className="danger" onClick={() => void revoke(currentGrant)} disabled={busy}>
            <Trash2/> {t("library.revokeGrant")}
          </button>}
        </details>
      </section>
      {/* Everything that appears, disappears or resizes lives in the body. In the footer it
          resized the footer, and the folder list above it moved under the cursor: picking a
          folder made the list 49px shorter, because the estimate and the scan switch arrived
          underneath it. At 667x375 it had eaten the dialog -- 313px of footer, 14px of body,
          and the confirm button off the bottom of the screen. */}
      <section className="library-picker-section library-picker-outcome">
        {reroot && <fieldset className="library-reroot-choice">
          <legend>{t("library.rerootWhat")}</legend>
          <label><input type="radio" name="reroot-mode" checked={!carryContent} onChange={() => setCarryContent(false)}/>
            <span><strong>{t("library.rerootPointOnly")}</strong>{t("library.rerootPointOnlyHint")}</span></label>
          <label><input type="radio" name="reroot-mode" checked={carryContent} onChange={() => setCarryContent(true)}/>
            <span><strong>{t("library.rerootMove")}</strong>{t("library.rerootMoveHint")}</span></label>
        </fieldset>}
        <div className={`library-picker-selection${selected ? " selected" : ""}`} aria-live="polite">
          <span>{t("library.selectedFolder")}</span>
          <strong title={selected}>{selected || t("library.pickerNothingSelected")}</strong>
          {pendingCreate && <p>{t(reroot ? "library.newFolderPendingReroot" : "library.newFolderPending")}</p>}
          {estimate && <p className="library-picker-estimate">
            {t("library.estimate", { titles: t("library.titleCount", { count: estimate.titles }), files: t("library.fileCount", { count: estimate.files }) })}
            {estimate.identified ? ` · ${t("library.estimateIdentified", { count: estimate.identified })}` : ""}
            {estimate.truncated ? ` · ${t("library.estimateTruncated")}` : ""}
          </p>}
          {selected && !reroot && <div className="library-auto-scan-setting">
            <label className="library-scan-now">
              <span className="switch"><input type="checkbox" checked={autoScanMetadata} onChange={(event) => setAutoScanMetadata(event.target.checked)}/><span/></span>
              <span>{t("library.autoScanMetadata")}</span>
            </label>
            <p>{t("library.autoScanMetadataHint")}</p>
          </div>}
          {selected && !reroot && <div className="library-auto-scan-setting">
            <label className="library-scan-now">
              <span className="switch"><input type="checkbox" checked={readNfo} onChange={(event) => setReadNfo(event.target.checked)}/><span/></span>
              <span>{t("library.readNfo")}</span>
            </label>
            <p>{t("library.readNfoHint")}</p>
          </div>}
          {selected && !(reroot && carryContent) && <label className="library-scan-now">
            <span className="switch"><input type="checkbox" checked={scanNow} onChange={(event) => setScanNow(event.target.checked)}/><span/></span>
            <span>{t("library.scanNow")}</span></label>}
        </div>
      </section>
      </div>
      <footer className="library-picker-footer dialog-foot">
        {error && <p className="login-error">{error}</p>}
        <div className="library-picker-actions">
          {/* One line, always present, never taller: what will be confirmed, or why it
              cannot be. The folder stays next to the button that acts on it -- that part of
              the old footer was right -- while everything that changes height moved into
              the body, which is what had made this footer 313px of a 375px dialog. And a
              primary that is dead for a reason scrolled out of sight was the picker's
              oldest complaint, so the same line carries the reason. */}
          <p className={`library-picker-status${blocked ? " blocked" : ""}`} title={blocked || selected} aria-live="polite">
            {busy ? t("common.loading") : blocked || selected}
          </p>
          <button type="button" onClick={onClose} disabled={busy}>{t("common.cancel")}</button>
          <button type="button" className="primary" disabled={busy || Boolean(blocked)} onClick={() => void apply()}>
            {reroot ? (carryContent ? t("library.rerootMoveConfirm") : t("library.rerootConfirm")) : t("library.addConfirm")}
          </button>
        </div>
      </footer>
    </div>
  </div>;
}
