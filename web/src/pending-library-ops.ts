// Jobs this browser queued and has not yet told anybody the end of. A page closed or reloaded
// while files are moving would otherwise never say that the move failed.
const KEY = "library-ops-pending";

export const pendingOps = (): string[] => {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    return Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : [];
  } catch { return []; }
};

const write = (ids: string[]) => {
  try {
    if (ids.length) localStorage.setItem(KEY, JSON.stringify(ids.slice(-20)));
    else localStorage.removeItem(KEY);
  } catch { /* without storage the end is told only while the page stays open */ }
};

export const rememberPendingOp = (id: string) => write([...pendingOps().filter((held) => held !== id), id]);
/** Jobs an open dialog follows and tells the end of itself. */
export const watchedOps = new Set<string>();
export const OPS_LEFT_EVENT = "library-ops-left";
/** The dialog is gone: whoever listens has to tell the end of the jobs it leaves behind. */
export const leaveWatchedOps = (ids: string[]) => {
  if (!ids.length) return;
  for (const id of ids) watchedOps.delete(id);
  window.dispatchEvent(new Event(OPS_LEFT_EVENT));
};
export const forgetPendingOp = (id: string) => { if (pendingOps().includes(id)) write(pendingOps().filter((held) => held !== id)); };
