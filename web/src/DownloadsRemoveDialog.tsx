import { useRef } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { useDialogFocus } from "./dialog-focus";
import { useDialogViewport } from "./dialog-viewport";
import { bytes } from "./download-format";
import { t } from "./i18n";
import type { Download as DownloadJob } from "./types";

export function DownloadsRemoveDialog({ jobs, onClose, onConfirm }: {
  jobs: DownloadJob[];
  onClose: () => void;
  onConfirm: (ids: string[]) => void;
}) {
  const dialog = useRef<HTMLDivElement | null>(null);
  useDialogFocus(dialog, onClose);
  useDialogViewport(dialog);

  const unfinished = jobs.filter((job) => job.status !== "completed");
  const completed = jobs.filter((job) => job.status === "completed");
  const partialBytes = unfinished.reduce((sum, job) => sum + job.received, 0);
  // A failed followed episode goes back to waiting when removed, so it is not skipped.
  const followed = unfinished.filter((job) => job.follow && job.status !== "failed").length;
  const ids = jobs.map((job) => job.id);

  return createPortal(
    <div
      ref={dialog}
      className="identify-overlay"
      role="dialog"
      aria-modal="true"
      aria-labelledby="dl-remove-title"
      tabIndex={-1}
      onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}
    >
      <div className="panel identify-card dialog-split dl-remove-card">
        <div className="identify-head">
          <h2 id="dl-remove-title">{t("downloads.remove.title", { count: jobs.length })}</h2>
          <button type="button" className="icon-button" aria-label={t("common.close")} onClick={onClose}><X/></button>
        </div>
        <div className="dialog-body">
          <ul>
            {unfinished.length > 0 && (
              <li>
                {t("downloads.remove.unfinished", { count: unfinished.length })}
                {partialBytes > 0 && ` ${t("downloads.remove.partialSize", { size: bytes(partialBytes) })}`}
              </li>
            )}
            {completed.length > 0 && <li>{t("downloads.remove.completed", { count: completed.length })}</li>}
          </ul>
          {followed > 0 && <p>{t("downloads.remove.follow", { count: followed })}</p>}
        </div>
        <footer className="dialog-foot">
          <button type="button" onClick={onClose}>{t("common.cancel")}</button>
          <button type="button" className="primary danger" onClick={() => onConfirm(ids)}>{t("downloads.remove.confirm")}</button>
        </footer>
      </div>
    </div>,
    document.body,
  );
}
