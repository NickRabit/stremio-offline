import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { api, describeError, unanswered } from "./api";
import { useDialogFocus } from "./dialog-focus";
import { useDialogViewport } from "./dialog-viewport";
import { t, useI18n } from "./i18n";
import type { RemoteDeletion } from "./types";

/** One thing the dialog can delete: a film, or of a show an episode, its season and the whole of it. */
export interface RemoteDeleteTarget { id: string; label: string }

/** The same reading as the server's: letter case and spacing never decide. */
const plainTitle = (value: string) => value.normalize("NFC").replace(/\s+/g, " ").trim().toLowerCase();

/** Deleting a title on the media server itself. What goes is read from the server first, and a
 *  delete that did not happen reads it again: a confirmation is good for one try. */
export function RemoteDeleteDialog({ libraryId, targets, onClose, onDeleted }: {
  libraryId: string;
  targets: RemoteDeleteTarget[];
  onClose: () => void;
  /** `itemId` is no longer on the server. `said` is what to tell the viewer. */
  onDeleted: (itemId: string, said: string) => void;
}) {
  useI18n();
  const overlay = useRef<HTMLDivElement | null>(null);
  const [target, setTarget] = useState(targets[0]!.id);
  const [shown, setShown] = useState<RemoteDeletion | null>(null);
  const [refusal, setRefusal] = useState("");
  const [failure, setFailure] = useState("");
  const [typed, setTyped] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const [over, setOver] = useState(false);
  useDialogFocus(overlay);
  useDialogViewport(overlay);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape" && !busy) onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onClose]);
  useEffect(() => {
    const controller = new AbortController();
    setShown(null);
    setRefusal("");
    setTyped("");
    api.remoteDeletion(libraryId, target, controller.signal).then(
      (answer) => { if (!controller.signal.aborted) setShown(answer); },
      (error: unknown) => { if (!controller.signal.aborted) setRefusal(describeError(error)); },
    );
    return () => controller.abort();
  }, [libraryId, target, attempt]);

  const ready = shown !== null && !busy && !over
    && (shown.confirmTitle === undefined || plainTitle(typed) === plainTitle(shown.confirmTitle));
  const name = shown === null ? "" : shown.type === "season" || shown.type === "episode"
    ? [shown.seriesName, shown.name].filter(Boolean).join(" · ") : shown.name;
  const remove = async () => {
    if (!ready || !shown) return;
    setBusy(true);
    setFailure("");
    try {
      const outcome = await api.deleteRemoteItem(libraryId, target, { token: shown.token, ...(shown.confirmTitle === undefined ? {} : { title: typed }) });
      if (outcome === "deleted" || outcome === "gone") {
        onDeleted(target, t(outcome === "deleted" ? "remoteDelete.done" : "remoteDelete.gone", { name }));
        return;
      }
      if (outcome === "unknown") setOver(true);
      setFailure(t(outcome === "unknown" ? "remoteDelete.unknown" : "remoteDelete.kept"));
      if (outcome !== "unknown") setAttempt((value) => value + 1);
    } catch (error) {
      if (unanswered(error)) { setOver(true); setFailure(t("remoteDelete.unknown")); return; }
      setFailure(describeError(error));
      setAttempt((value) => value + 1);
    } finally {
      setBusy(false);
    }
  };

  return createPortal(<div ref={overlay} tabIndex={-1} className="identify-overlay" role="dialog" aria-modal="true" aria-label={t("remoteDelete.title")}
    onClick={(event) => { if (event.target === event.currentTarget && !busy) onClose(); }}>
    <form className="panel identify-card dialog-split remote-delete-card" onSubmit={(event) => { event.preventDefault(); void remove(); }}>
      <div className="identify-head">
        <h2>{t("remoteDelete.title")}</h2>
        <button type="button" className="icon-button" aria-label={t("common.close")} disabled={busy} onClick={onClose}><X/></button>
      </div>
      <div className="dialog-body">
        {targets.length > 1 && <label className="remote-delete-field">
          <span>{t("remoteDelete.what")}</span>
          <select value={target} disabled={busy || over} onChange={(event) => { setFailure(""); setTarget(event.target.value); }}>
            {targets.map((entry) => <option key={entry.id} value={entry.id}>{entry.label}</option>)}
          </select>
        </label>}
        {failure && <p className="notice" role="alert">{failure}</p>}
        {!over && refusal && refusal !== failure && <p className="notice" role="alert">{refusal}</p>}
        {!over && !refusal && !shown && <p className="identify-hint" role="status">{t("remoteDelete.reading")}</p>}
        {!over && shown && <>
          <p className="remote-delete-name"><strong>{name}</strong><small>{t("remoteDelete.from", { library: shown.library, server: shown.server })}</small></p>
          {shown.folder && <p className="notice">{t("remoteDelete.folder", { folder: shown.folder })}</p>}
          {shown.episodes > 0 && <p>{t("remoteDelete.episodes", { count: shown.episodes })}</p>}
          {shown.versions > Math.max(1, shown.episodes) && <p>{t("remoteDelete.versions", { count: shown.versions })}</p>}
          <p>{t("remoteDelete.everybody")}</p>
          {shown.confirmTitle !== undefined && <label className="remote-delete-field">
            <span>{t("remoteDelete.type", { title: shown.confirmTitle })}</span>
            <input value={typed} disabled={busy} autoComplete="off" autoCapitalize="off" spellCheck={false} onChange={(event) => setTyped(event.target.value)}/>
          </label>}
        </>}
      </div>
      <footer className="dialog-foot">
        <button type="button" disabled={busy} onClick={onClose}>{t(over ? "common.close" : "common.cancel")}</button>
        {!over && <button type="submit" className="primary danger" disabled={!ready}>{t(busy ? "remoteDelete.deleting" : "common.delete")}</button>}
      </footer>
    </form>
  </div>, document.body);
}
