import { createContext, useContext, useEffect, useMemo, useRef, useState } from "react";
import { CalendarDays, ListFilter, ListVideo, Luggage, X } from "lucide-react";
import { api, describeError } from "./api";
import { useDialogFocus } from "./dialog-focus";
import { useDialogViewport } from "./dialog-viewport";
import { bytes as sizeText } from "./download-format";
import { t, useI18n } from "./i18n";
import { isKept, packTrip, usePocket, usePocketNetwork } from "./pocket";
import { resolveSourceProfile, usableDeviceProfile } from "./SeriesDownloadDialog";
import { profileSummary, sourceProfileName } from "./source-profile-copy";
import { chosenUnits, fillTrip, gigabytes, rowKey, tripRows, tripSum, tripTimeOf, type Trip, type TripChoice, type TripOffer } from "./trip";
import type { SourceProfile } from "./types";

export interface TripLimits { hours: string; limit: string; until: string; chosen?: string }
export const TripNavigation = createContext<{
  limits?: TripLimits;
  browse: (limits: TripLimits) => void;
  clear: () => void;
} | null>(null);

const HOURS = 8;
const LIMIT = 40;

/** What to take: hours, gigabytes, the day of the return and the titles themselves. With a trip it adds to it. */
export function TripDialog({ trip, profiles, preferredProfileId, onClose }: {
  trip: Trip | null;
  /** The rules that choose a source, null until they are known. */
  profiles: readonly SourceProfile[] | null;
  preferredProfileId?: string;
  onClose: () => void;
}) {
  useI18n();
  const overlay = useRef<HTMLDivElement>(null);
  useDialogViewport(overlay);
  const navigation = useContext(TripNavigation);
  const draft = trip ? undefined : navigation?.limits;
  const close = () => { navigation?.clear(); onClose(); };
  useDialogFocus(overlay, close);
  const titles = usePocket(), free = usePocketNetwork()?.free;
  const [packed] = useState(() => tripSum(trip));
  const room = free === undefined ? undefined : Math.floor((free + packed.bytes) / gigabytes(1));
  const [hours, setHours] = useState(() => draft?.hours ?? String(trip ? Math.floor(packed.minutes / 60) : HOURS));
  const [limit, setLimit] = useState(() => draft?.limit ?? String(trip ? Math.round(trip.bytes / gigabytes(1)) : Math.max(1, Math.min(LIMIT, room ?? LIMIT))));
  const [until, setUntil] = useState(draft?.until ?? trip?.until ?? "");
  const [chosen, setChosen] = useState(draft?.chosen);
  const [answer, setAnswer] = useState<{ profileId: string | undefined; offer: TripOffer }>();
  const [error, setError] = useState("");
  const [asked, setAsked] = useState(0);
  const [mine, setMine] = useState<TripChoice>();
  const offered = (profiles ?? []).filter(usableDeviceProfile);
  const profile = resolveSourceProfile(offered, chosen ?? preferredProfileId, false, "downloadToDevice");
  const known = profiles !== null, profileId = profile?.id;
  // The answer names the rules it was made with, so one for other rules is not packed.
  const offer = answer?.profileId === profileId ? answer?.offer : undefined;
  useEffect(() => {
    if (!known) return;
    const stop = new AbortController();
    setError("");
    api.deviceTrip(profileId, stop.signal).then((offer) => { if (!stop.signal.aborted) setAnswer({ profileId, offer }); }, (problem: unknown) => { if (!stop.signal.aborted) setError(describeError(problem)); });
    return () => stop.abort();
  }, [known, profileId, asked]);

  // What came into the device while the dialog is open changes nothing in it.
  const here = useRef(titles).current;
  const rows = useMemo(() => offer ? tripRows(offer, profile, trip, (title, episode) => title.ids.some((id) => isKept(here,
    episode ? { type: "series", id, season: episode.season, episode: episode.episode } : { type: "movie", id }))
    || Boolean((episode ?? title).path && isKept(here, { path: (episode ?? title).path! }))) : [], [offer, profile, trip, here]);
  const wantedMinutes = Math.max(0, Number(hours) || 0) * 60, wantedBytes = gigabytes(Math.max(0, Number(limit) || 0));
  const filled = useMemo(() => fillTrip(rows, wantedMinutes - packed.minutes, wantedBytes - packed.bytes), [rows, wantedMinutes, wantedBytes, packed]);
  const choice = mine ?? filled;
  const units = chosenUnits(rows, choice);
  const minutes = packed.minutes + units.reduce((sum, unit) => sum + unit.minutes, 0);
  const size = packed.bytes + units.reduce((sum, unit) => sum + unit.bytes, 0);
  const short = !mine && minutes < wantedMinutes && units.length < rows.reduce((sum, row) => sum + row.units.length, 0);
  const time = tripTimeOf(minutes, units.some((unit) => unit.vague));
  const sum = size ? t("trip.sum", { time, size: sizeText(size) }) : `${time}.`;
  const take = (key: string, count: number) => setMine(new Map(choice).set(key, count));
  const title = t(trip ? "trip.change" : "trip.pack");
  const save = () => {
    packTrip({ bytes: wantedBytes, ...(until ? { until } : {}), items: units.map((unit) => unit.request) });
    close();
  };
  const today = new Date();
  const first = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
  return <div ref={overlay} tabIndex={-1} className="identify-overlay" role="dialog" aria-modal="true" aria-label={title}
    onClick={(event) => { if (event.target === event.currentTarget) close(); }}>
    <div className="panel identify-card dialog-split trip-card">
      <div className="identify-head">
        <h2>{title}</h2>
        <button type="button" className="icon-button" aria-label={t("common.close")} title={t("common.close")} onClick={close}><X/></button>
      </div>
      <div className="dialog-body">
        <p className="identify-hint">{t("trip.hint")}</p>
        <section className="bulk-section">
          <div className="bulk-section-head"><Luggage/><div><h3>{t("trip.howMuch")}</h3></div></div>
          <div className="trip-fields">
            <label><span>{t("trip.hoursLabel")}</span><input type="number" inputMode="numeric" min={1} max={300} value={hours} onChange={(event) => setHours(event.target.value)}/></label>
            <label><span>{t("trip.limitLabel")}</span><input type="number" inputMode="numeric" min={1} max={2000} value={limit} onChange={(event) => setLimit(event.target.value)}/></label>
            <label><span>{t("trip.untilLabel")}</span><span className="trip-day"><input type="date" min={first} value={until} onChange={(event) => setUntil(event.target.value)}/><CalendarDays aria-hidden="true"/></span></label>
          </div>
          {room !== undefined && Number(limit) > room && <p className="identify-hint warn">{t("trip.noRoom", { size: sizeText(gigabytes(Math.max(0, room))) })}</p>}
        </section>
        {offered.length > 0 && <section className="bulk-section">
          <div className="bulk-section-head"><ListFilter/><div><h3>{t("rules.title")}</h3></div></div>
          <div className="bulk-language-grid"><label>
            <select aria-label={t("rules.title")} value={profile?.id} onChange={(event) => setChosen(event.target.value)}>
              {offered.map((candidate) => <option key={candidate.id} value={candidate.id}>{sourceProfileName(candidate.nameKey, candidate.name)}</option>)}
            </select></label></div>
          {profile && <p className="identify-hint">{profileSummary(profile, "movie")}</p>}
        </section>}
        <section className="bulk-section">
          <div className="bulk-section-head"><ListVideo/><div><h3>{t("trip.titles")}</h3></div>
            {mine && <button type="button" className="link-button" onClick={() => setMine(undefined)}>{t("trip.again")}</button>}</div>
          {offer?.partial && <p className="identify-hint">{t("trip.partial")}</p>}
          {error ? <p className="login-error" role="alert">{error} <button type="button" className="link-button" onClick={() => setAsked((count) => count + 1)}>{t("common.retry")}</button></p>
            : !offer ? <p className="identify-hint" role="status">{t("trip.looking")}</p>
              : !rows.length && <p className="identify-hint">{t("trip.nothing")}{" "}
                {!trip && navigation && !offer.partial && <button type="button" className="link-button" onClick={() => {
                  onClose();
                  navigation.browse({ hours, limit, until, chosen });
                }}>{t("nav.catalog")}</button>}
              </p>}
          <ul className="trip-titles">{rows.map((row) => {
            const key = rowKey(row), count = choice.get(key) ?? 0, taken = row.units.slice(0, Math.max(1, count));
            const cost = taken.reduce((sum, unit) => sum + unit.bytes, 0), about = taken.some((unit) => unit.guessed);
            return <li key={key} className={count ? "selected" : ""}>
              <label className="trip-title">
                <input type="checkbox" checked={count > 0} onChange={(event) => take(key, event.target.checked ? row.title.type === "movie" ? 1 : Math.min(3, row.units.length) : 0)}/>
                {row.title.poster ? <img src={row.title.poster} alt="" loading="lazy"/> : <span className="trip-poster"/>}
                <span><strong>{row.title.title}</strong>
                  <small>{[tripTimeOf(taken.reduce((sum, unit) => sum + unit.minutes, 0), taken.some((unit) => unit.vague)),
                    taken.every((unit) => unit.here) ? t("trip.here") : about ? t("trip.about", { size: sizeText(cost) }) : sizeText(cost)].join(" · ")}</small></span>
              </label>
              {row.title.type === "series" && count > 0 && <select aria-label={t("trip.episodesOf", { title: row.title.title })} value={count} onChange={(event) => take(key, Number(event.target.value))}>
                {row.units.map((unit, at) => <option key={unit.key} value={at + 1}>{t("trip.episodes", { count: at + 1 })}</option>)}
              </select>}
            </li>;
          })}</ul>
        </section>
      </div>
      <footer className="dialog-foot">
        <p className={`identify-hint${size > wantedBytes ? " warn" : ""}`} aria-live="polite">
          <strong>{sum[0]!.toUpperCase() + sum.slice(1)}</strong> {t(size > wantedBytes ? "trip.tooMuch" : short ? "trip.short" : "trip.foot")}</p>
        <button type="button" onClick={close}>{t("common.cancel")}</button>
        <button type="button" className="primary" disabled={!units.length && !trip || !wantedBytes} onClick={save}>{t(trip ? "common.save" : "trip.start")}</button>
      </footer>
    </div>
  </div>;
}
