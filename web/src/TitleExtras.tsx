import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { ChevronRight, Download, Play } from "lucide-react";
import { api } from "./api";
import { addonRowHeading, relatedTitleFromMeta, sharedPosterShape } from "./AddonRowView";
import { ArtworkProximity, NearImage } from "./artwork-proximity";
import { useChildMode } from "./child-mode";
import { filmSeriesReason } from "./film-series";
import { localeTag, t, useI18n, type Locale } from "./i18n";
import { hideBroken } from "./settings-ui";
import { trailerAction } from "./trailers";
import { Carousel } from "./carousel";
import type { FilmSeries, FilmSeriesPart, RelatedTitle, TitleExtras, TitlePerson, TitleRow, TitleVideo, Trailer } from "./types";

export interface TitleExtrasTarget {
  type: "movie" | "series";
  id: string;
  name: string;
  poster?: string;
}

export interface TitleExtrasActionsValue {
  searchPerson: (person: { name: string; id?: number }, fromTitle?: string) => void;
  /** `remoteFirst`: opened from a Jellyfin/Emby title, so that server's copy leads Play. */
  openTitle: (title: TitleExtrasTarget, options?: { remoteFirst?: boolean }) => void;
  openRow: (row: TitleRow, source?: Pick<RelatedTitle, "type" | "id">) => void;
  /** Opens the confirmation for the missing films. Absent for an account that may not download. */
  downloadFilmSeries?: (request: { id: string; series: FilmSeries }) => void;
}

export const TitleExtrasActions = createContext<TitleExtrasActionsValue>({
  searchPerson: () => undefined,
  openTitle: () => undefined,
  openRow: () => undefined,
});

const CREW_ROLES = ["creator", "director", "writer", "novel"] as const;

const ROLE_KEY = {
  creator: "detail.role.creator",
  director: "detail.role.director",
  writer: "detail.role.writer",
  novel: "detail.role.novel",
} as const;

const UI_LOCALES = new Set<string>(["en", "cs", "sk", "de", "es", "fr", "it", "pl", "pt-BR", "ru"]);

const initials = (name: string) => {
  const words = name.trim().split(/\s+/).filter(Boolean);
  const letters = (words.length > 1 ? words.slice(0, 2) : words).map((word) => word.charAt(0));
  return letters.join("").toLocaleUpperCase();
};

export function PersonFace({ name, photo }: { name: string; photo?: string }) {
  const [broken, setBroken] = useState(false);
  const source = photo?.trim();
  if (!source || broken) return <span className="person-face">{initials(name)}</span>;
  return <span className="person-face"><NearImage src={source} alt="" onError={() => setBroken(true)}/></span>;
}

function emphasize(template: string, value: string): ReactNode {
  const marker = "\u0000";
  const [before, after] = template.split(marker);
  if (after === undefined) return template;
  return <>{before}<b>{value}</b>{after}</>;
}

/** The day an episode is released, the same UTC calendar date the follow list uses. */
function releaseDay(value: string, language: string): string {
  if (!value) return "";
  const tag = UI_LOCALES.has(language) ? localeTag(language as Locale) : localeTag();
  return new Date(value).toLocaleDateString(tag, { timeZone: "UTC" });
}

function displayName(code: string, uiLanguage: string, type: "language" | "region"): string | null {
  try {
    return new Intl.DisplayNames([uiLanguage], { type }).of(code) ?? null;
  } catch {
    return null;
  }
}

function languageLabel(code: string, uiLanguage: string): string {
  return displayName(code, uiLanguage, "language") ?? code.toUpperCase();
}

function regionLabel(code: string, uiLanguage: string): string {
  return displayName(code, uiLanguage, "region") ?? code;
}

const sameText = (left: string, right: string) => left.trim().toLocaleLowerCase() === right.trim().toLocaleLowerCase();

/** Still in the future: an episode that has already aired is not the next one. */
const upcoming = (released: string) => {
  const at = Date.parse(released);
  return Number.isFinite(at) && at > Date.now();
};

