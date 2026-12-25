import { useEffect, useRef, useState, type ReactNode } from "react";
import { KeyRound, LogIn, Plus, RefreshCw, Trash2, Users, X } from "lucide-react";
import { useDialogFocus } from "./dialog-focus";
import { useDialogViewport } from "./dialog-viewport";
import { UserDevicesDialog } from "./DeviceList";
import { api } from "./api";
import { askConfirm } from "./confirm-dialog";
import { t, localeTag, useI18n } from "./i18n";
import { SettingsLoad } from "./settings-ui";
import { mediaServerLabel } from "./media-server-kinds";
import { useRovingTabs } from "./use-roving-tabs";
import { libraryTypeLabel } from "./LibraryManager";
import { Avatar } from "./Avatar";
import { AvatarPicker } from "./AvatarPicker";
import { RoleManager } from "./RoleManager";
import { accountRoleName, offeredLibraryRoles, offeredRoles, roleName, roleSummary } from "./account-roles";
import type { AccountRole, Addon, AdminRemoteLibrary, Avatar as AvatarValue, LibraryView, RemoteQualitySetting, RemoteQualityTier, Session, UserAccount, UserRole } from "./types";
import { PasswordInput } from "./PasswordInput";
import { TvAddonSettings } from "./TvAddonSettings";

const SESSION_LIFETIME_DAYS = [1, 7, 30, 90, 365, 0] as const;
const REMOTE_QUALITY_TIERS = [1080, 720, 480] as const satisfies readonly RemoteQualityTier[];
const SESSION_LIFETIME_KEYS = {
  0: "users.sessionLifetime0",
  1: "users.sessionLifetime1",
  7: "users.sessionLifetime7",
  30: "users.sessionLifetime30",
  90: "users.sessionLifetime90",
  365: "users.sessionLifetime365",
} as const;

const addonRoleLabel = (role: Addon["role"]) =>
  t(role === "catalog" ? "addons.roleCatalog" : role === "source" ? "addons.roleSource" : "addons.roleBoth");

/** The comparison the server makes between two names: NFKC, trimmed, case-folded. */
const sameName = (left: string, right: string) =>
  left.normalize("NFKC").trim().toLowerCase() === right.normalize("NFKC").trim().toLowerCase();
const shortTimeText = (at: string | number) =>
  new Date(at).toLocaleString(localeTag(), { dateStyle: "medium", timeStyle: "short" });
const lastSeenText = (at?: string) =>
  at ? t("users.lastSeen", { when: shortTimeText(at) }) : t("users.never");
const enabledAdmins = (accounts: UserAccount[]) => accounts.filter((row) => row.role === "admin" && !row.disabled);
const isLastAdmin = (account: UserAccount, accounts: UserAccount[]) =>
  account.role === "admin" && !account.disabled && enabledAdmins(accounts).length <= 1;

const duplicateRemoteName = (remote: AdminRemoteLibrary, libraries: AdminRemoteLibrary[]) =>
  libraries.some((row) => row.id !== remote.id && row.name === remote.name && row.provider === remote.provider);
const remoteGrantLabel = (remote: AdminRemoteLibrary, libraries: AdminRemoteLibrary[]) => {
  const context = [remote.provider && mediaServerLabel(remote.provider),
    duplicateRemoteName(remote, libraries) && (remote.connectionName || remote.connectionId)].filter(Boolean).join(" · ");
  return t("users.grantLibrary", { library: context ? `${remote.name} (${context})` : remote.name });
};

/** The accounts of this instance. Only an administrator renders it; an ordinary user is
 *  never shown the rows, let alone offered a control the API would refuse. */
