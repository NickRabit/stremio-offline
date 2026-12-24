import { useEffect, useRef, useState } from "react";
import { Check, Copy, Eye, RefreshCw, Trash2, Tv } from "lucide-react";
import { api } from "./api";
import { copyText } from "./clipboard";
import { askConfirm } from "./confirm-dialog";
import { SettingsLoad, SettingsSectionHead } from "./settings-ui";
import { useI18n } from "./i18n";
import { TvAddonRevealDialog } from "./TvAddonRevealDialog";
import type { Session } from "./types";

const targetKey = (account: string, childId: string | null) => `${account}:${childId ?? "self"}`;

export function TvAddonSettings({ session, restricted = false, child, onNotify, onError, onRevealOpenChange, variant = "section" }: {
  session: Session;
  restricted?: boolean;
  child?: { id: string; username: string };
  onNotify: (message: string) => void;
  onError: (error: unknown) => void;
  onRevealOpenChange?: (open: boolean) => void;
  variant?: "section" | "embedded";
}) {
  const { t } = useI18n();
  const account = session.id ?? session.username;
  const [loaded, setLoaded] = useState<{ target: string; active: boolean } | null>(null);
  const [issued, setIssued] = useState<{ target: string; url: string } | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [revealing, setRevealing] = useState<string | null>(null);
  const generation = useRef(0);
  const childId = child?.id ?? null;
  const target = targetKey(account, childId);
  const currentTarget = useRef(target);
  currentTarget.current = target;

  // A parent that blocks its own Escape while the password dialog is up must hear it close,
  // also when this section disappears with the dialog still open.
  const revealOpen = revealing !== null;
  useEffect(() => {
    if (!revealOpen) return;
    onRevealOpenChange?.(true);
    return () => onRevealOpenChange?.(false);
  }, [onRevealOpenChange, revealOpen]);

  useEffect(() => {
    const request = ++generation.current;
    setLoaded(null);
    setFailed(false);
    setIssued(null);
    setCopied(false);
    setBusy(false);
    setRevealing(null);
    api.tvAddonInstallation(childId ?? undefined).then((state) => {
      if (request === generation.current && currentTarget.current === target) setLoaded({ target, active: state.active });
    }, (error) => {
      if (request !== generation.current || currentTarget.current !== target) return;
      setFailed(true);
      onError(error);
    });
    return () => { generation.current += 1; };
  }, [account, childId, attempt]);

  const change = async () => {
    const request = ++generation.current;
    const requestedTarget = target;
    setBusy(true);
    setCopied(false);
    try {
      const state = await api.issueTvAddonInstallation(childId ?? undefined);
      if (request === generation.current && currentTarget.current === requestedTarget) {
        setLoaded({ target: requestedTarget, active: state.active });
        setIssued({ target: requestedTarget, url: state.manifestUrl });
      }
    } catch (error) {
      if (request === generation.current && currentTarget.current === requestedTarget) onError(error);
    } finally {
      if (request === generation.current && currentTarget.current === requestedTarget) setBusy(false);
    }
  };

  const revoke = async () => {
    const request = ++generation.current;
    const requestedTarget = target;
    setBusy(true);
    setCopied(false);
    setIssued(null);
    try {
      const state = await api.revokeTvAddonInstallation(childId ?? undefined);
      if (request === generation.current && currentTarget.current === requestedTarget) setLoaded({ target: requestedTarget, active: state.active });
    } catch (error) {
      if (request === generation.current && currentTarget.current === requestedTarget) onError(error);
    } finally {
      if (request === generation.current && currentTarget.current === requestedTarget) setBusy(false);
    }
  };

  /** Every TV that has the link feels the change, so it is asked first; the answer counts only
   *  for the account it was asked about. */
  const confirmed = async (text: string, action: string, act: () => Promise<void>) => {
    const asked = generation.current;
    if (await askConfirm(text, action) && asked === generation.current) await act();
  };

  const manifestUrl = issued?.target === target ? issued.url : "";
  const active = loaded?.target === target ? loaded.active : null;

  const copy = async () => {
    if (!manifestUrl) return;
    try {
      await copyText(manifestUrl);
      setCopied(true);
      onNotify(t("tvAddon.copied"));
    } catch (error) { onError(error); }
  };

  const className = variant === "embedded"
    ? "user-edit-section tv-addon-child"
    : "panel settings-section credentials-section tv-addon-section";
  return <section className={className}>
    {variant === "section"
      ? <SettingsSectionHead icon={<Tv/>} title={t("tvAddon.title")} text={t("tvAddon.hint")}/>
      : <><h3>{t("tvAddon.title")}</h3><p>{t("users.tvAddonHint")}</p></>}
    {active === null ? <SettingsLoad failed={failed} onRetry={() => setAttempt((value) => value + 1)}/> : <p className={`credentials-status ${active ? "" : "muted"}`} role="status">
      {active ? t("tvAddon.active", { account: child?.username ?? session.username }) : t("tvAddon.inactive")}
    </p>}
    {manifestUrl && <div className="credentials-row">
      <label className="credentials-field">
        <span>{t("tvAddon.manifestUrl")}</span>
        <input readOnly value={manifestUrl} aria-label={t("tvAddon.manifestUrl")} spellCheck={false}
          onFocus={(event) => event.currentTarget.select()} onClick={(event) => event.currentTarget.select()}/>
      </label>
      <div className="setting-actions">
        <button type="button" onClick={() => void copy()}>{copied ? <Check/> : <Copy/>}{copied ? t("tvAddon.copied") : t("common.copy")}</button>
      </div>
    </div>}
    <div className="setting-actions">
      {!active && <button type="button" className="primary" disabled={restricted || busy || active === null} onClick={() => void change()}>{t("tvAddon.install")}</button>}
      {active && !manifestUrl && <button type="button" className="primary" disabled={restricted || busy} onClick={() => setRevealing(target)}><Eye/> {t("tvAddon.reveal")}</button>}
      {active && <button type="button" className={manifestUrl ? "primary" : undefined} disabled={restricted || busy} onClick={() => void confirmed(t("tvAddon.rotateConfirm"), t("tvAddon.rotate"), change)}><RefreshCw/> {t("tvAddon.rotate")}</button>}
      {active && <button type="button" className="danger" disabled={restricted || busy} onClick={() => void confirmed(t("tvAddon.revokeConfirm"), t("tvAddon.revoke"), revoke)}><Trash2/> {t("tvAddon.revoke")}</button>}
    </div>
    <small className="setting-note">{t("tvAddon.synced")}</small>
    {revealing === target && <TvAddonRevealDialog session={session} childId={childId ?? undefined}
      onClose={() => setRevealing(null)}
      onRevealed={(url) => {
        if (currentTarget.current !== target) return;
        setRevealing(null);
        setCopied(false);
        setIssued({ target, url });
      }}/>}
  </section>;
}
