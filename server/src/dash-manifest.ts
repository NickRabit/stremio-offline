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
const MAX_ENTRIES = 5_000;

const WIDEVINE = "urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed";
const COMMON_ENCRYPTION = "urn:mpeg:dash:mp4protection:2011";

/** Anything else is dropped: reports, clocks and links to other documents the player would
 *  otherwise ask for by itself. */
const KEPT = new Set([
  "MPD", "Period", "AdaptationSet", "Representation", "ContentComponent",
  "SegmentTemplate", "SegmentTimeline", "S", "SegmentList", "SegmentURL", "SegmentBase",
  "Initialization", "RepresentationIndex", "BitstreamSwitching",
  "ContentProtection", "pssh",
  "Role", "Accessibility", "AudioChannelConfiguration", "Label", "FramePacking",
  "EssentialProperty", "SupplementalProperty",
]);
const TEXT_KEPT = new Set(["pssh", "Label"]);
const SEGMENTS = new Set(["SegmentTemplate", "SegmentList", "SegmentBase"]);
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
  | { kind: "address"; url: string }
  | { kind: "template"; parts: Part[]; variants: Map<string, Variant> };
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

function resolve(reference: string, base: string): string {
  const url = URL.parse(reference, base);
  if (url?.protocol !== "https:" || url.username || url.password) throw new ManifestRefused("The description names an address that is not HTTPS.");
  return url.toString();
}

function baseOf(element: Element, parent: string): string {
  const own = childrenOf(element, "BaseURL")[0]?.children.find((child): child is string => typeof child === "string");
  return own ? resolve(own, parent) : parent;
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
  if (!KEPT.has(element.local)) return undefined;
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
    if (child.local === "BaseURL") return [child];
    const kept = clean(child);
    return kept ? [kept] : [];
  });
  return element;
}

function templateOf(reference: string): { parts: Part[]; tags: string[] } {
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

export interface RewrittenManifest {
  xml: string;
  /** The address behind `<entry>/<rest>`, or undefined when the description named none such. */
  addressOf(entry: string, rest: readonly string[]): string | undefined;
}

export function rewriteDashManifest(xml: string, address: string, prefix: string): RewrittenManifest {
  const mpd = clean(parse(xml))!;
  if (mpd.attrs.get("type") === "dynamic") throw new ManifestRefused("A live broadcast is not supported.");
  const entries: Entry[] = [];
  const add = (entry: Entry): string => {
    if (entries.length >= MAX_ENTRIES) throw new ManifestRefused("The description is too complex.");
    entries.push(entry);
    return `${prefix}/${entries.length - 1}`;
  };
  const fixed = (reference: string, base: string) => `${add({ kind: "address", url: resolve(reference, base) })}/f`;

  // The variants first: a template written above them is filled in for each one's own base.
  const variants = new Map<Element, Variant>();
  const bases = new Map<Element, string>();
  const renamed = new Map<string, string>();
  const walk = (element: Element, parent: string) => {
    const base = baseOf(element, parent);
    bases.set(element, base);
    if (element.local === "Representation") {
      const original = element.attrs.get("id") ?? "";
      const name = `r${variants.size}`;
      variants.set(element, { id: original, bandwidth: element.attrs.get("bandwidth") ?? "", base });
      renamed.set(original, name);
      element.attrs.set("id", name);
      return;
    }
    for (const child of childrenOf(element)) if (["Period", "AdaptationSet", "Representation"].includes(child.local)) walk(child, base);
  };
  walk(mpd, address);
  if (!variants.size) throw new ManifestRefused("The description holds nothing to play.");

  const below = (element: Element): Array<[string, Variant]> => element.local === "Representation"
    ? [[element.attrs.get("id")!, variants.get(element)!]]
    : childrenOf(element).flatMap((child) => below(child));

  const segments = (element: Element, base: string, reach: Array<[string, Variant]>) => {
    for (const [name, value] of element.attrs) {
      if (element.local === "SegmentTemplate" && TEMPLATES.has(name)) {
        const { parts, tags } = templateOf(value);
        const entry = add({ kind: "template", parts, variants: new Map(reach) });
        element.attrs.set(name, [entry, "$RepresentationID$", ...tags].join("/"));
      } else if (ADDRESSES[element.local]?.has(name)) {
        // One address stands for every variant below, so they have to agree on what it is.
        if (reach.some(([, variant]) => variant.base !== base)) throw new ManifestRefused("The description shares an address between variants kept apart.");
        element.attrs.set(name, fixed(value, base));
      }
    }
    for (const child of childrenOf(element)) segments(child, base, reach);
  };

  const rewrite = (element: Element, templated: boolean) => {
    const own = childrenOf(element);
    const base = bases.get(element)!;
    const uses = templated || own.some((child) => child.local === "SegmentTemplate");
    element.children = element.children.filter((child) => typeof child === "string" || child.local !== "BaseURL");
    for (const child of own) {
      if (SEGMENTS.has(child.local)) segments(child, base, below(element));
      else if (bases.has(child)) rewrite(child, uses);
    }
    if (element.local !== "Representation") return;
    const depends = element.attrs.get("dependencyId");
    if (depends !== undefined) {
      const names = depends.split(/\s+/).filter(Boolean).map((id) => renamed.get(id));
      if (names.some((name) => name === undefined)) throw new ManifestRefused("A variant depends on one that is missing.");
      element.attrs.set("dependencyId", names.join(" "));
    }
    // Without an address of its own the only one left would be the description's.
    if (uses || base === address) return;
    const at = element.children.findIndex((child) => typeof child !== "string" && SEGMENTS.has(child.local));
    const link: Element = { name: element.name.replace(/Representation$/, "BaseURL"), local: "BaseURL", attrs: new Map(), children: [fixed("", base)] };
    element.children.splice(at < 0 ? element.children.length : at, 0, link);
  };
  rewrite(mpd, false);

  return {
    xml: `<?xml version="1.0" encoding="UTF-8"?>\n${print(mpd)}`,
    addressOf(index, rest) {
      const entry = /^\d{1,5}$/.test(index) ? entries[Number(index)] : undefined;
      if (!entry) return undefined;
      if (entry.kind === "address") return rest.length === 1 && rest[0] === "f" ? entry.url : undefined;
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
      try { return resolve(reference, variant.base); } catch { return undefined; }
    },
  };
}
