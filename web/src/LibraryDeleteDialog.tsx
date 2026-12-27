import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { useDialogFocus } from "./dialog-focus";
import { useDialogViewport } from "./dialog-viewport";
import { t, useI18n } from "./i18n";
import { deleteQuestion, type LibraryDeleteTarget } from "./library-delete";

/** Asks what of the open title goes: one file, or everything in its folder. One file is offered
 *  first, so a hasty press never takes the whole show. */
export function LibraryDeleteDialog({ targets, onClose, onDelete }: {
  targets: LibraryDeleteTarget[];
  onClose: () => void;
  onDelete: (target: LibraryDeleteTarget) => void;
}) {
  useI18n();
  const overlay = useRef<HTMLDivElement | null>(null);
  const [picked, setPicked] = useState(targets[0]!.path);
  const target = targets.find((entry) => entry.path === picked) ?? targets[0]!;
  useDialogFocus(overlay);
  useDialogViewport(overlay);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return createPortal(<div ref={overlay} tabIndex={-1} className="identify-overlay" role="dialog" aria-modal="true" aria-label={t("library.deleteAction")}
    onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <form className="panel identify-card dialog-split remote-delete-card" onSubmit={(event) => { event.preventDefault(); onDelete(target); }}>
      <div className="identify-head">
        <h2>{t("library.deleteAction")}</h2>
        <button type="button" className="icon-button" aria-label={t("common.close")} onClick={onClose}><X/></button>
      </div>
      <div className="dialog-body">
        <label className="remote-delete-field">
          <span>{t("remoteDelete.what")}</span>
          <select value={target.path} onChange={(event) => setPicked(event.target.value)}>
            {targets.map((entry) => <option key={entry.path} value={entry.path}>{entry.label}</option>)}
          </select>
        </label>
        <p>{deleteQuestion(target)}</p>
        {(target.episodes ?? 0) > 0 && <p>{t("remoteDelete.episodes", { count: target.episodes! })}</p>}
      </div>
      <footer className="dialog-foot">
        <button type="button" onClick={onClose}>{t("common.cancel")}</button>
        <button type="submit" className="primary danger">{t("common.delete")}</button>
      </footer>
    </form>
  </div>, document.body);
}