function episodeCode(next: NonNullable<TitleExtras["nextEpisode"]>): string {
  const code = `S${String(next.season).padStart(2, "0")}E${String(next.episode).padStart(2, "0")}`;
  const name = next.name?.trim();
  return name ? `${code} „${name}“` : code;
}

/** Re-reads the clock once a minute so a pill leaves when the episode airs, without a remount. */
function NextEpisodePill({ next, language }: { next: NonNullable<TitleExtras["nextEpisode"]>; language: string }) {
  const [, setTick] = useState(0);
  const aired = !upcoming(next.released);
  useEffect(() => {
    if (aired) return;
    const timer = window.setInterval(() => setTick((value) => value + 1), 60_000);
    return () => window.clearInterval(timer);
  }, [aired, next.released]);
  if (!upcoming(next.released)) return null;
  return <p className="next-episode">{nextEpisodeLine(episodeCode(next), releaseDay(next.released, language))}</p>;
}

/**
 * The hero pieces a title detail places itself: the age badge at the end of the facts line,
 * and the original-title line plus the next-episode pill between the facts and the synopsis.
 * A plain function, so a host can call it after an early return. The pill is its own component
 * because only it has to tick.
 */
export function TitleExtraFacts({ extras, language, name }: { extras: TitleExtras | null; language: string; name?: string }): { ageBadge: ReactNode; originalLine: ReactNode; nextLine: ReactNode; heroLines: ReactNode } {
  const rating = extras?.ageRating?.trim();
  const regionCode = extras?.ageRatingRegion?.trim();
  const ageBadge = rating
    ? <em className="age-badge" title={regionCode
      ? t("detail.ageRatingIn", { rating, region: regionLabel(regionCode, language) })
      : t("detail.ageRating", { rating })}>{rating}</em>
    : null;
  const original = extras?.originalTitle?.trim() ?? "";
  const spoken = extras?.originalLanguage?.trim() ?? "";
  const titleDiffers = original.length > 0 && !sameText(original, name ?? "");
  const languageDiffers = spoken.length > 0 && !sameText(spoken, language);
  const originalLine = titleDiffers
    ? <p className="original-line">
        {emphasize(t("detail.originalTitle", { title: "\u0000" }), original)}
        {languageDiffers ? ` · ${languageLabel(spoken, language)}` : null}
      </p>
    : languageDiffers
      ? <p className="original-line">{t("detail.originalLanguage", { language: languageLabel(spoken, language) })}</p>
      : null;
  const next = extras?.nextEpisode;
  const nextLine = next ? <NextEpisodePill next={next} language={language}/> : null;
  const heroLines = originalLine || nextLine ? <>{originalLine}{nextLine}</> : null;
  return { ageBadge, originalLine, nextLine, heroLines };
}

function nextEpisodeLine(episode: string, date: string): ReactNode {
  const text = t("detail.nextEpisode", { episode: "\u0000", date: "\u0001" });
  const [before, rest] = text.split("\u0000");
  if (rest === undefined) return text;
  const [middle, after] = rest.split("\u0001");
  return <>{before}<b>{episode}</b>{middle}<span className="next-episode-date">{date}</span>{after ?? ""}</>;
}

function PersonButton({ name, onSearch, children }: { name: string; onSearch: (name: string) => void; children: ReactNode }) {
  return <button type="button" title={t("detail.searchPerson", { name })} onClick={() => onSearch(name)}>{children}</button>;
}


const SKELETONS = [0, 1, 2, 3, 4, 5, 6];
const STRIP_ORDER: TitlePerson["role"][] = ["creator", "director", "cast", "writer", "novel"];

function ExtrasStrip({ children }: { children: ReactNode }) {
  const strip = useRef<HTMLDivElement>(null);
  return <ArtworkProximity scroller={strip}>
    <Carousel strip={strip}>
      <div className="extras-strip" ref={strip}>{children}</div>
    </Carousel>
  </ArtworkProximity>;
}

