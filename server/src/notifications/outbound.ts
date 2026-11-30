import nodeDns, { type LookupAddress, type LookupOptions } from "node:dns";
import { isIP, type LookupFunction } from "node:net";
import { Agent, fetch as undiciFetch } from "undici";
import { addressRefusal } from "../address-policy.js";
import { safeFetch } from "../security.js";

type LookupResult = (error: Error | null, address?: string | LookupAddress[], family?: number) => void;

export type DnsLookupSeam = (
  hostname: string,
  options: LookupOptions,
  callback: LookupResult,
) => void;

export interface NotificationFetchOptions {
  allowLan: boolean;
  timeoutMs?: number;
  lookup?: DnsLookupSeam;
}

const systemLookup: DnsLookupSeam = (hostname, options, callback) => {
  (nodeDns.lookup as unknown as DnsLookupSeam)(hostname, options, callback);
};

const answersOf = (address: string | LookupAddress[] | undefined): LookupAddress[] => {
  if (Array.isArray(address)) return address;
  return address ? [{ address, family: isIP(address) || 4 }] : [];
};

const refused = (addresses: readonly LookupAddress[]): boolean =>
  addresses.some((answer) => addressRefusal(answer.address, { allowLan: true, allowLoopback: false }));

export function checkedNotificationLookup(lookup: DnsLookupSeam = systemLookup): DnsLookupSeam {
  return (hostname, options, callback) => {
    const bare = hostname.replace(/^\[|\]$/g, "");
    const family = isIP(bare);
    if (family) {
      const answer = { address: bare, family };
      if (refused([answer])) {
        callback(new Error("The notification server points to a refused address."));
      } else if (options.all) {
        callback(null, [answer]);
      } else {
        callback(null, answer.address, answer.family);
      }
      return;
    }

    lookup(hostname, { ...options, all: true }, (error, address) => {
      if (error) {
        callback(error);
        return;
      }
      const answers = answersOf(address);
      if (answers.length === 0) {
        callback(new Error("The notification server name has no IP address."));
        return;
      }
      if (refused(answers)) {
        callback(new Error("The notification server points to a refused address."));
        return;
      }
      if (options.all) callback(null, answers);
      else callback(null, answers[0]!.address, answers[0]!.family);
    });
  };
}

const requestSignal = (signal: AbortSignal | null | undefined, timeoutMs: number): AbortSignal =>
  signal
    ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
    : AbortSignal.timeout(timeoutMs);

const checkedUrl = (raw: string): URL => {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("The notification URL is invalid.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("The notification URL must use HTTP or HTTPS.");
  }
  if (url.username || url.password) {
    throw new Error("The notification URL must not contain credentials.");
  }
  return url;
};

export async function notificationFetch(
  raw: string,
  init: RequestInit,
  options: NotificationFetchOptions,
): Promise<Response> {
  const url = checkedUrl(raw);
  const signal = requestSignal(init.signal, options.timeoutMs ?? 10_000);
  if (!options.allowLan) {
    return safeFetch(raw, { ...init, redirect: "manual", signal }, 0);
  }

  const bare = url.hostname.replace(/^\[|\]$/g, "");
  const family = isIP(bare);
  if (family && addressRefusal(bare, { allowLan: true, allowLoopback: false })) {
    throw new Error("The notification server points to a refused address.");
  }

  const lookup = checkedNotificationLookup(options.lookup ?? systemLookup);
  const agent = new Agent({
    allowH2: false,
    connect: { lookup: lookup as unknown as LookupFunction },
  });
  try {
    const response = await undiciFetch(url, {
      ...init,
      redirect: "manual",
      signal,
      dispatcher: agent,
    } as Parameters<typeof undiciFetch>[1]) as unknown as Response;
    void agent.close();
    return response;
  } catch (error) {
    await agent.close().catch(() => undefined);
    throw error;
  }
}
