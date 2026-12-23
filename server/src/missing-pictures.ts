/** Addresses whose host said the picture is not there. Without this a title with a dead poster
 *  would ask for it again on every single browse; a failure that may pass is not remembered. */
export class MissingPictures {
  private readonly refused = new Map<string, number>();

  constructor(private readonly holdMs: number, private readonly now: () => number = Date.now) {}

  has(url: string): boolean {
    const at = this.refused.get(url);
    return at !== undefined && this.now() - at < this.holdMs;
  }

  note(url: string, status: number): void {
    if (![403, 404, 410].includes(status)) return;
    this.refused.set(url, this.now());
    for (const [seen, at] of this.refused) if (this.now() - at >= this.holdMs) this.refused.delete(seen);
  }
}
