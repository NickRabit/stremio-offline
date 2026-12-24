import { ApiError } from "./api";

const refused = (error: unknown) => error instanceof ApiError && (error.status === 401 || error.status === 403);
const waitFor = (missed: number) => Math.min(60_000, 2_000 * 2 ** (missed - 1));

/** What the application reads once after a sign-in. A read that failed is asked again after 2, 4,
 *  8 … at most 60 seconds, until it answers, is refused or the account changes. */
export class StartReads {
  private turn = 0;
  private readonly timers = new Set<number>();

  async run<T>(read: () => Promise<T>, apply: (value: T) => void, onMissed?: (error: unknown) => void): Promise<void> {
    const turn = this.turn;
    try {
      const value = await read();
      if (turn === this.turn) apply(value);
    } catch (error) {
      if (turn !== this.turn) return;
      onMissed?.(error);
      if (!refused(error)) this.again(read, apply);
    }
  }

  /** For a first read that somebody else made and that failed. */
  again<T>(read: () => Promise<T>, apply: (value: T) => void, missed = 1): void {
    const turn = this.turn;
    const timer = window.setTimeout(() => {
      this.timers.delete(timer);
      void read().then(
        (value) => { if (turn === this.turn) apply(value); },
        (error: unknown) => { if (turn === this.turn && !refused(error)) this.again(read, apply, missed + 1); },
      );
    }, waitFor(missed));
    this.timers.add(timer);
  }

  /** Another account, or none: nothing asked before it may arrive any more. */
  reset(): void {
    this.turn += 1;
    for (const timer of this.timers) window.clearTimeout(timer);
    this.timers.clear();
  }
}
