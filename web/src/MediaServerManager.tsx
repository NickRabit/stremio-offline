import { useEffect, useRef, useState, type ReactNode } from "react";
import { placesOutdated } from "./page-places";
import { createPortal } from "react-dom";
import { ArrowDown, ArrowUp, Check, KeyRound, Library, Pencil, Plus, RefreshCw, SlidersHorizontal, Trash2, X } from "lucide-react";
import { useDialogFocus } from "./dialog-focus";
import { useDialogViewport } from "./dialog-viewport";
import { api, ApiError, describeError } from "./api";
import { DownloadRuleEditor, type DownloadRuleKind } from "./DownloadRuleEditor";
import { t, useI18n, type Key } from "./i18n";
import { browseModesFor, mediaServerLabel, mediaServerSignsOut, offeredMediaServerKinds, type MediaServerKindCapabilities } from "./media-server-kinds";
import type { AddonDownloadSettings, AdminRemoteLibrary, DownloadTargetSettings, LibraryType, LibraryView, MediaServerConnection, MediaServerProvider, MediaServerStatus, PlexResource, ProviderLibrary, RemoteBrowseMode, RemoteChangeRights, UserAccount } from "./types";
import { PasswordInput } from "./PasswordInput";

const STATUS_KEY: Record<MediaServerStatus, "mediaServer.status.disabled" | "mediaServer.status.available" | "mediaServer.status.unavailable" | "mediaServer.status.reauthentication-required" | "mediaServer.status.identity-changed"> = {
  disabled: "mediaServer.status.disabled",
  available: "mediaServer.status.available",
  unavailable: "mediaServer.status.unavailable",
  "reauthentication-required": "mediaServer.status.reauthentication-required",
  "identity-changed": "mediaServer.status.identity-changed",
};

const TYPE_KEY = (type: LibraryType | "season" | "episode") =>
  type === "movie" ? "mediaServer.type.movie" : type === "series" ? "mediaServer.type.series"
  : type === "season" ? "mediaServer.type.season" : type === "episode" ? "mediaServer.type.episode" : "library.libraryTypeMixed";

const statusClass = (status: MediaServerStatus) => status === "available" ? "" : status === "disabled" ? "off" : "warn";

/** What the one removal dialog is about to take away: a whole connection or one attached library. */
type Removal = { kind: "connection"; connection: MediaServerConnection } | { kind: "library"; library: AdminRemoteLibrary };

/** The standard dialog shell: head with an X, a scrolling body, a footer of buttons. */
function Dialog({ title, cardClass, bodyClass, footerClass, onClose, children, footer, busy }: {
  title: string; cardClass?: string; bodyClass?: string; footerClass?: string; onClose: () => void; children: ReactNode; footer?: ReactNode; busy?: boolean;
}) {
  const overlay = useRef<HTMLDivElement>(null);
  useDialogFocus(overlay);
  useDialogViewport(overlay);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape" && !busy) onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onClose]);
  return createPortal(<div ref={overlay} tabIndex={-1} className="identify-overlay" role="dialog" aria-modal="true" aria-label={title}
    onClick={(event) => { if (event.target === event.currentTarget && !busy) onClose(); }}>
    <div className={`panel identify-card dialog-split ${cardClass ?? ""}`}>
      <div className="identify-head">
        <h2>{title}</h2>
        <button type="button" className="icon-button" aria-label={t("common.close")} disabled={busy} onClick={onClose}><X/></button>
      </div>
      <div className={`dialog-body${bodyClass ? ` ${bodyClass}` : ""}`}>{children}</div>
      {footer && <footer className={`dialog-foot${footerClass ? ` ${footerClass}` : ""}`}>{footer}</footer>}
    </div>
  </div>, document.body);
}

/** What the switch allows, and what the account the app is signed in with may do on the server. */
function ServerChanges({ connection, linked }: { connection: MediaServerConnection; linked: boolean }) {
  const on = connection.allowChanges === true && connection.status === "available";
  const [allowed, setAllowed] = useState<RemoteChangeRights | null>(null);
  useEffect(() => {
    setAllowed(null);
    if (!on) return;
    const controller = new AbortController();
    api.mediaServerChanges(connection.id, controller.signal).then(setAllowed, () => undefined);
    return () => controller.abort();
  }, [connection.id, connection.generation, on]);
  if (!connection.allowChanges) return null;
  return <p className="identify-hint">{t("mediaServer.allowChangesHint")}{allowed && <> <span role="status">{t(
    allowed.delete === "all" ? "mediaServer.deleteAll" : allowed.delete === "some" ? "mediaServer.deleteSome"
      : connection.provider === "plex" ? "mediaServer.deleteNonePlex" : "mediaServer.deleteNone")}{!allowed.identify && ` ${t("mediaServer.identifyNone")}`}</span></>} {t(linked ? "mediaServer.moveLinked" : "mediaServer.moveNone")}</p>;
}

const Checkbox = ({ checked, disabled, onChange, children }: { checked: boolean; disabled?: boolean; onChange: (value: boolean) => void; children: ReactNode }) =>
  <label className="library-check">
    <span className="switch"><input type="checkbox" checked={checked} disabled={disabled} onChange={(event) => onChange(event.target.checked)}/><span/></span>
    <span>{children}</span>
  </label>;

