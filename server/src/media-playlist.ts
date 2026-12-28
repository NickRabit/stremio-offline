import { readLimitedBody, ResponseTooLargeError } from "./response-body.js";

const attributes: Record<string, Set<string>> = Object.fromEntries(Object.entries({
  "EXT-X-STREAM-INF": ["BANDWIDTH", "AVERAGE-BANDWIDTH", "CODECS", "RESOLUTION", "FRAME-RATE", "AUDIO", "VIDEO", "SUBTITLES", "CLOSED-CAPTIONS"],
  "EXT-X-I-FRAME-STREAM-INF": ["BANDWIDTH", "AVERAGE-BANDWIDTH", "CODECS", "RESOLUTION", "VIDEO", "URI"],
  "EXT-X-MEDIA": ["TYPE", "URI", "GROUP-ID", "LANGUAGE", "ASSOC-LANGUAGE", "NAME", "DEFAULT", "AUTOSELECT", "FORCED", "INSTREAM-ID", "CHARACTERISTICS", "CHANNELS"],
  "EXT-X-KEY": ["METHOD", "URI", "IV", "KEYFORMAT", "KEYFORMATVERSIONS"],
  "EXT-X-SESSION-KEY": ["METHOD", "URI", "IV", "KEYFORMAT", "KEYFORMATVERSIONS"],
  "EXT-X-MAP": ["URI", "BYTERANGE"],
  "EXT-X-PART": ["URI", "DURATION", "INDEPENDENT", "BYTERANGE", "GAP"],
  "EXT-X-PRELOAD-HINT": ["TYPE", "URI", "BYTERANGE-START", "BYTERANGE-LENGTH"],
  "EXT-X-RENDITION-REPORT": ["URI", "LAST-MSN", "LAST-PART"],
  "EXT-X-SERVER-CONTROL": ["CAN-SKIP-UNTIL", "CAN-SKIP-DATERANGES", "HOLD-BACK", "PART-HOLD-BACK", "CAN-BLOCK-RELOAD"],
  "EXT-X-PART-INF": ["PART-TARGET"],
  "EXT-X-START": ["TIME-OFFSET", "PRECISE"],
}).map(([name, values]) => [name, new Set(values)]));
const numeric = new Set(["EXT-X-VERSION", "EXT-X-TARGETDURATION", "EXT-X-MEDIA-SEQUENCE", "EXT-X-DISCONTINUITY-SEQUENCE"]);
const flags = new Set(["EXTM3U", "EXT-X-ENDLIST", "EXT-X-DISCONTINUITY", "EXT-X-GAP", "EXT-X-INDEPENDENT-SEGMENTS", "EXT-X-I-FRAMES-ONLY"]);

/** Text of an attribute: letters of any language, for a track is named in its own, and common punctuation. */
const plainText = /^[\p{L}\p{M}\p{N} .,/_@+:()[\]'’&!?;|*#·–—-]+$/u;

export function rewritePlaylist(text: string, resource: (uri: string) => string, safeText: (text: string) => string = (text) => text): string {
  // Names the place only, never the value: that may be an address or a token.
  const fail = (where: string): never => { throw new Error(`Unsupported media playlist (${where}).`); };
  if (Buffer.byteLength(text) > 2 * 1024 * 1024) return fail("too large");
  if (!text.trimStart().startsWith("#EXTM3U")) return fail("not a playlist");
  const output = text.replace(/^\ufeff/, "").split(/\r?\n/).flatMap((raw): string[] => {
    const line = raw.trim();
    if (!line) return [];
    if (line.includes("{$") || /[\u0000-\u001f]/.test(line)) return fail("line");
    if (!line.startsWith("#")) return [resource(line)];
    const colon = line.indexOf(":");
    const tag = line.slice(1, colon < 0 ? undefined : colon);
    const value = colon < 0 ? "" : line.slice(colon + 1);
    if (flags.has(tag)) return value ? fail(tag) : [`#${tag}`];
    if (numeric.has(tag)) return /^\d+$/.test(value) ? [line] : fail(tag);
    if (tag === "EXTINF") {
      const duration = value.split(",")[0];
      return /^\d+(?:\.\d+)?$/.test(duration) ? [`#EXTINF:${duration},`] : fail(tag);
    }
    if (tag === "EXT-X-BYTERANGE") return /^\d+(?:@\d+)?$/.test(value) ? [line] : fail(tag);
    if (tag === "EXT-X-PLAYLIST-TYPE") return /^(VOD|EVENT)$/.test(value) ? [line] : fail(tag);
    if (tag === "EXT-X-PROGRAM-DATE-TIME") return /^[\dT:Z.+-]+$/.test(value) ? [line] : fail(tag);
    if (tag === "EXT-X-SESSION-DATA" || tag === "EXT-X-DATERANGE") return [];
    // A tag we do not model is dropped, never passed through: whatever it carries
    // (an origin URL among it) stays out of the rewritten playlist. Rejecting the
    // whole manifest instead only broke playback of sources that use newer tags.
    const allowed = attributes[tag];
    if (!allowed) return [];
    const parts: string[] = [];
    const seen = new Set<string>();
    let remaining = value;
    while (remaining) {
      const match = /^([A-Z0-9-]+)=("[^"\r\n]*"|[^,]+)(?:,|$)/.exec(remaining);
      if (!match || seen.has(match[1])) return fail(tag);
      const [, name, encoded] = match;
      seen.add(name);
      // An attribute we do not model is dropped, the same way an unmodelled tag
      // is. Rejecting the playlist over one made whole sources unplayable — a
      // master that carries the long-deprecated PROGRAM-ID, say.
      if (!allowed.has(name)) { remaining = remaining.slice(match[0].length); continue; }
      const quoted = encoded.startsWith('"');
      const decoded = quoted ? encoded.slice(1, -1) : encoded;
      if (name === "URI") {
        if (!quoted || !decoded) return fail(`${tag} ${name}`);
        parts.push(`URI="${resource(decoded)}"`);
      } else {
        if (!plainText.test(decoded) || /(?:https?:|%|=)/i.test(decoded)) return fail(`${tag} ${name}`);
        if (name === "KEYFORMAT" && decoded !== "identity") return fail(`${tag} ${name}`);
        // An address needs no scheme to name a server.
        const sanitized = safeText(decoded).replace(/\/\/\S*/g, "");
        parts.push(`${name}=${quoted ? JSON.stringify(sanitized) : sanitized}`);
      }
      remaining = remaining.slice(match[0].length);
    }
    if (!parts.length) return fail(tag);
    return [`#${tag}:${parts.join(",")}`];
  });
  return `${output.join("\n")}\n`;
}


export async function readMediaText(response: Response, maxBytes = 2 * 1024 * 1024, signal?: AbortSignal): Promise<string> {
  return (await readMediaBytes(response, maxBytes, signal)).toString("utf8");
}

/** The body as it came, for text whose encoding is decided by the caller. */
export async function readMediaBytes(response: Response, maxBytes = 2 * 1024 * 1024, signal?: AbortSignal): Promise<Buffer> {
  try {
    return await readLimitedBody(response, maxBytes, signal);
  } catch (error) {
    if (error instanceof ResponseTooLargeError) throw new Error("Media text exceeds the supported size.");
    throw error;
  }
}
