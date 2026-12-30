import type { Settings, SettingsPatch } from "./types";

/** Keys a patch clears by sending `null`; the settings hold them as absent. */
export const CLEARABLE_SETTINGS = ["homeLayout", "subtitleStyle", "subtitleStyleHdr", "downloadSourceProfile", "followSourceProfile", "streamSortAway", "downloadWindow", "remoteQuality", "remoteQualityDefault"] as const;

/** `current` with `update` laid over it, minus every key the patch cleared. A plain spread
 *  would keep the old value, because the server answers a cleared key by leaving it out. */
export function mergeSettings(current: Settings, update: Partial<Settings>, patch: SettingsPatch): Settings {
  const next = { ...current, ...update };
  for (const key of CLEARABLE_SETTINGS) if (patch[key] === null) delete next[key];
  return next;
}

/** Optional keys one account's settings carry only when that account set them. */
const ACCOUNT_OPTIONAL = ["subtitleAutoSync", "askUnderstood", "styledSubtitles", "subtitleStyle", "subtitleStyleHdr", "remoteQuality", "streamSortAway"] as const;

/** A full settings answer laid over `current`: an optional key the answer leaves out is the
 *  signed-in account's default, never a value kept from whoever was signed in before. */
/** Optional instance keys the server stores as their absence once cleared: an answer without
 *  one means it is gone, perhaps cleared elsewhere, never that the old value still holds. */
const INSTANCE_OPTIONAL = ["homeNetworks", "remoteQualityDefault", "protectedPlayback"] as const;

export function loadedSettings(current: Settings, next: Partial<Settings>): Settings {
  const merged = { ...current, ...next };
  for (const key of [...ACCOUNT_OPTIONAL, ...INSTANCE_OPTIONAL]) if (!(key in next)) delete merged[key];
  return merged;
}

/** The settings with no account's optional keys, for a sign-in whose answer has not arrived
 *  or will not (a child account cannot read the settings). */
export function withoutAccountSettings(current: Settings): Settings {
  const next = { ...current };
  for (const key of ACCOUNT_OPTIONAL) delete next[key];
  return next;
}

/** Keys whose absence in an answer means that the server holds none. */
const LEFT_OUT: ReadonlySet<string> = new Set([...CLEARABLE_SETTINGS, ...ACCOUNT_OPTIONAL]);

type SaveState = "pending" | "saved" | "failed";
interface KeyTrack { /** What the server holds as far as we know, and from which save's answer. */ confirmed: unknown; confirmedSeq: number; saves: Map<number, SaveState> }

/** Keeps the settings in step with the server while several saves are in flight.
 *
 *  Each save gets a sequence number, and every answer is read as the server's state at that
 *  point. An answer (or a failure) only decides a key no later save of that key still counts
 *  for: a later save that is pending or went through wins, a later save that failed does not.
 *  A failure falls back to the newest value the server confirmed, never to whatever the screen
 *  showed when the save began, which may itself have been an unconfirmed edit.
 *
 *  `reset()` starts over for a new sign-in: answers to saves begun before it belong to the
 *  account that sent them and change nothing on screen.
 *
 *  `begin`, `saved` and `failed` only record and read, so they are safe inside React state
 *  updaters that may run twice; settled keys are dropped in `next()`. */
export class SettingsSaves {
  private tail = Promise.resolve();
  private seq = 0;
  private since = 1;
  private keys = new Map<keyof Settings, KeyTrack>();

  /** The number for a new save. */
  next(): number {
    const pending = [...this.keys.values()].some((track) => [...track.saves.values()].includes("pending"));
    if (!pending) this.keys.clear();
    return ++this.seq;
  }

  /** Send settings requests in edit order. A new account starts its own queue. */
  request<T>(seq: number, send: () => Promise<T>): Promise<T | undefined> {
    const result = this.tail.then(async () => {
      if (!this.counts(seq)) return;
      try {
        const value = await send();
        if (this.counts(seq)) return value;
      } catch (error) {
        if (this.counts(seq)) throw error;
      }
    });
    this.tail = result.then(() => undefined, () => undefined);
    return result;
  }

  /** Whether an answer to save `seq` still belongs to the account on screen. */
  counts(seq: number): boolean {
    return seq >= this.since;
  }

  /** Forget every save in flight: they were sent for the account signed in before. */
  reset(): void {
    this.keys.clear();
    this.since = this.seq + 1;
    this.tail = Promise.resolve();
  }

  /** The optimistic state for save `seq` of `patch` over `current`. */
  begin(seq: number, current: Settings, patch: SettingsPatch, optimistic: Partial<Settings>): Settings {
    if (seq < this.since) return current;
    for (const key of Object.keys(optimistic).concat(CLEARABLE_SETTINGS.filter((k) => patch[k] === null)) as (keyof Settings)[]) {
      let track = this.keys.get(key);
      if (!track) { track = { confirmed: current[key], confirmedSeq: 0, saves: new Map() }; this.keys.set(key, track); }
      if (!track.saves.has(seq)) track.saves.set(seq, "pending");
    }
    return mergeSettings(current, optimistic, patch);
  }

  /** Save `seq` went through and the server answered `answer`. */
  saved(seq: number, current: Settings, answer: Partial<Settings>, patch: SettingsPatch): Settings {
    if (seq < this.since) return current;
    const next = loadedSettings(current, answer);
    for (const key of CLEARABLE_SETTINGS) if (patch[key] === null) delete next[key];
    // An emptied range list is stored as no key, so the answer leaves it out.
    if (patch.homeNetworks !== undefined && !("homeNetworks" in answer)) delete next.homeNetworks;
    for (const [key, track] of this.keys) {
      if (track.saves.has(seq)) track.saves.set(seq, "saved");
      const value = key in answer ? answer[key] : LEFT_OUT.has(key) ? undefined : current[key];
      if (seq >= track.confirmedSeq) { track.confirmed = value; track.confirmedSeq = seq; }
      if (this.superseded(track, seq)) restore(next, key, current[key]);
      else restore(next, key, value);
    }
    return next;
  }

  /** Save `seq` was refused or never arrived. */
  failed(seq: number, current: Settings): Settings {
    if (seq < this.since) return current;
    const next = { ...current };
    for (const [key, track] of this.keys) {
      if (!track.saves.has(seq)) continue;
      track.saves.set(seq, "failed");
      if (!this.superseded(track, seq)) restore(next, key, track.confirmed);
    }
    return next;
  }

  /** Whether a later save of this key still counts. */
  private superseded(track: KeyTrack, seq: number): boolean {
    for (const [other, state] of track.saves) if (other > seq && state !== "failed") return true;
    return false;
  }
}

function restore(settings: Settings, key: keyof Settings, value: unknown): void {
  if (value === undefined) delete settings[key];
  else (settings as unknown as Record<string, unknown>)[key] = value;
}
