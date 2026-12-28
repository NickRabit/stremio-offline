import { SaxesParser } from "saxes";

/**
 * A DASH description whose every address leads back to this server.
 *
 * Each address or address template in the original becomes a numbered entry. The player asks
 * for an entry and fills in digits only, so it can reach what the description names and
 * nothing else, and it never learns where that is.
 */

const MAX_DEPTH = 24;
const MAX_ELEMENTS = 100_000;
const MAX_VARIANTS = 2_000;
const MAX_ADDRESS = 4_096;
/** A template repeats these, so they have to stay short. */
const MAX_NAME = 1_024;

const WIDEVINE = "urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed";
const COMMON_ENCRYPTION = "urn:mpeg:dash:mp4protection:2011";

const LEVELS = new Set(["Period", "AdaptationSet", "Representation"]);
const SEGMENTS = new Set(["SegmentTemplate", "SegmentList", "SegmentBase"]);
const PROPERTIES = ["EssentialProperty", "SupplementalProperty"];
const DESCRIPTION = [...PROPERTIES, "ContentProtection", "Role", "Accessibility", "AudioChannelConfiguration", "Label", "FramePacking"];
const ONE_FILE = ["Initialization", "RepresentationIndex"];
const MANY_FILES = [...ONE_FILE, "SegmentTimeline", "BitstreamSwitching"];
/** What is kept, each only where DASH puts it. Anything else is dropped: reports, clocks and
 *  links to other documents the player would otherwise ask for by itself. */
const KEPT: Record<string, ReadonlySet<string>> = {
  MPD: new Set(["BaseURL", "Period", ...PROPERTIES]),
  Period: new Set(["BaseURL", "AdaptationSet", ...SEGMENTS, ...PROPERTIES]),
  AdaptationSet: new Set(["BaseURL", "Representation", "ContentComponent", ...SEGMENTS, ...DESCRIPTION]),
  Representation: new Set(["BaseURL", ...SEGMENTS, ...DESCRIPTION]),
  ContentComponent: new Set(["Role", "Accessibility"]),
  SegmentTemplate: new Set(MANY_FILES),
  SegmentList: new Set([...MANY_FILES, "SegmentURL"]),
  SegmentBase: new Set(ONE_FILE),
  SegmentTimeline: new Set(["S"]),
  ContentProtection: new Set(["pssh"]),
};
const TEXT_KEPT = new Set(["pssh", "Label"]);
/** Attributes that hold an address, with the elements they mean one on. */
const TEMPLATES = new Set(["media", "index", "initialization", "bitstreamSwitching"]);
const ADDRESSES: Record<string, ReadonlySet<string>> = {
  SegmentURL: new Set(["media", "index"]),
  Initialization: new Set(["sourceURL"]),
  RepresentationIndex: new Set(["sourceURL"]),
  BitstreamSwitching: new Set(["sourceURL"]),
};

interface Element { name: string; local: string; attrs: Map<string, string>; children: Array<Element | string> }
interface Variant { id: string; bandwidth: string; base: string }
type Entry =
  | { kind: "address"; reference: string; base: string }
  | { kind: "template"; parts: Part[]; variants: Reach };
/** The variants an address stands for, by the name the player knows them under. */
type Reach = ReadonlyMap<string, Variant>;
type Part = { text: string } | { from: "id" } | { from: "bandwidth"; width: number } | { from: "player" };

export class ManifestRefused extends Error {}

const localName = (name: string) => name.slice(name.indexOf(":") + 1);