export function UserManager({ session, restricted = false, onChanged, onAccountsChanged, onAddonsChanged, onSignInHere, onNotify, onError }: {
  session: Session; restricted?: boolean; onChanged?: () => void;
  /** An addon grant changed here: the shared addon list the Add-ons editor submits from must catch up. */
  onAddonsChanged?: () => void;
  /** An account was edited or removed: who may switch profiles, this session included, may have changed. */
  onAccountsChanged?: () => void;
  onSignInHere?: (username: string) => void;
  onNotify: (message: string) => void; onError: (error: unknown) => void;
}) {
  useI18n();
  const [accounts, setAccounts] = useState<UserAccount[]>([]);
  const [libraries, setLibraries] = useState<LibraryView[]>([]);
  const [remoteLibraries, setRemoteLibraries] = useState<AdminRemoteLibrary[]>([]);
  const [addons, setAddons] = useState<Addon[]>([]);
  const [roles, setRoles] = useState<AccountRole[]>([]);
  const [signInLocks, setSignInLocks] = useState<Map<string, number>>(new Map());
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [devicesOf, setDevicesOf] = useState<UserAccount | null>(null);
  const [creating, setCreating] = useState(false);
  const [busy, setBusy] = useState(false);

  // A read that fails once its section is gone has nobody left to tell.
  const shown = useRef(false);
  const load = async () => {
    setLoaded(false);
    setFailed(false);
    const [rows, nextLibraries, nextAddons, nextRoles, nextRemote, servers, nextLocks] = await Promise.allSettled([
      api.users(), api.libraries(), api.addons(), api.roles(),
      restricted ? Promise.resolve<AdminRemoteLibrary[]>([]) : api.adminRemoteLibraries(),
      restricted ? Promise.resolve({ connections: [], keyConfigured: true }) : api.mediaServers(),
      restricted ? Promise.resolve({ available: false } as const) : api.signInLocks(),
    ]);
    if (rows.status === "fulfilled") setAccounts(rows.value);
    if (nextLibraries.status === "fulfilled") setLibraries(nextLibraries.value);
    if (nextAddons.status === "fulfilled") setAddons(nextAddons.value);
    if (nextRoles.status === "fulfilled") setRoles(nextRoles.value);
    if (nextRemote.status === "fulfilled") setRemoteLibraries(nextRemote.value.map((library) => ({
      ...library, connectionName: servers.status === "fulfilled"
        ? servers.value.connections.find((connection) => connection.id === library.connectionId)?.name : undefined,
    })));
    if (nextLocks.status === "fulfilled") {
      setSignInLocks(nextLocks.value.available
        ? new Map(nextLocks.value.locks.map((lock) => [lock.userId, lock.until]))
        : new Map());
    }
    const failure = [rows, nextLibraries, nextAddons, nextRoles, nextRemote, servers]
      .find((result) => result.status === "rejected");
    if (failure?.status === "rejected") { setFailed(true); throw failure.reason; }
    setLoaded(true);
    // The locks only add a badge and an action: a failed read is reported, but it must not hold
    // back creating or editing accounts, which `loaded` gates on the grant lists alone.
    if (nextLocks.status === "rejected" && shown.current) onError(nextLocks.reason);
    return rows.status === "fulfilled" ? rows.value : [];

  };
  const read = () => void load().catch((error) => { if (shown.current) onError(error); });
  // An ordinary user is refused by every one of these reads, so the component asks for none of
  // them and renders nothing rather than a failure.
  useEffect(() => {
    if (session.role !== "admin") return;
    shown.current = true;
    read();
    return () => { shown.current = false; };
  }, [session.role]);

  if (session.role !== "admin") return null;

  const editing = accounts.find((row) => row.id === editingId) ?? null;
  const replace = (next: UserAccount) => setAccounts((rows) => rows.map((row) => row.id === next.id ? next : row));
  const updateGrantCounts = (field: "libraries" | "remoteLibraries" | "addons", before: string[], after: string[]) =>
    setAccounts((rows) => rows.map((row) => row.role === "admin" ? row : {
      ...row, [field]: Math.max(0, (row[field] ?? 0) + Number(after.includes(row.id)) - Number(before.includes(row.id))),
    }));

  const remove = async (account: UserAccount) => {
    if (!await askConfirm(t("users.deleteConfirm", { name: account.username }), t("common.delete"))) return;
    setBusy(true);
    try {
      await api.deleteUser(account.id);
      setEditingId(null);
      setAccounts((rows) => rows.filter((row) => row.id !== account.id));
      onNotify(t("users.deleted"));
      await load().catch(onError);
      onChanged?.();
      onAccountsChanged?.();
    } catch (error) { onError(error); }
    finally { setBusy(false); }
  };

  const unlock = async (account: UserAccount) => {
    if (!await askConfirm(t("users.unlockConfirm", { name: account.username }), t("users.unlockSignIn"), false)) return;
    setBusy(true);
    try {
      await api.unlockSignIn(account.id);
      onNotify(t("users.unlocked"));
      await load();
    } catch (error) { onError(error); }
    finally { setBusy(false); }
  };

  return <div className="user-manager">
    {restricted
      ? <p className="identify-hint">{t("users.restrictedHint")}</p>
      : <div className="library-manager-actions">
        {/* Every grant list has to be on hand before an account can be made: a create dialog
            missing a list would grant what it cannot show, or silently grant nothing. */}
        <button className="primary" disabled={!loaded || busy} onClick={(event) => { event.currentTarget.focus({ preventScroll: true }); setCreating(true); }}><Plus/> {t("users.addAccount")}</button>
        <button onClick={() => read()} disabled={busy}><RefreshCw/> {t("common.refresh")}</button>
      </div>}
    {accounts.map((account) => {
      const lockedUntil = signInLocks.get(account.id);
      const trakt = account.trackers?.find((tracker) => tracker.provider === "trakt");
      return <article className="library-admin-row user-admin-row" key={account.id}>
        <div className="library-admin-head user-admin-head">
          <div className="library-admin-title user-admin-title">
            <div className="user-admin-name">
              <Avatar name={account.username} avatar={account.avatar} size={40}/>
              <strong>{account.username}</strong>
            </div>
            <small className="user-admin-state">
              {accountRoleName(account, roles)}
              {account.child && <i className="library-badge profile-marker" title={t("users.childHint")}>{t("users.childBadge")}</i>}
              {account.disabled && <i className="library-badge off">{t("users.disabled")}</i>}
              {account.mustChangePassword && <i className="library-badge warn">{t("users.mustChangePassword")}</i>}
              {account.twoFactor && <i className="library-badge">{t("users.twoFactorBadge")}</i>}
              {trakt && <i className={`library-badge${trakt.state === "ok" ? "" : " warn"}`}
                title={trakt.state === "ok" ? t("users.traktBadgeHint", { name: trakt.serviceUserName })
                  : t(trakt.state === "limit" ? "trakt.limit" : "trakt.needsSignIn")}>{t("users.traktBadge")}</i>}
              {lockedUntil !== undefined && <i className="library-badge warn"
                title={t("users.signInLockedUntil", { time: shortTimeText(lockedUntil) })}>{t("users.signInLocked")}</i>}
            </small>
          </div>
        </div>
        <small className="library-admin-counts">{account.role === "admin"
          ? t("users.seesEverything")
          : t("users.counts", { libraries: account.libraries + (account.remoteLibraries ?? 0), addons: account.addons })}</small>
        <small className="user-admin-seen">{lastSeenText(account.lastActiveAt ?? account.lastSeenAt)}</small>
        {!restricted && <footer className="library-admin-footer">
          {lockedUntil !== undefined && <button onClick={() => void unlock(account)} disabled={busy}>{t("users.unlockSignIn")}</button>}
          {account.deviceCount !== undefined && <button onClick={(event) => {
            event.currentTarget.focus({ preventScroll: true });
            setDevicesOf(account);
          }} disabled={busy}>
            {t("devices.adminButton", { count: account.deviceCount })}</button>}
          {/* The lists are re-read as the dialog opens. They were loaded when Settings mounted,
              and what an addon's switch says is an administrator's to change from another page
              -- a badge that reports "off" for something switched on since is worse than no
              badge at all. */}
          <button onClick={(event) => { event.currentTarget.focus({ preventScroll: true }); setEditingId(account.id); read(); }} disabled={busy}>{t("users.edit")}</button>
        </footer>}
      </article>;
    })}
    {(failed || !loaded && !accounts.length) && <SettingsLoad failed={failed} onRetry={read}/>}
    {loaded && !accounts.length && <p className="identify-hint">{t("users.empty")}</p>}
    {roles.length > 0 && <RoleManager roles={roles} restricted={restricted} onNotify={onNotify} onError={onError}
      onChanged={async () => { await load(); }}/>}
    {devicesOf && <UserDevicesDialog account={devicesOf} session={session} onClose={() => setDevicesOf(null)} onNotify={onNotify} onError={onError}
      onChanged={() => void api.users().then(setAccounts).catch(onError)}/>}
    {(creating || editing) && <UserEditDialog account={editing} accounts={accounts} roles={roles} libraries={libraries} remoteLibraries={remoteLibraries} addons={addons} grantsReady={loaded} onRetryGrants={() => read()}
      session={session} restricted={restricted} onSignInHere={onSignInHere} onClose={() => { setCreating(false); setEditingId(null); }}
      onReloadAccounts={async () => { await load(); }}
      onCreated={async (created) => {
        setAccounts((rows) => [...rows, created]);
        setCreating(false);
        setEditingId(created.id);
        // Re-read every grant list: a grant on the fresh account may have landed or failed, and
        // what the ticks show has to be what the server kept.
        await load().catch(onError);
        onChanged?.();
      }}
      onUpdated={(next) => { replace(next); onAccountsChanged?.(); void api.roles().then(setRoles).catch(() => undefined); }} onLibraryUpdated={(library) => {
        updateGrantCounts("libraries", libraries.find((row) => row.id === library.id)?.visibleTo ?? [], library.visibleTo ?? []);
        setLibraries((rows) => rows.map((row) => row.id === library.id ? library : row));
      }}
      onRemoteLibraryUpdated={(remote) => {
        updateGrantCounts("remoteLibraries", remoteLibraries.find((row) => row.id === remote.id)?.allowedUsers ?? [], remote.allowedUsers);
        setRemoteLibraries((rows) => rows.map((row) => row.id === remote.id ? remote : row));
      }}
      onAddonUpdated={(addon) => {
        updateGrantCounts("addons", addons.find((row) => row.key === addon.key)?.allowedUsers ?? [], addon.allowedUsers ?? []);
        setAddons((rows) => rows.map((row) => row.key === addon.key ? addon : row));
        onAddonsChanged?.();
      }}
      onChanged={onChanged} onRemove={remove} onNotify={onNotify} onError={onError}/>}
  </div>;
}

