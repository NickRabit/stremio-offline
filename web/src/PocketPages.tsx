import "./pocket-pages.css";
import { localeTag, t } from "./i18n";
import type { PocketHere } from "./types";

const pocketWhen = (syncedAt: string): string | undefined => {
  const time = Date.parse(syncedAt);
  if (Number.isNaN(time)) return undefined;
  return new Intl.DateTimeFormat(localeTag(), {
    day: "numeric", month: "long", hour: "2-digit", minute: "2-digit",
  }).format(new Date(time));
};

export function PocketCopyNotice({ syncedAt }: { syncedAt?: string }) {
  const when = syncedAt ? pocketWhen(syncedAt) : undefined;
  if (syncedAt && !when) return null;
  const words = when ? t("pocket.asOf", { when }) : t("pocket.notCopied");
  return <p className="pocket-copy">{words}</p>;
}

export function pocketMatchedText(syncedAt: string | null | undefined): string | undefined {
  if (syncedAt === undefined) return undefined;
  if (syncedAt === null) return t("downloads.pocket.neverMatched");
  const when = pocketWhen(syncedAt);
  return when ? t("downloads.pocket.matched", { when }) : undefined;
}

export const episodesHere = (here?: PocketHere): string | undefined =>
  here?.folder && here.episodes !== undefined ? t("pocket.episodesHere", { count: here.episodes }) : undefined;
