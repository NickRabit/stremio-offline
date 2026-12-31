export interface MetaCacheOptions {
  /** Fresh time of an answer. Today 6 h. */
  ttlMs: number;
  /** Fresh time of a remembered failure. */
  failureTtlMs: number;
  /** Most entries held; the least recently used goes first. */
  limit: number;
  now?: () => number;
}

export interface MetaCache<V> {
  /** `{ hit: true, value }` for a fresh answer or a fresh remembered failure (value null),
   *  `{ hit: false }` otherwise. A read marks the entry as recently used. */
  get(key: string): { hit: true; value: V | null } | { hit: false };
  /** `partial` marks an answer a provider failed to complete; `dropPartial` forgets those. A
   *  partial answer to a lookup that began before the last `dropPartial` (`since`, from
   *  `generation`) is not stored at all: it was read while the internet was still down.
   *  `ttlMs` is how long this answer holds when that is less than the usual time. */
  set(key: string, value: V, partial?: boolean, since?: number, ttlMs?: number): void;
  /** Forgets every partial answer, so the next reader asks again: called once the internet is
   *  back, without asking anything itself. */
  dropPartial(): void;
  /** Bumped by every `dropPartial`; a lookup reads it when it starts. */
  readonly generation: number;
  /** Remember that this key has no answer, for `failureTtlMs` or for `ttlMs` when that is less. */
  fail(key: string, ttlMs?: number): void;
  /** One lookup per key at a time: a caller asking while the key is already being looked up
   *  shares that lookup instead of starting another. A caller with a signal stops waiting (null)
   *  when it aborts; the lookup's own signal aborts only once every caller has left, and a
   *  caller without a signal never leaves. */
  join(key: string, lookup: (signal: AbortSignal) => Promise<V | null>, signal?: AbortSignal): Promise<V | null>;
  clear(): void;
  readonly size: number;
}

interface Flight<V> {
  work: Promise<V | null>;
  controller: AbortController;
  /** Callers with a signal still waiting. */
  waiting: number;
  /** A caller without a signal joined: the lookup runs to the end. */
  held: boolean;
}

interface Entry<V> {
  value: V | null;
  at: number;
  failure: boolean;
  partial?: boolean;
  ttlMs?: number;
}

/** Successful metadata lives for six hours, while a miss is held briefly so repeated Home
 *  requests do not ask the same dead title again; stale entries make room in least-used order. */
export function createMetaCache<V>(options: MetaCacheOptions): MetaCache<V> {
  const entries = new Map<string, Entry<V>>();
  const pending = new Map<string, Flight<V>>();
  const now = options.now ?? Date.now;
  let generation = 0;

  const remember = (key: string, entry: Entry<V>): void => {
    entries.delete(key);
    entries.set(key, entry);
    while (entries.size > options.limit) {
      const oldest = entries.keys().next().value;
      if (oldest === undefined) break;
      entries.delete(oldest);
    }
  };

  return {
    get(key) {
      const entry = entries.get(key);
      if (!entry) return { hit: false };
      const ttl = Math.min(entry.failure ? options.failureTtlMs : options.ttlMs, entry.ttlMs ?? Infinity);
      if (now() - entry.at >= ttl) {
        entries.delete(key);
        return { hit: false };
      }
      remember(key, entry);
      return { hit: true, value: entry.value };
    },
    set(key, value, partial = false, since, ttlMs) {
      if (partial && since !== undefined && since !== generation) return;
      remember(key, { value, at: now(), failure: false, ...(partial ? { partial: true } : {}), ...(ttlMs === undefined ? {} : { ttlMs }) });
    },
    dropPartial() {
      generation += 1;
      for (const [key, entry] of [...entries]) if (entry.partial) entries.delete(key);
    },
    get generation() {
      return generation;
    },
    fail(key, ttlMs) {
      remember(key, { value: null, at: now(), failure: true, ...(ttlMs === undefined ? {} : { ttlMs }) });
    },
    join(key, lookup, signal) {
      if (signal?.aborted) return Promise.resolve(null);
      let flight = pending.get(key);
      if (!flight) {
        const controller = new AbortController();
        const started: Flight<V> = { work: lookup(controller.signal), controller, waiting: 0, held: false };
        started.work = started.work.finally(() => { if (pending.get(key) === started) pending.delete(key); });
        pending.set(key, started);
        flight = started;
      }
      if (!signal) {
        flight.held = true;
        return flight.work;
      }
      const joined = flight;
      joined.waiting += 1;
      return new Promise<V | null>((resolve, reject) => {
        const leave = () => {
          joined.waiting -= 1;
          if (!joined.waiting && !joined.held) {
            // A reader arriving now starts afresh rather than joining a lookup being cancelled.
            if (pending.get(key) === joined) pending.delete(key);
            joined.controller.abort();
          }
          resolve(null);
        };
        signal.addEventListener("abort", leave, { once: true });
        joined.work.then(
          (value) => { signal.removeEventListener("abort", leave); resolve(value); },
          (error: unknown) => { signal.removeEventListener("abort", leave); reject(error); },
        );
      });
    },
    clear() {
      entries.clear();
    },
    get size() {
      return entries.size;
    },
  };
}
