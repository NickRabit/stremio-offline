import type { Meta } from "./types";

export function mergeMetaDetail(summary: Meta, detail: Meta): Meta {
  return { ...summary, ...detail, id: summary.id, type: summary.type || detail.type, name: summary.name };
}

/**
 * The two pictures the catalogue grid drew for a title, which are the ones a download carries
 * into the library: what the viewer was looking at has to be what they find afterwards.
 *
 * The catalogue row is the grid's source, so it wins over the detail the metadata answered
 * with -- those two disagree often enough for a library tile to end up showing a picture that
 * was never on screen. A row with no background of its own drew its poster in the landscape
 * tiles, so that is what the wide variant inherits.
 */
export function gridArt(summary?: Meta | null, detail?: Meta | null) {
  const poster = summary?.poster || detail?.poster;
  return { poster, background: summary?.background || poster || detail?.background };
}

/** The pictures a catalogue row hands to the title's full detail, which is opened over the grid
 *  and downloads from there. */
export function listedArt(row?: Meta | null): { poster?: string; background?: string } {
  const { poster, background } = gridArt(row);
  return { ...(poster ? { poster } : {}), ...(background ? { background } : {}) };
}

/** The pictures a download from the full detail carries. The listing it was opened from wins over
 *  the title's own metadata. A listing that knew only a poster leaves the wide picture out: the
 *  server can tell a landscape poster, which is the wide picture too, from a portrait one. */
export function detailArt(target: { poster?: string; background?: string }, detail?: Meta | null): { poster?: string; background?: string } {
  const poster = target.poster || detail?.poster;
  const background = target.background || (target.poster ? undefined : detail?.background);
  return { ...(poster ? { poster } : {}), ...(background ? { background } : {}) };
}

/** The whole gallery as the download carries it: the addresses and what each picture is, so
 *  the server can store them without a second opinion on their order. */
export function galleryPayload(images: Array<{ url: string; kind: "poster" | "background" | "logo" | "still" }>) {
  return images.map(({ url, kind }) => ({ url, kind }));
}

export function localizedDownloadTitle(summary: Meta, detail: Meta, language: string): string {
  return detail.nameLanguage === language ? detail.name : summary.name;
}
