import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomUUID,
  sign,
  type KeyObject,
} from "node:crypto";
import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import path from "node:path";
import { log } from "../logger.js";
import { notificationFetch } from "./outbound.js";
import type { NotificationTransport, OutgoingMessage, TransportResult } from "./sender.js";
import type { DestinationRow } from "./store.js";

export const PUSH_HOSTS: readonly string[] = [
  "fcm.googleapis.com",
  "updates.push.services.mozilla.com",
  "*.push.apple.com",
  "*.notify.windows.com",
];

export interface VapidKeys {
  publicKey: string;
  privatePem: string;
}

export const FALLBACK_SUBJECT = "https://github.com/NickRabit/stremio-offline";

const VAPID_FILE = "push-vapid.json";
const HOUR_MS = 60 * 60_000;
const TOKEN_LIFETIME_SECONDS = 12 * 60 * 60;
const keyLoads = new Map<string, Promise<VapidKeys>>();
let tokenCache = new Map<string, { token: string; expiresAt: number; publicKey: string }>();

const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error);
const base64url = (value: string | Buffer): string => Buffer.from(value).toString("base64url");
const publicKeyFrom = (key: KeyObject): string => {
  const der = key.export({ type: "spki", format: "der" });
  return base64url(Buffer.from(der).subarray(-65));
};

const parseKeys = (raw: string): VapidKeys => {
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("The VAPID key file is not an object.");
  }
  const { publicKey, privatePem } = parsed as Record<string, unknown>;
  if (typeof publicKey !== "string" || typeof privatePem !== "string") {
    throw new Error("The VAPID key file has missing fields.");
  }
  const point = Buffer.from(publicKey, "base64url");
  if (point.length !== 65 || point[0] !== 4 || point.toString("base64url") !== publicKey) {
    throw new Error("The VAPID public key is not an uncompressed P-256 point.");
  }
  const privateKey = createPrivateKey(privatePem);
  if (privateKey.asymmetricKeyType !== "ec" || privateKey.asymmetricKeyDetails?.namedCurve !== "prime256v1") {
    throw new Error("The VAPID private key is not a P-256 key.");
  }
  if (publicKeyFrom(createPublicKey(privateKey)) !== publicKey) {
    throw new Error("The VAPID public and private keys do not match.");
  }
  return { publicKey, privatePem };
};