/** Settings -> Libraries: connect a media server and grant attached libraries. Administrator only. */
export function MediaServerManager({ onError, onChanged, localLibraries = [] }: { onError: (error: unknown) => void; onChanged?: () => void; localLibraries?: LibraryView[] }) {
  useI18n();
  const [connections, setConnections] = useState<MediaServerConnection[] | null>(null);
  const [kinds, setKinds] = useState<MediaServerKindCapabilities[] | undefined>(undefined);
  const [keyConfigured, setKeyConfigured] = useState(true);
  const [libraries, setLibraries] = useState<AdminRemoteLibrary[]>([]);
  const [loadError, setLoadError] = useState("");
  const [users, setUsers] = useState<UserAccount[] | null>(null);
  const [usersError, setUsersError] = useState("");
  // One mutation at a time: a conflicting control is disabled while any of them runs.
  const [busy, setBusy] = useState(false);
  const [dialogError, setDialogError] = useState("");
  const [connecting, setConnecting] = useState(false);
  const [discovering, setDiscovering] = useState<MediaServerConnection | null>(null);
  const [editing, setEditing] = useState<AdminRemoteLibrary | null>(null);
  const [renaming, setRenaming] = useState<MediaServerConnection | null>(null);
  const [reauthenticating, setReauthenticating] = useState<MediaServerConnection | null>(null);
  const [removing, setRemoving] = useState<Removal | null>(null);
  // The control that opened the removal dialog gets focus back when it closes, the way the
  // account menu hands focus back to its trigger.
  const removeTrigger = useRef<HTMLElement | null>(null);

  const load = async () => {
    const [servers, list] = await Promise.all([api.mediaServers(), api.adminRemoteLibraries()]);
    setConnections(servers.connections);
    setKeyConfigured(servers.keyConfigured);
    setKinds(servers.kinds);
    setLibraries(list);
    return list;
  };
  /** After a saved change: a list that cannot be read again is said over the list, never as a
   *  failure of the change, which would be tried a second time. */
  const reload = async () => {
    try { await load(); setLoadError(""); } catch (error) { setLoadError(describeError(error)); }
  };
  const boot = async () => {
    setBusy(true);
    setLoadError("");
    try { await load(); }
    catch (error) { setLoadError(describeError(error)); }
    finally { setBusy(false); }
  };
  const loadUsers = async () => {
    setUsersError("");
    try { setUsers(await api.users()); }
    catch (error) { setUsers(null); setUsersError(describeError(error)); }
  };
  useEffect(() => { void boot(); void loadUsers(); }, []);

  /** A list-level mutation reports through the toast. */
  const runList = async (action: () => Promise<void>) => {
    setBusy(true);
    try { await action(); }
    catch (error) { onError(error); }
    finally { setBusy(false); }
  };
  /** A dialog mutation keeps its failure inside the dialog it belongs to. */
  const runDialog = async (action: () => Promise<void>) => {
    setBusy(true);
    setDialogError("");
    try { await action(); return true; }
    catch (error) { setDialogError(describeError(error)); return false; }
    finally { setBusy(false); }
  };
  const openDialog = (trigger?: HTMLElement) => { trigger?.focus({ preventScroll: true }); setDialogError(""); };

  const providerOf = (connectionId: string) => connections?.find((connection) => connection.id === connectionId);
  /** One sequence over every attached library, whatever server it sits on: this is the same
   *  global `order` the member side draws its roots in, so an arrow moves a row across
   *  connections too. */
  const orderedLibraries = [...libraries].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));

  const toggleConnection = (connection: MediaServerConnection) =>
    runList(async () => { await api.updateMediaServer(connection.id, { enabled: !connection.enabled }); await reload(); onChanged?.(); });
  const allowChanges = (connection: MediaServerConnection, value: boolean) =>
    runList(async () => { await api.updateMediaServer(connection.id, { allowChanges: value }); await reload(); onChanged?.(); });
  const sendMarks = (connection: MediaServerConnection, value: string) =>
    runList(async () => { await api.updateMediaServer(connection.id, { marksFrom: value || null }); await reload(); });
  const requestRemove = (removal: Removal) => {
    removeTrigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    openDialog();
    setRemoving(removal);
  };
  // Only one overlay at a time: the library editor steps aside before the removal dialog opens
  // and Cancel puts it back, so neither is ever drawn on top of the other.
  const requestRemoveLibrary = (library: AdminRemoteLibrary) => { setEditing(null); requestRemove({ kind: "library", library }); };
  const restoreRemoveFocus = () => { if (removeTrigger.current?.isConnected) removeTrigger.current.focus(); };
  const dismissRemoval = () => {
    const current = removing;
    setRemoving(null);
    if (current?.kind === "library") setEditing(current.library);
    restoreRemoveFocus();
  };
  const confirmRemoval = (forget: boolean) => {
    const current = removing;
    if (!current) return;
    void runDialog(async () => {
      if (current.kind === "connection") await api.deleteMediaServer(current.connection.id, forget);
      else await api.deleteRemoteLibrary(current.library.id, forget);
      placesOutdated();
      await reload();
      onChanged?.();
    }).then((done) => { if (done) { setRemoving(null); restoreRemoveFocus(); } });
  };
  /** Moving one row rewrites the whole sequence: stored orders can repeat or leave gaps and
   *  swapping two values in that state does not always move anything, so every position is
   *  written back when it differs. The move is list-level, so a failure is a toast rather than
   *  an error inside a dialog, and the list is re-read even when it broke halfway. */
  const reorderLibrary = (index: number, delta: number) => {
    const arranged = [...orderedLibraries];
    const moved = arranged[index];
    const other = arranged[index + delta];
    if (!moved || !other) return;
    arranged[index + delta] = moved;
    arranged[index] = other;
    setBusy(true);
    void (async () => {
      try {
        for (const [position, row] of arranged.entries()) {
          if (row.order !== position) await api.updateRemoteLibrary(row.id, { order: position });
        }
      } catch (error) { onError(error); }
      finally {
        await reload();
        onChanged?.();
        setBusy(false);
      }
    })();
  };

  return <div className="media-server-manager">
    {!keyConfigured && <p className="notice" role="alert">{t("mediaServer.keyMissing")}</p>}
    <div className="library-manager-actions">
      <button className="primary" disabled={busy} onClick={(event) => { openDialog(event.currentTarget); setConnecting(true); }}><Plus/> {t("mediaServer.add")}</button>
      <button disabled={busy} onClick={() => void boot()}><RefreshCw/> {t("common.refresh")}</button>
    </div>
    {loadError && <div className="remote-error" role="alert">
      <span>{loadError}</span>
      <button type="button" disabled={busy} onClick={() => void boot()}>{t("mediaServer.retry")}</button>
    </div>}
    {connections === null && !loadError && <p className="identify-hint" role="status">{t("common.loading")}</p>}
    {connections && !connections.length && !loadError && <p className="identify-hint">{t("mediaServer.empty")}</p>}
    {connections && connections.length > 0 && <div className="media-server-connections">
      {connections.map((connection) => <article className="library-admin-row" key={connection.id}>
        <div className="library-admin-head">
          <div className="library-admin-title">
            <strong>{connection.name}</strong>
            <small className="library-admin-root" title={connection.baseUrl}>{connection.baseUrl}</small>
          </div>
          <span className="library-admin-flags">
            <i className="library-badge">{mediaServerLabel(connection.provider)}</i>
            <i className={`library-badge ${statusClass(connection.status)}`}>{t(STATUS_KEY[connection.status])}</i>
          </span>
        </div>
        <div className="library-admin-controls">
          <Checkbox checked={connection.enabled} disabled={busy} onChange={() => void toggleConnection(connection)}>{t("mediaServer.enabled")}</Checkbox>
          <Checkbox checked={connection.allowChanges === true} disabled={busy} onChange={(value) => void allowChanges(connection, value)}>{t("mediaServer.allowChanges")}</Checkbox>
          {users && <label className="media-server-marks"><span>{t("mediaServer.marksFrom")}</span>
            <select value={connection.marksFrom ?? ""} disabled={busy} onChange={(event) => void sendMarks(connection, event.target.value)}>
              <option value="">{t("mediaServer.marksNobody")}</option>
              {users.filter((user) => user.id === connection.marksFrom || user.role === "admin"
                || libraries.some((library) => library.connectionId === connection.id && library.allowedUsers.includes(user.id)))
                .map((user) => <option key={user.id} value={user.id}>{user.username}</option>)}
            </select>
          </label>}
        </div>
        {connection.marksFrom && <p className="identify-hint">{t("mediaServer.marksHint")}{connection.provider === "plex" ? ` ${t("mediaServer.marksPlex")}` : connection.provider === "emby" ? ` ${t("mediaServer.marksEmby")}` : ""}</p>}
        <ServerChanges connection={connection} linked={libraries.some((library) => library.connectionId === connection.id && library.linkedLibraryId !== undefined)}/>
        <footer className="library-admin-footer">
          <button disabled={busy} onClick={(event) => { openDialog(event.currentTarget); setDiscovering(connection); }}><Library/> {t("mediaServer.libraries")}</button>
          <button disabled={busy} onClick={(event) => { openDialog(event.currentTarget); setRenaming(connection); }}><Pencil/> {t("mediaServer.rename")}</button>
          <button disabled={busy} onClick={(event) => { openDialog(event.currentTarget); setReauthenticating(connection); }}><KeyRound/> {t("mediaServer.reauthenticate")}</button>
          <button className="danger" disabled={busy} onClick={(event) => { event.currentTarget.focus({ preventScroll: true }); requestRemove({ kind: "connection", connection }); }}><Trash2/> {t("mediaServer.remove")}</button>
        </footer>
      </article>)}
    </div>}
    {libraries.length > 0 && <section className="media-server-attached">
      <h3>{t("mediaServer.remoteTitle")}</h3>
      <div className="library-manager">
        {orderedLibraries.map((library, index) => <article className={`library-admin-row${library.enabled ? "" : " unreachable"}`} key={library.id}>
          <div className="library-admin-head">
            <div className="library-admin-title">
              <strong>{library.name}</strong>
              <small className="library-admin-root">{providerOf(library.connectionId)?.name ?? ""}</small>
            </div>
            <span className="library-admin-flags">
              <i className="library-badge">{t(TYPE_KEY(library.type))}</i>
              {!library.enabled && <i className="library-badge off">{t("library.disabled")}</i>}
              {!library.allowedUsers.length && <i className="library-badge warn">{t("addons.accessAdminsOnly")}</i>}
            </span>
            {orderedLibraries.length > 1 && <span className="library-admin-order">
              <button type="button" className="icon-button" disabled={busy || index === 0}
                aria-label={t("library.orderUp", { name: library.name })} title={t("library.orderUp", { name: library.name })}
                onClick={() => reorderLibrary(index, -1)}><ArrowUp/></button>
              <button type="button" className="icon-button" disabled={busy || index === orderedLibraries.length - 1}
                aria-label={t("library.orderDown", { name: library.name })} title={t("library.orderDown", { name: library.name })}
                onClick={() => reorderLibrary(index, 1)}><ArrowDown/></button>
            </span>}
          </div>
          <footer className="library-admin-footer">
            <button disabled={busy} onClick={(event) => { openDialog(event.currentTarget); setEditing(library); }}><SlidersHorizontal/> {t("library.editLibrary")}</button>
          </footer>
        </article>)}
      </div>
    </section>}
    {connecting && <ConnectionDialog kinds={kinds} onClose={() => setConnecting(false)}
      // Nothing of the server shows anywhere until one of its libraries is attached.
      onDone={async (created) => { setConnecting(false); await boot(); setDialogError(""); setDiscovering(created); }}/>}
    {discovering && <DiscoverDialog connection={discovering} attached={libraries} busy={busy} error={dialogError} onClose={() => setDiscovering(null)}
      onAttach={(library) => runDialog(async () => { await api.attachMediaServerLibrary(discovering.id, { remoteId: library.id, name: library.name }); await reload(); onChanged?.(); })}/>}
    {renaming && <FormDialog title={t("mediaServer.rename")} busy={busy} error={dialogError} onClose={() => setRenaming(null)}
      submitLabel={t("common.save")} canSubmit={(name) => Boolean(name.trim()) && name.trim() !== renaming.name}
      submit={(name) => runDialog(async () => { await api.updateMediaServer(renaming.id, { name: name.trim() }); await reload(); })}>
      {(name, setName) => <label className="media-server-field"><span>{t("mediaServer.name")}</span>
        <input value={name} autoComplete="off" aria-label={t("mediaServer.name")} disabled={busy} onChange={(event) => setName(event.target.value)}/>
        <small className="identify-hint">{t("mediaServer.renameHint")}</small>
      </label>}
    </FormDialog>}
    {reauthenticating?.provider === "plex" && <PlexReauthDialog connection={reauthenticating} busy={busy} error={dialogError} onClose={() => setReauthenticating(null)}
      onSubmit={(pin, connectionIndex) => runDialog(async () => { await api.reauthenticateMediaServer(reauthenticating.id, { pin, connection: connectionIndex }); await reload(); })}/>}
    {reauthenticating && reauthenticating.provider !== "plex" && <FormDialog title={t("mediaServer.reauthenticate")} busy={busy} error={dialogError} onClose={() => setReauthenticating(null)}
      hint={t("mediaServer.reauthenticateHint")} submitLabel={t("mediaServer.reauthenticateAction")}
      canSubmit={(username, password) => Boolean(username.trim()) && Boolean(password)}
      submit={(username, password) => runDialog(async () => { await api.reauthenticateMediaServer(reauthenticating.id, { username: username.trim(), password }); await reload(); })}>
      {(username, setUsername, password, setPassword) => <>
        <label><span>{t("mediaServer.username")}</span>
          <input value={username} autoComplete="username" aria-label={t("mediaServer.username")} disabled={busy} onChange={(event) => setUsername(event.target.value)}/>
        </label>
        <label><span>{t("mediaServer.password")}</span>
          <PasswordInput value={password} autoComplete="new-password" aria-label={t("mediaServer.password")} disabled={busy} onChange={(event) => setPassword(event.target.value)}/>
        </label>
      </>}
    </FormDialog>}
    {editing && <RemoteLibraryDialog library={editing} provider={editing.provider ?? providerOf(editing.connectionId)?.provider} serverKinds={kinds} serverName={providerOf(editing.connectionId)?.name ?? ""} localLibraries={localLibraries} users={users} usersError={usersError} busy={busy} error={dialogError}
      onRetryUsers={() => void loadUsers()} onClose={() => setEditing(null)}
      onSave={(patch, linkedLibraryId) => runDialog(async () => {
        // First, because only this one can be refused for what is on the disks.
        if (linkedLibraryId !== undefined) await api.linkRemoteLibrary(editing.id, linkedLibraryId);
        await api.updateRemoteLibrary(editing.id, patch);
        await reload();
        onChanged?.();
      })}
      onRequestRemove={() => requestRemoveLibrary(editing)}/>}
    {removing && <RemoveDialog removal={removing} kinds={kinds} busy={busy} error={dialogError} onDismiss={dismissRemoval} onConfirm={confirmRemoval}/>}
  </div>;
}

