import { FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { CircleHelp, Globe, LogOut, Monitor, MonitorSmartphone, Pencil, ShieldAlert, Smartphone, Tv, X } from "lucide-react";
import { api, describeError } from "./api";
import { useDialogFocus } from "./dialog-focus";
import { useDialogViewport } from "./dialog-viewport";
import { localeTag, t } from "./i18n";
import { PasswordInput } from "./PasswordInput";
import { currentSubscription } from "./push-subscription";
import { SettingsSectionHead } from "./settings-ui";
import { TwoFactorCodeField } from "./TwoFactorCodeField";
import type { DeviceKind, DeviceList, Session, SignedInDevice } from "./types";

const KIND_ICONS: Record<DeviceKind, typeof Tv> = {
  tv: Tv, phone: Smartphone, desktop: Monitor, browser: Globe, unknown: CircleHelp,
};

/** The server describes a device in English from its user agent; the app names are translated,
 *  a browser and a system keep their own names. */
export function deviceDescriptionText(description: string): string {
  if (description === "Android TV app") return t("devices.tvApp");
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

function DeviceRow({ device, now, canRename, busy, onRename, onSignOut }: {
  device: SignedInDevice;
  now: number;
  canRename: boolean;
  busy: boolean;
  onRename(): void;
  onSignOut(): void;
}) {
  const Icon = KIND_ICONS[device.kind];
  const place = device.home === null ? null : t(device.home ? "devices.home" : "devices.away");
  const details = [
    device.name ? deviceDescriptionText(device.description) : null,
    [place, device.address].filter(Boolean).join(" "),
    device.active ? t("devices.now") : t("devices.lastSeen", { when: lastSeenText(device.lastSeenAt, now) }),
  ].filter(Boolean).join(" · ");
  return <li className="device-row" data-device={device.id}>
    <Icon className="device-icon" aria-hidden="true"/>
    <div className="device-text">
      <strong>{deviceTitle(device)}</strong>
      {device.current && <i className="library-badge">{t("devices.thisDevice")}</i>}
      {device.playing && <i className="library-badge">{t("devices.playing")}</i>}
      <small>{details}</small>
    </div>
    <div className="device-actions">
      {canRename && <button type="button" disabled={busy} onClick={onRename}><Pencil/> {t("devices.rename")}</button>}
      {!device.current && <button type="button" disabled={busy} onClick={onSignOut}><LogOut/> {t("devices.signOut")}</button>}
    </div>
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
  useDialogFocus(overlay);
  useDialogViewport(overlay);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape" && !busy) onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onClose]);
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
  const [password, setPassword] = useState("");
  const [factor, setFactor] = useState("");
  const [recovery, setRecovery] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useDialogFocus(overlay);
  useDialogViewport(overlay);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape" && !busy) onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onClose]);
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
          <PasswordInput value={password} onChange={(event) => setPassword(event.target.value)} autoComplete="current-password" required autoFocus/></label>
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
  rename?(id: string, name: string): Promise<void>;
  signOut(id: string): Promise<void>;
}

function useDevices(source: DeviceSource, onError: (error: unknown) => void) {
  const [list, setList] = useState<DeviceList | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const reload = useCallback(async () => {
    try {
      const next = await source.load();
      setList({ devices: next.devices ?? [], persistent: next.persistent !== false });
      setNow(Date.now());
    } catch (error) {
      onError(error);
    }
  }, [source]);
  useEffect(() => { void reload(); }, [reload]);
  return { list, now, reload };
}

function DeviceRows({ source, list, now, reload, onNotify, onError }: {
  source: DeviceSource;
  list: DeviceList | null;
  now: number;
  reload(): Promise<void>;
  onNotify(message: string): void;
  onError(error: unknown): void;
}) {
  const [busy, setBusy] = useState(false);
  const [renaming, setRenaming] = useState<SignedInDevice | null>(null);
  const signOut = async (device: SignedInDevice) => {
    const name = deviceTitle(device);
    if (!confirm(t("devices.signOutConfirm", { name }))) return;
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
  if (!list) return <p className="identify-hint">{t("common.loading")}</p>;
  return <>
    {list.devices.length
      ? <ul className="device-list">
        {list.devices.map((device) => <DeviceRow key={device.id} device={device} now={now} busy={busy}
          canRename={Boolean(source.rename)} onRename={() => setRenaming(device)} onSignOut={() => void signOut(device)}/>)}
      </ul>
      : <p className="identify-hint">{t("devices.none")}</p>}
    {renaming && source.rename && <RenameDeviceDialog device={renaming} onClose={() => setRenaming(null)} onSave={async (name) => {
      await source.rename!(renaming.id, name);
      setRenaming(null);
      await reload();
    }}/>}
  </>;
}

/** Settings → Account → Signed-in devices. */
export function AccountDevices({ session, onNotify, onError }: {
  session: Session;
  onNotify(message: string): void;
  onError(error: unknown): void;
}) {
  const [source] = useState<DeviceSource>(() => ({
    load: () => api.devices(),
    rename: (id, name) => api.renameDevice(id, name),
    signOut: (id) => api.signOutDevice(id),
  }));
  const { list, now, reload } = useDevices(source, onError);
  const [othersOpen, setOthersOpen] = useState(false);
  const onlyThis = list !== null && list.devices.every((device) => device.current);
  return <section className="panel settings-section device-section">
    <SettingsSectionHead icon={<MonitorSmartphone/>} title={t("devices.title")} text={t("devices.hint")}/>
    <DeviceRows source={source} list={list} now={now} reload={reload} onNotify={onNotify} onError={onError}/>
    {onlyThis && list.devices.length > 0 && <p className="identify-hint">{t("devices.onlyThis")}</p>}
    <div className="setting-actions">
      <button type="button" className="danger" onClick={() => setOthersOpen(true)}><ShieldAlert/> {t("devices.signOutOthers")}</button>
    </div>
    <small className="setting-note">{t("devices.olderNote")}</small>
    {othersOpen && <SignOutOthersDialog session={session} onClose={() => setOthersOpen(false)} onDone={() => {
      setOthersOpen(false);
      onNotify(t("devices.signOutOthersDone"));
      void reload();
    }}/>}
  </section>;
}

/** Settings → Users → an account → Devices, for an administrator. */
export function UserDevicesDialog({ account, onClose, onNotify, onError, onChanged }: {
  account: { id: string; username: string; child?: boolean };
  onClose(): void;
  onNotify(message: string): void;
  onError(error: unknown): void;
  onChanged(): void;
}) {
  const overlay = useRef<HTMLDivElement>(null);
  const [source] = useState<DeviceSource>(() => ({
    load: () => api.userDevices(account.id),
    ...(account.child ? { rename: (id: string, name: string) => api.renameUserDevice(account.id, id, name) } : {}),
    signOut: async (id) => { await api.signOutUserDevice(account.id, id); onChanged(); },
  }));
  const { list, now, reload } = useDevices(source, onError);
  const [busy, setBusy] = useState(false);
  useDialogFocus(overlay);
  useDialogViewport(overlay);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape" && !busy) onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onClose]);
  const signOutEverywhere = async () => {
    if (!confirm(t("devices.signOutAccountConfirm", { name: account.username }))) return;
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
  const title = t("devices.adminTitle", { name: account.username });
  return <div ref={overlay} tabIndex={-1} className="identify-overlay" role="dialog" aria-modal="true" aria-label={title}
    onClick={(event) => { if (event.target === event.currentTarget && !busy) onClose(); }}>
    <div className="panel identify-card dialog-split device-dialog device-list-dialog">
      <div className="identify-head">
        <h2>{title}</h2>
        <button type="button" className="icon-button" aria-label={t("common.close")} disabled={busy} onClick={onClose}><X/></button>
      </div>
      <div className="dialog-body">
        <DeviceRows source={source} list={list} now={now} reload={reload} onNotify={onNotify} onError={onError}/>
      </div>
      <footer className="dialog-foot">
        <button type="button" className="danger" disabled={busy} onClick={() => void signOutEverywhere()}>{t("devices.signOutAccount")}</button>
        <button type="button" className="primary" disabled={busy} onClick={onClose}>{t("common.close")}</button>
      </footer>
    </div>
  </div>;
}