function parse(xml: string): Element {
  const parser = new SaxesParser();
  const root: Element = { name: "", local: "", attrs: new Map(), children: [] };
  const open = [root];
  let elements = 0;
  parser.on("error", () => { throw new ManifestRefused("The description is not valid XML."); });
  parser.on("doctype", () => { throw new ManifestRefused("The description carries a document type."); });
  parser.on("opentag", (tag) => {
    elements += 1;
    if (open.length > MAX_DEPTH || elements > MAX_ELEMENTS) throw new ManifestRefused("The description is too complex.");
    const element: Element = {
      name: tag.name, local: localName(tag.name), children: [],
      attrs: new Map(Object.entries(tag.attributes).map(([name, value]) => [name, String(value)])),
    };
    open.at(-1)!.children.push(element);
    open.push(element);
  });
  parser.on("closetag", () => { open.pop(); });
  const text = (value: string) => { if (value.trim()) open.at(-1)!.children.push(value.trim()); };
  parser.on("text", text);
  parser.on("cdata", text);
  parser.write(xml).close();
  const top = root.children.find((child): child is Element => typeof child !== "string");
  if (top?.local !== "MPD") throw new ManifestRefused("The description is not DASH.");
  return top;
}

const childrenOf = (element: Element, local?: string) =>
  element.children.filter((child): child is Element => typeof child !== "string" && (local === undefined || child.local === local));

export function resolveAddress(reference: string, base: string): string {
  if (reference.length > MAX_ADDRESS || base.length > MAX_ADDRESS) throw new ManifestRefused("The description names an address that is too long.");
  const url = URL.parse(reference, base);
  if (url?.protocol !== "https:" || url.username || url.password) throw new ManifestRefused("The description names an address that is not HTTPS.");
  return url.toString();
}

function baseOf(element: Element, parent: string): string {
  const own = childrenOf(element, "BaseURL")[0]?.children.find((child): child is string => typeof child === "string");
  return own ? resolveAddress(own, parent) : parent;
}

const escape = (value: string) => value
  .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")
  .replace(/[\t\n\r]/g, (char) => `&#${char.charCodeAt(0)};`);

function print(element: Element): string {
  const attrs = [...element.attrs].map(([name, value]) => ` ${name}="${escape(value)}"`).join("");
  if (!element.children.length) return `<${element.name}${attrs}/>`;
  return `<${element.name}${attrs}>${element.children.map((child) => typeof child === "string" ? escape(child) : print(child)).join("")}</${element.name}>`;
}

const namesAddress = (value: string) => /:\/\/|^\s*\/\//.test(value);

/** Drops what the player has no use for; what remains names no address outside the known places. */
function clean(element: Element): Element | undefined {
  for (const [name, value] of element.attrs) {
    if (/^xlink:/i.test(name)) {
      if (localName(name) === "href") throw new ManifestRefused("The description continues in another document.");
      element.attrs.delete(name);
    }
    if (/^xsi:/i.test(name)) element.attrs.delete(name);
    const known = name === "schemeIdUri" || name === "profiles" || name.startsWith("xmlns")
      || (element.local === "SegmentTemplate" && TEMPLATES.has(name)) || ADDRESSES[element.local]?.has(name);
    if (known || !namesAddress(value)) continue;
    // A player that cannot see an essential property would misread the variant.
    if (element.local === "EssentialProperty") throw new ManifestRefused("The description relies on an outside address.");
    element.attrs.delete(name);
  }
  if (element.local === "ContentProtection") {
    const scheme = element.attrs.get("schemeIdUri")?.toLowerCase();
    if (scheme !== WIDEVINE && scheme !== COMMON_ENCRYPTION) return undefined;
  }
  element.children = element.children.flatMap((child): Array<Element | string> => {
    if (typeof child === "string") return TEXT_KEPT.has(element.local) && !namesAddress(child) ? [child] : [];
    if (!KEPT[element.local]?.has(child.local)) return [];
    if (child.local === "BaseURL") return [child];
    const kept = clean(child);
    return kept ? [kept] : [];
  });
  for (const local of SEGMENTS) if (childrenOf(element, local).length > 1) throw new ManifestRefused("The description names the same segments twice.");
  return element;
}