/** A two-field dialog whose values live here, so a shared busy flag and error can sit in its footer. */
function FormDialog({ title, children, hint, submitLabel, busy, error, canSubmit, submit, onClose }: {
  title: string; children: (first: string, setFirst: (value: string) => void, second: string, setSecond: (value: string) => void) => ReactNode;
  hint?: string; submitLabel: string; busy: boolean; error: string;
  canSubmit: (first: string, second: string) => boolean; submit: (first: string, second: string) => Promise<boolean>; onClose: () => void;
}) {
  const [first, setFirst] = useState("");
  const [second, setSecond] = useState("");
  return <Dialog title={title} cardClass="media-server-card" busy={busy} onClose={onClose}
    footer={<>
      {error && <p className="login-error" role="alert">{error}</p>}
      {hint && <p className="identify-hint">{hint}</p>}
      <button type="button" disabled={busy} onClick={onClose}>{t("common.cancel")}</button>
      <button type="button" className="primary" disabled={busy || !canSubmit(first, second)}
        onClick={() => void submit(first, second).then((done) => { if (done) { setSecond(""); onClose(); } })}>
        {busy ? t("common.saving") : submitLabel}
      </button>
    </>}>
    <div className="media-server-form">{children(first, setFirst, second, setSecond)}</div>
  </Dialog>;
}

