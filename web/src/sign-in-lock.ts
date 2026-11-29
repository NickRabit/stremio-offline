const NAME = "stremio-offline-sign-in";

/** Runs a request that can set this browser's session cookie while no other tab runs one.
 *  A cookie lands when its answer arrives, not when it was asked for: without the lock a phone
 *  approval answered late could overwrite a password sign-in another tab finished meanwhile.
 *  Serialised, the later sign-in always lands last. Browsers without Web Locks run it as is. */
export function withSignInLock<T>(task: () => Promise<T>): Promise<T> {
  const locks = typeof navigator === "undefined" ? undefined : (navigator as Navigator & { locks?: LockManager }).locks;
  if (!locks?.request) return task();
  return locks.request(NAME, () => task()) as Promise<T>;
}