function templateOf(reference: string): { parts: Part[]; tags: string[] } {
  if (reference.length > MAX_ADDRESS) throw new ManifestRefused("The description names an address that is too long.");
  const pieces = reference.split("$");
  if (pieces.length % 2 === 0) throw new ManifestRefused("An address template is not complete.");
  const tags: string[] = [];
  const parts = pieces.map((piece, index): Part => {
    if (index % 2 === 0) return { text: piece };
    if (piece === "") return { text: "$" };
    if (piece === "RepresentationID") return { from: "id" };
    const [, name, width] = /^(Bandwidth|Number|Time|SubNumber)(?:%0(\d{1,2})d)?$/.exec(piece) ?? [];
    if (!name) throw new ManifestRefused("An address template uses an unknown variable.");
    if (name === "Bandwidth") return { from: "bandwidth", width: Number(width ?? 0) };
    tags.push(`$${piece}$`);
    return { from: "player" };
  });
  return { parts, tags };
}

/**
 * Leaves out clear forms of a picture that also comes encrypted, and says whether any is encrypted.
 * An introduction, a period of its own, may be clear, and so may sound and subtitles.
 */
function keepProtected(mpd: Element): boolean {
  const marked = (element: Element) => childrenOf(element, "ContentProtection").length > 0;
  const picture = (group: Element, variant: Element) => {
    const of = (name: string) => variant.attrs.get(name) ?? group.attrs.get(name) ?? "";
    if (/^\s*(?:stpp|wvtt|mp4a|[ae]c-[34]|opus)/i.test(of("codecs"))) return false;
    return /^video\b/i.test(of("contentType") || of("mimeType")) || (!of("contentType") && /^\s*(?:avc|hvc|hev|dva|dvh|av01|vp0?[89])/i.test(of("codecs")));
  };
  let any = false;
  for (const period of childrenOf(mpd, "Period")) {
    const groups = childrenOf(period, "AdaptationSet");
    const clear = new Set<Element | string>();
    let encrypted = false;
    for (const group of groups) for (const variant of childrenOf(group, "Representation")) {
      if (!picture(group, variant)) continue;
      if (marked(group) || marked(variant)) encrypted = true; else clear.add(variant);
    }
    if (!encrypted) continue;
    any = true;
    for (const group of groups) {
      const before = childrenOf(group, "Representation").length;
      group.children = group.children.filter((child) => !clear.has(child));
      if (before && !childrenOf(group, "Representation").length) period.children = period.children.filter((child) => child !== group);
    }
  }
  return any;
}

export interface RewrittenManifest {
  xml: string;
  /** The address behind `<entry>/<rest>`, or undefined when the description named none such. */
  addressOf(entry: string, rest: readonly string[]): string | undefined;
}