/** The one confirmation both removals share. Access is revoked as soon as it goes through;
 *  the optional tick decides only whether the local history and favorites are dropped too. */
function RemoveDialog({ removal, kinds, busy, error, onDismiss, onConfirm }: {
  removal: Removal; kinds: readonly MediaServerKindCapabilities[] | undefined; busy: boolean; error: string; onDismiss: () => void; onConfirm: (forget: boolean) => void;
}) {
  const [forget, setForget] = useState(false);
  const name = removal.kind === "connection" ? removal.connection.name : removal.library.name;
  const noSignOut = removal.kind === "connection" && !mediaServerSignsOut(kinds, removal.connection.provider);
  return <Dialog title={t("mediaServer.removeTitle", { name })} cardClass="media-server-card" busy={busy} onClose={onDismiss}
    footer={<>
      {error && <p className="login-error" role="alert">{error}</p>}
      <button type="button" autoFocus disabled={busy} onClick={onDismiss}>{t("common.cancel")}</button>
      <button type="button" className="danger" disabled={busy} onClick={() => onConfirm(forget)}>{t("common.remove")}</button>
    </>}>
    <p className="identify-hint">{t(removal.kind === "connection" ? "mediaServer.removeConnectionHint" : "mediaServer.removeLibraryHint", { name })}</p>
    {noSignOut && <p className="identify-hint">{t("mediaServer.removeNoSignOut")}</p>}
    <div className="library-edit-controls">
      <Checkbox checked={forget} disabled={busy} onChange={setForget}>{t("mediaServer.forgetLocal")}</Checkbox>
    </div>
    <p className="identify-hint">{t("mediaServer.forgetLocalHint")}</p>
    <p className="identify-hint">{t("mediaServer.removeHistoryHint")}</p>
  </Dialog>;
}

/** The server task owns these two catalogue keys. `t` shows the key until that catalogue lands. */
const PLEX_SIGN_IN_EXPIRED = "err.plexSignInExpired" as Key;
const PLEX_NOT_OWNER = "err.plexNotOwner" as Key;
const PLEX_PIN_POLL_MS = 2000;
const PLEX_PIN_MISSES = 5;

type PlexPurpose = { purpose: "create" } | { purpose: "reauthenticate"; connectionId: string; connectionName: string };
type PlexChoice = { handle: string; resource: number; connection: number };

const firstPlexAddress = (resource: PlexResource) =>
  (resource.connections.find((item) => item.local) ?? resource.connections[0])?.index ?? null;

const plexReasonKey = (reason: PlexResource["reason"]): "mediaServer.plexShared" | "mediaServer.plexRestricted" =>
  reason === "restricted" ? "mediaServer.plexRestricted" : "mediaServer.plexShared";

/** The plex.tv sign-in shared by a new connection and by signing in again. Create asks for a
 *  server and an address; signing in again asks only for an address of the named server. */
