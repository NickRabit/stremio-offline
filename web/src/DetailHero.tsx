import { useEffect, useState, type JSX, type ReactNode } from "react";
import { t } from "./i18n";

const DEFAULT_GRADIENT = "linear-gradient(90deg,#121721 25%,transparent)";

/** The cinematic wash a library detail lays over its whole surface: a readable left and bottom
 *  edge for the copy, the actions and, for a remote series, the episode list under it. */
export const LIBRARY_HERO_GRADIENT = "linear-gradient(90deg,#121721f2 0%,#121721c9 46%,#1217215e 78%,#12172122 100%),linear-gradient(0deg,#121721f2 0%,#121721b8 34%,transparent 62%)";
/** The surface a library detail keeps when there is no backdrop to put under it. */
export const LIBRARY_HERO_EMPTY_GRADIENT = "linear-gradient(160deg,#212836,#10141b)";

/**
 * The first candidate backdrop that actually loads, or nothing. A URL that 404s is skipped for
 * the next one instead of leaving the hero without artwork, and when every candidate fails the
 * hero keeps its own gradient. Only an explicit detail asks; a listing row never calls this.
 */
/** The last picture each title showed, so a title drawn again (another episode of a show) starts
 *  on it instead of on a poorer candidate. */
const shownBackdrops = new Map<string, string>();

export function useBackdrop(candidates: Array<string | undefined>, identity?: string): string | undefined {
  const list = candidates.filter((url): url is string => Boolean(url));
  const key = list.join("|");
  const remembered = identity !== undefined ? shownBackdrops.get(identity) : undefined;
  // `loaded` marks a picture the browser has actually drawn; only that one is held on to.
  const [chosen, setChosen] = useState<{ identity: string | undefined; key: string; url: string | undefined; loaded: boolean }>(
    { identity, key: remembered ? "" : key, url: remembered ?? list[0], loaded: Boolean(remembered) });
  // Within one title the picture never jumps: while a better candidate is read the one on screen
  // stays, the better one replaces it only once loaded, and a later, poorer list never demotes it.
  // A moment with no candidates at all (the next episode's metadata still on its way) keeps it too.
  const kept = identity !== undefined && chosen.identity === identity && chosen.loaded ? chosen.url : undefined;
  useEffect(() => {
    let live = true;
    if (!list.length) { setChosen({ identity, key, url: kept, loaded: kept !== undefined }); return; }
    const at = kept !== undefined ? list.indexOf(kept) : -1;
    // Only candidates ranked above the held picture are worth reading; one it does not rank stays.
    const stop = kept === undefined ? list.length : at >= 0 ? at : 0;
    if (kept === undefined) setChosen({ identity, key, url: list[0], loaded: false });
    let index = 0;
    const probe = () => {
      if (!live) return;
      if (index >= stop) { setChosen({ identity, key, url: kept, loaded: kept !== undefined }); return; }
      const url = list[index]!;
      const image = new Image();
      image.onerror = () => { if (live) { index += 1; probe(); } };
      image.onload = () => {
        if (!live) return;
        if (identity !== undefined) shownBackdrops.set(identity, url);
        setChosen({ identity, key, url, loaded: true });
      };
      image.src = url;
    };
    probe();
    return () => { live = false; };
    // Keyed on the candidate list itself: another title re-probes from the start.
  }, [key, identity]);
  if (chosen.key === key && chosen.identity === identity) return chosen.url;
  return kept ?? list[0];
}

/**
 * The backdrop band of a library detail. It has a height of its own, never the detail's, so the
 * picture neither grows nor shifts while episodes, sources or extras load below it, and it fades
 * into the page at its foot. Another picture crossfades in over the one on screen.
 */
export function DetailBackdrop({ url }: { url: string | undefined }): JSX.Element {
  const [layers, setLayers] = useState<Array<{ url: string; entering: boolean }>>(url ? [{ url, entering: false }] : []);
  useEffect(() => {
    setLayers((current) => {
      if (!url) return [];
      if (current.at(-1)?.url === url) return current;
      return [...current.slice(-1).map((layer) => ({ ...layer, entering: false })), { url, entering: true }];
    });
  }, [url]);
  return <div className="detail-backdrop" aria-hidden="true">
    {layers.map((layer) => <i key={layer.url} className={layer.entering ? "entering" : undefined}
      style={{ backgroundImage: `${LIBRARY_HERO_GRADIENT},url("${layer.url}")` }}
      onAnimationEnd={() => setLayers((current) => current.slice(-1).map((last) => ({ ...last, entering: false })))}/>)}
  </div>;
}

interface DetailHeroProps {
  /** A hero modifier, usually `series-hero`. */
  className?: string;
  /** The backdrop the provider or the catalogue gave; without one the band stays plain. */
  background?: string;
  /** The gradient laid over the backdrop; the catalogue's own is used when this is left out. */
  gradient?: string;
  /** The whole band when there is no backdrop at all, so it is never flat black. */
  emptyGradient?: string;
  /** The title block: chips, the heading, its facts and the description. */
  copy: ReactNode;
  /** A chip row of its own above that block. Drawn across the whole band, so the corner art
   *  below it cannot narrow it -- on a phone that narrowing wrapped the chips onto a second
   *  line. The catalogue's own panel puts its way into the full detail at the end of this row. */
  chips?: ReactNode;
  /** The corner art slot; a remote poster or the catalogue's gallery shortcut. */
  gallery?: ReactNode;
}

/** The one detail header: the gradient band with its title block and corner art, shared by the
 *  catalogue and a remote title so the two cannot drift apart. */
export function DetailHero({ className, background, gradient, emptyGradient, copy, chips, gallery }: DetailHeroProps) {
  const style = background
    ? { backgroundImage: `${gradient ?? DEFAULT_GRADIENT},url(${background})` }
    : emptyGradient ? { backgroundImage: emptyGradient } : undefined;
  return <div
    className={`hero${className ? ` ${className}` : ""}${gallery ? " has-gallery" : ""}${chips ? " has-chips" : ""}`}
    style={style}
  >
    {chips && <div className="detail-chips">{chips}</div>}
    <div className="detail-copy">{copy}</div>
    {gallery}
  </div>;
}

interface DetailDescriptionProps {
  /** The full text: the catalogue's overview or the provider's. */
  text?: string;
  /** True while the catalogue is still reading its metadata. */
  loading?: boolean;
  /** Rebuilds the disclosure when another title opens over it. */
  identityKey: string;
  /** What a loading description shows instead of the text. */
  skeleton?: ReactNode;
}

/** The description block the catalogue already used: a two-line preview that opens into the whole
 *  text. A remote overview reads through the same component. */
export function DetailDescription({ text, loading, identityKey, skeleton }: DetailDescriptionProps) {
  const body = loading ? skeleton : (text || t("catalog.noDescription"));
  return <div className="catalog-description" aria-busy={loading}>
    <p className="description-preview" aria-hidden={loading ? true : undefined}>{body}</p>
    <details key={identityKey}>
      <summary>{t("catalog.description")}</summary>
      <p tabIndex={0}>{body}</p>
    </details>
  </div>;
}
