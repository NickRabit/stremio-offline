import { Download, X } from "lucide-react";
import { t } from "./i18n";
import { cancelPocketTitles, isComing, keepInPocket } from "./pocket";
import type { PocketLaterState } from "./pocket-later";

/** The one action of a film that is not in this device: to come when the server is back, or not after all. */
export function PocketLaterAction({ later, onDone }: { later: PocketLaterState; onDone: () => void }) {
  const { request, titles, waiting } = later;
  if (!request) return null;
  return waiting
    ? <button type="button" onClick={() => { onDone(); void cancelPocketTitles(titles.filter(isComing)); }}><X/> {t("common.cancel")}</button>
    : <button type="button" onClick={() => { onDone(); keepInPocket([request]); }}><Download/> {t("pocket.later")}</button>;
}
