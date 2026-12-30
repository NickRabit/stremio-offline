import { History } from "lucide-react";
import { Empty, LoadMore, ShapeToggle } from "./app-chrome";
import { useChildMode } from "./child-mode";
import { FilterTabs } from "./FilterTabs";
import { HomeCard, type HomeCardActions } from "./HomeCard";
import { t } from "./i18n";
import type { ReactNode } from "react";
import type { ResumeCard, ResumeFilter, TileShape } from "./types";

const FILTERS = [
  { value: "all", label: "resume.filterAll" },
  { value: "movies", label: "resume.filterMovies" },
  { value: "series", label: "resume.filterSeries" },
] as const satisfies ReadonlyArray<{ value: ResumeFilter; label: "resume.filterAll" | "resume.filterMovies" | "resume.filterSeries" }>;

const EMPTY = {
  all: { title: "resume.emptyAllTitle", text: "resume.emptyAllText" },
  movies: { title: "resume.emptyMoviesTitle", text: "resume.emptyMoviesText" },
  series: { title: "resume.emptySeriesTitle", text: "resume.emptySeriesText" },
} as const;

/** The one Continue watching section: the same merged cards Home's resume row draws, paged past
 *  that row's bound and filtered by the kind of title. A card opens or plays as the account chose,
 *  and the menu forgets the progress behind the card. */
export function ResumeView({ filter, onFilter, items, busy, shape, onToggleShape, keep, actions, resumePlays, hasMore, loadingMore, onLoadMore, failed, onRetry }: {
  filter: ResumeFilter;
  onFilter: (filter: ResumeFilter) => void;
  items: ResumeCard[];
  busy: boolean;
  shape: TileShape;
  onToggleShape: () => void;
  /** The button a phone app offers to keep these titles in itself. */
  keep?: ReactNode;
  actions: HomeCardActions;
  resumePlays?: boolean;
  hasMore: boolean;
  loadingMore: boolean;
  onLoadMore: () => void;
  failed?: boolean;
  onRetry?: () => void;
}) {
  const pocket = useChildMode().pocket === true;
  const empty = EMPTY[filter];
  return <div className="section-view">
    <div className="heading"><small>{t("home.eyebrow")}</small><h2>{t("resume.title")}</h2></div>
    <div className="filterbar section-filter">
      <FilterTabs label={t("resume.title")} value={filter} onChange={onFilter}
        tabs={FILTERS.map((entry) => ({ value: entry.value, label: t(entry.label) }))}/>
      <ShapeToggle shape={shape} onToggle={onToggleShape}/>
      {!pocket && keep}
    </div>
    {busy && !items.length
      ? <div className="loading">{t("common.loading")}</div>
      : failed && !items.length
        ? <Empty icon={<History/>} title={t("detail.row.failed")} onRetry={onRetry}/>
      : !items.length
        ? <Empty icon={<History/>} title={t(empty.title)} text={t(empty.text)}/>
        : <>
          <div className={`browse-grid section-grid favorites-grid tile-shape-${shape}`}>
            {items.map((card) => <HomeCard key={card.key} card={card} shape={shape} actions={actions} resumePlays={resumePlays} pocket={pocket}/>)}
          </div>
          {hasMore && <LoadMore count={items.length} busy={busy} loading={loadingMore} onLoad={onLoadMore}/>}
        </>}
  </div>;
}
