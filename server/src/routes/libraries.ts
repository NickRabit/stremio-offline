import type express from "express";
import path from "node:path";
import { constants } from "node:fs";
import { access, mkdir, readdir, realpath, rm } from "node:fs/promises";
import { filterOverrides, type RoleOverrides } from "../account-roles.js";
import { artworks } from "../artwork-cache.js";
import { mayDownloadToLibrary } from "../downloads.js";
import { AppError } from "../errors.js";
import { existingFolder, folderEntries } from "../folder-access.js";
import { activeDeparted, automaticMetadataEnabled, carveOuts, DEPARTED_MAX, departedIdIn, isInside, rootForms, libraryPath, newLibraryId, parseLibraryPath, posixBase, readsNfo, writesNfo, sameFile, toPosix, visibleLibraries, type LibraryRecord, type RootGrant } from "../libraries.js";
import { asLibraryType, checkLibraryRemoval, checkLibraryRoot, checkRerootItems, checkRerootPaths, libraryFlag, libraryRootTaken, withLibraryRootLock } from "../library-admin.js";
import { grantingRoot, insideGrant } from "../library-grants.js";
import { listVideos, type WalkBudget } from "../library.js";
import { knownTitleOf, titleUnits, type TitleUnit } from "../library-match.js";
import type { LibraryMetaStore } from "../library-meta-store.js";
import type { LibraryOps } from "../library-ops.js";
import type { LibraryHealth, LibraryProbe } from "../library-probe.js";
import type { LibrarySeenStore } from "../library-seen.js";
import type { LibraryFingerprints } from "../library-fingerprints.js";
import { buildSplitPlan } from "../library-split.js";
import type { LibraryRights } from "../library-rights.js";
import { log } from "../logger.js";
import { assertStillAdmin } from "../roles.js";
import type { State } from "../store.js";
import { forEachUserData, bumpPermissions, dormantGrants, findUserById, usersToBump, type UserData } from "../users.js";
import { asyncRoute, viewerOf, type RouteContext } from "./context.js";

export interface LibrariesDeps extends RouteContext {
  grantRows(): Promise<Array<{ path: string; source: RootGrant["source"]; grantedAt: string; writable: boolean }>>;
  healthOf(library: LibraryRecord): LibraryHealth;
  /** Drops the automatic scanner's fingerprint for one library, so its next eligible check
   *  runs even when its files did not change. */
  invalidateAutoScan(libraryId: string): void;
  /** Has the library's own NFO files compared with its matches soon. */
  markNfo(libraryId: string): void;
  invalidateLibrary(): void;
  libraryGrants(): RootGrant[];
  libraryStats(read?: { stale?: boolean }): Promise<Map<string, { titles: number; files: number; bytes: number }>>;
  libraryView(library: LibraryRecord, health: LibraryHealth, stats: { titles: number; files: number; bytes: number }, admin: boolean, canDownload: boolean, rights: { editMetadata: boolean; manageFiles: boolean }): Record<string, unknown>;
  rights: Pick<LibraryRights, "may">;
  pauseIncompatibleLibraryJobs(libraryId: string): Promise<number>;
  progressOf(data: UserData): Record<string, { path?: string }>;
  refreshLibraryHealth(): Promise<Map<string, LibraryHealth>>;
  libraryProbe: LibraryProbe;
  metaStore: LibraryMetaStore;
  /** The first-seen index, dropped when a library is forgotten and kept when it is only removed. */
  seen: LibrarySeenStore;
  fingerprints: Pick<LibraryFingerprints, "forget">;
  libraryOps: LibraryOps;
  libraryUnits(): Promise<TitleUnit[]>;
  /** Library-qualified keys of files active downloads are writing (statuses checking, downloading, paused). */
  activeDownloadTargets(): Promise<string[]>;
  /** Which of these items another library operation, reservation or rename holds; the queue is
   *  resolved once for all of them. */
  libraryItemsBusy(keys: string[]): Promise<Set<string>>;
}

const runUnlocked = <T,>(work: () => Promise<T>): Promise<T> => work();

