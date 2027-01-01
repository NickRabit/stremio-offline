import { Smartphone } from "lucide-react";
import { insideApp } from "./embedded";
import { t, useI18n } from "./i18n";

type Scanned = { pair: string } | { party: string };

/** Only the code goes along: the app asks its own server, which it may know at another address. */
export const appLink = (link: Scanned) => `stremio-offline://open?${new URLSearchParams(link)}`;

/** An iPad in its desktop mode says it is a Mac, but a Mac has no touch screen. */
const isApplePhoneOrTablet = () => /iPhone|iPad|iPod/.test(navigator.userAgent)
  || (navigator.userAgent.includes("Macintosh") && navigator.maxTouchPoints > 1);

/** The camera opens a scanned code in the browser. Whoever has the app goes on there by choice. */
export function OpenInApp({ link }: { link: Scanned }) {
  useI18n();
  if (insideApp() || !isApplePhoneOrTablet()) return null;
  return <a className="open-in-app" href={appLink(link)}><Smartphone/> {t("app.openIn")}</a>;
}
