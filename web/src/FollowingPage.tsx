import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { BellRing, CalendarX, ChevronLeft, ChevronRight, Film } from "lucide-react";
import { usePagePlace } from "./page-places";
import { api, describeError } from "./api";
import { Empty, ShapeToggle } from "./app-chrome";
import { copyText } from "./clipboard";
import { FollowDialog } from "./FollowDialog";
import { Heading } from "./settings-ui";
import { TileArt } from "./TileArt";
import { ArtworkProximity, NearImage } from "./artwork-proximity";
import { FilterTabs } from "./FilterTabs";
import { askConfirm } from "./confirm-dialog";
import { languageName, localeTag, serverText, t, useI18n } from "./i18n";
import { useRovingTabs } from "./use-roving-tabs";
import { Carousel } from "./carousel";
import type { ActivityItem, CalendarEpisodeState, CalendarItem, UndatedCalendarItem, FollowView, LibraryView, NewEpisode, TileShape } from "./types";

interface FollowingPageProps {
  follows: FollowView[];
  /** The new episodes the Overview tab leads with; the section draws them and opens the series. */
  newEpisodes: NewEpisode[];
  libraries: LibraryView[];
  shape: TileShape;
  onToggleShape: () => void;
  downloadSourceProfileId?: string;
  followSourceProfileId?: string;
  onRememberDownloadSourceProfile?: (profileId: string | null) => Promise<void>;
  onRememberFollowSourceProfile?: (profileId: string | null) => Promise<void>;
  onChanged: (id: string, follow: FollowView | null) => void;
  onOpenSeries: (item: { type: string; id: string; name: string; poster?: string; season?: number; episode?: number }) => void;
  /** A title opened from here lies over the page. */
  covered?: boolean;
  onNotify: (text: string) => void;
  /** Only an administrator may delete library files, so only they see retention. */
  canRetain?: boolean;
  /** Until the list was read, an empty one says nothing about what is followed. */
  read?: "pending" | "ready" | "failed";
  onRetry?: () => void;
}

const TABS = ["overview", "calendar", "activity"] as const;
type Tab = (typeof TABS)[number];
const TAB_LABEL = { overview: "following.tabOverview", calendar: "following.tabCalendar", activity: "following.tabActivity" } as const;

const pad2 = (value: number) => String(Math.max(0, Math.trunc(value))).padStart(2, "0");
const episodeCode = (season: number, episode: number) => `S${pad2(season)}E${pad2(episode)}`;
/** A film shows itself as a film; a series episode by its code. */
const codeOf = (item: { type: string; season: number; episode: number }): string => item.type === "movie" ? t("follow.movieBadge") : episodeCode(item.season, item.episode);
/** A release is a calendar date, kept as an instant inside that UTC day (a date-only one as its
 *  last millisecond), and the server's calendar feed files it under that UTC date. Read in local
 *  time it would move to the next day east of UTC, or the previous one west of it. */
const formatDay = (value?: string) => value ? new Date(value).toLocaleDateString(localeTag(), { timeZone: "UTC" }) : "";
const releaseDayKey = (value: string) => new Date(value).toISOString().slice(0, 10);
const formatWhen = (value?: string) => value ? new Date(value).toLocaleString(localeTag(), { dateStyle: "short", timeStyle: "short" }) : "";

const addDays = (value: Date, days: number) => new Date(value.getFullYear(), value.getMonth(), value.getDate() + days);
const mondayIndex = (value: Date) => (value.getDay() + 6) % 7;
const dayKey = (value: Date) => `${value.getFullYear()}-${pad2(value.getMonth() + 1)}-${pad2(value.getDate())}`;

/** Every queue state as one label; the calendar adds its own released/upcoming verdicts. */
const stateLabel = (state: CalendarEpisodeState) => t(
  state === "upcoming" ? "following.stateUpcoming"
  : state === "released" ? "following.stateReleased"
  : state === "waiting" ? "follow.stateWaiting"
  : state === "completed" ? "follow.stateCompleted"
  : state === "skipped" ? "follow.stateSkipped"
  : state === "attention" ? "follow.stateAttention"
  : "follow.stateQueued");

/** The title of a row, opened at the episode the row names. */
const titleOf = (item: Pick<NewEpisode, "type" | "metaId" | "name" | "poster" | "season" | "episode">) => ({
  type: item.type, id: item.metaId, name: item.name, poster: item.poster,
  ...(item.type === "series" ? { season: item.season, episode: item.episode } : {}),
});

