export class ProfileAttempts {
  private failures = new Map<string, { count: number; until: number }>();
  private now: () => number;

  constructor(
    now: () => number = () => Date.now(),
    private freeAttempts = 5,
    private baseDelayMs = 30_000,
    private maxDelayMs = 15 * 60_000,
    private lockAfter = 10,
    private maxKeys = 5000,
  ) {
    this.now = now;
  }

  private prune() {
    while (this.failures.size > this.maxKeys) this.failures.delete(this.failures.keys().next().value!);
  }

  retryAfterMs(userId: string): number {
    this.prune();
    return Math.max(0, (this.failures.get(userId)?.until ?? 0) - this.now());
  }

  pinLocked(userId: string): boolean {
    this.prune();
    return (this.failures.get(userId)?.count ?? 0) >= this.lockAfter;
  }

  /** Answers the end of the wait this failure set, so a reservation can tell later whether
   *  another failure has moved it since. */
  fail(userId: string): number {
    this.prune();
    const entry = this.failures.get(userId) ?? { count: 0, until: 0 };
    entry.count += 1;
    const over = entry.count - this.freeAttempts;
    entry.until = over > 0
      ? this.now() + Math.min(this.maxDelayMs, this.baseDelayMs * 2 ** (over - 1))
      : 0;
    this.failures.set(userId, entry);
    this.prune();
    return entry.until;
  }

  /** Where the count stood before an attempt is reserved, for `release`. */
  mark(userId: string): { until: number; reservedUntil?: number } {
    return { until: this.failures.get(userId)?.until ?? 0 };
  }

  /** Gives back one attempt counted before a secret was checked, when it turned out right but
   *  the switch still needs another step: the count and the end of the wait go back to where
   *  they stood before it, and earlier real failures stay counted. */
  release(userId: string, before: { until: number; reservedUntil?: number }) {
    const entry = this.failures.get(userId);
    if (!entry) return;
    entry.count -= 1;
    if (entry.count <= 0) { this.failures.delete(userId); return; }
    // A real failure that landed after this reservation set its own wait; that one stands.
    if (before.reservedUntil === undefined || entry.until === before.reservedUntil) entry.until = before.until;
  }

  succeed(userId: string) {
    this.failures.delete(userId);
  }
}

export const profileAttempts = new ProfileAttempts();
