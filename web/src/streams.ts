import { isDeviceStream } from "./device-library";
import { onlineRefusal } from "./online-playback";
import { sourceLanguages, sourceSize, sourceText } from "@stremio-offline/source-selection";
import type { SourceProfile, Stream } from "./types";

export const streamText = (stream: Stream): string => sourceText(stream);

export function streamSize(stream: Stream): number | undefined {
  return sourceSize(stream);
}

export function streamLanguages(stream: Stream, titleLanguage?: string): string[] {
  if (stream.audioLanguages !== undefined) return stream.audioLanguages;
  return sourceLanguages(stream, titleLanguage);
}

export type StreamSort = `rule:${string}` | "size-desc" | "size-asc" | "addon";
export type StreamOrder = StreamSort | "recommended";

export interface StreamFilters { addon: string; language: string; sort: StreamOrder }

export const sortRuleId = (sort: StreamOrder | string | undefined): string | undefined => {
  const value = typeof sort === "string" && sort.startsWith("rule:") ? sort.slice("rule:".length) : "";
  return value || undefined;
};

export function resolveStreamSort(sort: string, profiles: readonly SourceProfile[] | null): StreamOrder {
  if (sort === "size-desc" || sort === "size-asc" || sort === "addon") return sort;
  const ruleId = sortRuleId(sort);
  if (ruleId && (profiles === null || profiles.length === 0
    || profiles.some((profile) => profile.template === "rules" && profile.id === ruleId))) {
    return sort as StreamSort;
  }
  const firstRule = profiles?.find((profile) => profile.template === "rules");
  return firstRule ? `rule:${firstRule.id}` : "recommended";
}

export function compareRuleRank(a: Stream, b: Stream, profileId: string): number {
  const left = a.rules?.[profileId];
  const right = b.rules?.[profileId];
  if (!left) return right ? 1 : 0;
  if (!right) return -1;
  const shared = Math.min(left.rank.length, right.rank.length);
  for (let index = 0; index < shared; index += 1) {
    const difference = left.rank[index]! - right.rank[index]!;
    if (difference) return difference;
  }
  return left.rank.length - right.rank.length;
}

/** Without server verdicts, a rule sort puts the preferred language first and the largest first within the group. */
export function arrangeStreams(streams: Stream[], filters: StreamFilters, preferredLanguage: string, priority: Map<string, number> = new Map(), titleLanguage?: string): Stream[] {
  const list = streams.filter((stream) =>
    (!filters.addon || stream.addonName === filters.addon) &&
    (!filters.language || streamLanguages(stream, titleLanguage).includes(filters.language)));

  const size = new Map(list.map((stream) => [stream, streamSize(stream)]));
  const decorated = list.map((stream, index) => ({ stream, index }));
  const rank = (stream: Stream) => priority.get(stream.addonName ?? "") ?? Number.MAX_SAFE_INTEGER;
  const ruleId = sortRuleId(filters.sort);
  const hasRule = Boolean(ruleId && list.some((stream) => stream.rules?.[ruleId]));
  decorated.sort((a, b) => {
    if (filters.sort === "addon") return (rank(a.stream) - rank(b.stream)) || (a.index - b.index);
    if (filters.sort === "recommended" || ruleId) {
      if (ruleId && hasRule) return compareRuleRank(a.stream, b.stream, ruleId) || (a.index - b.index);
      const preferred = (stream: Stream) => streamLanguages(stream, titleLanguage).includes(preferredLanguage) ? 0 : 1;
      const byLanguage = preferred(a.stream) - preferred(b.stream);
      if (byLanguage) return byLanguage;
      const byPriority = rank(a.stream) - rank(b.stream);
      if (byPriority) return byPriority;
    }
    // An unknown size belongs at the end in both sort directions, not only in descending order.
    const left = size.get(a.stream), right = size.get(b.stream);
    if (left === undefined || right === undefined) {
      if (left !== right) return left === undefined ? 1 : -1;
    } else if (left !== right) {
      return filters.sort === "size-asc" ? left - right : right - left;
    }
    return a.index - b.index;
  });
  return decorated.map((item) => item.stream);
}

