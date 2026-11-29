interface AttemptRecord { count: number; until: number }

export interface AttemptReservation { userId: string; entry: AttemptRecord; before: number; after: number }

export class ProfileAttempts {
  private failures = new Map<string, AttemptRecord>();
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

  fail(userId: string) {
    this.reserve(userId);
  }

  /** Counts an attempt before its secret is checked, so concurrent requests all wait. The
   *  reservation names the very record it counted in, for `release`. */
  reserve(userId: string): AttemptReservation {
    this.prune();
    const existing = this.failures.get(userId);
    const before = existing?.until ?? 0;
    const entry = existing ?? { count: 0, until: 0 };
    entry.count += 1;
    const over = entry.count - this.freeAttempts;
    entry.until = over > 0
      ? this.now() + Math.min(this.maxDelayMs, this.baseDelayMs * 2 ** (over - 1))
      : 0;
    this.failures.set(userId, entry);
    this.prune();
    return { userId, entry, before, after: entry.until };
  }

  /** Gives back an attempt whose secret turned out right while the switch still needs another
   *  step. Only into the record it was counted in: one that a success cleared and a later
   *  failure started afresh is somebody else's count. A wait a later real failure set stands. */
  release(reservation: AttemptReservation) {
    const entry = this.failures.get(reservation.userId);
    if (!entry || entry !== reservation.entry) return;
    entry.count -= 1;
    if (entry.count <= 0) { this.failures.delete(reservation.userId); return; }
    if (entry.until === reservation.after) entry.until = reservation.before;
  }

  succeed(userId: string) {
    this.failures.delete(userId);
  }
}

export const profileAttempts = new ProfileAttempts();
