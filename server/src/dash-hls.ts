import { childrenOf, ManifestRefused, parse, type Element, type RewrittenManifest } from "./dash-manifest.js";

/**
 * A FairPlay film described in DASH, listed again as HLS for players that read nothing else.
 *
 * Only the lists are new. The pieces stay the encrypted ones of the service, under the addresses
 * the rewritten description gave them, and the key is named by its id. An introduction before the
 * film is left out, so the film begins at zero.
 */

const MAX_VARIANTS = 200;
const MAX_PIECES = 100_000;
/** What the lists of one film may keep in memory, in characters. */
const MAX_TEXT = 64 * 1024 * 1024;
const KEY_ID = /^[0-9a-f]{32}$/;
/** The transfer curves HLS has a name for. */
const RANGES: Record<string, string> = { 16: "PQ", 18: "HLG" };

interface Track { kind: "video" | "audio" | "text"; group: Element; variant: Element; codecs: string; bandwidth: number; key?: string }
interface Piece { address: string; seconds: number; range?: [length: number, at: number] }
interface Pieces { first?: { address: string; range?: [length: number, at: number] }; pieces: Piece[] }
type ReadPart = (address: string, range: string) => Promise<Buffer>;

const refuse = (reason: string): never => { throw new ManifestRefused(reason); };
const quoted = (value: string) => `"${value.replace(/["\u0000-\u001f]/g, " ").trim()}"`;

/** `PT2H19M17.3S` in seconds. */
function secondsOf(value: string | undefined): number | undefined {
  const [whole, days, hours, minutes, seconds] = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(value ?? "") ?? [];
  return whole ? Number(days ?? 0) * 86_400 + Number(hours ?? 0) * 3_600 + Number(minutes ?? 0) * 60 + Number(seconds ?? 0) : undefined;
}

function rangeOf(value: string | undefined): [length: number, at: number] | undefined {
  const [whole, from, to] = /^(\d{1,15})-(\d{1,15})$/.exec(value ?? "") ?? [];
  return whole && Number(to) >= Number(from) ? [Number(to) - Number(from) + 1, Number(from)] : undefined;
}

/** Where each piece of a file lies and how long it plays, out of the index in front of them (`sidx`). */
export function piecesOf(index: Buffer, end: number): Array<{ length: number; at: number; seconds: number }> {
  let box = 0;
  while (box + 8 <= index.length && index.toString("latin1", box + 4, box + 8) !== "sidx") box += Math.max(8, index.readUInt32BE(box));
  try {
    const long = index.readUInt8(box + 8) === 1;
    const size = index.readUInt32BE(box);
    if (box + size > index.length) return refuse("The index of a file is not valid.");
    const scale = index.readUInt32BE(box + 16);
    let at = box + 20;
    const gap = long ? Number(index.readBigUInt64BE(at + 8)) : index.readUInt32BE(at + 4);
    at += long ? 18 : 10;
    const count = index.readUInt16BE(at);
    at += 2;
    if (!scale || !count) return refuse("The index of a file is not valid.");
    let start = end + gap - (index.length - box - size);
    return Array.from({ length: count }, (_, nth) => {
      const length = index.readUInt32BE(at + nth * 12);
      // The top bit marks an index of further indexes.
      if (length >= 0x8000_0000 || !length) return refuse("The index of a file is not valid.");
      const piece = { length, at: start, seconds: index.readUInt32BE(at + nth * 12 + 4) / scale };
      start += length;
      return piece;
    });
  } catch (error) {
    if (error instanceof ManifestRefused) throw error;
    return refuse("The index of a file is not valid.");
  }
}

export class DashHlsFilm {
  readonly text: string;
  private readonly tracks: Track[];
  private readonly lists = new Map<number, Promise<string>>();
  private readonly seconds: number | undefined;
  private size = 0;
  private readonly period: Element;

  /** `manifest` has to name its pieces as they are seen from the lists of pieces. */
  constructor(private readonly manifest: RewrittenManifest) {
    const mpd = parse(manifest.xml);
    const periods = childrenOf(mpd, "Period");
    const film = periods.filter((period) => childrenOf(period, "AdaptationSet").some((group) => this.protectionOf(group) !== undefined));
    if (film.length !== 1) refuse("The film does not lie in one part.");
    this.period = film[0];
    const begins = secondsOf(this.period.attrs.get("start")) ?? (periods[0] === this.period ? 0 : NaN);
    const next = periods[periods.indexOf(this.period) + 1];
    const left = (secondsOf(next ? next.attrs.get("start") : mpd.attrs.get("mediaPresentationDuration")) ?? NaN) - begins;
    this.seconds = secondsOf(this.period.attrs.get("duration")) ?? (left > 0 ? left : undefined);
    this.tracks = childrenOf(this.period, "AdaptationSet").flatMap((group) => childrenOf(group, "Representation").flatMap((variant) => this.trackOf(group, variant) ?? []));
    this.text = this.master();
  }

