import { randomBytes } from "node:crypto";
import { log } from "./logger.js";
import type { MediaServerAuthority } from "./media-server-manager.js";
import { MediaServerError, MEDIA_SERVER_LIMITS, validateMediaServerToken } from "./media-server-types.js";
import { createMediaServerTransport, type MediaServerTransport, type MediaServerTransportConfig } from "./media-server-security.js";
import type { PlexDevOverrides } from "./plex-dev.js";
import { plexDevOverrides } from "./plex-dev.js";
import type { PlexTvOperationArgs } from "./plex-vocabulary.js";
import { createPlexTvVocabulary } from "./plex-vocabulary.js";

export interface PlexConnectionView {
  index: number;
  local: boolean;
  host: string;
  port: number;
}

export interface PlexResourceView {
  index: number;
  name: string;
  productVersion: string;
  eligible: boolean;
  reason?: "shared" | "restricted";
  connections: PlexConnectionView[];
}

export interface PlexResource extends Omit<PlexResourceView, "eligible" | "reason"> {
  clientIdentifier: string;
  owned: boolean;
  eligible: boolean;
  reason?: "shared" | "restricted";
  connections: Array<PlexConnectionView & { uri: string }>;
  accessToken?: string;
}

export interface PlexLinkedSignIn {
  handle: string;
  purpose: "create" | "reauthenticate";
  connectionId?: string;
  generation?: number;
  clientId: string;
  accountId: string;
  restricted: boolean;
  resources: PlexResource[];
}

export interface PlexSignInView {
  state: "pending" | "expired" | "linked";
  resources?: PlexResourceView[];
}

export interface PlexSignInCreateInput {
  purpose: "create" | "reauthenticate";
  connectionId?: string;
  generation?: number;
  /** For a reauthentication: the connection's server, the only resource the browser is shown. */
  serverId?: string;
}

interface PendingSignIn {
  handle: string;
  actorId: string;
  actorSecret: string;
  actorSession?: string;
  purpose: "create" | "reauthenticate";
  clientId: string;
  connectionId?: string;
  generation?: number;
  serverId?: string;
  pinId: number;
  code: string;
  expiresAt: number;
  lastPollAt: number;
  linked?: Omit<PlexLinkedSignIn, "handle" | "purpose" | "connectionId" | "generation" | "clientId">;
  poll?: Promise<void>;
}

export interface PlexSignInStoreOptions {
  transportFactory?: (config: MediaServerTransportConfig) => MediaServerTransport<PlexTvOperationArgs>;
  clock?: () => number;
  /** The start-up read. Omitted uses the process read; tests pass another frozen object. */
  dev?: PlexDevOverrides;
}

const PIN_LIFETIME_MS = 15 * 60_000;
const POLL_INTERVAL_MS = 2_000;
const MAX_PENDING = 4;

const invalid = (message: string): MediaServerError => new MediaServerError("invalid-input", message);
const expired = (): MediaServerError => new MediaServerError("invalid-input", "The Plex sign-in code expired. Start again.");
const notOwner = (): MediaServerError => new MediaServerError("unsupported-policy", "Sign in with the account that owns the server.");

const asObject = (value: unknown, context: string): Record<string, unknown> => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new MediaServerError("invalid-response", `${context} is malformed.`);
  return value as Record<string, unknown>;
};

const bounded = (value: unknown, max: number, field: string): string => {
  if (typeof value !== "string" || value.length === 0 || value.length > max) {
    throw new MediaServerError("invalid-response", `The Plex ${field} is missing or too long.`);
  }
  return value;
};

const safePositiveInt = (value: unknown): number => {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new MediaServerError("invalid-response", "The Plex PIN identifier is malformed.");
  }
  return value;
};

const accountId = (value: unknown): string => {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return String(value);
  if (typeof value === "string" && /^[1-9][0-9]*$/.test(value)) return value;
  throw new MediaServerError("invalid-response", "The Plex account identifier is malformed.");
};

