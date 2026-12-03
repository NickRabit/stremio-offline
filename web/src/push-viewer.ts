/** Who this browser shows notifications for, shared with the service worker (`public/sw.js`).
 *  A notification with a title may only appear while the worker can prove that the account it
 *  was fetched for is still the one signed in here, so every change of viewer runs under one
 *  origin-wide lock, bumps a generation and closes what is on screen before the cookie moves.
 *  Names and the record shape must stay in step with `public/sw.js`. */

export const PUSH_DB = "stremio-offline-push";
export const PUSH_STORE = "state";
export const PUSH_KEY = "viewer";
export const VIEWER_LOCK = "stremio-offline-viewer";

export interface ViewerTexts { signIn: string; something: string }

export interface ViewerState {
  viewer: string | null;
  role: "admin" | "user" | null;
  child: boolean;
  generation: number;
  switching: boolean;
  texts?: ViewerTexts;
}

export interface ViewerIdentity { id: string; role: "admin" | "user"; child?: boolean }

const EMPTY: ViewerState = { viewer: null, role: null, child: false, generation: 0, switching: false };

const hasIndexedDb = () => typeof indexedDB !== "undefined";

const openDb = (): Promise<IDBDatabase> => new Promise((resolve, reject) => {
  const request = indexedDB.open(PUSH_DB, 1);
  request.onupgradeneeded = () => { request.result.createObjectStore(PUSH_STORE); };
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});

async function readState(): Promise<ViewerState> {
  if (!hasIndexedDb()) return { ...EMPTY };
  const db = await openDb();
  try {
    return await new Promise<ViewerState>((resolve, reject) => {
      const request = db.transaction(PUSH_STORE, "readonly").objectStore(PUSH_STORE).get(PUSH_KEY);
      request.onsuccess = () => resolve({ ...EMPTY, ...(request.result as Partial<ViewerState> | undefined) });
      request.onerror = () => reject(request.error);
    });
  } finally {
    db.close();
  }
}

async function writeState(state: ViewerState): Promise<void> {
  if (!hasIndexedDb()) return;
  const db = await openDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction(PUSH_STORE, "readwrite");
      transaction.objectStore(PUSH_STORE).put(state, PUSH_KEY);
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  } finally {
    db.close();
  }
}

/** Runs `task` while no tab and no worker changes or reads the viewer. Without Web Locks the
 *  worker never shows a title, so running unlocked here cannot leak one. */
function withViewerLock<T>(task: () => Promise<T>): Promise<T> {
  const locks = typeof navigator === "undefined" ? undefined : (navigator as Navigator & { locks?: LockManager }).locks;
  if (!locks?.request) return task();
  return locks.request(VIEWER_LOCK, { mode: "exclusive" }, () => task()) as Promise<T>;
}

/** Closes every notification this origin has on screen. */
export async function closeNotifications(): Promise<void> {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;
  try {
    const registration = await navigator.serviceWorker.getRegistration();
    const shown = await registration?.getNotifications() ?? [];
    for (const notification of shown) notification.close();
  } catch {
    // Nothing on screen can be reached without a registration.
  }
}

const sameViewer = (state: ViewerState, me: ViewerIdentity | null) =>
  state.viewer === (me?.id ?? null)
  && state.role === (me?.role ?? null)
  && state.child === Boolean(me?.child);

const sameTexts = (a: ViewerTexts | undefined, b: ViewerTexts | undefined) =>
  a?.signIn === b?.signIn && a?.something === b?.something;

/** Wraps anything that can move the session cookie to another account or drop it: a profile
 *  switch, a sign-out, a sign-in. Notifications are closed before `change` runs and again once
 *  `confirm` (the session's `/api/auth/me`) has named the new viewer. A `change` that throws
 *  still ends with the viewer confirmed, so a refused PIN leaves the old viewer in place. */
export async function changeViewer<T>(
  change: () => Promise<T>,
  confirm: () => Promise<ViewerIdentity | null>,
): Promise<T> {
  return withViewerLock(async () => {
    const before = await readState().catch(() => ({ ...EMPTY }));
    await writeState({ ...before, generation: before.generation + 1, switching: true }).catch(() => undefined);
    await closeNotifications();
    try {
      return await change();
    } finally {
      const me = await confirm().catch(() => null);
      await closeNotifications();
      await writeState({
        ...before,
        viewer: me?.id ?? null,
        role: me?.role ?? null,
        child: Boolean(me?.child),
        generation: before.generation + 2,
        switching: false,
      }).catch(() => undefined);
    }
  });
}

/** Called with every answer of `/api/auth/me`: a viewer that differs from the stored one (another
 *  tab switched, an administrator demoted or disabled this account, an interrupted switch) closes
 *  what is on screen before it is recorded. Writes nothing when nothing changed. */
export async function reconcileViewer(me: ViewerIdentity | null, texts?: ViewerTexts): Promise<void> {
  if (!hasIndexedDb()) return;
  await withViewerLock(async () => {
    const state = await readState();
    const viewerChanged = state.switching || !sameViewer(state, me);
    if (!viewerChanged && (texts === undefined || sameTexts(state.texts, texts))) return;
    if (viewerChanged) await closeNotifications();
    await writeState({
      ...state,
      viewer: me?.id ?? null,
      role: me?.role ?? null,
      child: Boolean(me?.child),
      generation: viewerChanged ? state.generation + 1 : state.generation,
      switching: false,
      ...(texts ? { texts } : {}),
    });
  }).catch(() => undefined);
}
