import type express from "express";
import { AppError } from "../errors.js";
import { BACKUP_SCHEDULES, type BackupSchedule, type InstanceBackups } from "../instance-backup.js";
import type { InstanceRestores } from "../instance-restore.js";
import { verifyPassword } from "../auth.js";
import { assertStillAdmin } from "../roles.js";
import { matchFactor, spendFactor } from "../two-factor.js";
import { findUserById } from "../users.js";
import type { VerifyAccount } from "./auth.js";
import { asyncRoute, type RouteContext } from "./context.js";

export interface BackupsDeps extends Pick<RouteContext, "store" | "currentUser"> {
  backups: InstanceBackups;
  restores: InstanceRestores;
  verifyAccount: VerifyAccount;
}

/** Well before the sixty seconds after which common proxies cut a silent request. */
const CHECK_ANSWER_MS = 20_000;

/** Copies of the server's own data: when they are taken, which ones there are, one now, and going
 *  back to one. */
export function registerBackupRoutes(app: express.Express, { store, currentUser, backups, restores, verifyAccount }: BackupsDeps): void {
  const status = async () => ({ ...await backups.status(), ...await restores.status() });
  const text = (value: unknown) => typeof value === "string" ? value : undefined;

  app.get("/api/backups", asyncRoute(async (_req, res) => { res.json(await status()); }));

  app.patch("/api/backups", asyncRoute(async (req, res) => {
    const actor = currentUser(req);
    const schedule = req.body?.schedule as BackupSchedule;
    if (!BACKUP_SCHEDULES.includes(schedule)) throw new AppError("Unknown backup schedule.", "err.invalidRequest");
    await store.update((state) => {
      assertStillAdmin(state.users ?? [], actor);
      if (state.settings.instanceBackup === schedule) return false;
      state.settings.instanceBackup = schedule;
      return true;
    });
    res.json(await status());
  }));

  // Answered at once: a copy on a busy disk can outlast a proxy's patience. The page asks again.
  app.post("/api/backups", asyncRoute(async (_req, res) => {
    if (restores.active) throw new AppError("A backup is being restored.", "err.restoreRunning", 409);
    void backups.create().catch(() => undefined);
    res.status(202).json(await status());
  }));

  app.post("/api/backups/:name/check", asyncRoute(async (req, res) => {
    const preview = await restores.checkWithin(String(req.params.name), CHECK_ANSWER_MS);
    if (preview) res.json(preview);
    else res.status(202).json({ pending: true });
  }));

  // A session left open must not be enough to replace everybody's data.
  app.post("/api/backups/:name/restore", asyncRoute(async (req, res) => {
    const actor = currentUser(req);
    if (!actor) throw new AppError("Not signed in.", "err.notSignedIn", 401);
    const [code, recoveryCode] = [text(req.body?.code), text(req.body?.recoveryCode)];
    await verifyAccount(actor.id, async () => {
      if (!await verifyPassword(text(req.body?.currentPassword) ?? "", actor.passwordHash)) {
        throw new AppError("The current password is wrong.", "err.wrongCurrentPassword");
      }
      await store.update((state) => {
        assertStillAdmin(state.users ?? [], actor);
        const live = findUserById(state.users ?? [], actor.id)!;
        if (!live.twoFactor) return false;
        if (code === undefined && recoveryCode === undefined) {
          throw new AppError("Enter a code from your authenticator app or a recovery code.", "err.codeRequired", 400);
        }
        const matched = matchFactor(live.twoFactor, { code, recoveryCode });
        if (!matched) throw new AppError("The code is wrong.", "err.badCode", 400);
        const twoFactor = spendFactor(live.twoFactor, matched, { code, recoveryCode });
        state.users = (state.users ?? []).map((record) => record.id === live.id ? { ...record, twoFactor } : record);
        return true;
      });
    });
    await restores.start(String(req.params.name));
    res.status(202).json(await status());
  }));
}
