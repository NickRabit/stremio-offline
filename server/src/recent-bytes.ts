/** Downloads two requests make right after each other, held for a minute so that the source is
 *  asked once. A failure is not held. */
export class RecentBytes {
  private readonly held = new Map<string, { bytes: Promise<Buffer>; expiry?: NodeJS.Timeout }>();
  constructor(private readonly keepMs = 60_000, private readonly limit = 16) {}

  get(key: string, load: () => Promise<Buffer>): Promise<Buffer> {
    const known = this.held.get(key);
    if (known) return known.bytes;
    const entry: { bytes: Promise<Buffer>; expiry?: NodeJS.Timeout } = { bytes: load() };
    this.held.set(key, entry);
    entry.bytes.then(() => {
      if (this.held.get(key) !== entry) return;
      entry.expiry = setTimeout(() => this.held.delete(key), this.keepMs).unref();
    }, () => { if (this.held.get(key) === entry) this.held.delete(key); });
    if (this.held.size > this.limit) this.drop(this.held.keys().next().value!);
    return entry.bytes;
  }

  /** The timer would hold on to the bytes for the rest of the minute. */
  private drop(key: string) {
    clearTimeout(this.held.get(key)?.expiry);
    this.held.delete(key);
  }
}
