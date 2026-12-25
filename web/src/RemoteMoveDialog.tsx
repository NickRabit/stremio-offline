import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { api, describeError } from "./api";
import { useDialogFocus } from "./dialog-focus";
import { useDialogViewport } from "./dialog-viewport";
import { t, useI18n } from "./i18n";
import { MoveDialog } from "./MoveDialog";
import { NameDialog } from "./NameDialog";
import type { LibraryView, RemotePlacement } from "./types";

export type RemoteMoveKind = "move" | "rename";

const nameOf = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const inside = (folder: string, root: string) => root === "" || folder === root || folder.startsWith(`${root}/`);

/** Moves or renames a title of a media server through the local library linked with it. What would
 *  move is read first, and the dialogs of the local library then do the rest. */
export function RemoteMoveDialog({ kind, libraryId, itemId, label, libraries, mayWrite, onClose, onQueued }: {
  kind: RemoteMoveKind; libraryId: string; itemId: string; label: string;
  libraries: LibraryView[];
  /** Whether the account may put files into a local library. */
  mayWrite: (library: LibraryView) => boolean;
  onClose: () => void;
  onQueued: (jobId: string) => void;
}) {
  useI18n();
  const [shown, setShown] = useState<RemotePlacement | null>(null);
  const [refusal, setRefusal] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    api.remotePlacement(libraryId, itemId, controller.signal).then(
      (answer) => {
        if (controller.signal.aborted) return;
        if (kind === "rename" && !answer.rename) setRefusal(t("remoteMove.severalFiles"));
        else setShown(answer);
      },
      (error: unknown) => { if (!controller.signal.aborted) setRefusal(describeError(error)); },
    );
    return () => controller.abort();
  }, [libraryId, itemId, kind]);

  const title = t(kind === "move" ? "library.moveTitle" : "remoteMove.renameTitle", { name: label });
  if (!shown) return createPortal(<Waiting title={title} refusal={refusal} onClose={onClose}/>, document.body);

  const about = (folder?: string): ReactNode => <div className="remote-move-notes">
    <p className="identify-hint">{t("remoteDelete.from", { library: shown.library, server: shown.server })}</p>
    {shown.others > 0 && <p className="notice">{t("remoteMove.others", { count: shown.others })}</p>}
    {folder !== undefined && !shown.sees.some((root) => inside(folder, root)) && <p className="notice" role="status">{t("remoteMove.outside", { server: shown.server })}</p>}
    {kind === "rename" && <p className="identify-hint">{t("remoteMove.renameHint")}</p>}
    <p className="identify-hint">{t("remoteMove.minute")}</p>
  </div>;
  if (kind === "rename") return createPortal(<NameDialog title={title} label={t(shown.folder ? "remoteMove.folderName" : "remoteMove.fileName")}
    submitLabel={t("library.rename")} initial={nameOf(shown.paths[0]!)} note={about()} onClose={onClose}
    onSubmit={async (name) => onQueued((await api.renameRemoteItem(libraryId, itemId, { paths: shown.paths, name })).id)}/>, document.body);
  return createPortal(<MoveDialog path={shown.paths[0]!} {...(shown.paths.length > 1 ? { paths: shown.paths } : {})} label={label}
    itemType={shown.type === "movie" ? "movie" : "series"} libraries={libraries} mayWrite={mayWrite} note={about}
    start={(target) => api.moveRemoteItem(libraryId, itemId, { paths: shown.paths, target })}
    onClose={onClose} onQueued={onQueued}/>, document.body);
}

function Waiting({ title, refusal, onClose }: { title: string; refusal: string; onClose: () => void }) {
  const overlay = useRef<HTMLDivElement>(null);
  useDialogFocus(overlay, onClose);
  useDialogViewport(overlay);
  return <div ref={overlay} tabIndex={-1} className="identify-overlay" role="dialog" aria-modal="true" aria-label={title}
    onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <div className="panel identify-card dialog-split device-dialog">
      <div className="identify-head">
        <h2>{title}</h2>
        <button type="button" className="icon-button" aria-label={t("common.close")} onClick={onClose}><X/></button>
      </div>
      <div className="dialog-body">
        {refusal ? <p className="notice" role="alert">{refusal}</p> : <p className="identify-hint" role="status">{t("remoteMove.reading")}</p>}
      </div>
      <footer className="dialog-foot"><button type="button" onClick={onClose}>{t("common.close")}</button></footer>
    </div>
  </div>;
}
