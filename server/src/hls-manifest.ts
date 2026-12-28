import { ManifestRefused, resolveAddress } from "./dash-manifest.js";

/**
 * An HLS film whose every address leads back to this server.
 *
 * The lists of pieces are read only when the player asks for them. Each address becomes a
 * numbered entry, so the player reaches what the lists name and nothing else.
 */

const MAX_LINES = 200_000;
const MAX_PLAYLISTS = 500;
const MAX_PIECES = 200_000;

const FAIRPLAY = "com.apple.streamingkeydelivery";
const KEY = ["METHOD", "URI", "IV", "KEYFORMAT", "KEYFORMATVERSIONS"];
/** What is kept. Anything else is dropped: reports, clocks and addresses of other services. */
const KEPT: Record<string, readonly string[]> = {
  "EXT-X-STREAM-INF": ["BANDWIDTH", "AVERAGE-BANDWIDTH", "CODECS", "SUPPLEMENTAL-CODECS", "RESOLUTION", "FRAME-RATE", "VIDEO-RANGE", "HDCP-LEVEL", "AUDIO", "VIDEO", "SUBTITLES", "CLOSED-CAPTIONS"],
  "EXT-X-MEDIA": ["TYPE", "URI", "GROUP-ID", "LANGUAGE", "ASSOC-LANGUAGE", "NAME", "DEFAULT", "AUTOSELECT", "FORCED", "INSTREAM-ID", "CHARACTERISTICS", "CHANNELS"],
  "EXT-X-MAP": ["URI", "BYTERANGE"],
  "EXT-X-KEY": KEY,
  "EXT-X-SESSION-KEY": KEY,
};
const NUMBERS = new Set(["EXT-X-VERSION", "EXT-X-TARGETDURATION", "EXT-X-MEDIA-SEQUENCE", "EXT-X-DISCONTINUITY-SEQUENCE"]);
const FLAGS = new Set(["EXT-X-ENDLIST", "EXT-X-DISCONTINUITY", "EXT-X-GAP", "EXT-X-INDEPENDENT-SEGMENTS"]);
const ENDING = /\.(ts|m4s|mp4|m4v|m4a|m4f|cmf[vatm]|aac|ac3|ec3|vtt|webvtt)$/i;

interface Address { reference: string; base: string }
interface Piece extends Address { name: string }
interface Playlist extends Address { text?: Promise<string> }

function attributesOf(value: string): Map<string, string> {
  const found = new Map<string, string>();
  let rest = value;
  while (rest) {
    const match = /^\s*([A-Z0-9-]+)=("[^"]*"|[^",]*)(?:,|$)/.exec(rest);
    if (!match || found.has(match[1])) throw new ManifestRefused("The list is not valid HLS.");
    found.set(match[1], match[2]);
    rest = rest.slice(match[0].length);
  }
  return found;
}

const unquoted = (value: string | undefined) => value?.replace(/^"|"$/g, "") ?? "";

export class HlsFilm {
  readonly text: string;
  private readonly playlists: Playlist[] = [];
  private readonly pieces: Piece[] = [];

  /** `prefix` is where this server answers for the film. */
  constructor(text: string, address: string, private readonly prefix: string) {
    this.text = this.rewrite(text, address, true);
  }

  private piece(reference: string, base: string): string {
    if (this.pieces.length >= MAX_PIECES) throw new ManifestRefused("The list is too long.");
    const ending = ENDING.exec(new URL(resolveAddress(reference, base)).pathname)?.[0].toLowerCase() ?? "";
    const name = `f${ending}`;
    return `${this.prefix}/media/${this.pieces.push({ reference, base, name }) - 1}/${name}`;
  }

  private playlist(reference: string, base: string): string {
    if (this.playlists.length >= MAX_PLAYLISTS) throw new ManifestRefused("The list is too long.");
    resolveAddress(reference, base);
    return `${this.prefix}/playlist/${this.playlists.push({ reference, base }) - 1}.m3u8`;
  }

