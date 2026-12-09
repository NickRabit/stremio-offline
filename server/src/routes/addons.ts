import type express from "express";
import { addonIdentity } from "../addon-identity.js";
import { manifestChanged, refreshManifests, type RefreshOutcome } from "../addon-refresh.js";
import { allowedAddons, CUSTOM_ORDER_RESOURCES, loadAddon, orderedForUser, orderFor, searchableCatalogs, storeOrderSource, type CustomOrderResource } from "../addons.js";
import { AppError } from "../errors.js";
import { log } from "../logger.js";
import { assertStillAdmin } from "../roles.js";
import { normalizeDownloadSettings } from "../naming.js";
import { homeCatalogSelectionKey } from "../home.js";
import { essentialAddon, publicAddon, publicAddonRestricted } from "../security.js";
import type { AddonRecord, AddonRole } from "../types.js";
import { bumpPermissions, dormantGrants, emptyUserData, findUserById, usersToBump } from "../users.js";
import { asyncRoute, viewerOf, type RouteContext } from "./context.js";

export interface AddonsDeps extends RouteContext {
  storeRefreshed(outcomes: RefreshOutcome[]): Promise<void>;
  publicAddonView: (addon: AddonRecord) => ReturnType<typeof publicAddon> | ReturnType<typeof publicAddonRestricted>;
}

