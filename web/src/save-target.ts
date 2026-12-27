import { t } from "./i18n";
import type { AddonDownloadSettings, DownloadTargetSettings, LibraryView } from "./types";

export type SaveKind = "movie" | "series";
export interface SaveTarget { libraryId: string; subfolder: string; layout: "structured" | "flat" }

const rememberedKey = (kind: SaveKind) => `stremio-offline-save-target-${kind}`;

const usable = (library: LibraryView) => library.enabled && !library.readOnly && !library.unreachable;
const takes = (library: LibraryView, kind: SaveKind) => library.type === kind || library.type === "mixed";

/** Libraries a title of this kind may be saved into: enabled, writable, reachable, type fits,
 *  and the account may queue a download there at all. */
export function offeredLibraries(libraries: LibraryView[], kind: SaveKind): LibraryView[] {
  return libraries.filter((library) => usable(library) && library.writable && takes(library, kind));
}

export function readRememberedTarget(kind: SaveKind, libraries: LibraryView[]): SaveTarget | null {
  try {
    const raw = window.localStorage.getItem(rememberedKey(kind));
    if (raw === null) return null;
    const value: unknown = JSON.parse(raw);
    if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
    const { libraryId, subfolder, layout } = value as Record<string, unknown>;
    if (typeof libraryId !== "string" || !libraryId || typeof subfolder !== "string"
      || (layout !== "structured" && layout !== "flat")) return null;
    if (!offeredLibraries(libraries, kind).some((library) => library.id === libraryId)) return null;
    return { libraryId, subfolder, layout };
  } catch {
    return null;
  }
}

export function rememberTarget(kind: SaveKind, target: SaveTarget | null): void {
  try {
    if (target === null) window.localStorage.removeItem(rememberedKey(kind));
    else window.localStorage.setItem(rememberedKey(kind), JSON.stringify(target));
  } catch {
    // Storage is only a convenience.
  }
}

/** The rule a native media-server copy is preselected to: the whole destination the server
 *  projected for that exact source, library, subfolder and layout included. Nothing is invented
 *  when there is no projection -- not even the remote library's own configured handle, which may
 *  be hidden or unavailable -- so the choice falls back to the kind's own default and the server
 *  re-resolves the target it admits. An older server that projects only the library handle still
 *  preselects it. */
export function sourceTargetRule(stream: { downloadTarget?: DownloadTargetSettings; downloadLibraryId?: string } | null | undefined): AddonDownloadSettings | undefined {
  const target = stream?.downloadTarget;
  if (target) { const entry = (): DownloadTargetSettings => ({ ...target }); return { movie: entry(), series: entry() }; }
  const libraryId = stream?.downloadLibraryId;
  if (!libraryId) return undefined;
  const entry = (): DownloadTargetSettings => ({ subfolder: "", layout: "structured", libraryId });
  return { movie: entry(), series: entry() };
}

/** Where the addon rule puts it; libraryId falls back to the library flagged defaultMovie/defaultSeries,
 *  as long as a download can land there -- the queue passes over a read-only, switched-off or
 *  absent one, and so does the preview. */
export function ruleTarget(settings: AddonDownloadSettings | undefined, kind: SaveKind, libraries: LibraryView[]): Partial<SaveTarget> & { subfolder: string; layout: "structured" | "flat" } {
  const rule = settings?.[kind];
  const libraryId = rule?.libraryId
    ?? libraries.find((library) => usable(library) && (kind === "movie" ? library.defaultMovie : library.defaultSeries))?.id;
  return { ...(libraryId ? { libraryId } : {}), subfolder: rule?.subfolder ?? "", layout: rule?.layout ?? "structured" };
}

/** The name the server gives a title's folder, tidied the way it tidies it, for comparing. */
const folderName = (value: string) => value.normalize("NFC").replace(/[\u0000-\u001f/:*?"<>|\\]/g, " ")
  .split(/\s+/).filter(Boolean).join(" ").replace(/^\.+|\.+$/g, "").trim().toLowerCase();

/** Folder chain the title lands in, for display: library name, subfolder segments, then
 *  for structured layout the title folder (movie) or show folder + season folder (series).
 *  A subfolder that already is the title's folder, or its season, is not repeated, as the
 *  server does not repeat it either. */
export function targetPreview(target: Partial<SaveTarget> & { subfolder: string; layout: "structured" | "flat" }, libraries: LibraryView[], title: string, kind: SaveKind, season?: number): string[] {
  const library = target.libraryId ? libraries.find((item) => item.id === target.libraryId) : undefined;
  const segments = [library?.name ?? t("saveTarget.defaultLibrary"), ...target.subfolder.split("/").filter(Boolean)];
  if (target.layout === "structured") {
    const chain = [title, ...(kind === "series" && season != null ? [`${String(season).padStart(2, "0")} serie`] : [])];
    const picked = segments.slice(1);
    let covered = Math.min(chain.length, picked.length);
    while (covered > 0 && !picked.slice(picked.length - covered).every((segment, index) => folderName(segment) === folderName(chain[index]))) covered -= 1;
    segments.push(...chain.slice(covered));
  }
  return segments;
}