  addressOf(entry: string, rest: readonly string[]): string | undefined { return this.manifest.addressOf(entry, rest); }

  /** The list of one track's pieces. The index of a file is read once, when the player first asks. */
  list(index: string, read: ReadPart): Promise<string> | undefined {
    const nth = /^\d{1,6}$/.test(index) ? Number(index) : -1;
    const track = this.tracks[nth];
    if (!track) return undefined;
    let made = this.lists.get(nth);
    if (!made) {
      made = this.playlist(track, read).then((text) => {
        if (this.size + text.length > MAX_TEXT) refuse("The list is too long.");
        this.size += text.length;
        return text;
      }).catch((error: unknown) => { this.lists.delete(nth); throw error; });
      this.lists.set(nth, made);
    }
    return made;
  }

  /** The id of the key a track or a group of them is encrypted with; empty when none is named. */
  private protectionOf(element: Element): string | undefined {
    const marks = childrenOf(element, "ContentProtection");
    if (!marks.length) return childrenOf(element, "Representation").map((variant) => this.protectionOf(variant)).find((key) => key !== undefined);
    const named = marks.flatMap((mark) => [...mark.attrs].filter(([name]) => /(?:^|:)default_KID$/.test(name)).map(([, value]) => value));
    return named[0]?.replace(/-/g, "").toLowerCase() ?? "";
  }

  private trackOf(group: Element, variant: Element): Track | undefined {
    const of = (name: string) => variant.attrs.get(name) ?? group.attrs.get(name) ?? "";
    const kind = /^(video|audio|text)\b/i.exec(group.attrs.get("contentType") || of("mimeType"))?.[1].toLowerCase() as Track["kind"] | undefined;
    if (!kind || (kind === "text" && !/^text\/vtt\b/i.test(of("mimeType")))) return undefined;
    const segments = this.segmentsOf(group, variant);
    if (!segments && kind !== "text") return undefined;
    const own = this.protectionOf(variant);
    const key = own || (childrenOf(group, "ContentProtection").length ? this.protectionOf(group) : own);
    if (key !== undefined && !KEY_ID.test(key)) refuse("The description names no key.");
    return { kind, group, variant, codecs: of("codecs").trim(), bandwidth: Math.max(1, Math.trunc(Number(of("bandwidth"))) || 1), ...(key ? { key } : {}) };
  }

  /** How a track is cut, with what the levels above it say. */
  private segmentsOf(group: Element, variant: Element): { local: string; attrs: Map<string, string>; element: Element } | undefined {
    const levels = [this.period, group, variant].flatMap((level) => childrenOf(level).filter((child) => child.local === "SegmentTemplate" || child.local === "SegmentBase"));
    const last = levels.at(-1);
    if (!last) return undefined;
    const same = levels.filter((level) => level.local === last.local);
    const element = [...same].reverse().find((level) => childrenOf(level).length) ?? last;
    return { local: last.local, attrs: new Map(same.flatMap((level) => [...level.attrs])), element };
  }

