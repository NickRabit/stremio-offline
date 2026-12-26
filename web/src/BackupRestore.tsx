import { useEffect, useRef, useState, type FormEvent } from "react";
import { Download, RotateCcw, X } from "lucide-react";
import { api, ApiError, describeError } from "./api";
import { useDialogFocus } from "./dialog-focus";
import { useDialogViewport } from "./dialog-viewport";
import { localeTag, t, type Key as MessageKey } from "./i18n";
import { PasswordInput } from "./PasswordInput";
import { bytes } from "./settings-ui";
import { TwoFactorCodeField } from "./TwoFactorCodeField";
import type { InstanceBackup, InstanceBackupStatus, LastRestore, RestorePreview, RestoreStep, Session } from "./types";

const POLL_MS = 2_000;
const POLL_TIMEOUT_MS = 8_000;
/** Longer than any usual restart, so whoever waits learns what to do when nothing starts the server. */
const NOT_BACK_MS = 90_000;
const RESULT_SHOWN_MS = 7 * 24 * 60 * 60_000;

export const when = (iso: string) => new Date(iso).toLocaleString(localeTag(), { dateStyle: "medium", timeStyle: "short" });

export const RESTORE_STEPS: Record<RestoreStep, MessageKey> = {
  checking: "serverRestore.checking",
  saving: "serverRestore.saving",
  preparing: "serverRestore.preparing",
  restarting: "serverRestore.restarting",
};

/** The server's own backups, each with the way back to it. */
export function BackupList({ backups, disabled, onRestore, onDownload }: { backups: InstanceBackup[]; disabled: boolean; onRestore(backup: InstanceBackup): void; onDownload(backup: InstanceBackup): void }) {
  if (!backups.length) return null;
  return <ul className="server-backup-list" aria-label={t("serverBackup.list")}>
    {backups.map((backup) => <li key={backup.name}>
      <div>
        <strong>{when(backup.createdAt)}</strong>
        <small>{[backup.beforeRestore && t("serverBackup.beforeRestore"), backup.uploaded && t("serverBackup.uploaded"), bytes(backup.bytes), t("serverBackup.version", { version: backup.version })].filter(Boolean).join(" · ")}</small>
      </div>
      <button className="server-backup-download" disabled={disabled} title={t("backupFile.download")} aria-label={t("serverBackup.downloadFrom", { when: when(backup.createdAt) })} onClick={() => onDownload(backup)}><Download/></button>
      <button disabled={disabled} aria-label={t("serverBackup.restoreFrom", { when: when(backup.createdAt) })} onClick={() => onRestore(backup)}><RotateCcw/> {t("serverBackup.restore")}</button>
    </li>)}
  </ul>;
}

/** How the last restore went; an old one is nobody's news. */
export function LastRestoreNote({ last }: { last: LastRestore | undefined }) {
  if (!last || Date.now() - Date.parse(last.at) > RESULT_SHOWN_MS) return null;
  const from = when(last.backup.createdAt);
  return last.outcome === "restored"
    ? <p role="status">{t("serverRestore.last", { at: when(last.at), when: from })}</p>
    : <p className="login-error" role="alert">{t(last.outcome === "rolledBack" ? "serverRestore.rolledBack" : "serverRestore.notStarted", { when: from })}</p>;
}

/** Why a restore ended before it changed anything. */
export function restoreFailure({ restoreFailed }: InstanceBackupStatus): string {
  const { error = "", messageKey, vars } = restoreFailed ?? {};
  return [messageKey && describeError(new ApiError(error, 0, undefined, messageKey, vars)), t("serverRestore.failed")].filter(Boolean).join(" ");
}

