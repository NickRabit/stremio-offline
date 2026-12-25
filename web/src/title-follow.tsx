import { createContext, useContext, useEffect } from "react";
import { Bell, BellRing, Download } from "lucide-react";
import { api } from "./api";
import { useChildMode } from "./child-mode";
import { t, useI18n } from "./i18n";
import type { FollowView, Video } from "./types";

/** The title a detail offers to follow, under the identity the catalogue knows it by. */
export interface FollowTitle {
  type: string;
  id: string;
  name: string;
  poster?: string;
  addonKey?: string;
  /** The show's episodes, when the detail holds them; the app reads them otherwise. */
  videos?: Video[];
}

export const followKey = (title: Pick<FollowTitle, "type" | "id">) => `${title.type}:${title.id}`;

export interface TitleFollowsValue {
  /** What is known about each title already asked about; `null` means nobody follows it. */
  known: Readonly<Record<string, FollowView | null>>;
  learn: (title: Pick<FollowTitle, "type" | "id">, follow: FollowView | null) => void;
  /** Asks how to follow a title nobody follows yet. */
  start: (title: FollowTitle) => void;
  /** Opens the settings of a follow that exists. */
  manage: (title: FollowTitle) => void;
}

/** The app owns the follows and both of their dialogs, so every detail shares one of each. */
export const TitleFollows = createContext<TitleFollowsValue | null>(null);

/** The Follow control of every title detail: the catalogue's panel and page, a library's own
 *  detail and a media server's. A detail says which title it shows and nothing else, so none of
 *  them can offer following differently or forget it. `offer` is false for a title that is not
 *  worth following, such as a film that can be played; one already followed still says so. */
export function FollowChip({ title, offer = title.type === "series" }: { title: FollowTitle; offer?: boolean }) {
  useI18n();
  const { child, catalogue } = useChildMode();
  const follows = useContext(TitleFollows);
  const allowed = follows !== null && (!child || catalogue);
  const { type, id } = title;
  const learn = follows?.learn;
  useEffect(() => {
    if (!allowed) return;
    let live = true;
    // A failure leaves the chip offering to follow and never blocks the detail.
    api.followByMeta(type, id).then((follow) => { if (live) learn?.({ type, id }, follow); }).catch(() => undefined);
    return () => { live = false; };
  }, [allowed, type, id]);
  if (!allowed) return null;
  const follow = follows.known[followKey(title)];
  if (follow) return <button className="follow-chip on" aria-label={t("follow.following")} title={t("follow.following")} onClick={() => follows.manage(title)}>
    <BellRing/><span className="follow-chip-label">{t("follow.following")}</span>
    {follow.autoDownload && <span className="follow-chip-download" aria-hidden="true" title={t("follow.autoOnHint")}><Download/></span>}
  </button>;
  if (!offer) return null;
  return <button className="follow-chip" aria-label={t("follow.follow")} title={t("follow.follow")} onClick={() => follows.start(title)}>
    <Bell/><span className="follow-chip-label">{t("follow.follow")}</span>
  </button>;
}
