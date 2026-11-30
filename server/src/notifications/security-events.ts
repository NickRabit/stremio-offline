import { createHash, randomUUID } from "node:crypto";
import { log } from "../logger.js";
import type { AppDatabase, Statement } from "../storage/app-database.js";
import type { UserRecord } from "../users.js";
import { renderMessage } from "./render.js";
import type { DestinationRow, NotificationStore } from "./store.js";
import type { NotificationTransport } from "./sender.js";
import { recipientsFor, type NotificationKind } from "./types.js";

export type SecurityChange =
  | "adminCreated"
  | "adminPromoted"
  | "adminDemoted"
  | "adminDisabled"
  | "adminEnabled"
  | "adminDeleted"
  | "twoFactorSelfOff"
  | "twoFactorAdminOff"
  | "twoFactorRequirementOff"
  | "appAdded"
  | "appRemoved"
  | "recoveryCodes"
  | "passwordChanged"
  | "passwordReset"
  | "recoverySignIn"
  | "destinationRemoved"
  | "topicRegenerated"
  | "channelChanged"
  | "envReset"
  | "desktopRecovery";

export const SECURITY_KIND_OF: Readonly<Record<SecurityChange, NotificationKind>> = {
  adminCreated: `security.admins`,
  adminPromoted: `security.admins`,
  adminDemoted: `security.admins`,
  adminDisabled: `security.admins`,
  adminEnabled: `security.admins`,
  adminDeleted: `security.admins`,
  twoFactorSelfOff: `security.twoFactorWeakened`,
  twoFactorAdminOff: `security.twoFactorWeakened`,
  twoFactorRequirementOff: `security.twoFactorWeakened`,
  appAdded: `security.adminSignIn`,
  appRemoved: `security.adminSignIn`,
  recoveryCodes: `security.adminSignIn`,
  passwordChanged: `security.adminSignIn`,
  passwordReset: `security.adminSignIn`,
  recoverySignIn: `security.adminSignIn`,
  destinationRemoved: `security.adminSignIn`,
  topicRegenerated: `security.adminSignIn`,
  channelChanged: `security.adminSignIn`,
  envReset: `security.passwordEnvReset`,
  desktopRecovery: `security.passwordEnvReset`,
};

export interface SecurityEvent {
  change: SecurityChange;
  /** The account the change is about. For `twoFactorRequirementOff`, `channelChanged`,
   *  `destinationRemoved` and `topicRegenerated`: the administrator who made it. */
  accountId: string;
}

export interface SecurityNotifierDeps {
  database: AppDatabase | undefined;
  notifications: NotificationStore;
  users: () => readonly UserRecord[];
  settings: () => { requireAdminTwoFactor?: boolean };
  transports: Partial<Record<string, NotificationTransport>>;
  language: (userId: string) => string;
  now?: () => number;
  newId?: () => string;
  log?: typeof log;
}

interface SecurityIntent {
  id: string;
  change: string;
  account: string;
  fingerprint: string;
}

const ALWAYS_ON_AFTER = new Set<SecurityChange>(["adminCreated", "adminPromoted"]);
const COMPLETE_WHEN_CHANGED = new Set<SecurityChange>([
  "adminDemoted",
  "adminDisabled",
  "adminDeleted",
]);
const FAREWELL_TIMEOUT_MS = 5_000;

const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error);

export class SecurityNotifier {
  private readonly database: AppDatabase | undefined;
  private readonly notifications: NotificationStore;
  private readonly users: () => readonly UserRecord[];
  private readonly settings: () => { requireAdminTwoFactor?: boolean };
  private readonly transports: Partial<Record<string, NotificationTransport>>;
  private readonly language: (userId: string) => string;
  private readonly now: () => number;
  private readonly newId: () => string;
  private readonly logger: typeof log;

  constructor(deps: SecurityNotifierDeps) {
    this.database = deps.database;
    this.notifications = deps.notifications;
    this.users = deps.users;
    this.settings = deps.settings;
    this.transports = deps.transports;
    this.language = deps.language;
    this.now = deps.now ?? Date.now;
    this.newId = deps.newId ?? randomUUID;
    this.logger = deps.log ?? log;
  }

  async around<T>(event: SecurityEvent, change: () => Promise<T>): Promise<T> {
    const database = this.database;
    if (!database || !this.notifications.available) return await change();

    const before = this.user(event.accountId);
    const judgedAfter = ALWAYS_ON_AFTER.has(event.change);
    if (!judgedAfter && !this.isAdmin(before)) return await change();

    const id = this.newId();
    const fingerprint = this.fingerprint(before);
    await database.run(
      "INSERT INTO security_intents (id, change, account, fingerprint, created_at) VALUES (?, ?, ?, ?, ?)",
      [id, event.change, event.accountId, fingerprint, new Date(this.now()).toISOString()],
    );

    let result: T;
    try {
      result = await change();
    } catch (error) {
      await database.run("DELETE FROM security_intents WHERE id = ?", [id]).catch((cleanupError) => {
        this.logger("ERROR", "Security intent cleanup failed", {
          intent: id,
          reason: messageOf(cleanupError),
        });
      });
      throw error;
    }

    try {
      const after = this.user(event.accountId);
      const concerns = judgedAfter
        ? this.isAdmin(after)
        : true;
      if (!concerns) {
        await database.run("DELETE FROM security_intents WHERE id = ?", [id]);
      } else if (
        (event.change === "envReset" || event.change === "desktopRecovery")
        && this.fingerprint(after) === fingerprint
      ) {
        await database.run("DELETE FROM security_intents WHERE id = ?", [id]);
      } else {
        await this.complete(event, id, true);
      }
    } catch (error) {
      this.logger("ERROR", "Security event could not be completed", {
        change: event.change,
        intent: id,
        reason: messageOf(error),
      });
    }
    return result;
  }