function PlexSignInStep({ purpose, busy, onError, onChoice, onPrefillName }: {
  purpose: PlexPurpose; busy: boolean; onError: (message: string) => void;
  onChoice: (choice: PlexChoice | null) => void; onPrefillName?: (name: string) => void;
}) {
  const [phase, setPhase] = useState<"idle" | "pending" | "expired" | "linked">("idle");
  const [starting, setStarting] = useState(false);
  const [handle, setHandle] = useState("");
  const [authUrl, setAuthUrl] = useState("");
  const [resources, setResources] = useState<PlexResource[]>([]);
  const [resourceIndex, setResourceIndex] = useState<number | null>(null);
  const [connectionIndex, setConnectionIndex] = useState<number | null>(null);
  const onChoiceRef = useRef(onChoice);
  const onErrorRef = useRef(onError);
  const onPrefillRef = useRef(onPrefillName);
  onChoiceRef.current = onChoice;
  onErrorRef.current = onError;
  onPrefillRef.current = onPrefillName;
  const reauthName = purpose.purpose === "reauthenticate" ? purpose.connectionName : "";

  useEffect(() => {
    if (phase !== "pending" || !handle) return;
    const controller = new AbortController();
    let stopped = false;
    let misses = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settle = (list: PlexResource[]) => {
      // For a reauthentication the server already offers only this connection's own server.
      const first = list.find((resource) => resource.eligible);
      setResources(list);
      setPhase("linked");
      if (!first) {
        setResourceIndex(null);
        setConnectionIndex(null);
        onChoiceRef.current(null);
        return;
      }
      const address = firstPlexAddress(first);
      setResourceIndex(first.index);
      setConnectionIndex(address);
      if (address === null) { onChoiceRef.current(null); return; }
      onChoiceRef.current({ handle, resource: first.index, connection: address });
      if (!reauthName) onPrefillRef.current?.(first.name);
    };
    const poll = async () => {
      try {
        const status = await api.plexPin(handle, controller.signal);
        if (stopped) return;
        misses = 0;
        if (status.state === "pending") {
          timer = setTimeout(() => { void poll(); }, PLEX_PIN_POLL_MS);
          return;
        }
        if (status.state === "expired") {
          setPhase("expired");
          onChoiceRef.current(null);
          return;
        }
        settle(status.resources ?? []);
      } catch (error) {
        if (stopped || (error instanceof DOMException && error.name === "AbortError")) return;
        // The person is confirming the sign-in on another page: a moment without the server must
        // not throw that away.
        const passing = !(error instanceof ApiError) || error.status === 0 || error.status >= 500;
        if (passing && (misses += 1) <= PLEX_PIN_MISSES) {
          timer = setTimeout(() => { void poll(); }, PLEX_PIN_POLL_MS);
          return;
        }
        onErrorRef.current(describeError(error));
        setPhase("idle");
        onChoiceRef.current(null);
      }
    };
    void poll();
    return () => {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
      controller.abort();
    };
  }, [phase, handle, reauthName]);

  const start = async () => {
    setStarting(true);
    onError("");
    onChoice(null);
    setResources([]);
    setResourceIndex(null);
    setConnectionIndex(null);
    try {
      const pin = await api.createPlexPin(purpose.purpose === "create"
        ? { purpose: "create" }
        : { purpose: "reauthenticate", connectionId: purpose.connectionId });
      window.open(pin.authUrl, "_blank", "noopener,noreferrer");
      setAuthUrl(pin.authUrl);
      setHandle(pin.handle);
      setPhase("pending");
    } catch (error) {
      onError(describeError(error));
    } finally { setStarting(false); }
  };

  const visible = resources;
  const selected = visible.find((resource) => resource.index === resourceIndex);
  const anyEligible = visible.some((resource) => resource.eligible);
  const chooseResource = (index: number) => {
    const resource = visible.find((item) => item.index === index);
    if (!resource?.eligible) return;
    const address = firstPlexAddress(resource);
    setResourceIndex(index);
    setConnectionIndex(address);
    if (address === null) onChoice(null);
    else onChoice({ handle, resource: index, connection: address });
    if (!reauthName) onPrefillName?.(resource.name);
  };
  const chooseAddress = (index: number) => {
    if (!selected?.eligible) return;
    setConnectionIndex(index);
    onChoice({ handle, resource: selected.index, connection: index });
  };

  return <>
    {phase !== "linked" && <button type="button" className="primary" disabled={busy || starting || phase === "pending"} onClick={() => void start()}>
      {phase === "expired" ? t("mediaServer.plexRestart") : t("mediaServer.plexStart")}
    </button>}
    {phase === "pending" && <p className="identify-hint" role="status">{t("mediaServer.plexWaiting")}</p>}
    {phase === "expired" && <p className="identify-hint" role="status">{t(PLEX_SIGN_IN_EXPIRED)}</p>}
    {authUrl && phase !== "linked" && phase !== "idle" && <a className="media-server-plex-link" href={authUrl} target="_blank" rel="noopener noreferrer">{t("mediaServer.plexOpenLink")}</a>}
    {phase === "linked" && <>
      {!reauthName && <fieldset className="media-server-plex-choice" aria-label={t("mediaServer.plexServer")}>
        <legend>{t("mediaServer.plexServer")}</legend>
        {visible.map((resource) => <label className="media-server-plex-option" key={resource.index}>
          <input type="radio" name="plex-server" value={resource.index} disabled={busy || !resource.eligible} checked={resourceIndex === resource.index}
            onChange={() => chooseResource(resource.index)}/>
          <span>
            <span>{resource.name}</span>
            <small>{resource.productVersion}</small>
            {!resource.eligible && <small>{t(plexReasonKey(resource.reason))}</small>}
          </span>
        </label>)}
      </fieldset>}
      {reauthName && !anyEligible && visible[0] && !visible[0].eligible && <p className="identify-hint">{visible[0].name} <small>{t(plexReasonKey(visible[0].reason))}</small></p>}
      {!anyEligible && <p className="identify-hint">{t(PLEX_NOT_OWNER)}</p>}
      {selected?.eligible && <fieldset className="media-server-plex-choice" aria-label={t("mediaServer.plexAddress")}>
        <legend>{t("mediaServer.plexAddress")}</legend>
        {selected.connections.map((item) => <label className="media-server-plex-option" key={item.index}>
          <input type="radio" name="plex-address" value={item.index} disabled={busy} checked={connectionIndex === item.index}
            onChange={() => chooseAddress(item.index)}/>
          <span>{t(item.local ? "mediaServer.plexLocal" : "mediaServer.plexRemote")} {item.host}:{item.port}</span>
        </label>)}
      </fieldset>}
    </>}
  </>;
}

