import { DEVICE_ROOT, inDevice } from "./device-library";
import type { LibraryRight, LibraryView } from "./types";

/** The films in this device as a library of their own, which nobody changes from here. */
const DEVICE: LibraryView = {
  id: DEVICE_ROOT, name: "", type: "mixed", enabled: true, order: 0, addedAt: "", writeArtwork: false, autoScanMetadata: false,
  unreachable: false, readOnly: true, writable: false, defaultMovie: false, defaultSeries: false, titles: 0, files: 0, bytes: 0,
};

/** The library a wire path lies in. Paths name it once the server has more than one library,
 *  whatever number of them this account sees; a bare path belongs to the only one there is. */
export const libraryOfPath = (libraries: readonly LibraryView[], path: string): LibraryView | undefined =>
  inDevice(path) ? DEVICE : libraries.find((library) => path === library.id || path.startsWith(`${library.id}/`))
  ?? (libraries.length === 1 ? libraries[0] : undefined);

/** What the signed-in account may change, for showing or hiding an action. The server asks
 *  again; an administrator's right does not wait for the list of libraries. */
export function libraryRightsOf(libraries: readonly LibraryView[], admin: boolean) {
  const inLibrary = (right: LibraryRight, library: LibraryView | undefined) => library !== DEVICE && (admin || library?.rights?.[right] === true);
  return {
    inLibrary,
    at: (right: LibraryRight, path: string) => inLibrary(right, libraryOfPath(libraries, path)),
    /** For a selection: only what is allowed in every library it reaches into. */
    atAll: (right: LibraryRight, paths: Iterable<string>) => [...paths].every((path) => inLibrary(right, libraryOfPath(libraries, path))),
    anywhere: (right: LibraryRight) => admin || libraries.some((library) => library.rights?.[right] === true),
  };
}
