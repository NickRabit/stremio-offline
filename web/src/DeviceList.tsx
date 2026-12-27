import { FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { CircleHelp, Globe, LogOut, Monitor, MonitorSmartphone, Pencil, Puzzle, RefreshCw, ShieldAlert, Smartphone, Tv, X } from "lucide-react";
import { api, describeError } from "./api";
import { useDialogFocus } from "./dialog-focus";
import { useDialogViewport } from "./dialog-viewport";
import { askConfirm } from "./confirm-dialog";
import { localeTag, t } from "./i18n";
import { PasswordInput } from "./PasswordInput";
import { currentSubscription, pushSupport } from "./push-subscription";
import { SettingsSectionHead } from "./settings-ui";
import { TwoFactorCodeField } from "./TwoFactorCodeField";
import { AUTO_INSTALL_MIN_SDK, supportsTvUpdateRequest, TV_UPDATE_REQUEST_MIN_VERSION, tvReportFreshness } from "./tv-update";
import type { DeviceKind, DeviceList, Session, SignedInDevice, TvUpdateReport, TvUpdateRequest } from "./types";

const KIND_ICONS: Record<DeviceKind, typeof Tv> = {
  tv: Tv, phone: Smartphone, desktop: Monitor, browser: Globe, addon: Puzzle, unknown: CircleHelp,
};

/** The server describes a device in English from its user agent; the app names are translated,
 *  a browser and a system keep their own names. */
export function deviceDescriptionText(description: string): string {
  if (description === "Android TV app") return t("devices.tvApp");
  if (description === "Apple TV app") return t("devices.appleTvApp");
  if (description === "Stremio addon") return t("devices.addon");
  if (description === "Unknown") return t("devices.unknown");
  if (description.startsWith("Desktop app")) return `${t("devices.desktopApp")}${description.slice("Desktop app".length)}`;
  return description;
}

export const deviceTitle = (device: SignedInDevice): string => device.name ?? deviceDescriptionText(device.description);

function lastSeenText(at: number, now: number): string {
  const format = new Intl.RelativeTimeFormat(localeTag(), { numeric: "auto" });
  const minutes = Math.round((now - at) / 60_000);
  if (minutes < 60) return format.format(-minutes, "minute");
  const hours = Math.round(minutes / 60);
  if (hours < 24) return format.format(-hours, "hour");
  return format.format(-Math.round(hours / 24), "day");
}

const firstSeenText = (at: number): string =>
  new Intl.DateTimeFormat(localeTag(), { day: "numeric", month: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" }).format(at);

/** Two devices of one name ("Chrome · Windows" twice) are told apart by when each first came. */
function twinTitles(devices: readonly SignedInDevice[]): Set<string> {
  const seen = new Set<string>();
  const twins = new Set<string>();
  for (const device of devices) {
    const title = deviceTitle(device);
    if (seen.has(title)) twins.add(title);
    seen.add(title);
  }
  return twins;
}

function TvReport({ report, serverVersion, now }: { report: TvUpdateReport; serverVersion?: string; now: number }) {
  const freshness = tvReportFreshness(report, serverVersion, now);
  const version = report.target ?? report.installed;
  const phase = () => {
    switch (report.phase) {
      case "off": return [t("tv.autoUpdate"), t("tv.off")].join(" · ");
      case "idle": return report.check === "ok" && !freshness.stale ? t("tvUpdate.noUpdate") : null;
      case "downloading": return t("tv.updateDownloading", { version });
      case "installing": return t("tv.updateInstalling", { version });
      case "confirmation": return t("tvUpdate.confirm");
      case "ready":
        if (report.installPermission === "blocked") return t("tvUpdate.permission");
        return report.sdk < AUTO_INSTALL_MIN_SDK ? t("tvUpdate.confirm") : t("tvUpdate.ready");
      case "failed":
        switch (report.failure) {
          case "unpublished": return t("tvUpdate.unpublished");
          case "network": return t("tvUpdate.network");
          case "storage": return t("tvUpdate.storage");
          case "verification": return t("tvUpdate.verify");
          default: return t("tv.updateFailedInstall", { version });
        }
    }
  };
  const check = report.check === "unavailable" ? t("tvUpdate.unreachable")
    : report.check === "invalid" ? t("tvUpdate.invalidVersion")
    : report.check === "checking" ? t("tvUpdate.checking") : null;
  const build = report.target ? `${report.installed} → ${report.target}` : report.installed;
  return <details className="device-update">
    <summary>{[build, phase(), check, freshness.stale ? t("tvUpdate.stale") : null,
      t("tvUpdate.reported") + " " + lastSeenText(report.reportedAt, now)].filter(Boolean).join(" · ")}</summary>
    <small>{t("tvUpdate.device", { model: report.model, sdk: report.sdk })} · {t("tv.autoUpdate")} {t(report.phase === "off" ? "tv.off" : "tv.on")}</small>
    <small>{t(report.sdk < AUTO_INSTALL_MIN_SDK ? "tvUpdate.localConfirmation" : "tvUpdate.automaticInstall")}</small>
    {freshness.age && <small>{t("tvUpdate.staleAge")}</small>}
    {freshness.version && <small>{t("tvUpdate.staleVersion")}</small>}
    <small>{t("tvUpdate.reported")} {firstSeenText(report.reportedAt)}</small>
    {report.installPermission === "blocked" && report.phase !== "off" && report.phase !== "ready" && <small>{t("tvUpdate.permission")}</small>}
    {report.attemptedAt && <small>{t("tvUpdate.attempted")} {firstSeenText(report.attemptedAt)}</small>}
    {report.checkedAt && <small>{t("tvUpdate.checked")} {firstSeenText(report.checkedAt)}</small>}
  </details>;
}

const UPDATE_RESULT_SHOWN_MS = 24 * 60 * 60_000;

/** An ended request is news for a day; after that the TV's own report is all that still holds. */
function updateRequestText(request: TvUpdateRequest, now: number): string | null {
  const endedAt = request.state === "completed" ? request.finishedAt : request.state === "expired" ? request.expiresAt : null;
  if (endedAt !== null && now - endedAt > UPDATE_RESULT_SHOWN_MS) return null;
  switch (request.state) {
    case "requested": return t("devices.updateRequestWaiting");
    case "delivered": return t("devices.updateRequestConfirming");
    case "acknowledged": return t("devices.updateRequestReceived");
    case "expired": return t(request.acknowledgedAt === null ? "devices.updateRequestExpired" : "devices.updateRequestTimedOut");
    case "completed": return updateOutcomeText(request.outcome);
  }
}

function updateOutcomeText(outcome: TvUpdateRequest["outcome"]): string {
  switch (outcome) {
    case "staged": return t("devices.updateRequestStaged");
    case "no-update": return t("devices.updateRequestNoUpdate");
    case "disabled": return t("devices.updateRequestDisabled");
    default: return t("devices.updateRequestFailed");
  }
}

function DeviceRow({ device, serverVersion, now, twin, canRename, busy, onRename, onSignOut, onRequestUpdate }: {
  device: SignedInDevice;
  serverVersion?: string;
  now: number;
  twin: boolean;
  canRename: boolean;
  busy: boolean;
  onRename(): void;
  onSignOut(): void;
  onRequestUpdate?: () => void;
}) {
  const Icon = KIND_ICONS[device.kind];
  const unsupportedVersion = device.tvUpdate && !supportsTvUpdateRequest(device.tvUpdate.installed)
    ? device.tvUpdate.installed : null;
  // The app for Apple TV is updated by Apple.
  const updates = device.kind === "tv" && device.description !== "Apple TV app";
  const requestPending = ["requested", "delivered", "acknowledged"].includes(device.tvUpdateRequest?.state ?? "");
  const requestText = device.tvUpdateRequest ? updateRequestText(device.tvUpdateRequest, now) : null;
  const place = device.home === null ? null : t(device.home ? "devices.home" : "devices.away");
  const details = [
    device.name ? deviceDescriptionText(device.description) : null,
    [place, device.address].filter(Boolean).join(" "),
    device.remembered
      ? t("devices.notActive")
      : device.active ? t("devices.now") : t("devices.lastSeen", { when: lastSeenText(device.lastSeenAt, now) }),
    twin ? t("devices.firstSeen", { when: firstSeenText(device.firstSeenAt) }) : null,
  ].filter(Boolean).join(" · ");
  return <li className="device-row" data-device={device.id}>
    <Icon className="device-icon" aria-hidden="true"/>
    <div className="device-text">
      <strong>{deviceTitle(device)}</strong>
      {device.current && <i className="library-badge">{t("devices.thisDevice")}</i>}
      {device.playing && <i className="library-badge">{t("devices.playing")}</i>}
      <small>{details}</small>
      {updates && !device.remembered && serverVersion && <small>{t("devices.serverTarget", { version: serverVersion })}</small>}
      {device.tvUpdate && !device.remembered && <TvReport report={device.tvUpdate} serverVersion={serverVersion} now={now}/>}
      {onRequestUpdate && unsupportedVersion && <small>{t("err.tvUpdateUnsupported", {
        version: unsupportedVersion, required: TV_UPDATE_REQUEST_MIN_VERSION,
      })}</small>}
      {requestText && !device.remembered && <small role="status" aria-live="polite" aria-atomic="true"
        className="device-update-request">{requestText}</small>}
    </div>
    {/* The addon link is rotated or ended where it is issued, not here. */}
    {device.kind !== "addon" && <div className="device-actions">
      {onRequestUpdate && updates && !device.remembered && <button type="button"
        disabled={busy || Boolean(unsupportedVersion) || requestPending}
        onClick={onRequestUpdate}><RefreshCw/> {t(requestPending
          ? "devices.updateRequested" : "devices.requestUpdate")}</button>}
      {canRename && <button type="button" disabled={busy} onClick={onRename}><Pencil/> {t("devices.rename")}</button>}
      {!device.current && <button type="button" disabled={busy} onClick={onSignOut}><LogOut/> {t(device.remembered ? "devices.forget" : "devices.signOut")}</button>}
    </div>}
  </li>;
}

function RenameDeviceDialog({ device, onClose, onSave }: {
  device: SignedInDevice;
  onClose(): void;
  onSave(name: string): Promise<void>;
}) {
  const overlay = useRef<HTMLDivElement>(null);
  // Only a name given in the list fills the field: saving it untouched must not pin the
  // device's own name, which it may change later.
  const [name, setName] = useState(device.customName ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // Escape reaches only the topmost dialog, so a rename over the admin list closes alone.
  useDialogFocus(overlay, () => { if (!busy) onClose(); });
  useDialogViewport(overlay);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      await onSave(name.trim());
    } catch (caught) {
      setError(describeError(caught));
      setBusy(false);
    }
  };
  return <div ref={overlay} tabIndex={-1} className="identify-overlay" role="dialog" aria-modal="true" aria-label={t("devices.renameTitle")}
    onClick={(event) => { if (event.target === event.currentTarget && !busy) onClose(); }}>
    <form className="panel identify-card dialog-split device-dialog" onSubmit={submit}>
      <div className="identify-head">
        <h2>{t("devices.renameTitle")}</h2>
        <button type="button" className="icon-button" aria-label={t("common.close")} disabled={busy} onClick={onClose}><X/></button>
      </div>
      <div className="dialog-body">
        <label><span>{t("settings.deviceName")}</span>
          <input value={name} maxLength={40} autoFocus placeholder={device.reportedName ?? deviceDescriptionText(device.description)}
            onChange={(event) => setName(event.target.value)}/></label>
        {error && <p className="login-error">{error}</p>}
      </div>
      <footer className="dialog-foot">
        <p className="identify-hint">{t("devices.renameHint")}</p>
        <button type="button" disabled={busy} onClick={onClose}>{t("common.cancel")}</button>
        <button type="submit" className="primary" disabled={busy}>{t("devices.save")}</button>
      </footer>
    </form>
  </div>;
}

function SignOutOthersDialog({ session, onClose, onDone }: { session: Session; onClose(): void; onDone(): void }) {
  const overlay = useRef<HTMLDivElement>(null);
  const passwordInput = useRef<HTMLInputElement>(null);
  const [password, setPassword] = useState("");
  const [factor, setFactor] = useState("");
  const [recovery, setRecovery] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // Escape reaches only the topmost dialog, so a rename over the admin list closes alone.
  useDialogFocus(overlay, () => { if (!busy) onClose(); });
  useEffect(() => { passwordInput.current?.focus({ preventScroll: true }); }, []);
  useDialogViewport(overlay);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const endpoint = await currentSubscription().then((subscription) => subscription?.endpoint).catch(() => undefined);
      await api.signOutOtherDevices({
        currentPassword: password,
        ...(session.twoFactor ? recovery ? { recoveryCode: factor } : { code: factor.replace(/\D/g, "") } : {}),
        ...(endpoint ? { pushEndpoint: endpoint } : {}),
      });
      onDone();
    } catch (caught) {
      setError(describeError(caught));
      setBusy(false);
    }
  };
  return <div ref={overlay} tabIndex={-1} className="identify-overlay" role="dialog" aria-modal="true" aria-label={t("devices.signOutOthers")}
    onClick={(event) => { if (event.target === event.currentTarget && !busy) onClose(); }}>
    <form className="panel identify-card dialog-split device-dialog" onSubmit={submit}>
      <div className="identify-head">
        <h2>{t("devices.signOutOthers")}</h2>
        <button type="button" className="icon-button" aria-label={t("common.close")} disabled={busy} onClick={onClose}><X/></button>
      </div>
      <div className="dialog-body">
        <p className="identify-hint">{t("devices.signOutOthersHint")}</p>
        <label><span>{t("auth.currentPassword")}</span>
          <PasswordInput ref={passwordInput} value={password} onChange={(event) => setPassword(event.target.value)} autoComplete="current-password" required/></label>
        {session.twoFactor && <TwoFactorCodeField value={factor} onChange={setFactor} recovery={recovery} onRecoveryChange={setRecovery}/>}
        {error && <p className="login-error">{error}</p>}
      </div>
      <footer className="dialog-foot">
        <button type="button" disabled={busy} onClick={onClose}>{t("common.cancel")}</button>
        <button type="submit" className="primary" disabled={busy}>{t("devices.signOutOthers")}</button>
      </footer>
    </form>
  </div>;
}

