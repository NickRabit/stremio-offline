import type express from "express";
import { pruneRevoked, revocationExpiry, sessionCookie, sessionLifetimeMs } from "../auth.js";
import { clientAddress, clientAddressLabel } from "../client-address.js";
import { AppError } from "../errors.js";
import { log } from "../logger.js";
import { PairingError, PairingRegistry } from "../pairing.js";
import { authRequestLimiter } from "../request-limits.js";
import { assertUnrestricted } from "../restricted.js";
import type { RouteContext } from "./context.js";

/** A phone-reachable address the operator configured for this instance, or nothing. A loopback
 *  host is refused: a QR pointing at it opens the phone itself. */
export const parsePublicUrl = (value: string | undefined): string | undefined => {
  if (!value?.trim()) return undefined;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    if (url.username || url.password || url.search || url.hash) return undefined;
    const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    if (host === "localhost" || host.endsWith(".localhost") || host === "::1" || /^127\./.test(host) || host === "0.0.0.0") return undefined;
    return url.href.endsWith("/") ? url.href : `${url.href}/`;
  } catch {
    return undefined;
  }
};

const JSON_ONLY = (req: express.Request): boolean =>
  typeof req.is(["application/json", "application/*+json"]) === "string";

const auditLogContext = (
  event: string | undefined,
  fallback: Record<string, unknown>,
): Record<string, unknown> => event ? { event } : fallback;

export function registerPairingRoutes(
  app: express.Application,
  ctx: RouteContext,
  registry = new PairingRegistry(),
  publicUrl = parsePublicUrl(process.env.PUBLIC_URL),
): void {
  const privateResponse: express.RequestHandler = (req, res, next) => {
    res.setHeader("cache-control", "private, no-store");
    res.setHeader("pragma", "no-cache");
    if (!JSON_ONLY(req)) return next(new AppError("This request must be JSON.", "err.invalidRequest", 415));
    next();
  };
  const browserIntent: express.RequestHandler = (req, _res, next) => {
    const fetchSite = req.get("sec-fetch-site");
    if (fetchSite !== undefined && fetchSite !== "same-origin") {
      return next(new AppError("This account may not do that.", "err.notAllowed", 403));
    }
    if (req.get("x-pairing-intent") !== "approve") {
      return next(new AppError("This account may not do that.", "err.notAllowed", 403));
    }
    next();
  };
  const startLimit = authRequestLimiter({ userId: () => undefined });
  const approvalLimit = authRequestLimiter({ userId: (req) => ctx.currentUser(req)?.id });
  const pollLimit = authRequestLimiter({ userId: () => undefined, limit: 120 });

  const authority = (req: express.Request) => {
    assertUnrestricted();
    const session = ctx.currentSession(req);
    const user = ctx.currentUser(req);
    if (!session || !user) throw new AppError("Not signed in.", "err.notSignedIn", 401);
    if (user.mustChangePassword) {
      throw new AppError("Change your password before continuing.", "err.mustChangePassword", 403);
    }
    ctx.requireAccess(req);
    return { session, user };
  };

  app.post("/api/auth/pair/start", privateResponse, startLimit, (req, res) => {
    assertUnrestricted();
    if (ctx.needsSetup()) throw new AppError("No account has been created yet.", "err.noAccount", 409);
    const started = registry.start(req.body?.deviceLabel);
    res.status(201).json(publicUrl ? { ...started, publicUrl } : started);
  });

  /** Stores the revocation first and forgets the record only once that write landed. */
  const cancel = async (pollToken: unknown) => {
    const cancelled = registry.cancel(pollToken);
    const issued = cancelled.revoke;
    if (issued) {
      await ctx.store.update((state) => {
        state.users = (state.users ?? []).map((user) => user.id === issued.userId
          ? {
            ...user,
            revoked: {
              ...pruneRevoked(user.revoked),
              [issued.sid]: revocationExpiry(
                { expiresAt: issued.expiresAt, maxExpiresAt: issued.expiresAt },
                sessionLifetimeMs(user),
                Date.now(),
              ),
            },
          }
          : user);
      });
    }
    cancelled.forget();
  };

  app.post("/api/auth/pair/poll", privateResponse, pollLimit, async (req, res, next) => {
    try {
      assertUnrestricted();
      // A browser that asks for this signs in only while it is still signed out: a password
      // sign-in in another tab must not be replaced by a phone approval that arrives later.
      const session = req.body?.signedOut === true ? ctx.currentSession(req) : undefined;
      if (session && !registry.issuedTo(req.body?.pollToken, session.sid)) {
        await cancel(req.body?.pollToken);
        throw new AppError("This browser is already signed in.", "err.pairAlreadySignedIn", 409);
      }
      const result = registry.poll(req.body?.pollToken, ctx.store.users(), (id) => ctx.store.prefs(id).uiLanguage);
      if (result.status === "pending") return res.json({ status: "pending" });
      res.setHeader("set-cookie", sessionCookie(
        result.token,
        true,
        ctx.isSecure(req),
        result.maxAgeSeconds,
      ));
      if (result.firstDelivery) {
        const client = clientAddress(req);
        const event = await (ctx.signInHistory?.record({
          outcome: "success",
          address: client,
          userId: result.userId,
          userAgent: req.get("user-agent"),
        }) ?? Promise.resolve(undefined));
        log("INFO", "Sign-in", auditLogContext(event, {
          username: result.username,
          from: clientAddressLabel(client),
        }));
      }
      return res.json({
        status: "approved",
        username: result.username,
        role: result.role,
        language: result.language,
      });
    } catch (error) {
      if (error instanceof PairingError && error.retryAfterMs) {
        res.setHeader("retry-after", String(Math.max(1, Math.ceil(error.retryAfterMs / 1000))));
      }
      next(error);
    }
  });

  app.post("/api/auth/pair/cancel", privateResponse, pollLimit, async (req, res, next) => {
    try {
      await cancel(req.body?.pollToken);
      res.status(204).end();
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/auth/pair/inspect", privateResponse, browserIntent, approvalLimit, (req, res) => {
    const { session } = authority(req);
    res.json(registry.inspect(req.body?.code, session, ctx.store.users()));
  });

  app.post("/api/auth/pair/approve", privateResponse, browserIntent, approvalLimit, (req, res) => {
    const { session } = authority(req);
    registry.approve(req.body?.code, req.body?.nonce, session, ctx.store.users());
    res.status(204).end();
  });

  app.post("/api/auth/pair/deny", privateResponse, browserIntent, approvalLimit, (req, res) => {
    const { session } = authority(req);
    registry.deny(req.body?.code, req.body?.nonce, session, ctx.store.users());
    res.status(204).end();
  });
}