  private master(): string {
    const pictures = this.tracks.filter(({ kind, key }) => kind === "video" && key);
    if (!pictures.length) refuse("The description holds nothing to play.");
    // One rendition of a language in each form of sound: the player picks the form with the picture.
    const sounds = new Map<string, Map<Element, Track>>();
    for (const track of this.tracks.filter(({ kind }) => kind === "audio")) {
      const form = sounds.get(track.codecs) ?? sounds.set(track.codecs, new Map()).get(track.codecs)!;
      if ((form.get(track.group)?.bandwidth ?? 0) < track.bandwidth) form.set(track.group, track);
    }
    // Times in subtitles count from the film's beginning, which a shifted picture does not start at.
    const shifted = pictures.some(({ group, variant }) => Number(this.segmentsOf(group, variant)!.attrs.get("presentationTimeOffset") ?? 0) !== 0);
    const written = shifted ? [] : this.tracks.filter(({ kind }) => kind === "text");
    const lines = ["#EXTM3U", "#EXT-X-VERSION:7", "#EXT-X-INDEPENDENT-SEGMENTS"];
    const forms = [...sounds].map(([codecs, tracks], nth) => ({ codecs, id: `a${nth}`, tracks: [...tracks.values()] }));
    for (const { id, tracks } of forms) lines.push(...this.media("AUDIO", id, tracks));
    lines.push(...this.media("SUBTITLES", "s", written));
    if (pictures.length * Math.max(1, forms.length) > MAX_VARIANTS) refuse("The description is too complex.");
    for (const picture of pictures) for (const form of forms.length ? forms : [undefined]) {
      const of = (name: string) => picture.variant.attrs.get(name) ?? picture.group.attrs.get(name) ?? "";
      const [, frames, per] = /^(\d+)(?:\/(\d+))?$/.exec(of("frameRate")) ?? [];
      const rate = frames ? Number(frames) / Number(per ?? 1) : NaN;
      const curve = [picture.group, picture.variant].flatMap((level) => childrenOf(level))
        .find((entry) => /:cicp:TransferCharacteristics$/i.test(entry.attrs.get("schemeIdUri") ?? ""))?.attrs.get("value") ?? "";
      const codecs = [picture.codecs, form?.codecs].filter(Boolean).join(",");
      lines.push(`#EXT-X-STREAM-INF:${[
        `BANDWIDTH=${picture.bandwidth + Math.max(0, ...(form?.tracks ?? []).map(({ bandwidth }) => bandwidth))}`,
        ...(codecs ? [`CODECS=${quoted(codecs)}`] : []),
        ...(/^\d+$/.test(of("width")) && /^\d+$/.test(of("height")) ? [`RESOLUTION=${of("width")}x${of("height")}`] : []),
        ...(Number.isFinite(rate) && rate > 0 ? [`FRAME-RATE=${rate.toFixed(3)}`] : []),
        ...(RANGES[curve] ? [`VIDEO-RANGE=${RANGES[curve]}`] : []),
        ...(form ? [`AUDIO="${form.id}"`] : []),
        ...(written.length ? ['SUBTITLES="s"'] : []),
      ].join(",")}`, this.addressOfList(picture));
    }
    return `${lines.join("\n")}\n`;
  }

  private addressOfList(track: Track): string { return `./playlist/${this.tracks.indexOf(track)}.m3u8`; }

  private media(type: "AUDIO" | "SUBTITLES", id: string, tracks: Track[]): string[] {
    const names = new Set<string>();
    return tracks.map((track, nth) => {
      const { group, variant } = track;
      const roles = childrenOf(group, "Role").map((role) => role.attrs.get("value")?.toLowerCase());
      const language = group.attrs.get("lang")?.trim();
      const label = childrenOf(group, "Label")[0]?.children.find((child): child is string => typeof child === "string");
      // Within a group every name has to be another.
      const plain = label || language || String(nth + 1);
      let name = plain;
      for (let more = 2; names.has(name); more++) name = `${plain} ${more}`;
      names.add(name);
      const channels = [variant, group].flatMap((level) => childrenOf(level, "AudioChannelConfiguration")).map((entry) => entry.attrs.get("value") ?? "").find((value) => /^\d{1,2}$/.test(value));
      const forced = roles.some((role) => role === "forced-subtitle" || role === "forced_subtitle");
      return `#EXT-X-MEDIA:${[
        `TYPE=${type}`, `GROUP-ID="${id}"`, `NAME=${quoted(name)}`,
        ...(language ? [`LANGUAGE=${quoted(language)}`] : []),
        `DEFAULT=${type === "AUDIO" && nth === 0 ? "YES" : "NO"}`, "AUTOSELECT=YES",
        ...(type === "SUBTITLES" ? [`FORCED=${forced ? "YES" : "NO"}`] : []),
        ...(channels && type === "AUDIO" ? [`CHANNELS="${channels}"`] : []),
        `URI="${this.addressOfList(track)}"`,
      ].join(",")}`;
    });
  }

