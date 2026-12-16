import type express from "express";
import { AppError } from "../errors.js";
import { subscribeUrl } from "../notifications/ntfy.js";
import { textFor } from "../notifications/render.js";
import { sameOriginOnly } from "../notifications/same-origin.js";
import type { SecurityNotifier } from "../notifications/security-events.js";
import type { CollectedMessage, PushCollector } from "../notifications/push-collect.js";
import type { NotificationTransport } from "../notifications/sender.js";
import { endpointId, serverOrigin, type DestinationRow, type NtfyChannel, type NotificationStore } from "../notifications/store.js";
import { deviceKeyOf } from "../devices.js";
import {
  ADMIN_KINDS, ALWAYS_ON_KINDS, NOTIFICATION_KINDS, defaultPrefs, type NotificationKind, type QuietHours,
} from "../notifications/types.js";
import { pushEndpointAllowed } from "../notifications/web-push.js";
import { asyncRoute, type RouteContext } from "./context.js";

export interface NotificationRouteDeps extends RouteContext {
  notifications: NotificationStore;
  transports: Partial<Record<string, NotificationTransport>>;
  language: (userId: string) => string;
  collector: Pick<PushCollector, "collectAll" | "queueTest">;
  vapidPublicKey: () => Promise<string>;
  security?: SecurityNotifier;
}

const TEST_COOLDOWN_MS = 30_000;
const invalidRequest = () => new AppError("The request was not understood.", "err.invalidRequest", 400);
const unavailable = () => new AppError(
  "Notifications are not available on this server.",
  "err.notificationsUnavailable",
  409,
);
const notFound = () => new AppError("The item was not found.", "err.itemNotFound", 404);
const quietPattern = /^([01]\d|2[0-3]):[0-5]\d$/;
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const base64urlPattern = /^[A-Za-z0-9_-]+$/;
const keyString = (value: unknown): value is string =>
  typeof value === "string" && value.length >= 1 && value.length <= 200 && base64urlPattern.test(value);
const requestOrigin = (req: express.Request): string => {
  const value = req.get("origin");
  if (!value) return "";
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") && url.origin !== "null"
      ? url.origin
      : "";
  } catch {
    return "";
  }
};

const jsonOnly: express.RequestHandler = (req, _res, next) => {
  if (typeof req.is(["application/json", "application/*+json"]) !== "string") {
    return next(new AppError("This request must be JSON.", "err.invalidRequest", 415));
  }
  next();
};

const adminServer = (value: unknown): string => {
  const invalid = () => new AppError(
    "Enter the ntfy server as an http or https address without a user name, query or fragment.",
    "err.ntfyServerInvalid",
    400,
  );
  if (typeof value !== "string") throw invalid();
  if (value === "") return "";
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw invalid();
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:")
    || url.username || url.password || url.search || url.hash) {
    throw invalid();
  }
  const normalized = url.href.replace(/\/+$/, "");
  if (normalized.length > 300) throw invalid();
  return normalized;
};

