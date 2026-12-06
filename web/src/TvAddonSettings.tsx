import { useEffect, useRef, useState } from "react";
import { Check, Copy, Eye, RefreshCw, Trash2, Tv } from "lucide-react";
import { api } from "./api";
import { copyText } from "./clipboard";
import { SettingControl, SettingsSectionHead } from "./settings-ui";
import { useI18n } from "./i18n";
import { TvAddonRevealDialog } from "./TvAddonRevealDialog";
import type { Session, UserAccount } from "./types";

const targetKey = (account: string, childId: string | null) => `${account}:${childId ?? "self"}`;

export function TvAddonSettings({ session, restricted = false, onNotify, onError }: {
  session: Session;
  restricted?: boolean;
  onNotify: (message: string) => void;
  onError: (error: unknown) => void;
}) {
  const { t } = useI18n();
  const admin = session.role === "admin";
  const account = session.id ?? session.username;
  const [children, setChildren] = useState<UserAccount[]>([]);
  const [selection, setSelection] = useState<{ account: string; childId: string | null }>({ account, childId: null });
  const [loaded, setLoaded] = useState<{ target: string; active: boolean } | null>(null);
  const [issued, setIssued] = useState<{ target: string; url: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [revealing, setRevealing] = useState<string | null>(null);
  const generation = useRef(0);
  const childId = selection.account === account ? selection.childId : null;
  const target = targetKey(account, childId);
  const currentTarget = useRef(target);
  currentTarget.current = target;

  useEffect(() => {
    setSelection((current) => current.account === account ? current : { account, childId: null });
  }, [account]);

  useEffect(() => {
    if (!admin) {
      setChildren([]);
      return;
    }
    let alive = true;
    api.users().then((accounts) => {
      if (alive) setChildren(accounts.filter((candidate) => candidate.child && candidate.role === "user" && !candidate.disabled));
    }, (error) => { if (alive) onError(error); });
    return () => { alive = false; };
  }, [admin, account]);

  useEffect(() => {
    const request = ++generation.current;
    setLoaded(null);
    setIssued(null);
    setCopied(false);
    setBusy(false);
    setRevealing(null);
    api.tvAddonInstallation(childId ?? undefined).then((state) => {
      if (request === generation.current && currentTarget.current === target) setLoaded({ target, active: state.active });
    }, (error) => {
      if (request === generation.current && currentTarget.current === target) onError(error);
    });
    return () => {
      if (request === generation.current) generation.current += 1;
    };
  }, [account, childId]);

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

  const manifestUrl = issued?.target === target ? issued.url : "";
  const active = loaded?.target === target ? loaded.active : null;
  const selectedChild = children.find((account) => account.id === childId);

  const copy = async () => {
    if (!manifestUrl) return;
    try {
      await copyText(manifestUrl);
      setCopied(true);
      onNotify(t("tvAddon.copied"));
    } catch (error) { onError(error); }
  };

  return <section className="panel settings-section credentials-section tv-addon-section">
    <SettingsSectionHead icon={<Tv/>} title={t("tvAddon.title")} text={t("tvAddon.hint")}/>
    {admin && children.length > 0 && <SettingControl title={t("tvAddon.account")} text={t("tvAddon.accountHint")}>
      <select aria-label={t("tvAddon.account")} disabled={restricted || busy} value={childId ?? ""} onChange={(event) => setSelection({ account, childId: event.target.value || null })}>
        <option value="">{t("tvAddon.self", { username: session.username })}</option>
        {children.map((account) => <option key={account.id} value={account.id}>{account.username}</option>)}
      </select>
    </SettingControl>}
    <p className={`credentials-status ${active ? "" : "muted"}`} role="status">
      {active === null ? t("common.loading") : active ? t("tvAddon.active", { account: selectedChild?.username ?? session.username }) : t("tvAddon.inactive")}
    </p>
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
      {active && <button type="button" className={manifestUrl ? "primary" : undefined} disabled={restricted || busy} onClick={() => void change()}><RefreshCw/> {t("tvAddon.rotate")}</button>}
      {active && <button type="button" className="danger" disabled={restricted || busy} onClick={() => void revoke()}><Trash2/> {t("tvAddon.revoke")}</button>}
    </div>
    <small className="setting-note">{t("tvAddon.synced")}</small>
    {revealing === target && <TvAddonRevealDialog session={session} childId={childId ?? undefined}
      onClose={() => setRevealing(null)}
      onRevealed={(url) => {
        setRevealing(null);
        if (currentTarget.current !== target) return;
        setCopied(false);
        setIssued({ target, url });
      }}/>}
  </section>;
}