export function visibleCatalogStreams(
  streams: Stream[],
  filters: StreamFilters,
  preferredLanguage: string,
  priority: Map<string, number>,
  showTorrents: boolean,
  titleLanguage?: string,
): Stream[] {
  const arranged = arrangeStreams(streams, filters, preferredLanguage, priority, titleLanguage);
  return showTorrents ? arranged : arranged.filter((stream) => stream.kind !== "torrent");
}

export function pickDefaultStream(
  streams: Stream[],
  ruleId?: string,
  stableKey?: string,
  fallback?: () => Stream | undefined,
): Stream | undefined {
  const playable = streams.filter((stream) => stream.playable);
  const here = playable.find(isDeviceStream);
  if (here) return here;
  // Reopening a title resumes the version it was last played from, even when the active rule
  // would now choose another row. The key is only a preference; a source that has disappeared
  // still falls through to the ordinary default.
  const resumed = stableKey ? playable.find((stream) => stream.stableKey === stableKey) : undefined;
  if (resumed) return resumed;
  if (!ruleId || !playable.some((stream) => stream.rules?.[ruleId])) {
    return playable[0] ?? fallback?.() ?? streams[0];
  }
  // A copy already in a library is the last resort when the rule leaves nothing else to start.
  const meets = playable.find((stream) => stream.rules?.[ruleId]?.status === "meets");
  if (meets) return meets;
  const unverified = playable.find((stream) => stream.rules?.[ruleId]?.status === "unverified");
  if (unverified) return unverified;
  return fallback ? fallback() : playable.find(isLocalStream);
}

export const homeFallback = (
  rows: (sort: StreamOrder) => Stream[],
  homeSort: StreamOrder,
): () => Stream | undefined =>
  () => pickDefaultStream(rows(homeSort), sortRuleId(homeSort));

export type CatalogPlaybackChoice = { kind: "play"; stream: Stream } | { kind: "choose" } | null;

export function catalogPlaybackChoice(selected: Stream | null, rows: readonly Stream[]): CatalogPlaybackChoice {
  if (selected?.playable) return { kind: "play", stream: selected };
  return rows.some((stream) => stream.playable) ? { kind: "choose" } : null;
}

/** Whether a film is worth following for its release: only once every addon has answered and
 *  none offered anything playable. While they are still asking, the Follow chip would flash up
 *  and vanish the moment the first source arrived. */
export const filmHasNoSource = (state: { loaded: boolean; pending: number; playable: boolean }): boolean =>
  state.loaded && state.pending === 0 && !state.playable;

/** A copy that already exists in one of the viewer's libraries. */
export const isLocalStream = (stream: Stream): boolean => stream.kind === "library";

/** The source filter value that stands for the viewer's own copies. A manifest name is a plain
 *  string, so a leading control character can never collide with an addon of the same name. */
export const LOCAL_SOURCE = "\u0000local";

/** The source filter value one remote library stands for, prefixed the same collision-safe way. */
export const REMOTE_SOURCE_PREFIX = "\u0000remote:";
export const remoteSourceFilter = (libraryId: string): string => `${REMOTE_SOURCE_PREFIX}${libraryId}`;
export const remoteFilterId = (filter: string): string | undefined =>
  filter.startsWith(REMOTE_SOURCE_PREFIX) ? filter.slice(REMOTE_SOURCE_PREFIX.length) : undefined;

export const isRemoteStream = (stream: Stream): boolean => Boolean(stream.provider || stream.remoteItem);

/** The addon entries of the catalogue's source menu, in addon priority, each with its row count.
 *  A chosen addon stays even with nothing left for it, or the field would empty; the library and
 *  remote filters are not addon names and never become an entry of their own. */
export function catalogAddonCounts(streams: Stream[], filter: string, priority: Map<string, number>): Array<[string, number]> {
  const counts = new Map<string, number>();
  for (const stream of streams) { const name = stream.addonName ?? "?"; counts.set(name, (counts.get(name) ?? 0) + 1); }
  if (filter && filter !== LOCAL_SOURCE && remoteFilterId(filter) === undefined && !counts.has(filter)) counts.set(filter, 0);
  const rank = (name: string) => priority.get(name) ?? Number.MAX_SAFE_INTEGER;
  return [...counts.entries()].sort((a, b) => (rank(a[0]) - rank(b[0])) || (b[1] - a[1]));
}

