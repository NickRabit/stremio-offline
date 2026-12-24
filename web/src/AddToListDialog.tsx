import { useEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import { api, describeError } from "./api";
import { useDialogFocus } from "./dialog-focus";
import { useDialogViewport } from "./dialog-viewport";
import { t, useI18n } from "./i18n";
import type { ListSummary } from "./types";

export interface AddToListTitle {
  type: "movie" | "series";
  id: string;
  name: string;
  year?: string;
  poster?: string;
  origin: { kind: "catalog" } | { kind: "local" } | { kind: "remote"; libraryId: string };
}

export function AddToListDialog({ title, onClose }: { title: AddToListTitle; onClose: () => void }) {
  useI18n();
  const overlay = useRef<HTMLDivElement>(null);
  useDialogViewport(overlay);
  const [lists, setLists] = useState<ListSummary[]>([]);
  const [available, setAvailable] = useState<boolean | null>(null);
  const [containing, setContaining] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState<Set<string>>(new Set());
  const [name, setName] = useState("");
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState("");
  const [readFailed, setReadFailed] = useState(false);
  const [readTry, setReadTry] = useState(0);
  // A write still in flight can fail; closing now would hide the error that says so.
  const saving = busy.size > 0 || creating;
  const close = () => { if (!saving) onClose(); };
  useDialogFocus(overlay, close);

  useEffect(() => {
    let live = true;
    setReadFailed(false);
    setError("");
    Promise.all([api.lists(), api.listsContaining(title.type, title.id)])
      .then(([answer, held]) => {
        if (!live) return;
        setAvailable(answer.available);
        setLists(answer.lists.filter((list) => list.own && list.editable));
        setContaining(new Set(held));
      })
      .catch((failure) => { if (live) { setReadFailed(true); setError(describeError(failure)); } });
    return () => { live = false; };
  }, [title.type, title.id, readTry]);

  const setWorking = (id: string, working: boolean) => setBusy((current) => {
    const next = new Set(current);
    if (working) next.add(id); else next.delete(id);
    return next;
  });

  const toggle = async (list: ListSummary, next: boolean) => {
    const previous = containing.has(list.id);
    setContaining((current) => {
      const updated = new Set(current);
      if (next) updated.add(list.id); else updated.delete(list.id);
      return updated;
    });
    setWorking(list.id, true);
    setError("");
    try {
      if (next) await api.addToList(list.id, title);
      else await api.removeFromList(list.id, title.type, title.id);
    } catch (failure) {
      setContaining((current) => {
        const updated = new Set(current);
        if (previous) updated.add(list.id); else updated.delete(list.id);
        return updated;
      });
      setError(describeError(failure));
    } finally {
      setWorking(list.id, false);
    }
  };

  const create = async () => {
    const wanted = name.trim();
    if (!wanted || creating) return;
    setCreating(true);
    setError("");
    try {
      const created = await api.createList({ name: wanted });
      setLists((current) => [...current, created]);
      setName("");
      setContaining((current) => new Set(current).add(created.id));
      try {
        await api.addToList(created.id, title);
      } catch (failure) {
        setContaining((current) => {
          const updated = new Set(current);
          updated.delete(created.id);
          return updated;
        });
        throw failure;
      }
    } catch (failure) {
      setError(describeError(failure));
    } finally {
      setCreating(false);
    }
  };

  return <div ref={overlay} tabIndex={-1} className="identify-overlay" role="dialog" aria-modal="true"
    aria-label={t("lists.addToTitle", { name: title.name })}
    onClick={(event) => { if (event.target === event.currentTarget) close(); }}>
    <div className="panel identify-card dialog-split add-to-list-card">
      <div className="identify-head">
        <h2>{t("lists.addToTitle", { name: title.name })}</h2>
        <button type="button" className="icon-button" aria-label={t("common.close")} title={t("common.close")} disabled={saving} onClick={close}><X/></button>
      </div>
      <div className="dialog-body">
        {available === false ? <p className="identify-hint">{t("lists.unavailable")}</p>
          : <>
            {available === null && !readFailed && <p className="identify-hint">{t("common.loading")}</p>}
            {available && <div className="check-list">
              {lists.map((list) => <label key={list.id}>
                <input type="checkbox" checked={containing.has(list.id)} disabled={busy.has(list.id)}
                  onChange={(event) => void toggle(list, event.target.checked)}/>
                <span>{list.name}</span>
              </label>)}
            </div>}
            {available && <form className="add-to-list-new" onSubmit={(event) => { event.preventDefault(); void create(); }}>
              <input value={name} maxLength={100} aria-label={t("lists.new")} placeholder={t("lists.new")}
                onChange={(event) => setName(event.target.value)}/>
              <button type="submit" disabled={creating || !name.trim()}>{t("lists.create")}</button>
            </form>}
          </>}
        {error && <p className="login-error" role="alert">{error}</p>}
        {readFailed && <button type="button" className="secondary" onClick={() => setReadTry((count) => count + 1)}>{t("common.retry")}</button>}
      </div>
      <footer className="dialog-foot"><button type="button" disabled={saving} onClick={close}>{t("common.close")}</button></footer>
    </div>
  </div>;
}
