import { PasswordInput } from "./PasswordInput";
import { useCallback, useEffect, useRef, useState } from "react";
import { Bell } from "lucide-react";
import { api, ApiError } from "./api";
import { copyText } from "./clipboard";
import { askConfirm } from "./confirm-dialog";
import { t } from "./i18n";
import {
  currentSubscription,
  endpointId,
  pushSupport,
  subscribeThisBrowser,
  unsubscribeThisBrowser,
} from "./push-subscription";
import { SettingsLoad, SettingControl, SettingsSectionHead } from "./settings-ui";
import type {
  NotificationAdminView,
  NotificationDestination,
  NotificationKind,
  NotificationSettingsView,
} from "./types";
import { useUnsavedDraft } from "./unsaved-drafts";

type AccountProps = {
  restricted?: boolean;
  onNotify: (message: string) => void;
  onError: (error: unknown) => void;
};

const EVENT_OPTIONS = [
  { key: "episodeReleased", kind: "episode.released" },
  { key: "episodeDownloaded", kind: "episode.downloaded" },
  { key: "downloadCompleted", kind: "download.completed" },
  { key: "downloadFailed", kind: "download.failed" },
  { key: "followAttention", kind: "follow.attention" },
  { key: "queueFinished", kind: "queue.finished" },
] as const;

const DEFAULT_QUIET = { from: "22:00", to: "07:00" };

/** The origin a token is meant for, compared by the server with the address it holds now. */
const originOf = (server: string): string => {
  if (server === "") return "";
  try { return new URL(server).origin; } catch { return server; }
};

/** The latest callback without making it a load dependency: a parent that renders again with a
 *  new function must not reload the section and throw away what is being typed. */
function useLatest<T>(value: T) {
  const ref = useRef(value);
  ref.current = value;
  return ref;
}

