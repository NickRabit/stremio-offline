import type express from "express";
import { AppError } from "../errors.js";
import type { TrackerSecrets } from "../tracker-secrets.js";
import type { TrackerConnect } from "../trackers/connect.js";
import type { TrackerLinkStore } from "../trackers/link-store.js";
import type { TrackerService } from "../trackers/service.js";
import type { TrackerSync } from "../trackers/sync.js";
import { TraktError } from "../trackers/trakt-client.js";
import { asyncRoute, viewerOf, type RouteContext } from "./context.js";

export interface TrackerRoutesDeps extends RouteContext {
  connect: TrackerConnect;
  service: TrackerService;
  sync: TrackerSync;
  links: TrackerLinkStore;
  secrets: TrackerSecrets;
  clientId(): string | undefined;
}

const unavailable = () => new AppError("Trackers require database storage.", "err.trackersUnavailable", 409);
const clientIdMissing = () => new AppError("The Tracker client id is not configured.", "err.trackerClientIdMissing", 409);
const keyUnavailable = () => new AppError("The Tracker secret vault is not available.", "err.trackerKeyUnavailable", 409);
const unreachable = () => new AppError("Trakt could not be reached.", "err.trackerUnreachable", 502);
const PROBE_TOKENS = JSON.stringify({
  accessToken: "vault-probe",
  refreshToken: "vault-probe",
  expiresAt: "1970-01-01T00:00:00.000Z",
});

export function registerTrackerRoutes(app: express.Application, deps: TrackerRoutesDeps): void {
  const userIdOf = (req: express.Request) => viewerOf(deps.currentUser(req)).id;
  const requireStorage = () => {
    if (!deps.links.enabled()) throw unavailable();
  };
  const probeKey = async (userId: string) => {
    if (typeof deps.secrets.put !== "function" || typeof deps.secrets.get !== "function") return;
    const binding = { userId, provider: "trakt" as const, serviceUserId: "availability-check" };
    let ref: string | undefined;
    try {
      ref = await deps.secrets.put(binding, PROBE_TOKENS);
      await deps.secrets.get(binding, ref);
    } catch {
      throw keyUnavailable();
    } finally {
      if (ref) await deps.secrets.remove?.(ref).catch(() => undefined);
    }
  };

  app.get("/api/trackers", (req, res) => {
    requireStorage();
    res.json(deps.service.overview(userIdOf(req)));
  });

  app.post("/api/trackers/trakt/connect", asyncRoute(async (req, res) => {
    requireStorage();
    const userId = userIdOf(req);
    if (!deps.clientId()) throw clientIdMissing();
    if (!deps.secrets.keyConfigured()) throw keyUnavailable();
    await probeKey(userId);
    try {
      res.json(await deps.connect.start(userId));
    } catch (error) {
      if (error instanceof AppError) throw error;
      if (error instanceof TraktError) throw unreachable();
      if ((error as { code?: unknown } | null)?.code === "secret-key-unavailable") throw keyUnavailable();
      throw error;
    }
  }));

  app.get("/api/trackers/trakt/connect", (req, res) => {
    requireStorage();
    res.json(deps.connect.status(userIdOf(req)));
  });

  app.delete("/api/trackers/trakt/connect", (req, res) => {
    requireStorage();
    deps.connect.cancel(userIdOf(req));
    res.status(204).end();
  });

  app.post("/api/trackers/trakt/sync", (req, res) => {
    requireStorage();
    const userId = userIdOf(req);
    if (!deps.links.link(userId, "trakt")) {
      throw new AppError("Trakt is not connected to this account.", "err.trackerNotLinked", 409);
    }
    deps.sync.request(userId);
    res.status(202).json({ syncing: true });
  });

  app.delete("/api/trackers/trakt", asyncRoute(async (req, res) => {
    requireStorage();
    await deps.service.disconnect(userIdOf(req), "trakt");
    res.status(204).end();
  }));
}
