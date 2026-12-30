import { useEffect, useReducer, useRef, useState } from "react";
import { ChevronRight, HardDrive, ListVideo, RefreshCw, Repeat, Trash2, X } from "lucide-react";
import { bytes } from "./download-format";
import { withoutServer } from "./device-library";
import { serverText, t } from "./i18n";
import { tellApp } from "./embedded";
import { pocketMatchedText } from "./PocketPages";
import { allowMobileData, cancelPocketTitles, isComing, pocketListName, pocketName, removeWatchedFromPocket, retryInPocket, stopListInPocket, stopNextInPocket, type PocketTitle, usePocketLists, usePocketNetwork, usePocketShows, usePocketTrip } from "./pocket";
import { tripTime } from "./trip";
import { TripCard } from "./TripCard";
import type { SourceProfile } from "./types";

const WORDS = {
  waiting: "downloads.pocket.waiting", loading: "downloads.device.state.running", checking: "downloads.status.checking",
  ready: "downloads.pocket.ready", failed: "downloads.status.failed",
} as const;
const LOOK = { waiting: "queued", loading: "downloading", checking: "checking", ready: "completed", failed: "failed" } as const;

type PocketGroup = { key: string; show: boolean; name: string; titles: PocketTitle[] };

const groupsOf = (titles: readonly PocketTitle[]): PocketGroup[] => {
  const groups: PocketGroup[] = [];
  const byKey = new Map<string, PocketGroup>();
  for (const title of titles) {
    if (!title.show) {
      groups.push({ key: `title:${title.id}`, show: false, name: title.name, titles: [title] });
      continue;
    }
    const key = `show:${title.titleType ?? ""}:${title.titleId ?? title.show}`;
    let group = byKey.get(key);
    if (!group) {
      group = { key, show: true, name: title.show, titles: [] };
      byKey.set(key, group);
      groups.push(group);
    }
    group.titles.push(title);
  }
  for (const group of groups) group.titles.sort((left, right) => (left.season ?? 0) - (right.season ?? 0) || (left.episode ?? 0) - (right.episode ?? 0));
  return groups;
};

const SILENT_MS = 15_000;

/** The titles bytes are coming for. The system says only that it has a transfer, not that it stands still. */
function useMoving(titles: readonly PocketTitle[]): (title: PocketTitle) => boolean {
  const seen = useRef(new Map<string, { received: number; at: number }>());
  const [, look] = useReducer((turn: number) => turn + 1, 0);
  const now = Date.now();
  for (const title of titles) {
    const before = seen.current.get(title.id);
    if (title.state !== "loading") seen.current.delete(title.id);
    else if (!before) seen.current.set(title.id, { received: title.received, at: title.received ? now : 0 });
    else if (before.received !== title.received) seen.current.set(title.id, { received: title.received, at: now });
  }
  const loading = titles.some((title) => title.state === "loading");
  useEffect(() => {
    if (!loading) return;
    const timer = window.setInterval(look, 5_000);
    return () => window.clearInterval(timer);
  }, [loading]);
  return (title) => title.state === "loading" && now - (seen.current.get(title.id)?.at ?? 0) < SILENT_MS;
}

const unfinished = (title: PocketTitle) => title.state !== "ready";

/** How much of a title is here, 0 to 100. */
const shareOf = (title: PocketTitle) => title.state === "ready" || title.state === "checking" ? 100
  : title.size ? Math.min(100, title.received / title.size * 100) : 0;

const sizeOf = (titles: readonly PocketTitle[]) => titles.reduce((sum, title) => sum + (title.size ?? 0), 0);

const groupState = (titles: readonly PocketTitle[]): PocketTitle["state"] => {
  const states = new Set(titles.map((title) => title.state));
  if (states.size === 1 && states.has("ready")) return "ready";
  if (states.has("checking")) return "checking";
  if (states.has("loading")) return "loading";
  if (states.has("waiting")) return "waiting";
  if (states.has("failed")) return "failed";
  return "ready";
};

function viewingTime(ready: readonly PocketTitle[]): string {
  const files = new Map(ready.map((title) => [title.id, title.playableSeconds]));
  let seconds = 0, unknown = 0;
  for (const duration of files.values()) {
    if (duration === undefined) continue;
    if (duration > 0) seconds += duration;
    else unknown++;
  }
  return [
    seconds && t("downloads.pocket.playable", { time: tripTime(Math.max(1, seconds / 60)) }),
    unknown && t("downloads.pocket.unknown", { count: unknown }),
  ].filter(Boolean).join(" · ");
}

