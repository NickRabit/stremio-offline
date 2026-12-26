import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { Database, Download, FileJson, Upload, X } from "lucide-react";
import { api, ApiError, describeError } from "./api";
import { askConfirm } from "./confirm-dialog";
import { useDialogFocus } from "./dialog-focus";
import { useDialogViewport } from "./dialog-viewport";
import { t } from "./i18n";
import { bytes, SettingControl, SettingsLoad, SettingsSectionHead } from "./settings-ui";
import { SettingsImportDialog } from "./SettingsImportDialog";
import { BackupDownloadDialog, BackupUploadDialog } from "./BackupFile";
import { BackupList, LastRestoreNote, RESTORE_STEPS, RestoreDialog, RestoreProgress, restoreFailure, when } from "./BackupRestore";
import type { BackupSchedule, InstanceBackup, InstanceBackupStatus, Session, SettingsImportPreview } from "./types";

const RUNNING_POLL_MS = 2_000;
const PASSWORD_MIN = 8;
const PASSWORD_MAX = 1024;
const ENCRYPTED_FORMAT = "stremio-offline-settings-encrypted";
const REDACTED_FORMAT = "stremio-offline-settings-redacted";
type ExportKind = "plain" | "encrypted" | "redacted";

const isEncrypted = (value: unknown) => (value as { format?: unknown } | null)?.format === ENCRYPTED_FORMAT;

/** Copies of the whole server, taken by the server itself while it runs. */
export function ServerBackupSettings({ session, onError }: { session: Session; onError(error: unknown): void }) {
  const [status, setStatus] = useState<InstanceBackupStatus | null>(null);
  const [busy, setBusy] = useState(true);
  const [chosen, setChosen] = useState<InstanceBackup | null>(null);
  const [taken, setTaken] = useState<InstanceBackup | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [added, setAdded] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const [followed, setFollowed] = useState<InstanceBackupStatus | null>(null);
  const report = useRef(onError);
  report.current = onError;
  const act = useCallback(async (request: () => Promise<InstanceBackupStatus>) => {
    setBusy(true);
    setAdded(false);
    try { setStatus(await request()); } catch (error) { report.current(error); } finally { setBusy(false); }
  }, []);
  useEffect(() => { void act(() => api.backups()); }, [act]);
  useEffect(() => {
    if (followed || (!status?.running && !status?.restore)) return;
    // A dropped answer must not leave the page saying "running" for good.
    const timer = window.setTimeout(() => {
      void api.backups().then((next) => {
        // The dialog that would have started the page anew was closed.
        if (status.restore && next.lastRestore?.outcome === "restored" && next.lastRestore.at !== status.lastRestore?.at) window.location.reload();
        else setStatus(next);
      }, (error: unknown) => {
        if (status.restore && error instanceof ApiError && error.status === 401) window.location.reload();
        else setStatus((current) => current && { ...current });
      });
    }, RUNNING_POLL_MS);
    return () => window.clearTimeout(timer);
  }, [status, followed]);
  const last = status?.backups.find((backup) => !backup.beforeRestore && !backup.uploaded);
  const lost = !status && !busy;
  return <section className="panel settings-section backup-section server-backup-section">
    <SettingsSectionHead icon={<Database/>} title={t("serverBackup.title")} text={t("serverBackup.text")}/>
    <p>{t("serverBackup.body", { count: status?.kept ?? 4 })}</p>
    <SettingControl title={t("serverBackup.schedule")}>
      <select aria-label={t("serverBackup.schedule")} disabled={!status || busy} value={status?.schedule ?? "weekly"}
        onChange={(event) => { const schedule = event.target.value as BackupSchedule; void act(() => api.setBackupSchedule(schedule)); }}>
        <option value="off">{t("serverBackup.off")}</option>
        <option value="daily">{t("serverBackup.daily")}</option>
        <option value="weekly">{t("serverBackup.weekly")}</option>
      </select>
    </SettingControl>
    {status && (status.restore || status.running || last || !status.backups.length) && <p role="status">{status.restore ? t(RESTORE_STEPS[status.restore.step]) : status.running ? t("serverBackup.running")
      : last ? t("serverBackup.last", { when: when(last.createdAt), size: bytes(last.bytes) })
        : t("serverBackup.none")}</p>}
    {status?.failedAt && !status.running && <p className="login-error" role="alert">{t("serverBackup.failed", { when: when(status.failedAt) })}</p>}
    {status?.restoreFailed && !status.restore ? <p className="login-error" role="alert">{restoreFailure(status)}</p> : <LastRestoreNote last={status?.lastRestore}/>}
    {status && <BackupList backups={status.backups} disabled={busy || status.running || Boolean(status.restore)} onRestore={setChosen} onDownload={setTaken}/>}
    {added && <p role="status">{t("backupFile.uploaded")}</p>}
    {status && <p className="server-backup-folder">{t("serverBackup.folder", { folder: status.folder })}</p>}
    <p className="notice">{t("serverBackup.warning")}</p>
    {lost ? <SettingsLoad failed onRetry={() => void act(() => api.backups())}/> : <div className="setting-actions"><button disabled={!status || busy || status.running || Boolean(status.restore)} onClick={() => void act(api.createBackup)}><Database/> {t("serverBackup.now")}</button>
      <button disabled={!status || busy || Boolean(status.restore)} onClick={() => picker.current?.click()}><Upload/> {t("backupFile.fromFile")}</button>
      <input ref={picker} className="file-input" type="file" aria-label={t("backupFile.fromFile")} onChange={(event) => {
        const [picked] = event.target.files ?? [];
        event.target.value = "";
        if (picked) { setAdded(false); setFile(picked); }
      }}/></div>}
    {taken && <BackupDownloadDialog backup={taken} session={session} onClose={() => setTaken(null)}/>}
    {file && <BackupUploadDialog file={file} onClose={() => setFile(null)} onUploaded={(next) => { setFile(null); setStatus(next); setAdded(true); }}/>}
    {chosen && <RestoreDialog key={chosen.name} backup={chosen} session={session} onClose={() => setChosen(null)}
      onStarted={(started) => { setChosen(null); setAdded(false); setStatus(started); setFollowed(started); }}/>}
    {followed && <RestoreProgress started={followed} onClose={() => setFollowed(null)} onNews={setStatus}/>}
  </section>;
}

