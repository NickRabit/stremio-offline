import { useEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import { api, describeError } from "./api";
import { useDialogFocus } from "./dialog-focus";
import { useDialogViewport } from "./dialog-viewport";
import { t, useI18n } from "./i18n";
import type { ListSummary } from "./types";

export function ListEditDialog({ list, onClose, onSaved }: {
  list?: ListSummary;
  onClose: () => void;
  onSaved: (list: ListSummary) => void;
}) {
  useI18n();
  const overlay = useRef<HTMLDivElement>(null);
  useDialogViewport(overlay);
  const [name, setName] = useState(list?.name ?? "");
  const [description, setDescription] = useState(list?.description ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useDialogFocus(overlay, () => { if (!busy) onClose(); });

  const save = async () => {
    if (!name.trim() || busy) return;
    setBusy(true);
    setError("");
    try {
      const saved = list
        ? await api.updateList(list.id, { name: name.trim(), description: description.trim() || null })
        : await api.createList({ name: name.trim(), ...(description.trim() ? { description: description.trim() } : {}) });
      onSaved(saved);
    } catch (failure) {
      setError(describeError(failure));
    } finally {
      setBusy(false);
    }
  };

  return <div ref={overlay} tabIndex={-1} className="identify-overlay" role="dialog" aria-modal="true"
    aria-label={(list ? t("lists.editTitle", { name: list.name }) : t("lists.new"))}
    onClick={(event) => { if (event.target === event.currentTarget && !busy) onClose(); }}>
    <form className="panel identify-card dialog-split list-edit-card"
      onSubmit={(event) => { event.preventDefault(); void save(); }}>
      <div className="identify-head">
        <h2>{(list ? t("lists.editTitle", { name: list.name }) : t("lists.new"))}</h2>
        <button type="button" className="icon-button" aria-label={t("common.close")} title={t("common.close")} disabled={busy} onClick={onClose}><X/></button>
      </div>
      <div className="dialog-body">
        <label className="user-edit-field"><span>{t("lists.name")}</span>
          <input value={name} maxLength={100} autoFocus aria-label={t("lists.name")} onChange={(event) => setName(event.target.value)}/>
        </label>
        <label className="user-edit-field"><span>{t("lists.description")}</span>
          <textarea value={description} maxLength={1000} aria-label={t("lists.description")} onChange={(event) => setDescription(event.target.value)}/>
        </label>
        {error && <p className="login-error" role="alert">{error}</p>}
      </div>
      <footer className="dialog-foot">
        <button type="button" disabled={busy} onClick={onClose}>{t("common.cancel")}</button>
        <button type="submit" className="primary" disabled={busy || !name.trim()}>{t(list ? "lists.save" : "lists.create")}</button>
      </footer>
    </form>
  </div>;
}

export function ListShareDialog({ list, onClose, onSaved }: {
  list: ListSummary;
  onClose: () => void;
  onSaved: (list: ListSummary) => void;
}) {
  useI18n();
  const overlay = useRef<HTMLDivElement>(null);
  useDialogViewport(overlay);
  const [targets, setTargets] = useState<Array<{ id: string; name: string }> | null>(null);
  const [chosen, setChosen] = useState<Set<string>>(() => new Set(list.shares?.map((share) => share.id) ?? []));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useDialogFocus(overlay, () => { if (!busy) onClose(); });

  useEffect(() => {
    let live = true;
    api.shareTargets()
      .then((accounts) => { if (live) setTargets(accounts); })
      .catch((failure) => { if (live) { setTargets([]); setError(describeError(failure)); } });
    return () => { live = false; };
  }, []);

  const save = async () => {
    setBusy(true);
    setError("");
    try {
      onSaved(await api.updateList(list.id, { shares: [...chosen] }));
    } catch (failure) {
      setError(describeError(failure));
    } finally {
      setBusy(false);
    }
  };

  const toggle = (id: string, checked: boolean) => setChosen((current) => {
    const next = new Set(current);
    if (checked) next.add(id); else next.delete(id);
    return next;
  });

  return <div ref={overlay} tabIndex={-1} className="identify-overlay" role="dialog" aria-modal="true"
    aria-label={t("lists.shareTitle", { name: list.name })} onClick={(event) => { if (event.target === event.currentTarget && !busy) onClose(); }}>
    <div className="panel identify-card dialog-split list-share-card">
      <div className="identify-head">
        <h2>{t("lists.shareTitle", { name: list.name })}</h2>
        <button type="button" className="icon-button" aria-label={t("common.close")} title={t("common.close")} disabled={busy} onClick={onClose}><X/></button>
      </div>
      <div className="dialog-body">
        {targets === null ? <p className="identify-hint">{t("common.loading")}</p>
          : targets.length === 0 ? <p className="identify-hint">{t("lists.shareNone")}</p>
          : <div className="check-list">{targets.map((target) =>
            <label key={target.id}>
              <input type="checkbox" checked={chosen.has(target.id)} disabled={busy}
                onChange={(event) => toggle(target.id, event.target.checked)}/>
              <span>{target.name}</span>
            </label>)}</div>}
        {error && <p className="login-error" role="alert">{error}</p>}
      </div>
      <footer className="dialog-foot">
        <p className="identify-hint">{t("lists.shareHint")}</p>
        <button type="button" disabled={busy} onClick={onClose}>{t("common.cancel")}</button>
        <button type="button" className="primary" disabled={busy || targets === null} onClick={() => void save()}>{t("lists.save")}</button>
      </footer>
    </div>
  </div>;
}