export function registerNotificationRoutes(app: express.Application, deps: NotificationRouteDeps): void {
  const account = (req: express.Request) => {
    const user = deps.currentUser(req);
    if (!user) throw new AppError("Not signed in.", "err.notSignedIn", 401);
    if (user.child) throw new AppError("This account may not do that.", "err.notAllowed", 403);
    return user;
  };
  const admin = (req: express.Request) => {
    const user = account(req);
    if (user.role !== "admin") throw new AppError("This account may not do that.", "err.notAllowed", 403);
    return user;
  };
  const requireAvailable = () => {
    if (!deps.notifications.available) throw unavailable();
  };
  const response = async (userId: string, isAdmin: boolean) => {
    const channel = deps.notifications.ntfyChannel();
    const channels = deps.notifications.available
      ? deps.notifications.channelsView()
      : { ntfy: false, push: false };
    return {
      available: deps.notifications.available,
      prefs: deps.notifications.available ? deps.notifications.prefsFor(userId) : defaultPrefs(isAdmin),
      destinations: deps.notifications.available
        ? deps.notifications.destinationsFor(userId).map((destination) => ({
            ...destination,
            ...(destination.kind === "ntfy" && destination.topic && channel.server
              ? { subscribeUrl: subscribeUrl(channel.server, destination.topic) }
              : {}),
          }))
        : [],
      channels,
      vapidPublicKey: deps.notifications.available && channels.push
        ? await deps.vapidPublicKey().catch((error: unknown) => {
            // A damaged key file switches off this browser's option, not the whole settings screen.
            console.error("[notifications] browser push keys could not be read:", error);
            return null;
          })
        : null,
      admin: isAdmin,
    };
  };
  const adminResponse = () => {
    const channel = deps.notifications.ntfyChannel();
    return {
      available: deps.notifications.available,
      ntfy: {
        enabled: channel.enabled,
        server: channel.server,
        allowLan: channel.allowLan,
        tokenSet: channel.token !== "",
      },
      push: { enabled: deps.notifications.available && deps.notifications.pushChannel().enabled },
    };
  };
  const testSentAt = new Map<string, number>();

  app.get("/api/notifications/settings", asyncRoute(async (req, res) => {
    res.setHeader("cache-control", "private, no-store");
    const user = account(req);
    // The web names its subscription when it checks it at start, so the device list can end
    // a lost device's notifications; matched against memory, written only when new.
    const endpoint = req.get("x-push-endpoint");
    const info = deps.currentSession(req);
    if (endpoint && info && deps.devices && deps.notifications.available
      && deps.notifications.destinationsFor(user.id).some((destination) => destination.endpointId === endpointId(endpoint))) {
      deps.devices.linkPush(deviceKeyOf(info), endpoint);
    }
    res.json(await response(user.id, user.role === "admin"));
  }));

  app.patch("/api/notifications/settings", sameOriginOnly, jsonOnly, asyncRoute(async (req, res) => {
    res.setHeader("cache-control", "private, no-store");
    const user = account(req);
    requireAvailable();
    if (!isObject(req.body)) throw invalidRequest();

    const isAdmin = user.role === "admin";
    const prefs = deps.notifications.prefsFor(user.id);
    const events = req.body.events;
    if (events !== undefined) {
      if (!isObject(events)) throw invalidRequest();
      for (const [kind, value] of Object.entries(events)) {
        if (!NOTIFICATION_KINDS.includes(kind as NotificationKind) || typeof value !== "boolean") throw invalidRequest();
        const known = kind as NotificationKind;
        if (ALWAYS_ON_KINDS.has(known)) {
          if (value === false) throw new AppError("Security alerts cannot be switched off.", "err.notAllowed", 403);
          if (!isAdmin) throw new AppError("This account may not do that.", "err.notAllowed", 403);
          continue;
        }
        if (value && ADMIN_KINDS.has(known) && !isAdmin) {
          throw new AppError("This account may not do that.", "err.notAllowed", 403);
        }
        prefs.events[known] = value;
      }
    }

    const allAccounts = req.body.allAccounts;
    if (allAccounts !== undefined) {
      if (typeof allAccounts !== "boolean") throw invalidRequest();
      if (allAccounts && !isAdmin) throw new AppError("This account may not do that.", "err.notAllowed", 403);
      prefs.allAccounts = allAccounts;
    }

    const quiet = req.body.quiet;
    if (quiet !== undefined) {
      if (quiet === null) {
        prefs.quiet = null;
      } else if (isObject(quiet)) {
        const from = quiet.from;
        const to = quiet.to;
        if (typeof from !== "string" || typeof to !== "string"
          || !quietPattern.test(from) || !quietPattern.test(to) || from === to) {
          throw invalidRequest();
        }
        prefs.quiet = { from, to } satisfies QuietHours;
      } else {
        throw invalidRequest();
      }
    }

    const saved = await deps.notifications.savePrefs(user.id, prefs);
    const view = await response(user.id, isAdmin);
    res.json({ ...view, prefs: saved });
  }));

  app.post("/api/notifications/push", sameOriginOnly, jsonOnly, asyncRoute(async (req, res) => {
    res.setHeader("cache-control", "private, no-store");
    const user = account(req);
    requireAvailable();
    if (!deps.notifications.pushChannel().enabled) {
      throw new AppError(
        "Browser notifications are not switched on on this server.",
        "err.pushOff",
        409,
      );
    }
    if (!isObject(req.body)) throw invalidRequest();
    const endpoint = req.body.endpoint;
    const keys = req.body.keys;
    const detail = req.body.detail;
    const previousEndpoint = req.body.previousEndpoint;
    if (typeof endpoint !== "string" || !isObject(keys) || !keyString(keys.p256dh) || !keyString(keys.auth)) {
      throw invalidRequest();
    }
    if (!pushEndpointAllowed(endpoint)) {
      throw new AppError(
        "This browser's push endpoint is not accepted.",
        "err.pushEndpointRefused",
        400,
      );
    }
    if (detail !== undefined && detail !== "titles" && detail !== "plain") throw invalidRequest();
    if (previousEndpoint !== undefined
      && (typeof previousEndpoint !== "string" || previousEndpoint.length > 1000)) {
      throw invalidRequest();
    }
    await deps.notifications.savePushSubscription(user.id, {
      endpoint,
      p256dh: keys.p256dh,
      auth: keys.auth,
      origin: requestOrigin(req),
      ...(detail === undefined ? {} : { detail }),
      ...(previousEndpoint === undefined ? {} : { previousEndpoint }),
    });
    const info = deps.currentSession(req);
    if (!info) {
      // The device was signed out while the subscription was being saved: it must not keep
      // receiving notifications that nothing in the device list can end any more.
      await deps.notifications.removePushEndpoint(user.id, endpoint);
      throw new AppError("Not signed in.", "err.notSignedIn", 401);
    }
    deps.devices?.linkPush(deviceKeyOf(info), endpoint);
    res.json(await response(user.id, user.role === "admin"));
  }));

  app.delete("/api/notifications/push", sameOriginOnly, jsonOnly, asyncRoute(async (req, res) => {
    res.setHeader("cache-control", "private, no-store");
    const user = account(req);
    requireAvailable();
    if (!isObject(req.body) || typeof req.body.endpoint !== "string" || req.body.endpoint.length > 1000) {
      throw invalidRequest();
    }
    if (await deps.notifications.removePushEndpoint(user.id, req.body.endpoint)) deps.devices?.unlinkPush(user.id, req.body.endpoint);
    res.json(await response(user.id, user.role === "admin"));
  }));

  app.post("/api/notifications/pending", sameOriginOnly, jsonOnly, asyncRoute(async (req, res) => {
    res.setHeader("cache-control", "private, no-store");
    const viewer = deps.currentUser(req);
    if (!viewer) throw new AppError("Not signed in.", "err.notSignedIn", 401);
    if (!isObject(req.body) || typeof req.body.endpoint !== "string" || req.body.endpoint.length > 1000) {
      throw invalidRequest();
    }
    const placeholder = (key: "notify.push.something" | "notify.push.otherProfile") => ({
      title: "Stremio Offline",
      body: textFor(key, deps.language(viewer.id)),
    });
    if (!deps.notifications.available) {
      res.json({
        viewer: viewer.id,
        child: Boolean(viewer.child),
        messages: [],
        placeholder: placeholder("notify.push.something"),
      });
      return;
    }
    const destination = await deps.notifications.pushDestinationByEndpoint(req.body.endpoint);
    let messages: CollectedMessage[] = [];
    let fallback = placeholder("notify.push.something");
    if (destination && destination.owner !== viewer.id) {
      fallback = placeholder("notify.push.otherProfile");
    } else if (destination && viewer.child) {
      fallback = placeholder("notify.push.otherProfile");
    } else if (destination && deps.notifications.channelsView().push) {
      // A channel the administrator switched off hands out nothing, not even what was queued.
      messages = await deps.collector.collectAll(destination);
    }
    res.json({
      viewer: viewer.id,
      child: Boolean(viewer.child),
      messages,
      placeholder: messages.length ? null : fallback,
    });
  }));

  app.post("/api/notifications/ntfy", sameOriginOnly, jsonOnly, asyncRoute(async (req, res) => {
    res.setHeader("cache-control", "private, no-store");
    const user = account(req);
    requireAvailable();
    if (!deps.notifications.channelsView().ntfy) {
      throw new AppError(
        "Notifications through ntfy are not switched on on this server.",
        "err.notificationChannelOff",
        409,
      );
    }
    const existing = user.role === "admin"
      ? deps.notifications.destinationsFor(user.id).find((destination) => destination.kind === "ntfy")
      : undefined;
    const old = existing && deps.security ? await deps.notifications.destinationRow(existing.id) : undefined;
    if (old && deps.security) await deps.security.farewell("topicRegenerated", [old]);
    await deps.notifications.createOrRegenerateNtfy(
      user.id,
      () => deps.security?.stageEvent({ change: "topicRegenerated", accountId: user.id }) ?? [],
    );
    res.json(await response(user.id, user.role === "admin"));
  }));

  app.patch("/api/notifications/destinations/:id", sameOriginOnly, jsonOnly, asyncRoute(async (req, res) => {
    res.setHeader("cache-control", "private, no-store");
    const user = account(req);
    requireAvailable();
    const id = String(req.params.id);
    if (!isObject(req.body) || (req.body.detail !== "titles" && req.body.detail !== "plain")) {
      throw invalidRequest();
    }
    const destination = await deps.notifications.setDestinationDetail(user.id, id, req.body.detail);
    if (!destination) throw notFound();
    res.json(await response(user.id, user.role === "admin"));
  }));

  app.delete("/api/notifications/destinations/:id", sameOriginOnly, jsonOnly, asyncRoute(async (req, res) => {
    res.setHeader("cache-control", "private, no-store");
    const user = account(req);
    requireAvailable();
    const id = String(req.params.id);
    if (!deps.notifications.ownedDestination(user.id, id)) throw notFound();
    const row = user.role === "admin" && deps.security
      ? await deps.notifications.destinationRow(id)
      : undefined;
    if (row && deps.security) await deps.security.farewell("destinationRemoved", [row]);
    await deps.notifications.removeDestination(
      user.id,
      id,
      (deleted) => deps.security?.stageEvent({ change: "destinationRemoved", accountId: user.id }, deleted) ?? [],
    );
    res.json(await response(user.id, user.role === "admin"));
  }));

  app.post(
    "/api/notifications/destinations/:id/test",
    sameOriginOnly,
    jsonOnly,
    asyncRoute(async (req, res) => {
      res.setHeader("cache-control", "private, no-store");
      const user = account(req);
      requireAvailable();
      const destination = await deps.notifications.destinationRow(String(req.params.id));
      if (!destination || destination.owner !== user.id) throw notFound();

      const now = Date.now();
      const previous = testSentAt.get(destination.id);
      if (previous !== undefined && now - previous < TEST_COOLDOWN_MS) {
        throw new AppError(
          "A test was sent a moment ago, try again shortly.",
          "err.notificationTestCooldown",
          429,
        );
      }
      testSentAt.set(destination.id, now);

      const transport = deps.transports[destination.kind];
      let ok = false;
      if (transport) {
        try {
          if (destination.kind === "push") deps.collector.queueTest(destination.id);
          const result = await transport.send(destination, {
            title: "Stremio Offline",
            body: textFor("notify.test", deps.language(user.id)),
            kind: "queue.resumed",
            urgent: false,
            deliveryId: "test",
          });
          ok = result.ok;
          if (!result.ok) {
            if (result.gone === "disable") {
              await deps.notifications.disableDestination(destination.id, result.reason);
            } else if (result.gone === "delete") {
              await deps.notifications.deleteDestination(destination.id);
            }
          }
        } catch {
          ok = false;
        }
      }
      res.json({ ok });
    }),
  );

  app.get("/api/notifications/admin", (req, res) => {
    res.setHeader("cache-control", "private, no-store");
    admin(req);
    res.json(adminResponse());
  });

  app.patch("/api/notifications/admin", sameOriginOnly, jsonOnly, asyncRoute(async (req, res) => {
    res.setHeader("cache-control", "private, no-store");
    const user = admin(req);
    requireAvailable();
    if (!isObject(req.body) || (req.body.ntfy === undefined && req.body.push === undefined)) {
      throw invalidRequest();
    }
    let pushEnabled: boolean | undefined;
    if (req.body.push !== undefined) {
      if (!isObject(req.body.push) || typeof req.body.push.enabled !== "boolean") throw invalidRequest();
      pushEnabled = req.body.push.enabled;
    }
    if (req.body.ntfy !== undefined) {
      if (!isObject(req.body.ntfy)) throw invalidRequest();
      const patch: Partial<NtfyChannel> = {};
      const input = req.body.ntfy;
      if (input.enabled !== undefined) {
        if (typeof input.enabled !== "boolean") throw invalidRequest();
        patch.enabled = input.enabled;
      }
      if (input.server !== undefined) patch.server = adminServer(input.server);
      if (input.allowLan !== undefined) {
        if (typeof input.allowLan !== "boolean") throw invalidRequest();
        patch.allowLan = input.allowLan;
      }
      if (input.token !== undefined) {
        if (typeof input.token !== "string") throw invalidRequest();
        const token = input.token.trim();
        if (token.length > 200) throw invalidRequest();
        patch.token = token;
      }
      if (input.expectedOrigin !== undefined && typeof input.expectedOrigin !== "string") throw invalidRequest();
      // A token without a new address is for the server the caller saw; without saying which,
      // it could land on one another tab has switched to meanwhile.
      if (patch.token !== undefined && patch.server === undefined && input.expectedOrigin === undefined) throw invalidRequest();
      const oldChannel = deps.notifications.ntfyChannel();
      if (typeof input.expectedOrigin === "string" && serverOrigin(oldChannel.server) !== input.expectedOrigin) {
        throw new AppError(
          "The ntfy server was changed in the meantime. Check the address and enter the token again.",
          "err.ntfyServerChanged",
          409,
        );
      }
      // Anything that can stop the current server from receiving counts: switching it off, another
      // address or path, another token (a wrong one disables every destination on its first 401) and
      // the home-network switch. A channel that was not delivering yet has nothing to silence.
      const delivering = oldChannel.enabled && oldChannel.server !== "";
      const changed = delivering && (
        patch.enabled === false
        || (patch.server !== undefined && patch.server !== oldChannel.server)
        || (patch.token !== undefined && patch.token !== oldChannel.token)
        || (patch.allowLan !== undefined && patch.allowLan !== oldChannel.allowLan)
      );
      if (changed && deps.security) {
        const destinations = (await Promise.all(deps.store.users()
          .filter((recipient) => recipient.role === "admin" && !recipient.child && !recipient.disabled)
          .flatMap((recipient) => deps.notifications.destinationsFor(recipient.id)
            .filter((destination) => destination.kind === "ntfy" && destination.disabledReason === null)
            .map((destination) => deps.notifications.destinationRow(destination.id)))))
          .filter((destination): destination is DestinationRow => destination !== undefined);
        await deps.security.farewell("channelChanged", destinations);
      }
      await deps.notifications.saveNtfyChannel(patch, {
        ...(typeof input.expectedOrigin === "string" ? { expectedOrigin: input.expectedOrigin } : {}),
        // Queued in the same write as the new channel: a crash cannot keep one without the other.
        stage: () => changed ? deps.security?.stageEvent({ change: "channelChanged", accountId: user.id }) ?? [] : [],
      });
    }
    if (pushEnabled !== undefined) await deps.notifications.savePushChannel(pushEnabled);
    res.json(adminResponse());
  }));

  app.use("/api/notifications", (error: unknown, req: express.Request, _res: express.Response, next: express.NextFunction) => {
    const type = (error as { type?: unknown } | null)?.type;
    if (["PATCH", "POST", "DELETE"].includes(req.method) && type === "entity.parse.failed") {
      return next(invalidRequest());
    }
    next(error);
  });
}
