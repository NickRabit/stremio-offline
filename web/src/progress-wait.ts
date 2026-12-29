const SAVE_WAIT_MS = 4_000;

const saves = new Set<Promise<void>>();
const reservations = new Set<() => void>();

export function trackProgressSave(save: Promise<unknown>): void {
  const settled = save.then(() => undefined, () => undefined);
  saves.add(settled);
  void settled.then(() => { saves.delete(settled); });
}

export function reserveProgressSave(): () => void {
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => { finish = resolve; });
  saves.add(pending);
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
    const waiting = [...saves];
    if (!waiting.length) return;
    const remaining = Math.max(0, deadline - Date.now());
    if (!remaining) return;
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
