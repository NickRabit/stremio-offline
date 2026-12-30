import { useContext, useState } from "react";
import { createPortal } from "react-dom";
import { ChevronRight, CircleCheck, Luggage, RefreshCw, Trash2, TriangleAlert } from "lucide-react";
import { withoutServer } from "./device-library";
import { bytes } from "./download-format";
import { localeTag, serverText, t, useI18n } from "./i18n";
import { cancelPocketTitles, endTrip, pocketTitles, removePocketTitles, retryInPocket, usePocketTrip } from "./pocket";
import { tripStanding, tripSum, tripTime, type TripItem } from "./trip";
import { TripDialog, TripNavigation } from "./TripDialog";
import type { SourceProfile } from "./types";

const WORDS = { waiting: "trip.state.waiting", loading: "downloads.device.state.running", checking: "downloads.status.checking", ready: "downloads.pocket.ready", failed: "downloads.status.failed" } as const;

const pad = (value: number) => String(value).padStart(2, "0");
const nameOf = (item: TripItem) => item.season === undefined || item.episode === undefined ? item.title
  : `${item.title} · S${pad(item.season)}E${pad(item.episode)}${item.episodeTitle ? ` · ${item.episodeTitle}` : ""}`;
const day = (words: string) => new Date(words.length === 10 ? `${words}T12:00:00` : words).toLocaleDateString(localeTag(), { dateStyle: "medium" });

/** The trip in Downloads: how much of it is here, and what to do with it after the return. */
export function TripCard({ profiles, preferredProfileId }: { profiles: readonly SourceProfile[] | null; preferredProfileId?: string }) {
  useI18n();
  const trip = usePocketTrip();
  const navigation = useContext(TripNavigation);
  const [packing, setPacking] = useState(() => Boolean(navigation?.limits)), [open, setOpen] = useState(false);
  const offline = withoutServer();
  if (trip === undefined || !trip && offline) return null;
  const dialog = packing && createPortal(<TripDialog trip={trip} profiles={profiles} preferredProfileId={preferredProfileId} onClose={() => setPacking(false)}/>, document.body);
  if (!trip) return <>
    <button type="button" className="dl-pocket-stored" onClick={() => setPacking(true)}>
      <Luggage aria-hidden="true"/>
      <span><strong>{t("trip.pack")}</strong><small>{t("trip.packHint")}</small></span>
      <ChevronRight aria-hidden="true"/>
    </button>{dialog}</>;
  const { ready, failed, all, over, app } = tripStanding(trip), sum = tripSum(trip);
  const count = trip.items.length;
  const safe = all && app === "safe";
  const words = over ? t("trip.over") : safe ? t("trip.ready") : all ? t("trip.allReady") : t("trip.readyOf", { ready, count });
  const drop = (item: TripItem) => {
    const title = pocketTitles()?.find((candidate) => candidate.id === item.download);
    if (title) void (title.state === "ready" ? removePocketTitles([title]) : cancelPocketTitles([title]));
  };
  return <div className="trip-box" data-state={over ? "over" : safe ? "ready" : failed ? "attention" : "coming"}>
    <div className="trip-head">
      {safe && !over ? <CircleCheck aria-hidden="true"/> : <Luggage aria-hidden="true"/>}
      <div>
        <h3>{trip.until ? t("trip.nameUntil", { date: day(trip.until) }) : t("trip.name")}</h3>
        <p role="status">{words}</p>
        <small>{[tripTime(sum.minutes), ...(sum.bytes ? [t("trip.used", { size: bytes(sum.bytes), limit: bytes(trip.bytes) })] : [])].join(" · ")}</small>
      </div>
    </div>
    {!all && <div className="dl-bar"><i style={{ width: `${count ? ready / count * 100 : 0}%` }}/></div>}
    {!over && failed > 0 && <p className="trip-note"><TriangleAlert aria-hidden="true"/>{t("trip.attention", { count: failed })}</p>}
    {!over && app === "ends" && <p className="trip-note"><TriangleAlert aria-hidden="true"/>{t("trip.appEnds", { date: day(trip.opensUntil!) })}</p>}
    {!over && app === "unknown" && <p className="trip-note"><TriangleAlert aria-hidden="true"/>{t("trip.appUnknown")}</p>}
    <button type="button" className="trip-more" aria-expanded={open} onClick={() => setOpen(!open)}><ChevronRight aria-hidden="true"/>{t("trip.list", { count })}</button>
    {open && <ul className="trip-items">{trip.items.map((item) => {
      const name = nameOf(item);
      return <li key={`${item.type}:${item.id}:${item.season ?? ""}:${item.episode ?? ""}`} data-state={item.state}>
        <span><strong>{name}</strong><small className={item.state === "failed" ? "err" : ""}>{item.state === "failed" ? serverText(item.reason, t("err.downloadIncomplete")) : t(WORDS[item.state])}{item.size ? ` · ${bytes(item.size)}` : ""}</small></span>
        {item.state === "failed" && item.file && !offline && <button type="button" className="dl-menu-btn" title={t("downloads.retry")} aria-label={`${t("downloads.retry")}: ${name}`} onClick={() => retryInPocket([item.file!])}><RefreshCw aria-hidden="true"/></button>}
        {item.download && <button type="button" className="dl-stop" title={t("downloads.pocket.remove")} aria-label={`${t("downloads.pocket.remove")}: ${name}`} onClick={() => drop(item)}><Trash2 aria-hidden="true"/></button>}
      </li>;
    })}</ul>}
    <div className="trip-actions">
      {!offline && <button type="button" onClick={() => setPacking(true)}>{t("trip.change")}</button>}
      <button type="button" onClick={() => void endTrip(true)}>{t("trip.keep")}</button>
      <button type="button" className={over ? "primary" : ""} onClick={() => void endTrip(false)}>{t("trip.remove")}</button>
    </div>
    {dialog}
  </div>;
}