/** Checks the backup, says what it will do and asks for the password. */
export function RestoreDialog({ backup, session, onClose, onStarted }: {
  backup: InstanceBackup;
  session: Session;
  onClose(): void;
  onStarted(status: InstanceBackupStatus): void;
}) {
  const overlay = useRef<HTMLDivElement>(null);
  const [preview, setPreview] = useState<RestorePreview | null>(null);
  const [password, setPassword] = useState("");
  const [factor, setFactor] = useState("");
  const [recovery, setRecovery] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useDialogFocus(overlay, () => { if (!busy) onClose(); });
  useDialogViewport(overlay);
  useEffect(() => {
    const leaving = new AbortController();
    api.checkBackup(backup.name, leaving.signal).then(setPreview, (caught: unknown) => { if (!leaving.signal.aborted) setError(describeError(caught)); });
    return () => leaving.abort();
  }, [backup.name]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      onStarted(await api.restoreBackup(backup.name, {
        currentPassword: password,
        ...(session.twoFactor ? recovery ? { recoveryCode: factor } : { code: factor.replace(/\D/g, "") } : {}),
      }));
    } catch (caught) {
      setError(describeError(caught));
      setFactor("");
      setBusy(false);
    }
  };

  const title = t("serverRestore.title");
  const from = when(backup.createdAt);
  return <div ref={overlay} tabIndex={-1} className="identify-overlay" role="dialog" aria-modal="true" aria-label={title}
    onClick={(event) => { if (event.target === event.currentTarget && !busy) onClose(); }}>
    <form className="panel identify-card dialog-split device-dialog restore-dialog" onSubmit={(event) => void submit(event)}>
      <div className="identify-head">
        <h2>{title}</h2>
        <button type="button" className="icon-button" aria-label={t("common.close")} disabled={busy} onClick={onClose}><X/></button>
      </div>
      <div className="dialog-body">
        {preview ? <>
          <p>{t("serverRestore.what", { when: from })}</p>
          {preview.sameServer ? <p>{t("serverRestore.accounts")}</p>
            : <p className="notice">{t("serverRestore.otherServer", { names: preview.administrators.join(", ") })}</p>}
          {preview.returning.length > 0 && <p>{t("serverRestore.returning", { names: preview.returning.join(", ") })}</p>}
          {preview.newer.length > 0 && <p>{t("serverRestore.newer", { names: preview.newer.join(", ") })}</p>}
          {preview.signInsLost && <p className="notice">{t("serverRestore.signInsLost")}</p>}
          <p>{t("serverRestore.safety")}</p>
          <label><span>{t("auth.currentPassword")}</span>
            <PasswordInput value={password} onChange={(event) => setPassword(event.target.value)} autoComplete="current-password" required autoFocus/></label>
          {session.twoFactor && <TwoFactorCodeField value={factor} onChange={setFactor} recovery={recovery} onRecoveryChange={setRecovery}/>}
        </> : !error && <p role="status">{t("serverRestore.checkingLong", { when: from })}</p>}
        {error && <p className="login-error" role="alert">{error}</p>}
      </div>
      <footer className="dialog-foot">
        <button type="button" disabled={busy} onClick={onClose}>{t(preview || !error ? "common.cancel" : "common.close")}</button>
        {(preview || !error) && <button type="submit" className="primary" disabled={!preview || busy || !password}>{t("serverRestore.go")}</button>}
      </footer>
    </form>
  </div>;
}

type End = { kind: "restored" | "failed"; text: string };

/** Follows a restore over the restart, when there is no server to ask. */
export function RestoreProgress({ started, onClose, onNews }: { started: InstanceBackupStatus; onClose(): void; onNews(status: InstanceBackupStatus): void }) {
  const news = useRef(onNews);
  news.current = onNews;
  const overlay = useRef<HTMLDivElement>(null);
  const [step, setStep] = useState<RestoreStep>(started.restore?.step ?? "checking");
  const [late, setLate] = useState(false);
  const [end, setEnd] = useState<End | null>(null);
  const before = useRef(started.lastRestore?.at);
  // Everything the page holds is from before the restore, so it starts anew.
  const leave = () => { if (end?.kind === "restored") window.location.reload(); else onClose(); };
  useDialogFocus(overlay, leave);
  useDialogViewport(overlay);

  useEffect(() => {
    if (end) return;
    let stopped = false;
    let timer = 0;
    let silentSince: number | undefined;
    const ask = async () => {
      try {
        const now = await api.backups(POLL_TIMEOUT_MS);
        if (stopped) return;
        silentSince = undefined;
        setLate(false);
        news.current(now);
        if (now.restore) setStep(now.restore.step);
        else if (now.lastRestore && now.lastRestore.at !== before.current) {
          const { outcome, backup } = now.lastRestore;
          const from = when(backup.createdAt);
          setEnd(outcome === "restored" ? { kind: "restored", text: t("serverRestore.done", { when: from }) }
            : { kind: "failed", text: t(outcome === "rolledBack" ? "serverRestore.rolledBack" : "serverRestore.notStarted", { when: from }) });
          return;
        } else {
          setEnd({ kind: "failed", text: restoreFailure(now) });
          return;
        }
      } catch (error) {
        if (stopped) return;
        // A backup of another server does not know this session.
        if (error instanceof ApiError && (error.status === 401 || error.status === 403)) { window.location.reload(); return; }
        setStep("restarting");
        silentSince ??= Date.now();
        if (Date.now() - silentSince >= NOT_BACK_MS) setLate(true);
      }
      timer = window.setTimeout(() => void ask(), POLL_MS);
    };
    timer = window.setTimeout(() => void ask(), POLL_MS);
    return () => { stopped = true; window.clearTimeout(timer); };
  }, [end]);

  const title = t("serverRestore.title");
  return <div ref={overlay} tabIndex={-1} className="identify-overlay" role="dialog" aria-modal="true" aria-label={title}>
    <div className="panel identify-card dialog-split device-dialog restore-dialog">
      <div className="identify-head">
        <h2>{title}</h2>
        <button type="button" className="icon-button" aria-label={t("common.close")} onClick={leave}><X/></button>
      </div>
      <div className="dialog-body">
        {end ? <p className={end.kind === "failed" ? "login-error" : undefined} role={end.kind === "failed" ? "alert" : "status"}>{end.text}</p> : <>
          <p role="status"><strong>{t(RESTORE_STEPS[step])}</strong></p>
          <p>{t("serverRestore.wait")}</p>
          {late && <p className="login-error" role="alert">{t("serverRestore.notBack")}</p>}
        </>}
      </div>
      {end && <footer className="dialog-foot">
        <button type="button" className="primary" onClick={leave}>{t(end.kind === "restored" ? "serverRestore.continue" : "common.close")}</button>
      </footer>}
    </div>
  </div>;
}
