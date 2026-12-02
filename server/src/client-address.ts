import type { Request } from "express";
import { BlockList, isIP } from "node:net";

export type ProxyHeader = "x-forwarded-for" | "cf-connecting-ip";

export interface ClientAddressConfig {
  /** Canonical CIDR strings, e.g. "127.0.0.1/32", "10.0.0.0/8", "fd00::/8". Empty = trust nobody. */
  readonly trusted: readonly string[];
  readonly header: ProxyHeader;
}

export type ClientAddress =
  | { readonly resolved: true; readonly address: string }
  | { readonly resolved: false; readonly peer: string };

export class ClientAddressConfigError extends Error {}

export const DEFAULT_CLIENT_ADDRESS_CONFIG: ClientAddressConfig = Object.freeze({
  trusted: Object.freeze([]),
  header: "x-forwarded-for",
});

let installedConfig = DEFAULT_CLIENT_ADDRESS_CONFIG;
const requestAddresses = new WeakMap<Request, ClientAddress>();

const configError = (variable: string, entry: string, detail?: string) =>
  new ClientAddressConfigError(`${variable} has invalid entry "${entry}"${detail ? `: ${detail}` : ""}`);

const unzonedAddress = (raw: string): { address: string; family: 0 | 4 | 6 } => {
  const trimmed = raw.trim();
  const zone = trimmed.indexOf("%");
  const address = zone === -1 ? trimmed : trimmed.slice(0, zone);
  const family = isIP(address) as 0 | 4 | 6;
  return { address, family: zone !== -1 && family !== 6 ? 0 : family };
};

const ipv6Text = (address: string): string =>
  new URL(`http://[${address}]/`).hostname.slice(1, -1);

const mappedIpv4 = (address: string): string | undefined => {
  const { address: plain, family } = unzonedAddress(address);
  if (family !== 6) return undefined;
  const match = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(ipv6Text(plain));
  if (!match) return undefined;
  const high = Number.parseInt(match[1]!, 16);
  const low = Number.parseInt(match[2]!, 16);
  return `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`;
};

/** Canonical form of one address (no CIDR, no port), or undefined if it is not an IP. */
export function canonicalAddress(raw: string): string | undefined {
  const { address, family } = unzonedAddress(raw);
  if (family === 4) return address;
  if (family !== 6) return undefined;
  return mappedIpv4(address) ?? ipv6Text(address);
}

const ipv6Words = (address: string): number[] => {
  const [left, right, extra] = address.split("::");
  if (extra !== undefined) throw new Error("Invalid IPv6 address");
  const leftWords = left ? left.split(":") : [];
  const rightWords = right ? right.split(":") : [];
  const missing = 8 - leftWords.length - rightWords.length;
  if ((right === undefined && missing !== 0) || (right !== undefined && missing < 1)) {
    throw new Error("Invalid IPv6 address");
  }
  return [...leftWords, ...Array.from({ length: right === undefined ? 0 : missing }, () => "0"), ...rightWords]
    .map((word) => Number.parseInt(word, 16));
};

const maskedNetwork = (address: string, prefix: number): string => {
  const family = isIP(address);
  if (family === 4) {
    const octets = address.split(".").map(Number);
    return octets.map((octet, index) => {
      const kept = Math.max(0, Math.min(8, prefix - index * 8));
      return octet & (kept === 0 ? 0 : (0xff << (8 - kept)) & 0xff);
    }).join(".");
  }

  const words = ipv6Words(address);
  const masked = words.map((word, index) => {
    const kept = Math.max(0, Math.min(16, prefix - index * 16));
    return word & (kept === 0 ? 0 : (0xffff << (16 - kept)) & 0xffff);
  });
  return canonicalAddress(masked.map((word) => word.toString(16)).join(":"))!;
};

const parseProxyEntry = (entry: string): string => {
  const lower = entry.toLowerCase();
  if (lower === "*" || lower === "true" || lower === "all" || lower === "yes") {
    throw configError("TRUST_PROXY", entry, "blanket trust is not allowed");
  }
  if (/^\d+$/.test(entry)) {
    throw configError("TRUST_PROXY", entry, "hop counts are not allowed");
  }

  const slash = entry.indexOf("/");
  if (slash === -1) {
    const address = canonicalAddress(entry);
    if (!address) throw configError("TRUST_PROXY", entry);
    return `${address}/${isIP(address) === 6 ? 128 : 32}`;
  }
  if (slash === 0 || slash === entry.length - 1 || entry.indexOf("/", slash + 1) !== -1) {
    throw configError("TRUST_PROXY", entry);
  }

  const rawAddress = entry.slice(0, slash);
  const prefixText = entry.slice(slash + 1);
  const address = canonicalAddress(rawAddress);
  if (!address || !/^\d+$/.test(prefixText)) throw configError("TRUST_PROXY", entry);

  const inputFamily = unzonedAddress(rawAddress).family;
  const mapped = inputFamily === 6 && mappedIpv4(rawAddress) !== undefined;
  let prefix = Number(prefixText);
  const bits = isIP(address) === 6 ? 128 : 32;
  if (mapped) {
    if (prefix < 96) throw configError("TRUST_PROXY", entry, "mapped IPv4 ranges must start at /96 or narrower");
    prefix -= 96;
  }
  if (prefix < 1 || prefix > bits) {
    throw configError("TRUST_PROXY", entry, prefix === 0 ? "blanket trust is not allowed" : "prefix is out of range");
  }
  const network = maskedNetwork(address, prefix);
  // Node matches IPv4 peers against IPv6 rules through ::ffff:0:0/96, so a wide IPv6 range
  // written without the mapped form would silently trust every IPv4 client.
  if (!mapped && bits === 128 && prefix <= 96) {
    const range = new BlockList();
    range.addSubnet(network, prefix, "ipv6");
    if (range.check("::ffff:0:0", "ipv6")) {
      throw configError("TRUST_PROXY", entry, "the range covers every IPv4 address");
    }
  }
  return `${network}/${prefix}`;
};

