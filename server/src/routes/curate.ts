import type express from "express";
import path from "node:path";
import { stat } from "node:fs/promises";
import { AppError } from "../errors.js";
import { statUnlessMissing } from "../folder-access.js";
import { assertStillAdmin, ForbiddenError } from "../roles.js";
import { libraryFor, libraryVisible, parseLibraryPath, posixBase, posixDir, resolveLibraryPath, type LibraryRecord, type Viewer } from "../libraries.js";
import type { LibraryAutoScan } from "../library-autoscan.js";
import type { LibraryCandidateSource } from "../library-candidates.js";
import { episodeNumberOf, knownEntryForUnit, knownTitleOf, lookupSkipped, needsBackfill, parseUnit, pendingSuggestionKeys, scanMiss, suggestionFor, suggestionForUnit, unitFor, type LibraryMetaRecord, type LibrarySuggestion, type TitleUnit } from "../library-match.js";
import type { LibraryMetaStore } from "../library-meta-store.js";
import type { LibraryOp, LibraryOps } from "../library-ops.js";
import { parseMediaPath } from "../library-parse.js";
import type { LibraryHealth } from "../library-probe.js";
import { changedBy, libraryOpAsks, withoutHostPath, type LibraryChange, type LibraryRights } from "../library-rights.js";
import { scanView, type LibraryScan } from "../library-scan.js";
import { offeredSidecars, sidecarLanguageOf } from "../library-sidecars.js";
import { isPathWithin, isVideo } from "../library.js";
import { log } from "../logger.js";
import { mediaResources, ResourceError, type ResourceOwner } from "../media-resources.js";
import { adjacentFile } from "../next-file.js";
import { assertUsableName } from "../naming.js";
import type { UserPrefs } from "../store.js";
import { asyncRoute, viewerOf, type RouteContext } from "./context.js";

/** How many rows the manual identity search offers: enough to pick from, not a catalogue. */
const SEARCH_RESULT_LIMIT = 20;

/** One pending proposal as `GET /api/library/suggestions` serialises it, and as Home's
 *  confirm row reads it. */
export interface CurateSuggestionRow {
  key: string;
  label: string;
  libraryId: string;
  library: string;
  path: string;
  suggestion: LibrarySuggestion;
}

/** Matching a title, the library operations and the scan. */
export interface CurateDeps extends RouteContext {
  /** The trusted metadata providers behind the manual search and the identity it binds. */
  candidates: LibraryCandidateSource;
  nestedHidden(library: LibraryRecord, relative: string, viewer: Viewer | undefined): boolean;
  invalidateLibrary(): void;
  invalidateLibraryMeta(): void;
  libraryAutoScan: LibraryAutoScan;
  libraryOps: LibraryOps;
  libraryPathBusy(keys: string[]): Promise<string | undefined>;
  libraryScan: LibraryScan;
  libraryTarget(value: string, viewer: Viewer | undefined): Promise<string>;
  libraryUnits(read?: { stale?: boolean }): Promise<TitleUnit[]>;
  matchLibraryItem(body: { path?: unknown; key?: unknown; id?: unknown; type?: unknown; scope?: unknown; season?: unknown; episode?: unknown; skipLookup?: unknown; skipMosaic?: unknown }, language?: string, change?: LibraryChange): Promise<{ key: string; type?: string; id?: string | null; skipLookup?: boolean; skipMosaic?: boolean }>;
  /** Whether the account may change a library; asked again right before every change. */
  rights: LibraryRights;
  metaStore: LibraryMetaStore;
  ownRecord(relative: string, records: Record<string, LibraryMetaRecord>): LibraryMetaRecord | undefined;
  ownerOf(req: express.Request): ResourceOwner;
  prefsOf(req?: express.Request): UserPrefs;
  /** Turns an upstream picture address into the opaque link the browser may load. */
  proxyImage(url?: string): string | undefined;
  refreshLibraryHealth(): Promise<Map<string, LibraryHealth>>;
  scheduleMetaBackfill(type: string, id: string, language: string): boolean;
  wirePath(key: string): string;
}

