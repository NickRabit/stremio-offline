import type express from "express";
import { verifyPassword } from "../auth.js";
import { desktopRecoveryDigest, newDesktopRecoveryKey } from "../desktop-recovery.js";
import { AppError } from "../errors.js";
import { log } from "../logger.js";
import { authRequestLimiter } from "../request-limits.js";
import { restrictedMode } from "../restricted.js";
import { ForbiddenError } from "../roles.js";
import { matchRecoveryCode, verifyTotp } from "../totp.js";
import { findUserById, twoFactorSetupRequired, type UserRecord } from "../users.js";
import { asyncRoute, type RouteContext } from "./context.js";

const available = (): boolean =>
  process.env.DESKTOP_LOCAL_BACKEND === "1" && !restrictedMode();

const actorOf = (ctx: RouteContext, req: express.Request): UserRecord => {
  const actor = ctx.currentUser(req);
  if (!actor) throw new AppError("Not signed in.", "err.notSignedIn", 401);
  return actor;
};

export function registerDesktopRecoveryKeyRoutes(app: express.Application, ctx: RouteContext,
  verifyAccount: (userId: string, verify: () => Promise<void>) => Promise<void>,
): void {
  app.get("/api/auth/desktop-recovery-key", (req, res) => {
    const actor = actorOf(ctx, req);
    if (actor.child) throw new ForbiddenError();
    res.setHeader("cache-control", "private, no-store");
    if (!available()) return res.json({ available: false, enabled: false });
    res.json({
      available: true,
      enabled: Boolean(actor.desktopRecoveryKey),
      ...(actor.desktopRecoveryKey ? { createdAt: actor.desktopRecoveryKey.createdAt } : {}),
    });
  });

  app.post("/api/auth/desktop-recovery-key", authRequestLimiter({
    userId: (req) => ctx.currentUser(req)?.id,
  }), asyncRoute(async (req, res) => {
    const actor = actorOf(ctx, req);
    if (!available()) throw new AppError("Desktop recovery keys are not available here.", "err.desktopRecoveryUnavailable", 409);
    if (actor.child) throw new ForbiddenError();
    const key = newDesktopRecoveryKey();
    let createdAt = "";
    await verifyAccount(actor.id, async () => {
      const currentPassword = typeof req.body?.currentPassword === "string" ? req.body.currentPassword : "";
      if (!await verifyPassword(currentPassword, actor.passwordHash)) {
        throw new AppError("The current password is wrong.", "err.wrongCurrentPassword");
      }
      const code = typeof req.body?.code === "string" ? req.body.code : undefined;
      const recoveryCode = typeof req.body?.recoveryCode === "string" ? req.body.recoveryCode : undefined;
      await ctx.store.update((state) => {
        if (!available()) throw new AppError("Desktop recovery keys are not available here.", "err.desktopRecoveryUnavailable", 409);
        const live = findUserById(state.users ?? [], actor.id);
        if (!live || live.disabled || live.secret !== actor.secret) {
          throw new AppError("Not signed in.", "err.notSignedIn", 401);
        }
        if (live.child) throw new ForbiddenError();
        if (twoFactorSetupRequired(live, state.settings)) {
          throw new AppError("Set up two-factor sign-in before continuing.", "err.twoFactorSetupRequired", 403);
        }
        let twoFactor = live.twoFactor;
        if (twoFactor) {
          if (code !== undefined) {
            const step = verifyTotp(twoFactor.secret, code, twoFactor.lastStep);
            if (step === undefined) throw new AppError("The code is wrong.", "err.badCode", 400);
            twoFactor = { ...twoFactor, lastStep: step };
          } else if (recoveryCode !== undefined) {
            const index = matchRecoveryCode(twoFactor.recovery, recoveryCode);
            if (index === -1) throw new AppError("The code is wrong.", "err.badCode", 400);
            twoFactor = { ...twoFactor, recovery: twoFactor.recovery.filter((_hash, current) => current !== index) };
          } else {
            throw new AppError("Enter a code from your authenticator app or a recovery code.", "err.codeRequired", 400);
          }
        }
        createdAt = new Date().toISOString();
        state.users = (state.users ?? []).map((user) => user.id === live.id ? {
          ...user,
          ...(twoFactor ? { twoFactor } : {}),
          desktopRecoveryKey: { digest: desktopRecoveryDigest(key), createdAt },
        } : user);
      });
    });
    res.setHeader("cache-control", "private, no-store");
    log("INFO", "Desktop recovery key replaced", {
      actor: actor.username, actorId: actor.id, username: actor.username, userId: actor.id,
    });
    res.json({ key, createdAt });
  }));
}
