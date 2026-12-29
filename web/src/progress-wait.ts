const SAVE_WAIT_MS = 4_000;

let lastSave: Promise<void> = Promise.resolve();

export function trackProgressSave(save: Promise<unknown>): void {
  lastSave = save.then(() => undefined, () => undefined);
}

export async function waitForProgressSaves(limit = SAVE_WAIT_MS): Promise<void> {
  const deadline = Date.now() + limit;
  for (;;) {
    const waiting = lastSave;
    const remaining = Math.max(0, deadline - Date.now());
    if (!remaining) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      waiting,
      new Promise<void>((resolve) => { timer = setTimeout(resolve, remaining); }),
    ]);
    if (timer !== undefined) clearTimeout(timer);
    if (lastSave === waiting) return;
  }
}

export function resetProgressWaitsForTests(): void {
  lastSave = Promise.resolve();
}
