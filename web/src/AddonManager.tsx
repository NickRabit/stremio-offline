import { FormEvent, useEffect, useState, useRef, type ReactNode } from "react";
import { useDialogFocus } from "./dialog-focus";
import { useDialogViewport } from "./dialog-viewport";
import { ArrowDown, ArrowUp, Copy, ExternalLink, FileJson, PackagePlus, Plus, RefreshCw, ShieldCheck, SlidersHorizontal, Trash2, X } from "lucide-react";
import { api } from "./api";
import { copyText } from "./clipboard";
import { DownloadRuleEditor } from "./DownloadRuleEditor";
import { Heading, hideBroken } from "./settings-ui";
import { FilterTabs } from "./FilterTabs";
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
export function AddonManager({ addons, libraries = [], restricted = false, admin = true, child = false, embedded = false, refreshSetting, onChanged, onOrderChanged, onNotify, onError }:
  { addons: Addon[]; libraries?: LibraryView[]; restricted?: boolean; admin?: boolean; child?: boolean; embedded?: boolean; refreshSetting?: ReactNode; onChanged: () => Promise<void>; onOrderChanged?: () => void; onNotify: (message: string) => void; onError: (error: unknown) => void }) {
  useI18n();
  const [url, setUrl] = useState(""); const [role, setRole] = useState<Addon["role"]>("both");
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [filter, setFilter] = useState("");
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [orderView, setOrderView] = useState<"streams" | "catalogs" | "search">("streams");
  const [orderData, setOrderData] = useState<AddonOrdersView | null>(null);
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
    api.addonOrders().then((next) => {
      if (alive) setOrderData(next);
    }, (error) => {
      if (alive) onError(error);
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
    try { await api.addAddon(url, role); setUrl(""); setAdding(false); await onChanged(); onNotify(t("addons.added")); }
    catch (error) { onError(error); }
    finally { setBusy(false); }
  };
  const toggle = async (addon: Addon, enabled: boolean) => {
    try { await api.toggleAddon(addon.key, enabled); await onChanged(); }
    catch (error) { onError(error); }
  };
  const move = async (addon: Addon, direction: -1 | 1) => {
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
        index={group.ordered ? group.list.indexOf(addon) : -1} total={group.list.length} reorderable={group.ordered && !needle}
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
  const customView = customResource && (!customOrder ? <p className="identify-hint">{t("common.loading")}</p> : <div className="addon-group">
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
  homeCatalogs: string[];
  allowedUsers: string[];
  downloadSettings: AddonDownloadSettings;
};

/** Everything an addon can be set to, staged in one draft and written with one PATCH.
 *  The address is fetched on open: the list hides it because a personalised URL carries
 *  a token, so the field cannot be filled from the addon the page already has. */
function AddonEditDialog({ addon, libraries, onClose, onChanged, onNotify, onError, onRemoved }:
  { addon: Addon; libraries: LibraryView[]; onClose: () => void; onChanged: () => Promise<void>;
    onNotify: (message: string) => void; onError: (error: unknown) => void; onRemoved: () => void }) {
  const dialog = useRef<HTMLDivElement>(null);
  useDialogFocus(dialog);
  useDialogViewport(dialog);
  useI18n();
  const stored = addon.downloadSettings ?? emptyDownloadSettings();
  const catalogDefinitions = addon.manifest.catalogs ?? [];
  const allHomeCatalogs = catalogDefinitions.map((catalog) => homeCatalogSelectionKey(catalog.type, catalog.id));
  const savedHomeCatalogs = addon.homeCatalogs?.filter((key) => allHomeCatalogs.includes(key)) ?? allHomeCatalogs;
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
  const [busy, setBusy] = useState(false);
  const streams = providesStreams(addon);
  const urlChanged = Boolean(loadedUrl) && draft.url.trim() !== loadedUrl;
  const storageChanged = streams && JSON.stringify(draft.downloadSettings) !== JSON.stringify(stored);
  const homeCatalogsChanged = JSON.stringify([...draft.homeCatalogs].sort()) !== JSON.stringify([...savedHomeCatalogs].sort());
  const accessChanged = JSON.stringify([...draft.allowedUsers].sort()) !== JSON.stringify([...(addon.allowedUsers ?? [])].sort());
  const dirty = urlChanged || draft.role !== addon.role || draft.globalSearch !== addon.globalSearch
    || draft.showInContinueWatching !== (addon.showInContinueWatching !== false)
    || draft.showOnHome !== (addon.showOnHome !== false) || homeCatalogsChanged || accessChanged || storageChanged;

  useEffect(() => {
    let alive = true;
    api.exportAddon(addon.key)
      .then((full) => { if (!alive) return; const value = String(full.manifestUrl ?? ""); setLoadedUrl(value); setDraft((current) => ({ ...current, url: value })); })
      .catch((error) => { if (alive) onError(error); });
    return () => { alive = false; };
  }, [addon.key]);
  useEffect(() => {
    let alive = true;
    api.users().then((rows) => {
      if (alive) setAccounts(rows);
    }, (error) => {
      if (alive) onError(error);
    });
    return () => { alive = false; };
  }, []);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape" && !dirty && !busy) onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, dirty, onClose]);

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
    await onChanged();
    onNotify(t("addons.updated"));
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
  const remove = () => {
    if (!confirm(t("addons.removeConfirm", { name: addon.manifest.name }))) return;
    void run(async () => { await api.deleteAddon(addon.key); await onChanged(); onNotify(t("addons.removed")); onRemoved(); });
  };

  const check = (key: "globalSearch" | "showInContinueWatching" | "showOnHome", labelText: string, hint: string) =>
    <label className="library-check" title={hint}>
      <span className="switch"><input type="checkbox" aria-label={labelText} checked={draft[key]} disabled={busy}
        onChange={(event) => update({ [key]: event.target.checked } as Partial<Draft>)}/><span/></span>
      <span>{labelText}</span>
    </label>;

  const visibleAccounts = accounts?.filter((account) => account.role !== "admin")
    .sort((left, right) => left.username.localeCompare(right.username)) ?? [];
  const behaviourSummary = [
    draft.globalSearch ? t("addons.globalSearch") : "",
    draft.showInContinueWatching ? t("addons.showInContinueWatching") : "",
    draft.showOnHome ? t("addons.showOnHome") : "",
  ].filter(Boolean).join(", ");
  // Counts the switches that are on; an id kept for an account without a switch (an
  // administrator, who has access anyway) is saved but not counted.
  const accessCount = accounts
    ? visibleAccounts.filter((account) => draft.allowedUsers.includes(account.id)).length
    : draft.allowedUsers.length;
  const accessSummary = accessCount
    ? t("addons.accessCount", { count: accessCount })
    : t("addons.accessAdminsOnly");

  return <div ref={dialog} tabIndex={-1} className="identify-overlay" role="dialog" aria-modal="true" aria-label={t("addons.editAddon")}
    >
    <form className="panel identify-card dialog-split addon-edit-card" onSubmit={(event) => { event.preventDefault(); if (dirty && valid) void save(); }}>
      <div className="identify-head">
        <h2>{addon.manifest.name}</h2>
        <button type="button" className="icon-button" aria-label={t("common.close")} disabled={busy} onClick={onClose}><X/></button>
      </div>
      <div className="dialog-body addon-edit-body">
        <section className="addon-edit-section">
          <div className="library-picker-section-head"><h3>{t("addons.sectionIdentity")}</h3><p>{t("addons.manifestAddressHint")}</p></div>
          <label className="manifest-field"><span>URL</span>
            <input value={draft.url} disabled={busy || !loadedUrl} spellCheck={false} placeholder={t("common.loading")}
              aria-label={t("addons.manifestUrl")} onChange={(event) => update({ url: event.target.value })}/></label>
          <label className="manifest-field"><span>{t("addons.role")}</span>
            <RoleSwitch roles={ROLES.filter((value) => !(addon.essential && value === "source"))} current={draft.role} busy={busy}
              set={(value) => update({ role: value })}/></label>
          {addon.configurable && <a className="addon-configure" href={configureUrl(loadedUrl)} target="_blank" rel="noreferrer noopener">
            <ExternalLink/> {t("addons.configure")}</a>}
        </section>
        {addon.role !== "source" && <details className="addon-edit-section">
          <summary><h3>{t("addons.sectionBehaviour")}</h3><small className="addon-edit-summary">{behaviourSummary}</small></summary>
          <div className="library-edit-controls">
            {check("globalSearch", t("addons.globalSearch"), t("addons.globalSearchHint"))}
            {check("showInContinueWatching", t("addons.showInContinueWatching"), t("addons.showInContinueWatchingHint"))}
            {check("showOnHome", t("addons.showOnHome"), t("addons.showOnHomeHint"))}
          </div>
        </details>}
        {addon.role !== "source" && catalogDefinitions.length > 0 && <details className="addon-edit-section">
          <summary><h3>{t("addons.homeFeeds")}</h3><small className="addon-edit-summary">
            {`${draft.homeCatalogs.length} / ${allHomeCatalogs.length}`}
          </small></summary>
          <p>{t("addons.homeFeedsHint")}</p>
          <div className="addon-feed-actions">
            <button type="button" disabled={busy} onClick={() => update({ homeCatalogs: allHomeCatalogs })}>{t("addons.homeFeedsAll")}</button>
            <button type="button" disabled={busy} onClick={() => update({ homeCatalogs: [] })}>{t("addons.homeFeedsNone")}</button>
          </div>
          <div className="addon-feed-list">{catalogDefinitions.map((catalog) => {
            const key = homeCatalogSelectionKey(catalog.type, catalog.id);
            const label = `${catalog.name || catalog.id} (${catalog.type})`;
            const checked = draft.homeCatalogs.includes(key);
            return <label className="library-check" key={key}>
              <span className="switch"><input type="checkbox" aria-label={label} checked={checked} disabled={busy}
                onChange={(event) => update({ homeCatalogs: event.target.checked
                  ? [...draft.homeCatalogs, key]
                  : draft.homeCatalogs.filter((item) => item !== key) })}/><span/></span>
              <span>{label}</span>
            </label>;
          })}</div>
        </details>}
        <details className="addon-edit-section">
          <summary><h3>{t("addons.sectionAccess")}</h3><small className="addon-edit-summary">{accessSummary}</small></summary>
          <p>{t("addons.accessHint")}</p>
          <div className="addon-feed-list addon-access-list">
            {visibleAccounts.map((account) => {
              const checked = draft.allowedUsers.includes(account.id);
              return <label className="library-check" key={account.id}>
                <span className="switch"><input type="checkbox" aria-label={t("addons.accessFor", { name: account.username })}
                  checked={checked} disabled={busy} onChange={(event) => update({
                    allowedUsers: event.target.checked
                      ? [...draft.allowedUsers, account.id]
                      : draft.allowedUsers.filter((id) => id !== account.id),
                  })}/><span/></span>
                <span>{account.username}</span>
              </label>;
            })}
          </div>
          {accounts && visibleAccounts.length === 0 && <p className="identify-hint">{t("addons.accessNoAccounts")}</p>}
        </details>
        {streams && <details className="addon-edit-section">
          <summary><h3>{t("addons.whereToStore")}</h3></summary>
          <p>{t("addons.whereToStoreHint")}</p>
          <DownloadRuleEditor settings={draft.downloadSettings} libraries={libraries} disabled={busy} onChange={changeRule}/>
        </details>}
        <details className="addon-edit-section">
          <summary><h3>{t("addons.sectionActions")}</h3></summary>
          <div className="addon-edit-actions">
            <button type="button" disabled={busy} onClick={() => void refresh()}><RefreshCw/> {t("addons.refresh")}</button>
            <button type="button" disabled={busy || !loadedUrl} onClick={() => void run(async () => { await copyText(draft.url); onNotify(t("addons.urlCopied")); })}><Copy/> {t("addons.copyUrl")}</button>
            <button type="button" disabled={busy} onClick={() => void exportManifest()}><FileJson/> {t("addons.exportJson")}</button>
          </div>
          {!addon.essential && <details className="library-admin-danger">
            <summary><Trash2/> {t("addons.removeOptions")}</summary>
            <div><button type="button" className="danger" disabled={busy} onClick={remove}><Trash2/> {t("addons.removeAddon")}</button></div>
          </details>}
          {addon.essential && <p className="identify-hint">{t("addons.essential")}</p>}
        </details>
      </div>
      <footer className="dialog-foot addon-edit-footer">
        <button type="button" disabled={busy} onClick={onClose}>{t("common.cancel")}</button>
        <button className="primary" disabled={busy || !dirty || !valid}>{t(busy ? "common.saving" : "addons.saveChanges")}</button>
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
