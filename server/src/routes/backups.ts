import type express from "express";
import { AppError } from "../errors.js";
import { BACKUP_SCHEDULES, type BackupSchedule, type InstanceBackups } from "../instance-backup.js";
import { assertStillAdmin } from "../roles.js";
import { asyncRoute, type RouteContext } from "./context.js";

export interface BackupsDeps extends Pick<RouteContext, "store" | "currentUser"> { backups: InstanceBackups }

/** Copies of the server's own data: when they are taken, which ones there are, and one now. */
export function registerBackupRoutes(app: express.Express, { store, currentUser, backups }: BackupsDeps): void {
  app.get("/api/backups", asyncRoute(async (_req, res) => { res.json(await backups.status()); }));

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
    res.json(await backups.status());
  }));

  // Answered at once: a copy on a busy disk can outlast a proxy's patience. The page asks again.
  app.post("/api/backups", asyncRoute(async (_req, res) => {
    void backups.create().catch(() => undefined);
    res.status(202).json(await backups.status());
  }));
}
