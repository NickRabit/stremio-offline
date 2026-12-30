import { ManifestRefused, resolveAddress } from "./dash-manifest.js";
import type { OnlineDrm } from "./types.js";

/**
 * An HLS film whose every address leads back to this server.
 *
 * The lists of pieces are read only when the player asks for them. Each address becomes a
 * numbered entry, so the player reaches what the lists name and nothing else.
 */

const MAX_LINES = 200_000;
const MAX_PLAYLISTS = 500;
const MAX_PIECES = 200_000;
/** What one film may keep in memory, in characters read and written. */
const MAX_TEXT = 64 * 1024 * 1024;

/** How each protection names its keys in a list, and the only form of address such a key may have. */
const KEYS: Readonly<Record<OnlineDrm, { format: string; uri: RegExp; named: string }>> = {
  fairplay: { format: "com.apple.streamingkeydelivery", uri: /^skd:\/\/[\x21\x23-\x7e]{1,2048}$/, named: "FairPlay" },
  widevine: { format: "urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed", uri: /^data:text\/plain;(?:charset=UTF-16;)?base64,[A-Za-z0-9+/]{4,8192}={0,2}$/i, named: "Widevine" },
};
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
/** The codecs that make a variant one with a picture. */
const PICTURE = /(?:^|,)\s*(?:avc|hvc|hev|dva|dvh|av01|vp0?[89])/i;
const ENDING = /\.(ts|m4s|mp4|mp4a|mp4v|m4v|m4a|m4f|cmf[vatm]|aac|ac3|ec3|vtt|webvtt)$/i;

const WIDEVINE_SYSTEM = Buffer.from("edef8ba979d64acea3c827dcd51d21ed", "hex");

/** Whether an address of a key holds only what Widevine asks for the key with, never a key itself. */
function asksWidevine(uri: string): boolean {
  const data = Buffer.from(uri.slice(uri.indexOf(",") + 1), "base64");
  let at = 0;
  while (at + 32 <= data.length) {
    const size = data.readUInt32BE(at);
    const version = data[at + 8];
    const listed = version === 1 ? 4 + 16 * data.readUInt32BE(at + 28) : 0;
    if (size < 32 + listed || at + size > data.length || version > 1 || data.toString("latin1", at + 4, at + 8) !== "pssh"
      || !data.subarray(at + 12, at + 28).equals(WIDEVINE_SYSTEM) || data.readUInt32BE(at + 28 + listed) !== size - 32 - listed) return false;
    at += size;
  }
  return at > 0 && at === data.length;
}

