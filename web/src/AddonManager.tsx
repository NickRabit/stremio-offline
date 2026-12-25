import { FormEvent, useEffect, useState, useRef, type ReactNode } from "react";
import { useDialogFocus } from "./dialog-focus";
import { useDialogViewport } from "./dialog-viewport";
import { ArrowDown, ArrowUp, Copy, ExternalLink, FileJson, PackagePlus, Plus, RefreshCw, ShieldCheck, SlidersHorizontal, Trash2, X } from "lucide-react";
import { api } from "./api";
import { copyText } from "./clipboard";
import { pinnedCatalog } from "./catalog-picker-model";
import { DownloadRuleEditor } from "./DownloadRuleEditor";
import { Heading, hideBroken, SettingsLoad } from "./settings-ui";
import { FilterTabs } from "./FilterTabs";
import { askConfirm } from "./confirm-dialog";
import { t, useI18n } from "./i18n";
import type { Addon, AddonDownloadSettings, AddonOrdersView, LibraryView, UserAccount } from "./types";
import { homeCatalogSelectionKey } from "../../server/src/home";
import { useUnsavedDraft } from "./unsaved-drafts";

const ROLES: Addon["role"][] = ["both", "catalog", "source"];

const roleLabel = (role: Addon["role"]) =>
  t(role === "catalog" ? "addons.roleCatalog" : role === "source" ? "addons.roleSource" : "addons.roleBoth");

function RoleSwitch({ roles, current, busy, set }: {
  roles: readonly Addon["role"][];
  current: Addon["role"];
  busy: boolean;
  set: (role: Addon["role"]) => void;
}) {
  return <FilterTabs className="addon-role-switch" label={t("addons.role")} value={current} onChange={set}
    tabs={roles.map((value) => ({ value, label: roleLabel(value), disabled: busy }))}/>;
}
const roleSummary = (role: Addon["role"]) =>
  t(role === "catalog" ? "addons.isCatalog" : role === "source" ? "addons.isSource" : "addons.isBoth");

const providesStreams = (addon: Addon) =>
  (addon.manifest.resources ?? []).some((resource) => typeof resource === "string" ? resource === "stream" : resource.name === "stream");

const emptyDownloadSettings = (): AddonDownloadSettings =>
  ({ movie: { subfolder: "", layout: "structured" }, series: { subfolder: "", layout: "structured" } });
const cloneDownloadSettings = (value: AddonDownloadSettings): AddonDownloadSettings =>
  ({ movie: { ...value.movie }, series: { ...value.series } });

/** The addon page: a summary card per addon and one dialog that owns its settings.
 *  Only the two list actions -- the on/off switch and the priority arrows -- write
 *  straight away; everything else is staged in the dialog and saved in one PATCH. */
