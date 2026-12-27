import { RefreshCw, Trash2 } from "lucide-react";
import { askConfirm } from "./confirm-dialog";
import { bytes } from "./download-format";
import { serverText, t } from "./i18n";
import { dropFromPocket, keepInPocket, type PocketTitle } from "./pocket";

const WORDS = {
  waiting: "downloads.pocket.waiting", loading: "downloads.device.state.running", checking: "downloads.status.checking",
  ready: "downloads.pocket.ready", failed: "downloads.status.failed",
} as const;
const LOOK = { waiting: "queued", loading: "downloading", checking: "checking", ready: "completed", failed: "failed" } as const;

/** The films this phone or tablet keeps in the app: the place a saved one is found, watched arriving and removed. */
export function PocketSection({ titles, onReveal }: { titles: readonly PocketTitle[]; onReveal: (path: string) => void }) {
  if (!titles.length) return null;
  const kept = titles.reduce((sum, title) => sum + (title.state === "ready" ? title.size ?? 0 : 0), 0);
  const remove = async (title: PocketTitle) => {
    if (title.state === "ready" && !await askConfirm(t("downloads.pocket.removeConfirm", { title: title.name }), t("common.remove"))) return;
    dropFromPocket(title.id);
  };
  return <section id="dl-pocket" className="dl-section dl-section-device" aria-labelledby="dl-heading-pocket">
    <div className="dl-sec-head">
      <h2 id="dl-heading-pocket"><span className="dl-dot"/><span>{t("downloads.section.pocket")}</span><span className="dl-count">{titles.length}</span></h2>
      <span className="dl-spacer"/>
      {kept > 0 && <span className="dl-kept">{bytes(kept)}</span>}
    </div>
    <div className="dl-section-body">
      {titles.map((title) => {
        const look = LOOK[title.state], coming = title.state === "loading";
        const size = coming && title.size ? t("downloads.row.ofTotal", { received: bytes(title.received), total: bytes(title.size) })
          : bytes(coming ? title.received : title.size ?? 0);
        const share = title.state === "ready" || title.state === "checking" ? 100 : title.size ? Math.min(100, title.received / title.size * 100) : 0;
        const bar = <div className={`dl-bar${coming && !title.size ? " indeterminate" : ""}`}><i style={coming && !title.size ? undefined : { width: `${share}%` }}/></div>;
        const pill = <span className={`dl-pill st-${look}`}>{t(WORDS[title.state])}</span>;
        return <div className="dl-row dl-device-row" data-id={title.id} data-status={look} data-kind="pocket" key={title.id}>
          <div className="dl-title">
            <div className="dl-title-text">
              <div className="dl-name"><button type="button" className="link-button job-link" title={t("downloads.showInLibrary")} onClick={() => onReveal(title.path)}>{title.name}</button></div>
              {title.state === "failed" && <small className="dl-sub err">{serverText(title.reason, t("err.downloadIncomplete"))}</small>}
            </div>
          </div>
          <div className="dl-cell-status">{pill}</div>
          <div className="dl-metric"><span>{size}</span>{bar}</div>
          <div className="dl-speed"/>
          <div className="dl-mobile-meta"><div className="dl-mobile-line">{pill}<span className="dl-mobile-text">{size}</span></div>{bar}</div>
          <div className="dl-cell-menu dl-pair">
            {title.state === "failed" && <button type="button" className="dl-menu-btn" title={t("downloads.retry")} aria-label={t("downloads.retry")} onClick={() => keepInPocket(title.path)}><RefreshCw aria-hidden="true"/></button>}
            <button type="button" className="dl-stop" title={t("downloads.pocket.remove")} aria-label={t("downloads.pocket.remove")} onClick={() => void remove(title)}><Trash2 aria-hidden="true"/></button>
          </div>
        </div>;
      })}
    </div>
  </section>;
}
