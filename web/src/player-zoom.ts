import { localeTag } from "./i18n";

const KEY = "player-zoom";

/** The picture zoom steps in percent: off at 100, then 5 at a time up to 150, as on the television. */
export const ZOOMS = [100, 105, 110, 115, 120, 125, 130, 135, 140, 145, 150] as const;
export type Zoom = typeof ZOOMS[number];

/** A supported step, or 100 (off) for anything else. */
export function parseZoom(value: unknown): Zoom {
  if (typeof value !== "number" && typeof value !== "string") return 100;
  const parsed = Number(value);
  return (ZOOMS as readonly number[]).includes(parsed) ? parsed as Zoom : 100;
}

/** The zoom this browser keeps; it is a property of the screen, so it is per device, not per account. */
export function readZoom(): Zoom {
  try { return parseZoom(localStorage.getItem(KEY)); }
  catch { return 100; }
}

export function writeZoom(value: Zoom): void {
  try {
    if (value === 100) localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, String(value));
  } catch { /* storage may be unavailable */ }
}

/** A step as the viewer's language writes a percentage, "120 %" or "120%". */
export function formatZoom(zoom: Zoom): string {
  return new Intl.NumberFormat(localeTag(), { style: "percent", maximumFractionDigits: 0 }).format(zoom / 100);
}
