import { MediaServerError } from "./media-server-types.js";
import type { ProviderItem } from "./media-server-provider.js";

/** What deleting one item takes with it, read from the server right now. The paths are the
 *  server's own; they are compared here and never reach a client or a log line. */
export interface ProviderDeletion {
  item: ProviderItem;
  /** The real episodes of a season or a series. */
  episodeIds: string[];
  /** Rows of their own on the server that go with the item, such as the other versions of a film. */
  alsoIds?: string[];
  /** Every file version that goes, those this app cannot play included. */
  versions: number;
  /** The folder that goes whole. Absent when only the files of the item go. */
  folder?: string;
  files: string[];
  /** Whatever else has to be the same when the delete is confirmed. */
  stamp: string[];
}

export type DeletionRight = "all" | "some" | "none";

export const deletionNotAllowed = () => new MediaServerError("delete-not-allowed", "The media server does not let the connected account delete this item.");
export const deletionUnclear = () => new MediaServerError("delete-unclear", "It cannot be told what the media server would delete.");
export const deletionShared = () => new MediaServerError("delete-shared-folder", "Other titles are in the file or folder the media server would delete.");

const lastSeparator = (value: string): number => Math.max(value.lastIndexOf("/"), value.lastIndexOf("\\"));
const trimmed = (value: string): string => value.length > 1 ? value.replace(/[/\\]+$/, "") : value;

/** The last part of a path of the server, whichever system it runs on. */
export const remoteName = (value: string): string => {
  const path = trimmed(value);
  return path.slice(lastSeparator(path) + 1);
};
export const remoteFolder = (value: string): string => {
  const path = trimmed(value);
  const at = lastSeparator(path);
  return at > 0 ? path.slice(0, at) : path.slice(0, at + 1);
};
export const samePlace = (left: string, right: string): boolean => trimmed(left) === trimmed(right);
export const insidePlace = (path: string, folder: string): boolean => {
  const root = trimmed(folder);
  return path.length > root.length && path.startsWith(root) && (/[/\\]$/.test(root) || /[/\\]/.test(path[root.length]!));
};
const folded = (value: string): string => value.replace(/[/\\]+/g, "/").toLowerCase();
/** Whether deleting `path` reaches anything of a library kept in `location`, or the reverse. A
 *  library's folder may be typed in another letter case or with other separators than the paths
 *  in it, so both are ignored: a false match only refuses. */
export const placesMeet = (path: string, location: string): boolean => {
  const [left, right] = [folded(path), folded(location)];
  return samePlace(left, right) || insidePlace(left, right) || insidePlace(right, left);
};