/** What is on its way into this phone or tablet. A film that is here belongs to the library, so only their number is told. */
export function PocketSection({ titles, onOpen, profiles = null, preferredProfileId }: { titles: readonly PocketTitle[]; onOpen: () => void; profiles?: readonly SourceProfile[] | null; preferredProfileId?: string }) {
  const [kept, setKept] = useState(0);
  useEffect(() => {
    const report = (event: Event) => setKept((event as CustomEvent<number>).detail);
    window.addEventListener("stremio-offline-pocket-kept", report);
    return () => window.removeEventListener("stremio-offline-pocket-kept", report);
  }, []);
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set());
  const network = usePocketNetwork();
  const shows = (usePocketShows() ?? []).filter((show) => !show.list);
  const lists = usePocketLists() ?? [];
  const moving = useMoving(titles);
  // What was watched meanwhile changes no title, so the app has not said it.
  useEffect(() => tellApp({ type: "pocket" }), []);
  const trip = usePocketTrip();
  if (!titles.length && !shows.length && !lists.length && (trip === undefined || !trip && withoutServer())) return null;
  const held = network?.onMobile === true && !network.mobileAllowed;
  const matched = pocketMatchedText(network?.synced);
  // While something is coming the server is there, and the rest only waits for its turn.
  const waits = held ? "downloads.pocket.waitingWifi" as const : titles.some(moving) ? "downloads.status.queued" as const : WORDS.waiting;
  const shownAs = (state: PocketTitle["state"], comes: boolean) => state === "waiting" || state === "loading" && !comes
    ? { look: LOOK.waiting, words: t(waits) } : { look: LOOK[state], words: t(WORDS[state]) };
  const ready = titles.filter((title) => title.state === "ready");
  const time = viewingTime(ready);
  const watched = ready.filter((title) => title.watched), freed = bytes(sizeOf(watched));
  const queue = groupsOf(titles).filter((group) => group.titles.some(unfinished));
  const cancelGroup = (group: PocketGroup) => {
    void cancelPocketTitles(group.titles.filter(unfinished), { text: t("downloads.pocket.removeConfirm", { title: group.name }), action: t("common.remove") });
  };
  const coming = titles.filter(unfinished);
  const cancelAll = () => { void cancelPocketTitles(coming, { text: t("downloads.pocket.cancelAllConfirm", { count: coming.length }), action: t("downloads.pocket.cancelAll") }); };
  const row = (title: PocketTitle) => {
    const { look, words } = shownAs(title.state, !held && moving(title)), coming = title.state === "loading";
    const size = coming && title.size ? t("downloads.row.ofTotal", { received: bytes(title.received), total: bytes(title.size) })
      : bytes(coming ? title.received : title.size ?? 0);
    const share = shareOf(title);
    const bar = <div className={`dl-bar${coming && !title.size ? " indeterminate" : ""}`}><i style={coming && !title.size ? undefined : { width: `${share}%` }}/></div>;
    const pill = <span className={`dl-pill st-${look}`}>{words}</span>;
    return <div className="dl-row dl-device-row" data-id={title.id} data-status={look} data-kind="pocket" key={title.id}>
      <div className="dl-title">
        <div className="dl-title-text">
          <div className="dl-name"><span>{pocketName(title)}</span></div>
          {title.state === "failed" && <small className="dl-sub err">{serverText(title.reason, t("err.downloadIncomplete"))}</small>}
        </div>
      </div>
      <div className="dl-cell-status">{pill}</div>
      <div className="dl-metric"><span>{size}</span>{bar}</div>
      <div className="dl-speed"/>
      <div className="dl-mobile-meta"><div className="dl-mobile-line">{pill}<span className="dl-mobile-text">{size}</span></div>{bar}</div>
      <div className="dl-cell-menu dl-pair">
        {title.state === "failed" && <button type="button" className="dl-menu-btn" title={t("downloads.retry")} aria-label={t("downloads.retry")} onClick={() => retryInPocket([title.path])}><RefreshCw aria-hidden="true"/></button>}
        <button type="button" className="dl-stop" title={t("downloads.pocket.remove")} aria-label={t("downloads.pocket.remove")} onClick={() => void cancelPocketTitles([title])}><Trash2 aria-hidden="true"/></button>
      </div>
    </div>;
  };
  const groupRow = (group: PocketGroup) => {
    const expanded = open.has(group.key);
    const ready = group.titles.filter((title) => title.state === "ready").length;
    const state = groupState(group.titles);
    const { look, words } = shownAs(state, !held && group.titles.some(moving));
    const total = group.titles.reduce((sum, title) => sum + (title.size ?? 0), 0);
    const received = group.titles.reduce((sum, title) => sum + (title.state === "ready" ? title.size ?? 0 : title.received), 0);
    const active = group.titles.some(isComing);
    const share = group.titles.reduce((sum, title) => sum + shareOf(title), 0) / group.titles.length;
    const failed = group.titles.filter((title) => title.state === "failed");
    const size = active && group.titles.every((title) => title.size) ? t("downloads.row.ofTotal", { received: bytes(received), total: bytes(total) }) : bytes(active ? received : total);
    const count = t("downloads.pocket.episodes", { ready, count: group.titles.length });
    const bar = <div className="dl-bar"><i style={{ width: `${share}%` }}/></div>;
    const pill = <span className={`dl-pill st-${look}`}>{words}</span>;
    return <div className="dl-pocket-group" data-expanded={expanded ? "true" : undefined} key={group.key}>
      <div className="dl-row dl-device-row" data-id={group.key} data-status={look} data-kind="pocket-group">
        <div className="dl-title">
          <button type="button" className="dl-disclose" aria-expanded={expanded} aria-controls={`dl-pocket-${group.key}`}
            aria-label={t("downloads.row.details", { title: group.name })} onClick={() => setOpen((current) => {
              const next = new Set(current);
              if (next.has(group.key)) next.delete(group.key); else next.add(group.key);
              return next;
            })}><ChevronRight aria-hidden="true"/></button>
          <div className="dl-title-text">
            <div className="dl-name"><span>{group.name}</span></div>
            <small className="dl-sub">{count}</small>
          </div>
        </div>
        <div className="dl-cell-status">{pill}</div>
        <div className="dl-metric"><span>{size}</span>{bar}</div>
        <div className="dl-speed"/>
        <div className="dl-mobile-meta">
          <div className="dl-mobile-line">{pill}<span className="dl-mobile-text">{size}</span></div>{bar}
        </div>
        <div className="dl-cell-menu dl-pair">
          {failed.length > 0 && <button type="button" className="dl-menu-btn" title={t("downloads.retry")} aria-label={t("downloads.retry")} onClick={() => retryInPocket(failed.map((title) => title.path))}><RefreshCw aria-hidden="true"/></button>}
          <button type="button" className="dl-stop" title={t("downloads.pocket.remove")} aria-label={t("downloads.pocket.remove")} onClick={() => cancelGroup(group)}><Trash2 aria-hidden="true"/></button>
        </div>
      </div>
      {expanded && <div className="dl-pocket-episodes" id={`dl-pocket-${group.key}`}>{group.titles.filter(unfinished).map(row)}</div>}
    </div>;
  };
  return <section id="dl-pocket" className="dl-section dl-section-device" aria-labelledby="dl-heading-pocket">
    <div className="dl-sec-head">
      <h2 id="dl-heading-pocket"><span className="dl-dot"/><span>{t("downloads.section.pocket")}</span>{queue.length > 0 && <span className="dl-count">{coming.length}</span>}</h2>
      <span className="dl-spacer"/>
      {coming.length > 1 && <button type="button" className="dl-sec-action danger" onClick={cancelAll}>{t("downloads.pocket.cancelAll")}</button>}
    </div>
    <div className="dl-section-body">
      {queue.map((group) => group.show ? groupRow(group) : row(group.titles[0]!))}
    </div>
    <TripCard profiles={profiles} preferredProfileId={preferredProfileId}/>
    {lists.length > 0 && <ul className="dl-pocket-shows" aria-label={t("downloads.pocket.lists")}>{lists.map((list) => <li key={list.id}>
      <ListVideo aria-hidden="true"/>
      <span><strong>{pocketListName(list)}</strong><small>{t("downloads.pocket.listOf", { count: list.count })}</small></span>
      <button type="button" className="dl-stop" title={t("downloads.pocket.nextOff")} aria-label={t("downloads.pocket.nextOffOf", { title: pocketListName(list) })} onClick={() => void stopListInPocket(list)}><X aria-hidden="true"/></button>
    </li>)}</ul>}
    {shows.length > 0 && <ul className="dl-pocket-shows" aria-label={t("downloads.pocket.next")}>{shows.map((show) => <li key={show.id}>
      <Repeat aria-hidden="true"/>
      <span><strong>{show.title}</strong><small>{t("downloads.pocket.nextOf", { count: show.count })}</small></span>
      <button type="button" className="dl-stop" title={t("downloads.pocket.nextOff")} aria-label={t("downloads.pocket.nextOffOf", { title: show.title })} onClick={() => void stopNextInPocket(show)}><X aria-hidden="true"/></button>
    </li>)}</ul>}
    {ready.length > 0 && <button type="button" className="dl-pocket-stored" onClick={onOpen}>
      <HardDrive aria-hidden="true"/>
      <span><strong>{t("downloads.pocket.stored", { count: ready.length, size: bytes(sizeOf(ready)) })}</strong>
        {time && <small>{time}</small>}
        <small>{t("downloads.pocket.open")}</small></span>
      <ChevronRight aria-hidden="true"/>
    </button>}
    {kept > 0 && <p role="status">{t("downloads.pocket.kept", { count: kept })}</p>}
    {watched.length > 0 && <button type="button" className="dl-pocket-seen" onClick={() => void removeWatchedFromPocket(watched, {
      text: t("downloads.pocket.seenConfirm", { count: watched.length, size: freed }), action: t("downloads.pocket.seenAction"),
    })}><Trash2 aria-hidden="true"/><span>{t("downloads.pocket.seen", { count: watched.length, size: freed })}</span></button>}
    {(network?.free !== undefined || matched) && <p className="dl-pocket-free">
      {network?.free !== undefined && t("downloads.pocket.free", { size: bytes(network.free) })}
      {network?.free !== undefined && matched && " · "}
      {matched}
    </p>}
    {network && <label className="dl-pocket-mobile">
      <span><strong>{t("downloads.pocket.mobile")}</strong><small>{t("downloads.pocket.mobileHint")}</small></span>
      <span className="switch"><input type="checkbox" checked={network.mobileAllowed} onChange={(event) => allowMobileData(event.target.checked)}/><span/></span>
    </label>}
  </section>;
}