/** Under a rule, local files are ranked with every other source by the server's rule rank (a tie
 *  still puts them first); the legacy `recommended` and addon-priority lists keep them first. A named
 *  addon and the dedicated local filter stay exclusive. */
export function catalogSourceRows(
  local: Stream[], addonStreams: Stream[], filter: string, sort: StreamOrder,
  preferredLanguage = "en", priority: Map<string, number> = new Map(), titleLanguage?: string,
  remote: Stream[] = [],
): Stream[] {
  const remoteId = remoteFilterId(filter);
  if (filter === LOCAL_SOURCE || remoteId !== undefined) {
    const rows = filter === LOCAL_SOURCE ? local : remote.filter((stream) => stream.libraryId === remoteId);
    const rule = sortRuleId(sort);
    if (rule) return [...rows].sort((a, b) => compareRuleRank(a, b, rule));
    return sort === "size-asc" || sort === "size-desc"
      ? arrangeStreams(rows, { addon: "", language: "", sort }, preferredLanguage, priority, titleLanguage)
      : rows;
  }
  if (filter) return addonStreams;
  const ruleId = sortRuleId(sort);
  if (sort === "recommended") {
    const external = [...remote, ...addonStreams];
    return [...local, ...external];
  }
  if (ruleId) {
    const all = [...local, ...remote, ...addonStreams];
    if (all.some((stream) => stream.rules?.[ruleId])) {
      return all.sort((left, right) => compareRuleRank(left, right, ruleId));
    }
    return [...local, ...remote, ...addonStreams];
  }
  if (sort === "addon") return [...local, ...remote, ...arrangeStreams(addonStreams, { addon: "", language: "", sort }, preferredLanguage, priority, titleLanguage)];
  return arrangeStreams([...local, ...remote, ...addonStreams], { addon: "", language: "", sort }, preferredLanguage, priority, titleLanguage);
}

/** A rule sort with verdicts chooses like Play, unless the viewer picked the current source by
 *  hand; otherwise the next episode keeps the current provider and chooses its best language and
 *  nearest size variant. */
export function pickNextEpisodeStream(streams: Stream[], current: Stream | null, preferredLanguage: string, priority: Map<string, number>, titleLanguage: string | undefined, sort: StreamOrder, localRows: Stream[] = [], keepProvider = false, homeSort?: StreamOrder): Stream | undefined {
  const ranked = arrangeStreams(streams.filter((stream) => stream.playable), { addon: "", language: "", sort }, preferredLanguage, priority, titleLanguage);
  const ruleId = keepProvider ? undefined : sortRuleId(sort);
  if (ruleId) {
    const local = localRows.filter((stream) => stream.playable);
    if ([...local, ...ranked].some((stream) => stream.rules?.[ruleId])) {
      const fallback = homeSort
        ? homeFallback((next) => catalogSourceRows(
            local,
            // From the rows as listed: an addon order keeps their listing order, not the away rank.
            arrangeStreams(streams.filter((stream) => stream.playable), { addon: "", language: "", sort: next }, preferredLanguage, priority, titleLanguage),
            "",
            next,
            preferredLanguage,
            priority,
            titleLanguage,
          ), homeSort)
        : undefined;
      return pickDefaultStream(
        catalogSourceRows(local, ranked, "", sort, preferredLanguage, priority, titleLanguage),
        ruleId,
        undefined,
        fallback,
      );
    }
  }
  // Two installs of one addon share its name, so the key decides; the name only stands in when
  // the key matches nothing.
  const byKey = current?.addonKey ? ranked.filter((stream) => stream.addonKey === current.addonKey) : [];
  const sameAddon = byKey.length ? byKey : current?.addonName ? ranked.filter((stream) => stream.addonName === current.addonName) : [];
  if (!sameAddon.length) return ranked[0];
  const currentSize = current ? streamSize(current) : undefined;
  return [...sameAddon].sort((left, right) => {
    const language = Number(!streamLanguages(left, titleLanguage).includes(preferredLanguage)) - Number(!streamLanguages(right, titleLanguage).includes(preferredLanguage));
    if (language) return language;
    if (currentSize !== undefined) {
      const distance = (stream: Stream) => {
        const size = streamSize(stream);
        return size === undefined ? Number.POSITIVE_INFINITY : Math.abs(Math.log(size / currentSize));
      };
      const byDistance = distance(left) - distance(right);
      if (byDistance) return byDistance;
    }
    return ranked.indexOf(left) - ranked.indexOf(right);
  })[0];
}