const LEGEND: CalendarEpisodeState[] = ["upcoming", "released", "queued", "waiting", "completed", "attention", "skipped"];

const DAY_MS = 24 * 60 * 60_000;

export function FollowingPage({ covered = false, follows, newEpisodes, canRetain = false, read = "ready", onRetry, libraries, shape, onToggleShape, downloadSourceProfileId, followSourceProfileId, onRememberDownloadSourceProfile, onRememberFollowSourceProfile, onChanged, onOpenSeries, onNotify }: FollowingPageProps) {
  useI18n();
  const [tab, setTab] = useState<Tab>("overview");
  const [openId, setOpenId] = useState<string | null>(null);
  const [cursor, setCursor] = useState(() => new Date());
  const [day, setDay] = useState(() => dayKey(new Date()));
  /** The first day of a month just turned to, until the viewer or an episode chooses another. */
  const unpicked = useRef<string | null>(null);
  usePagePlace("following", "", () => ({ tab, month: cursor.getTime(), day }), (place) => {
    setTab(place.tab);
    setCursor(new Date(place.month));
    setDay(place.day);
    unpicked.current = null;
  });
  /** The title above may have queued or skipped an episode: the open tab reads its rows again. */
  const [returns, setReturns] = useState(0);
  const wasCovered = useRef(covered);
  useEffect(() => {
    if (wasCovered.current && !covered) setReturns((count) => count + 1);
    wasCovered.current = covered;
  }, [covered]);
  const pageRef = useRef<HTMLElement>(null);
  const open = follows.find((follow) => follow.id === openId) ?? null;
  const tabProps = useRovingTabs(TABS, tab, setTab);

  return <section className="following-page" ref={pageRef}>
    <ArtworkProximity scroller={pageRef}>
    <Heading eyebrow={t("following.eyebrow")} title={t("following.title")}/>
    <div className="filterbar section-filter following-bar">
      <div className="filter-tabs following-tabs" role="tablist" aria-label={t("following.title")}>
        {TABS.map((name) => <button key={name} role="tab" type="button" id={`following-tab-${name}`} aria-selected={tab === name}
          aria-controls={`following-panel-${name}`} className={tab === name ? "active" : ""}
          onClick={() => setTab(name)}
          {...tabProps(name)}>{t(TAB_LABEL[name])}</button>)}
      </div>
      {tab === "overview" && <ShapeToggle shape={shape} onToggle={onToggleShape}/>}
    </div>
    <div className="following-panel" role="tabpanel" id={`following-panel-${tab}`} aria-labelledby={`following-tab-${tab}`} tabIndex={0}>
      {tab === "overview" && <Overview read={read} onRetry={onRetry} follows={follows} newEpisodes={newEpisodes} shape={shape} onOpen={setOpenId} onOpenSeries={onOpenSeries}/>}
      {tab === "calendar" && <CalendarTab returns={returns} cursor={cursor} setCursor={setCursor} selected={day} setSelected={setDay} unpicked={unpicked} onOpenSeries={onOpenSeries} onNotify={onNotify}/>}
      {tab === "activity" && <ActivityTab onNotify={onNotify}/>}
    </div>
    {open && <FollowDialog follow={open} canRetain={canRetain} libraries={libraries}
      downloadSourceProfileId={downloadSourceProfileId} followSourceProfileId={followSourceProfileId}
      onRememberDownloadSourceProfile={onRememberDownloadSourceProfile} onRememberFollowSourceProfile={onRememberFollowSourceProfile}
      onChanged={(updated) => onChanged(open.id, updated)} onClose={() => setOpenId(null)} onNotify={onNotify}/>}
    </ArtworkProximity>
  </section>;
}

const sortFollows = (follows: FollowView[]): FollowView[] => [...follows].sort((left, right) => {
  const attention = (follow: FollowView) => follow.downloads.attention > 0 ? 0 : 1;
  if (attention(left) !== attention(right)) return attention(left) - attention(right);
  const next = (follow: FollowView) => follow.nextEpisode?.released ? Date.parse(follow.nextEpisode.released) : Infinity;
  if (next(left) !== next(right)) return next(left) - next(right);
  return left.name.localeCompare(right.name);
});

