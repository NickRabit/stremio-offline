import { AppError } from "./errors.js";
import nodeDns, { type LookupAddress, type LookupOptions } from "node:dns";
import { isIP, type LookupFunction } from "node:net";
import { Agent, fetch as undiciFetch } from "undici";
// undici 8 negotiates HTTP/2 by default. The checked transports stay on HTTP/1.1, as they were
// with undici 7: streams and ranges through addons and media servers are proven on it, and
// HTTP/2 is a change of its own, not part of a version update.
import { addressRefusal, type AddressPolicy } from "./address-policy.js";
import { log } from "./logger.js";
import { connectivity, isOfflineError, OfflineError } from "./connectivity.js";

const STRICT: AddressPolicy = { allowLan: false, allowLoopback: false };
function privateReason(ip: string): string | undefined { return addressRefusal(ip, STRICT); }

/** Read at call time, not at load: a test points ALLOW_ADDON_HOSTS at a name it controls. */
const privateAddressAllowed = (host: string): boolean =>
  process.env.ALLOW_PRIVATE_ADDONS === "1" ||
  (process.env.ALLOW_ADDON_HOSTS ?? "").split(",").map((entry) => entry.trim().toLowerCase()).includes(host);

/** The desktop app's own backend has no environment its user can edit, so the way out it names
 *  is the switch on the app's connection screen. The reason stays in the log above. */
export function privateAddressRefusal(host: string, address: string, env: NodeJS.ProcessEnv = process.env): AppError {
  if (env.DESKTOP_LOCAL_BACKEND === "1") {
    return new AppError(
      `${host} points at ${address}, an address on your local network. To use an addon at home, turn on "Allow addons on my home network" on the connection screen and start the local server again.`,
      "err.privateAddonDesktop", undefined, { host, address },
    );
  }
  return new AppError(
    `${host} points at ${address}, an address on a private network. If this is your own addon, allow it with ALLOW_ADDON_HOSTS=${host}, or the whole local network with ALLOW_PRIVATE_ADDONS=1.`,
    "err.privateAddon", undefined, { host, address },
  );
}