function BackupPasswordDialog({ error, onClose, onSubmit }: { error: string; onClose(): void; onSubmit(password: string): void }) {
  const overlay = useRef<HTMLDivElement>(null);
  const [password, setPassword] = useState("");
  useDialogFocus(overlay, onClose);
  useDialogViewport(overlay);
  const submit = (event: FormEvent) => { event.preventDefault(); if (password) onSubmit(password); };
  const title = t("settings.importPasswordTitle");
  return <div ref={overlay} tabIndex={-1} className="identify-overlay" role="dialog" aria-modal="true" aria-label={title}
    onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <form className="panel identify-card dialog-split device-dialog" onSubmit={submit}>
      <div className="identify-head">
        <h2>{title}</h2>
        <button type="button" className="icon-button" aria-label={t("common.close")} onClick={onClose}><X/></button>
      </div>
      <div className="dialog-body">
        <label><span>{t("settings.importPasswordLabel")}</span>
          <input type="password" autoComplete="off" autoFocus value={password} onChange={(event) => setPassword(event.target.value)}/></label>
        {error && <p className="login-error" role="alert">{error}</p>}
      </div>
      <footer className="dialog-foot">
        <button type="button" onClick={onClose}>{t("common.cancel")}</button>
        <button type="submit" className="primary" disabled={!password}>{t("settings.importPasswordSubmit")}</button>
      </footer>
    </form>
  </div>;
}