/** The account's new episodes at the top of the planner: the rows the library shelf used to
 *  draw. An episode carries no library path, so its one action is to open the series; there is
 *  nothing to play from the library directly. Nothing new, nothing drawn. */
function NewEpisodesSection({ episodes, onOpen }: { episodes: NewEpisode[]; onOpen: (episode: NewEpisode) => void }) {
  useI18n();
  const strip = useRef<HTMLDivElement>(null);
  if (!episodes.length) return null;
  return <section className="following-new-episodes">
    <h3>{t("home.newEpisodes")}</h3>
    <Carousel strip={strip}>
      <div className="resume-strip" ref={strip}>
        {episodes.map((episode) => <button type="button" className="browse-item" key={`${episode.followId}:${episode.videoId}`} onClick={() => onOpen(episode)}>
          <span className="browse-art">{episode.poster ? <NearImage src={episode.poster} alt=""/> : <Film/>}</span>
          <strong>{episode.name}</strong>
          <small>{codeOf(episode)}{episode.title ? ` · ${episode.title}` : ""}</small>
          <small>{formatDay(episode.released)}</small>
        </button>)}
      </div>
    </Carousel>
  </section>;
}

function Overview({ read, onRetry, follows, newEpisodes, shape, onOpen, onOpenSeries }: {
  read: NonNullable<FollowingPageProps["read"]>;
  onRetry?: () => void;
  follows: FollowView[];
  newEpisodes: NewEpisode[];
  shape: TileShape;
  onOpen: (id: string) => void;
  onOpenSeries: FollowingPageProps["onOpenSeries"];
}) {
  useI18n();
  const section = <NewEpisodesSection episodes={newEpisodes} onOpen={(episode) => onOpenSeries(titleOf(episode))}/>;
  if (!follows.length && read !== "ready") return read === "failed"
    ? <Empty icon={<BellRing/>} title={t("detail.row.failed")} onRetry={onRetry}/>
    : <div className="loading" role="status">{t("common.loading")}</div>;
  if (!follows.length) return <>{section}<div className="empty"><i><BellRing/></i><h3>{t("following.emptyTitle")}</h3><p>{t("following.emptyText")}</p></div></>;
  return <>{section}<div className={`browse-grid following-grid tile-shape-${shape}`}>
    {sortFollows(follows).map((follow) => {
      const line = follow.type === "movie"
        ? follow.movie?.released ? t("follow.movieRelease", { date: formatDay(follow.movie.released) })
          : follow.movie?.theatricalAt ? t("follow.movieTheatrical", { date: formatDay(follow.movie.theatricalAt) }) : t("follow.movieUnannounced")
        : follow.nextEpisode
        ? t("follow.nextEpisode", { code: episodeCode(follow.nextEpisode.season, follow.nextEpisode.episode), date: formatDay(follow.nextEpisode.released) })
        : follow.latestEpisode
          ? t("follow.latestEpisode", { code: episodeCode(follow.latestEpisode.season, follow.latestEpisode.episode), date: formatDay(follow.latestEpisode.released) })
          : t("follow.noNextEpisode");
      const countParts = [
        follow.downloads.queued ? t("follow.countQueued", { count: follow.downloads.queued }) : "",
        follow.downloads.waiting ? t("follow.countWaiting", { count: follow.downloads.waiting }) : "",
        follow.downloads.completed ? t("follow.countCompleted", { count: follow.downloads.completed }) : "",
      ].filter(Boolean);
      return <button type="button" className="browse-item" data-kind="follow" key={follow.id} onClick={() => onOpen(follow.id)}>
        <span className="browse-art"><TileArt shape={shape} poster={follow.poster} fallback={<Film/>}/></span>
        <strong>{follow.name}</strong>
        <span className="following-card-line">{line}</span>
        <span className="following-chips">
          {follow.autoDownload && <span className="following-chip">{t("follow.autoJob")}</span>}
          {!follow.enabled && <span className="following-chip paused">{t("follow.pausedBadge")}</span>}
          {follow.downloads.attention > 0 && <span className="following-chip attention">{t("following.attentionCount", { count: follow.downloads.attention })}</span>}
        </span>
        {countParts.length > 0 && <span className="following-counts">{t("follow.counts", { parts: countParts.join(" · ") })}</span>}
      </button>;
    })}
  </div></>;
}