const resourceConnection = (
  value: unknown,
  index: number,
  dev: PlexDevOverrides,
): (PlexConnectionView & { uri: string }) | undefined => {
  const connection = asObject(value, "The Plex resource connection");
  const httpDev = dev.allowHttp && connection.protocol === "http";
  if ((connection.protocol !== "https" && !httpDev) || connection.relay === true) return undefined;
  const raw = bounded(connection.uri, MEDIA_SERVER_LIMITS.url, "resource URI");
  let uri: URL;
  try { uri = new URL(raw); }
  catch { return undefined; }
  if (uri.username || uri.password) return undefined;
  if (httpDev) {
    if (uri.protocol !== "http:") return undefined;
  } else if (uri.protocol !== "https:" || !uri.hostname.endsWith(".plex.direct")) {
    return undefined;
  }
  if (typeof connection.local !== "boolean") throw new MediaServerError("invalid-response", "The Plex resource locality flag is malformed.");
  const port = uri.port === "" ? (uri.protocol === "http:" ? 80 : 443) : Number(uri.port);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) return undefined;
  return { index, local: connection.local, host: uri.hostname, port, uri: raw };
};

const projectResource = (resource: PlexResource, restricted: boolean): PlexResourceView => ({
  index: resource.index,
  name: resource.name,
  productVersion: resource.productVersion,
  eligible: resource.eligible,
  ...(resource.eligible ? {} : { reason: restricted ? "restricted" as const : "shared" as const }),
  connections: resource.connections.map(({ index, local, host, port }) => ({ index, local, host, port })),
});

const parseResource = (raw: unknown, index: number, restricted: boolean, dev: PlexDevOverrides): PlexResource | undefined => {
  const resource = asObject(raw, "The Plex resource");
  const provided = typeof resource.provides === "string" ? resource.provides.split(",") : [];
  if (!provided.includes("server")) return undefined;
  const owned = resource.owned === true;
  const eligible = owned && !restricted;
  const clientIdentifier = bounded(resource.clientIdentifier, MEDIA_SERVER_LIMITS.upstreamId, "resource client identifier");
  const connections = Array.isArray(resource.connections)
    ? resource.connections.flatMap((entry, connectionIndex) => {
        const parsed = resourceConnection(entry, connectionIndex, dev);
        return parsed === undefined ? [] : [parsed];
      })
    : [];
  const accessToken = eligible && typeof resource.accessToken === "string"
    ? validateMediaServerToken(resource.accessToken)
    : undefined;
  if (eligible && accessToken === undefined) throw new MediaServerError("invalid-response", "The Plex resource has no access token.");
  return {
    index,
    name: bounded(resource.name, MEDIA_SERVER_LIMITS.name, "resource name"),
    clientIdentifier,
    productVersion: bounded(resource.productVersion, 128, "resource version"),
    owned,
    eligible,
    ...(eligible ? {} : { reason: restricted ? "restricted" as const : "shared" as const }),
    connections,
    ...(accessToken === undefined ? {} : { accessToken }),
  };
};

const plexTvTransportConfig = (dev: PlexDevOverrides, deviceId: string): MediaServerTransportConfig =>
  dev.plexTvUrl === undefined
    ? { baseUrl: "https://plex.tv", allowLan: false, allowLoopback: false, deviceId }
    : { baseUrl: dev.plexTvUrl, allowLan: false, allowLoopback: true, deviceId };

const cancellation = (error: unknown): boolean =>
  (error instanceof MediaServerError && error.code === "cancelled")
  || (error instanceof Error && error.name === "AbortError");

export class PlexSignInStore {
  private readonly pending = new Map<string, PendingSignIn>();
  private readonly clock: () => number;
  private readonly dev: PlexDevOverrides;
  private readonly transportFactory: (config: MediaServerTransportConfig) => MediaServerTransport<PlexTvOperationArgs>;

  constructor(options: PlexSignInStoreOptions = {}) {
    this.clock = options.clock ?? (() => Date.now());
    this.dev = options.dev ?? plexDevOverrides;
    this.transportFactory = options.transportFactory
      ?? ((config) => createMediaServerTransport(config, {}, createPlexTvVocabulary(this.dev)));
  }

