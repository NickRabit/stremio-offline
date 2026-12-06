import type { ReactNode, SyntheticEvent } from "react";

export const bytes = (value?: number) => {
  if (!value) return "—";
  if (value >= 1e12 || Number((value / 1e9).toFixed(1)) >= 1000) return `${(value / 1e12).toFixed(1)} TB`;
  if (value >= 1e9 || Number((value / 1e6).toFixed(1)) >= 1000) return `${(value / 1e9).toFixed(1)} GB`;
  if (value >= 1e6 || Math.round(value / 1e3) >= 1000) return `${(value / 1e6).toFixed(1)} MB`;
  return `${Math.round(value / 1e3)} kB`;
};

/** Shared by the settings page and the sign-in card, so both look the same. */
export function SettingsSectionHead({ icon, title, text }: { icon: ReactNode; title: string; text?: string }) {
  return <div className="settings-section-head"><i>{icon}</i><span><strong>{title}</strong>{text && <small>{text}</small>}</span></div>;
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