/** "neděle 4. října", never "Neděle 4. Října": only a sentence's first letter is raised. */
const sentence = (text: string) => text ? text[0]!.toLocaleUpperCase(localeTag()) + text.slice(1) : text;
const itemKey = (item: { followId: string; season: number; episode: number }) => `${item.followId}:${item.season}:${item.episode}`;

function StatePill({ state, children }: { state: CalendarEpisodeState; children?: ReactNode }) {
  return <span className={`state-pill state-${state}`}>{stateLabel(state)}{children}</span>;
}

function EpisodeRow({ item, onOpen }: { item: CalendarItem | UndatedCalendarItem; onOpen: () => void }) {
  return <button type="button" className="following-episode-row" title={item.dateUncertain ? t("following.dateUncertainHint") : undefined} onClick={onOpen}>
    <span className="following-episode-art">{item.poster ? <NearImage src={item.poster} alt=""/> : <Film/>}</span>
    <span className="following-episode-copy">
      <strong>{item.name}</strong>
      <small>{`${item.dateUncertain ? "≈ " : ""}${codeOf(item)}${item.title && item.type !== "movie" ? ` · ${item.title}` : ""}`}</small>
    </span>
    <StatePill state={item.state}/>
  </button>;
}

type CalendarMode = "agenda" | "month";
const MODE_KEY = "following-calendar-mode";
/** A phone opens on the list, anything wider on the month, until the viewer picks one. */
const initialMode = (): CalendarMode => {
  try { const stored = localStorage.getItem(MODE_KEY); if (stored === "agenda" || stored === "month") return stored; } catch { /* no storage */ }
  return typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(max-width: 700px)").matches ? "agenda" : "month";
};

/** The subscription link a calendar app reads. It carries a token instead of a session, so
 *  the row only ever shows it to the account that created it and offers to replace or drop it. */
function FeedRow({ onNotify }: { onNotify: (text: string) => void }) {
  useI18n();
  const [token, setToken] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let stale = false;
    setFailed(false);
    api.followCalendarFeed()
      .then((value) => { if (!stale) { setToken(value); setReady(true); } })
      .catch(() => { if (!stale) setFailed(true); });
    return () => { stale = true; };
  }, [attempt]);
  const create = async () => {
    try { setToken(await api.createFollowCalendarFeed()); }
    catch (error) { onNotify(describeError(error)); }
  };
  const revoke = async () => {
    if (!await askConfirm(t("following.feedRevokeConfirm"), t("following.feedRevoke"))) return;
    try { await api.revokeFollowCalendarFeed(); setToken(null); }
    catch (error) { onNotify(describeError(error)); }
  };
  const url = token ? `${window.location.origin}/calendar/${token}.ics` : "";
  const webcal = token ? `webcal://${window.location.host}/calendar/${token}.ics` : "";
  const copy = () => { void copyText(url).then(() => onNotify(t("following.feedCopied"))).catch(() => undefined); };
  return <section className="following-feed">
    <p className="following-feed-hint">{t("following.feedHint")}</p>
    {token
      ? <div className="following-feed-row">
          <input className="following-feed-url" readOnly value={url} onFocus={(event) => event.currentTarget.select()}/>
          <button type="button" onClick={copy}>{t("following.feedCopy")}</button>
          <a className="button" href={webcal}>{t("following.feedOpen")}</a>
          <button type="button" className="danger" onClick={() => void revoke()}>{t("following.feedRevoke")}</button>
        </div>
      // A new link would end the one calendars already read, so it is not offered on a guess.
      : failed ? <button type="button" className="following-feed-create" onClick={() => setAttempt((value) => value + 1)}>{t("common.retry")}</button>
      : <button type="button" className="following-feed-create" disabled={!ready} onClick={() => void create()}>{t("following.feedCreate")}</button>}
  </section>;
}