function ConnectionDialog({ kinds, onClose, onDone }: { kinds: readonly MediaServerKindCapabilities[] | undefined; onClose: () => void; onDone: (created: MediaServerConnection) => Promise<void> }) {
  const offered = offeredMediaServerKinds(kinds);
  const [provider, setProvider] = useState<MediaServerProvider>(offered[0]?.kind ?? "jellyfin");
  const [name, setName] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [allowLan, setAllowLan] = useState(false);
  const [allowLoopback, setAllowLoopback] = useState(false);
  const [advanced, setAdvanced] = useState(false);
  const [plexChoice, setPlexChoice] = useState<PlexChoice | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const plex = provider === "plex";
  const ready = plex ? Boolean(name.trim() && plexChoice) : Boolean(name.trim() && baseUrl.trim() && username.trim() && password);

  const submit = async () => {
    if (!ready) return;
    setBusy(true);
    setError("");
    try {
      let created: MediaServerConnection | undefined;
      if (plex && plexChoice) {
        created = await api.createMediaServer({ provider: "plex", name: name.trim(), pin: plexChoice.handle, resource: plexChoice.resource, connection: plexChoice.connection, allowLan, allowLoopback });
      } else if (!plex) {
        created = await api.createMediaServer({ provider, name: name.trim(), baseUrl: baseUrl.trim(), allowLan, allowLoopback, username: username.trim(), password });
      }
      setPassword("");
      if (created) await onDone(created);
    } catch (value) { setError(describeError(value)); }
    finally { setBusy(false); }
  };

  return <Dialog title={t("mediaServer.add")} cardClass="media-server-card" busy={busy} onClose={onClose}
    footer={<>
      {error && <p className="login-error" role="alert">{error}</p>}
      {!plex && !ready && <p className="identify-hint">{t("mediaServer.fillAll")}</p>}
      <button type="button" disabled={busy} onClick={onClose}>{t("common.cancel")}</button>
      <button type="submit" form="media-server-connect" className="primary" disabled={busy || !ready}>{busy ? t("mediaServer.connecting") : t("mediaServer.connect")}</button>
    </>}>
    <form id="media-server-connect" className="media-server-form" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
      <label><span>{t("mediaServer.provider")}</span>
        <select value={provider} aria-label={t("mediaServer.provider")} disabled={busy} onChange={(event) => { setProvider(event.target.value as MediaServerProvider); setPlexChoice(null); }}>
          {offered.map((kind) => <option key={kind.kind} value={kind.kind}>{mediaServerLabel(kind.kind)}</option>)}
        </select>
      </label>
      <label><span>{t("mediaServer.name")}</span>
        <input value={name} autoComplete="off" placeholder={t("mediaServer.namePlaceholder", { kind: mediaServerLabel(provider) })} aria-label={t("mediaServer.name")} disabled={busy} onChange={(event) => setName(event.target.value)}/>
      </label>
      {plex ? <PlexSignInStep purpose={{ purpose: "create" }} busy={busy} onError={setError} onChoice={setPlexChoice}
        onPrefillName={(value) => setName((current) => current.trim() ? current : value)}/> : <>
        <label><span>{t("mediaServer.baseUrl")}</span>
          <input value={baseUrl} autoComplete="off" spellCheck={false} inputMode="url" placeholder={t("mediaServer.baseUrlPlaceholder")} aria-label={t("mediaServer.baseUrl")} disabled={busy} onChange={(event) => setBaseUrl(event.target.value)}/>
          <small className="identify-hint">{t("mediaServer.baseUrlHint")}</small>
        </label>
        <label><span>{t("mediaServer.username")}</span>
          <input value={username} autoComplete="username" aria-label={t("mediaServer.username")} disabled={busy} onChange={(event) => setUsername(event.target.value)}/>
        </label>
        <label><span>{t("mediaServer.password")}</span>
          <PasswordInput value={password} autoComplete="new-password" aria-label={t("mediaServer.password")} disabled={busy} onChange={(event) => setPassword(event.target.value)}/>
        </label>
      </>}
      <Checkbox checked={allowLan} disabled={busy} onChange={setAllowLan}>{t("mediaServer.allowLan")}</Checkbox>
      <p className="identify-hint">{t("mediaServer.allowLanHint")}</p>
      <details className="media-server-advanced" open={advanced} onToggle={(event) => setAdvanced((event.currentTarget as HTMLDetailsElement).open)}>
        <summary>{t("mediaServer.advanced")}</summary>
        <Checkbox checked={allowLoopback} disabled={busy} onChange={setAllowLoopback}>{t("mediaServer.allowLoopback")}</Checkbox>
        <p className="identify-hint">{t("mediaServer.allowLoopbackHint")}</p>
      </details>
    </form>
  </Dialog>;
}

function PlexReauthDialog({ connection, busy, error, onClose, onSubmit }: {
  connection: MediaServerConnection; busy: boolean; error: string; onClose: () => void;
  onSubmit: (pin: string, connectionIndex: number) => Promise<boolean>;
}) {
  const [choice, setChoice] = useState<PlexChoice | null>(null);
  const [stepError, setStepError] = useState("");
  const shown = error || stepError;
  return <Dialog title={t("mediaServer.reauthenticate")} cardClass="media-server-card" busy={busy} onClose={onClose}
    footer={<>
      {shown && <p className="login-error" role="alert">{shown}</p>}
      <p className="identify-hint">{t("mediaServer.reauthenticateHint")}</p>
      <button type="button" disabled={busy} onClick={onClose}>{t("common.cancel")}</button>
      <button type="button" className="primary" disabled={busy || !choice}
        onClick={() => { if (!choice) return; void onSubmit(choice.handle, choice.connection).then((done) => { if (done) onClose(); }); }}>
        {busy ? t("common.saving") : t("mediaServer.reauthenticateAction")}
      </button>
    </>}>
    <div className="media-server-form">
      <PlexSignInStep purpose={{ purpose: "reauthenticate", connectionId: connection.id, connectionName: connection.name }} busy={busy}
        onError={setStepError} onChoice={setChoice}/>
    </div>
  </Dialog>;
}

function DiscoverDialog({ connection, attached, busy, error, onClose, onAttach }: {
  connection: MediaServerConnection; attached: AdminRemoteLibrary[]; busy: boolean; error: string;
  onClose: () => void; onAttach: (library: ProviderLibrary) => Promise<boolean>;
}) {
  const [items, setItems] = useState<ProviderLibrary[] | null>(null);
  const [discoverError, setDiscoverError] = useState("");
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setDiscoverError("");
    setItems(null);
    void api.discoverMediaServerLibraries(connection.id, controller.signal)
      .then((answer) => { if (!controller.signal.aborted) setItems(answer.items); })
      .catch((value) => {
        if (controller.signal.aborted || (value instanceof DOMException && value.name === "AbortError")) return;
        setDiscoverError(describeError(value));
      });
    return () => controller.abort();
  }, [connection.id, attempt]);

  const attachedIds = new Set(attached.filter((library) => library.connectionId === connection.id).map((library) => library.remoteId));

  return <Dialog title={t("mediaServer.discoverTitle")} cardClass="media-server-card" busy={busy} onClose={onClose}
    footer={<><p className="identify-hint">{t("mediaServer.discoverHint")}</p><button type="button" disabled={busy} className="primary" onClick={onClose}>{t("common.close")}</button></>}>
    {error && <p className="login-error" role="alert">{error}</p>}
    {discoverError && <div className="remote-error" role="alert">
      <span>{discoverError}</span>
      <button type="button" disabled={busy} onClick={() => setAttempt((value) => value + 1)}>{t("mediaServer.retry")}</button>
    </div>}
    {items === null && !discoverError && <p className="identify-hint" role="status">{t("mediaServer.discovering")}</p>}
    {items && !items.length && <p className="identify-hint">{t("mediaServer.noProviderLibraries")}</p>}
    {items && items.length > 0 && <div className="media-server-discover">{items.map((library) => <div className="media-server-discover-row" key={library.id}>
      <span><strong>{library.name}</strong><small>{t(TYPE_KEY(library.type))}</small></span>
      {attachedIds.has(library.id)
        ? <span className="media-server-attached-tag"><Check/> {t("mediaServer.attached")}</span>
        : <button disabled={busy} onClick={() => void onAttach(library)}>{t("mediaServer.attach")}</button>}
    </div>)}</div>}
  </Dialog>;
}

