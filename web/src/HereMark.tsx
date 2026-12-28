import { Smartphone } from "lucide-react";
import { useSyncExternalStore } from "react";
import { inDevice, serverPath, withoutServer } from "./device-library";
import { t } from "./i18n";
import { hereNow, onPocketChange, type HereIndex } from "./pocket";
import type { HomeCard } from "../../server/src/home";

export interface HereSubject { path?: string; type?: string; id?: string; season?: number; episode?: number; remote?: string }

const isHere = (here: HereIndex, { path, type, id, season, episode, remote }: HereSubject): boolean =>
  path !== undefined && here.has(`path:${serverPath(path)}`)
  || remote !== undefined && here.has(`remote:${remote}`)
  || Boolean(type && id) && here.has(`title:${type}:${id}${season !== undefined && episode !== undefined ? `:${season}:${episode}` : ""}`);

/** Says on a tile that the film, or some of a show, is in this phone or tablet. */
export function HereMark(subject: HereSubject) {
  // A tile is drawn again only when the answer about it changes, not with every megabyte that comes.
  const here = useSyncExternalStore(onPocketChange, () => isHere(hereNow(), subject), () => false);
  if (!here || withoutServer() || inDevice(subject.path)) return null;
  const words = t("downloads.section.pocket");
  return <i className="here-mark" role="img" title={words} aria-label={words}><Smartphone aria-hidden="true"/></i>;
}

export function hereOf(card: HomeCard): HereSubject {
  switch (card.kind) {
    case "remote": return { remote: `${card.libraryId}/${card.itemId}`, ...card.identity, season: card.season, episode: card.episode };
    case "resume-file": return { path: card.path, ...card.identity, season: card.season, episode: card.episode };
    case "resume-catalogue": return { path: card.path, type: card.type, id: card.id, season: card.season, episode: card.episode };
    case "favorite": case "tonight": return { path: card.path, ...card.title };
    case "completed": case "recent": case "confirm": return { path: card.path };
    case "episode": return { type: card.type, id: card.metaId, season: card.season, episode: card.episode };
    case "favorite-catalogue": case "discovery": case "list-title": return { type: card.type, id: card.id };
  }
}