  private async playlist(track: Track, read: ReadPart): Promise<string> {
    const { first, pieces } = await this.cut(track, read);
    if (!pieces.length) refuse("The description holds nothing to play.");
    const rangeLine = ([length, at]: [number, number]) => `${length}@${at}`;
    return `${[
      "#EXTM3U", "#EXT-X-VERSION:7",
      `#EXT-X-TARGETDURATION:${Math.max(1, Math.ceil(pieces.reduce((most, { seconds }) => Math.max(most, seconds), 0)))}`,
      "#EXT-X-PLAYLIST-TYPE:VOD",
      ...(track.key ? [`#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://${track.key}",KEYFORMAT="com.apple.streamingkeydelivery",KEYFORMATVERSIONS="1"`] : []),
      ...(first ? [`#EXT-X-MAP:URI="${first.address}"${first.range ? `,BYTERANGE="${rangeLine(first.range)}"` : ""}`] : []),
      ...pieces.flatMap(({ address, seconds, range }) => [`#EXTINF:${seconds.toFixed(5)},`, ...(range ? [`#EXT-X-BYTERANGE:${rangeLine(range)}`] : []), address]),
      "#EXT-X-ENDLIST",
    ].join("\n")}\n`;
  }

  private async cut({ group, variant, kind }: Track, read: ReadPart): Promise<Pieces> {
    const segments = this.segmentsOf(group, variant);
    const file = childrenOf(variant, "BaseURL")[0]?.children.find((child): child is string => typeof child === "string");
    if (segments?.local === "SegmentTemplate") return this.numbered(segments, variant);
    if (!file) return refuse("The description names no file.");
    if (kind === "text") return { pieces: [{ address: file, seconds: this.seconds ?? refuse("The film has no length.") }] };
    const index = segments?.attrs.get("indexRange");
    const range = rangeOf(index);
    const start = segments && rangeOf(childrenOf(segments.element, "Initialization")[0]?.attrs.get("range"));
    const [entry, ...rest] = file.split("/").slice(-2);
    const address = this.addressOf(entry, rest);
    if (!index || !range || !start || !address) return refuse("The description names no index of a file.");
    const pieces = piecesOf(await read(address, `bytes=${index}`), range[0] + range[1]);
    return { first: { address: file, range: start }, pieces: pieces.map(({ length, at, seconds }) => ({ address: file, seconds, range: [length, at] })) };
  }

  private numbered({ attrs, element }: { attrs: Map<string, string>; element: Element }, variant: Element): Pieces {
    const media = attrs.get("media") ?? refuse("The description names no file.");
    const scale = Number(attrs.get("timescale") ?? 1);
    const beginning = Number(attrs.get("startNumber") ?? 1);
    if (!(scale > 0 && scale <= 0xffff_ffff) || !Number.isSafeInteger(beginning) || beginning < 0) refuse("The description is not valid.");
    const fill = (template: string, number: number, time: number) => template.replace(/\$(RepresentationID|Number|Time)(?:%0(\d{1,2})d)?\$/g, (_, name: string, width?: string) =>
      name === "RepresentationID" ? variant.attrs.get("id")! : String(name === "Number" ? number : time).padStart(Number(width ?? 0), "0"));
    const parts: Array<{ time: number; length: number }> = [];
    const add = (time: number, length: number) => {
      if (!(length > 0) || !Number.isFinite(time) || parts.length >= MAX_PIECES) refuse("The description is not valid.");
      parts.push({ time, length });
    };
    const timeline = childrenOf(element, "SegmentTimeline")[0];
    const offset = Number(attrs.get("presentationTimeOffset") ?? 0);
    const end = this.seconds === undefined ? undefined : this.seconds * scale + offset;
    if (timeline) {
      const entries = childrenOf(timeline, "S").map(({ attrs: one }) => ({ t: one.get("t"), d: Number(one.get("d")), r: Number(one.get("r") ?? 0) }));
      let time = 0;
      entries.forEach(({ t, d, r }, nth) => {
        if (t !== undefined) time = Number(t);
        const next = entries[nth + 1]?.t;
        const until = next !== undefined ? Number(next) : end;
        const times = r >= 0 ? r + 1 : until === undefined ? NaN : Math.ceil((until - time) / d);
        if (!(times >= 0 && times <= MAX_PIECES)) refuse("The description is not valid.");
        for (let one = 0; one < times; one++, time += d) add(time, d);
      });
    } else {
      const length = Number(attrs.get("duration"));
      if (end === undefined || !(length > 0) || !((end - offset) / length <= MAX_PIECES)) refuse("The film has no length.");
      for (let time = offset; time < end!; time += length) add(time, Math.min(length, end! - time));
    }
    const start = attrs.get("initialization");
    return {
      ...(start ? { first: { address: fill(start, beginning, 0) } } : {}),
      pieces: parts.map(({ time, length }, nth) => ({ address: fill(media, beginning + nth, time), seconds: length / scale })),
    };
  }
}