export function AddonManager({ addons, libraries = [], restricted = false, admin = true, child = false, embedded = false, missing, refreshSetting, onChanged, onOrderChanged, onNotify, onError }:
  { addons: Addon[]; libraries?: LibraryView[]; restricted?: boolean; admin?: boolean; child?: boolean; embedded?: boolean; missing?: "loading" | "failed" | undefined; refreshSetting?: ReactNode; onChanged: () => Promise<void>; onOrderChanged?: () => void; onNotify: (message: string) => void; onError: (error: unknown) => void }) {
  useI18n();
  const [url, setUrl] = useState(""); const [role, setRole] = useState<Addon["role"]>("both");
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [filter, setFilter] = useState("");
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [orderView, setOrderView] = useState<"streams" | "catalogs" | "search">("streams");
  const [orderData, setOrderData] = useState<AddonOrdersView | null>(null);
  const [orderFailed, setOrderFailed] = useState(false);
  const [orderRevision, setOrderRevision] = useState(0);
  const [orderBusy, setOrderBusy] = useState(false);
  useUnsavedDraft(url.trim() !== "", url);
  const editing = addons.find((addon) => addon.key === editingKey) ?? null;
  // An administrator sets the instance's order through `move`; everybody else sets their
  // own after filtering. Restricted mode shows the list read-only, whatever the role.
  const manages = admin && !restricted;
  const personal = !admin && !restricted;
  const showOrderTabs = (manages || personal) && !child && addons.some((addon) => addon.manifest.catalogs?.length);
  const effectiveOrderView = showOrderTabs ? orderView : "streams";

  useEffect(() => {
    if (!showOrderTabs) return;
    let alive = true;
    setOrderFailed(false);
    api.addonOrders().then((next) => {
      if (alive) setOrderData(next);
    }, (error) => {
      if (!alive) return;
      setOrderFailed(true);
      onError(error);
    });
    return () => { alive = false; };
  }, [addons, showOrderTabs, orderRevision]);

  // A manifest is only read when the addon is added, so nothing here notices when the
  // provider adds a catalogue or stops serving a resource. This asks them all again.
  const refreshAll = async () => {
    setRefreshing(true);
    try {
      const { changed, failed } = await api.refreshAddons();
      await onChanged();
      const done = changed ? t("addons.refreshAllDone", { count: changed }) : t("addons.refreshAllNone");
      onNotify(failed ? `${done} ${t("addons.refreshAllFailed", { count: failed })}` : done);
    } catch (error) { onError(error); }
    finally { setRefreshing(false); }
  };
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    try { await api.addAddon(url, role); setUrl(""); setAdding(false); onNotify(t("addons.added")); await onChanged(); }
    catch (error) { onError(error); }
    finally { setBusy(false); }
  };
  const toggle = async (addon: Addon, enabled: boolean) => {
    try { await api.toggleAddon(addon.key, enabled); await onChanged(); }
    catch (error) { onError(error); }
  };
  const move = async (addon: Addon, direction: -1 | 1) => {
    setOrderBusy(true);
    try {
      if (manages) await api.moveAddon(addon.key, direction);
      else {
        const order = movedStreamsOrder(addons, addon.key, direction);
        if (!order) return;
        await api.setAddonOrder(order);
      }
      await onChanged();
    }
    catch (error) { onError(error); }
    finally { setOrderBusy(false); }
  };
  const moveResource = async (resource: "catalogs" | "search", addon: Addon, direction: -1 | 1) => {
    const current = orderData?.[resource];
    if (!current) return;
    const displayed = current.keys.filter((key) => addons.some((entry) => entry.key === key));
    const order = movedOrder(displayed, addon.key, direction);
    if (!order) return;
    await saveResourceOrder(resource, order);
  };
  // A second click before the new order is back would move from the stale list and undo the first.
  const saveResourceOrder = async (resource: "catalogs" | "search", order: string[] | null) => {
    setOrderBusy(true);
    try {
      await api.setAddonResourceOrder(resource, order);
      if (order) setOrderData((current) => current && { ...current, [resource]: { source: "own", keys: order } });
      setOrderRevision((revision) => revision + 1);
      await onOrderChanged?.();
    } catch (error) { onError(error); }
    finally { setOrderBusy(false); }
  };
  const resetResourceOrder = (resource: "catalogs" | "search") => saveResourceOrder(resource, null);

  const needle = filter.trim().toLowerCase();
  const matches = (addon: Addon) => !needle || addon.manifest.name.toLowerCase().includes(needle);
  const groups = [
    { key: "sources", title: t("addons.streamSources"), text: t("addons.streamSourcesText"), ordered: true, list: addons.filter((addon) => addon.role !== "catalog") },
    { key: "catalogs", title: t("addons.catalogsTitle"), text: t("addons.catalogsText"), ordered: false, list: addons.filter((addon) => addon.role === "catalog") },
  ].filter((group) => group.list.length > 0);
  const orderTabs = showOrderTabs && <FilterTabs className="addon-order-tabs" label={t("addons.orderFor")}
    value={orderView} onChange={setOrderView} tabs={[
      { value: "streams", label: t("addons.orderStreams") },
      { value: "catalogs", label: t("addons.orderCatalogs") },
      { value: "search", label: t("addons.orderSearch") },
    ]}/>;

  const form = manages && <form className="panel addon-form" onSubmit={submit}>
    <label><span>{t("addons.manifestUrl")}</span>
      <input value={url} onChange={(event) => setUrl(event.target.value)} placeholder="https://…/manifest.json" required/></label>
    <label><span>{t("addons.role")}</span>
      <RoleSwitch roles={ROLES} current={role} busy={busy} set={setRole}/></label>
    <button className="primary" disabled={busy}><Plus/> {t("common.add")}</button>
  </form>;
  const toolContent = <>
    {addons.length > 8 && <input className="addon-filter" value={filter} aria-label={t("addons.filter")}
      placeholder={t("addons.filterPlaceholder")} onChange={(event) => setFilter(event.target.value)}/>}
    {manages && <button disabled={refreshing} onClick={() => void refreshAll()}><RefreshCw/> {t(refreshing ? "common.loading" : "addons.refreshAll")}</button>}
  </>;
  const groupsView = groups.map((group) => {
    const visible = group.list.filter(matches);
    if (!visible.length) return null;
    return <div className="addon-group" key={group.key}>
      <div className="subhead"><h3>{group.title}</h3><span>{group.text}</span></div>
      <div className="addon-grid">{visible.map((addon) => <AddonRow key={addon.key} addon={addon} manage={manages} personal={personal}
        index={group.ordered ? group.list.indexOf(addon) : -1} total={group.list.length} reorderable={group.ordered && !needle && !orderBusy}
        onToggle={(enabled) => void toggle(addon, enabled)} onMove={(direction) => void move(addon, direction)}
        onEdit={() => setEditingKey(addon.key)}/>)}</div>
    </div>;
  });
  const customResource = effectiveOrderView === "streams" ? undefined : effectiveOrderView;
  const customOrder = customResource ? orderData?.[customResource] : undefined;
  const customAddons = customOrder?.keys
    .map((key) => addons.find((addon) => addon.key === key))
    .filter((addon): addon is Addon => Boolean(addon)) ?? [];
  const customVisible = customAddons.filter(matches);
  const anyMatch = customResource
    ? customVisible.length > 0
    : groups.some((group) => group.list.some(matches));
  const customView = customResource && (!customOrder ? <SettingsLoad failed={orderFailed} onRetry={() => setOrderRevision((revision) => revision + 1)}/> : <div className="addon-group">
    <div className="subhead">
      <h3>{t(customResource === "catalogs" ? "addons.orderCatalogs" : "addons.orderSearch")}</h3>
      <span>{t(customResource === "catalogs" ? "addons.orderCatalogsText" : "addons.orderSearchText")}</span>
    </div>
    <p className="addon-order-note">
      {t(customOrder.source === "streams" ? "addons.orderFollowsSources"
        : customOrder.source === "instance" ? "addons.orderFollowsInstance" : "addons.orderOwn")}
      {customOrder.source === "own" && <> <button type="button" disabled={orderBusy} onClick={() => void resetResourceOrder(customResource)}>{t("addons.orderReset")}</button></>}
    </p>
    {customVisible.length
      ? <div className="addon-grid">{customVisible.map((addon, index) => <AddonRow key={addon.key} addon={addon} manage={manages} personal={personal}
        index={index} total={customVisible.length} reorderable={!needle && !orderBusy} upLabel={t("addons.moveUp")} downLabel={t("addons.moveDown")}
        onToggle={(enabled) => void toggle(addon, enabled)} onMove={(direction) => void moveResource(customResource, addon, direction)}
        onEdit={() => setEditingKey(addon.key)}/>)}</div>
      : !needle && <p className="identify-hint">{t(customResource === "catalogs" ? "addons.orderCatalogsEmpty" : "addons.orderSearchEmpty")}</p>}
  </div>);
  const contentView = customResource ? customView : groupsView;
  const editDialog = editing && <AddonEditDialog key={editing.key} addon={editing} libraries={libraries}
    onClose={() => setEditingKey(null)} onChanged={onChanged} onNotify={onNotify} onError={onError}
    onRemoved={() => setEditingKey(null)}/>;

  if (embedded) return <div className="addon-manager embedded">
    {manages && <p className="setting-note">{t("addons.leadBefore")} <code>manifest.json</code>. {t("addons.leadAfter")}</p>}
    {(addons.length > 0 || manages) && <div className="addon-tools">
      {manages && <button type="button" className="primary" aria-expanded={adding} onClick={() => setAdding((current) => !current)}>
        <Plus/> {t("addons.addAddon")}
      </button>}
      {toolContent}
    </div>}
    {refreshSetting}
    {manages && adding && form}
    {orderTabs}
    {missing && !addons.length && <SettingsLoad failed={missing === "failed"} onRetry={() => void onChanged().catch(onError)}/>}
    {contentView}
    {needle && !anyMatch && <p className="identify-hint">{t("addons.filterNoMatch")}</p>}
    {editDialog}
  </div>;

  return <section><Heading eyebrow={t("addons.eyebrow")} title={t("addons.title")}/>
    <p className="lead">{t("addons.leadBefore")} <code>manifest.json</code>. {t("addons.leadAfter")}</p>
    {restricted && <p className="notice">{t("restricted.notice")}</p>}
    {!restricted && <p className="addon-order-note">{t(admin ? "addons.orderGlobal" : "addons.orderPersonal")}</p>}
    {form}
    {addons.length > 0 && <div className="addon-tools">
      {toolContent}
    </div>}
    {orderTabs}
    {contentView}
    {needle && !anyMatch && <p className="identify-hint">{t("addons.filterNoMatch")}</p>}
    {editDialog}
  </section>;
}

