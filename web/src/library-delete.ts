import { t } from "./i18n";
import { parentFolder } from "./library-levels";
import type { BrowseFile, LibraryView } from "./types";

/** One thing a library detail can delete: a file, or the whole folder of a film or a show. */
export interface LibraryDeleteTarget {
  path: string;
  folder: boolean;
  /** The file or the folder as it is called on the disk. */
  name: string;
  label: string;
  /** How many episodes of an open show go with it. */
  episodes?: number;
}

const nameOf = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/** Whether a path went with what was deleted. */
export const goneWith = (path: string, deleted: readonly string[]) =>
  deleted.some((item) => path === item || path.startsWith(`${item}/`));

/** What an open title offers to delete: the version on the screen first, since that is the one the
 *  viewer sees, then the file the detail was opened on, and the folder that is the whole title. */
export function libraryDeleteTargets({ files, folder, may, libraries }: {
  files: ReadonlyArray<string | undefined>;
  folder?: { path: string; title: string; videos: number; episodes?: number };
  may: (path: string) => boolean;
  libraries: readonly LibraryView[];
}): LibraryDeleteTarget[] {
  // A film's folder with one video is that video: two questions about the same thing would only confuse.
  const single = folder !== undefined && folder.episodes === undefined && folder.videos <= 1;
  const paths = [...new Set(files.filter((path): path is string => path !== undefined))]
    .filter((path) => may(path) && !(single && path.startsWith(`${folder.path}/`)));
  const names = paths.map(nameOf);
  /** Two versions may share a name; the place they lie in then tells them apart. */
  const placed = (path: string) => {
    const library = libraries.find((entry) => path.startsWith(`${entry.id}/`));
    return library ? `${library.name}/${path.slice(library.id.length + 1)}` : path;
  };
  return [
    ...paths.map((path, index) => ({
      path, folder: false, name: names[index]!,
      label: t("library.identifyScopeFile", { name: names.indexOf(names[index]!) === names.lastIndexOf(names[index]!) ? names[index]! : placed(path) }),
    })),
    ...(folder && may(folder.path) ? [{
      path: folder.path, folder: true, name: nameOf(folder.path),
      label: t("library.identifyScopeUnit", { name: folder.title }),
      ...(folder.episodes === undefined ? {} : { episodes: folder.episodes }),
    }] : []),
  ];
}

export const deleteQuestion = (target: Pick<LibraryDeleteTarget, "folder" | "name">) =>
  `${t(target.folder ? "library.deleteFolderConfirm" : "library.deleteFileConfirm", { name: target.name })} ${t("library.deleteShared")}`;

/** The nearest folder that still holds a video. A folder emptied by the delete goes with it, but
 *  a library stays even when nothing is left in it. */
export async function folderLeft(folder: string, deleted: readonly string[], { empty, library }: {
  empty: (path: string) => Promise<boolean>;
  library: (path: string) => boolean;
}): Promise<string> {
  let at = folder;
  while (at && goneWith(at, deleted)) at = parentFolder(at);
  while (at && !library(at) && deleted.some((item) => item.startsWith(`${at}/`)) && await empty(at)) at = parentFolder(at);
  return at;
}

/** The episode a show opens once the one on the screen is gone: the next in its season, then the
 *  one before it, then whatever lies nearest in the show. */
export function episodeInstead(episodes: readonly BrowseFile[], shown: BrowseFile, deleted: readonly string[]): BrowseFile | undefined {
  const index = episodes.findIndex((file) => file.path === shown.path);
  const left = (files: readonly BrowseFile[]) => files.filter((file) => !goneWith(file.path, deleted));
  const after = left(episodes.slice(index + 1));
  const before = left(episodes.slice(0, Math.max(0, index))).reverse();
  const inSeason = (file: BrowseFile) => file.season === shown.season;
  return after.find(inSeason) ?? before.find(inSeason) ?? after[0] ?? before[0];
}