  async raise(event: SecurityEvent): Promise<void> {
    if (!this.database || !this.notifications.available) return;
    if (!this.isAdmin(this.user(event.accountId))) return;
    const id = this.newId();
    try {
      await this.complete(event, id, false);
    } catch (error) {
      this.logger("ERROR", "Security event could not be completed", {
        change: event.change,
        event: id,
        reason: messageOf(error),
      });
    }
  }

  async farewell(change: SecurityChange, destinations: readonly DestinationRow[]): Promise<void> {
    const kind = SECURITY_KIND_OF[change];
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const sends = destinations.map(async (destination) => {
      try {
        const transport = this.transports[destination.kind];
        if (!transport) return;
        const rendered = renderMessage(kind, [{ change }], "plain", this.language(destination.owner));
        const result = await transport.send(destination, {
          title: rendered.title,
          body: rendered.body,
          kind,
          urgent: true,
          deliveryId: this.newId(),
        });
        if (!result.ok) {
          this.logger("WARN", "Security farewell could not be sent", {
            destination: destination.id,
            reason: result.reason,
          });
        }
      } catch (error) {
        this.logger("WARN", "Security farewell could not be sent", {
          destination: destination.id,
          reason: messageOf(error),
        });
      }
    });
    await Promise.race([
      Promise.all(sends),
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          resolve();
        }, FAREWELL_TIMEOUT_MS);
        timer.unref?.();
      }),
    ]);
    if (timer) clearTimeout(timer);
    if (timedOut) {
      this.logger("WARN", "Security farewell timed out", { change, destinations: destinations.length });
    }
  }

  /** The farewell for every active destination of one account: used when the account itself
   *  stops being an administrator, so the pipeline will no longer reach it. */
  async farewellAccount(change: SecurityChange, accountId: string): Promise<void> {
    if (!this.database || !this.notifications.available) return;
    const rows = (await Promise.all(this.notifications.destinationsFor(accountId)
      .filter((destination) => destination.disabledReason === null)
      .map((destination) => this.notifications.destinationRow(destination.id))))
      .filter((row): row is DestinationRow => row !== undefined);
    if (rows.length) await this.farewell(change, rows);
  }

  async recover(): Promise<void> {
    const database = this.database;
    if (!database || !this.notifications.available) return;
    const intents = await database.all<SecurityIntent>(
      "SELECT id, change, account, fingerprint FROM security_intents ORDER BY created_at, id",
    );
    for (const intent of intents) {
      try {
        if (!Object.hasOwn(SECURITY_KIND_OF, intent.change)) {
          this.logger("WARN", "Unknown security intent dropped", { intent: intent.id });
          await database.run("DELETE FROM security_intents WHERE id = ?", [intent.id]);
          continue;
        }
        const change = intent.change as SecurityChange;
        const account = this.user(intent.account);
        if (this.fingerprint(account) === intent.fingerprint) {
          await database.run("DELETE FROM security_intents WHERE id = ?", [intent.id]);
          continue;
        }
        const completeChanged = COMPLETE_WHEN_CHANGED.has(change);
        if (completeChanged || this.isAdmin(account)) {
          await this.complete({ change, accountId: intent.account }, intent.id, true);
        } else {
          await database.run("DELETE FROM security_intents WHERE id = ?", [intent.id]);
        }
      } catch (error) {
        this.logger("ERROR", "Security intent recovery failed", {
          intent: intent.id,
          reason: messageOf(error),
        });
      }
    }
  }

  private user(id: string): UserRecord | undefined {
    return this.users().find((candidate) => candidate.id === id);
  }

  private isAdmin(user: UserRecord | undefined): boolean {
    return user?.role === "admin";
  }

  private fingerprint(user: UserRecord | undefined): string {
    const present = Boolean(user);
    const appIds = user?.twoFactor ? user.twoFactor.apps.map((app) => app.id).sort() : null;
    const recoveryDigest = user?.twoFactor
      ? createHash("sha256").update(user.twoFactor.recovery.join(",")).digest("hex")
      : null;
    return createHash("sha256").update(JSON.stringify([
      present,
      user?.role ?? null,
      Boolean(user?.disabled),
      user?.passwordHash ?? null,
      appIds,
      recoveryDigest,
      this.settings().requireAdminTwoFactor === true,
    ])).digest("hex");
  }

  private async complete(event: SecurityEvent, id: string, deleteIntent: boolean): Promise<void> {
    const kind = SECURITY_KIND_OF[event.change];
    const recipients = recipientsFor(
      kind,
      undefined,
      this.users(),
      (userId) => this.notifications.prefsFor(userId),
    );
    const dedupeKey = `security:${id}`;
    const subject = { change: event.change, eventId: id };
    const statements: Statement[] = this.notifications.stage(recipients.map((recipient) => ({
      kind,
      recipient,
      dedupeKey,
      subject,
    })));
    if (deleteIntent) {
      statements.push({ sql: "DELETE FROM security_intents WHERE id = ?", params: [id] });
    }
    if (statements.length) await this.database!.batch(statements);
  }
}
