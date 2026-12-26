import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { X } from "lucide-react";
import { api, describeError } from "./api";
import { when } from "./BackupRestore";
import { useDialogFocus } from "./dialog-focus";
import { useDialogViewport } from "./dialog-viewport";
import { t } from "./i18n";
import { PasswordInput } from "./PasswordInput";
import { TwoFactorCodeField } from "./TwoFactorCodeField";
import type { InstanceBackup, InstanceBackupStatus, Session } from "./types";

const PASSWORD_MIN = 8;
const PASSWORD_MAX = 1024;

/** The shell the two dialogs share: a form that stays open, with its reason, until it succeeds.
 *  A stray click or key does not end what is under way; the buttons do. */
function FileDialog({ title, submit, ready, working, onClose, onSubmit, children }: {
  title: string;
  submit: string;
  ready: boolean;
  /** Said while the answer is awaited, when it can take long. */
  working?: string;
  onClose(): void;
  onSubmit(signal: AbortSignal): Promise<void>;
  children: ReactNode;
}) {
  const overlay = useRef<HTMLDivElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const leaving = useRef(new AbortController());
  useEffect(() => {
    const controller = leaving.current = new AbortController();
    return () => controller.abort();
  }, []);
  useDialogFocus(overlay, () => { if (!busy) onClose(); });
  useDialogViewport(overlay);
  const send = async (event: FormEvent) => {
    event.preventDefault();
    if (!ready || busy) return;
    setBusy(true);
    setError("");
    const { signal } = leaving.current;
    try { await onSubmit(signal); } catch (caught) { if (!signal.aborted) { setError(describeError(caught)); setBusy(false); } }
  };
  return <div ref={overlay} tabIndex={-1} className="identify-overlay" role="dialog" aria-modal="true" aria-label={title}
    onClick={(event) => { if (event.target === event.currentTarget && !busy) onClose(); }}>
    <form className="panel identify-card dialog-split device-dialog restore-dialog" onSubmit={(event) => void send(event)}>
      <div className="identify-head">
        <h2>{title}</h2>
        <button type="button" className="icon-button" aria-label={t("common.close")} onClick={onClose}><X/></button>
      </div>
      <div className="dialog-body">
        {children}
        {busy && working && <p role="status">{working}</p>}
        {error && <p className="login-error" role="alert">{error}</p>}
      </div>
      <footer className="dialog-foot">
        <button type="button" onClick={onClose}>{t("common.cancel")}</button>
        <button type="submit" className="primary" disabled={!ready || busy}>{submit}</button>
      </footer>
    </form>
  </div>;
}

/** Asks who is asking and what to lock the file with, then lets the browser save it. */
export function BackupDownloadDialog({ backup, session, onClose }: { backup: InstanceBackup; session: Session; onClose(): void }) {
  const [password, setPassword] = useState("");
  const [factor, setFactor] = useState("");
  const [recovery, setRecovery] = useState(false);
  const [filePassword, setFilePassword] = useState("");
  const save = async (signal: AbortSignal) => {
    try {
      await api.downloadBackup(backup.name, {
        currentPassword: password,
        ...(session.twoFactor ? recovery ? { recoveryCode: factor } : { code: factor.replace(/\D/g, "") } : {}),
        filePassword,
      }, signal);
    } catch (error) { setFactor(""); throw error; }
    onClose();
  };
  return <FileDialog title={t("backupFile.downloadTitle")} submit={t("backupFile.download")} ready={Boolean(password) && filePassword.length >= PASSWORD_MIN} onClose={onClose} onSubmit={save}>
    <p>{t("backupFile.downloadText", { when: when(backup.createdAt) })}</p>
    <label><span>{t("backupFile.accountPassword")}</span>
      <PasswordInput value={password} onChange={(event) => setPassword(event.target.value)} autoComplete="current-password" required autoFocus/></label>
    {session.twoFactor && <TwoFactorCodeField value={factor} onChange={setFactor} recovery={recovery} onRecoveryChange={setRecovery}/>}
    <label><span>{t("backupFile.password")}</span>
      <PasswordInput value={filePassword} onChange={(event) => setFilePassword(event.target.value)} autoComplete="new-password" maxLength={PASSWORD_MAX} required/></label>
    <p>{t("backupFile.passwordHint", { count: PASSWORD_MIN })}</p>
  </FileDialog>;
}

/** Sends a downloaded backup back, to be restored from the list. */
export function BackupUploadDialog({ file, onClose, onUploaded }: { file: File; onClose(): void; onUploaded(status: InstanceBackupStatus): void }) {
  const [password, setPassword] = useState("");
  return <FileDialog title={t("backupFile.uploadTitle")} submit={t("backupFile.upload")} working={t("backupFile.uploading")} ready={Boolean(password)} onClose={onClose}
    onSubmit={async (signal) => { const status = await api.uploadBackup(file, password, signal); if (!signal.aborted) onUploaded(status); }}>
    <p>{t("backupFile.uploadText", { name: file.name })}</p>
    <label><span>{t("backupFile.password")}</span>
      <PasswordInput value={password} onChange={(event) => setPassword(event.target.value)} autoComplete="off" maxLength={PASSWORD_MAX} required autoFocus/></label>
  </FileDialog>;
}
