import { DEVICE_ROOT, deviceAnswers, devicePath } from "./device-library";
import { api } from "./api";
import { t } from "./i18n";
import type { BrowseItem, SearchClusterView, SearchKindFilter, SearchMemberPage, SearchSnapshot } from "./types";

type Found = Extract<BrowseItem, { kind: "file" | "folder" }>;
const LIMIT = 60;

const kindOf = (item: Found): SearchClusterView["kind"] => item.kind === "folder" ? "series"
  : item.season != null ? "episode" : item.titleType === "movie" ? "movie" : "file";
const nameOf = (item: Found) => item.catalogName || (item.kind === "folder" ? item.name : item.label);
const keyOf = (item: Found) => `device:${item.path}`;

/** What the words name among the films in this device. The answer needs no server. */
export async function searchDevice(query: string, kind: SearchKindFilter): Promise<Found[]> {
  if (!deviceAnswers()) return [];
  const page = await api.browse({ path: DEVICE_ROOT, query, limit: LIMIT }).catch(() => undefined);
  return (page?.items ?? []).filter((item): item is Found => item.kind === "file" || item.kind === "folder")
    .filter((item) => kind === "all" || kindOf(item) === kind || kind === "series" && kindOf(item) === "episode");
}

const folded = (words: string) => words.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().trim();
const same = (cluster: SearchClusterView, item: Found) =>
  cluster.kind === kindOf(item) && [cluster.title, cluster.originalTitle ?? ""].some((name) => folded(name) === folded(nameOf(item)))
  && (!cluster.year || !item.year || cluster.year === Number.parseInt(item.year, 10));

const cluster = (item: Found): SearchClusterView => ({
  key: keyOf(item), kind: kindOf(item), title: nameOf(item), sourceLabels: [t("downloads.section.pocket")],
  ...(item.year && Number.parseInt(item.year, 10) ? { year: Number.parseInt(item.year, 10) } : {}),
  ...(item.poster ? { poster: item.poster } : {}), ...(item.wide ? { background: item.wide } : {}),
  ...(item.kind === "folder" ? { episodeCount: item.fileCount } : {}),
  hasLocal: true, hasRemote: false, memberCount: 1, primaryMemberKey: keyOf(item), memberKeys: [keyOf(item)], rank: 0, score: 0,
});

/** The server's results with the films of this device: a title both know stays one card, the rest leads the list. */
export function withDevice(snapshot: SearchSnapshot, order: string[], found: readonly Found[]): { snapshot: SearchSnapshot; order: string[] } {
  if (!found.length) return { snapshot, order };
  const known = new Set<string>();
  const alone = found.filter((item) => {
    const twin = snapshot.clusters.find((candidate) => same(candidate, item));
    if (twin) known.add(twin.key);
    return !twin;
  }).map(cluster);
  return {
    snapshot: {
      ...snapshot,
      clusters: [...alone, ...snapshot.clusters.map((entry) => known.has(entry.key) ? { ...entry, hasLocal: true } : entry)],
    },
    order: [...alone.map((entry) => entry.key), ...order],
  };
}

/** What a card of this device opens: the page of its title when the title is known, its file or folder otherwise. */
export function deviceMembers(found: readonly Found[], memberKey: string): SearchMemberPage | undefined {
  const item = found.find((candidate) => keyOf(candidate) === memberKey);
  if (!item) return undefined;
  const whole = kindOf(item) === "movie" || kindOf(item) === "series";
  return {
    clusterKey: memberKey, truncated: false,
    ...(whole && item.titleType && item.titleId ? {
      canonical: { type: item.titleType, id: item.titleId, name: nameOf(item), ...(item.poster ? { poster: item.poster } : {}) },
    } : {}),
    members: [{
      memberKey, sourceId: devicePath(""), sourceClass: "local", sourceLabel: t("downloads.section.pocket"),
      kind: kindOf(item), title: nameOf(item),
      ...(item.kind === "file" && item.season != null ? { season: item.season } : {}),
      ...(item.kind === "file" && item.episode != null ? { episode: item.episode } : {}),
      locator: { kind: "local", key: item.path, libraryId: DEVICE_ROOT, itemKind: item.kind },
    }],
  };
}
