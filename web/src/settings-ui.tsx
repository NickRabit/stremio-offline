import { createContext, useContext, type ReactNode, type SyntheticEvent } from "react";
import { localeTag, t } from "./i18n";

const DECIMALS = new Map<string, Intl.NumberFormat>();
/** A number as the interface language writes it: 6.0 in English, 6,0 in Czech. */
export const decimal = (value: number, digits: number) => {
  const key = `${localeTag()}:${digits}`;
  let format = DECIMALS.get(key);
  if (!format) DECIMALS.set(key, format = new Intl.NumberFormat(localeTag(), { minimumFractionDigits: digits, maximumFractionDigits: digits, useGrouping: false }));
  return format.format(value);
};

/** The unit is held to its number: alone on the next line it belongs to nothing. */
export const bytes = (value?: number) => {
  if (!value) return "—";
  if (value >= 1e12 || Number((value / 1e9).toFixed(1)) >= 1000) return `${decimal(value / 1e12, 1)}\u00a0TB`;
  if (value >= 1e9 || Number((value / 1e6).toFixed(1)) >= 1000) return `${decimal(value / 1e9, 1)}\u00a0GB`;
  if (value >= 1e6 || Math.round(value / 1e3) >= 1000) return `${decimal(value / 1e6, 1)}\u00a0MB`;
  return `${Math.round(value / 1e3)}\u00a0kB`;
};

/** The title of the Settings section on screen. A card whose own head repeats it would print
 *  the same heading twice in a row, so such a head is left out (see `SettingsSectionHead`). */
export const SettingsSectionTitle = createContext<string | null>(null);

/** Shared by the settings page and the sign-in card, so both look the same. Under a section of
 *  the same name the head is dropped; `keepLead` keeps its text as a plain lead paragraph when
 *  that text says something the section header does not. */
export function SettingsSectionHead({ icon, title, text, keepLead = false }: { icon: ReactNode; title: string; text?: string; keepLead?: boolean }) {
  const sectionTitle = useContext(SettingsSectionTitle);
  if (sectionTitle !== null && title === sectionTitle) return keepLead && text ? <p className="settings-card-lead">{text}</p> : null;
  return <div className="settings-section-head"><i>{icon}</i><span><strong>{title}</strong>{text && <small>{text}</small>}</span></div>;
}

/** Stands in for a section whose data are not here: without it a slow or failed read leaves an
 *  empty card that says nothing and offers no way on. */
export function SettingsLoad({ failed, onRetry }: { failed: boolean; onRetry: () => void }) {
  if (!failed) return <p className="identify-hint" role="status">{t("common.loading")}</p>;
  return <div className="settings-load"><p className="identify-hint" role="alert">{t("settings.loadFailed")}</p>
    <button type="button" onClick={onRetry}>{t("common.retry")}</button></div>;
}

export function SettingControl({ title, text, children }: { title: string; text?: string; children: ReactNode }) {
  return <label className="setting-control"><span><strong>{title}</strong>{text && <small>{text}</small>}</span>{children}</label>;
}

/** How long a failed picture waits before it is asked for once more. */
export const BROKEN_RETRY_MS = 2000;

/** Artwork comes through the server; when a provider does not deliver, leave the
 *  placeholder underneath rather than a broken image icon. A first failure is often a slow or
 *  briefly unreachable provider, so the picture is asked for once more and shows if it arrives. */
export const hideBroken = (event: SyntheticEvent<HTMLImageElement>) => {
  const image = event.currentTarget;
  image.classList.add("broken");
  const source = image.getAttribute("src");
  if (!source || image.dataset.retried === source) return;
  image.dataset.retried = source;
  window.setTimeout(() => {
    if (!image.isConnected || image.getAttribute("src") !== source) return;
    image.addEventListener("load", () => image.classList.remove("broken"), { once: true });
    image.src = source;
  }, BROKEN_RETRY_MS);
};

export function Heading({ eyebrow, title }: { eyebrow: string; title: string }) {
  return <div className="heading"><small>{eyebrow}</small><h2>{title}</h2></div>;
}

export const normalizeSearchText = (value: string) =>
  value.normalize("NFD").replace(/\p{M}/gu, "").toLocaleLowerCase().trim();