/** The summary: everything needed to pick an addon out of a long list, and nothing to set. */
function AddonRow({ addon, manage, personal, index, total, reorderable, upLabel, downLabel, onToggle, onMove, onEdit }:
  { addon: Addon; manage: boolean; personal: boolean; index: number; total: number; reorderable: boolean;
    upLabel?: string; downLabel?: string;
    onToggle: (enabled: boolean) => void; onMove: (direction: -1 | 1) => void; onEdit: () => void }) {
  const catalogs = addon.manifest.catalogs?.length ?? 0;
  return <article className={`panel addon-card${addon.enabled ? "" : " disabled"}`}>
    <div className="addon-head">
      {addon.manifest.logo ? <img src={addon.manifest.logo} alt="" onError={hideBroken}/> : <div className="addon-logo"><PackagePlus/></div>}
      <div className="addon-body">
        <div className="addon-title"><h3 title={addon.manifest.name}>{addon.manifest.name}</h3>
          {addon.essential && <span className="addon-essential" title={t("addons.essential")}><ShieldCheck/></span>}</div>
        <p title={addon.manifest.description || addon.displayUrl}>{addon.manifest.description || addon.displayUrl}</p>
      </div>
      {manage && <label className="switch" title={addon.essential ? t("addons.essential") : undefined}>
        <input aria-label={t("addons.enabledFor", { addon: addon.manifest.name })} type="checkbox" checked={addon.enabled}
          disabled={addon.essential} onChange={(event) => onToggle(event.target.checked)}/><span/></label>}
    </div>
    <span className="addon-badges">
      <i className="library-badge">{addon.manifest.version}</i>
      <i className="library-badge">{roleSummary(addon.role)}</i>
      {catalogs > 0 && <i className="library-badge">{t("addons.badgeCatalogs", { count: catalogs })}</i>}
      {addon.manifest.behaviorHints?.p2p && <i className="library-badge p2p">P2P</i>}
      {addon.role !== "source" && !addon.globalSearch && <i className="library-badge">{t("addons.badgeNoGlobalSearch")}</i>}
      {manage && !addon.essential && <i className="library-badge">
        {addon.allowedUsers?.length ? t("addons.accessCount", { count: addon.allowedUsers.length }) : t("addons.accessAdminsOnly")}
      </i>}
      {!addon.enabled && <i className="library-badge off">{t("addons.badgeOff")}</i>}
    </span>
    {(manage || personal) && <footer className="addon-card-footer">
      {index >= 0 && total > 1 && <span className="addon-order">
        <button type="button" className="icon-button" disabled={!reorderable || index === 0}
          title={reorderable ? upLabel ?? t("addons.higherPriority") : t("addons.orderFiltered")}
          aria-label={upLabel ?? t("addons.higherPriority")} onClick={() => onMove(-1)}><ArrowUp/></button>
        <button type="button" className="icon-button" disabled={!reorderable || index === total - 1}
          title={reorderable ? downLabel ?? t("addons.lowerPriority") : t("addons.orderFiltered")}
          aria-label={downLabel ?? t("addons.lowerPriority")} onClick={() => onMove(1)}><ArrowDown/></button>
      </span>}
      {manage && <button type="button" onClick={onEdit}><SlidersHorizontal/> {t("addons.editAddon")}</button>}
    </footer>}
  </article>;
}