export function registerLibrariesRoutes(app: express.Application, deps: LibrariesDeps): void {
  const everyRight = { editMetadata: true, manageFiles: true };
  const { store, currentUser, rights, grantRows, healthOf, invalidateAutoScan, invalidateLibrary, libraryGrants, libraryStats, libraryView, markNfo, pauseIncompatibleLibraryJobs, progressOf, refreshLibraryHealth, libraryProbe, metaStore, seen, fingerprints, libraryOps, libraryUnits, activeDownloadTargets, libraryItemsBusy, stopContentAccess } = deps;

  /** The same check the module makes, raised as the failure the interface renders. */
  async function requireLibraryRoot(value: unknown, opts: { create?: boolean; fresh?: boolean; exceptId?: string } = {}): Promise<string> {
    const checked = await checkLibraryRoot({ grants: libraryGrants(), libraries: store.libraries(), root: value, ...opts });
    if (!checked.ok) throw new AppError(checked.message, checked.messageKey, checked.status);
    return checked.root;
  }

  /** A grant edit and a global switch each reach only their own cause: the accounts that
   *  just lost sight of this library, or everybody it was switched off for. Called after
   *  the write, never before -- a request that slips between the two fails its own check. */
  async function sweepLibraryLoss(before: LibraryRecord, after: LibraryRecord): Promise<void> {
    if (before.enabled && !after.enabled) {
      await stopContentAccess({ libraryId: after.id });
      return;
    }
    const removed = (before.visibleTo ?? []).filter((id) => !(after.visibleTo ?? []).includes(id));
    for (const userId of removed) await stopContentAccess({ userId, libraryId: after.id });
  }

  app.get("/api/libraries", asyncRoute(async (req, res) => {
    await refreshLibraryHealth();
    const stats = await libraryStats({ stale: true });
    const libraries = [...visibleLibraries(store.libraries(), viewerOf(currentUser(req)))].sort((a, b) => a.order - b.order);
    const user = currentUser(req);
    const admin = user?.role === "admin";
    const canDownload = Boolean(user && mayDownloadToLibrary(user));
    res.json(libraries.map((library) => libraryView(library, healthOf(library), stats.get(library.id) ?? { titles: 0, files: 0, bytes: 0 }, admin, canDownload, {
      editMetadata: rights.may(user?.id, "editMetadata", library.id), manageFiles: rights.may(user?.id, "manageFiles", library.id),
    })));
  }));

  app.post("/api/libraries", asyncRoute(async (req, res) => {
    // The actor as the request resolved it, captured before anything is awaited. Reading it
    // again inside the mutator would answer `undefined` in exactly the cases worth catching --
    // the account switched off, the secret rotated, the session revoked -- and comparing a
    // record against itself catches nothing at all.
    const actor = currentUser(req);
    const name = String(req.body?.name ?? "").trim();
    if (!name) throw new AppError("Give the library a name.", "err.libraryNameRequired");
    const type = asLibraryType(req.body?.type);
    if (!type) throw new AppError("Unknown library type.", "err.libraryTypeUnknown");
    if (req.body?.autoScanMetadata !== undefined && typeof req.body.autoScanMetadata !== "boolean") {
      throw new AppError("The automatic metadata switch has to be true or false.", "err.invalidRequest", 400);
    }
    if (req.body?.readNfo !== undefined && typeof req.body.readNfo !== "boolean") {
      throw new AppError("The NFO switch has to be true or false.", "err.invalidRequest", 400);
    }
    if (req.body?.writeNfo !== undefined && typeof req.body.writeNfo !== "boolean") {
      throw new AppError("The NFO switch has to be true or false.", "err.invalidRequest", 400);
    }
    // The accounts of another library, copied in the same write that creates this one: read
    // from the state the write lands on, so a grant removed from the source meanwhile is not
    // handed back, and the source's dormant entries travel with it like any other.
    const grantsFrom = req.body?.grantsFrom === undefined ? undefined : String(req.body.grantsFrom).trim();
    if (grantsFrom !== undefined && !store.libraries().some((item) => item.id === grantsFrom)) {
      throw new AppError("The library was not found.", "err.libraryNotFound", 404);
    }
    // The library the new root has to sit directly inside, as that library's root is now: a
    // flow that read the root a while ago must not create folders under a root that was changed
    // meanwhile and move the new root's titles back into the old place.
    const within = req.body?.within === undefined ? undefined : String(req.body.within).trim();
    const directlyInside = (libraries: LibraryRecord[]) => {
      const parent = libraries.find((item) => item.id === within);
      if (!parent) throw new AppError("The library was not found.", "err.libraryNotFound", 404);
      const wanted = path.resolve(String(req.body?.root ?? "").trim());
      if (!sameFile(path.dirname(wanted), path.resolve(parent.root))) {
        throw new AppError("The library's folder has changed. Load the split again.", "err.libraryRootChanged", 409);
      }
    };
    if (within !== undefined) directlyInside(store.libraries());
    const root = await requireLibraryRoot(req.body?.root, { create: req.body?.create === true, fresh: req.body?.fresh === true });
    // A fresh answer for the root as it is now: a deleted library's cached verdict must not
    // decide whether the new one is writable.
    libraryProbe.invalidate(root);
    const health = await libraryProbe.cached(root);
    // A folder that was a library before and was removed without forgetting takes its identity
    // back, so its match history, artwork and favourite rows are its own again.
    const forms = await rootForms(root);
    let resumedId: string | undefined;
    const library: LibraryRecord = {
      // Filled in below, when the write lands: the departed list it is taken from may change
      // while this request waits.
      id: newLibraryId(), name, type, root, enabled: true,
      // Filled in below, when the write lands.
      order: 0,
      addedAt: new Date().toISOString(),
      ...(health.unreachable ? { unreachable: true } : {}),
      ...(health.readOnly ? { readOnly: true } : {}),
      // Off unless asked for: a new library points at somebody's existing tree as often as
      // not, and writing poster.jpg into it is the one thing that cannot be taken back.
      writeArtwork: req.body?.writeArtwork === true && !health.readOnly,
      // On unless the request says otherwise, which is also what an absent field means.
      autoScanMetadata: req.body?.autoScanMetadata !== false,
      ...(req.body?.readNfo === true ? { readNfo: true } : {}),
      ...(req.body?.writeNfo === true ? { writeNfo: true } : {}),
    };
    // Probing the folder takes long enough for the gate's answer to go stale.
    // The folder is checked afresh under the root lock, right before the write: every create,
    // root edit and re-root takes the same lock, so none of them can land between the two.
    await withLibraryRootLock(async () => {
      if (await libraryRootTaken(store.libraries(), root)) throw new AppError("Another library already uses that folder.", "err.libraryRootTaken");
      await store.update((state) => {
        assertStillAdmin(state.users ?? [], actor);
        // The next display order is read from the list the write lands on: a create that queued
        // behind another one must not take the same position.
        library.order = (state.libraries ?? []).reduce((next, item) => Math.max(next, item.order + 1), 0);
        resumedId = departedIdIn(state.departed ?? [], forms);
        if (resumedId && !(state.libraries ?? []).some((item) => item.id === resumedId)) library.id = resumedId;
        else resumedId = undefined;
        if (within !== undefined) directlyInside(state.libraries ?? []);
        if (grantsFrom !== undefined) {
          const source = (state.libraries ?? []).find((item) => item.id === grantsFrom);
          if (!source) throw new AppError("The library was not found.", "err.libraryNotFound", 404);
          const copied = [...new Set(source.visibleTo ?? [])];
          if (copied.length) {
            library.visibleTo = copied;
            // With their roles: a role that allows less than the account's own must not be lost.
            const roleOverrides: RoleOverrides | undefined = filterOverrides(source, (id) => copied.includes(id)).roleOverrides;
            if (roleOverrides) library.roleOverrides = { ...roleOverrides };
            state.users = bumpPermissions(state.users ?? [], copied);
          }
        }
        state.libraries = [...(state.libraries ?? []), library];
        if (resumedId) state.departed = (state.departed ?? []).filter((entry) => entry.id !== resumedId);
      });
    });
    // The library's directory for generated thumbnails is created with the library, not left to
    // whichever writer happens to come first.
    await mkdir(artworks.dirOf(library.id), { recursive: true }).catch(() => undefined);
    invalidateLibrary();
    // A fresh baseline for a new or a re-added id: whatever an earlier run remembered about
    // this folder must not decide that its first automatic check has nothing to do.
    invalidateAutoScan(library.id);
    await refreshLibraryHealth();
    markNfo(library.id);
    if (resumedId) log("INFO", "Library added again, it keeps what it remembered", { library: library.id, root: library.root, type });
    else log("INFO", "Library created", { library: library.id, root: library.root, type });
    // Creating a library is administrator-only, so the caller is one by the time this answers.
    res.status(201).json(libraryView(library, health, { titles: 0, files: 0, bytes: 0 }, true, true, everyRight));
  }));

  app.get("/api/libraries/browse", asyncRoute(async (req, res) => {
    const requested = String(req.query.path ?? "").trim();
    const grants = libraryGrants();
    if (!requested) {
      const rows = (await grantRows()).map((grant) => ({
        name: posixBase(grant.path) || grant.path, path: grant.path, source: grant.source,
        writable: grant.writable, ...libraryFlag(store.libraries(), grant.path),
      }));
      res.json({ path: "", parent: null, entries: rows });
      return;
    }
    const inside = await grantingRoot(grants, requested);
    if (!inside) throw new AppError("That folder is outside every granted root.", "err.libraryRootNotGranted", 403);
    const dir = path.resolve(requested);
    await existingFolder(dir);
    const entries = await folderEntries(dir);
    const rows = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const full = path.join(dir, entry.name);
      // A symlink out of the grant is not listed at all, rather than listed and then refused.
      if (!await insideGrant(grants, full)) continue;
      rows.push({
        name: entry.name, path: toPosix(full),
        writable: await access(full, constants.W_OK).then(() => true, () => false),
        ...libraryFlag(store.libraries(), full),
      });
    }
    rows.sort((a, b) => a.name.localeCompare(b.name, "cs"));
    const up = path.dirname(dir);
    res.json({ path: toPosix(dir), parent: up !== dir && await insideGrant(grants, up) ? toPosix(up) : null, entries: rows });
  }));

  app.get("/api/libraries/grants", asyncRoute(async (_req, res) => { res.json(await grantRows()); }));

  app.post("/api/libraries/grants", asyncRoute(async (req, res) => {
    const actor = currentUser(req);
    const raw = String(req.body?.path ?? "").trim();
    if (!raw) throw new AppError("Missing folder.", "err.missingFolder");
    if (!path.isAbsolute(raw)) throw new AppError("The path has to be absolute.", "err.libraryRootAbsolute");
    const root = path.resolve(raw);
    await existingFolder(root);
    // A grant is recorded, never inferred: the request names a folder that is already there.
    // One a grant already covers gets no second, nested grant: revoking that one later would
    // switch off the libraries under it while the outer grant still reaches them.
    if (!await insideGrant(libraryGrants(), root)) {
      await store.update((state) => {
        assertStillAdmin(state.users ?? [], actor);
        state.grants = [...(state.grants ?? []), { path: root, source: "user", grantedAt: new Date().toISOString() }];
      });
      log("INFO", "Library root granted", { root });
    }
    res.status(201).json(await grantRows());
  }));

  app.delete("/api/libraries/grants", asyncRoute(async (req, res) => {
    const actor = currentUser(req);
    const raw = String(req.body?.path ?? req.query.path ?? "").trim();
    if (!raw) throw new AppError("Missing folder.", "err.missingFolder");
    const root = path.resolve(raw);
    // An operator grant is rebuilt from the environment on the next boot, so only a grant
    // somebody made at the keyboard can be revoked.
    if (!store.grants().some((grant) => sameFile(path.resolve(grant.path), root))) {
      throw new AppError("That root was not granted here.", "err.grantNotFound", 404);
    }
    // Revoking disables the libraries under it. Nothing is deleted -- the media, the metadata
    // file and the artwork directory all stay, so granting the root again brings them back.
    // The libraries under the root are read from the state the write lands on: one added or
    // moved under it while this waited is disabled with the rest, and the sweep below follows
    // the switch that really happened.
    let affected: LibraryRecord[] = [];
    await store.update((state) => {
      assertStillAdmin(state.users ?? [], actor);
      affected = (state.libraries ?? []).filter((library) => isInside(path.resolve(library.root), root));
      state.grants = (state.grants ?? []).filter((grant) => !sameFile(path.resolve(grant.path), root));
      state.libraries = (state.libraries ?? []).map((library) =>
        affected.some((item) => item.id === library.id) ? { ...library, enabled: false } : library);
    });
    // A revoked root disables the libraries under it: their content is withdrawn from
    // everybody at once, so everybody's hold on it goes with the switch.
    for (const library of affected) await stopContentAccess({ libraryId: library.id });
    invalidateLibrary();
    await refreshLibraryHealth();
    for (const library of affected) log("INFO", "Library disabled with its revoked grant", { library: library.id, root: library.root });
    res.json(await grantRows());
  }));

  /** How much of a candidate tree the estimate may touch. The walk is capped at depth 8
   *  already, but a folder with a hundred thousand files must not become a way to tie the
   *  server up with one request. */
  const PREVIEW_MAX_FILES = 20_000;
  const PREVIEW_DEADLINE_MS = 5_000;

  app.post("/api/libraries/preview", asyncRoute(async (req, res) => {
    const raw = String(req.body?.root ?? "").trim();
    if (!path.isAbsolute(raw)) throw new AppError("The root has to be an absolute path.", "err.libraryRootAbsolute");
    const root = path.resolve(raw);
    if (!await insideGrant(libraryGrants(), root)) {
      throw new AppError("That folder is outside every granted root.", "err.libraryRootNotGranted", 403);
    }
    await existingFolder(root);
    const budget: WalkBudget = { files: PREVIEW_MAX_FILES, until: Date.now() + PREVIEW_DEADLINE_MS };
    const files = await listVideos(root, "", 0, undefined, budget);
    const type = asLibraryType(req.body?.type) ?? "mixed";
    const units = titleUnits(files, type);
    // No addon is asked anything: the estimate is the walk plus what the state already knows.
    const library = store.libraries().find((item) => sameFile(path.resolve(item.root), root));
    const records = metaStore.qualifiedMeta();
    const identified = library
      ? units.filter((unit) => Boolean(knownTitleOf(libraryPath(library.id, unit.relative), records)?.id)).length
      : 0;
    res.json({
      root: toPosix(root), type, titles: units.length, identified, files: files.length,
      truncated: budget.files <= 0 || Date.now() > budget.until,
    });
  }));

  // The item routes come after every literal `/api/libraries/...` route: Express matches in
  // registration order, so a `:id` route above them would swallow `/libraries/grants`.
  app.get("/api/libraries/:id/split-plan", asyncRoute(async (req, res) => {
    assertStillAdmin(store.users(), currentUser(req));
    const target = store.libraries().find((library) => library.id === req.params.id);
    if (!target) throw new AppError("The library was not found.", "err.libraryNotFound", 404);
    await refreshLibraryHealth();
    const [units, downloadTargets] = await Promise.all([libraryUnits(), activeDownloadTargets()]);
    const owned = units.filter((unit) => parseLibraryPath(unit.key)?.libraryId === target.id);
    // Every file of a title, not only its key: a second version beside it can be busy on its own.
    const operationBusy = await libraryItemsBusy([...new Set(owned.flatMap((unit) => [unit.key, ...unit.sampleFiles]))]);
    const topNames = await readdir(target.root).catch(() => [] as string[]);
    res.json(buildSplitPlan({
      library: target,
      libraries: store.libraries(),
      healthOf,
      units,
      records: metaStore.qualifiedMeta(),
      downloadTargets,
      operationBusy,
      topNames,
    }));
  }));

  app.patch("/api/libraries/:id", asyncRoute(async (req, res) => {
    // The actor as the request resolved it, captured before anything is awaited. Reading it
    // again inside the mutator would answer `undefined` in exactly the cases worth catching --
    // the account switched off, the secret rotated, the session revoked -- and comparing a
    // record against itself catches nothing at all.
    const actor = currentUser(req);
    const target = store.libraries().find((library) => library.id === req.params.id);
    if (!target) throw new AppError("The library was not found.", "err.libraryNotFound", 404);
    const patch: Partial<LibraryRecord> = {};
    if (req.body?.name !== undefined) {
      const name = String(req.body?.name).trim();
      if (!name) throw new AppError("Give the library a name.", "err.libraryNameRequired");
      patch.name = name;
    }
    if (req.body?.type !== undefined) {
      const type = asLibraryType(req.body?.type);
      if (!type) throw new AppError("Unknown library type.", "err.libraryTypeUnknown");
      patch.type = type;
    }
    if (req.body?.enabled !== undefined) patch.enabled = req.body.enabled === true;
    if (req.body?.autoScanMetadata !== undefined) {
      if (typeof req.body.autoScanMetadata !== "boolean") {
        throw new AppError("The automatic metadata switch has to be true or false.", "err.invalidRequest", 400);
      }
      patch.autoScanMetadata = req.body.autoScanMetadata;
    }
    if (req.body?.readNfo !== undefined) {
      if (typeof req.body.readNfo !== "boolean") throw new AppError("The NFO switch has to be true or false.", "err.invalidRequest", 400);
      patch.readNfo = req.body.readNfo;
    }
    if (req.body?.writeNfo !== undefined) {
      if (typeof req.body.writeNfo !== "boolean") throw new AppError("The NFO switch has to be true or false.", "err.invalidRequest", 400);
      patch.writeNfo = req.body.writeNfo;
    }
    if (req.body?.mosaic !== undefined) patch.mosaic = req.body.mosaic !== false;
    if (req.body?.showInContinueWatching !== undefined) patch.showInContinueWatching = req.body.showInContinueWatching !== false;
    if (req.body?.showOnHome !== undefined) patch.showOnHome = req.body.showOnHome !== false;
    if (req.body?.showInFavorites !== undefined) patch.showInFavorites = req.body.showInFavorites !== false;
    if (req.body?.showInSearch !== undefined) patch.showInSearch = req.body.showInSearch !== false;
    if (req.body?.order !== undefined && Number.isFinite(Number(req.body.order))) patch.order = Number(req.body.order);
    if (req.body?.writeArtwork !== undefined) patch.writeArtwork = req.body.writeArtwork === true;
    if (req.body?.visibleTo !== undefined && !Array.isArray(req.body.visibleTo)) throw new AppError("The list of accounts has to be an array.", "err.invalidRequest", 400);
    // The accounts the request names are refused here, before a root can be created for it; the
    // grant list itself is merged over the record's own inside the mutator, where the dormant
    // entries it has to carry over are read.
    const requestedVisibleTo = req.body?.visibleTo === undefined ? undefined : (req.body.visibleTo as unknown[]).map(String);
    // Checked here as well as inside the write, so a refused request never creates a root first;
    // the write repeats both checks against the state it lands on, and that one decides.
    const dormantNow = new Set(dormantGrants(store.users(), target.visibleTo));
    for (const id of requestedVisibleTo ?? []) {
      const user = findUserById(store.users(), id);
      if (!user) throw new AppError("That account does not exist.", "err.unknownUser");
      if (user.role === "admin" && !dormantNow.has(id)) throw new AppError("An administrator already sees every library.", "err.adminAlwaysSees");
    }
    if (req.body?.root !== undefined) patch.root = await requireLibraryRoot(req.body.root, { exceptId: target.id, create: req.body?.create === true });
    // The default lives in the settings -- one id per kind, so claiming it takes it from
    // whoever held it -- but it reads as a property of the library, and that is where the
    // form sets it. `undefined` leaves the current choice alone.
    const claimsDefault = (kind: "movie" | "series") => {
      const value = req.body?.[kind === "movie" ? "defaultMovie" : "defaultSeries"];
      return value === undefined ? undefined : value === true;
    };

    const probeRoot = patch.root ?? target.root;
    if (patch.root !== undefined) libraryProbe.invalidate(probeRoot);
    await refreshLibraryHealth();
    const health = await libraryProbe.cached(probeRoot);
    for (const kind of ["movie", "series"] as const) {
      if (claimsDefault(kind) !== true) continue;
      // Judged on the type the library ends the request with, so widening it and claiming the
      // default in one call is allowed, and narrowing it out of the kind is not.
      const type = patch.type ?? target.type;
      if (type !== kind && type !== "mixed") {
        throw new AppError(`A ${type} library cannot be the default for ${kind === "movie" ? "movies" : "series"}.`, "err.libraryDefaultType");
      }
    }
    // The record on either side of the write, read from the state the write lands on: only the
    // fields the request names are applied, and the sweep below needs the transition that
    // really happened, not an earlier read.
    let before!: LibraryRecord;
    let after!: LibraryRecord;
    // The folder is checked afresh under the root lock, right before the write: every create,
    // root edit and re-root takes the same lock, so none of them can land between the two.
    // An edit that leaves the root alone does not wait for the lock.
    await (patch.root === undefined ? runUnlocked : withLibraryRootLock)(async () => {
      if (patch.root !== undefined && await libraryRootTaken(store.libraries(), patch.root, target.id)) throw new AppError("Another library already uses that folder.", "err.libraryRootTaken");
      await store.update((state) => {
        assertStillAdmin(state.users ?? [], actor);
        const library = (state.libraries ?? []).find((item) => item.id === target.id);
        if (!library) throw new AppError("The library was not found.", "err.libraryNotFound", 404);
        before = library;
        const resolved: Partial<LibraryRecord> = { ...patch };
        let bumped: string[] = [];
        if (requestedVisibleTo !== undefined) {
          // What an account held before it was promoted stays on the library, unreadable by the
          // dashboard and unwritable by it: the request carries the ordinary accounts only.
          const wanted = new Set<string>(dormantGrants(state.users ?? [], library.visibleTo));
          for (const id of requestedVisibleTo) {
            const user = findUserById(state.users ?? [], id);
            if (!user) throw new AppError("That account does not exist.", "err.unknownUser");
            // An administrator sees every library by role, so granting it would read as though
            // removing it took the library away. An id already lying dormant there is not a
            // grant being made and passes.
            if (user.role === "admin" && !wanted.has(id)) throw new AppError("An administrator already sees every library.", "err.adminAlwaysSees");
            wanted.add(id);
          }
          resolved.visibleTo = [...wanted];
          // A visibleTo edit is a permission change for everybody it named, on both sides: the
          // accounts just removed are the ones whose in-flight requests most need to fail their
          // re-check, and a naive "everyone now listed" would miss exactly them.
          bumped = usersToBump(library.visibleTo, resolved.visibleTo);
        }
        const seenBy = resolved.visibleTo ?? library.visibleTo ?? [];
        const changed: LibraryRecord = filterOverrides({ ...library, ...resolved, writeArtwork: (resolved.writeArtwork ?? library.writeArtwork) && !health.readOnly }, (id) => seenBy.includes(id));
        // Asked again over the library as this write finds it: the check before the queue read a
        // type that a PATCH queued ahead of this one may have changed since.
        // Downloads are never written to a read-only library, so the queue would skip it anyway;
        // the flag would only make the download dialog name a library nothing lands in.
        if ((claimsDefault("movie") === true || claimsDefault("series") === true) && health.readOnly) {
          throw new AppError("A read-only library cannot be the default for downloads.", "err.libraryDefaultReadOnly");
        }
        for (const kind of ["movie", "series"] as const) {
          if (claimsDefault(kind) !== true || changed.type === kind || changed.type === "mixed") continue;
          throw new AppError(`A ${changed.type} library cannot be the default for ${kind === "movie" ? "movies" : "series"}.`, "err.libraryDefaultType");
        }
        // The probe answers for the root as it is now; a stale `unreachable` on a disk that came
        // back would keep the library out of every walk.
        if (health.unreachable) changed.unreachable = true; else delete changed.unreachable;
        if (health.readOnly) changed.readOnly = true; else delete changed.readOnly;
        state.libraries = (state.libraries ?? []).map((item) => item.id === library.id ? changed : item);
        if (bumped.length) state.users = bumpPermissions(state.users ?? [], bumped);
        // The default pickers resolve at use, so a type change only strands the kinds the new
        // type no longer serves.
        if (state.settings) {
          const serves = (kind: "movie" | "series") => changed.type === kind || changed.type === "mixed";
          if (!serves("movie") && state.settings.defaultMovieLibrary === changed.id) state.settings.defaultMovieLibrary = "";
          if (!serves("series") && state.settings.defaultSeriesLibrary === changed.id) state.settings.defaultSeriesLibrary = "";
          for (const kind of ["movie", "series"] as const) {
            const field = kind === "movie" ? "defaultMovieLibrary" : "defaultSeriesLibrary";
            const wanted = claimsDefault(kind);
            if (wanted === true) state.settings[field] = changed.id;
            else if (wanted === false && state.settings[field] === changed.id) state.settings[field] = "";
          }
        }
        after = changed;
      });
    });
    if (before.type !== after.type && after.type !== "mixed") {
      await pauseIncompatibleLibraryJobs(after.id);
    }
    await sweepLibraryLoss(before, after);
    // The walk depends on where a library is, what it holds and whether it is walked at all;
    // a grant, a name or a display switch is read off the record at use. Dropping the walk for
    // those made every other page wait for a fresh pass over the whole NAS.
    // Which files name a title is worked out with the walk, so the NFO switch counts too.
    const nfoChanged = readsNfo(before) !== readsNfo(after);
    const walkChanged = before.root !== after.root || before.type !== after.type || before.enabled !== after.enabled || nfoChanged;
    if (walkChanged) invalidateLibrary();
    // Only a real change to either switch drops the fingerprint: re-enabling a library whose
    // files never moved must still be walked, and a rename must not buy a run of its own.
    if (automaticMetadataEnabled(before) !== automaticMetadataEnabled(after) || before.enabled !== after.enabled || nfoChanged) {
      invalidateAutoScan(after.id);
    }
    await refreshLibraryHealth();
    if (walkChanged || !writesNfo(before)) markNfo(after.id);
    const stats = await libraryStats({ stale: true });
    log("INFO", "Library updated", { library: after.id, root: after.root, type: after.type, enabled: after.enabled });
    // As with the create above: only an administrator reaches this route.
    res.json(libraryView(after, health, stats.get(after.id) ?? { titles: 0, files: 0, bytes: 0 }, true, true, everyRight));
  }));

  app.delete("/api/libraries/:id", asyncRoute(async (req, res) => {
    // The actor as the request resolved it, captured before anything is awaited. Reading it
    // again inside the mutator would answer `undefined` in exactly the cases worth catching --
    // the account switched off, the secret rotated, the session revoked -- and comparing a
    // record against itself catches nothing at all.
    const actor = currentUser(req);
    const check = checkLibraryRemoval(store.libraries(), String(req.params.id));
    if (!check.ok) throw new AppError(check.message, check.messageKey, check.status);
    const target = check.library;
    // Only an explicit forget drops remembered data. The media is never touched either way.
    const forget = req.query.forget === "1";
    // Removing without forgetting leaves a note behind: the folder's identity, so that adding it
    // again is not a new library that has to be matched all over. The note is what makes the
    // dialog's promise true, and it is dropped with the rest when the user asks to forget.
    const realRoot = await realpath(path.resolve(target.root)).catch(() => path.resolve(target.root));
    await store.update((state) => {
      assertStillAdmin(state.users ?? [], actor);
      state.libraries = (state.libraries ?? []).filter((library) => library.id !== target.id);
      for (const remote of state.remoteLibraries ?? []) if (remote.folderLink?.libraryId === target.id) delete remote.folderLink;
      const kept = activeDeparted(state.departed ?? []).filter((entry) => entry.id !== target.id);
      state.departed = forget ? kept : [...kept, { id: target.id, root: realRoot, removedAt: new Date().toISOString() }].slice(-DEPARTED_MAX);
      if (state.settings) {
        if (state.settings.defaultMovieLibrary === target.id) state.settings.defaultMovieLibrary = "";
        if (state.settings.defaultSeriesLibrary === target.id) state.settings.defaultSeriesLibrary = "";
      }
      if (!forget) return;
      // Every account, not the one that pressed the button. A library is an instance
      // resource and forgetting it drops its metadata and artwork for good, so a row anybody
      // still holds against it points at something that cannot come back -- and, once it is
      // the only unresolvable id left, reads as a library they were never granted.
      forEachUserData(state, (data) => {
        data.favorites = data.favorites.filter((key) => parseLibraryPath(key)?.libraryId !== target.id);
        data.progress = Object.fromEntries(Object.entries(progressOf(data)).filter(([key, value]) => {
          const owner = key.startsWith("file:") ? key.slice(5) : value.path ?? "";
          return parseLibraryPath(owner)?.libraryId !== target.id;
        }));
      });
    });
    await stopContentAccess({ libraryId: target.id });
    if (forget) {
      await metaStore.forget(target.id);
      await seen.forget(target.id);
      await fingerprints.forget(target.id);
      await rm(artworks.dirOf(target.id), { recursive: true, force: true });
      await artworks.removedTree(artworks.dirOf(target.id));
    }
    invalidateLibrary();
    await refreshLibraryHealth();
    log("INFO", "Library removed", { library: target.id, root: target.root, forget });
    res.status(204).end();
  }));

  /** Re-rooting that carries the content over: the tree moves into the new folder first and the
   *  library only points at it once every item is across. Pointing without moving stays on
   *  `PATCH`, which is what `moveContent` keeps apart. */
  app.post("/api/libraries/:id/reroot", asyncRoute(async (req, res) => {
    const target = store.libraries().find((library) => library.id === req.params.id);
    if (!target) throw new AppError("The library was not found.", "err.libraryNotFound", 404);
    if (req.body?.moveContent !== true) throw new AppError("This route moves the content; set moveContent to true.", "err.invalidRequest", 400);
    const from = path.resolve(target.root);
    // The path-only refusals come first, over the input as it was given: `create` below can
    // make a folder, and a refused request must leave nothing behind.
    const paths = await checkRerootPaths({ from, to: path.resolve(String(req.body?.root ?? "").trim()), carveOuts: carveOuts(store.libraries(), target) });
    if (!paths.ok) throw new AppError(paths.message, paths.messageKey, paths.status);
    // Before `create` can make a folder, which is this route's first side effect and the
    // reason the refusals above come first. The job enqueued below moves a whole tree, so
    // this is the least forgiving place in the interface to still be acting on a stale role.
    assertStillAdmin(store.users(), currentUser(req));
    const root = await requireLibraryRoot(req.body?.root, { exceptId: target.id, create: req.body?.create === true });
    const items = await checkRerootItems({ from, to: root });
    if (!items.ok) throw new AppError(items.message, items.messageKey, items.status);
    const job = await libraryOps.enqueue({ op: "reroot", items: items.items, libraryId: target.id, from, to: root });
    res.status(202).json({ id: job.id });
  }));
}
