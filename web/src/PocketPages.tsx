import "./pocket-pages.css";
import { localeTag, t } from "./i18n";
import type { PocketHere } from "./types";

export function PocketCopyNotice({ syncedAt }: { syncedAt?: string }) {
  if (syncedAt && Number.isNaN(Date.parse(syncedAt))) return null;
  const words = syncedAt
    ? t("pocket.asOf", {
      when: new Intl.DateTimeFormat(localeTag(), {
        day: "numeric", month: "long", hour: "2-digit", minute: "2-digit",
      }).format(new Date(syncedAt)),
    })
    : t("pocket.notCopied");
  return <p className="pocket-copy">{words}</p>;
}

export const episodesHere = (here?: PocketHere): string | undefined =>
  here?.folder && here.episodes !== undefined ? t("pocket.episodesHere", { count: here.episodes }) : undefined;