  async create(
    authority: MediaServerAuthority,
    input: PlexSignInCreateInput,
    signal?: AbortSignal,
  ): Promise<{ handle: string; expiresAt: string; authUrl: string }> {
    authority.assertCurrent();
    this.sweepExpired();
    const session = this.sessionKey(authority);
    // A new sign-in from the same session replaces the old one: a dialog closed and reopened
    // must not be locked out until the earlier code expires.
    for (const [key, entry] of this.pending) {
      if (this.sessionKeyFor(entry.actorId, entry.actorSecret, entry.actorSession) === session) this.pending.delete(key);
    }
    if (this.pending.size >= MAX_PENDING) throw new MediaServerError("busy", "Too many Plex sign-ins are pending.");
    if (input.purpose !== "create" && input.purpose !== "reauthenticate") throw invalid("The Plex sign-in purpose is not supported.");
    if (input.purpose === "reauthenticate" && (input.connectionId === undefined || input.generation === undefined)) {
      throw invalid("The Plex reauthentication connection is missing.");
    }
    const handle = randomBytes(32).toString("base64url");
    const entry: PendingSignIn = {
      handle,
      actorId: authority.actor.id,
      actorSecret: authority.actor.secret,
      ...(authority.session === undefined ? {} : { actorSession: authority.session }),
      purpose: input.purpose,
      clientId: input.connectionId ?? `mconn_${randomBytes(16).toString("hex")}`,
      ...(input.connectionId === undefined ? {} : { connectionId: input.connectionId }),
      ...(input.generation === undefined ? {} : { generation: input.generation }),
      ...(input.serverId === undefined ? {} : { serverId: input.serverId }),
      pinId: 0,
      code: "",
      expiresAt: Number.POSITIVE_INFINITY,
      lastPollAt: 0,
    };
    this.pending.set(handle, entry);
    let transport: MediaServerTransport<PlexTvOperationArgs> | undefined;
    try {
      transport = this.transportFactory(plexTvTransportConfig(this.dev, entry.clientId));
      const raw = asObject(await transport.requestJson("createPin", { clientId: entry.clientId }, undefined, signal), "The Plex PIN");
      entry.pinId = safePositiveInt(raw.id);
      entry.code = bounded(raw.code, 256, "PIN code");
      const expiresIn = raw.expiresIn;
      if (typeof expiresIn !== "number" || !Number.isFinite(expiresIn) || expiresIn <= 0) {
        throw new MediaServerError("invalid-response", "The Plex PIN expiry is malformed.");
      }
      entry.expiresAt = this.clock() + Math.min(PIN_LIFETIME_MS, Math.ceil(expiresIn * 1000));
      authority.assertCurrent();
      const authUrl = `https://app.plex.tv/auth#?clientID=${encodeURIComponent(entry.clientId)}&code=${encodeURIComponent(entry.code)}&${encodeURIComponent("context[device][product]")}=${encodeURIComponent("Stremio Offline")}`;
      log("INFO", "Plex sign-in PIN created", { route: "/api/media-servers/plex/pins" });
      return { handle, expiresAt: new Date(entry.expiresAt).toISOString(), authUrl };
    } catch (error) {
      this.pending.delete(handle);
      throw error;
    } finally {
      await transport?.close().catch(() => undefined);
    }
  }

  async poll(authority: MediaServerAuthority, handle: string, signal?: AbortSignal): Promise<PlexSignInView> {
    authority.assertCurrent();
    const entry = this.requireOwned(authority, handle);
    this.sweepExpired(handle);
    if (this.isExpired(entry)) {
      this.pending.delete(handle);
      return { state: "expired" };
    }
    if (entry.linked) return this.view(entry);
    const now = this.clock();
    if (entry.poll) {
      try {
        await entry.poll;
      } catch (error) {
        // Another request that left early ended the shared poll; this one answers from what is
        // known, and its next poll asks plex.tv again.
        if (signal?.aborted || !cancellation(error)) throw error;
      }
      authority.assertCurrent();
      if (this.isExpired(entry)) {
        this.pending.delete(handle);
        return { state: "expired" };
      }
      return this.view(entry);
    }
    if (now - entry.lastPollAt < POLL_INTERVAL_MS) return this.view(entry);
    entry.lastPollAt = now;
    entry.poll = this.pollUpstream(entry, signal).finally(() => { entry.poll = undefined; });
    await entry.poll;
    authority.assertCurrent();
    if (this.isExpired(entry)) {
      this.pending.delete(handle);
      return { state: "expired" };
    }
    return this.view(entry);
  }

