import type express from "express";
import {
  deviceCookie, pruneRevoked, revocationExpiry, sessionCookie, sessionLifetimeMs,
} from "../auth.js";
import { clientAddress, clientAddressLabel } from "../client-address.js";
import {
  compensateHandoff, deviceCookieValue, ensureRecord, handOff, handoffSnapshot, hashDeviceSecret,
  newDeviceSecret, PENDING_CREDENTIAL_MS, type HandoffSnapshot,
} from "../device-accounts.js";
import { AppError } from "../errors.js";
import { log } from "../logger.js";
import { PairingError, PairingRegistry } from "../pairing.js";
import { authRequestLimiter } from "../request-limits.js";
import { assertUnrestricted } from "../restricted.js";
import { signInGuard } from "../sign-in-guard.js";
import { SignInPolicyError } from "../sign-in-policy.js";
import { findUserById } from "../users.js";
import { sendSignInUnavailable, sendSourceBan } from "./auth.js";
import { asyncRoute, type RouteContext } from "./context.js";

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
  const guard = signInGuard(ctx);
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

  app.post("/api/auth/pair/start", privateResponse, startLimit, asyncRoute(async (req, res) => {
    assertUnrestricted();
    const client = clientAddress(req);
    const device = ctx.currentDevice(req);
    const deviceCredential = device?.record ? device.record.credential ?? null : undefined;
    try {
      const verdict = await guard.sourceBan(client);
      if (verdict.banned) {
        await guard.refusal({ outcome: "throttled", address: client, userAgent: req.get("user-agent") });
        return sendSourceBan(res, verdict);
      }
    } catch (error) {
      if (error instanceof SignInPolicyError) return sendSignInUnavailable(res);
      throw error;
    }
    if (ctx.needsSetup()) throw new AppError("No account has been created yet.", "err.noAccount", 409);
    const started = registry.start(req.body?.deviceLabel, device?.key, deviceCredential);
    res.status(201).json(publicUrl ? { ...started, publicUrl } : started);
  }));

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
      const client = clientAddress(req);
      const userAgent = req.get("user-agent");
      type Decision =
        | { kind: "banned"; verdict: Extract<Awaited<ReturnType<typeof guard.sourceBan>>, { banned: true }> }
        | { kind: "pending" }
        | { kind: "approved"; cookie: string; deviceCookie?: string; event?: string; result: Extract<ReturnType<typeof registry.poll>, { status: "approved" }> }
        | { kind: "unavailable" };
      const decision = await guard.run(async (gate): Promise<Decision> => {
        const verdict = await gate.sourceBan(client);
        if (verdict.banned) {
          await guard.refusal({ outcome: "throttled", address: client, userAgent });
          return { kind: "banned", verdict };
        }
        const approvedUser = registry.approvedUser(req.body?.pollToken);
        // Held as pending while the account is locked, without touching the record, so the
        // first poll after the lock still delivers once. Not recorded: a device polls every few
        // seconds and a write per poll would be noise on the disk, not a sign-in attempt.
        if (approvedUser && await gate.isLocked({ kind: "account", id: approvedUser })) {
          return { kind: "pending" };
        }
        // A browser that asks for this signs in only while it is still signed out: a password
        // sign-in in another tab must not be replaced by a phone approval that arrives later.
        const session = req.body?.signedOut === true ? ctx.currentSession(req) : undefined;
        if (session && !registry.issuedTo(req.body?.pollToken, session.sid)) {
          await cancel(req.body?.pollToken);
          throw new AppError("This browser is already signed in.", "err.pairAlreadySignedIn", 409);
        }
        const result = registry.poll(
          req.body?.pollToken,
          ctx.store.users(),
          (id) => ctx.store.prefs(id).uiLanguage,
          (key, sid) => ctx.store.deviceAccounts()[key]?.active?.sid === sid,
        );
        if (result.status === "pending") return { kind: "pending" };
        let deviceCredential: string | undefined;
        let revoked: string[] = [];
        let previous: HandoffSnapshot = { previousChildLatch: false };
        let event: string | undefined;
        if (result.firstDelivery) {
          const now = Date.now();
          const secret = newDeviceSecret();
          const hash = hashDeviceSecret(secret);
          const presented = ctx.currentSession(req);
          await ctx.store.update((state) => {
            if (!registry.approvalStillValid(req.body?.pollToken, state.users ?? [])) {
              throw new PairingError("This code is invalid or no longer available.", "err.pairInvalid", 410);
            }
            const live = findUserById(state.users ?? [], result.userId);
            if (!live) throw new PairingError("This code is invalid or no longer available.", "err.pairInvalid", 410);
            const existing = state.deviceAccounts?.[result.deviceKey];
            if (result.deviceCredential !== undefined
              && (!existing || existing.credential !== (result.deviceCredential ?? undefined))) {
              throw new PairingError("This code is invalid or no longer available.", "err.pairInvalid", 410);
            }
            previous = handoffSnapshot(existing, live.id);
            revoked = handOff(state, {
              key: result.deviceKey,
              user: live,
              sid: result.sid,
              expiresAt: result.expiresAt,
              remember: true,
              description: result.deviceLabel,
              proof: true,
              ...(presented ? { presented } : {}),
              ...(existing?.active
                ? { registryExpiresAt: ctx.devices?.expiryOf(result.deviceKey, existing.active.sid) }
                : {}),
            }, now).revoked;
            if (!existing) {
              const record = ensureRecord(state, result.deviceKey, result.deviceLabel);
              record.pending = [{ hash, until: now + PENDING_CREDENTIAL_MS }];
              deviceCredential = deviceCookieValue(result.deviceKey, secret);
            }
          });
          for (const sid of revoked) await ctx.stopOwnedPlayback(sid);
          try {
            event = await gate.record({
              outcome: "success",
              address: client,
              userId: result.userId,
              userAgent,
              deviceName: result.deviceLabel,
            });
          } catch (error) {
            await ctx.store.update((state) => compensateHandoff(state, {
              key: result.deviceKey,
              userId: result.userId,
              sid: result.sid,
              expiresAt: result.expiresAt,
              ...previous,
            }, Date.now()));
            const cancelled = registry.cancel(req.body?.pollToken);
            cancelled.forget();
            if (error instanceof SignInPolicyError) {
              return { kind: "unavailable" };
            }
            throw error;
          }
        }
        return {
          kind: "approved",
          cookie: sessionCookie(result.token, true, ctx.isSecure(req), result.maxAgeSeconds),
          ...(deviceCredential ? { deviceCookie: deviceCookie(deviceCredential, ctx.isSecure(req)) } : {}),
          event,
          result,
        };
      });
      if (decision.kind === "banned") return sendSourceBan(res, decision.verdict);
      if (decision.kind === "pending") return res.json({ status: "pending" });
      if (decision.kind === "unavailable") return sendSignInUnavailable(res);
      res.append("set-cookie", decision.cookie);
      if (decision.deviceCookie) res.append("set-cookie", decision.deviceCookie);
      if (decision.result.firstDelivery) {
        log("INFO", "Sign-in", auditLogContext(decision.event, {
          username: decision.result.username,
          from: clientAddressLabel(client),
        }));
      }
      return res.json({
        status: "approved",
        username: decision.result.username,
        role: decision.result.role,
        language: decision.result.language,
      });
    } catch (error) {
      if (error instanceof PairingError && error.retryAfterMs) {
        res.setHeader("retry-after", String(Math.max(1, Math.ceil(error.retryAfterMs / 1000))));
      }
      if (error instanceof SignInPolicyError) return sendSignInUnavailable(res);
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

  app.post("/api/auth/pair/approve", privateResponse, browserIntent, approvalLimit, async (req, res, next) => {
    try {
      const { session, user } = authority(req);
      const locked = await guard.run(async (gate) => {
        if (await gate.isLocked({ kind: "account", id: user.id })) {
          await guard.refusal({
            outcome: "throttled",
            address: clientAddress(req),
            userAgent: req.get("user-agent"),
          });
          return true;
        }
        registry.approve(req.body?.code, req.body?.nonce, session, ctx.store.users());
        return false;
      });
      if (locked) throw new AppError("This account may not do that.", "err.notAllowed", 403);
      res.status(204).end();
    } catch (error) {
      if (error instanceof SignInPolicyError) return sendSignInUnavailable(res);
      next(error);
    }
  });

  app.post("/api/auth/pair/deny", privateResponse, browserIntent, approvalLimit, (req, res) => {
    const { session } = authority(req);
    registry.deny(req.body?.code, req.body?.nonce, session, ctx.store.users());
    res.status(204).end();
  });
}