const createKeys = async (file: string): Promise<VapidKeys> => {
  const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const keys = {
    publicKey: publicKeyFrom(pair.publicKey),
    privatePem: pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
  const temporary = path.join(path.dirname(file), `.${path.basename(file)}.${randomUUID()}`);
  const handle = await open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(keys)}\n`, "utf8");
    await handle.sync();
  } catch (error) {
    await handle.close().catch(() => undefined);
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
  await handle.close();
  try {
    await rename(temporary, file);
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
  return keys;
};

export async function loadVapidKeys(dataDir: string): Promise<VapidKeys> {
  const file = path.join(dataDir, VAPID_FILE);
  const pending = keyLoads.get(file);
  if (pending) return pending;
  const load = (async () => {
    try {
      const raw = await readFile(file, "utf8");
      try {
        return parseKeys(raw);
      } catch (error) {
        log("ERROR", "Push VAPID key file is invalid", { file, reason: messageOf(error) });
        throw error;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    await mkdir(dataDir, { recursive: true });
    try {
      return await createKeys(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      try {
        return parseKeys(await readFile(file, "utf8"));
      } catch (parseError) {
        log("ERROR", "Push VAPID key file is invalid", { file, reason: messageOf(parseError) });
        throw parseError;
      }
    }
  })();
  keyLoads.set(file, load);
  try {
    return await load;
  } catch (error) {
    keyLoads.delete(file);
    throw error;
  }
}

export const VAPID_RETRY_MS = 60_000;

/** Loads the keys once and shares them. A failed load (a damaged or unreadable file) is kept for
 *  a minute, so the log is not flooded, and then tried again: a repaired file takes effect
 *  without a restart. */
export function vapidLoader(
  dataDir: string,
  options: { load?: (dir: string) => Promise<VapidKeys>; now?: () => number } = {},
): () => Promise<VapidKeys> {
  const load = options.load ?? loadVapidKeys;
  const now = options.now ?? Date.now;
  let current: Promise<VapidKeys> | undefined;
  let failedAt: number | undefined;
  return () => {
    if (current && failedAt !== undefined && now() - failedAt >= VAPID_RETRY_MS) {
      current = undefined;
      failedAt = undefined;
    }
    if (!current) {
      const loading = load(dataDir);
      current = loading;
      loading.catch(() => {
        if (current === loading) failedAt = now();
      });
    }
    return current;
  };
}

export function pushEndpointAllowed(endpoint: string): boolean {
  if (endpoint.length > 1000) return false;
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "") return false;
  if (url.port !== "" && url.port !== "443") return false;
  const host = url.hostname.toLowerCase();
  return host === PUSH_HOSTS[0]
    || host === PUSH_HOSTS[1]
    || host.endsWith(".push.apple.com")
    || host.endsWith(".notify.windows.com");
}

export function vapidAuthorization(
  endpoint: string,
  keys: VapidKeys,
  subject: string,
  now: number,
): string {
  const aud = new URL(endpoint).origin;
  const cacheKey = `${aud}\n${subject}`;
  const cached = tokenCache.get(cacheKey);
  if (cached && cached.publicKey === keys.publicKey && cached.expiresAt - now > HOUR_MS) {
    return `vapid t=${cached.token}, k=${keys.publicKey}`;
  }
  const expiresAt = Math.floor(now / 1000) + TOKEN_LIFETIME_SECONDS;
  const header = base64url(JSON.stringify({ typ: "JWT", alg: "ES256" }));
  const claims = base64url(JSON.stringify({ aud, exp: expiresAt, sub: subject }));
  const content = `${header}.${claims}`;
  const signature = sign("sha256", Buffer.from(content), {
    key: keys.privatePem,
    dsaEncoding: "ieee-p1363",
  });
  const token = `${content}.${base64url(signature)}`;
  tokenCache.set(cacheKey, { token, expiresAt: expiresAt * 1000, publicKey: keys.publicKey });
  return `vapid t=${token}, k=${keys.publicKey}`;
}

const retryAfterMs = (value: string | null, now: number): number | undefined => {
  if (value === null) return undefined;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000;
  const at = Date.parse(trimmed);
  return Number.isFinite(at) ? Math.max(0, at - now) : undefined;
};

const cancelBody = async (response: Response): Promise<void> => {
  try {
    await response.body?.cancel();
  } catch {
    // The status line already carries the outcome.
  }
};

const refusalReason = async (response: Response): Promise<string | undefined> => {
  const reader = response.body?.getReader();
  if (!reader) return undefined;
  const chunks: string[] = [];
  let total = 0;
  try {
    while (total < 1024) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = Buffer.from(value).subarray(0, 1024 - total);
      chunks.push(chunk.toString("utf8"));
      total += chunk.length;
    }
  } catch {
    return undefined;
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  try {
    const parsed: unknown = JSON.parse(chunks.join(""));
    return typeof parsed === "object" && parsed !== null && typeof (parsed as { reason?: unknown }).reason === "string"
      ? (parsed as { reason: string }).reason
      : undefined;
  } catch {
    return undefined;
  }
};

const originOf = (data: string | null): string => {
  if (!data) return "";
  try {
    const parsed: unknown = JSON.parse(data);
    const origin = typeof parsed === "object" && parsed !== null
      ? (parsed as { origin?: unknown }).origin
      : undefined;
    return typeof origin === "string" && origin.startsWith("https://") ? origin : "";
  } catch {
    return "";
  }
};

export function createWebPushTransport(deps: {
  keys: () => Promise<VapidKeys>;
  enabled: () => boolean;
  fetch?: typeof notificationFetch;
  now?: () => number;
  log?: (level: "WARN", message: string, details: Record<string, unknown>) => void;
}): NotificationTransport {
  const sendFetch = deps.fetch ?? notificationFetch;
  const now = deps.now ?? Date.now;
  const logger = deps.log ?? log;
  const warned = new Map<string, number>();

  return {
    wake: true,
    async send(destination: DestinationRow, message: OutgoingMessage): Promise<TransportResult> {
      if (!deps.enabled()) return { ok: false, retry: false, reason: "channel off" };
      const endpoint = destination.endpoint;
      if (!endpoint || !pushEndpointAllowed(endpoint)) {
        return { ok: false, retry: false, gone: "delete", reason: "endpoint refused" };
      }

      let response: Response;
      try {
        const keys = await deps.keys();
        const subject = originOf(destination.data) || FALLBACK_SUBJECT;
        response = await sendFetch(endpoint, {
          method: "POST",
          headers: {
            Authorization: vapidAuthorization(endpoint, keys, subject, now()),
            TTL: "86400",
            Urgency: message.kind === "queue.halted" ? "high" : "normal",
            "Content-Length": "0",
          },
        }, { allowLan: false });
      } catch {
        return { ok: false, retry: true, reason: "network error" };
      }

      const status = response.status;
      if (status >= 200 && status < 300) {
        await cancelBody(response);
        return { ok: true };
      }
      if (status === 404 || status === 410) {
        await cancelBody(response);
        return { ok: false, retry: false, gone: "delete", reason: `http ${status}` };
      }
      if (status === 401 || status === 403) {
        const reason = `push service refused the request (http ${status})`;
        const detail = await refusalReason(response);
        const host = new URL(endpoint).hostname;
        const current = now();
        const previous = warned.get(host);
        if (previous === undefined || current - previous >= HOUR_MS) {
          warned.set(host, current);
          logger("WARN", "Push service refused the request", {
            host,
            status,
            reason: detail ?? reason,
          });
        }
        return { ok: false, retry: false, reason };
      }
      if (status === 429 || status >= 500) {
        const wait = retryAfterMs(response.headers.get("retry-after"), now());
        await cancelBody(response);
        return {
          ok: false,
          retry: true,
          ...(wait === undefined ? {} : { retryAfterMs: wait }),
          reason: `http ${status}`,
        };
      }
      await cancelBody(response);
      return { ok: false, retry: false, reason: `http ${status}` };
    },
  };
}