/** Whose devices, and what may be done with them: an account's own list, or an administrator
 *  looking at another account (renaming only a child's). */
interface DeviceSource {
  load(): Promise<DeviceList>;
  requestUpdate?(id: string): Promise<void>;
  rename?(id: string, name: string): Promise<void>;
  signOut(id: string): Promise<void>;
}

function ownDeviceSource(session: Session, onSignedOut?: () => void): DeviceSource {
  return {
    load: () => api.devices(),
    ...(!session.child ? { requestUpdate: async (id: string) => { await api.requestDeviceUpdate(id); } } : {}),
    rename: (id, name) => api.renameDevice(id, name),
    signOut: async (id) => {
      await api.signOutDevice(id);
      onSignedOut?.();
    },
  };
}

const sameAccountName = (left: string, right: string) =>
  left.normalize("NFKC").trim().toLowerCase() === right.normalize("NFKC").trim().toLowerCase();

const isOwnAccount = (session: Session, account: { id: string; username: string }) =>
  session.id === undefined ? sameAccountName(session.username, account.username) : session.id === account.id;

function useDevices(source: DeviceSource, onError: (error: unknown) => void) {
  const [list, setList] = useState<DeviceList | null>(null);
  const [failed, setFailed] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const latest = useRef(0);
  const reportedFailure = useRef(false);
  const reload = useCallback(async (): Promise<boolean> => {
    // A read that started before a sign-out and answers after the one that followed it must
    // not bring the signed-out device back.
    const asked = ++latest.current;
    try {
      const next = await source.load();
      if (asked !== latest.current) return true;
      setList({
        devices: next.devices ?? [],
        persistent: next.persistent !== false,
        ...(next.serverVersion ? { serverVersion: next.serverVersion } : {}),
      });
      setFailed(false);
      setNow(Date.now());
      reportedFailure.current = false;
      return true;
    } catch (error) {
      if (asked !== latest.current) return true;
      // A failed refresh keeps the list already shown; only a first load shows the failure.
      setFailed(true);
      if (!reportedFailure.current) onError(error);
      reportedFailure.current = true;
      return false;
    }
  }, [source]);
  useEffect(() => { void reload(); }, [reload]);
  // "In use now" and "Playing" go stale while the page sits in the background: coming back
  // asks once, from the server's memory, instead of asking on a timer.
  useEffect(() => {
    const refresh = () => { if (document.visibilityState === "visible") void reload(); };
    document.addEventListener("visibilitychange", refresh);
    return () => document.removeEventListener("visibilitychange", refresh);
  }, [reload]);
  const requestActive = Boolean(list?.devices.some((device) => {
    const request = device.tvUpdateRequest;
    return request && ["requested", "delivered", "acknowledged"].includes(request.state);
  }));
  useEffect(() => {
    if (!requestActive) return;
    let stopped = false;
    let timer: number | undefined;
    let delay = 5_000;
    const plan = (milliseconds: number) => {
      if (!stopped) timer = window.setTimeout(tick, milliseconds);
    };
    const tick = async () => {
      if (stopped) return;
      if (document.visibilityState !== "visible") {
        delay = 5_000;
        return plan(delay);
      }
      const loaded = await reload();
      delay = loaded ? 5_000 : Math.min(delay * 2, 60_000);
      plan(delay);
    };
    plan(delay);
    return () => {
      stopped = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [reload, requestActive]);
  return { list, failed, now, reload };
}

function DeviceRows({ source, list, failed, now, reload, onNotify, onError }: {
  source: DeviceSource;
  list: DeviceList | null;
  failed: boolean;
  now: number;
  reload(): Promise<boolean>;
  onNotify(message: string): void;
  onError(error: unknown): void;
}) {
  const [busy, setBusy] = useState(false);
  const [renaming, setRenaming] = useState<SignedInDevice | null>(null);
  const twins = twinTitles(list?.devices ?? []);
  const signOut = async (device: SignedInDevice) => {
    const title = deviceTitle(device);
    const name = twins.has(title) ? `${title} (${t("devices.firstSeen", { when: firstSeenText(device.firstSeenAt) })})` : title;
    if (!await askConfirm(t("devices.signOutConfirm", { name }), t("devices.signOut"))) return;
    setBusy(true);
    try {
      await source.signOut(device.id);
      onNotify(t("devices.signedOut", { name }));
    } catch (error) {
      onError(error);
    } finally {
      setBusy(false);
      await reload();
    }
  };
  const requestUpdate = async (device: SignedInDevice) => {
    if (!source.requestUpdate) return;
    setBusy(true);
    try {
      await source.requestUpdate(device.id);
      onNotify(t("devices.updateRequestSent", { name: deviceTitle(device) }));
    } catch (error) {
      onError(error);
    } finally {
      setBusy(false);
      await reload();
    }
  };
  if (!list && failed) {
    return <div className="device-load-failed">
      <p className="login-error">{t("devices.loadFailed")}</p>
      <button type="button" onClick={() => void reload()}>{t("common.retry")}</button>
    </div>;
  }
  if (!list) return <p className="identify-hint">{t("common.loading")}</p>;
  return <>
    {failed && <div className="device-load-failed">
      <p className="login-error">{t("devices.loadFailed")}</p>
      <button type="button" onClick={() => void reload()}>{t("common.retry")}</button>
    </div>}
    {!list.persistent && <p className="identify-hint">{t("devices.notPersistent")}</p>}
    {list.devices.length
      ? <ul className="device-list">
        {list.devices.map((device) => <DeviceRow key={device.id} device={device} serverVersion={list.serverVersion} now={now} busy={busy}
          twin={twins.has(deviceTitle(device))}
          canRename={Boolean(source.rename)} onRename={() => setRenaming(device)} onSignOut={() => void signOut(device)}
          onRequestUpdate={source.requestUpdate ? () => void requestUpdate(device) : undefined}/>)}
      </ul>
      : <p className="identify-hint">{t("devices.none")}</p>}
    {renaming && source.rename && <RenameDeviceDialog device={renaming} onClose={() => setRenaming(null)} onSave={async (name) => {
      await source.rename!(renaming.id, name);
      setRenaming(null);
      await reload();
    }}/>}
  </>;
}

/** A sign-in without a page reload skips the start-up read that ties this browser's
 *  notifications to its device; the server links the subscription only if the account owns
 *  it, and nothing is asked when the browser has none. */
export async function linkPushAfterSignIn(session: Session): Promise<void> {
  if (session.child || pushSupport() !== "supported") return;
  try {
    const subscription = await currentSubscription();
    if (subscription) await api.notificationSettings(subscription.endpoint);
  } catch { /* the sign-in goes on without it */ }
}

/** Settings → Account → Signed-in devices. */
export function AccountDevices({ session, onNotify, onError }: {
  session: Session;
  onNotify(message: string): void;
  onError(error: unknown): void;
}) {
  const [source] = useState<DeviceSource>(() => ownDeviceSource(session));
  const { list, failed, now, reload } = useDevices(source, onError);
  const [othersOpen, setOthersOpen] = useState(false);
  const section = useRef<HTMLElement>(null);
  const onlyThis = list !== null && list.devices.every((device) => device.current || device.kind === "addon");
  return <section ref={section} className="panel settings-section device-section">
    <SettingsSectionHead icon={<MonitorSmartphone/>} title={t("devices.title")} text={t("devices.hint")}/>
    <DeviceRows source={source} list={list} failed={failed} now={now} reload={reload} onNotify={onNotify} onError={onError}/>
    {onlyThis && list.devices.length > 0 && <p className="identify-hint">{t("devices.onlyThis")}</p>}
    <div className="setting-actions">
      <button type="button" className="danger" onClick={(event) => {
        event.currentTarget.focus({ preventScroll: true });
        setOthersOpen(true);
      }}><ShieldAlert/> {t("devices.signOutOthers")}</button>
    </div>
    <small className="setting-note">{t("devices.olderNote")}</small>
    {othersOpen && <SignOutOthersDialog session={session} onClose={() => setOthersOpen(false)} onDone={() => {
      setOthersOpen(false);
      onNotify(t("devices.signOutOthersDone"));
      // A long list shrinks to one row, and the page below it moves up under the reader; the
      // section comes back into view with what is left.
      void reload().then(() => requestAnimationFrame(() => section.current?.scrollIntoView({ block: "nearest" })));
    }}/>}
  </section>;
}

/** Settings → Users → an account → Devices, for an administrator. The administrator's own row
 *  uses the account endpoints, so it gets the same actions as Settings → Account. */
interface UserDevicesDialogProps {
  account: { id: string; username: string; child?: boolean };
  session: Session;
  onClose(): void;
  onNotify(message: string): void;
  onError(error: unknown): void;
  onChanged(): void;
}

export function UserDevicesDialog(props: UserDevicesDialogProps) {
  const own = isOwnAccount(props.session, props.account);
  const identity = JSON.stringify([own, props.account.id, props.account.username, props.account.child === true,
    props.session.id, props.session.username, props.session.child === true]);
  return <UserDevicesDialogBody key={identity} {...props} own={own}/>;
}

function UserDevicesDialogBody({ account, session, own, onClose, onNotify, onError, onChanged }:
  UserDevicesDialogProps & { own: boolean }) {
  const overlay = useRef<HTMLDivElement>(null);
  const [source] = useState<DeviceSource>(() => own ? ownDeviceSource(session, onChanged) : {
    load: () => api.userDevices(account.id),
    ...(!account.child ? { requestUpdate: async (id: string) => { await api.requestUserDeviceUpdate(account.id, id); } } : {}),
    ...(account.child ? { rename: (id: string, name: string) => api.renameUserDevice(account.id, id, name) } : {}),
    signOut: async (id) => { await api.signOutUserDevice(account.id, id); onChanged(); },
  });
  const { list, failed, now, reload } = useDevices(source, onError);
  const [busy, setBusy] = useState(false);
  const [othersOpen, setOthersOpen] = useState(false);
  // Escape reaches only the topmost dialog, so a rename over the admin list closes alone.
  useDialogFocus(overlay, () => { if (!busy) onClose(); });
  useDialogViewport(overlay);
  const signOutEverywhere = async () => {
    if (!await askConfirm(t("devices.signOutAccountConfirm", { name: account.username }), t("devices.signOutAccount"))) return;
    setBusy(true);
    try {
      await api.signOutUser(account.id);
      onNotify(t("devices.signedOutAccount", { name: account.username }));
      onChanged();
      await reload();
    } catch (error) {
      onError(error);
    } finally {
      setBusy(false);
    }
  };
  const title = own ? t("devices.title") : t("devices.adminTitle", { name: account.username });
  return <div ref={overlay} tabIndex={-1} className="identify-overlay" role="dialog" aria-modal="true" aria-label={title}
    onClick={(event) => { if (event.target === event.currentTarget && !busy) onClose(); }}>
    <div className="panel identify-card dialog-split device-dialog device-list-dialog">
      <div className="identify-head">
        <h2>{title}</h2>
        <button type="button" className="icon-button" aria-label={t("common.close")} disabled={busy} onClick={onClose}><X/></button>
      </div>
      <div className="dialog-body">
        <DeviceRows source={source} list={list} failed={failed} now={now} reload={reload} onNotify={onNotify} onError={onError}/>
      </div>
      <footer className="dialog-foot">
        {own ? <button type="button" className="danger" disabled={busy} onClick={(event) => {
          event.currentTarget.focus({ preventScroll: true });
          setOthersOpen(true);
        }}>{t("devices.signOutOthers")}</button>
          : <button type="button" className="danger" disabled={busy} onClick={() => void signOutEverywhere()}>{t("devices.signOutAccount")}</button>}
        <button type="button" className="primary" disabled={busy} onClick={onClose}>{t("common.close")}</button>
      </footer>
    </div>
    {own && othersOpen && <SignOutOthersDialog session={session} onClose={() => setOthersOpen(false)} onDone={() => {
      setOthersOpen(false);
      onNotify(t("devices.signOutOthersDone"));
      onChanged();
      void reload();
    }}/>}
  </div>;
}