  linked(authority: MediaServerAuthority, handle: string): PlexLinkedSignIn {
    authority.assertCurrent();
    const entry = this.requireOwned(authority, handle);
    this.sweepExpired(handle);
    if (this.isExpired(entry)) {
      this.pending.delete(handle);
      throw expired();
    }
    if (!entry.linked) throw invalid("The Plex sign-in has not linked yet.");
    return {
      handle: entry.handle,
      purpose: entry.purpose,
      ...(entry.connectionId === undefined ? {} : { connectionId: entry.connectionId }),
      ...(entry.generation === undefined ? {} : { generation: entry.generation }),
      clientId: entry.clientId,
      ...entry.linked,
    };
  }

  consume(
    authority: MediaServerAuthority,
    handle: string,
    expected: { purpose: "create" | "reauthenticate"; connectionId?: string; generation?: number },
  ): PlexLinkedSignIn {
    const current = this.linked(authority, handle);
    if (current.purpose !== expected.purpose || current.connectionId !== expected.connectionId || current.generation !== expected.generation) {
      throw new MediaServerError("stale-generation", "The media-server configuration changed; start again.");
    }
    this.pending.delete(handle);
    return current;
  }

  discard(authority: MediaServerAuthority, handle: string): void {
    this.requireOwned(authority, handle);
    this.pending.delete(handle);
  }

  private async pollUpstream(entry: PendingSignIn, signal?: AbortSignal): Promise<void> {
    const transport = this.transportFactory(plexTvTransportConfig(this.dev, entry.clientId));
    try {
      const pin = asObject(await transport.requestJson("pollPin", { clientId: entry.clientId, pinId: entry.pinId }, undefined, signal), "The Plex PIN");
      if (pin.authToken === undefined || pin.authToken === null) return;
      let accountToken: string | undefined = validateMediaServerToken(pin.authToken);
      pin.authToken = undefined;
      try {
        const user = asObject(await transport.requestJson("user", { clientId: entry.clientId }, accountToken, signal), "The Plex account");
        if (typeof user.restricted !== "boolean") throw new MediaServerError("invalid-response", "The Plex account restriction flag is malformed.");
        const id = accountId(user.id);
        const rawResources = await transport.requestJson("resources", { clientId: entry.clientId }, accountToken, signal);
        if (!Array.isArray(rawResources)) throw new MediaServerError("invalid-response", "The Plex resources are malformed.");
        if (rawResources.length > MEDIA_SERVER_LIMITS.connections) throw new MediaServerError("invalid-response", "The Plex resources are too many.");
        const resources = rawResources.flatMap((raw, index) => {
          const parsed = parseResource(raw, index, user.restricted as boolean, this.dev);
          return parsed === undefined ? [] : [parsed];
        });
        entry.linked = { accountId: id, restricted: user.restricted, resources };
        log("INFO", "Plex sign-in PIN linked", { route: "/api/media-servers/plex/pins/:handle" });
      } finally {
        accountToken = undefined;
      }
    } finally {
      await transport.close().catch(() => undefined);
    }
  }

  private view(entry: PendingSignIn): PlexSignInView {
    if (!entry.linked) return { state: "pending" };
    const { resources, restricted } = entry.linked;
    const shown = entry.serverId === undefined ? resources : resources.filter((resource) => resource.clientIdentifier === entry.serverId);
    return { state: "linked", resources: shown.map((resource) => projectResource(resource, restricted)) };
  }

  private requireOwned(authority: MediaServerAuthority, handle: string): PendingSignIn {
    const entry = typeof handle === "string" ? this.pending.get(handle) : undefined;
    if (!entry || entry.actorId !== authority.actor.id || entry.actorSecret !== authority.actor.secret
      || entry.actorSession !== authority.session) {
      throw invalid("The Plex sign-in was not found.");
    }
    return entry;
  }

  private sessionKey(authority: MediaServerAuthority): string {
    return this.sessionKeyFor(authority.actor.id, authority.actor.secret, authority.session);
  }

  private sessionKeyFor(actorId: string, actorSecret: string, actorSession: string | undefined): string {
    return JSON.stringify([actorId, actorSecret, actorSession ?? null]);
  }

  private isExpired(entry: PendingSignIn): boolean {
    return this.clock() >= entry.expiresAt;
  }

  private sweepExpired(except?: string): void {
    for (const [handle, entry] of this.pending) {
      if (handle !== except && this.isExpired(entry)) this.pending.delete(handle);
    }
  }
}

export { notOwner };
