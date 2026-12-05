import { FormEvent, useEffect, useRef, useState } from "react";
import { Check, Copy, X } from "lucide-react";
import { api, describeError } from "./api";
import { copyText } from "./clipboard";
import { useDialogFocus } from "./dialog-focus";
import { useDialogViewport } from "./dialog-viewport";
import { t } from "./i18n";
import type { Session } from "./types";
import { TwoFactorCodeField } from "./TwoFactorCodeField";
import { useUnsavedDraft } from "./unsaved-drafts";
import { PasswordInput } from "./PasswordInput";

export function DesktopRecoveryKeyDialog({ session, replacing, onClose, onIssued }: {
  session: Session;
  replacing: boolean;
  onClose: () => void;
  onIssued: () => void;
}) {
  const overlay = useRef<HTMLDivElement>(null);
  const [password, setPassword] = useState("");
  const [factor, setFactor] = useState("");
  const [recovery, setRecovery] = useState(false);
  const [issued, setIssued] = useState("");
  const [saved, setSaved] = useState(false);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useDialogFocus(overlay);
  useDialogViewport(overlay);
  useUnsavedDraft(issued !== "" && !saved, issued);

  const canClose = !busy && (!issued || saved);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape" && canClose) onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [canClose, onClose]);

  const issue = async (event: FormEvent) => {
    event.preventDefault();
    if (issued) {
      if (saved) onClose();
      return;
    }
    setBusy(true);
    setError("");
    try {
      const answer = await api.issueDesktopRecoveryKey({
        currentPassword: password,
        ...(session.twoFactor
          ? recovery ? { recoveryCode: factor } : { code: factor.replace(/\D/g, "") }
          : {}),
      });
      setIssued(answer.key);
      setPassword("");
      setFactor("");
      setCopied(false);
      onIssued();
    } catch (caught) {
      setError(describeError(caught));
    } finally {
      setBusy(false);
    }
  };

  const copy = async () => {
    try {
      await copyText(issued);
      setCopied(true);
    } catch (caught) {
      setError(describeError(caught));
    }
  };

  const title = t(replacing ? "desktopRecovery.replaceTitle" : "desktopRecovery.createTitle");
  return <div ref={overlay} tabIndex={-1} className="identify-overlay" role="dialog" aria-modal="true" aria-label={title}
    onClick={(event) => { if (event.target === event.currentTarget && canClose) onClose(); }}>
    <form className="panel identify-card dialog-split desktop-recovery-card" onSubmit={issue}>
      <div className="identify-head">
        <h2>{title}</h2>
        <button type="button" className="icon-button" aria-label={t("common.close")} disabled={!canClose} onClick={onClose}><X/></button>
      </div>
      <div className="dialog-body">
        {issued ? <>
          <p className="identify-hint">{t("desktopRecovery.issuedHint")}</p>
          <div className="desktop-recovery-key"><code>{issued}</code></div>
          <div className="setting-actions">
            <button type="button" onClick={() => void copy()}>{copied ? <Check/> : <Copy/>}{copied ? t("desktopRecovery.copied") : t("desktopRecovery.copy")}</button>
          </div>
          <label className="login-remember">
            <input type="checkbox" checked={saved} onChange={(event) => setSaved(event.target.checked)}/>
            <span>{t("desktopRecovery.saved")}</span>
          </label>
        </> : <>
          <p className="identify-hint">{t("desktopRecovery.dialogHint")}</p>
          <label><span>{t("auth.currentPassword")}</span>
            <PasswordInput value={password} onChange={(event) => setPassword(event.target.value)}
              autoComplete="current-password" required autoFocus/></label>
          {session.twoFactor && <TwoFactorCodeField value={factor} onChange={setFactor} recovery={recovery} onRecoveryChange={setRecovery}/>}
        </>}
        {error && <p className="login-error">{error}</p>}
      </div>
      <footer className="dialog-foot">
        {!issued && <p className="identify-hint">{t("desktopRecovery.onceHint")}</p>}
        {issued
          ? <button type="submit" className="primary" disabled={!saved}>{t("desktopRecovery.done")}</button>
          : <>
            <button type="button" disabled={busy} onClick={onClose}>{t("common.cancel")}</button>
            <button type="submit" className="primary" disabled={busy}>{t("desktopRecovery.issue")}</button>
          </>}
      </footer>
    </form>
  </div>;
}
