import { useEffect, useRef, useState, type FormEvent } from "react";
import { createPortal } from "react-dom";
import { Search, X } from "lucide-react";
import { ApiError, api, describeError, unanswered } from "./api";
import { useDialogFocus } from "./dialog-focus";
import { useDialogViewport } from "./dialog-viewport";
import { t, useI18n } from "./i18n";
import type { RemoteItem, RemoteMatches, RemoteMatchResult } from "./types";

const saidKey = (error: unknown) => error instanceof ApiError ? error.messageKey : undefined;

/** Telling the media server itself which title a film or a series is. The server searches and
 *  the server changes it; what it found is good for one change. */
export function RemoteIdentifyDialog({ libraryId, item, onClose, onDone }: {
  libraryId: string;
  item: Pick<RemoteItem, "id" | "name" | "year">;
  onClose: () => void;
  onDone: (result: RemoteMatchResult) => void;
}) {
  useI18n();
  const overlay = useRef<HTMLDivElement | null>(null);
  const [title, setTitle] = useState(item.name);
  const [year, setYear] = useState(item.year === undefined ? "" : String(item.year));
  const [asked, setAsked] = useState<{ title: string; year?: number }>({ title: item.name, ...(item.year === undefined ? {} : { year: item.year }) });
  const [found, setFound] = useState<RemoteMatches | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const [searching, setSearching] = useState(true);
  const [failure, setFailure] = useState("");
  const [joins, setJoins] = useState(false);
  const [busy, setBusy] = useState(false);
  const [over, setOver] = useState(false);
  useDialogFocus(overlay);
  useDialogViewport(overlay);
  // Whatever became of the title, the listing behind is read again after a change nobody confirmed.
  const close = () => { if (busy) return; if (over) onDone({ outcome: "unknown" }); else onClose(); };
  const closeNow = useRef(close);
  closeNow.current = close;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") closeNow.current(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    setSearching(true);
    setFound(null);
    setPicked(null);
    setJoins(false);
    api.remoteMatches(libraryId, item.id, asked, controller.signal).then(
      (answer) => { if (!controller.signal.aborted) { setFound(answer); setSearching(false); } },
      (error: unknown) => { if (!controller.signal.aborted) { setFailure(describeError(error)); setSearching(false); } },
    );
    return () => controller.abort();
  }, [libraryId, item.id, asked]);

  const search = (event: FormEvent) => {
    event.preventDefault();
    if (busy || over || !title.trim()) return;
    // On a phone the keyboard covers the results the search is about to load.
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    const wanted = /^\d{4}$/.test(year.trim()) ? Number(year) : undefined;
    setFailure("");
    setAsked({ title: title.trim(), ...(wanted === undefined ? {} : { year: wanted }) });
  };
  const apply = async () => {
    if (!found || picked === null || busy) return;
    setBusy(true);
    setFailure("");
    try {
      const result = await api.matchRemoteItem(libraryId, item.id, { token: found.token, id: picked, ...(joins ? { join: true as const } : {}) });
      if (result.outcome === "changed" || result.outcome === "joined") { onDone(result); return; }
      if (result.outcome === "unknown") setOver(true);
      setFailure(t(result.outcome === "unknown" ? "remoteMatch.unknown" : "remoteMatch.kept"));
      if (result.outcome !== "unknown") setAsked((current) => ({ ...current }));
    } catch (error) {
      if (saidKey(error) === "err.remoteMatchJoins") setJoins(true);
      else if (unanswered(error)) { setOver(true); setFailure(t("remoteMatch.unknown")); }
      else {
        setFailure(describeError(error));
        if (saidKey(error) === "err.remoteMatchChanged") setAsked((current) => ({ ...current }));
      }
    } finally {
      setBusy(false);
    }
  };
  const pick = (id: string) => { setPicked(id); setJoins(false); };
  const chosen = found?.items.find((entry) => entry.id === picked);

  return createPortal(<div ref={overlay} tabIndex={-1} className="identify-overlay" role="dialog" aria-modal="true" aria-label={t("remoteMatch.title")}
    onClick={(event) => { if (event.target === event.currentTarget) close(); }}>
    <form className="panel identify-card dialog-split remote-identify-card" onSubmit={search}>
      <div className="identify-head">
        <h2>{t("remoteMatch.title")}</h2>
        <button type="button" className="icon-button" aria-label={t("common.close")} disabled={busy} onClick={close}><X/></button>
      </div>
      <div className="dialog-body" inert={busy}>
        <p className="remote-delete-name"><strong>{found?.name ?? item.name}</strong>{found && <small>{t("remoteDelete.from", { library: found.library, server: found.server })}</small>}</p>
        {!over && <>
          <label className="identify-field"><span>{t("library.identifyTitle")}</span><input value={title} autoComplete="off" onChange={(event) => setTitle(event.target.value)}/></label>
          <label className="identify-field"><span>{t("library.identifyYear")}</span><input value={year} inputMode="numeric" autoComplete="off" onChange={(event) => setYear(event.target.value)}/></label>
          <p className="identify-hint">{t("remoteMatch.hint")}</p>
          <button type="submit" disabled={searching || !title.trim()}><Search/> {t("library.identifySearch")}</button>
        </>}
        {failure && <p className="notice" role="alert">{failure}</p>}
        {searching && !over && <p className="identify-hint" role="status">{t("remoteMatch.searching")}</p>}
        {!over && found && !found.items.length && <p className="identify-hint" role="status">{t("remoteMatch.empty")}</p>}
        {!over && found && found.items.length > 0 && <div className="identify-results">
          {found.items.map((entry) => <button type="button" key={entry.id} className={picked === entry.id ? "selected" : ""} aria-pressed={picked === entry.id} onClick={() => pick(entry.id)}>
            <span className="identify-poster">{entry.poster ? <img src={entry.poster} alt="" loading="lazy" onError={(event) => event.currentTarget.classList.add("broken")}/> : <span/>}</span>
            <span><strong>{entry.name}</strong><small>{[entry.year, entry.source].filter(Boolean).join(" · ")}</small>
              {picked === entry.id && entry.overview && <small className="remote-identify-overview">{entry.overview}</small>}</span>
          </button>)}
        </div>}
      </div>
      <footer className="dialog-foot remote-identify-foot">
        {!over && chosen && <p className={joins ? "notice" : "identify-hint"} role="status">{joins ? t("remoteMatch.joins", { name: chosen.name }) : t("remoteMatch.everybody")}</p>}
        <button type="button" disabled={busy} onClick={close}>{t(over ? "common.close" : "common.cancel")}</button>
        {!over && <button type="button" className="primary" disabled={!chosen || busy || searching} onClick={() => void apply()}>{t(busy ? "remoteMatch.changing" : joins ? "remoteMatch.join" : "library.identifyApply")}</button>}
      </footer>
    </form>
  </div>, document.body);
}