export function NotificationSettings({ restricted = false, onNotify, onError }: AccountProps) {
  const [view, setView] = useState<NotificationSettingsView | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const [browserEndpoint, setBrowserEndpoint] = useState<string | null>(null);
  const [browserSubscriptionEndpoint, setBrowserSubscriptionEndpoint] = useState<string | null>(null);
  const [browserChecked, setBrowserChecked] = useState(false);
  const [quietTimes, setQuietTimes] = useState(DEFAULT_QUIET);
  const reportError = useLatest(onError);

  useEffect(() => {
    if (restricted) return;
    let active = true;
    setFailed(false);
    void api.notificationSettings().then(
      (next) => { if (active) setView(next); },
      (error) => { if (active) { setFailed(true); reportError.current(error); } },
    );
    return () => { active = false; };
  }, [attempt, reportError, restricted]);

  useEffect(() => {
    if (view?.prefs.quiet) setQuietTimes(view.prefs.quiet);
  }, [view?.prefs.quiet?.from, view?.prefs.quiet?.to]);

  useEffect(() => {
    let active = true;
    setBrowserChecked(false);
    if (!view?.channels.push || pushSupport() !== "supported") {
      setBrowserEndpoint(null);
      setBrowserSubscriptionEndpoint(null);
      setBrowserChecked(true);
      return () => { active = false; };
    }
    void currentSubscription().then(
      async (subscription) => {
        const id = subscription ? await endpointId(subscription.endpoint) : null;
        if (active) {
          setBrowserEndpoint(id);
          setBrowserSubscriptionEndpoint(subscription?.endpoint ?? null);
          setBrowserChecked(true);
        }
      },
      () => {
        if (active) {
          setBrowserEndpoint(null);
          setBrowserSubscriptionEndpoint(null);
          setBrowserChecked(true);
        }
      },
    );
    return () => { active = false; };
  }, [view?.channels.push]);

  if (restricted) return null;
  if (!view) return <section className="panel settings-section">
    <SettingsLoad failed={failed} onRetry={() => setAttempt((count) => count + 1)}/>
  </section>;

  const ntfy = view.destinations.find((destination) => destination.kind === "ntfy");
  const showNtfy = view.channels.ntfy || Boolean(ntfy);
  const browser = view.destinations.find((destination) =>
    destination.kind === "push" && destination.endpointId === browserEndpoint);
  const support = pushSupport();
  const updateSettings = async (patch: Parameters<typeof api.updateNotificationSettings>[0]) => {
    setBusy(true);
    try { setView(await api.updateNotificationSettings(patch)); return true; }
    catch (error) { onError(error); return false; }
    finally { setBusy(false); }
  };
  const replaceView = async (request: () => Promise<NotificationSettingsView>) => {
    setBusy(true);
    try { setView(await request()); }
    catch (error) { onError(error); }
    finally { setBusy(false); }
  };
  const setEvent = (kind: NotificationKind, enabled: boolean) => {
    void updateSettings({ events: { [kind]: enabled } });
  };
  const setQueueHalted = (enabled: boolean) => {
    void updateSettings({ events: { "queue.halted": enabled, "queue.resumed": enabled } });
  };
  const changeQuiet = (value: "on" | "off") => {
    if (value === "off") {
      void updateSettings({ quiet: null });
      return;
    }
    setQuietTimes(DEFAULT_QUIET);
    void updateSettings({ quiet: DEFAULT_QUIET });
  };
  const changeQuietTime = async (field: "from" | "to", value: string) => {
    // Built from what the server confirmed, so a field whose save failed never rides along.
    const confirmed = view.prefs.quiet ?? DEFAULT_QUIET;
    const next = { ...confirmed, [field]: value };
    if (!value || next.from === next.to) {
      setQuietTimes(confirmed);
      return;
    }
    setQuietTimes(next);
    if (!await updateSettings({ quiet: next })) setQuietTimes(confirmed);
  };
  const copyAddress = async (destination: NotificationDestination) => {
    try {
      await copyText(destination.subscribeUrl ?? destination.topic ?? "");
      onNotify(t("notifySettings.copied"));
    } catch (error) { onError(error); }
  };
  const testDestination = async (destination: NotificationDestination) => {
    setBusy(true);
    try {
      const result = await api.testNotificationDestination(destination.id);
      onNotify(t(result.ok ? "notifySettings.testSent" : "notifySettings.testFailed"));
      // A refused test may have switched the destination off; show what the server now holds.
      if (!result.ok) setView(await api.notificationSettings());
    } catch (error) { onError(error); }
    finally { setBusy(false); }
  };
  const regenerate = async (destination: NotificationDestination) => {
    if (!await askConfirm(t("notifySettings.regenerateConfirm"), t("notifySettings.regenerate"))) return;
    void replaceView(api.setUpNtfy);
  };
  const remove = async (destination: NotificationDestination) => {
    if (!await askConfirm(t("notifySettings.removeConfirm"), t("common.remove"))) return;
    void replaceView(() => api.removeNotificationDestination(destination.id));
  };
  const enableBrowser = async () => {
    if (!view.vapidPublicKey) return;
    setBusy(true);
    try {
      const subscription = await subscribeThisBrowser(view.vapidPublicKey);
      const json = subscription.toJSON();
      if (!json.keys?.p256dh || !json.keys.auth) throw new Error();
      const next = await api.savePush({
        endpoint: subscription.endpoint,
        keys: { p256dh: json.keys.p256dh, auth: json.keys.auth },
      });
      setView(next);
      setBrowserEndpoint(await endpointId(subscription.endpoint));
      setBrowserSubscriptionEndpoint(subscription.endpoint);
    } catch (error) {
      onError(error);
    } finally {
      setBusy(false);
    }
  };
  const disableBrowser = async () => {
    if (!browserEndpoint || !browserSubscriptionEndpoint) return;
    setBusy(true);
    // Either side alone ends the notifications; only when neither let go are they still on.
    let off = false;
    try {
      setView(await api.removePush(browserSubscriptionEndpoint));
      off = true;
    } catch (error) {
      onError(error);
    }
    try { await unsubscribeThisBrowser(); off = true; } catch { /* the server side may be removed already */ }
    if (off) {
      setBrowserEndpoint(null);
      setBrowserSubscriptionEndpoint(null);
    }
    setBusy(false);
  };

  return <section className="panel settings-section notification-section">
    <SettingsSectionHead icon={<Bell/>} title={t("notifySettings.title")} text={t("notifySettings.text")}/>
    {!view.available
      ? <p className="notice">{t("err.notificationsUnavailable")}</p>
      : <>
        {!view.channels.ntfy && !view.channels.push && <p className="credentials-status muted">{t("notifySettings.noChannel")}</p>}
        <fieldset className="rules-fieldset notification-events">
          <legend>{t("notifySettings.events")}</legend>
          {EVENT_OPTIONS.map((option) => <label className="rules-check" key={option.kind}>
            <input
              type="checkbox"
              aria-label={t(`notifySettings.event.${option.key}`)}
              checked={view.prefs.events[option.kind]}
              disabled={busy}
              onChange={(event) => setEvent(option.kind, event.target.checked)}
            />
            <span>{t(`notifySettings.event.${option.key}`)}</span>
          </label>)}
          {view.admin && <label className="rules-check">
            <input
              type="checkbox"
              aria-label={t("notifySettings.event.queueHalted")}
              checked={view.prefs.events["queue.halted"]}
              disabled={busy}
              onChange={(event) => setQueueHalted(event.target.checked)}
            />
            <span>{t("notifySettings.event.queueHalted")}</span>
          </label>}
          {view.admin && <>
            {([
              { kind: "backup.failed", key: "backupFailed" },
              { kind: "security.signInBan", key: "signInBan" },
              { kind: "security.signInBurst", key: "signInBurst" },
              { kind: "security.newAdminAddress", key: "newAdminAddress" },
            ] as const).map((option) => <label className="rules-check" key={option.kind}>
              <input
                type="checkbox"
                aria-label={t(`notifySettings.event.${option.key}`)}
                checked={view.prefs.events[option.kind]}
                disabled={busy}
                onChange={(event) => setEvent(option.kind, event.target.checked)}
              />
              <span>{t(`notifySettings.event.${option.key}`)}</span>
            </label>)}
          </>}
          {view.admin && <>
            <label className="rules-check">
              <input type="checkbox" aria-label={t("notifySettings.event.security")} checked disabled/>
              <span>{t("notifySettings.event.security")}</span>
            </label>
            <small className="setting-note">{t("notifySettings.securityHint")}</small>
          </>}
          {view.admin && <>
            <label className="rules-check">
              <input
                type="checkbox"
                aria-label={t("notifySettings.allAccounts")}
                checked={view.prefs.allAccounts}
                disabled={busy}
                onChange={(event) => void updateSettings({ allAccounts: event.target.checked })}
              />
              <span>{t("notifySettings.allAccounts")}</span>
            </label>
            <small className="setting-note">{t("notifySettings.allAccountsHint")}</small>
          </>}
        </fieldset>
        <SettingControl title={t("notifySettings.quiet")} text={t("notifySettings.quietHint")}>
          <div className="download-window-setting">
            <select
              aria-label={t("notifySettings.quiet")}
              value={view.prefs.quiet ? "on" : "off"}
              disabled={busy}
              onChange={(event) => changeQuiet(event.target.value as "on" | "off")}
            >
              <option value="on">{t("notifySettings.quietOn")}</option>
              <option value="off">{t("notifySettings.quietOff")}</option>
            </select>
            {view.prefs.quiet && <div className="download-window-times">
              <input
                type="time"
                aria-label={t("notifySettings.quietFrom")}
                value={quietTimes.from}
                disabled={busy}
                onChange={(event) => void changeQuietTime("from", event.target.value)}
              />
              <input
                type="time"
                aria-label={t("notifySettings.quietTo")}
                value={quietTimes.to}
                disabled={busy}
                onChange={(event) => void changeQuietTime("to", event.target.value)}
              />
            </div>}
          </div>
        </SettingControl>
        {view.channels.push && support !== "desktopApp" && <div>
          <h3>{t("notifySettings.browserTitle")}</h3>
          <p className="setting-note">{t("notifySettings.browserHint")}</p>
          {support === "unsupported" && <p className="setting-note">{t("notifySettings.browserUnsupported")}</p>}
          {support === "homeScreen" && <p className="setting-note">{t("notifySettings.browserHomeScreen")}</p>}
          {support === "supported" && Notification.permission === "denied" && <p className="setting-note">{t("notifySettings.browserBlocked")}</p>}
          {support === "supported" && Notification.permission !== "denied" && browserChecked && (
            browser ? <>
              <SettingControl title={t("notifySettings.detail")} text={t("notifySettings.browserDetailHint")}>
                <select
                  aria-label={t("notifySettings.detail")}
                  value={browser.detail}
                  disabled={busy}
                  onChange={(event) => void replaceView(() => api.updateNotificationDestination(browser.id, {
                    detail: event.target.value as NotificationDestination["detail"],
                  }))}
                >
                  <option value="titles">{t("notifySettings.detailTitles")}</option>
                  <option value="plain">{t("notifySettings.detailPlain")}</option>
                </select>
              </SettingControl>
              <div className="setting-actions">
                <button disabled={busy} onClick={() => void testDestination(browser)}>{t("notifySettings.test")}</button>
                <button className="danger" disabled={busy} onClick={() => void disableBrowser()}>{t("notifySettings.browserOff")}</button>
              </div>
            </> : <div className="setting-actions">
              <button className="primary" disabled={busy} onClick={() => void enableBrowser()}>{t("notifySettings.browserOn")}</button>
            </div>
          )}
        </div>}
        {showNtfy && <div>
          <h3>{t("notifySettings.ntfyTitle")}</h3>
          {!ntfy
            ? <button className="primary" disabled={busy} onClick={() => void replaceView(api.setUpNtfy)}>{t("notifySettings.ntfySetUp")}</button>
            : <>
              {ntfy.disabledReason && <p className="notice">{t("notifySettings.disabled")}</p>}
              <p className="setting-note">{t("notifySettings.ntfyHint")}</p>
              <div className="credentials-row">
                <div className="credentials-field">
                  <span>{t("notifySettings.address")}</span>
                  <code className="notification-address">{ntfy.subscribeUrl ?? ntfy.topic}</code>
                </div>
                <div className="setting-actions">
                  <button disabled={busy} onClick={() => void copyAddress(ntfy)}>{t("common.copy")}</button>
                </div>
              </div>
              <SettingControl title={t("notifySettings.detail")} text={t("notifySettings.detailHint")}>
                <select
                  aria-label={t("notifySettings.detail")}
                  value={ntfy.detail}
                  disabled={busy}
                  onChange={(event) => void replaceView(() => api.updateNotificationDestination(ntfy.id, {
                    detail: event.target.value as NotificationDestination["detail"],
                  }))}
                >
                  <option value="titles">{t("notifySettings.detailTitles")}</option>
                  <option value="plain">{t("notifySettings.detailPlain")}</option>
                </select>
              </SettingControl>
              <div className="setting-actions">
                <button disabled={busy} onClick={() => void testDestination(ntfy)}>{t("notifySettings.test")}</button>
                <button disabled={busy} onClick={() => regenerate(ntfy)}>{t("notifySettings.regenerate")}</button>
                <button className="danger" disabled={busy} onClick={() => remove(ntfy)}>{t("common.remove")}</button>
              </div>
            </>}
        </div>}
      </>}
  </section>;
}

