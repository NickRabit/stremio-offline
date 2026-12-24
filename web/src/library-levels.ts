export const parentFolder = (path: string) => path.lastIndexOf("/") > 0 ? path.slice(0, path.lastIndexOf("/")) : "";

/** How many folders lie between a listing and the library's first page. */
export const folderLevels = (path: string, fromFavorites: boolean) =>
  path.startsWith(":") ? 1 : path ? path.split("/").length + (fromFavorites ? 1 : 0) : 0;

/** How many folders below `start` a listing lies: 0 in `start` and in every folder above it,
 *  undefined in one that is neither. */
export const foldersBelow = (path: string, start: string): number | undefined => {
  if (path.startsWith(":")) return undefined;
  if (path === start || !path || start.startsWith(`${path}/`)) return 0;
  if (start && !path.startsWith(`${start}/`)) return undefined;
  return path.split("/").length - (start ? start.split("/").length : 0);
};
