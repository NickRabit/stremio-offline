import { DEVICE_ROOT, devicePath, inDevice, serverPath, withoutServer } from "./device-library";
import { pocketTitles } from "./pocket";

/** The device's own library begins with its films and shows, whatever folders they had on the server.
 *  Only what no catalogue knows keeps its folders. */
const deviceParent = (path: string) => {
  if (path === DEVICE_ROOT) return "";
  const own = serverPath(path);
  const parent = own.slice(0, Math.max(0, own.lastIndexOf("/")));
  const kept = pocketTitles()?.some(({ folder }) => folder && (parent === folder || parent.startsWith(`${folder}/`)));
  return withoutServer() ? kept ? parent : "" : devicePath(kept ? parent : "");
};

export const parentFolder = (path: string): string => inDevice(path) || withoutServer() ? deviceParent(path)
  : path.lastIndexOf("/") > 0 ? path.slice(0, path.lastIndexOf("/")) : "";

/** The folders a listing lies in, from the library itself down to it. */
export const foldersTo = (path: string): string[] => path ? [...foldersTo(parentFolder(path)), path] : [];

/** How many folders lie between a listing and the library's first page. */
export const folderLevels = (path: string, fromFavorites: boolean) =>
  path.startsWith(":") ? 1 : path ? foldersTo(path).length + (fromFavorites ? 1 : 0) : 0;

/** How many folders below `start` a listing lies: 0 in `start` and in every folder above it,
 *  undefined in one that is neither. */
export const foldersBelow = (path: string, start: string): number | undefined => {
  if (path.startsWith(":")) return undefined;
  if (path === start || !path || start.startsWith(`${path}/`)) return 0;
  if (start && !path.startsWith(`${start}/`)) return undefined;
  return foldersTo(path).length - foldersTo(start).length;
};
