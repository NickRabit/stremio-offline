import { Download, X } from "lucide-react";
import { serverText, t } from "./i18n";
import { cancelPocketTitles, isComing, keepInPocket } from "./pocket";
import type { PocketLaterState } from "./pocket-later";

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
