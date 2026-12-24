import { PackagePlus, Plus, RectangleHorizontal, RectangleVertical } from "lucide-react";
import { useEffect, useRef } from "react";
import { t } from "./i18n";
import type { TileShape } from "./types";

/** `secondary` marks a destination the compact navigation folds into More; CSS hides it there
 *  and every wider layout keeps showing it as it always has. */
export function Nav({ icon, label, active, badge, secondary, onClick }: { icon: React.ReactNode; label: string; active: boolean; badge?: number; secondary?: boolean; onClick: () => void }) { return <button className={`${active ? " active" : ""}${secondary ? " nav-secondary" : ""}`.trim()} title={label} aria-label={label} onClick={onClick}>{icon}<span>{label}</span>{badge != null && badge > 0 && <b aria-hidden="true">{badge}</b>}</button>; }

export function Empty({ icon, title, text, onRetry, action }: { icon: React.ReactNode; title: string; text?: string; onRetry?: () => void; action?: { label: string; run: () => void } }) {
  return <div className="empty"><i>{icon}</i><h3>{title}</h3>{text && <p>{text}</p>}{onRetry && <button type="button" onClick={onRetry}>{t("common.retry")}</button>}{action && <button type="button" onClick={action.run}>{action.label}</button>}</div>;
}
export function Onboarding({ onOpen }: { onOpen: () => void }) { return <div className="panel onboarding"><i><PackagePlus/></i><h2>{t("onboarding.title")}</h2><p>{t("onboarding.text")}</p><button className="primary" onClick={onOpen}><Plus/> {t("onboarding.action")}</button></div>; }

/** The end of a paged grid: asks for the next page as it comes near, once for every length of the
 *  list, so a page that failed waits for the button instead of being asked for again and again. */
export function LoadMore({ count, busy, loading, onLoad }: { count: number; busy: boolean; loading: boolean; onLoad: () => void }) {
  const end = useRef<HTMLDivElement>(null);
  const asked = useRef(-1);
  const load = useRef(onLoad);
  load.current = onLoad;
  useEffect(() => {
    if (busy || asked.current === count || !end.current || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      observer.disconnect();
      asked.current = count;
      load.current();
    }, { rootMargin: "600px" });
    observer.observe(end.current);
    return () => observer.disconnect();
  }, [count, busy]);
  return <div className="load-more" ref={end}>{loading ? <span>{t("common.loadingMore")}</span> : <button onClick={onLoad}>{t("common.loadMore")}</button>}</div>;
}

/** The poster/landscape switch the overview sections share. It drives the one persisted library
 *  shape, so Continue watching, Favourites and Following stay in step through navigation. */
export function ShapeToggle({ shape, onToggle }: { shape: TileShape; onToggle: () => void }) {
  return <button className="shape-toggle" title={t(shape === "wide" ? "library.shapePoster" : "library.shapeWide")} aria-pressed={shape === "wide"} onClick={onToggle}>{shape === "wide" ? <RectangleVertical/> : <RectangleHorizontal/>}</button>;
}