/** The whole list's key order after moving one addon inside its group. The other group --
 *  the catalogues, which carry no arrows -- keeps its places; the source order is what the
 *  picker ranks by. */
function movedOrder(keys: string[], key: string, direction: -1 | 1): string[] | undefined {
  const index = keys.indexOf(key);
  const next = Math.max(0, Math.min(keys.length - 1, index + direction));
  if (index < 0 || next === index) return undefined;
  const moved = [...keys];
  const [entry] = moved.splice(index, 1);
  moved.splice(next, 0, entry);
  return moved;
}

function movedStreamsOrder(addons: Addon[], key: string, direction: -1 | 1): string[] | undefined {
  const sources = addons.filter((addon) => addon.role !== "catalog");
  const keys = movedOrder(sources.map((addon) => addon.key), key, direction);
  if (!keys) return undefined;
  return addons.map((addon) => (addon.role !== "catalog" ? keys.shift()! : addon.key));
}

type Draft = {
  url: string; role: Addon["role"]; globalSearch: boolean; showInContinueWatching: boolean;
  showOnHome: boolean;
  homeCatalogs: string[] | null;
  allowedUsers: string[];
  downloadSettings: AddonDownloadSettings;
};

const sameHomeCatalogs = (left: string[] | null, right: string[] | null) =>
  left === null || right === null
    ? left === right
    : JSON.stringify([...left].sort()) === JSON.stringify([...right].sort());

/** Everything an addon can be set to, staged in one draft and written with one PATCH.
 *  The address is fetched on open: the list hides it because a personalised URL carries
 *  a token, so the field cannot be filled from the addon the page already has. */