function CalendarTab({ returns, cursor, setCursor, selected, setSelected, unpicked, onOpenSeries, onNotify }: {
  returns: number; cursor: Date; setCursor: (month: Date) => void; selected: string; setSelected: (day: string) => void; unpicked: { current: string | null }; onOpenSeries: FollowingPageProps["onOpenSeries"]; onNotify: (text: string) => void }) {
  useI18n();
  const [mode, setMode] = useState<CalendarMode>(initialMode);
  const chooseMode = (next: CalendarMode) => {
    setMode(next);
    try { localStorage.setItem(MODE_KEY, next); } catch { /* the choice only lives for this visit */ }
  };
  const [items, setItems] = useState<CalendarItem[]>([]);
  const [undated, setUndated] = useState<UndatedCalendarItem[]>([]);
  /** The range the rows belong to: another month has none of its own until it was read. */
  const [loadedFrom, setLoadedFrom] = useState<number | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  const monthStart = new Date(cursor.getFullYear(), cursor.getMonth(), 1);
  const gridStart = addDays(monthStart, -mondayIndex(monthStart));
  const daysInMonth = new Date(cursor.getFullYear(), cursor.getMonth() + 1, 0).getDate();
  const cells = Math.ceil((mondayIndex(monthStart) + daysInMonth) / 7) * 7;
  const rangeFrom = gridStart.getTime();
  const rangeTo = addDays(gridStart, cells).getTime();
  const loaded = loadedFrom === rangeFrom;
  const loadedRef = useRef(loadedFrom);
  loadedRef.current = loadedFrom;

  useEffect(() => {
    let stale = false;
    setFailed(false);
    // The server windows in UTC and the days here are local, so a day either side keeps an
    // episode near midnight from falling between the two; the buckets drop what is off-screen.
    api.followCalendar(rangeFrom - DAY_MS, rangeTo + DAY_MS)
      .then((rows) => { if (!stale) { setItems(rows.items); setUndated(rows.undated); setLoadedFrom(rangeFrom); } })
      // Rows of this very month stay when only their re-read failed.
      .catch(() => { if (!stale && loadedRef.current !== rangeFrom) setFailed(true); });
    return () => { stale = true; };
  }, [rangeFrom, rangeTo, attempt, returns]);

  const byDay = useMemo(() => {
    const map = new Map<string, CalendarItem[]>();
    // The weeks two months share would show a part of the next one before it was read.
    for (const item of loaded ? items : []) {
      const key = releaseDayKey(item.released);
      const list = map.get(key);
      if (list) list.push(item); else map.set(key, [item]);
    }
    return map;
  }, [items, loaded]);

  const today = dayKey(new Date());
  const tomorrow = dayKey(addDays(new Date(), 1));
  const goMonth = (offset: number) => {
    const next = new Date(cursor.getFullYear(), cursor.getMonth() + offset, 1);
    setCursor(next);
    // A month that holds today opens on today; any other on its first day with an episode.
    const holdsToday = next.getFullYear() === new Date().getFullYear() && next.getMonth() === new Date().getMonth();
    setSelected(holdsToday ? today : dayKey(next));
    unpicked.current = holdsToday ? null : dayKey(next);
  };
  const pick = (key: string) => { unpicked.current = null; setSelected(key); };
  const goToday = () => { setCursor(new Date()); setSelected(today); };
  useEffect(() => {
    if (selected !== unpicked.current || byDay.has(selected)) return;
    const first = [...byDay.keys()].filter((key) => key.startsWith(selected.slice(0, 7))).sort()[0];
    if (first) setSelected(first);
  }, [byDay]);

  const monthPrefix = dayKey(monthStart).slice(0, 7);
  type AgendaEntry = { kind: "day"; key: string; date: Date; items: CalendarItem[] } | { kind: "today" };
  const agendaDays: AgendaEntry[] = [...byDay.entries()]
    .filter(([key]) => key.startsWith(monthPrefix))
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, dayItems]) => ({ kind: "day" as const, key, date: new Date(`${key}T12:00:00`), items: dayItems }));
  // Today with nothing out still gets its place in the list, so "now" is never lost.
  if (today.startsWith(monthPrefix) && !byDay.has(today) && agendaDays.length) {
    const at = agendaDays.findIndex((entry) => entry.kind === "day" && entry.key > today);
    agendaDays.splice(at < 0 ? agendaDays.length : at, 0, { kind: "today" });
  }
  const openOf = (item: CalendarItem | UndatedCalendarItem) => onOpenSeries(titleOf(item));
  const monthLabel = sentence(new Intl.DateTimeFormat(localeTag(), { month: "long", year: "numeric" }).format(cursor));
  const selectedDate = new Date(`${selected}T12:00:00`);
  const longDay = new Intl.DateTimeFormat(localeTag(), { weekday: "long", day: "numeric", month: "long" }).format(selectedDate);
  const dayHeading = selected === today ? `${t("following.todayLabel")} · ${longDay}` : selected === tomorrow ? `${t("following.tomorrowLabel")} · ${longDay}` : sentence(longDay);
  const selectedItems = byDay.get(selected) ?? [];

  return <div className={`following-calendar-view ${mode}`}>
    <div className="following-cal-head">
      <h3 className="following-cal-title">{monthLabel}</h3>
      <FilterTabs className="following-cal-mode" label={t("following.calendarMode")} value={mode} onChange={chooseMode}
        tabs={(["agenda", "month"] as const).map((value) => ({ value, label: t(value === "agenda" ? "following.modeAgenda" : "following.modeMonth") }))}/>
      <div className="following-cal-nav" role="group" aria-label={monthLabel}>
        <button type="button" aria-label={t("following.prevMonth")} onClick={() => goMonth(-1)}><ChevronLeft/></button>
        <button type="button" onClick={goToday}>{t("following.today")}</button>
        <button type="button" aria-label={t("following.nextMonth")} onClick={() => goMonth(1)}><ChevronRight/></button>
      </div>
    </div>
    {failed ? <Empty icon={<CalendarX/>} title={t("detail.row.failed")} onRetry={() => setAttempt((value) => value + 1)}/>
    : mode === "agenda" ? <div className="following-agenda" aria-label={monthLabel}>
      {agendaDays.length ? agendaDays.map((entry) => entry.kind === "today"
        ? <div key="today-marker" className="following-agenda-now"><span>{t("following.todayLabel")}</span></div>
        : <section key={entry.key} className={`following-agenda-day${entry.key < today ? " past" : ""}${entry.key === today ? " today" : ""}`}>
          <div className="following-agenda-date" aria-hidden="true">
            <small>{new Intl.DateTimeFormat(localeTag(), { weekday: "short" }).format(entry.date)}</small>
            <b>{entry.date.getDate()}</b>
          </div>
          <div className="following-agenda-items">
            <h4 className="visually-hidden">{sentence(new Intl.DateTimeFormat(localeTag(), { weekday: "long", day: "numeric", month: "long" }).format(entry.date))}</h4>
            {entry.items.map((item) => <EpisodeRow key={itemKey(item)} item={item} onOpen={() => openOf(item)}/>)}
          </div>
        </section>)
        : <p className="following-empty">{t(loaded ? "following.calendarEmpty" : "common.loading")}</p>}
    </div> : <>
    <div className="following-month">
      <div className="following-calendar">
        {Array.from({ length: 7 }, (_, index) => <span className="following-weekday" key={index} aria-hidden="true">{new Intl.DateTimeFormat(localeTag(), { weekday: "short" }).format(addDays(gridStart, index))}</span>)}
        {Array.from({ length: cells }, (_, index) => {
          const date = addDays(gridStart, index);
          const key = dayKey(date);
          const dayItems = byDay.get(key) ?? [];
          const classes = ["following-day", date.getMonth() !== cursor.getMonth() ? "outside" : "", key === today ? "today" : "", key === selected ? "selected" : "", dayItems.length ? "busy" : ""].filter(Boolean).join(" ");
          const label = `${new Intl.DateTimeFormat(localeTag(), { weekday: "long", day: "numeric", month: "long" }).format(date)}${dayItems.length ? `: ${dayItems.map((item) => `${item.name} ${codeOf(item)}`).join(", ")}` : ""}`;
          return <div key={key} className={classes}>
            <button type="button" className="following-day-hit" aria-label={label} aria-pressed={key === selected} onClick={() => pick(key)}>
              <span className="following-day-num">{date.getDate()}</span>
              {dayItems.length > 0 && <span className="following-day-dots" aria-hidden="true">
                {dayItems.slice(0, 4).map((item) => <i key={itemKey(item)} className={`state-${item.state}`}/>)}
                {dayItems.length > 4 && <b>+</b>}
              </span>}
            </button>
            {dayItems.length > 0 && <div className="following-day-items">
              {dayItems.slice(0, 3).map((item) => <button type="button" key={itemKey(item)} className={`following-event state-${item.state}`} title={item.dateUncertain ? t("following.dateUncertainHint") : `${item.name} ${codeOf(item)}${item.title ? ` · ${item.title}` : ""}`} onClick={() => openOf(item)}>
                {item.poster ? <NearImage src={item.poster} alt=""/> : null}
                <span><strong>{item.name}</strong><small>{`${item.dateUncertain ? "≈ " : ""}${codeOf(item)}`}</small></span>
              </button>)}
              {dayItems.length > 3 && <button type="button" className="following-event-more" onClick={() => pick(key)}>{t("following.more", { count: dayItems.length - 3 })}</button>}
            </div>}
          </div>;
        })}
      </div>
    </div>
    <div className="following-legend" role="group" aria-label={t("following.legend")}>
      {LEGEND.map((state) => <span key={state}><i className={`state-${state}`}/>{stateLabel(state)}</span>)}
    </div>
    <section className="following-day-panel" aria-live="polite">
      <h4>{dayHeading}</h4>
      {selectedItems.length
        ? selectedItems.map((item) => <EpisodeRow key={itemKey(item)} item={item} onOpen={() => openOf(item)}/>)
        : <p className="following-empty">{!loaded ? t("common.loading") : !items.some((item) => releaseDayKey(item.released).startsWith(dayKey(monthStart).slice(0, 7))) ? t("following.calendarEmpty") : t("following.dayEmpty")}</p>}
    </section>
    </>}
    <FeedRow onNotify={onNotify}/>
    {undated.length > 0 && <section className="following-day-panel following-undated">
      <h4>{t("following.dateUnknown")}</h4>
      {undated.map((item) => <EpisodeRow key={itemKey(item)} item={item} onOpen={() => openOf(item)}/>)}
    </section>}
  </div>;
}