const emptyTarget = (): DownloadTargetSettings => ({ subfolder: "", layout: "structured" });

/** The storage rules the editor opens with. Stored rules win; a library that only carries the
 *  legacy handle seeds the slots its type uses -- a movie library its movie rule, a series one
 *  its series rule, a mixed library both -- so opening the dialog changes nothing by itself and a
 *  save without an edit leaves the legacy field exactly where it was. */
const initialRemoteDownloadSettings = (library: AdminRemoteLibrary): AddonDownloadSettings => {
  if (library.downloadSettings) return { movie: { ...library.downloadSettings.movie }, series: { ...library.downloadSettings.series } };
  const handle = library.downloadLibraryId;
  if (!handle) return { movie: emptyTarget(), series: emptyTarget() };
  const seeded = (): DownloadTargetSettings => ({ subfolder: "", layout: "structured", libraryId: handle });
  return {
    movie: library.type === "series" ? emptyTarget() : seeded(),
    series: library.type === "movie" ? emptyTarget() : seeded(),
  };
};

const sameTarget = (left: DownloadTargetSettings, right: DownloadTargetSettings): boolean =>
  left.subfolder === right.subfolder && left.layout === right.layout && (left.libraryId ?? "") === (right.libraryId ?? "");

const sameSettings = (left: AddonDownloadSettings, right: AddonDownloadSettings): boolean =>
  sameTarget(left.movie, right.movie) && sameTarget(left.series, right.series);