export async function validateRemoteUrl(raw: string, publicOnly = false): Promise<URL> {
  let url: URL;
  // WHATWG URL refuses an IPv6 zone identifier outright, so a zoned literal never gets this far.
  try { url = new URL(raw.replace(/^stremio:\/\//i, "https://")); }
  catch { throw new AppError("Invalid URL.", "err.invalidUrl"); }
  if (!["http:", "https:"].includes(url.protocol)) throw new AppError("Only HTTP(S) addresses are supported.", "err.onlyHttp");
  if (url.username || url.password) throw new AppError("The URL must not contain a username or password.", "err.credentialsInUrl");

  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!publicOnly && privateAddressAllowed(host)) return url;

  let results: LookupAddress[];
  try { results = await lookupAll(host, publicOnly); }
  catch (error) {
    if (isOfflineError(error)) throw error;
    throw new Error(`The name ${host} could not be resolved to an IP address.`);
  }
  if (!results.length) throw new Error(`The name ${host} has no IP address.`);

  for (const entry of results) {
    const reason = privateReason(entry.address);
    if (reason) {
      log("WARN", "Blocked an address outside the public network", publicOnly ? { reason } : { host, ip: entry.address, reason });
      throw privateAddressRefusal(host, entry.address);
    }
  }
  return url;
}

type LookupResult = (error: Error | null, address?: string | LookupAddress[], family?: number) => void;
type DnsLookup = (hostname: string, options: LookupOptions, callback: LookupResult) => void;

const systemLookup: DnsLookup = (hostname, options, callback) => {
  (nodeDns.lookup as unknown as DnsLookup)(hostname, options, callback);
};

let dnsLookup: DnsLookup = systemLookup;

/** Test seam: the resolver behind both the early URL check and the connection-time lookup.
 *  Pass nothing to restore the system resolver. Production never calls it. */
export function setDnsLookup(lookup?: DnsLookup): void {
  dnsLookup = lookup ?? systemLookup;
  homeAnswered.clear();
  unclassifiedAddonHosts.clear();
}

/** A name the home network answers for: one listed in ALLOW_ADDON_HOSTS, a single label, or a
 *  local suffix. ALLOW_PRIVATE_ADDONS=1 alone does not make a public name one. */
const HOME_SUFFIXES = [".local", ".lan", ".home", ".internal", ".home.arpa", ".localdomain"];
/** Names that answered with a home address while private addresses are allowed: an addon on the
 *  owner's own domain behind split DNS. The router answers them without the internet. */
const homeAnswered = new Set<string>();
const unclassifiedAddonHosts = new Set<string>();

export function restoreAddonHosts(manifestUrls: string[]): void {
  for (const manifestUrl of manifestUrls) {
    const url = URL.parse(manifestUrl);
    if (url) unclassifiedAddonHosts.add(url.hostname.toLowerCase());
  }
}

const answerAddresses = (address: string | LookupAddress[] | undefined): string[] =>
  Array.isArray(address) ? address.map((answer) => answer.address) : address ? [address] : [];
export const homeNetworkName = (host: string): boolean =>
  homeAnswered.has(host)
  || !host.includes(".")
  || HOME_SUFFIXES.some((suffix) => host.endsWith(suffix))
  || (process.env.ALLOW_ADDON_HOSTS ?? "").split(",").map((entry) => entry.trim().toLowerCase()).includes(host);

/** `unnamed` keeps the host out of the log: an online service's addresses stay between it and
 *  the server. */
const checkedAndRecordedLookup = (hostname: string, options: LookupOptions, callback: LookupResult, unnamed: boolean): void => {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const family = isIP(host);
  if (family) {
    if (options.all) callback(null, [{ address: host, family }]);
    else callback(null, host, family);
    return;
  }
  // A name of the home network may still resolve without the internet, and says nothing about it.
  if (homeNetworkName(host)) {
    dnsLookup(hostname, options, callback);
    return;
  }
  const admitted = connectivity.admitLookup(hostname);
  // After restart, allow one DNS lookup to identify an installed split-DNS addon.
  const discoverHome = !admitted && process.env.ALLOW_PRIVATE_ADDONS === "1" && unclassifiedAddonHosts.delete(host);
  if (!admitted && !discoverHome) {
    callback(new OfflineError());
    return;
  }
  dnsLookup(hostname, options, (error, address, answerFamily) => {
    if (!error) unclassifiedAddonHosts.delete(host);
    if (!error && privateAddressAllowed(host) && answerAddresses(address).some((answer) => privateReason(answer))) {
      homeAnswered.add(host);
      if (admitted) connectivity.releaseLookup();
    } else if (!admitted) {
      callback(new OfflineError());
      return;
    } else if (error) {
      const code = (error as NodeJS.ErrnoException).code;
      connectivity.recordLookupFailure(hostname, code);
    } else {
      connectivity.recordLookupSuccess(unnamed ? undefined : hostname);
    }
    callback(error, address, answerFamily);
  });
};

const lookupAll = (host: string, unnamed: boolean): Promise<LookupAddress[]> =>
  new Promise((resolve, reject) => {
    checkedAndRecordedLookup(host, { all: true }, (error, address) => {
      if (error) reject(error);
      else resolve(Array.isArray(address) ? address : []);
    }, unnamed);
  });

// The probe and the cross-check ask the resolver directly: going through admitLookup would let
// them take the slot a waiting request needs.
connectivity.useResolver((host) => new Promise((resolve, reject) => {
  dnsLookup(host, { all: true }, (error, address) => { if (error) reject(error); else resolve(address); });
}));

/** The agent asks this at connection time, so a name whose first answer was public cannot
 *  answer a private address when the socket is actually opened. */
const checkedLookupFor = (privateAllowed: (host: string) => boolean, unnamed: boolean): DnsLookup => (hostname, options, callback) => {
  checkedAndRecordedLookup(hostname, options, (error, address, family) => {
    if (error) { callback(error); return; }
    const answers = Array.isArray(address) ? address : [{ address: address as string, family: family ?? 4 }];
    for (const answer of answers) {
      const reason = privateReason(answer.address);
      if (!reason || privateAllowed(hostname.toLowerCase())) continue;
      log("WARN", "Blocked an address outside the public network", unnamed ? { reason } : { host: hostname, ip: answer.address, reason });
      callback(privateAddressRefusal(hostname, answer.address));
      return;
    }
    if (options.all) callback(null, answers);
    else callback(null, answers[0]?.address, answers[0]?.family);
  }, unnamed);
};

const agentFor = (privateAllowed: (host: string) => boolean, unnamed = false) =>
  new Agent({ allowH2: false, connect: { lookup: checkedLookupFor(privateAllowed, unnamed) as unknown as LookupFunction } });
const agent = agentFor(privateAddressAllowed);
const publicAgent = agentFor(() => false, true);

type FetchTransport = (url: URL, init: RequestInit, publicOnly?: boolean) => Promise<Response>;

const pinnedTransport: FetchTransport = (url, init, publicOnly) =>
  undiciFetch(url, { ...init, dispatcher: publicOnly ? publicAgent : agent } as Parameters<typeof undiciFetch>[1]) as unknown as Promise<Response>;

let transport: FetchTransport = pinnedTransport;

/** Test seam: what `safeFetch` sends through. Pass nothing to restore the pinned undici
 *  transport. Production never calls it. */
export function setFetchTransport(next?: FetchTransport): void {
  transport = next ?? pinnedTransport;
}

/** A refused lookup surfaces as the fetch rejection's `cause`; the caller wants the AppError. */
const send = async (url: URL, init: RequestInit, publicOnly = false): Promise<Response> => {
  try {
    return await transport(url, init, publicOnly);
  } catch (error) {
    if (error instanceof AppError) throw error;
    if ((error as { cause?: unknown } | null)?.cause instanceof AppError) throw (error as { cause: AppError }).cause;
    throw error;
  }
};

const responseHeaders = new WeakMap<Response, Headers>();

export function upstreamRequestHeaders(response: Response): Headers {
  return new Headers(responseHeaders.get(response));
}

const redirectFailures = new WeakSet<object>();

/** The first address answered with a redirect; it is the one after it that failed. */
export const failedPastRedirect = (error: unknown): boolean => typeof error === "object" && error !== null && redirectFailures.has(error);

export async function safeFetch(raw: string, init: RequestInit = {}, maxRedirects = 5): Promise<Response> {
  let url = await validateRemoteUrl(raw);
  let headers = new Headers(init.headers);
  for (let redirect = 0; redirect <= maxRedirects; redirect += 1) {
    const response = await send(url, { ...init, headers, redirect: "manual" }).catch((error: unknown) => {
      if (redirect && typeof error === "object" && error !== null) redirectFailures.add(error);
      throw error;
    });
    if (![301, 302, 303, 307, 308].includes(response.status)) {
      responseHeaders.set(response, headers);
      return response;
    }
    const location = response.headers.get("location");
    await response.body?.cancel();
    if (!location) throw new Error("Source redirect has no destination.");
    if (redirect === maxRedirects) throw new Error("The source exceeded the allowed number of redirects.");
    const next = await validateRemoteUrl(new URL(location, url).toString());
    headers = redirectedHeaders(headers, url, next);
    url = next;
  }
  throw new Error("The source redirect could not be followed.");
}

/** For an address an addon's answer names and a browser then reaches through this server: HTTPS
 *  only, and never the home network, not even where the owner lets addons live on it. Answers
 *  with the address the response came from, which is what relative links in it start at. */
export async function publicFetch(raw: string, init: RequestInit = {}, maxRedirects = 3): Promise<{ response: Response; url: string }> {
  const checked = async (address: string) => {
    const url = await validateRemoteUrl(address, true);
    if (url.protocol !== "https:") throw new AppError("Only HTTPS addresses are supported.", "err.onlyHttp");
    return url;
  };
  let url = await checked(raw);
  let headers = new Headers(init.headers);
  for (let redirect = 0; ; redirect += 1) {
    const response = await send(url, { ...init, headers, redirect: "manual" }, true);
    if (![301, 302, 303, 307, 308].includes(response.status)) return { response, url: url.toString() };
    const location = response.headers.get("location");
    await response.body?.cancel();
    if (!location || redirect >= maxRedirects) throw new Error("The source redirect could not be followed.");
    const next = await checked(new URL(location, url).toString());
    headers = redirectedHeaders(headers, url, next);
    url = next;
  }
}

export function redirectedHeaders(input: HeadersInit, from: URL, to: URL): Headers {
  const headers = new Headers(input);
  if (from.origin === to.origin) return headers;
  const forwarded = new Headers();
  for (const name of ["accept", "accept-encoding", "accept-language", "range", "if-range", "user-agent"]) {
    const value = headers.get(name);
    if (value !== null) forwarded.set(name, value);
  }
  return forwarded;
}

/** Cinemeta names every title the library matches against. Without it the whole
 *  metadata side goes quiet, so it stays installed and switched on. */
const ESSENTIAL_ADDON_IDS = new Set(["com.linvo.cinemeta"]);

export const essentialAddon = (addon: import("./types.js").AddonRecord) => ESSENTIAL_ADDON_IDS.has(addon.manifest.id);

export function publicAddon(addon: import("./types.js").AddonRecord) {
  const url = new URL(addon.manifestUrl);
  const sensitivePath = url.pathname !== "/manifest.json";
  return {
    key: addon.key,
    role: addon.role,
    enabled: addon.enabled,
    globalSearch: addon.globalSearch,
    showInContinueWatching: addon.showInContinueWatching !== false,
    showOnHome: addon.showOnHome !== false,
    homeCatalogs: addon.homeCatalogs,
    allowedUsers: addon.allowedUsers ?? [],
    essential: essentialAddon(addon),
    addedAt: addon.addedAt,
    manifest: addon.manifest,
    displayUrl: `${url.origin}${sensitivePath ? "/…/manifest.json" : url.pathname}`,
    configurable: Boolean(addon.manifest.behaviorHints?.configurable),
    downloadSettings: addon.downloadSettings,
  };
}

/** Allowlist for a shared demo: names and a logo, never the token-bearing URL or save rules. */
export function publicAddonRestricted(addon: import("./types.js").AddonRecord) {
  const resources = (addon.manifest.resources ?? []).map((entry) =>
    typeof entry === "string" ? entry : { name: entry.name });
  return {
    key: addon.key,
    role: addon.role,
    enabled: addon.enabled,
    globalSearch: addon.globalSearch,
    showInContinueWatching: addon.showInContinueWatching !== false,
    showOnHome: addon.showOnHome !== false,
    allowedUsers: addon.allowedUsers ?? [],
    essential: essentialAddon(addon),
    manifest: {
      id: addon.manifest.id,
      name: addon.manifest.name,
      version: addon.manifest.version,
      description: addon.manifest.description,
      logo: addon.manifest.logo,
      resources,
      behaviorHints: addon.manifest.behaviorHints?.p2p ? { p2p: true } : undefined,
    },
  };
}