function ActivityTab({ onNotify }: { onNotify: (text: string) => void }) {
  useI18n();
  const [items, setItems] = useState<ActivityItem[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    let stale = false;
    api.followActivity()
      .then((rows) => { if (!stale) { setItems(rows); setLoaded(true); setFailed(false); } })
      .catch(() => { if (!stale) setFailed(true); });
    return () => { stale = true; };
  }, [reload]);

  const act = async (run: () => Promise<void>) => {
    try { await run(); setReload((value) => value + 1); }
    catch (error) { onNotify(describeError(error)); }
  };

  if (failed && !loaded) return <Empty icon={<BellRing/>} title={t("detail.row.failed")} onRetry={() => setReload((value) => value + 1)}/>;
  if (!loaded) return <div className="loading" role="status">{t("common.loading")}</div>;
  if (!items.length) return <p className="following-empty">{t("following.activityEmpty")}</p>;
  return <div className="following-activity">
    {items.map((item) => {
      // An activity row carries no episode key; the store names a slot `${season}:${episode}`.
      const key = `${item.season}:${item.episode}`;
      const canSkip = item.state === "reserved" || item.state === "queued" || item.state === "waiting";
      const canRetry = item.state === "waiting" || item.state === "attention" || item.state === "skipped";
      return <div className="following-activity-row" key={`${item.followId}:${key}`}>
        <span className="following-activity-art">{item.poster ? <NearImage src={item.poster} alt=""/> : <Film/>}</span>
        <span className="following-activity-copy"><strong>{`${item.name} · ${codeOf(item)}${item.title ? ` · ${item.title}` : ""}`}</strong>
          <span className="following-activity-meta"><StatePill state={item.state}/>{item.reasonKey && item.state !== "skipped" ? <small>{serverText(item.reasonKey, "", item.reasonVars?.language === undefined ? item.reasonVars : { ...item.reasonVars, language: languageName(String(item.reasonVars.language)) })}</small> : null}{item.state === "waiting" && item.nextAttemptAt ? <small>{t("follow.nextAttempt", { time: formatWhen(item.nextAttemptAt) })}</small> : null}</span>
        </span>
        <small className="following-activity-time">{formatWhen(item.updatedAt)}</small>
        <span className="following-activity-actions">
          {canSkip && <button type="button" onClick={() => void act(() => api.skipFollowEpisode(item.followId, key))}>{t("follow.skip")}</button>}
          {canRetry && <button type="button" onClick={() => void act(() => api.retryFollowEpisode(item.followId, key))}>{t("follow.retry")}</button>}
        </span>
      </div>;
    })}
  </div>;
}
