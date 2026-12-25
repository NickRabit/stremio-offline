import { useRef, useState, type FormEvent, type ReactNode } from "react";
import { X } from "lucide-react";
import { describeError } from "./api";
import { t } from "./i18n";
import { useDialogFocus } from "./dialog-focus";
import { useDialogViewport } from "./dialog-viewport";

/** Asks for one name. The browser's own prompt() does not exist in the desktop application. */
export function NameDialog({ title, label, submitLabel, initial = "", note, onClose, onSubmit }: {
  title: string;
  label: string;
  submitLabel: string;
  initial?: string;
  note?: ReactNode;
  onClose(): void;
  onSubmit(name: string): Promise<void>;
}) {
  const overlay = useRef<HTMLDivElement>(null);
  const [name, setName] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useDialogFocus(overlay, () => { if (!busy) onClose(); });
  useDialogViewport(overlay);
  const wanted = name.trim();
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!wanted || wanted === initial || busy) return;
    setBusy(true);
    setError("");
    try {
      await onSubmit(wanted);
      onClose();
    } catch (caught) {
      setError(describeError(caught));
      setBusy(false);
    }
  };
  return <div ref={overlay} tabIndex={-1} className="identify-overlay" role="dialog" aria-modal="true" aria-label={title}
    onClick={(event) => { if (event.target === event.currentTarget && !busy) onClose(); }}>
    <form className="panel identify-card dialog-split device-dialog" onSubmit={submit}>
      <div className="identify-head">
        <h2>{title}</h2>
        <button type="button" className="icon-button" aria-label={t("common.close")} disabled={busy} onClick={onClose}><X/></button>
      </div>
      <div className="dialog-body">
        <label><span>{label}</span>
          <input value={name} autoFocus onFocus={(event) => {
            const extension = /\.[a-z0-9]{2,4}$/i.exec(event.target.value);
            event.target.setSelectionRange(0, extension?.index || event.target.value.length);
          }} onChange={(event) => setName(event.target.value)}/></label>
        {note}
        {error && <p className="login-error" role="alert">{error}</p>}
      </div>
      <footer className="dialog-foot">
        <button type="button" disabled={busy} onClick={onClose}>{t("common.cancel")}</button>
        <button type="submit" className="primary" disabled={busy || !wanted || wanted === initial}>{submitLabel}</button>
      </footer>
    </form>
  </div>;
}