export function registerAddonsRoutes(app: express.Application, deps: AddonsDeps): void {
  const { store, currentUser, storeRefreshed, publicAddonView, stopContentAccess } = deps;
  const orderSource = storeOrderSource(store);

  const orderOf = (req: express.Request) =>
    orderFor(currentUser(req), "streams", orderSource);
  /** Keys the caller may see, in one copy each: an invisible key would record what
   *  somebody was once allowed, which is exactly what the overlay must not become. */
  const visibleOrder = (value: unknown, visible: Set<string>): string[] => {
    if (!Array.isArray(value)) throw new AppError("The order has to be a list of addon keys.", "err.invalidRequest", 400);
    const order: string[] = [];
    for (const entry of value) {
      const key = String(entry);
      if (visible.has(key) && !order.includes(key)) order.push(key);
    }
    return order;
  };

  /** What the caller may use. An administrator sees the switched-off ones too, because the
   *  switch is theirs; an ordinary account has no switch, so a disabled addon there is an
   *  entry it cannot use, cannot fix and cannot remove -- it reads as something broken, and
   *  the count beside it promises more than the account has. */
  app.get("/api/addons", (req, res) => {
    const user = currentUser(req);
    const visible = allowedAddons(store.addons(), viewerOf(user));
    const usable = user && user.role !== "admin" ? visible.filter((addon) => addon.enabled) : visible;
    res.json(orderedForUser(usable, orderOf(req)).map(publicAddonView));
  });
  app.get("/api/addons/orders", (req, res) => {
    const user = currentUser(req)!;
    const visible = allowedAddons(store.addons(), viewerOf(user));
    const usable = user.role === "admin" ? visible : visible.filter((addon) => addon.enabled);
    const instance = store.addonOrders();
    const personal = user.role === "admin" ? undefined : store.userData(user.id).addonOrders;
    const resource = (name: CustomOrderResource) => {
      const order = orderedForUser(usable, orderFor(user, name, orderSource));
      const keys = name === "catalogs"
        ? order.filter((addon) => addon.role !== "source" && addon.manifest.catalogs?.length).map((addon) => addon.key)
        : order.filter((addon) => searchableCatalogs([{ ...addon, enabled: true }], undefined, undefined).length > 0).map((addon) => addon.key);
      const own = user.role === "admin" ? instance?.[name] : personal?.[name];
      const source = own?.length ? "own" : instance?.[name]?.length ? "instance" : "streams";
      return { source, keys };
    };
    res.json({ catalogs: resource("catalogs"), search: resource("search") });
  });
  // A person's own priority. Every account may set it; it never touches the global order,
  // which stays the administrator's `move` below.
  app.put("/api/addons/order", asyncRoute(async (req, res) => {
    const viewer = viewerOf(currentUser(req));
    if (!Array.isArray(req.body?.order)) throw new AppError("The order has to be a list of addon keys.", "err.invalidRequest", 400);
    await store.update((state) => {
      // The keys the caller may see are read from the state the write lands on: an addon that
      // became visible or invisible while this waited decides what the list holds now.
      const order = visibleOrder(req.body.order, new Set(allowedAddons(state.addons, viewer).map((addon) => addon.key)));
      const data = state.userData?.[viewer.id] ?? emptyUserData();
      if (data.addonOrder?.length === order.length && data.addonOrder.every((key, index) => key === order[index])) return false;
      data.addonOrder = order;
      state.userData = { ...(state.userData ?? {}), [viewer.id]: data };
    });
    res.status(204).end();
  }));
  app.put("/api/addons/orders/:resource", asyncRoute(async (req, res) => {
    const resource = req.params.resource;
    if (!CUSTOM_ORDER_RESOURCES.includes(resource as CustomOrderResource)) {
      throw new AppError("The request was not understood.", "err.invalidRequest", 400);
    }
    const customResource = resource as CustomOrderResource;
    const requested = req.body?.order;
    if (requested !== null && !Array.isArray(requested)) {
      throw new AppError("The order has to be a list of addon keys.", "err.invalidRequest", 400);
    }
    const actor = currentUser(req);
    const viewer = viewerOf(actor);
    await store.update((state) => {
      const visible = actor?.role === "admin"
        ? new Set(state.addons.map((addon) => addon.key))
        : new Set(allowedAddons(state.addons, viewer).map((addon) => addon.key));
      const order = requested === null ? [] : visibleOrder(requested, visible);
      if (actor?.role === "admin") {
        assertStillAdmin(state.users ?? [], actor);
        const existing = state.addonOrders?.[customResource];
        if (!order.length) {
          if (!state.addonOrders || existing === undefined) return false;
          delete state.addonOrders[customResource];
          if (!Object.keys(state.addonOrders).length) delete state.addonOrders;
          return;
        }
        if (existing?.length === order.length && existing.every((key, index) => key === order[index])) return false;
        state.addonOrders = { ...state.addonOrders, [customResource]: order };
        return;
      }
      const data = state.userData?.[viewer.id];
      const existing = data?.addonOrders?.[customResource];
      if (!order.length) {
        if (!data?.addonOrders || existing === undefined) return false;
        delete data.addonOrders[customResource];
        if (!Object.keys(data.addonOrders).length) delete data.addonOrders;
        return;
      }
      if (existing?.length === order.length && existing.every((key, index) => key === order[index])) return false;
      const next = data ?? emptyUserData();
      next.addonOrders = { ...next.addonOrders, [customResource]: order };
      state.userData = { ...(state.userData ?? {}), [viewer.id]: next };
    });
    res.status(204).end();
  }));
  app.post("/api/addons", asyncRoute(async (req, res) => {
    const actor = currentUser(req);
    const role = (["catalog", "source", "both"].includes(req.body.role) ? req.body.role : "both") as AddonRole;
    const addon = await loadAddon(String(req.body.url ?? ""), role);
    if (store.addons().some((item) => item.manifest.id === addon.manifest.id && item.manifestUrl === addon.manifestUrl)) throw new AppError("This manifest is already added.", "err.manifestExists");
    // Fetching the manifest takes long enough for the gate's answer to go stale.
    await store.update((state) => { assertStillAdmin(state.users ?? [], actor!); state.addons.push(addon); });
    res.status(201).json(publicAddonView(addon));
  }));
  // The order of addons is also their priority when sources are ranked.
  app.post("/api/addons/:key/move", asyncRoute(async (req, res) => {
    const direction = Number(req.body.direction) < 0 ? -1 : 1;
    await store.update((state) => {
      const index = state.addons.findIndex((addon) => addon.key === req.params.key);
      if (index < 0) throw new AppError("The addon was not found.", "err.addonNotFound");
      const next = Math.max(0, Math.min(state.addons.length - 1, index + direction));
      if (next === index) return;
      const [addon] = state.addons.splice(index, 1);
      state.addons.splice(next, 0, addon);
    });
    res.status(204).end();
  }));
  app.delete("/api/addons/:key", asyncRoute(async (req, res) => {
    const existing = store.addons().find((a) => a.key === req.params.key);
    if (existing && essentialAddon(existing)) throw new AppError("Cinemeta provides the library metadata and cannot be removed.", "err.essentialAddon");
    await store.update((state) => { state.addons = state.addons.filter((a) => a.key !== req.params.key); });
    // The record is gone, so nothing can be played or saved from it again: what is already
    // running on it is cut, for every account at once.
    if (existing) await stopContentAccess({ addonKey: existing.key });
    res.status(204).end();
  }));
  // The full record including the token-bearing address. The interface hides it elsewhere; handing it out here is deliberate.
  app.get("/api/addons/:key/export", asyncRoute(async (req, res) => {
    const addon = store.addons().find((a) => a.key === req.params.key);
    if (!addon) throw new AppError("The addon was not found.", "err.addonNotFound");
    res.json({ manifestUrl: addon.manifestUrl, role: addon.role, enabled: addon.enabled, globalSearch: addon.globalSearch, showOnHome: addon.showOnHome !== false, homeCatalogs: addon.homeCatalogs, addedAt: addon.addedAt, downloadSettings: addon.downloadSettings, manifest: addon.manifest });
  }));
  app.post("/api/addons/refresh", asyncRoute(async (req, res) => {
    const actor = currentUser(req);
    const outcomes = await refreshManifests(store.addons(), loadAddon);
    assertStillAdmin(store.users(), actor);
    await storeRefreshed(outcomes);
    res.json({
      changed: outcomes.filter((outcome) => outcome.changed).length,
      failed: outcomes.filter((outcome) => outcome.error).length,
      addons: store.addons().map(publicAddonView),
    });
  }));
  app.post("/api/addons/:key/refresh", asyncRoute(async (req, res) => {
    const actorOfRefresh = currentUser(req);
    const existing = store.addons().find((a) => a.key === req.params.key);
    if (!existing) throw new AppError("The addon was not found.", "err.addonNotFound");
    // The error travels to the interface as it is: a single refresh was asked for by
    // hand, so whoever pressed the button wants to know why the addon did not answer.
    const loaded = await loadAddon(existing.manifestUrl, existing.role);
    // Read before the write: the store hands out the live record, so applying the
    // refresh replaces the manifest this variable points at.
    const previousVersion = existing.manifest.version;
    const changed = manifestChanged(existing.manifest, loaded.manifest);
    assertStillAdmin(store.users(), actorOfRefresh);
    await storeRefreshed([{ key: existing.key, name: loaded.manifest.name, previousVersion, version: loaded.manifest.version, changed, manifest: loaded.manifest }]);
    res.json({ addon: publicAddonView(store.addons().find((a) => a.key === existing.key)!), changed, previousVersion, version: loaded.manifest.version });
  }));
  app.patch("/api/addons/:key", asyncRoute(async (req, res) => {
    const actor = currentUser(req);
    const existing = store.addons().find((a) => a.key === req.params.key);
    if (!existing) throw new AppError("The addon was not found.", "err.addonNotFound");
    // Only a role the request names is written; a role it leaves out keeps whatever the record
    // holds when the write lands. The defaulted one is still needed for the checks below and
    // for the manifest fetch.
    const namedRole = ["catalog", "source", "both"].includes(req.body.role) ? req.body.role as AddonRole : undefined;
    const role = namedRole ?? existing.role;
    // Switching it off, or down to a stream-only role, would take the metadata with it.
    if (essentialAddon(existing) && (req.body.enabled === false || role === "source")) {
      throw new AppError("Cinemeta provides the library metadata and cannot be switched off.", "err.essentialAddon");
    }
    // A different address means reloading the manifest. The key, the order and the save
    // rules stay, so a reconfigured addon need not be removed and added again.
    const url = req.body.url === undefined ? undefined : String(req.body.url).trim();
    if (req.body.allowedUsers !== undefined && !Array.isArray(req.body.allowedUsers)) {
      throw new AppError("The list of accounts has to be an array.", "err.invalidRequest", 400);
    }
    const requestedUsers = req.body.allowedUsers === undefined ? undefined : (req.body.allowedUsers as unknown[]).map(String);
    if (req.body.homeCatalogs !== undefined && req.body.homeCatalogs !== null && !Array.isArray(req.body.homeCatalogs)) {
      throw new AppError("The Home catalogue selection has to be a list.", "err.invalidRequest", 400);
    }
    const requestedHomeCatalogs = req.body.homeCatalogs === undefined ? undefined : req.body.homeCatalogs === null ? null
      : [...new Set((req.body.homeCatalogs as unknown[]).filter((value): value is string => typeof value === "string"))];
    // Checked here as well as inside the write, so a refused list never costs a manifest fetch
    // and answers with its own reason; the write repeats it against the state it lands on.
    if (requestedUsers !== undefined) {
      const dormantNow = new Set(dormantGrants(store.users(), existing.allowedUsers));
      for (const id of requestedUsers) {
        const user = findUserById(store.users(), id);
        if (!user) throw new AppError("That account does not exist.", "err.unknownUser");
        if (user.role === "admin" && !dormantNow.has(id)) throw new AppError("An administrator can already use every addon.", "err.adminAlwaysUsesAddons");
      }
    }
    // The settings are validated before the write: the mutator changes state in place, so
    // an exception halfway through would leave changes in memory that are never persisted.
    // It also rejects a nonsensical request before fetching a manifest for it.
    const downloadSettings = req.body.downloadSettings === undefined ? undefined : normalizeDownloadSettings(req.body.downloadSettings, store.libraries());
    const reloaded = url && url !== existing.manifestUrl ? await loadAddon(url, role) : undefined;
    // The switch and the grant list on either side of the write, taken from the state the write
    // lands on: the sweep below needs the transition that really happened, not an earlier read.
    let before: { enabled: boolean; allowedUsers?: string[] } = { enabled: existing.enabled, allowedUsers: existing.allowedUsers };
    let beforeIdentity = addonIdentity(existing);
    let result: AddonRecord | undefined;
    await store.update((state) => {
      assertStillAdmin(state.users ?? [], actor!);
      const addon = state.addons.find((a) => a.key === req.params.key);
      if (!addon) throw new AppError("The addon was not found.", "err.addonNotFound");
      before = { enabled: addon.enabled, allowedUsers: addon.allowedUsers };
      beforeIdentity = addonIdentity(addon);
      // The grant list is merged over what lies dormant on the record now: only the accounts
      // the request names change, and the ones it leaves out keep the value they hold.
      let allowedUsers: string[] | undefined;
      let bumped: string[] = [];
      if (requestedUsers !== undefined) {
        const wanted = new Set<string>(dormantGrants(state.users ?? [], addon.allowedUsers));
        for (const id of requestedUsers) {
          const user = findUserById(state.users ?? [], id);
          if (!user) throw new AppError("That account does not exist.", "err.unknownUser");
          // An administrator uses every addon by role, so granting it would read as though
          // removing it took the addon away. An id already lying dormant there is not a grant
          // being made and passes.
          if (user.role === "admin" && !wanted.has(id)) throw new AppError("An administrator can already use every addon.", "err.adminAlwaysUsesAddons");
          wanted.add(id);
        }
        allowedUsers = [...wanted];
        // A grant edit is a permission change on both sides: the accounts just removed are the
        // ones whose in-flight requests most need to fail their re-check.
        bumped = usersToBump(addon.allowedUsers, allowedUsers);
      }
      if (typeof req.body.enabled === "boolean") addon.enabled = req.body.enabled;
      if (typeof req.body.globalSearch === "boolean") addon.globalSearch = req.body.globalSearch;
      if (typeof req.body.showInContinueWatching === "boolean") addon.showInContinueWatching = req.body.showInContinueWatching;
      if (typeof req.body.showOnHome === "boolean") addon.showOnHome = req.body.showOnHome;
      if (requestedHomeCatalogs === null) delete addon.homeCatalogs;
      else if (requestedHomeCatalogs !== undefined) {
        const declared = new Set((reloaded?.manifest ?? addon.manifest).catalogs?.map((catalog) => homeCatalogSelectionKey(catalog.type, catalog.id)) ?? []);
        addon.homeCatalogs = requestedHomeCatalogs.filter((key) => declared.has(key));
      }
      if (downloadSettings) addon.downloadSettings = downloadSettings;
      if (allowedUsers !== undefined) addon.allowedUsers = allowedUsers;
      if (bumped.length) state.users = bumpPermissions(state.users ?? [], bumped);
      if (namedRole) addon.role = namedRole;
      if (reloaded) { addon.manifestUrl = reloaded.manifestUrl; addon.manifest = reloaded.manifest; }
      result = addon;
    });
    const after = result;
    if (after) {
      if (beforeIdentity !== addonIdentity(after)) await stopContentAccess({ addonKey: after.key });
      // Switching it off takes it from everybody, which no counter records.
      if (before.enabled && !after.enabled) await stopContentAccess({ addonKey: after.key });
      else {
        const removed = (before.allowedUsers ?? []).filter((id) => !(after.allowedUsers ?? []).includes(id));
        for (const userId of removed) await stopContentAccess({ userId, addonKey: after.key });
      }
    }
    if (reloaded) log("INFO", "Addon reconfigured", { name: reloaded.manifest.name, role: after?.role ?? role });
    res.json(publicAddonView(store.addons().find((a) => a.key === req.params.key)!));
  }));
}