/** One strip for everybody: who made it first, then the cast, then the writers. A crew member
 *  carries the role where a cast member carries the character. */
/** Whether an addon's description is only a line of tags, such as `(Original) · 📺 HD · 🔊 CS`,
 *  rather than a synopsis: it holds no sentence. */
export function isTagLine(text?: string): boolean {
  const value = text?.trim() ?? "";
  return !value || !/[.!?…](\s|$)/.test(value);
}

/** The synopsis a detail shows: the addon's own, unless it is only tags and TMDB has one. */
export function synopsisOf(description: string | undefined, extras: TitleExtras | null): string | undefined {
  return isTagLine(description) && extras?.overview ? extras.overview : description;
}

/** The trailer TMDB lists for a title whose addon names none: one in the interface language first. */
export function trailerFromExtras(extras: TitleExtras | null, language: string): Trailer | null {
  const trailers = (extras?.videos ?? []).filter((video) => video.kind === "trailer" || video.kind === "teaser");
  const pick = trailers.find((video) => video.language === language) ?? trailers[0];
  return pick ? { youtubeId: pick.key, title: pick.name, provider: "tmdb" } : null;
}

export function peopleInStripOrder(people: TitlePerson[]): TitlePerson[] {
  return STRIP_ORDER.flatMap((role) => people.filter((person) => person.role === role));
}

/** Cast, crew, videos, film series and similar titles under the actions. Nothing while there is
 *  nothing to show, and never an error: a failed read looks the same as an empty one. */
function PersonCard({ person }: { person: TitlePerson }) {
  const { t: translate } = useI18n();
  return <>
    <PersonFace name={person.name} photo={person.photo}/>
    <strong>{person.name}</strong>
    {person.role === "cast"
      ? person.character ? <small>{person.character}</small> : null
      : <small>{translate(`detail.role.${person.role}`)}</small>}
  </>;
}

