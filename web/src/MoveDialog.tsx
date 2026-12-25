import { useEffect, useRef, useState, type ReactNode } from "react";
import { useDialogFocus } from "./dialog-focus";
import { X } from "lucide-react";
import { api, describeError } from "./api";
import { FolderBrowser } from "./FolderBrowser";
import { t, useI18n } from "./i18n";
import type { LibraryView } from "./types";

const parentOf = (folder: string) => folder.includes("/") ? folder.slice(0, folder.lastIndexOf("/")) : "";

/** Picks the folder an item moves into. It opens where the item sits now, so the usual move --
 *  one level up or into the folder next door -- is a couple of clicks away. With more than one
 *  library the same dialog crosses between them: the picked library's own tree is then walked,
 *  and only the libraries that take this kind of title are offered. */
export function MoveDialog({ path, paths, copy = false, label, itemType, libraries = [], mayWrite = () => true, note, start, onClose, onQueued }:
  { path: string; label: string; itemType?: "movie" | "series"; libraries?: LibraryView[];
    /** Whether the account may put files into a library. */
    mayWrite?: (library: LibraryView) => boolean;
    /** Said over the folders, about the one that is open. */
    note?: (folder: string) => ReactNode;
    /** Queues the move, when it is not the ordinary one of the library. */
    start?: (folder: string) => Promise<{ id: string }>;
    paths?: string[]; copy?: boolean; onClose: () => void; onQueued?: (id: string) => void }) {
  const dialog = useRef<HTMLDivElement>(null);
  useDialogFocus(dialog);
  useI18n();
  // One library speaks bare paths on the wire, several name the library first, also for an
  // account that sees only one of them.
  const qualified = libraries.length > 1 || libraries.some((library) => path.startsWith(`${library.id}/`));
  const libraryOf = (value: string) => libraries.find((library) => value === library.id || value.startsWith(`${library.id}/`))
    ?? (qualified ? undefined : libraries[0]);
  const source = libraryOf(path);
  // The source library stays a destination for a move inside it, unless nothing can be written there.
  const takes = (library: LibraryView) => !library.readOnly && mayWrite(library)
    && (library.id === source?.id || (library.enabled && !library.unreachable
      && (library.type === "mixed" || !itemType || library.type === itemType)));
  const offered = libraries.filter(takes);
  // A copy out of a library that takes nothing starts in the first one that does, not in a
  // tree it cannot land in.
  const [folder, setFolder] = useState(() => {
    const first = source && qualified && !offered.includes(source) ? offered[0] : undefined;
    return first ? first.id : parentOf(path);
  });
  const [busy, setBusy] = useState(false);
  const pick = (next: string) => { setError(""); setFolder(next); };
  const [error, setError] = useState("");
  const [folderError, setFolderError] = useState("");
  const chips = useRef<HTMLDivElement>(null);
  // The server may still refuse the move; closing now would hide the message that says so.
  const close = () => { if (!busy) onClose(); };

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape" && !busy) onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onClose]);

  // The row is capped at a couple of lines, so the library being browsed can sit below the fold
  // -- the one chip that has to be visible is the one that says where the listing comes from.
  useEffect(() => {
    // jsdom has no scrollIntoView, and neither has an older browser: the chip row degrades to
    // what it was before, a row the reader scrolls themselves.
    chips.current?.querySelector("[aria-pressed=true]")?.scrollIntoView?.({ block: "nearest" });
  }, [folder, libraries.length]);

  const current = libraryOf(folder);
  const root = current ? (qualified ? current.id : "") : "";
  const relative = root ? (folder === root ? "" : folder.slice(root.length + 1)) : folder;
  const readOnlyTarget = Boolean(current?.readOnly);

  // The item cannot land where it already is, and a folder cannot be moved inside itself.
  const moving = paths?.length ? paths : [path];
  const inItself = moving.some((item) => folder === item || folder.startsWith(`${item}/`));
  const unchanged = moving.every((item) => folder === parentOf(item));

  const move = async () => {
    setBusy(true);
    setError("");
    try {
      // One item and many take the same road: the move itself runs in the queue, and the
      // dialog is out of the way the moment the job is accepted rather than when it is done.
      const queued = await (start ? start(folder) : api.startLibraryOp({ op: copy ? "copy" : "move", items: paths?.length ? paths : [path], target: folder }));
      onQueued?.(queued.id);
      onClose();
    } catch (value) { setError(describeError(value)); setBusy(false); }
  };

  return <div ref={dialog} tabIndex={-1} className="identify-overlay" role="dialog" aria-modal="true" aria-label={t("library.move")}
    onClick={(event) => { if (event.target === event.currentTarget) close(); }}>
    <div className="panel identify-card dialog-split move-card">
      <div className="identify-head">
        <h2>{paths ? `${t(copy ? "library.copy" : "library.move")} · ${label}` : t(copy ? "library.copyTitle" : "library.moveTitle", { name: label })}</h2>
        <button type="button" className="icon-button" aria-label={t("common.close")} disabled={busy} onClick={close}><X/></button>
      </div>
      {offered.length > 1 && <div className="move-libraries" inert={busy} ref={chips} role="group" aria-label={t("library.moveToLibrary")}>
        {offered.map((library) => <button type="button" key={library.id} aria-pressed={current?.id === library.id}
          onClick={() => pick(qualified ? library.id : "")}>{library.name}</button>)}
      </div>}
      <div className="dialog-body" inert={busy}>
        {note?.(folder)}
        <FolderBrowser libraries={libraries} folder={folder} onFolder={pick} onError={setFolderError} disabledPaths={moving} forFiles/>
      </div>
      <footer className="dialog-foot">
        {(error || folderError) && <p className="login-error" role="alert">{error || folderError}</p>}
        <p className="identify-hint">{readOnlyTarget
          ? t("library.moveReadOnlyTarget")
          : inItself
          ? t("library.moveIntoItself")
          : unchanged ? t("library.moveSameFolder")
            : t(copy ? "library.copyTargetHint" : "library.moveTargetHint", { folder: relative || (qualified && current ? current.name : t("library.rootFolder")) })}</p>
        <button type="button" disabled={busy} onClick={onClose}>{t("common.cancel")}</button>
        <button type="button" className="primary" disabled={busy || readOnlyTarget || inItself || unchanged} onClick={() => void move()}>
          {t(copy ? "library.copyConfirm" : "library.moveConfirm")}
        </button>
      </footer>
    </div>
  </div>;
}