/** Everything an administrator decides about one person. Each block writes on its own, the
 *  way the rest of Settings does, so the dialog has no save button to press. */
function UserEditDialog({ account, accounts, roles, libraries, remoteLibraries, addons, grantsReady, onRetryGrants, session, restricted = false, onSignInHere, onClose, onCreated, onUpdated,
  onLibraryUpdated, onRemoteLibraryUpdated, onAddonUpdated, onChanged, onRemove, onNotify, onError, onReloadAccounts }: {
  account: UserAccount | null; accounts: UserAccount[]; roles: AccountRole[]; libraries: LibraryView[];
  remoteLibraries: AdminRemoteLibrary[]; addons: Addon[]; session: Session; restricted?: boolean; grantsReady: boolean; onRetryGrants: () => void;
  onSignInHere?: (username: string) => void;
  onClose: () => void; onCreated: (created: UserAccount) => Promise<void>; onUpdated: (next: UserAccount) => void;
  onLibraryUpdated: (library: LibraryView) => void; onRemoteLibraryUpdated: (remote: AdminRemoteLibrary) => void;
  onAddonUpdated: (addon: Addon) => void;
  onChanged?: () => void; onRemove: (account: UserAccount) => Promise<void>;
  onNotify: (message: string) => void; onError: (error: unknown) => void; onReloadAccounts: () => Promise<void>;
}) {
  useI18n();
  const overlay = useRef<HTMLDivElement>(null);
  useDialogFocus(overlay);
  useDialogViewport(overlay);
  const creating = !account;
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [role, setRole] = useState<UserRole>("user");
  const [roleId, setRoleId] = useState("viewer");
  const [busy, setBusy] = useState(false);
  const [pinEditing, setPinEditing] = useState(false);
  const [pin, setPin] = useState("");
  const [pinError, setPinError] = useState("");
  const [avatarPicker, setAvatarPicker] = useState(false);
  const [tvRevealOpen, setTvRevealOpen] = useState(false);
  const [homeLists, setHomeLists] = useState<Array<{ id: string; name: string }> | null>(null);
  /** What a new account will be granted the moment it exists. Everything switched on is
   *  ticked to begin with, because an account that can see nothing is a support call rather
   *  than a safe default -- but the ticks are shown and can be cleared, so the grant is the
   *  administrator's decision either way and nothing is written they cannot see. Something
   *  switched off starts unticked, since granting it would promise what does not work, and
   *  can still be ticked for when it comes back.
   *
   *  Only the departures from that default are held, not the ticks themselves: the lists
   *  arrive from the server and a snapshot taken at mount would be empty if the dialog
   *  opened first, silently granting nothing. */
  /** One pane at a time. Four blocks stacked in a scrolling column meant a grant list was a
   *  small box scrolling inside a long page that also scrolled -- two scrollbars fighting over
   *  one gesture, and on a phone held sideways the whole thing was a squeeze. A pane fills the
   *  dialog instead, so each list scrolls where the eye already is. */
  const [tab, setTab] = useState<"account" | "libraries" | "addons">("account");
  const [override, setOverride] = useState<Record<string, boolean>>({});
  // One map over two namespaces, so a library id and an addon key are kept apart.
  const willGrant = (key: string, enabled: boolean) => override[key] ?? enabled;
  const pick = (key: string, on: boolean) => setOverride((current) => ({ ...current, [key]: on }));
  const libraryKey = (id: string) => `library:${id}`;
  const remoteKey = (id: string) => `remote:${id}`;
  const addonKey = (key: string) => `addon:${key}`;

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape" && !busy && !avatarPicker && !tvRevealOpen) onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [avatarPicker, busy, onClose, tvRevealOpen]);

  useEffect(() => {
    if (!account?.child) return;
    let live = true;
    api.lists()
      .then((answer) => {
        if (live) setHomeLists((answer.lists ?? []).filter((list) => list.own).map((list) => ({ id: list.id, name: list.name })));
      })
      .catch((failure) => { if (live) onError(failure); });
    return () => { live = false; };
  }, [account?.id, account?.child]);

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    try { await action(); }
    catch (error) { onError(error); }
    finally { setBusy(false); }
  };
  // Both views of one account: what it is now, and what a new one is being asked to be.
  const currentRole = creating ? role : account.role;
  const currentRoleId = creating ? roleId : account.roleId;
  const heldRole = roles.find((entry) => entry.id === currentRoleId);
  const pickRole = (value: string) => {
    if (creating) {
      setRole(value === "admin" ? "admin" : "user");
      if (value !== "admin") setRoleId(value);
      return;
    }
    void patch(value === "admin" ? { role: "admin" } : { role: "user", roleId: value });
  };
  const locked = Boolean(account && isLastAdmin(account, accounts));
  const self = Boolean(account && sameName(account.username, session.username));
  const trakt = account?.trackers?.find((tracker) => tracker.provider === "trakt");
  const resetTwoFactor = async () => {
    if (!account || !await askConfirm(t("users.twoFactorResetConfirm", { name: account.username }), t("users.twoFactorReset"))) return;
    void run(async () => {
      onUpdated(await api.disableUserTwoFactor(account.id));
      onNotify(t("users.twoFactorResetDone", { name: account.username }));
    });
  };
  const disconnectTrakt = async () => {
    if (!account || !trakt || !await askConfirm(t("users.traktDisconnectConfirm", { name: account.username }), t("users.traktDisconnect"))) return;
    void run(async () => {
      await api.disconnectUserTracker(account.id, "trakt");
      onNotify(t("users.traktDisconnected", { name: account.username }));
      await onReloadAccounts();
    });
  };

  const patch = (body: { role?: UserRole; roleId?: string; disabled?: boolean; unlock?: "none" | "pin"; child?: boolean; catalogue?: boolean; homeList?: string | null; sessionDays?: number; remoteQuality?: RemoteQualitySetting | null; subtitleAutoSync?: boolean; styledSubtitles?: boolean }) => {
    if (!account) return Promise.resolve();
    return run(async () => { onUpdated(await api.updateUser(account.id, body)); });
  };
  const setProfilePin = () => {
    if (!account) return;
    if (!/^[0-9]{4,8}$/.test(pin)) {
      setPinError(t("err.pinFormat"));
      return;
    }
    void run(async () => {
      const updated = await api.setUserPin(account.id, pin);
      onUpdated(updated);
      setPin("");
      setPinEditing(false);
      setPinError("");
      onNotify(t("profiles.pinSaved"));
    });
  };
  const removeProfilePin = () => {
    if (!account) return;
    void run(async () => {
      const updated = await api.setUserPin(account.id, null);
      onUpdated(updated);
      setPin("");
      setPinEditing(false);
      setPinError("");
      onNotify(t("profiles.pinRemoved"));
    });
  };
  const updateAvatar = async (preset: string | null): Promise<AvatarValue | undefined> => {
    if (!account) return undefined;
    const answer = await api.setUserAvatar(account.id, preset);
    const avatar = answer.avatar ?? undefined;
    const next = { ...account };
    if (avatar) next.avatar = avatar;
    else delete next.avatar;
    onUpdated(next);
    return avatar;
  };
  const uploadAvatar = async (image: Blob): Promise<AvatarValue | undefined> => {
    if (!account) return undefined;
    const answer = await api.uploadUserAvatar(account.id, image);
    const avatar = answer.avatar ?? undefined;
    const next = { ...account };
    if (avatar) next.avatar = avatar;
    else delete next.avatar;
    onUpdated(next);
    return avatar;
  };
  const canApply = () => password.length >= 6 && (!creating || (grantsReady && name.trim().length >= 3));
  const applyPassword = () => void run(async () => {
    if (creating) {
      const created = await api.createUser({
        username: name.trim(), password, role, ...(role === "admin" ? {} : { roleId }),
      });
      setPassword("");
      // The account exists from here on, so a grant that fails must not look like a creation
      // that failed. Every write is tried on its own and a refusal is reported without stopping
      // the rest or the creation itself; the dialog then opens on the account where the ticks
      // show what actually landed, so the create button is gone and cannot be pressed again.
      const failures: unknown[] = [];
      const attempt = async (write: () => Promise<void>) => {
        try { await write(); } catch (error) { failures.push(error); }
      };
      if (created.role !== "admin") {
        for (const library of libraries) {
          if (!willGrant(libraryKey(library.id), library.enabled)) continue;
          await attempt(async () => onLibraryUpdated(await api.updateLibrary(library.id, { visibleTo: [...new Set([...(library.visibleTo ?? []), created.id])] })));
        }
        for (const remote of remoteLibraries) {
          if (!willGrant(remoteKey(remote.id), remote.enabled)) continue;
          await attempt(async () => onRemoteLibraryUpdated({ ...remote, ...(await api.updateRemoteLibrary(remote.id, { allowedUsers: [...new Set([...remote.allowedUsers, created.id])] })) }));
        }
        for (const addon of addons) {
          if (!willGrant(addonKey(addon.key), addon.enabled)) continue;
          await attempt(async () => onAddonUpdated(await api.updateAddon(addon.key, { allowedUsers: [...new Set([...(addon.allowedUsers ?? []), created.id])] })));
        }
      }
      await onCreated(created);
      onNotify(t("users.added"));
      if (failures.length) onError(failures[0]);
      return;
    }
    if (!account) return;
    onUpdated(await api.setUserPassword(account.id, password));
    setPassword("");
    onNotify(t("users.passwordSet"));
  });
  const libraryRoleOf = (libraryId: string) => account?.libraryRoles?.find((entry) => entry.libraryId === libraryId)?.roleId;
  const withLibraryRole = (libraryId: string, next: string | null): UserAccount => ({
    ...account!, libraryRoles: [
      ...(account!.libraryRoles ?? []).filter((entry) => entry.libraryId !== libraryId),
      ...(next === null ? [] : [{ libraryId, roleId: next }]),
    ],
  });
  const setLibraryRole = (library: { id: string }, next: string | null, remote = false) => {
    if (!account) return;
    void run(async () => {
      await api.setLibraryRole(library.id, account.id, next, remote);
      onUpdated(withLibraryRole(library.id, next));
    });
  };
  /** A child may change nothing whatever its stored roles say; switching the child off brings
   *  them back, so it is said before it happens. */
  const setChild = async (value: boolean) => {
    if (!account) return;
    if (!value) {
      const named = (id?: string) => { const entry = roles.find((candidate) => candidate.id === id); return entry ? roleName(entry) : ""; };
      const kept = [named(account.roleId), ...(account.libraryRoles ?? []).flatMap((entry) => {
        const library = [...libraries, ...remoteLibraries].find((candidate) => candidate.id === entry.libraryId);
        return library ? [`${library.name}: ${named(entry.roleId)}`] : [];
      })].filter(Boolean).join(" · ");
      if (kept && !await askConfirm(t("users.childOffConfirm", { name: account.username, roles: kept }), t("users.childOff"), false)) return;
    }
    await patch({ child: value });
  };
  /** A tick writes to the resource, not to the account: the grant list lives on the library
   *  and on the addon, and the whole list goes back so a refusal leaves the row as it was. */
  const setLibraryGrant = (library: LibraryView, granted: boolean) => {
    if (!account) return;
    void run(async () => {
      const current = library.visibleTo ?? [];
      const next = granted ? [...new Set([...current, account.id])] : current.filter((entry) => entry !== account.id);
      onLibraryUpdated(await api.updateLibrary(library.id, { visibleTo: next }));
      if (!granted && libraryRoleOf(library.id)) onUpdated(withLibraryRole(library.id, null));
      onChanged?.();
    });
  };
  /** The remote grant lives on the remote library's own `allowedUsers`, so the whole list goes
   *  back with this account added or removed and every other account keeps its tick. */
  const setRemoteLibraryGrant = (remote: AdminRemoteLibrary, granted: boolean) => {
    if (!account) return;
    void run(async () => {
      const current = remote.allowedUsers;
      const next = granted ? [...new Set([...current, account.id])] : current.filter((entry) => entry !== account.id);
      onRemoteLibraryUpdated({ ...remote, ...(await api.updateRemoteLibrary(remote.id, { allowedUsers: next })) });
      if (!granted && libraryRoleOf(remote.id)) onUpdated(withLibraryRole(remote.id, null));
      onChanged?.();
    });
  };
  const setAddonGrant = (addon: Addon, granted: boolean) => {
    if (!account) return;
    void run(async () => {
      const current = addon.allowedUsers ?? [];
      const next = granted ? [...new Set([...current, account.id])] : current.filter((entry) => entry !== account.id);
      onAddonUpdated(await api.updateAddon(addon.key, { allowedUsers: next }));
    });
  };

  /** An administrator sees every library and addon by role, so those two panes would each hold
   *  one sentence. They are left out, and a strip of one tab is not drawn at all. */
  const tabs = currentRole === "admin"
    ? [{ id: "account" as const, label: t("users.accountHeading"), count: undefined }]
    : [
      { id: "account" as const, label: t("users.accountHeading"), count: undefined },
      { id: "libraries" as const, label: t("users.librariesHeading"), count: libraries.length + remoteLibraries.length },
      { id: "addons" as const, label: t("users.addonsHeading"), count: addons.length },
    ];
  // Promoting somebody while their addons are on screen must not leave the dialog empty.
  useEffect(() => { if (!tabs.some((entry) => entry.id === tab)) setTab("account"); }, [currentRole]);
  const tabProps = useRovingTabs<"account" | "libraries" | "addons">(
    tabs.map((entry) => entry.id), tab, setTab);

  /** The tab already names the pane, so repeating it inside is noise -- and on a phone held
   *  sideways it is noise that costs a row of the list. Kept for the one case with no strip. */
  const heading = (text: string) =>
    tabs.length > 1 ? null : <div className="library-picker-section-head"><h3>{text}</h3></div>;
  const grant = (label: string, badge: ReactNode, checked: boolean, ariaLabel: string, onChange: (value: boolean) => void, key = ariaLabel) =>
    <label className="user-grant-row" key={key}>
      <input type="checkbox" checked={checked} disabled={busy || !grantsReady} aria-label={ariaLabel}
        onChange={(event) => onChange(event.target.checked)}/>
      <span className="user-grant-name">{label}</span>
      {badge}
    </label>;
  const roleSelect = (name: string, held: string | undefined, onPick: (next: string | null) => void) => !account?.child
    && <select value={held ?? ""} disabled={busy || !grantsReady || restricted} aria-label={t("roles.inLibraryLabel", { library: name })}
      onChange={(event) => onPick(event.target.value || null)}>
      <option value="">{t("roles.sameAsAccount")}</option>
      {offeredLibraryRoles(roles, held).map((entry) => <option key={entry.id} value={entry.id}>{roleName(entry)}</option>)}
    </select>;
  const switchFor = (label: string, hint: string, checked: boolean, disabled: boolean, onChange: (value: boolean) => void) =>
    <label className="user-switch">
      <span className="switch"><input type="checkbox" checked={checked} disabled={busy || disabled} aria-label={label}
        onChange={(event) => onChange(event.target.checked)}/><span/></span>
      <span><strong>{label}</strong>{hint && <small>{hint}</small>}</span>
    </label>;

  return <div ref={overlay} tabIndex={-1} className="identify-overlay" role="dialog" aria-modal="true" aria-label={t(creating ? "users.addAccount" : "users.editAccount")}
    onClick={(event) => { if (event.target === event.currentTarget && !busy) onClose(); }}>
    <div className="panel identify-card dialog-split user-edit-card">
      <div className="identify-head">
        <h2>{creating ? t("users.addAccount") : account.username}</h2>
        <button type="button" className="icon-button" aria-label={t("common.close")} disabled={busy} onClick={onClose}><X/></button>
      </div>
      {tabs.length > 1 && <div className="filter-tabs user-edit-tabs" role="tablist" aria-label={t("users.editAccount")}>
        {tabs.map(({ id, label, count }) =>
          <button key={id} type="button" role="tab" id={`user-tab-${id}`} aria-controls={`user-pane-${id}`}
            aria-selected={tab === id} className={tab === id ? "active" : undefined} onClick={() => setTab(id)}
            {...tabProps(id)}>
            {label}{count === undefined ? null : <i>{count}</i>}
          </button>)}
      </div>}
      <div className="dialog-body user-edit-body" role="tabpanel" id={`user-pane-${tab}`} aria-labelledby={`user-tab-${tab}`}>
        {tab === "account" && <section className="user-edit-section">
          {heading(t("users.accountHeading"))}
          <div className="user-edit-fields">
            <label className="user-edit-field"><span>{t("auth.username")}</span>
              {creating
                ? <input value={name} autoComplete="off" aria-label={t("auth.username")} placeholder={t("auth.usernameHint")}
                    onChange={(event) => setName(event.target.value)}/>
                : <input value={account.username} readOnly aria-label={t("auth.username")}/>}
            </label>
            <label className="user-edit-field"><span>{t("users.role")}</span>
              <select value={currentRole === "admin" ? "admin" : currentRoleId} disabled={busy || locked || !roles.length} aria-label={t("users.role")}
                onChange={(event) => pickRole(event.target.value)}>
                {offeredRoles(roles, currentRoleId).map((entry) => <option key={entry.id} value={entry.id}>{roleName(entry)}</option>)}
                <option value="admin">{t("users.administrator")}</option>
              </select>
              {currentRole !== "admin" && heldRole && <small>{account?.child ? t("roles.notForChild") : roleSummary(heldRole)}</small>}
            </label>
            {account && <label className="user-edit-field">
              <span>{t("settings.remoteQuality")}</span>
              <select aria-label={t("settings.remoteQuality")} value={account.remoteQuality ?? "inherit"} disabled={busy || restricted}
                onChange={(event) => {
                  const value = event.target.value;
                  void patch({
                    remoteQuality: value === "inherit" ? null : value === "none" ? "none" : Number(value) as RemoteQualityTier,
                  });
                }}>
                <option value="inherit">{t("settings.remoteQualityInherit")}</option>
                <option value="none">{t("settings.remoteQualityNone")}</option>
                {REMOTE_QUALITY_TIERS.map((height) => <option key={height} value={height}>{height}p</option>)}
              </select>
              <small>{t("settings.remoteQualityHint")}</small>
            </label>}
            {account && <label className="user-edit-field">
              <span>{t("settings.subtitleAutoSync")}</span>
              <label className="switch"><input type="checkbox" role="switch" aria-label={t("settings.subtitleAutoSync")} checked={account.subtitleAutoSync === true} disabled={busy || restricted} onChange={(event) => void patch({ subtitleAutoSync: event.target.checked })}/><span/></label>
              <small>{t("settings.subtitleAutoSyncHint")}</small>
            </label>}
            {account && <label className="user-edit-field">
              <span>{t("settings.styledSubtitles")}</span>
              <label className="switch"><input type="checkbox" role="switch" aria-label={t("settings.styledSubtitles")} checked={account.styledSubtitles === true} disabled={busy || restricted} onChange={(event) => void patch({ styledSubtitles: event.target.checked })}/><span/></label>
              <small>{t("settings.styledSubtitlesHint")}</small>
            </label>}
          </div>
          {account && <div className="avatar-setting-row">
            <Avatar name={account.username} avatar={account.avatar} size={64}/>
            <button type="button" disabled={busy} onClick={() => setAvatarPicker(true)}>{t("avatar.change")}</button>
          </div>}
          {account && switchFor(t("users.enabled"), "", !account.disabled, locked, (value) => void patch({ disabled: !value }))}
          {account && !self && !account.disabled && !restricted && <div className="setting-actions">
            <button type="button" disabled={busy} onClick={() => onSignInHere?.(account.username)}>
              <LogIn/> {t("users.signInHere")}
            </button>
          </div>}
          {locked && <p className="identify-hint">{t("users.lastAdminHint")}</p>}
          {account && currentRole === "user" && <>
            {switchFor(t("users.child"), t("users.childHint"), Boolean(account.child), false, (value) => void setChild(value))}
            {account.child && switchFor(t("users.catalogue"), t("users.catalogueHint"), Boolean(account.catalogue), false,
              (value) => void patch({ catalogue: value }))}
            {account.child && <label className="user-edit-field">
              <span>{t("users.homeList")}</span>
              <select aria-label={t("users.homeList")} value={account.homeList ?? ""} disabled={busy}
                onChange={(event) => void patch({ homeList: event.target.value || null })}>
                <option value="">{t("users.homeListNone")}</option>
                {account.homeList && !homeLists?.some((list) => list.id === account.homeList) && <option value={account.homeList}>{account.homeListName ?? account.homeList}</option>}
                {homeLists?.map((list) => <option key={list.id} value={list.id}>{list.name}</option>)}
              </select>
              <small>{t("users.homeListHint")}</small>
            </label>}
          </>}
          {account && currentRole === "user" && account.child && !account.disabled &&
            <TvAddonSettings variant="embedded" child={{ id: account.id, username: account.username }}
              session={session} restricted={restricted} onNotify={onNotify} onError={onError}
              onRevealOpenChange={setTvRevealOpen}/>}
          {account && <>
            <label className="user-edit-field">
              <span>{t("users.sessionLifetime")}</span>
              <select aria-label={t("users.sessionLifetime")} value={account.sessionDays} disabled={busy}
                onChange={(event) => void patch({ sessionDays: Number(event.target.value) })}>
                {SESSION_LIFETIME_DAYS.map((days) => <option key={days} value={days}>{t(SESSION_LIFETIME_KEYS[days])}</option>)}
              </select>
            </label>
            <p className="identify-hint">{t("users.sessionLifetimeHint")}</p>
          </>}
          <div className="user-edit-password">
            <label className="user-edit-field"><span>{t(creating ? "auth.password" : "users.password")}</span>
              <PasswordInput value={password} autoComplete="new-password" aria-label={t(creating ? "auth.password" : "users.password")}
                onChange={(event) => setPassword(event.target.value)}
                onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); if (canApply()) applyPassword(); } }}/>
            </label>
            <button type="button" className={creating ? "primary" : undefined} disabled={busy || !canApply()}
              onClick={applyPassword}>{t(creating ? "auth.createAccount" : "users.password")}</button>
          </div>
          <p className="identify-hint">{t(creating ? "users.newAccountHint" : "users.passwordHint")} {currentRole === "admin" && t("auth.adminPasswordLength")}</p>
          {account && <section className="profile-block">
            <h3><Users/> {t("users.profileSwitching")}</h3>
            {account.role === "admin" || account.twoFactor
              ? <p className="identify-hint">{t("profiles.openWithAlwaysPin")}</p>
              : <label className="user-edit-field profile-unlock-select">
                  <span>{t("users.unlock")}</span>
                  <select aria-label={t("users.unlock")} value={account.unlock === "none" ? "none" : "pin"} disabled={busy}
                    onChange={(event) => void patch({ unlock: event.target.value as "none" | "pin" })}>
                    <option value="none">{t("users.unlockNone")}</option>
                    <option value="pin">{t("users.unlockPin")}</option>
                  </select>
                </label>}
            {account.unlock === "password" && <p className="identify-hint">
              {t(account.twoFactor ? "profiles.noPinYetTwoFactor" : "profiles.noPinYet")}
            </p>}
            <div className="profile-pin-state">
              <span><KeyRound/> {t(account.hasPin ? "profiles.pinIsSet" : "profiles.pinNone")}</span>
              {!pinEditing && <>
                <button type="button" disabled={busy} onClick={() => { setPinEditing(true); setPinError(""); }}>{t(account.hasPin ? "profiles.changePin" : "profiles.setPin")}</button>
                {account.hasPin && <button type="button" disabled={busy} onClick={removeProfilePin}>{t("common.remove")}</button>}
              </>}
            </div>
            {pinEditing && <div className="profile-pin-edit">
              <label className="user-edit-field">
                <span>{t("profiles.newPin")}</span>
                <PasswordInput aria-label={t("profiles.newPin")} inputMode="numeric" autoComplete="off" maxLength={8}
                  value={pin} onChange={(event) => { setPin(event.target.value); setPinError(""); }}/>
              </label>
              {pinError && <p className="login-error" role="alert">{pinError}</p>}
              <div className="setting-actions">
                <button type="button" disabled={busy} onClick={() => { setPinEditing(false); setPin(""); setPinError(""); }}>{t("common.cancel")}</button>
                <button type="button" className="primary" disabled={busy} onClick={setProfilePin}>{t("profiles.pinConfirm")}</button>
              </div>
            </div>}
            <p className="identify-hint">{t("profiles.pinHint")}</p>
          </section>}
          {/* An administrator has no grant panes, so the account pane is where the dialog says
              why: otherwise the tabs simply vanish on promotion with nothing in their place. */}
          {currentRole === "admin" && <p className="identify-hint">{t("users.seesEverything")}</p>}
          {account && <div className="user-edit-danger">
            {account.twoFactor && !self && !restricted && <button type="button" className="danger" disabled={busy} onClick={resetTwoFactor}>
              {t("users.twoFactorReset")}</button>}
            {trakt && !restricted && <button type="button" className="danger" disabled={busy} onClick={disconnectTrakt}>
              {t("users.traktDisconnect")}</button>}
            <button type="button" className="danger" disabled={busy || locked || self} onClick={() => void onRemove(account)}>
              <Trash2/> {t("users.deleteAccount")}</button>
            {self && !locked && <p className="identify-hint">{t("users.selfDeleteHint")}</p>}
          </div>}
        </section>}
        {tab === "libraries" && <section className="user-edit-section">
          {heading(t("users.librariesHeading"))}
          {currentRole === "admin"
            ? <p className="identify-hint">{t("users.seesEverything")}</p>
            : <>
              <div className="user-grant-list">
                {!grantsReady && <button type="button" disabled={busy} onClick={onRetryGrants}>{t("common.refresh")}</button>}
                {libraries.length > 0 && <div className="user-grant-head">{t("users.localLibraries")}</div>}
                {libraries.map((library) => {
                  const held = libraryRoleOf(library.id);
                  const seen = account ? (library.visibleTo ?? []).includes(account.id) : false;
                  return <div className="user-grant-library" key={library.id}>{grant(library.name, <><i className="library-badge">{libraryTypeLabel(library.type)}</i>
                    {!library.enabled && <i className="library-badge off">{t("library.disabled")}</i>}</>,
                    account ? (library.visibleTo ?? []).includes(account.id) : willGrant(libraryKey(library.id), library.enabled),
                    t("users.grantLibrary", { library: library.name }),
                    (value) => account ? setLibraryGrant(library, value) : pick(libraryKey(library.id), value))}
                    {seen && roleSelect(library.name, held, (next) => setLibraryRole(library, next))}
                  </div>;
                })}
                {remoteLibraries.length > 0 && <div className="user-grant-head">{t("mediaServer.remoteTitle")}</div>}
                {remoteLibraries.map((remote) => {
                  const name = duplicateRemoteName(remote, remoteLibraries) ? `${remote.name} (${remote.connectionName || remote.connectionId})` : remote.name;
                  return <div className="user-grant-library" key={remote.id}>{grant(name, <>{remote.provider && <i className="library-badge">{mediaServerLabel(remote.provider)}</i>}
                    <i className="library-badge">{libraryTypeLabel(remote.type)}</i>
                    {!remote.enabled && <i className="library-badge off">{t("library.disabled")}</i>}</>,
                    account ? remote.allowedUsers.includes(account.id) : willGrant(remoteKey(remote.id), remote.enabled),
                    remoteGrantLabel(remote, remoteLibraries),
                    (value) => account ? setRemoteLibraryGrant(remote, value) : pick(remoteKey(remote.id), value))}
                    {account && remote.allowedUsers.includes(account.id) && roleSelect(name, libraryRoleOf(remote.id), (next) => setLibraryRole(remote, next, true))}
                  </div>;
                })}
              </div>
              {creating ? <p className="identify-hint">{t("users.grantsOnCreate")}</p>
                : !account.child && libraries.length + remoteLibraries.length > 0 && <p className="identify-hint">{t("roles.libraryHint")}{remoteLibraries.length > 0 && ` ${t("roles.remoteLibraryHint")}`}</p>}
            </>}
        </section>}
        {tab === "addons" && <section className="user-edit-section">
          {heading(t("users.addonsHeading"))}
          {currentRole === "admin"
            ? <p className="identify-hint">{t("users.seesEverything")}</p>
            : <div className="user-grant-list">{addons.map((addon) =>
                grant(addon.manifest.name, <><i className="library-badge">{addonRoleLabel(addon.role)}</i>
                  {!addon.enabled && <i className="library-badge off">{t("addons.badgeOff")}</i>}</>,
                  account ? (addon.allowedUsers ?? []).includes(account.id) : willGrant(addonKey(addon.key), addon.enabled),
                  t("users.grantAddon", { addon: addon.manifest.name }),
                  (value) => account ? setAddonGrant(addon, value) : pick(addonKey(addon.key), value)))}</div>}
        </section>}
      </div>
      {avatarPicker && account && <AvatarPicker
        name={account.username}
        avatar={account.avatar}
        allowUpload
        onPreset={updateAvatar}
        onUpload={uploadAvatar}
        onClose={() => setAvatarPicker(false)}
      />}
    </div>
  </div>;
}