export function streamBadge(stream: Stream): string {
  if (isLocalStream(stream)) return "LOCAL";
  if (stream.provider) return stream.provider.toUpperCase();
  if (stream.kind === "online") return "ONLINE";
  if (stream.playable) return "HTTP";
  if (stream.kind === "torrent") return "RD";
  return "EXT";
}

export function canQueue(stream: Stream, debridConfigured: boolean): boolean {
  if (isLocalStream(stream) || stream.kind === "online") return false;
  // A remote media-server original may be copied into a local library only when the server
  // proved the account's native download right for this exact source; the device save stays
  // denied and no addon or debrid path picks it up.
  if (stream.provider || stream.remoteItem) return stream.playable && stream.capabilities?.downloadToLibrary === true;
  if (stream.capabilities?.downloadToLibrary === false) return false;
  return stream.playable || (stream.kind === "torrent" && debridConfigured);
}

/** Sources keep arriving after the first ones are shown, and a later one can rank higher
 *  than the one already picked. Moving the pick is right while the viewer is still looking
 *  at the list and wrong once they are watching: the player would stop the session it is
 *  playing and start the film again on the new source. */
/** The loading count `repickStream` is asked with: answers that land in the same render that ends
 *  the loading still arrived while it was going on. `previous` keeps the count between calls. */
export function pendingAcrossSettle(now: number, previous: { current: number }): number {
  const pending = Math.max(now, previous.current);
  previous.current = now;
  return pending;
}

export function repickStream<T>(state: {
  playing: boolean; picked: boolean; pending: number; upgrade?: boolean; restore?: boolean; orderChanged?: boolean;
  visible: readonly T[]; selected: T | null; preferred: T | null;
}): { move: true; to: T | null } | { move: false } {
  if (!state.visible.length) return state.selected !== null && !state.playing ? { move: true, to: null } : { move: false };
  if (state.playing) return { move: false };
  if (!state.selected || !state.visible.includes(state.selected)) return { move: true, to: state.preferred };
  // A restored resume row may arrive after another library row. It outranks that automatic pick
  // even when the loading count has already reached zero, but never an explicit or playing one.
  if (!state.picked && state.restore && state.preferred && state.selected !== state.preferred) return { move: true, to: state.preferred };
  // A local copy may land after every addon finished, when the pending counter is already
  // zero: it replaces an automatic pick, but never the viewer's own or a playing source.
  if (!state.picked && state.upgrade && state.preferred && state.selected !== state.preferred) return { move: true, to: state.preferred };
  if (!state.picked && state.orderChanged && state.selected !== state.preferred) return { move: true, to: state.preferred };
  // A better source may arrive while paging, but the viewer's own pick is never overridden.
  if (!state.picked && state.pending > 0 && state.preferred && state.selected !== state.preferred) return { move: true, to: state.preferred };
  return { move: false };
}

/** An addon that cannot be played through the server is not offering a source; it is
 *  talking to the viewer -- an expiring subscription, a link to its own setup page.
 *  Such an entry belongs above the list as a message, never in it as something to pick:
 *  left in, it is chosen by default when nothing else arrived and the viewer is told
 *  their sources are broken when the addon simply found none. */
export const isAddonNotice = (stream: Stream): boolean => stream.kind === "unsupported" && (!stream.onlineOnly || Boolean(stream.online));

export const noticeText = (stream: Stream): string =>
  onlineRefusal(stream) ??   [stream.title, stream.description, stream.name].find((text) => text?.trim())?.trim().replace(/\s+/g, " ") ?? "";

export const offeredStreams = (streams: Stream[]): Stream[] => streams.filter((stream) => stream.kind !== "unsupported");

/** One line per message. Addons repeat the same notice on every request, and a viewer
 *  running several of them from one provider would otherwise read it several times. */
export function addonNotices(streams: Stream[]): Stream[] {
  const seen = new Set<string>();
  return streams.filter((stream) => {
    if (!isAddonNotice(stream)) return false;
    const text = noticeText(stream);
    if (!text || seen.has(text)) return false;
    seen.add(text);
    return true;
  });
}