export function registerCurateRoutes(app: express.Application, deps: CurateDeps): { suggestionRows(libraryId?: string): Promise<CurateSuggestionRow[]> } {
  const { candidates, store, currentUser, nestedHidden, invalidateLibrary, invalidateLibraryMeta, libraryAutoScan, libraryOps, libraryPathBusy, libraryScan, libraryTarget, libraryUnits, matchLibraryItem, metaStore, ownRecord, ownerOf, prefsOf, proxyImage, refreshLibraryHealth, requireAccess, rights, scheduleMetaBackfill, wirePath } = deps;
  const suggestionView = (suggestion: NonNullable<ReturnType<typeof suggestionFor>>) => ({
    ...suggestion,
    ...(suggestion.poster ? { poster: proxyImage(suggestion.poster) } : {}),
  });

  app.get("/api/library/identity", asyncRoute(async (req, res) => {
    const viewer = viewerOf(currentUser(req));
    const relative = String(req.query.path ?? "").trim();
    const resolved = relative ? await resolveLibraryPath(store.libraries(), relative) : undefined;
    if (!resolved || !libraryVisible(resolved.library, viewer) || nestedHidden(resolved.library, resolved.relative, viewer)) throw new AppError("Invalid path.", "err.invalidPath");
    // An absent path must answer like a hidden nested one: the difference confirms a guessed folder.
    if (!(await statUnlessMissing(resolved.absolute))) throw new AppError("Invalid path.", "err.invalidPath");
    // The unit the clicked row belongs to, and the title that unit is read as: a folder named
    // for a film keeps the folder title, a loose film in a collection keeps its own name.
    const unit = unitFor(resolved.key, await libraryUnits({ stale: true }));
    const unitKey = unit?.key ?? resolved.key;
    const records = metaStore.qualifiedMeta();
    const suggestions = metaStore.qualifiedSuggestions();
    // The clicked file's own binding beats the folder unit's, and its own proposal too: the
    // dialog is about what the user pointed at, not about what the folder happens to hold.
    const known = knownEntryForUnit(unit, records, resolved.key)?.record;
    const language = prefsOf(req).uiLanguage;
    const wantedLanguage = store.settings().tmdbApiKey ? language : undefined;
    const mayEdit = rights.may(viewer.id, "editMetadata", resolved.library.id);
    if (mayEdit && needsBackfill(known, undefined, wantedLanguage)) scheduleMetaBackfill(known!.type, known!.id, language);
    const suggestion = mayEdit ? suggestionForUnit(unit, suggestions, resolved.key) : undefined;
    const isFile = isVideo(posixBase(resolved.key));
    // A file of a series unit is numbered by the show's own style as well, not only by a tag.
    const numbers = episodeNumberOf(resolved.key, ownRecord(resolved.key, records), { loose: unit?.kind === "series" });
    const bound = known ? { type: known.type, id: known.id, name: known.name, season: known.season, episode: known.episode } : undefined;
    res.json({
      path: relative,
      key: wirePath(unitKey),
      // What the user clicked can be one file of a whole bound title, so the dialog
      // has to be able to say which of the two it is about to rewrite.
      file: isFile,
      label: posixBase(relative),
      kind: unit?.kind ?? (isFile && numbers ? "series" : "movie"),
      // No unit covers a path nothing matched (a folder holding only extras, say): the file
      // stands for itself and is read from its own name, never from the folder above it.
      parsed: { ...(unit ? parseUnit(unit) : parseMediaPath(posixBase(unitKey))), ...(numbers ? { season: numbers.season, episode: numbers.episode } : {}) },
      // The identity the clicked row inherited outranks its own exclusion, which is read from
      // the row's own path: a file the user kept out of matching is still the film's own row.
      match: known?.id ? "matched" : lookupSkipped(resolved.key, records) ? "rejected" : suggestion ? "suggested" : "unmatched",
      ...(bound?.id ? { bound } : {}),
      ...(suggestion ? { suggestion: suggestionView(suggestion) } : {}),
    });
  }));

  const changeRoute = (fn: (req: express.Request, res: express.Response) => Promise<void>) => asyncRoute(async (req, res) => {
    const admin = currentUser(req)?.role === "admin";
    try { await fn(req, res); } catch (error) { throw admin ? error : withoutHostPath(error); }
  });

  app.post("/api/library/match", changeRoute(async (req, res) => {
    const actor = currentUser(req);
    const body = req.body ?? {};
    // A dialog left open while the file behind it was moved away would otherwise write a
    // binding for a path nothing holds. Only a confirmation is checked this way: an empty
    // id is an unmatch, which has to stay possible for a path that is already gone.
    const wanted = String(body.path ?? body.key ?? "").trim();
    const stillMay = await rights.require(actor, [{ right: "editMetadata", path: wanted }]);
    const id = String(body.id ?? "");
    if (id && wanted) {
      const resolved = await resolveLibraryPath(store.libraries(), wanted);
      // The tree may have changed since its listing cache was filled: a new file must be
      // confirmable immediately, and a removed title must not pass on an old unit entry.
      if (resolved) invalidateLibrary();
      const units = resolved ? await libraryUnits() : [];
      if (resolved && !units.some((unit) => isPathWithin(resolved.key, unit.key))) {
        throw new AppError("That title is no longer in the library.", "err.titleGone", 409);
      }
      const replacesId = String(body.replacesId ?? "");
      if (replacesId) {
        const current = resolved && knownTitleOf(resolved.key, metaStore.qualifiedMeta());
        const proposal = resolved && suggestionFor(resolved.key, metaStore.qualifiedSuggestions());
        if (!current || current.id !== replacesId || current.source !== "scan" || current.locked !== false
          || proposal?.id !== id || proposal.replacesId !== replacesId) {
          throw new AppError("The suggested correction is out of date.", "err.suggestionStale", 409);
        }
      }
    }
    res.json(await matchLibraryItem(body, prefsOf(req).uiLanguage, { stillMay, by: changedBy(actor) }));
  }));

  /** The manual search behind "Identify…": the same trusted providers the scan uses, so
   *  the row somebody picks by hand is the row the scan would have picked on its own. */
  app.get("/api/library/search", asyncRoute(async (req, res) => {
    const requested = String(req.query.path ?? "").trim();
    const actor = currentUser(req);
    if (requested) await rights.require(actor, [{ right: "editMetadata", path: requested }]);
    else if (actor?.role !== "admin" && !store.libraries().some((library) => rights.may(actor?.id, "editMetadata", library.id))) throw new ForbiddenError();
    const resolved = requested ? await resolveLibraryPath(store.libraries(), requested) : undefined;
    if (requested && !resolved) throw new AppError("Invalid path.", "err.invalidPath");
    if (resolved && nestedHidden(resolved.library, resolved.relative, viewerOf(currentUser(req)))) throw new AppError("Invalid path.", "err.invalidPath");
    if (resolved) requireAccess(req, { libraryId: resolved.library.id });
    const query = String(req.query.query ?? "").trim();
    const kind = String(req.query.type ?? "") === "series" ? "series" : "movie";
    const year = Number.parseInt(String(req.query.year ?? ""), 10);
    const found = query
      ? await candidates.searchLibraryCandidates(query, kind, Number.isFinite(year) ? year : undefined, prefsOf(req).uiLanguage)
      : [];
    const items = found.slice(0, SEARCH_RESULT_LIMIT).map((candidate) => ({
      // The id stays the provider's own until the binding is saved: resolving an IMDb id
      // for every row would be a request per row for an answer only one of them needs.
      id: candidate.item.id,
      type: candidate.item.type || kind,
      name: candidate.item.name,
      source: candidate.provider,
      ...(candidate.item.releaseInfo ? { releaseInfo: String(candidate.item.releaseInfo) } : {}),
      ...(candidate.item.poster ? { poster: proxyImage(candidate.item.poster) } : {}),
    }));
    res.json({ items, total: items.length });
  }));

  const parseLibraryOp = (value: unknown): LibraryOp => {
    const body = value && typeof value === "object" ? value as Record<string, unknown> : {};
    const op = String(body.op ?? "");
    const items = Array.isArray(body.items)
      ? [...new Set(body.items.map((item) => String(item).trim()).filter(Boolean))]
      : [];
    if (!items.length) throw new AppError("At least one library item is required.", "err.missingLibraryItems");
    if (items.length > 500) throw new AppError("A library operation may contain at most 500 items.", "err.tooManyItems");
    if (op === "rename") {
      const invalid = () => new AppError("Invalid library operation.", "err.invalidLibraryOperation");
      if (!body.names || typeof body.names !== "object" || Array.isArray(body.names)) throw invalid();
      const proposed = body.names as Record<string, unknown>;
      const entries = Object.entries(proposed);
      if (entries.length !== items.length || entries.some(([item]) => !items.includes(item))) throw invalid();
      const names: Record<string, string> = {};
      for (const item of items) {
        const value = proposed[item];
        if (typeof value !== "string" || !value || value.includes("/") || value.includes("\\")) throw invalid();
        const extension = isVideo(posixBase(item)) ? path.extname(item) : "";
        // Spelled exactly as the source spells it: the rename keeps the source's extension, and a
        // destination recorded in another case would not name the file on a case-sensitive volume.
        if (extension && path.extname(value) !== extension) throw invalid();
        const typed = extension ? value.slice(0, -extension.length) : value;
        try {
          names[item] = `${assertUsableName(typed)}${extension ? value.slice(value.length - extension.length) : ""}`;
        } catch {
          throw invalid();
        }
      }
      const sameFolder = (left: string, right: string) =>
        posixDir(left).normalize("NFC").toLowerCase() === posixDir(right).normalize("NFC").toLowerCase();
      for (let left = 0; left < items.length; left += 1) {
        for (let right = left + 1; right < items.length; right += 1) {
          const first = items[left]!;
          const second = items[right]!;
          if (!sameFolder(first, second)) continue;
          if (names[first]!.toLowerCase() === names[second]!.toLowerCase()
            || names[first]!.toLowerCase() === posixBase(second).toLowerCase()
            || names[second]!.toLowerCase() === posixBase(first).toLowerCase()) {
            throw new AppError("The new names collide with each other or with a selected item. Load the preview again.", "err.renamePlanConflict", 400);
          }
        }
      }
      return { op, items, names };
    }
    if (op === "move" || op === "copy") {
      const target = String(body.target ?? "").trim();
      if (!target) throw new AppError("A destination folder is required.", "err.targetMissing");
      // The title each item belonged to when the caller planned the job, for titles keyed by a
      // file: the folder's contents change as earlier items leave, and the title read again at
      // that point can name another film. Only items of this job, each beside its title.
      let units: Record<string, string> | undefined;
      if (body.units !== undefined) {
        if (!body.units || typeof body.units !== "object" || Array.isArray(body.units)) throw new AppError("Invalid library operation.", "err.invalidLibraryOperation");
        units = {};
        for (const [item, unit] of Object.entries(body.units as Record<string, unknown>)) {
          if (!items.includes(item) || typeof unit !== "string" || posixDir(unit) !== posixDir(item)) throw new AppError("Invalid library operation.", "err.invalidLibraryOperation");
          units[item] = unit;
        }
      }
      return { op, items, target, ...(body.confirmTypeMismatch === true ? { confirmTypeMismatch: true } : {}), ...(units && Object.keys(units).length ? { units } : {}) };
    }
    if (op === "delete" || op === "unmatch" || op === "artwork" || op === "forget") return { op, items };
    if (op === "favorite") return { op, items, favorite: Boolean(body.favorite) };
    if (op === "skipLookup") return { op, items, skipLookup: Boolean(body.skipLookup) };
    if (op === "mosaic") return { op, items, mosaic: Boolean(body.mosaic) };
    if (op === "match") {
      const id = String(body.id ?? "").trim();
      const type = String(body.type ?? "").trim();
      if (!id || !type) throw new AppError("A catalogue title is required.", "err.missingTitleKey");
      return { op, items, type, id };
    }
    throw new AppError("Unknown library operation.", "err.invalidLibraryOperation");
  };

  /** An ordinary account sees and cancels only the jobs it asked for. */
  app.get("/api/library/ops", (req, res) => {
    const viewer = viewerOf(currentUser(req));
    res.json(libraryOps.snapshot(viewer.role === "admin" ? undefined : viewer.id));
  });
  app.post("/api/library/ops", changeRoute(async (req, res) => {
    // The account that asked, carried on the job: `favorite` and `forget` write to somebody's
    // own rows, and by the time they run the request is long gone.
    const actor = currentUser(req);
    if (!actor) throw new ForbiddenError();
    const operation = parseLibraryOp(req.body);
    const asks = operation.items.map((item) => libraryOpAsks(operation, item));
    if (asks.some((ask) => ask === undefined)) assertStillAdmin(store.users(), actor);
    const stillMay = await rights.require(actor, asks.flatMap((ask) => ask ?? []));
    if (await libraryPathBusy(operation.items)) throw new AppError("The item is busy with another library operation.", "err.pathBusy", 409);
    stillMay();
    const job = await libraryOps.enqueue({ ...operation, ownerUserId: actor.id });
    res.status(202).json({ id: job.id });
  }));
  app.delete("/api/library/ops/:id", asyncRoute(async (req, res) => {
    const viewer = viewerOf(currentUser(req));
    const id = String(req.params.id);
    if ((viewer.role !== "admin" && !libraryOps.ownedBy(id, viewer.id)) || !await libraryOps.cancel(id)) throw new AppError("Library operation not found.", "err.libraryOperationMissing", 404);
    res.status(204).end();
  }));

  /** What the scan proposed and nobody has confirmed yet. A row only counts while the
   *  library it belongs to is reachable and the file behind it is still in the tree: a
   *  proposal for something that is gone is not a proposal, it is a stale count. */
  const suggestionRows = async (libraryId?: string): Promise<CurateSuggestionRow[]> => {
    const wanted = (libraryId ?? "").trim();
    const records = metaStore.qualifiedMeta();
    const suggestions = metaStore.qualifiedSuggestions();
    const libraries = store.libraries();
    const units = await libraryUnits({ stale: true });
    const unitKeys = new Set(units.map((unit) => unit.key));
    const covered = (key: string): boolean => {
      for (let candidate = key; candidate; candidate = posixDir(candidate)) if (unitKeys.has(candidate)) return true;
      return unitKeys.has("");
    };
    return pendingSuggestionKeys(records, suggestions)
      .flatMap((key) => {
        const target = parseLibraryPath(key);
        if (!target || (wanted && target.libraryId !== wanted)) return [];
        const library = libraryFor(libraries, target.libraryId);
        // A library that is away keeps its rows on disk; it just stops asking for them.
        if (!library || !library.enabled || library.unreachable) return [];
        if (!covered(key)) return [];
        const suggestion = suggestions[key]!;
        return [{
          key: wirePath(key),
          label: posixBase(key),
          libraryId: library.id,
          library: library.name,
          path: target.relative,
          suggestion: suggestionView(suggestion),
        }];
      })
      .sort((a, b) => b.suggestion.score - a.suggestion.score);
  };

  app.get("/api/library/suggestions", asyncRoute(async (req, res) => {
    const viewer = viewerOf(currentUser(req));
    const items = (await suggestionRows(String(req.query.libraryId ?? ""))).filter((row) => rights.may(viewer.id, "editMetadata", row.libraryId));
    res.json({ items, total: items.length });
  }));
  app.delete("/api/library/suggestion", changeRoute(async (req, res) => {
    const actor = currentUser(req);
    const requested = String(req.query.key ?? "").trim();
    const stillMay = await rights.require(actor, [{ right: "editMetadata", path: requested }]);
    const resolved = requested ? await resolveLibraryPath(store.libraries(), requested) : undefined;
    if (!resolved) throw new AppError("Invalid path.", "err.invalidPath");
    const key = resolved.key;
    const target = parseLibraryPath(key);
    if (target) await metaStore.update(target.libraryId, (file) => {
      stillMay();
      const previous = file.suggestions[target.relative];
      // Kept as the memory of a searched unit, so the next scan walks past it -- and marked
      // as a person's decision, so a later rule change does not undo it.
      file.suggestions[target.relative] = {
        ...scanMiss(previous?.type === "series" ? "series" : "movie", undefined, true),
        // The same NFO file must not bring back what was just turned down.
        ...(previous?.nfo ? { nfo: previous.nfo } : {}),
      };
    });
    invalidateLibraryMeta();
    log("INFO", "Library suggestion turned down", { ...changedBy(actor), library: target?.libraryId, path: key });
    res.status(204).end();
  }));
  app.get("/api/library/scan", (_req, res) => res.json(scanView(libraryScan.snapshot())));
  app.post("/api/library/scan", asyncRoute(async (req, res) => {
    const requested = String(req.body?.path ?? "").trim();
    const resolved = requested ? await resolveLibraryPath(store.libraries(), requested) : undefined;
    if (requested && !resolved) throw new AppError("Invalid path.", "err.invalidPath");
    const wanted = String(req.body?.libraryId ?? "").trim();
    const library = wanted ? libraryFor(store.libraries(), wanted) : undefined;
    if (wanted && !library) throw new AppError("Unknown library.", "err.unknownLibrary");
    // Rechecking automatic matches rewrites what the scan once decided, so it names one
    // library and nothing else; "recheck everything" is not an action anybody asked for.
    const recheckScanBindings = req.body?.recheckScanBindings === true;
    if (recheckScanBindings && !library) throw new AppError("Rechecking automatic matches needs one library.", "err.recheckNeedsLibrary");
    await refreshLibraryHealth();
    // A run somebody asked for reads the tree as it is now: the walk behind it is held in
    // memory for half a minute, and "scan again" must not answer from a listing taken before
    // the file it is meant to find was copied in.
    invalidateLibrary();
    // The scan writes metadata for as long as it runs, so the question is asked before it
    // starts rather than at any of the writes behind it.
    assertStillAdmin(store.users(), currentUser(req));
    const state = await libraryScan.start({ force: req.body?.force === true, path: resolved?.key ?? "", libraryId: library?.id, recheckScanBindings });
    // A manual run covers the same ground, so the automatic one starts from here too. A run of
    // one title, a recheck, or another run that was under way already leaves news unseen.
    if (!state.joined && !state.scope && !state.recheck && !state.automatic && state.libraryId === library?.id && !resolved) void libraryAutoScan.remember(library?.id);
    res.json(scanView(state));
  }));
  app.post("/api/library/scan/stop", asyncRoute(async (_req, res) => { await libraryScan.stop(); res.status(204).end(); }));
  app.get(["/api/library/next/:sourceId", "/api/library/previous/:sourceId"], asyncRoute(async (req, res) => {
    const source = mediaResources.get(String(req.params.sourceId), ownerOf(req).sid, "source").stream;
    res.setHeader("cache-control", "private, no-store");
    if (!source.url?.startsWith("file://")) return void res.json(null);
    const relative = source.url.slice(7);
    const viewer = currentUser(req);
    const direction = req.path.startsWith("/api/library/previous/") ? -1 : 1;
    res.json(await adjacentFile(relative, (value) => libraryTarget(value, viewer), direction) ?? null);
  }));

  app.post("/api/library/source", asyncRoute(async (req, res) => {
    const requested = String(req.body.path ?? "").trim();
    const resolved = requested ? await resolveLibraryPath(store.libraries(), requested) : undefined;
    const target = resolved && await libraryTarget(requested, currentUser(req)).catch(() => undefined);
    if (!resolved || !target || !(await stat(target).catch(() => undefined))?.isFile()) throw new ResourceError(404, "RESOURCE_NOT_FOUND");
    const relative = resolved.relative;
    const key = resolved.key;
    // Beside the path that was asked for, where they are read from: a link leads elsewhere.
    const { stem, names } = await offeredSidecars(resolved.absolute);
    const sidecars = names
      .map((name) => ({ url: `file://${path.posix.join(path.posix.dirname(key), name)}`, lang: sidecarLanguageOf(name, stem) }));
    // The media resource and its sidecars are minted here, in one step with the check: the
    // library may have been switched off, or its grant withdrawn, while the tree was read.
    requireAccess(req, { libraryId: parseLibraryPath(key)?.libraryId });
    res.setHeader("cache-control", "private, no-store").json(mediaResources.publicStream({ url: `file://${key}`, subtitles: sidecars, behaviorHints: { filename: path.basename(relative) } }, ownerOf(req)));
  }));

  return { suggestionRows };
}