export function NotificationChannelSettings({ restricted = false, onNotify, onError }: AccountProps) {
  const [view, setView] = useState<NotificationAdminView | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  // null while nothing is typed: the field then shows the address the server confirmed.
  const [serverDraft, setServerDraft] = useState<string | null>(null);
  const [tokenDraft, setTokenDraft] = useState<{ value: string; origin: string } | null>(null);
  const token = tokenDraft?.value ?? "";
  const acceptView = useCallback((next: NotificationAdminView) => {
    const origin = originOf(next.ntfy.server);
    setTokenDraft((draft) => draft?.origin === origin ? draft : null);
    setView(next);
  }, []);
  const reportError = useLatest(onError);
  useUnsavedDraft(token.trim() !== "", token);
  useUnsavedDraft(serverDraft !== null && serverDraft.trim() !== (view?.ntfy.server ?? ""), serverDraft ?? "");

  useEffect(() => {
    if (restricted) return;
    let active = true;
    setFailed(false);
    void api.notificationAdmin().then(
      (next) => { if (active) acceptView(next); },
      (error) => { if (active) { setFailed(true); reportError.current(error); } },
    );
    return () => { active = false; };
  }, [acceptView, attempt, reportError, restricted]);

  if (restricted) return null;
  if (!view) return <section className="panel settings-section">
    <SettingsLoad failed={failed} onRetry={() => setAttempt((count) => count + 1)}/>
  </section>;

  const server = serverDraft ?? view.ntfy.server;
  const save = async (patch: Parameters<typeof api.updateNotificationAdmin>[0]) => {
    setBusy(true);
    try {
      acceptView(await api.updateNotificationAdmin(patch));
      return true;
    } catch (error) {
      onError(error);
      // Another tab moved the server: show the address the token would now go to.
      if (error instanceof ApiError && error.messageKey === "err.ntfyServerChanged") {
        setTokenDraft(null);
        try { acceptView(await api.notificationAdmin()); } catch { /* the error above is already shown */ }
      }
      return false;
    } finally {
      setBusy(false);
    }
  };
  // The token is bound to the address this tab last confirmed, not to whatever the server holds now.
  const saveToken = async () => {
    const value = token.trim();
    if (!value || !tokenDraft) return;
    if (await save({ ntfy: { token: value, expectedOrigin: tokenDraft.origin } })) setTokenDraft(null);
  };
  const removeToken = async () => {
    if (!await askConfirm(t("notifyAdmin.tokenRemoveConfirm"), t("common.remove"))) return;
    if (await save({ ntfy: { token: "", expectedOrigin: originOf(view.ntfy.server) } })) setTokenDraft(null);
  };

  return <section className="panel settings-section credentials-section notification-channel-section">
    <SettingsSectionHead icon={<Bell/>} title={t("notifyAdmin.title")} text={t("notifyAdmin.text")}/>
    {!view.available
      ? <p className="notice">{t("err.notificationsUnavailable")}</p>
      : <>
        <SettingControl title={t("notifyAdmin.push")} text={t("notifyAdmin.pushHint")}>
          <select
            aria-label={t("notifyAdmin.push")}
            value={view.push.enabled ? "on" : "off"}
            disabled={busy}
            onChange={(event) => void save({ push: { enabled: event.target.value === "on" } })}
          >
            <option value="on">{t("notifyAdmin.on")}</option>
            <option value="off">{t("notifyAdmin.off")}</option>
          </select>
        </SettingControl>
        <SettingControl title={t("notifyAdmin.enabled")}>
          <select
            aria-label={t("notifyAdmin.enabled")}
            value={view.ntfy.enabled ? "on" : "off"}
            disabled={busy}
            onChange={(event) => void save({ ntfy: { enabled: event.target.value === "on" } })}
          >
            <option value="on">{t("notifyAdmin.on")}</option>
            <option value="off">{t("notifyAdmin.off")}</option>
          </select>
        </SettingControl>
        <div className="credentials-row">
          <label className="credentials-field">
            <span>{t("notifyAdmin.server")}</span>
            <input
              type="text"
              inputMode="url"
              spellCheck={false}
              placeholder="https://ntfy.sh"
              aria-label={t("notifyAdmin.server")}
              value={server}
              disabled={busy}
              onChange={(event) => setServerDraft(event.target.value)}
            />
          </label>
          <div className="setting-actions">
            <button className="primary" disabled={busy || server.trim() === view.ntfy.server} onClick={() => void save({ ntfy: { server: server.trim() } }).then((saved) => {
              if (!saved) return;
              setServerDraft(null);
              onNotify(t("settings.saved"));
            })}>
              {t("common.save")}
            </button>
          </div>
        </div>
        <small className="setting-note">{t("notifyAdmin.serverHint")}</small>
        <label className="rules-check">
          <input
            type="checkbox"
            aria-label={t("notifyAdmin.lan")}
            checked={view.ntfy.allowLan}
            disabled={busy}
            onChange={(event) => void save({ ntfy: { allowLan: event.target.checked } })}
          />
          <span>{t("notifyAdmin.lan")}</span>
        </label>
        <small className="setting-note">{t("notifyAdmin.lanHint")}</small>
        <p className={`credentials-status${view.ntfy.tokenSet ? "" : " muted"}`} role="status">
          {t(view.ntfy.tokenSet ? "notifyAdmin.tokenStored" : "notifyAdmin.tokenMissing")}
        </p>
        <div className="credentials-row">
          <label className="credentials-field">
            <span>{t("notifyAdmin.token")}</span>
            <PasswordInput
              autoComplete="off"
              spellCheck={false}
              aria-label={t("notifyAdmin.token")}
              value={token}
              disabled={busy}
              onChange={(event) => setTokenDraft({ value: event.target.value, origin: originOf(view.ntfy.server) })}
            />
          </label>
          <div className="setting-actions">
            <button className="primary" disabled={busy || !token.trim()} onClick={() => void saveToken()}>{t("common.save")}</button>
            {view.ntfy.tokenSet && <button className="danger" disabled={busy} onClick={() => void removeToken()}>{t("common.remove")}</button>}
          </div>
        </div>
        <small className="setting-note">{t("notifyAdmin.tokenHint")}</small>
      </>}
  </section>;
}
