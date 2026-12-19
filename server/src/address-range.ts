import { BlockList, isIP } from "node:net";
import { canonicalAddress } from "./client-address.js";

export interface AddressRange {
  readonly family: 4 | 6;
  readonly network: string;
  readonly prefix: number;
}

const PRIVATE_RANGES = [
  "127.0.0.0/8",
  "10.0.0.0/8",
  "172.16.0.0/12",
  "192.168.0.0/16",
  "169.254.0.0/16",
  "::1/128",
  "fc00::/7",
  "fe80::/10",
] as const;

const familyOf = (address: string): 4 | 6 | undefined => {
  const family = isIP(address);
  return family === 4 || family === 6 ? family : undefined;
};

const ipv4Number = (address: string): bigint =>
  address.split(".").reduce((value, octet) => (value << 8n) | BigInt(Number(octet)), 0n);

const ipv6Number = (address: string): bigint => {
  const [left, right] = address.split("::");
  const leftWords = left ? left.split(":") : [];
  const rightWords = right ? right.split(":") : [];
  const words = right === undefined
    ? leftWords
    : [...leftWords, ...Array.from({ length: 8 - leftWords.length - rightWords.length }, () => "0"), ...rightWords];
  return words.reduce((value, word) => (value << 16n) | BigInt(Number.parseInt(word, 16)), 0n);
};

const numberFor = (address: string): bigint => familyOf(address) === 4 ? ipv4Number(address) : ipv6Number(address);

const maskNetwork = (address: string, prefix: number): string => {
  const bits = familyOf(address) === 4 ? 32 : 128;
  const value = numberFor(address);
  const hostBits = BigInt(bits - prefix);
  const network = value & ~((1n << hostBits) - 1n);
  if (bits === 32) {
    return [24n, 16n, 8n, 0n].map((shift) => String((network >> shift) & 0xffn)).join(".");
  }
  const words = Array.from({ length: 8 }, (_value, index) => ((network >> BigInt((7 - index) * 16)) & 0xffffn).toString(16));
  return canonicalAddress(words.join(":"))!;
};

type InspectedAddressRange =
  | { readonly ok: true; readonly range: AddressRange; readonly mapped: boolean }
  | { readonly ok: false; readonly reason: "invalid" | "blanket" | "mapped-prefix" | "out-of-range" };

export type AddressRangeRefusal = "invalid" | "blanket" | "mapped-prefix" | "out-of-range" | "covers-ipv4";

const inspectAddressRange = (text: string): InspectedAddressRange => {
  if (!text || text.includes("%")) return { ok: false, reason: "invalid" };
  const slash = text.indexOf("/");
  if (slash !== text.lastIndexOf("/")) return { ok: false, reason: "invalid" };
  const rawAddress = slash === -1 ? text : text.slice(0, slash);
  const canonical = canonicalAddress(rawAddress);
  const canonicalFamily = canonical === undefined ? undefined : familyOf(canonical);
  if (!canonical || !canonicalFamily) return { ok: false, reason: "invalid" };

  const rawFamily = familyOf(rawAddress);
  const mapped = rawFamily === 6 && canonicalFamily === 4;
  if (slash === -1) {
    return { ok: true, range: { family: canonicalFamily, network: canonical, prefix: canonicalFamily === 4 ? 32 : 128 }, mapped };
  }

  const prefixText = text.slice(slash + 1);
  if (!/^\d+$/.test(prefixText)) return { ok: false, reason: "invalid" };
  let prefix = Number(prefixText);
  if (mapped) {
    if (prefix < 96) return { ok: false, reason: "mapped-prefix" };
    prefix -= 96;
  }
  const bits = canonicalFamily === 4 ? 32 : 128;
  if (prefix === 0) return { ok: false, reason: "blanket" };
  if (prefix < 1 || prefix > bits) return { ok: false, reason: "out-of-range" };
  return { ok: true, range: { family: canonicalFamily, network: maskNetwork(canonical, prefix), prefix }, mapped };
};

export function hostRange(address: string): AddressRange {
  const canonical = canonicalAddress(address);
  if (!canonical) throw new TypeError(`Invalid address: ${address}`);
  const family = familyOf(canonical)!;
  return { family, network: canonical, prefix: family === 4 ? 32 : 128 };
}

export function parseAddressRange(text: string): AddressRange | undefined {
  const parsed = inspectAddressRange(text);
  return parsed.ok ? parsed.range : undefined;
}

/** The address-range rules shared by client-address trust and home-network ranges. */
export function parseUsableAddressRange(
  text: string,
): { readonly range: AddressRange } | { readonly refusal: AddressRangeRefusal } {
  const parsed = inspectAddressRange(text);
  if (!parsed.ok) return { refusal: parsed.reason };
  // Node matches IPv4 peers against IPv6 rules through ::ffff:0:0/96, so a wide IPv6 range
  // written without the mapped form would silently cover every IPv4 client.
  if (!parsed.mapped && parsed.range.family === 6 && parsed.range.prefix <= 96) {
    const range = new BlockList();
    range.addSubnet(parsed.range.network, parsed.range.prefix, "ipv6");
    if (range.check("::ffff:0:0", "ipv6")) return { refusal: "covers-ipv4" };
  }
  return { range: parsed.range };
}

export function formatAddressRange(range: AddressRange): string {
  return `${range.network}/${range.prefix}`;
}

export function rangeContains(range: AddressRange, address: string): boolean {
  const canonical = canonicalAddress(address);
  if (!canonical || familyOf(canonical) !== range.family) return false;
  const bits = range.family === 4 ? 32 : 128;
  const hostBits = BigInt(bits - range.prefix);
  return (numberFor(canonical) >> hostBits) === (numberFor(range.network) >> hostBits);
}

export function rangesOverlap(a: AddressRange, b: AddressRange): boolean {
  if (a.family !== b.family) return false;
  const bits = a.family === 4 ? 32 : 128;
  const shared = Math.min(a.prefix, b.prefix);
  const hostBits = BigInt(bits - shared);
  return (numberFor(a.network) >> hostBits) === (numberFor(b.network) >> hostBits);
}

export function lockSource(address: string): string {
  const canonical = canonicalAddress(address);
  if (!canonical) throw new TypeError(`Invalid address: ${address}`);
  if (familyOf(canonical) === 4) return canonical;
  return `${maskNetwork(canonical, 64)}/64`;
}

export function isPrivateAddress(address: string): boolean {
  const canonical = canonicalAddress(address);
  if (!canonical) return false;
  return PRIVATE_RANGES.some((text) => rangeContains(parseAddressRange(text)!, canonical));
}