export function TitleExtrasRows({ extras, loading, filmSeries, secureMode = false, onTrailer, remoteFirst = false, titleName, currentTitle }: {
  extras: TitleExtras | null;
  loading: boolean;
  filmSeries?: FilmSeries | null;
  secureMode?: boolean;
  onTrailer?: (trailer: Trailer) => void;
  /** A similar title opens with the media server's own copy leading Play. */
  remoteFirst?: boolean;
  /** The title this person was opened from, named on the way back. */
  titleName?: string;
  currentTitle?: Pick<RelatedTitle, "type" | "id">;
}) {
  const { t: translate } = useI18n();
  const actions = useContext(TitleExtrasActions);
  const { child, pocket } = useChildMode();
  if (child && (!pocket || loading)) return null;
  if (loading) return <section className="title-extras" aria-busy="true">
    <div className="extras-row extras-skeleton">
      <h3>{translate("detail.people")} <small>{translate("detail.peopleHint")}</small></h3>
      <div className="extras-strip">{SKELETONS.map((index) => <div className="person" key={index}><span className="person-face"/><i/><i/></div>)}</div>
    </div>
    <div className="extras-row extras-skeleton">
      <h3>{translate("detail.videos")}</h3>
      <div className="extras-strip">{SKELETONS.slice(0, 4).map((index) => <div className="detail-video" key={index}><span className="thumb"/><i/><i/></div>)}</div>
    </div>
    <div className="extras-row extras-skeleton">
      <h3>{translate("detail.related")}</h3>
      <div className="extras-strip">{SKELETONS.map((index) => <div className="related" key={index}><span className="related-art"/><i/><i/></div>)}</div>
    </div>
  </section>;
  const people = extras?.people ?? [];
  const related = extras?.related ?? [];
  const rows = extras?.rows ?? [];
  const videos = extras?.videos ?? [];
  const seriesParts = filmSeries && filmSeries.parts.length >= 2 ? filmSeries.parts : [];
  if (!people.length && !related.length && !rows.length && !videos.length && !seriesParts.length) return null;
  const strip = peopleInStripOrder(people);
  const relatedRow: TitleRow | undefined = extras?.relatedMore
    ? {
        kind: "related",
        name: "",
        items: [],
        more: extras.relatedMore,
        ...(extras.relatedShape ? { shape: extras.relatedShape } : {}),
      }
    : undefined;
  const openRelatedRow = relatedRow
    ? () => currentTitle ? actions.openRow(relatedRow, currentTitle) : actions.openRow(relatedRow)
    : undefined;
  const relatedHeading = openRelatedRow
    ? <div className="extras-row-head">
        <h3>{translate("detail.related")}</h3>
        <button type="button" className="resume-show-all row-head-show-all" onClick={openRelatedRow}>
          {translate("detail.row.showAll")}<ChevronRight aria-hidden="true"/>
        </button>
      </div>
    : <h3>{translate("detail.related")}</h3>;
  const openVideo = (video: TitleVideo) => {
    const trailer: Trailer = { youtubeId: video.key, title: video.name, provider: "tmdb" };
    const action = trailerAction(trailer, secureMode);
    if (!action) return;
    if (action.kind === "external") window.open(action.href, "_blank", "noopener");
    else onTrailer?.(action.trailer);
  };
  return <section className="title-extras">
    {people.length > 0 && pocket && <div className="extras-row">
      <h3>{translate("detail.people")}</h3>
      <ExtrasStrip>{strip.map((person, index) => <div className="person" key={`${person.name}:${person.role}:${index}`}>
        <PersonCard person={person}/>
      </div>)}</ExtrasStrip>
    </div>}
    {people.length > 0 && !pocket && <div className="extras-row">
      <h3>{translate("detail.people")} <small>{translate(strip.some((person) => person.id != null) ? "person.hint" : "detail.peopleHint")}</small></h3>
      <ExtrasStrip>{strip.map((person, index) => <button type="button" className="person" key={`${person.name}:${person.role}:${index}`}
        title={translate(person.id != null ? "person.label" : "detail.searchPerson", { name: person.name })} onClick={() => {
          const target = { name: person.name, ...(person.id != null ? { id: person.id } : {}) };
          if (titleName) actions.searchPerson(target, titleName);
          else actions.searchPerson(target);
        }}>
        <PersonCard person={person}/>
      </button>)}</ExtrasStrip>
    </div>}
    {videos.length > 0 && <div className="extras-row">
      <h3>{translate("detail.videos")}</h3>
      <ExtrasStrip>{videos.map((video) => <button type="button" className="detail-video" key={video.key}
        onClick={() => openVideo(video)}>
        <span className="thumb">{video.thumbnail ? <NearImage src={video.thumbnail} alt="" onError={hideBroken}/> : null}<Play/></span>
        <strong>{video.name}</strong>
        <small>{translate(`detail.video.${video.kind}`)}</small>
      </button>)}</ExtrasStrip>
    </div>}
    {filmSeries && seriesParts.length > 0 && <FilmSeriesRow
      series={filmSeries}
      {...(actions.downloadFilmSeries && currentTitle ? { onDownload: () => actions.downloadFilmSeries!({ id: currentTitle.id, series: filmSeries }) } : {})}
      onOpen={(target) => remoteFirst ? actions.openTitle(target, { remoteFirst }) : actions.openTitle(target)}
    />}
    {related.length > 0 && <div className={`extras-row${extras?.relatedShape ? ` related-${extras.relatedShape}` : ""}`}>
      {relatedHeading}
      <ExtrasStrip>
        {related.map((title) => <RelatedTile key={`${title.type}:${title.id}`} title={title} onOpen={(target) => remoteFirst ? actions.openTitle(target, { remoteFirst }) : actions.openTitle(target)}/>)}
        {openRelatedRow && <button type="button" className="related row-show-all" onClick={openRelatedRow}>
          <span className="related-art">{translate("detail.row.showAll")}</span>
        </button>}
      </ExtrasStrip>
    </div>}
    {rows.map((row, index) => <AddonRow key={`${currentTitle?.type ?? ""}:${currentTitle?.id ?? ""}:${row.kind}:${row.name}:${index}`} row={row} currentTitle={currentTitle} remoteFirst={remoteFirst}/>)}
  </section>;
}