/** The settings as a file: readable, locked with a password, or stripped for sharing. */
export function SettingsBackupSection({ onImported, onNotify, onError }: {
  onImported(backup: unknown, skipMissing?: boolean): Promise<string | undefined>;
  onNotify(text: string): void;
  onError(error: unknown): void;
}) {
  const importInput = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [kind, setKind] = useState<ExportKind>("plain");
  const [password, setPassword] = useState("");
  const [asked, setAsked] = useState<{ error: string; answer(password?: string): void } | null>(null);
  const [reviewed, setReviewed] = useState<{ preview: SettingsImportPreview; answer(go: boolean): void } | null>(null);
  const [reading, setReading] = useState(false);
  const here = useRef(true);
  useEffect(() => { here.current = true; return () => { here.current = false; }; }, []);

  const exportSettings = async () => {
    setBusy(true);
    try {
      const backup = kind === "encrypted" ? await api.exportEncryptedSettings(password)
        : kind === "redacted" ? await api.exportRedactedSettings()
          : await api.exportSettings();
      // A server that knows nothing of the kind chosen would answer with the readable export,
      // and that must not be saved under a name that says it is safe to share.
      const expected = kind === "encrypted" ? ENCRYPTED_FORMAT : kind === "redacted" ? REDACTED_FORMAT : undefined;
      if (expected && (backup as { format?: unknown }).format !== expected) throw new Error(t("err.backupFormat"));
      const url = URL.createObjectURL(new Blob([JSON.stringify(backup, null, 2)], { type: "application/json" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = `stremio-offline-settings${kind === "plain" ? "" : `-${kind}`}-${new Date().toISOString().slice(0, 10)}.json`;
      link.click();
      URL.revokeObjectURL(url);
      setPassword("");
      onNotify(t("settings.exported"));
    } catch (error) { onError(error); }
    finally { setBusy(false); }
  };

  const review = async (backup: unknown): Promise<SettingsImportPreview | null> => {
    setReading(true);
    const preview = await api.previewSettingsImport(backup).catch((error: unknown) => {
      // A server older than the preview still gets the plain question; it answers a big file with 413.
      if (error instanceof ApiError && (error.status === 404 || error.status === 413)) return undefined;
      throw error;
    }).finally(() => setReading(false));
    if (!here.current) return null;
    if (!preview) {
      return await askConfirm(t("settings.importConfirm"), t("settings.import"))
        ? { settings: [], addons: { added: [], removed: [], changed: [], reordered: false }, missing: [], newRules: 0 } : null;
    }
    return new Promise((resolve) => {
      setReviewed({ preview, answer: (go) => { setReviewed(null); resolve(go ? preview : null); } });
    });
  };
  /** `null` means the person looked and left it. */
  const restore = async (backup: unknown) => {
    const preview = await review(backup);
    return preview && apply(backup, preview.missing.join(", "));
  };
  const apply = (backup: unknown, leftOut: string) => onImported(backup).catch(async (error: unknown) => {
    // One dead addon must not hold everything else back; without it is still the person's call.
    if (!(error instanceof ApiError) || error.messageKey !== "err.backupAddonLoad") throw error;
    const addons = String(error.vars?.addons ?? "");
    if (addons && addons === leftOut) return onImported(backup, true);
    // Somebody who has gone elsewhere is told, not asked over another page.
    if (!here.current) throw error;
    if (!await askConfirm(t("settings.importWithoutConfirm", { addons }), t("settings.import"), false)) throw error;
    return onImported(backup, true);
  });
  const askPassword = (error: string) => new Promise<string | undefined>((resolve) => {
    setAsked({ error, answer: (given) => { setAsked(null); resolve(given); } });
  });
  /** Asks until the password fits. `null` means the person gave up. */
  const restoreEncrypted = async (backup: unknown) => {
    for (let refused = ""; ;) {
      const given = await askPassword(refused);
      if (given === undefined) return null;
      try {
        return await restore({ backup, password: given });
      } catch (error) {
        if (!(error instanceof ApiError) || error.messageKey !== "err.backupPasswordWrong" || !here.current) throw error;
        refused = describeError(error);
      }
    }
  };

  const importSettings = async (file?: File) => {
    if (!file) return;
    if (importInput.current) importInput.current.value = "";
    setBusy(true);
    try {
      let backup: unknown;
      try { backup = JSON.parse(await file.text()); }
      catch { throw new Error(t("settings.importNotJson")); }
      const remapped = isEncrypted(backup) ? await restoreEncrypted(backup) : await restore(backup);
      if (remapped !== null) onNotify([t("settings.imported"), remapped].filter(Boolean).join(" "));
    } catch (error) { onError(error); }
    finally { setBusy(false); }
  };

  return <section className="panel settings-section backup-section settings-backup-section">
    <SettingsSectionHead icon={<FileJson/>} title={t("settings.backupTitle")} text={t("settings.backupText")}/>
    <p>{t("settings.backupBody")}</p>
    <p>{t("settings.backupRemote")}</p>
    <SettingControl title={t("settings.exportKind")}>
      <select aria-label={t("settings.exportKind")} disabled={busy} value={kind} onChange={(event) => setKind(event.target.value as ExportKind)}>
        <option value="plain">{t("settings.exportKind.plain")}</option>
        <option value="encrypted">{t("settings.exportKind.encrypted")}</option>
        <option value="redacted">{t("settings.exportKind.redacted")}</option>
      </select>
    </SettingControl>
    {kind === "encrypted" && <SettingControl title={t("settings.exportPassword")} text={t("err.backupPasswordShort", { count: PASSWORD_MIN })}>
      <input type="password" autoComplete="new-password" maxLength={PASSWORD_MAX} aria-label={t("settings.exportPassword")} disabled={busy} value={password} onChange={(event) => setPassword(event.target.value)}/>
    </SettingControl>}
    <p className="notice">{t(kind === "plain" ? "settings.backupWarning" : kind === "encrypted" ? "settings.exportEncryptedHint" : "settings.exportRedactedHint")}</p>
    <div className="setting-actions">
      <button disabled={busy || (kind === "encrypted" && password.length < PASSWORD_MIN)} onClick={() => void exportSettings()}><Download/> {t("settings.export")}</button>
      <button disabled={busy} onClick={() => importInput.current?.click()}><Upload/> {t("settings.import")}</button>
      <input ref={importInput} className="file-input" type="file" accept="application/json,.json" aria-label={t("settings.pickBackup")} onChange={(event) => void importSettings(event.target.files?.[0])}/>
    </div>
    {reading && <p role="status">{t("settings.importPreviewReading")}</p>}
    {reviewed && <SettingsImportDialog preview={reviewed.preview} onClose={() => reviewed.answer(false)} onImport={() => reviewed.answer(true)}/>}
    {asked && <BackupPasswordDialog key={asked.error} error={asked.error} onClose={() => asked.answer()} onSubmit={(given) => asked.answer(given)}/>}
  </section>;
}
