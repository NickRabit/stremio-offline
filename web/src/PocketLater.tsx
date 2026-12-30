import { useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useDialogFocus } from "./dialog-focus";
import { useDialogViewport } from "./dialog-viewport";
import { Download, X } from "lucide-react";
import { serverText, t } from "./i18n";
import { cancelPocketTitles, isComing, keepInPocket } from "./pocket";
import { laterEpisode, type LaterShow, type PocketLaterState } from "./pocket-later";

/** What a card says about a film that is not in this device. */
export function pocketLaterCaption(later: PocketLaterState | undefined): string {
  if (later?.waiting) {
    const state = later.titles.find((title) => title.state === "loading" || title.state === "checking")?.state;
    return t(state === "checking" ? "downloads.status.checking" : state ? "downloads.device.state.running" : "pocket.waitsForServer");
  }
  const failed = later?.titles.find((title) => title.state === "failed");
  return failed ? serverText(failed.reason, t("err.downloadIncomplete")) : t("pocket.notSaved");
}

/** The one action of a film that is not in this device: to come when the server is back, or not after all. */
export function PocketLaterAction({ later, onDone }: { later: PocketLaterState; onDone: () => void }) {
  const { request, titles, waiting } = later;
  if (!request) return null;
  return waiting
    ? <button type="button" onClick={() => { onDone(); void cancelPocketTitles(titles.filter(isComing)); }}><X/> {t("common.cancel")}</button>
    : <button type="button" onClick={() => { onDone(); keepInPocket([request]); }}><Download/> {t("pocket.later")}</button>;
}

export function EpisodeLaterDialog({ show, close }: { show: LaterShow; close: () => void }) {
  const overlay = useRef<HTMLDivElement>(null);
  useDialogViewport(overlay);
  useDialogFocus(overlay, close);
  const [season, setSeason] = useState(show.episodes[0].season);
  const [chosen, setChosen] = useState("");
  const request = laterEpisode(show, chosen);
  return createPortal(<div ref={overlay} tabIndex={-1} className="identify-overlay" role="dialog" aria-modal="true"
    aria-label={show.name} onClick={(event) => { if (event.target === event.currentTarget) close(); }}>
    <div className="panel identify-card dialog-split list-keep-card">
      <div className="identify-head"><h2>{show.name}</h2>
        <button type="button" className="icon-button" aria-label={t("common.close")} onClick={close}><X/></button>
      </div>
      <div className="dialog-body">
        <p className="identify-hint">{t("pocket.cachedEpisodes")}</p>
        <div className="bulk-language-grid">
          <label><span>{t("episodes.season")}</span>
            <select value={season} onChange={(event) => { setSeason(Number(event.target.value)); setChosen(""); }}>
              {[...new Set(show.episodes.map((row) => row.season))].map((n) =>
                <option key={n} value={n}>{n === 0 ? t("episodes.specials") : t("episodes.seasonNumber", { season: n })}</option>)}
            </select>
          </label>
          <label><span>{t("episodes.one")}</span>
            <select value={chosen} onChange={(event) => setChosen(event.target.value)}>
              <option value="">{t("pocket.pickEpisode")}</option>
              {show.episodes.filter((row) => row.season === season).map(({ episode, videoId }) =>
                <option key={videoId} value={videoId}>{t("mediaServer.episodeLabel", { season, episode })}</option>)}
            </select>
          </label>
        </div>
      </div>
      <footer className="dialog-foot dialog-foot-pair">
        <button type="button" onClick={close}>{t("common.cancel")}</button>
        <button type="button" className="primary" disabled={!request} onClick={() => {
          if (request) { keepInPocket([request]); close(); }
        }}>{t("bulk.add")}</button>
      </footer>
    </div>
  </div>, document.body);
}