interface Address { reference: string; base: string }
interface Piece extends Address { name: string }
interface Playlist extends Address { picture: boolean; text?: Promise<string> }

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
  private size = 0;

  /** Where this server answers for the film, as seen from its first list and from the lists that one names. */
  constructor(text: string, address: string, private prefix: string, nested = prefix, private readonly drm: OnlineDrm = "fairplay") {
    this.text = this.rewrite(text, address, true, true);
    this.prefix = nested;
  }

  /** `named` holds one list's pieces: ranges of one file have to stay ranges of one file. */
  private piece(reference: string, base: string, named: Map<string, string>): string {
    const address = resolveAddress(reference, base);
    const known = named.get(address);
    if (known) return known;
    if (this.pieces.length >= MAX_PIECES) throw new ManifestRefused("The list is too long.");
    // By the ending the player tells what a piece is; the old spelling of two of them it does not know.
    const ending = ENDING.exec(new URL(address).pathname)?.[0].toLowerCase().replace(/^\.mp4(?=[av]$)/, ".m4") ?? "";
    const name = `f${ending}`;
    const path = `${this.prefix}/media/${this.pieces.push({ reference, base, name }) - 1}/${name}`;
    named.set(address, path);
    return path;
  }

  private playlist(reference: string, base: string, picture: boolean): string {
    if (this.playlists.length >= MAX_PLAYLISTS) throw new ManifestRefused("The list is too long.");
    resolveAddress(reference, base);
    return `${this.prefix}/playlist/${this.playlists.push({ reference, base, picture }) - 1}.m3u8`;
  }

  /** The line without what the player has no use for, or nothing when none of it is kept. */
  private tag(name: string, attributes: Map<string, string>, base: string, named: Map<string, string>): string | undefined {
    const key = KEPT[name] === KEY;
    if (key) {
      if (attributes.get("METHOD") === "NONE") return name === "EXT-X-KEY" ? "#EXT-X-KEY:METHOD=NONE" : undefined;
      // The same piece may carry keys of several protections; the player has this one.
      const { format, uri, named: protection } = KEYS[this.drm];
      if (unquoted(attributes.get("KEYFORMAT")).toLowerCase() !== format) return undefined;
      if (!/^SAMPLE-AES(?:-CTR)?$/.test(attributes.get("METHOD") ?? "")
        || !uri.test(unquoted(attributes.get("URI")))
        || (this.drm === "widevine" && !asksWidevine(unquoted(attributes.get("URI"))))) throw new ManifestRefused(`The list names a key that is not ${protection}.`);
    }
    const kept = KEPT[name].flatMap((attribute) => {
      const given = attributes.get(attribute);
      if (given === undefined) return [];
      if (attribute === "URI") {
        if (key) return [`URI=${given}`];
        const address = unquoted(given);
        return [`URI="${name === "EXT-X-MAP" ? this.piece(address, base, named) : this.playlist(address, base, attributes.get("TYPE") === "VIDEO")}"`];
      }
      // Players know the name in small letters only.
      if (attribute === "KEYFORMAT") return [`KEYFORMAT="${KEYS[this.drm].format}"`];
      return given.includes("//") || given.length > 1024 ? [] : [`${attribute}=${given}`];
    });
    return `#${name}:${kept.join(",")}`;
  }

  /** A list that is refused leaves nothing behind that could be asked for. */
  private rewrite(text: string, base: string, top: boolean, picture: boolean): string {
    const { size, playlists, pieces } = this;
    const before = [playlists.length, pieces.length];
    try {
      const output = this.rewritten(text, base, top, picture);
      this.size += text.length + output.length;
      if (this.size > MAX_TEXT) throw new ManifestRefused("The list is too long.");
      return output;
    } catch (error) {
      this.size = size;
      [playlists.length, pieces.length] = before;
      throw error;
    }
  }

  private rewritten(text: string, base: string, top: boolean, picture: boolean): string {
    const lines = text.replace(/^\ufeff/, "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    if (lines[0] !== "#EXTM3U") throw new ManifestRefused("The list is not HLS.");
    if (lines.length > MAX_LINES) throw new ManifestRefused("The list is too long.");
    const master = lines.some((line) => line.startsWith("#EXT-X-STREAM-INF:"));
    if (master && !top) throw new ManifestRefused("The list is not valid HLS.");
    if (!master && !lines.includes("#EXT-X-ENDLIST")) throw new ManifestRefused("A live broadcast is not supported.");
    // A key protects the pieces that follow it, until one says there is none.
    let key = false;
    let keyed = false;
    let missing = false;
    let dropped = false;
    let variantPicture = true;
    const named = new Map<string, string>();
    const output = lines.flatMap((line): string[] => {
      if (line.includes("{$") || /[\u0000-\u001f]/.test(line)) throw new ManifestRefused("The list is not valid HLS.");
      if (!line.startsWith("#")) { keyed ||= key && !missing; missing = false; }
      if (line === "#EXT-X-GAP") missing = true;
      if (!line.startsWith("#")) return [master ? this.playlist(line, base, variantPicture) : this.piece(line, base, named)];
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
      const attributes = attributesOf(value);
      if (name === "EXT-X-STREAM-INF") variantPicture = !attributes.has("CODECS") || PICTURE.test(unquoted(attributes.get("CODECS")));
      const kept = this.tag(name, attributes, base, named);
      if (name === "EXT-X-KEY") { if (!kept) dropped = true; else key = attributes.get("METHOD") !== "NONE"; }
      return kept ? [kept] : [];
    });
    // Sound and subtitles may come in the clear; a picture that does is not the protected film.
    if (!keyed && (dropped || (picture && !master))) throw new ManifestRefused(`The list has no key for ${KEYS[this.drm].named}.`);
    return `${output.join("\n")}\n`;
  }

  /** The list behind `index`, read once however many times the player asks. */
  list(index: string, read: (address: string) => Promise<{ text: string; address: string }>): Promise<string> | undefined {
    const playlist = /^\d{1,6}$/.test(index) ? this.playlists[Number(index)] : undefined;
    if (!playlist) return undefined;
    playlist.text ??= read(resolveAddress(playlist.reference, playlist.base))
      .then(({ text, address }) => this.rewrite(text, address, false, playlist.picture))
      .catch((error: unknown) => { playlist.text = undefined; throw error; });
    return playlist.text;
  }

  addressOf(index: string, rest: readonly string[]): string | undefined {
    const piece = /^\d{1,6}$/.test(index) ? this.pieces[Number(index)] : undefined;
    return piece && rest.length === 1 && rest[0] === piece.name ? resolveAddress(piece.reference, piece.base) : undefined;
  }
}