function RemoteLibraryDialog({ library, provider, serverKinds, serverName, localLibraries, users, usersError, busy, error, onRetryUsers, onClose, onSave, onRequestRemove }: {
  library: AdminRemoteLibrary; provider: string | undefined; serverKinds: readonly MediaServerKindCapabilities[] | undefined; serverName: string; localLibraries: LibraryView[]; users: UserAccount[] | null; usersError: string; busy: boolean; error: string;
  onRetryUsers: () => void; onClose: () => void;
  onSave: (patch: { name: string; enabled: boolean; showOnHome: boolean; showInContinueWatching: boolean; allowedUsers: string[]; browseMode: RemoteBrowseMode; mosaic: boolean; showInFavorites: boolean; showInSearch: boolean; downloadLibraryId?: string | null; downloadSettings?: AddonDownloadSettings | null }, linkedLibraryId?: string | null) => Promise<boolean>;
  onRequestRemove: () => void;
}) {
  const browseModes = browseModesFor(serverKinds, provider);
  const storedBrowse = ((): RemoteBrowseMode => {
    const fallback = library.browseMode ?? (library.type === "mixed" ? "folders" : "titles");
    return (browseModes.includes(fallback) ? fallback : browseModes[0] ?? "titles") as RemoteBrowseMode;
  })();
  const [draft, setDraft] = useState(() => ({
    name: library.name, enabled: library.enabled,
    showOnHome: library.showOnHome, showInContinueWatching: library.showInContinueWatching,
    mosaic: library.mosaic !== false, showInFavorites: library.showInFavorites !== false, showInSearch: library.showInSearch !== false,
    browseMode: storedBrowse,
    allowedUsers: new Set(library.allowedUsers),
    downloadSettings: initialRemoteDownloadSettings(library),
    linked: library.linkedLibraryId ?? "",
    compareAgain: false,
  }));
  const linkKept = draft.linked !== "" && draft.linked === library.linkedLibraryId;
  const linkChanged = draft.linked !== (library.linkedLibraryId ?? "") || (linkKept && draft.compareAgain);
  const linkable = localLibraries.filter((candidate) => candidate.id === library.linkedLibraryId || (candidate.enabled && !candidate.readOnly && !candidate.unreachable));
  const stored = initialRemoteDownloadSettings(library);
  const storageChanged = !sameSettings(draft.downloadSettings, stored);
  // A typed remote library shows its one applicable kind section; a mixed one shows Films and
  // Series. The default a mixed library falls back to is the first writable mixed library.
  const kinds: readonly DownloadRuleKind[] = library.type === "movie" ? ["movie"] : library.type === "series" ? ["series"] : ["movie", "series"];
  const defaultLibraryIds = (() => {
    if (library.type !== "mixed") return undefined;
    const mixed = localLibraries
      .filter((candidate) => candidate.enabled && !candidate.readOnly && !candidate.unreachable && candidate.writable && candidate.type === "mixed")
      .sort((a, b) => a.order - b.order)[0];
    return mixed ? { movie: mixed.id, series: mixed.id } : undefined;
  })();
  const changeRule = (kind: DownloadRuleKind, patch: Partial<DownloadTargetSettings>) =>
    setDraft((current) => ({ ...current, downloadSettings: { ...current.downloadSettings, [kind]: { ...current.downloadSettings[kind], ...patch } } }));
  const loaded = users !== null;
  const dirty = draft.name.trim() !== library.name || draft.enabled !== library.enabled
    || draft.showOnHome !== library.showOnHome || draft.showInContinueWatching !== library.showInContinueWatching
    || draft.mosaic !== (library.mosaic !== false) || draft.showInFavorites !== (library.showInFavorites !== false)
    || draft.showInSearch !== (library.showInSearch !== false)
    || draft.browseMode !== storedBrowse
    || storageChanged || linkChanged
    || [...draft.allowedUsers].sort().join(",") !== [...library.allowedUsers].sort().join(",");

  const toggleUser = (id: string, on: boolean) => setDraft((current) => {
    const next = new Set(current.allowedUsers);
    if (on) next.add(id); else next.delete(id);
    return { ...current, allowedUsers: next };
  });
  return <Dialog title={t("library.editLibrary")} cardClass="library-edit-card" bodyClass="library-edit-body" footerClass="library-edit-footer" busy={busy} onClose={onClose}
    footer={<>
      {error && <p className="login-error" role="alert">{error}</p>}
      <button type="button" disabled={busy} onClick={onClose}>{t("common.cancel")}</button>
      <button type="button" className="primary" disabled={busy || !loaded || !dirty || !draft.name.trim()}
        onClick={() => void onSave({
          name: draft.name.trim(), enabled: draft.enabled,
          showOnHome: draft.showOnHome, showInContinueWatching: draft.showInContinueWatching,
          mosaic: draft.mosaic, showInFavorites: draft.showInFavorites, showInSearch: draft.showInSearch, browseMode: draft.browseMode,
          allowedUsers: [...draft.allowedUsers],
          // Only a real storage edit is sent, so an unrelated change never validates -- and never
          // rewrites -- a rule that names a library that has since become unavailable. A storage
          // edit saves the new rules and clears the legacy handle in the same patch.
          ...(storageChanged ? { downloadSettings: draft.downloadSettings, downloadLibraryId: null } : {}),
        }, linkChanged ? draft.linked || null : undefined).then((done) => { if (done) onClose(); })}>{t("library.saveChanges")}</button>
    </>}>
    <section className="library-edit-section">
      <div className="library-picker-section-head"><h3>{t("library.detailsHeading")}</h3></div>
      <div className="library-picker-fields">
        <label><span>{t("library.libraryName")}</span><input value={draft.name} autoComplete="off" aria-label={t("library.libraryName")} disabled={busy} onChange={(event) => setDraft((current) => ({ ...current, name: event.target.value }))}/></label>
      </div>
      <div className="library-edit-folder"><span>{t("mediaServer.serverHeading")}</span><strong>{serverName}</strong></div>
    </section>
    <section className="library-edit-section">
      <div className="library-picker-section-head"><h3>{t("mediaServer.availabilityHeading")}</h3></div>
      <div className="library-edit-controls">
        <Checkbox checked={draft.enabled} disabled={busy} onChange={(value) => setDraft((current) => ({ ...current, enabled: value }))}>{t("library.enabled")}</Checkbox>
      </div>
    </section>
    <section className="library-edit-section">
      <div className="library-picker-section-head"><h3>{t("mediaServer.grantsHeading")}</h3></div>
      {usersError && <div className="remote-error" role="alert">
        <span>{usersError}</span>
        <button type="button" disabled={busy} onClick={onRetryUsers}>{t("mediaServer.retry")}</button>
      </div>}
      {!loaded && !usersError && <p className="identify-hint" role="status">{t("common.loading")}</p>}
      {users && <>
        <p className="identify-hint">{draft.allowedUsers.size ? t("mediaServer.grantsHint") : t("mediaServer.grantsAdminsOnly")}</p>
        <div className="media-server-grants">
          {users.filter((user) => user.role !== "admin").map((user) => <Checkbox key={user.id} checked={draft.allowedUsers.has(user.id)} disabled={busy} onChange={(value) => toggleUser(user.id, value)}>
            {user.disabled ? t("mediaServer.grantDisabled", { username: user.username }) : user.username}
          </Checkbox>)}
          {/* Administrators reach every library, so they are shown but never granted. */}
          {users.filter((user) => user.role === "admin").map((user) => <div className="media-server-grant-info" key={user.id}>
            <span>{user.username}</span>
            <i className="library-badge">{t("users.administrator")}</i>
          </div>)}
        </div>
      </>}
    </section>
    <section className="library-edit-section">
      <div className="library-picker-section-head"><h3>{t("library.presentationHeading")}</h3></div>
      <div className="library-picker-fields"><label><span>{t("mediaServer.browseMode")}</span>
        <select value={draft.browseMode} aria-label={t("mediaServer.browseMode")} disabled={busy || browseModes.length < 2} onChange={(event) => setDraft((current) => ({ ...current, browseMode: event.target.value as RemoteBrowseMode }))}>
          {browseModes.map((mode) => <option key={mode} value={mode}>{t(mode === "folders" ? "mediaServer.browseMode.folders" : "mediaServer.browseMode.titles")}</option>)}
        </select>
      </label></div>
      <div className="library-edit-controls">
        <Checkbox checked={draft.mosaic} disabled={busy} onChange={(value) => setDraft((current) => ({ ...current, mosaic: value }))}>{t("library.mosaic")}</Checkbox>
        <Checkbox checked={draft.showInContinueWatching} disabled={busy} onChange={(value) => setDraft((current) => ({ ...current, showInContinueWatching: value }))}>{t("library.showInContinueWatching")}</Checkbox>
        <Checkbox checked={draft.showOnHome} disabled={busy} onChange={(value) => setDraft((current) => ({ ...current, showOnHome: value }))}>{t("library.showOnHome")}</Checkbox>
        <Checkbox checked={draft.showInFavorites} disabled={busy} onChange={(value) => setDraft((current) => ({ ...current, showInFavorites: value }))}>{t("library.showInFavorites")}</Checkbox>
        <p className="identify-hint">{t("library.showInFavoritesHint")}</p>
        <Checkbox checked={draft.showInSearch} disabled={busy} onChange={(value) => setDraft((current) => ({ ...current, showInSearch: value }))}>{t("library.showInSearch")}</Checkbox>
        <p className="identify-hint">{t("library.showInSearchHint")}</p>
      </div>
    </section>
    <section className="library-edit-section">
      <div className="library-picker-section-head"><h3>{t("save.toLibrary")}</h3></div>
      <DownloadRuleEditor settings={draft.downloadSettings} libraries={localLibraries} disabled={busy}
        kinds={kinds} {...(defaultLibraryIds ? { defaultLibraryIds } : {})} onChange={changeRule}/>
      <p className="identify-hint">{t("mediaServer.downloadLibraryHint")}</p>
    </section>
    <section className="library-edit-section">
      <div className="library-picker-section-head"><h3>{t("mediaServer.linkHeading")}</h3></div>
      <div className="library-picker-fields"><label><span>{t("mediaServer.linkLibrary")}</span>
        <select value={linkable.some((candidate) => candidate.id === draft.linked) ? draft.linked : ""} disabled={busy} onChange={(event) => setDraft((current) => ({ ...current, linked: event.target.value }))}>
          <option value="">{t("mediaServer.linkNone")}</option>
          {linkable.map((candidate) => <option key={candidate.id} value={candidate.id}>{candidate.name}</option>)}
        </select>
      </label></div>
      <p className="identify-hint">{t("mediaServer.linkHint")}</p>
      {linkKept && <>
        <Checkbox checked={draft.compareAgain} disabled={busy} onChange={(compareAgain) => setDraft((current) => ({ ...current, compareAgain }))}>{t("mediaServer.linkAgain")}</Checkbox>
        <p className="identify-hint">{t("mediaServer.linkAgainHint")}</p>
      </>}
    </section>
    <section className="library-edit-section">
      <div className="library-picker-section-head"><h3>{t("library.actionsHeading")}</h3></div>
      <details className="library-admin-danger">
        <summary><Trash2/> {t("library.removeOptions")}</summary>
        <div><button type="button" className="danger" disabled={busy} onClick={onRequestRemove}><Trash2/> {t("mediaServer.removeLibrary")}</button></div>
      </details>
    </section>
  </Dialog>;
}
