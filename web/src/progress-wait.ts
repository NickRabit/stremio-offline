const SAVE_WAIT_MS = 4_000;

const KEEP_WAIT_MS = 500;

const saves = new Map<Promise<void>, (() => Promise<void>) | undefined>();
const reservations = new Set<() => void>();

const pause = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

/** `keep` puts the save aside when the server does not take it: once, and also when its answer does not come in time. */
export function trackProgressSave(save: Promise<unknown>, keep?: () => Promise<unknown>, lost: (error: unknown) => boolean = () => true): void {
  let kept: Promise<void> | undefined;
  const aside = keep && (() => kept ??= Promise.race([keep().then(() => undefined, () => undefined), pause(KEEP_WAIT_MS)]));
  const settled = save.then(() => undefined, (error: unknown) => aside && lost(error) ? aside() : undefined);
  saves.set(settled, aside);
  void settled.then(() => { saves.delete(settled); });
}

export function reserveProgressSave(): () => void {
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => { finish = resolve; });
  saves.set(pending, undefined);
  const handOver = () => {
    if (!reservations.delete(handOver)) return;
    saves.delete(pending);
    finish();
  };
  reservations.add(handOver);
  return handOver;
}

export async function waitForProgressSaves(limit = SAVE_WAIT_MS): Promise<void> {
  const deadline = Date.now() + limit;
  for (;;) {
    const waiting = [...saves.keys()];
    if (!waiting.length) return;
    const remaining = Math.max(0, deadline - Date.now());
    if (!remaining) {
      await Promise.all([...saves.values()].map((aside) => aside?.()));
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.all(waiting),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, remaining); }),
    ]);
    if (timer !== undefined) clearTimeout(timer);
    if (!saves.size) return;
  }
}

export function resetProgressWaitsForTests(): void {
  saves.clear();
  for (const finish of reservations) finish();
  reservations.clear();
}