const ROW_AHEAD = "800px 0px";

function AddonRow({ row, currentTitle, remoteFirst }: {
  row: TitleRow;
  currentTitle?: Pick<RelatedTitle, "type" | "id">;
  remoteFirst: boolean;
}) {
  const { t: translate } = useI18n();
  const actions = useContext(TitleExtrasActions);
  const placeholder = useRef<HTMLDivElement>(null);
  const [items, setItems] = useState<RelatedTitle[]>(row.items);
  const [shape, setShape] = useState<TitleRow["shape"]>(row.shape);
  const [state, setState] = useState<"idle" | "ready" | "failed">(
    row.items.length > 0 ? "ready" : row.more ? "idle" : "failed",
  );
  const [visible, setVisible] = useState(false);
  const lazy = state === "idle";
  const currentKey = currentTitle ? `${currentTitle.type}:${currentTitle.id}` : undefined;

  useEffect(() => {
    if (state !== "idle") return;
    const node = placeholder.current;
    if (!node || typeof IntersectionObserver === "undefined") {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      observer.disconnect();
      setVisible(true);
    }, { rootMargin: ROW_AHEAD });
    observer.observe(node);
    return () => observer.disconnect();
  }, [state]);

  useEffect(() => {
    if (!visible || state !== "idle" || !row.more) return;
    const controller = new AbortController();
    void api.catalogPage(row.more.addon, row.more.type, row.more.catalog, row.more.extra, 0, controller.signal)
      .then((answer) => {
        if (controller.signal.aborted) return;
        const loaded: RelatedTitle[] = [];
        for (const meta of answer) {
          const title = relatedTitleFromMeta(meta);
          if (!title || `${title.type}:${title.id}` === currentKey) continue;
          if (loaded.some((other) => other.type === title.type && other.id === title.id)) continue;
          loaded.push(title);
          if (loaded.length === 20) break;
        }
        setItems(loaded);
        setShape(row.shape ?? sharedPosterShape(answer));
        setState(loaded.length ? "ready" : "failed");
      })
      .catch(() => {
        if (!controller.signal.aborted) setState("failed");
      });
    return () => controller.abort();
  }, [visible, state, row.more, row.shape, currentKey]);

  if (state === "failed") return null;
  const openRow = () => currentTitle ? actions.openRow(row, currentTitle) : actions.openRow(row);
  // The end tile sits past a full strip, so the heading carries the same way in, as Home rows do.
  const title = <h3>{addonRowHeading(row)}</h3>;
  const heading = row.more ? <div className="extras-row-head">
    {title}
    <button type="button" className="resume-show-all row-head-show-all" onClick={openRow}>{translate("detail.row.showAll")}<ChevronRight aria-hidden="true"/></button>
  </div> : title;
  if (lazy) return <div ref={placeholder} className={`extras-row addon-row${shape ? ` related-${shape}` : ""}`}>
    {heading}
    <div className="extras-strip" aria-hidden="true"/>
  </div>;
  return <div className={`extras-row addon-row${shape ? ` related-${shape}` : ""}`}>
    {heading}
    <ExtrasStrip>
      {items.map((title) => <RelatedTile
        key={`${title.type}:${title.id}`}
        title={title}
        onOpen={(target) => remoteFirst ? actions.openTitle(target, { remoteFirst }) : actions.openTitle(target)}
      />)}
      {row.more && <button type="button" className="related row-show-all" onClick={openRow}>
        <span className="related-art">{translate("detail.row.showAll")}</span>
      </button>}
    </ExtrasStrip>
  </div>;
}

