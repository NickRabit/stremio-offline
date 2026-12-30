import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ListChecks, X } from "lucide-react";
import { api, describeError } from "./api";
import { useDialogFocus } from "./dialog-focus";
import { useDialogViewport } from "./dialog-viewport";
import { t } from "./i18n";

interface Title { id: string; type: string; name: string; canOrganize?: boolean }

export function usePocketMembership(refresh: () => void) {
  const [title, setTitle] = useState<Title>();
  return {
    action: (item: Title, close: () => void) => item.canOrganize && <button type="button" onClick={() => {
      close();
      setTitle(item);
    }}><ListChecks/> {t("pocket.organize")}</button>,
    dialog: title && <MembershipDialog title={title} close={() => setTitle(undefined)} refresh={refresh}/>,
  };
}

function MembershipDialog({ title, close, refresh }: { title: Title; close: () => void; refresh: () => void }) {
  const overlay = useRef<HTMLDivElement>(null);
  const [data, setData] = useState<Awaited<ReturnType<typeof api.pocketMembership>>>();
  const [changed, setChanged] = useState(new Set<string>());
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  useDialogViewport(overlay);
  useDialogFocus(overlay, close);
  useEffect(() => {
    let live = true;
    api.pocketMembership(title).then((value) => { if (live) setData(value); })
      .catch((failure) => { if (live) setError(describeError(failure)); });
    return () => { live = false; };
  }, [title]);
  const save = async () => {
    if (!data || saving) return;
    setSaving(true);
    try {
      await api.pocketMembership(title, data.options.filter((row) => changed.has(row.id)).map(({ id, revision, selected }) =>
        ({ id, revision, before: selected, wanted: !selected })));
      close();
      refresh();
    } catch (failure) {
      setError(describeError(failure));
      setSaving(false);
    }
  };
  return createPortal(<div ref={overlay} className="identify-overlay" tabIndex={-1} role="dialog" aria-modal="true"
    aria-label={title.name} onClick={(event) => { if (event.target === event.currentTarget) close(); }}>
    <div className="panel identify-card dialog-split list-keep-card">
      <div className="identify-head"><h2>{title.name}</h2>
        <button type="button" className="icon-button" aria-label={t("common.close")} onClick={close}><X/></button>
      </div>
      <div className="dialog-body">
        {data?.conflict && <p className="login-error" role="status">{t("pocket.serverWon")}</p>}
        {!data && !error && <p>{t("common.loading")}</p>}
        <div className="bulk-strategy">
          {data?.options.map(({ id, name, selected }) => {
            const checked = selected !== changed.has(id);
            return <label key={id} className={checked ? "selected" : ""}>
              <input type="checkbox" checked={checked} disabled={saving} onChange={() => setChanged((current) => {
                const next = new Set(current);
                if (!next.delete(id)) next.add(id);
                return next;
              })}/>
              <span>{id === "favorites" ? t("favorites.title") : name}</span>
            </label>;
          })}
        </div>
      </div>
      <footer className="dialog-foot dialog-foot-pair">
        {error ? <p className="login-error" role="alert">{error}</p> : <p className="identify-hint">{t("pocket.syncEdits")}</p>}
        <button type="button" onClick={close}>{t("common.cancel")}</button>
        <button type="button" className="primary" disabled={!changed.size || saving} onClick={() => void save()}>{t("common.save")}</button>
      </footer>
    </div>
  </div>, document.body);
}