export function rewriteDashManifest(xml: string, address: string, prefix: string): RewrittenManifest {
  const mpd = clean(parse(xml))!;
  if (mpd.attrs.get("type") === "dynamic") throw new ManifestRefused("A live broadcast is not supported.");
  const encrypted = keepProtected(mpd);
  const entries: Entry[] = [];
  const add = (entry: Entry): string => `${prefix}/${entries.push(entry) - 1}`;
  const fixed = (reference: string, base: string) => {
    resolveAddress(reference, base);
    return `${add({ kind: "address", reference, base })}/f`;
  };

  // The variants first: a template written above them is filled in for each one's own base.
  const bases = new Map<Element, string>();
  const reaches = new Map<Element, Reach>();
  let variants = 0;
  const walk = (element: Element, parent: string): Reach => {
    const base = baseOf(element, parent);
    bases.set(element, base);
    const reach = new Map<string, Variant>();
    reaches.set(element, reach);
    if (element.local === "Representation") {
      if (variants >= MAX_VARIANTS) throw new ManifestRefused("The description is too complex.");
      const name = `r${variants++}`;
      const id = element.attrs.get("id") ?? "", bandwidth = element.attrs.get("bandwidth") ?? "";
      if (id.length > MAX_NAME || bandwidth.length > MAX_NAME) throw new ManifestRefused("The description is too complex.");
      reach.set(name, { id, bandwidth, base });
      element.attrs.set("id", name);
      return reach;
    }
    for (const child of childrenOf(element)) {
      if (LEVELS.has(child.local)) for (const [name, variant] of walk(child, base)) reach.set(name, variant);
    }
    if (element.local === "Period") relink(element, reach);
    return reach;
  };
  /** A variant names the one it builds on by the id it had, which is unique in its period only. */
  const relink = (period: Element, reach: Reach) => {
    const renamed = new Map([...reach].map(([name, { id }]) => [id, name]));
    for (const variant of childrenOf(period, "AdaptationSet").flatMap((group) => childrenOf(group, "Representation"))) {
      const depends = variant.attrs.get("dependencyId");
      if (depends === undefined) continue;
      const names = depends.split(/\s+/).filter(Boolean).map((id) => renamed.get(id));
      if (names.some((name) => name === undefined)) throw new ManifestRefused("A variant depends on one that is missing.");
      variant.attrs.set("dependencyId", names.join(" "));
    }
  };
  walk(mpd, address);
  if (!variants) throw new ManifestRefused("The description holds nothing to play.");
  if (!encrypted) throw new ManifestRefused("The description names no protection.");

  const segments = (element: Element, base: string, reach: Reach, shared: boolean) => {
    for (const [name, value] of element.attrs) {
      if (element.local === "SegmentTemplate" && TEMPLATES.has(name)) {
        const { parts, tags } = templateOf(value);
        element.attrs.set(name, [add({ kind: "template", parts, variants: reach }), "$RepresentationID$", ...tags].join("/"));
      } else if (ADDRESSES[element.local]?.has(name)) {
        if (!shared) throw new ManifestRefused("The description shares an address between variants kept apart.");
        element.attrs.set(name, fixed(value, base));
      }
    }
    for (const child of childrenOf(element)) segments(child, base, reach, shared);
  };

  const rewrite = (element: Element, templated: boolean) => {
    const own = childrenOf(element);
    const base = bases.get(element)!;
    const reach = reaches.get(element)!;
    const uses = templated || own.some((child) => child.local === "SegmentTemplate");
    // One plain address stands for every variant below, so they have to agree on what it is.
    const shared = [...reach.values()].every((variant) => variant.base === base);
    element.children = element.children.filter((child) => typeof child === "string" || child.local !== "BaseURL");
    for (const child of own) {
      if (SEGMENTS.has(child.local)) segments(child, base, reach, shared);
      else if (bases.has(child)) rewrite(child, uses);
    }
    // Without an address of its own the only one left would be the description's.
    if (element.local !== "Representation" || uses || base === address) return;
    const at = element.children.findIndex((child) => typeof child !== "string" && SEGMENTS.has(child.local));
    const link: Element = { name: element.name.replace(/Representation$/, "BaseURL"), local: "BaseURL", attrs: new Map(), children: [fixed("", base)] };
    element.children.splice(at < 0 ? element.children.length : at, 0, link);
  };
  rewrite(mpd, false);

  return {
    xml: `<?xml version="1.0" encoding="UTF-8"?>\n${print(mpd)}`,
    addressOf(index, rest) {
      const entry = /^\d{1,6}$/.test(index) ? entries[Number(index)] : undefined;
      if (!entry) return undefined;
      if (entry.kind === "address") return rest.length === 1 && rest[0] === "f" ? resolveAddress(entry.reference, entry.base) : undefined;
      const [name = "", ...digits] = rest;
      const variant = entry.variants.get(name);
      const wanted = entry.parts.filter((part) => "from" in part && part.from === "player").length;
      if (!variant || digits.length !== wanted || !digits.every((value) => /^\d{1,20}$/.test(value))) return undefined;
      let next = 0;
      const reference = entry.parts.map((part) => {
        if ("text" in part) return part.text;
        if (part.from === "player") return digits[next++];
        return part.from === "id" ? variant.id : variant.bandwidth.padStart(part.width, "0");
      }).join("");
      try { return resolveAddress(reference, variant.base); } catch { return undefined; }
    },
  };
}