/** Throws ClientAddressConfigError naming the variable and the offending entry. */
export function parseClientAddressConfig(env: NodeJS.ProcessEnv): ClientAddressConfig {
  const entries = String(env.TRUST_PROXY ?? "").split(",").map((entry) => entry.trim()).filter(Boolean);
  const trusted = entries.map(parseProxyEntry);

  const rawHeader = String(env.TRUST_PROXY_HEADER ?? "").trim().toLowerCase();
  const header = rawHeader || "x-forwarded-for";
  if (header !== "x-forwarded-for" && header !== "cf-connecting-ip") {
    throw new ClientAddressConfigError(
      `TRUST_PROXY_HEADER has invalid value "${String(env.TRUST_PROXY_HEADER ?? "")}"`,
    );
  }
  if (header === "cf-connecting-ip" && trusted.length === 0) {
    throw new ClientAddressConfigError("TRUST_PROXY_HEADER=cf-connecting-ip requires at least one TRUST_PROXY entry");
  }
  return Object.freeze({ trusted: Object.freeze(trusted), header });
}

const trustedLists = new WeakMap<ClientAddressConfig, BlockList>();

const trustedList = (config: ClientAddressConfig): BlockList => {
  const cached = trustedLists.get(config);
  if (cached) return cached;
  const list = new BlockList();
  for (const cidr of config.trusted) {
    const slash = cidr.lastIndexOf("/");
    const address = cidr.slice(0, slash);
    list.addSubnet(address, Number(cidr.slice(slash + 1)), isIP(address) === 6 ? "ipv6" : "ipv4");
  }
  trustedLists.set(config, list);
  return list;
};

export function isTrustedProxy(address: string, config: ClientAddressConfig = installedConfig): boolean {
  const canonical = canonicalAddress(address);
  return canonical !== undefined
    && trustedList(config).check(canonical, isIP(canonical) === 6 ? "ipv6" : "ipv4");
}

const forwardedAddress = (raw: string): string | undefined => {
  const entry = raw.trim();
  const direct = canonicalAddress(entry);
  if (direct) return direct;

  const ipv4WithPort = /^([^:]+):(\d+)$/.exec(entry);
  if (ipv4WithPort && Number(ipv4WithPort[2]) <= 65_535) return canonicalAddress(ipv4WithPort[1]!);
  const ipv6WithPort = /^\[([^\]]+)\]:(\d+)$/.exec(entry);
  if (ipv6WithPort && Number(ipv6WithPort[2]) <= 65_535) return canonicalAddress(ipv6WithPort[1]!);
  return undefined;
};

const headerEntries = (value: string | string[] | undefined): string[] =>
  value === undefined ? [] : (Array.isArray(value) ? value.join(",") : value).split(",").map((entry) => entry.trim());

export function resolveClientAddress(
  input: {
    peer: string | undefined;
    forwardedFor?: string | string[];
    cfConnectingIp?: string | string[];
  },
  config: ClientAddressConfig = installedConfig,
): ClientAddress {
  const peer = input.peer === undefined ? undefined : canonicalAddress(input.peer);
  if (!peer) return { resolved: false, peer: "unknown" };
  if (!isTrustedProxy(peer, config)) return { resolved: true, address: peer };

  if (config.header === "cf-connecting-ip") {
    const entries = headerEntries(input.cfConnectingIp);
    if (entries.length !== 1) return { resolved: false, peer };
    const client = forwardedAddress(entries[0]!);
    if (!client || isTrustedProxy(client, config)) return { resolved: false, peer };
    return { resolved: true, address: client };
  }

  const entries = headerEntries(input.forwardedFor);
  if (entries.length === 0) return { resolved: false, peer };
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const address = forwardedAddress(entries[index]!);
    if (!address) return { resolved: false, peer };
    if (!isTrustedProxy(address, config)) return { resolved: true, address };
  }
  return { resolved: false, peer };
}

/** Installs the process-wide config. Tests call it and restore the default afterwards. */
export function configureClientAddresses(config: ClientAddressConfig): void {
  installedConfig = config;
}

export function installedClientAddressConfig(): ClientAddressConfig {
  return installedConfig;
}

/** Resolves once per request (WeakMap) with the installed config. */
export function clientAddress(req: Request): ClientAddress {
  const cached = requestAddresses.get(req);
  if (cached) return cached;
  const address = resolveClientAddress({
    peer: req.socket.remoteAddress,
    forwardedFor: req.headers["x-forwarded-for"],
    cfConnectingIp: req.headers["cf-connecting-ip"],
  });
  requestAddresses.set(req, address);
  return address;
}

/** Throttle/bucket key: the address, or `unresolved:<peer>`. */
export function clientAddressKey(address: ClientAddress): string {
  return address.resolved ? address.address : `unresolved:${address.peer}`;
}

/** Log text: the address, or the literal "unresolved". */
export function clientAddressLabel(address: ClientAddress): string {
  return address.resolved ? address.address : "unresolved";
}