function AddonEditDialog({ addon, libraries, onClose, onChanged, onNotify, onError, onRemoved }:
  { addon: Addon; libraries: LibraryView[]; onClose: () => void; onChanged: () => Promise<void>;
    onNotify: (message: string) => void; onError: (error: unknown) => void; onRemoved: () => void }) {
  const dialog = useRef<HTMLDivElement>(null);
  useDialogViewport(dialog);
  useI18n();
  const stored = addon.downloadSettings ?? emptyDownloadSettings();
  const catalogDefinitions = (addon.manifest.catalogs ?? []).filter((catalog) => !pinnedCatalog(catalog));
  const allHomeCatalogs = catalogDefinitions.map((catalog) => homeCatalogSelectionKey(catalog.type, catalog.id));
  const savedHomeCatalogs = addon.homeCatalogs === undefined ? null
    : addon.homeCatalogs.filter((key) => allHomeCatalogs.includes(key));
  const [draft, setDraft] = useState<Draft>(() => ({
    url: "", role: addon.role, globalSearch: addon.globalSearch,
    showInContinueWatching: addon.showInContinueWatching !== false,
    showOnHome: addon.showOnHome !== false,
    homeCatalogs: savedHomeCatalogs,
    allowedUsers: addon.allowedUsers ?? [],
    downloadSettings: cloneDownloadSettings(stored),
  }));
  // The address as the server knows it. Until it arrives the URL field stages nothing.
  const [loadedUrl, setLoadedUrl] = useState("");
  const [accounts, setAccounts] = useState<UserAccount[] | null>(null);
  /** The address or the accounts could not be read; both are asked for again together. */
  const [unread, setUnread] = useState(false);
  const [reads, setReads] = useState(0);
  const [busy, setBusy] = useState(false);
  const [changingAddress, setChangingAddress] = useState(false);
  const [homeSearch, setHomeSearch] = useState("");
  const addressInput = useRef<HTMLInputElement>(null);
  const streams = providesStreams(addon);
  const urlChanged = Boolean(loadedUrl) && draft.url.trim() !== loadedUrl;
  const storageChanged = streams && JSON.stringify(draft.downloadSettings) !== JSON.stringify(stored);
  const homeCatalogsChanged = !sameHomeCatalogs(draft.homeCatalogs, savedHomeCatalogs);
  const accessChanged = JSON.stringify([...draft.allowedUsers].sort()) !== JSON.stringify([...(addon.allowedUsers ?? [])].sort());
  const dirty = urlChanged || draft.role !== addon.role || draft.globalSearch !== addon.globalSearch
    || draft.showInContinueWatching !== (addon.showInContinueWatching !== false)
    || draft.showOnHome !== (addon.showOnHome !== false) || homeCatalogsChanged || accessChanged || storageChanged;

  useEffect(() => {
    if (loadedUrl) return;
    let alive = true;
    api.exportAddon(addon.key)
      .then((full) => { if (!alive) return; const value = String(full.manifestUrl ?? ""); setLoadedUrl(value); setDraft((current) => ({ ...current, url: value })); })
      .catch((error) => { if (alive) { setUnread(true); onError(error); } });
    return () => { alive = false; };
  }, [addon.key, reads]);
  useEffect(() => {
    if (accounts) return;
    let alive = true;
    api.users().then((rows) => {
      if (alive) setAccounts(rows);
    }, (error) => {
      if (alive) { setUnread(true); onError(error); }
    });
    return () => { alive = false; };
  }, [reads]);
  useEffect(() => {
    if (changingAddress) addressInput.current?.focus();
  }, [changingAddress]);

  const requestClose = async () => {
    if (busy) return;
    if (dirty && !await askConfirm(t("addons.discardChanges"), t("confirm.discard"))) return;
    onClose();
  };
  useDialogFocus(dialog, requestClose);

  const update = (patch: Partial<Draft>) => setDraft((current) => ({ ...current, ...patch }));
  const changeRule = (kind: "movie" | "series", patch: Partial<AddonDownloadSettings["movie"]>) =>
    setDraft((current) => ({ ...current, downloadSettings: { ...current.downloadSettings, [kind]: { ...current.downloadSettings[kind], ...patch } } }));

  const valid = !urlChanged || Boolean(draft.url.trim());

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    try { await action(); }
    catch (error) { onError(error); }
    finally { setBusy(false); }
  };
  const save = () => run(async () => {
    const patch: Parameters<typeof api.updateAddon>[1] = {};
    if (urlChanged) patch.url = draft.url.trim();
    if (draft.role !== addon.role) patch.role = draft.role;
    if (draft.globalSearch !== addon.globalSearch) patch.globalSearch = draft.globalSearch;
    if (draft.showInContinueWatching !== (addon.showInContinueWatching !== false)) patch.showInContinueWatching = draft.showInContinueWatching;
    if (draft.showOnHome !== (addon.showOnHome !== false)) patch.showOnHome = draft.showOnHome;
    if (homeCatalogsChanged) patch.homeCatalogs = draft.homeCatalogs;
    if (accessChanged) patch.allowedUsers = draft.allowedUsers;
    if (storageChanged) patch.downloadSettings = draft.downloadSettings;
    await api.updateAddon(addon.key, patch);
    // Saved by now: a list that cannot be read again is told, and is no reason to save once more.
    onNotify(t("addons.updated"));
    await onChanged().catch(onError);
    onClose();
  });
  const refresh = () => run(async () => {
    const result = await api.refreshAddon(addon.key);
    await onChanged();
    onNotify(result.changed
      ? t("addons.refreshedTo", { addon: result.addon.manifest.name, version: result.version })
      : t("addons.refreshUpToDate", { addon: addon.manifest.name }));
  });
  const exportManifest = () => run(async () => {
    const full = await api.exportAddon(addon.key);
    const href = URL.createObjectURL(new Blob([JSON.stringify(full, null, 2)], { type: "application/json" }));
    const link = document.createElement("a");
    link.href = href; link.download = `${addon.manifest.name.replace(/[^\w.-]+/g, "-")}.json`;
    link.click(); URL.revokeObjectURL(href);
    onNotify(t("addons.manifestSaved"));
  });
  const remove = async () => {
    if (!await askConfirm(t("addons.removeConfirm", { name: addon.manifest.name }), t("common.remove"))) return;
    void run(async () => { await api.deleteAddon(addon.key); onNotify(t("addons.removed")); await onChanged().catch(onError); onRemoved(); });
  };

  const behaviourCheck = (key: "globalSearch" | "showInContinueWatching", labelText: string, hint: string) =>
    <label className="library-check addon-behaviour-check">
      <span className="switch"><input type="checkbox" aria-label={labelText} checked={draft[key]} disabled={busy}
        onChange={(event) => update({ [key]: event.target.checked } as Partial<Draft>)}/><span/></span>
      <span className="addon-behaviour-copy"><span>{labelText}</span><small>{hint}</small></span>
    </label>;

  const visibleAccounts = accounts?.filter((account) => account.role !== "admin")
    .sort((left, right) => left.username.localeCompare(right.username)) ?? [];
  const dormantReason = (account: UserAccount) =>
    account.disabled ? t("addons.accessDormantDisabled")
      : account.child && account.catalogue === false ? t("addons.accessDormantChild")
        : undefined;
  const liveAccounts = visibleAccounts.filter((account) => !dormantReason(account));
  // Counts the switches that are on; an id kept for an account without a switch (an
  // administrator, who has access anyway) is saved but not counted.
  const accessSummary = accounts === null
    ? t("common.loading")
    : visibleAccounts.length === 0
      ? t("addons.accessAdminsOnly")
      : t("addons.accessOf", {
        count: liveAccounts.filter((account) => draft.allowedUsers.includes(account.id)).length,
        total: liveAccounts.length,
      });
  const setEveryAccess = (checked: boolean) => {
    const visibleIds = new Set(visibleAccounts.map((account) => account.id));
    update({
      allowedUsers: checked
        ? [...new Set([...draft.allowedUsers, ...visibleIds])]
        : draft.allowedUsers.filter((id) => !visibleIds.has(id)),
    });
  };
  const homeNeedle = homeSearch.trim().toLocaleLowerCase();
  const homeGroups = catalogDefinitions.reduce<Array<{ type: string; catalogs: typeof catalogDefinitions }>>((groups, catalog) => {
    if (homeNeedle && !(catalog.name || catalog.id).toLocaleLowerCase().includes(homeNeedle)) return groups;
    const group = groups.find((item) => item.type === catalog.type);
    if (group) group.catalogs.push(catalog);
    else groups.push({ type: catalog.type, catalogs: [catalog] });
    return groups;
  }, []);
  const homeSummary = !draft.showOnHome ? t("addons.homeRowsOff")
    : draft.homeCatalogs === null ? t("addons.homeRowsAllCount", { count: allHomeCatalogs.length })
      : t("addons.homeRowsCount", {
        selected: allHomeCatalogs.filter((key) => draft.homeCatalogs!.includes(key)).length,
        total: allHomeCatalogs.length,
      });
  const roleHint = draft.role === "catalog" ? t("addons.roleCatalogHint")
    : draft.role === "source" ? t("addons.roleSourceHint")
      : t("addons.roleBothHint");

  return <div ref={dialog} tabIndex={-1} className="identify-overlay" role="dialog" aria-modal="true" aria-label={t("addons.editAddon")}
    >
    <form className="panel identify-card dialog-split addon-edit-card" onSubmit={(event) => { event.preventDefault(); if (dirty && valid) void save(); }}>
      <div className="identify-head addon-edit-header">
        <div className="addon-edit-title">
          <div><h2>{addon.manifest.name}</h2>
            <i className={`library-badge addon-edit-status ${addon.enabled ? "on" : "off"}`}>
              {t(addon.enabled ? "addons.statusOn" : "addons.statusOff")}
            </i></div>
          <small>{t("addons.headerVersion", { version: addon.manifest.version })} · {t("addons.badgeCatalogs", { count: catalogDefinitions.length })}</small>
        </div>
        {addon.configurable && <a className="addon-edit-configure" href={configureUrl(loadedUrl)} target="_blank" rel="noreferrer noopener">
          <ExternalLink/> {t("addons.configure")}</a>}
        <button type="button" className="icon-button" aria-label={t("common.close")} disabled={busy} onClick={requestClose}><X/></button>
      </div>
      <div className="dialog-body addon-edit-body">
        {unread && <SettingsLoad failed onRetry={() => { setUnread(false); setReads((count) => count + 1); }}/>}
        <section className="addon-edit-section">
          <div className="addon-edit-head"><h3>{t("addons.role")}</h3></div>
          <RoleSwitch roles={ROLES.filter((value) => !(addon.essential && value === "source"))} current={draft.role} busy={busy}
            set={(value) => update({ role: value })}/>
          <p>{roleHint}</p>
        </section>
        {draft.role !== "source" && catalogDefinitions.length > 0 && <section className="addon-edit-section">
          <div className="addon-edit-head">
            <h3>{t("addons.homeRows")}</h3>
            <div className="addon-edit-head-actions">
              <small>{homeSummary}</small>
              <label className="library-check">
                <span className="switch"><input type="checkbox" aria-label={t("addons.showOnHome")} checked={draft.showOnHome}
                  disabled={busy} onChange={(event) => update({ showOnHome: event.target.checked })}/><span/></span>
              </label>
            </div>
          </div>
          <p>{t("addons.homeFeedsHint")}</p>
          {draft.homeCatalogs === null && <p>{t("addons.homeRowsAllNote")}</p>}
          <div className={`addon-home-controls${draft.showOnHome ? "" : " disabled"}`}>
            <div className="addon-home-search">
              <input value={homeSearch} disabled={busy || !draft.showOnHome} aria-label={t("addons.homeRowsSearch")}
                placeholder={t("addons.homeRowsSearch")} onChange={(event) => setHomeSearch(event.target.value)}/>
              <div className="addon-feed-actions">
                <button type="button" disabled={busy || !draft.showOnHome} onClick={() => update({ homeCatalogs: null })}>{t("addons.homeFeedsAll")}</button>
                <button type="button" disabled={busy || !draft.showOnHome} onClick={() => update({ homeCatalogs: [] })}>{t("addons.homeFeedsNone")}</button>
              </div>
            </div>
            <div className="addon-feed-groups">{homeGroups.map((group) => <div className="addon-feed-group" key={group.type}>
              <h4>{group.type === "movie" ? t("catalog.movies") : group.type === "series" ? t("catalog.series") : group.type}</h4>
              <div className="addon-feed-list">{group.catalogs.map((catalog) => {
                const key = homeCatalogSelectionKey(catalog.type, catalog.id);
                const name = catalog.name || catalog.id;
                const checked = draft.homeCatalogs === null || draft.homeCatalogs.includes(key);
                return <label className="library-check" key={key}>
                  <span className="switch"><input type="checkbox" aria-label={`${name} (${catalog.type})`} checked={checked}
                    disabled={busy || !draft.showOnHome} onChange={(event) => update({
                      homeCatalogs: event.target.checked
                        ? draft.homeCatalogs === null ? allHomeCatalogs : [...draft.homeCatalogs, key]
                        : (draft.homeCatalogs === null ? allHomeCatalogs : draft.homeCatalogs).filter((item) => item !== key),
                    })}/><span/></span>
                  <span>{name}</span>
                </label>;
              })}</div>
            </div>)}</div>
            {homeSearch.trim() && homeGroups.length === 0 && <p className="identify-hint">{t("addons.homeRowsNoMatch")}</p>}
          </div>
        </section>}
        {draft.role !== "source" && <section className="addon-edit-section">
          <div className="addon-edit-head"><h3>{t("addons.sectionBehaviour")}</h3></div>
          <div className="addon-behaviour-list">
            {behaviourCheck("globalSearch", t("addons.globalSearch"), t("addons.globalSearchHint"))}
            {behaviourCheck("showInContinueWatching", t("addons.showInContinueWatching"), t("addons.showInContinueWatchingHint"))}
          </div>
        </section>}
        {draft.role === "source" && catalogDefinitions.length > 0 && <p className="addon-role-keeps">{t("addons.roleSourceKeeps")}</p>}
        <section className="addon-edit-section">
          <div className="addon-edit-head">
            <h3>{t("addons.sectionAccess")}</h3>
            <div className="addon-edit-head-actions">
              <small>{accessSummary}</small>
              {accounts !== null && visibleAccounts.length > 0 && <>
                <button type="button" disabled={busy} onClick={() => setEveryAccess(true)}>{t("addons.accessAll")}</button>
                <button type="button" disabled={busy} onClick={() => setEveryAccess(false)}>{t("addons.accessNone")}</button>
              </>}
            </div>
          </div>
          <p>{t("addons.accessWhat")}</p>
          <div className="addon-feed-list addon-access-list">
            {visibleAccounts.map((account) => {
              const checked = draft.allowedUsers.includes(account.id);
              const reason = dormantReason(account);
              return <div className={`addon-access-row${reason ? " dormant" : ""}`} key={account.id}>
                <label className="library-check">
                  <span className="switch"><input type="checkbox" aria-label={t("addons.accessFor", { name: account.username })}
                    checked={checked} disabled={busy} onChange={(event) => update({
                      allowedUsers: event.target.checked
                        ? [...draft.allowedUsers, account.id]
                        : draft.allowedUsers.filter((id) => id !== account.id),
                    })}/><span/></span>
                  <span className="addon-access-copy">
                    <span>{account.username} <i className="library-badge">{t(account.child ? "users.childBadge" : "users.ordinary")}</i></span>
                    {reason && <small>{reason}</small>}
                  </span>
                </label>
              </div>;
            })}
          </div>
          {accounts && visibleAccounts.length === 0 && <p className="identify-hint">{t("addons.accessNoAccounts")}</p>}
        </section>
        {streams && <section className="addon-edit-section">
          <div className="addon-edit-head"><h3>{t("addons.whereToStore")}</h3></div>
          <p>{t("addons.whereToStoreHint")}</p>
          <DownloadRuleEditor settings={draft.downloadSettings} libraries={libraries} disabled={busy} onChange={changeRule}/>
        </section>}
        <section className="addon-edit-section">
          <div className="addon-edit-head">
            <h3>{t("addons.addressTitle")}</h3>
            <small>{t("addons.addressToken")}</small>
          </div>
          <div className="addon-address-row">
            {changingAddress
              ? <input ref={addressInput} value={draft.url} disabled={busy || !loadedUrl} spellCheck={false}
                aria-label={t("addons.manifestUrl")} onChange={(event) => update({ url: event.target.value })}/>
              : <input value={addon.displayUrl ?? ""} readOnly disabled={busy} placeholder={t("common.loading")}
                aria-label={t("addons.manifestUrl")}/>}
            <button type="button" className="icon-button" aria-label={t("addons.copyUrl")} title={t("addons.copyUrl")}
              disabled={busy || !loadedUrl} onClick={() => void run(async () => { await copyText(loadedUrl); onNotify(t("addons.urlCopied")); })}><Copy/></button>
            {!changingAddress && <button type="button" disabled={busy || !loadedUrl} onClick={() => setChangingAddress(true)}>{t("addons.addressChange")}</button>}
          </div>
          {changingAddress && <p>{t("addons.addressChangeHint")}</p>}
          <div className="addon-edit-actions">
            <button type="button" disabled={busy} onClick={() => void refresh()}><RefreshCw/> {t("addons.refresh")}</button>
            <button type="button" disabled={busy} onClick={() => void exportManifest()}><FileJson/> {t("addons.exportJson")}</button>
          </div>
          <p className="identify-hint">{t("addons.immediateHint")}</p>
          {!addon.essential && <details className="library-admin-danger">
            <summary><Trash2/> {t("addons.removeOptions")}</summary>
            <div><button type="button" className="danger" disabled={busy} onClick={remove}><Trash2/> {t("addons.removeAddon")}</button></div>
          </details>}
          {addon.essential && <p className="identify-hint">{t("addons.essential")}</p>}
        </section>
      </div>
      <footer className="dialog-foot addon-edit-footer">
        {dirty && <p className="identify-hint addon-edit-unsaved">{t("addons.unsaved")}</p>}
        <div className="addon-edit-footer-actions">
          <button type="button" disabled={busy} onClick={requestClose}>{t("common.cancel")}</button>
          <button className="primary" disabled={busy || !dirty || !valid}>{t(busy ? "common.saving" : "addons.saveChanges")}</button>
        </div>
      </footer>
    </form>
  </div>;
}

/** Stremio serves the configuration page next to the manifest. An address we cannot parse
 *  yet (the dialog is still fetching it) leaves the link pointing nowhere useful. */
function configureUrl(manifestUrl: string) {
  if (!manifestUrl) return "#";
  try { return new URL("./configure", manifestUrl).toString(); }
  catch { return "#"; }
}
