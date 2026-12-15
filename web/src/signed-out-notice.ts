const KEY = "signed-in";

/** Set while this browser holds a session, so a sign-in that later disappears without this
 *  browser asking -- signed out from another device, or run out -- can be told apart from a
 *  first visit. A deliberate sign-out clears it first. */
export function markSignedIn(): void {
  try { localStorage.setItem(KEY, "1"); } catch { /* private mode keeps the plain sign-in screen */ }
}

export function markSignedOut(): void {
  try { localStorage.removeItem(KEY); } catch { /* nothing to clear */ }
}

/** Whether the session was lost rather than ended here; asks only once. */
export function takeLostSession(): boolean {
  try {
    const lost = localStorage.getItem(KEY) === "1";
    localStorage.removeItem(KEY);
    return lost;
  } catch {
    return false;
  }
}