  /** The line without what the player has no use for, or nothing when none of it is kept. */
  private tag(name: string, value: string, base: string): string | undefined {
    const attributes = attributesOf(value);
    const key = KEPT[name] === KEY;
    if (key && attributes.get("METHOD") !== "NONE") {
      // The same piece may carry keys of several protections; the player has this one.
      if (unquoted(attributes.get("KEYFORMAT")).toLowerCase() !== FAIRPLAY) return undefined;
      if (!/^(?:SAMPLE-AES(?:-CTR)?|AES-128)$/.test(attributes.get("METHOD") ?? "")
        || !/^skd:\/\/[\x21\x23-\x7e]{1,2048}$/.test(unquoted(attributes.get("URI")))) throw new ManifestRefused("The list names a key that is not FairPlay.");
    }
    const kept = KEPT[name].flatMap((attribute) => {
      const given = attributes.get(attribute);
      if (given === undefined) return [];
      if (attribute === "URI") {
        if (key) return [`URI=${given}`];
        const address = unquoted(given);
        return [`URI="${name === "EXT-X-MAP" ? this.piece(address, base) : this.playlist(address, base)}"`];
      }
      return given.includes("://") || given.length > 1024 ? [] : [`${attribute}=${given}`];
    });
    return `#${name}:${kept.join(",")}`;
  }

  private rewrite(text: string, base: string, top: boolean): string {
    const lines = text.replace(/^\ufeff/, "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    if (lines[0] !== "#EXTM3U") throw new ManifestRefused("The list is not HLS.");
    if (lines.length > MAX_LINES) throw new ManifestRefused("The list is too long.");
    const master = lines.some((line) => line.startsWith("#EXT-X-STREAM-INF:"));
    if (master && !top) throw new ManifestRefused("The list is not valid HLS.");
    if (!master && !lines.includes("#EXT-X-ENDLIST")) throw new ManifestRefused("A live broadcast is not supported.");
    let keyed = false;
    let dropped = false;
    const output = lines.flatMap((line): string[] => {
      if (line.includes("{$") || /[\u0000-\u001f]/.test(line)) throw new ManifestRefused("The list is not valid HLS.");
      if (!line.startsWith("#")) return [master ? this.playlist(line, base) : this.piece(line, base)];
      const colon = line.indexOf(":");
      const name = line.slice(1, colon < 0 ? undefined : colon);
      const value = colon < 0 ? "" : line.slice(colon + 1);
      if (name === "EXTM3U" || (FLAGS.has(name) && !value)) return [`#${name}`];
      if (NUMBERS.has(name) && /^\d+$/.test(value)) return [line];
      if (name === "EXTINF") {
        const duration = value.split(",")[0].trim();
        if (!/^\d+(?:\.\d+)?$/.test(duration)) throw new ManifestRefused("The list is not valid HLS.");
        return [`#EXTINF:${duration},`];
      }
      if (name === "EXT-X-BYTERANGE" && /^\d+(?:@\d+)?$/.test(value)) return [line];
      if (name === "EXT-X-PLAYLIST-TYPE" && /^(?:VOD|EVENT)$/.test(value)) return [line];
      if (!Object.hasOwn(KEPT, name)) return [];
      const kept = this.tag(name, value, base);
      if (name === "EXT-X-KEY") { if (kept) keyed = true; else dropped = true; }
      return kept ? [kept] : [];
    });
    if (dropped && !keyed) throw new ManifestRefused("The list has no key for FairPlay.");
    return `${output.join("\n")}\n`;
  }

  /** The list behind `index`, read once however many times the player asks. */
  list(index: string, read: (address: string) => Promise<{ text: string; address: string }>): Promise<string> | undefined {
    const playlist = /^\d{1,6}$/.test(index) ? this.playlists[Number(index)] : undefined;
    if (!playlist) return undefined;
    playlist.text ??= read(resolveAddress(playlist.reference, playlist.base))
      .then(({ text, address }) => this.rewrite(text, address, false))
      .catch((error: unknown) => { playlist.text = undefined; throw error; });
    return playlist.text;
  }

  addressOf(index: string, rest: readonly string[]): string | undefined {
    const piece = /^\d{1,6}$/.test(index) ? this.pieces[Number(index)] : undefined;
    return piece && rest.length === 1 && rest[0] === piece.name ? resolveAddress(piece.reference, piece.base) : undefined;
  }
}