function FilmSeriesRow({ series, onOpen, onDownload }: {
  series: FilmSeries;
  onOpen: (title: TitleExtrasTarget) => void;
  onDownload?: () => void;
}) {
  const missing = series.parts.filter((part) => part.downloadable).length;
  const title = <h3>{t("filmSeries.title")} <small>{series.name}</small></h3>;
  return <div className="extras-row film-series">
    {onDownload && missing > 0 ? <div className="extras-row-head">
      {title}
      <button type="button" className="resume-show-all row-head-show-all film-series-get" onClick={onDownload}>
        <Download aria-hidden="true"/>{t("filmSeries.downloadMissing", { count: missing })}
      </button>
    </div> : title}
    <ExtrasStrip>{series.parts.map((part) => <FilmSeriesTile key={part.tmdbId} part={part} onOpen={onOpen}/>)}</ExtrasStrip>
  </div>;
}

/** Known kinds keep their own phrase. Any other token is one shared remote label, in list order. */
function filmSeriesAvailability(available: readonly string[]): string {
  const labels: string[] = [];
  let remote = false;
  for (const kind of available) {
    if (kind === "local" || kind === "jellyfin" || kind === "emby" || kind === "plex") labels.push(t(`filmSeries.${kind}`));
    else if (!remote) {
      labels.push(t("filmSeries.remote"));
      remote = true;
    }
  }
  return labels.join(", ");
}

function FilmSeriesTile({ part, onOpen }: {
  part: FilmSeriesPart;
  onOpen: (title: TitleExtrasTarget) => void;
}) {
  const available = filmSeriesAvailability(part.available);
  // A download comes first: the library lists a film from the moment one source of it is queued.
  // Then a confirmed copy: one server that could not be asked must not hide the library.
  const state = part.download ? { text: filmSeriesReason(part), kind: "on-the-way" }
    : available ? { text: available, kind: "available" }
      : !part.released ? { text: t("filmSeries.unreleased"), kind: "" }
        : part.availabilityUnknown ? { text: t("filmSeries.unknown"), kind: "unknown" }
          : { text: t("filmSeries.missing"), kind: "missing" };
  const meta = [part.current ? t("filmSeries.current") : "", part.year ?? ""].filter(Boolean).join(" · ");
  const content = <>
    <span className="related-art">{part.poster ? <NearImage src={part.poster} alt="" onError={hideBroken}/> : part.name}</span>
    <strong>{part.name}</strong>
    {meta ? <small className="film-series-meta">{meta}</small> : null}
    <small className={`state ${state.kind}`.trim()}>{state.text}</small>
    {!part.id && !part.current && !part.availabilityUnknown ? <small className="state">{t("filmSeries.noId")}</small> : null}
    {part.watched ? <small className="state watched">{t("filmSeries.watched")}</small> : null}
  </>;
  const className = `related film-series-part${part.current ? " current" : ""}`;
  if (part.current) return <div className={className} aria-current="true">{content}</div>;
  const open = () => {
    if (!part.id) return;
    const title = { type: "movie" as const, id: part.id, name: part.name, poster: part.poster };
    onOpen(title);
  };
  return <button type="button" className={className} disabled={!part.id} onClick={open}>{content}</button>;
}

function RelatedTile({ title, onOpen }: { title: RelatedTitle; onOpen: (title: TitleExtrasTarget) => void }) {
  return <button type="button" className="related" onClick={() => onOpen({ type: title.type, id: title.id, name: title.name, poster: title.poster })}>
    <span className="related-art">{title.poster ? <NearImage src={title.poster} alt="" onError={hideBroken}/> : title.name}</span>
    <strong>{title.name}</strong>
    {title.year ? <small>{title.year}</small> : null}
    {title.inLibrary ? <small className="in-library">{t("detail.inLibrary")}</small> : null}
  </button>;
}
