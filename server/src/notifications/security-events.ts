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

export type SignInAlertKind =
  | "security.signInBan"
  | "security.signInBurst"
  | "security.newAdminAddress";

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

/** What one change is expected to alter, hashed. Recovery compares only this, so another change
 *  that landed on the same account meanwhile cannot make an unfinished one look finished. */
export function securityFingerprint(
  change: SecurityChange,
  user: UserRecord | undefined,
  requireAdminTwoFactor: boolean,
): string {
  const twoFactor = user?.twoFactor;
  let aspect: unknown;
  switch (change) {
    case "adminCreated":
      aspect = [Boolean(user), user?.role ?? null];
      break;
    case "adminPromoted":
    case "adminDemoted":
      aspect = user?.role ?? null;
      break;
    case "adminDisabled":
    case "adminEnabled":
      aspect = Boolean(user?.disabled);
      break;
    case "adminDeleted":
      aspect = Boolean(user);
      break;
    case "twoFactorSelfOff":
    case "twoFactorAdminOff":
      aspect = Boolean(twoFactor);
      break;
    case "twoFactorRequirementOff":
      aspect = requireAdminTwoFactor;
      break;
    case "appAdded":
    case "appRemoved":
      aspect = twoFactor ? twoFactor.apps.map((app) => app.id).sort() : null;
      break;
    case "recoveryCodes":
    case "recoverySignIn":
      aspect = twoFactor ? createHash("sha256").update(twoFactor.recovery.join(",")).digest("hex") : null;
      break;
    case "passwordChanged":
    case "passwordReset":
    case "envReset":
    case "desktopRecovery":
      aspect = user?.passwordHash ?? null;
      break;
    case "destinationRemoved":
    case "topicRegenerated":
    case "channelChanged":
      // Written in one batch with the change itself; never held as an intent.
      aspect = null;
      break;
  }
  return createHash("sha256").update(JSON.stringify([change, aspect])).digest("hex");
}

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
    const fingerprint = this.fingerprint(event.change, before);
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
        && this.fingerprint(event.change, after) === fingerprint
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

  /** The statements that queue one event, for a caller that writes them in the same batch as
   *  the change itself, so a crash cannot keep the change and lose the alert. Empty when the
   *  account is not an administrator. `skipDestinations` leaves out destinations the same batch
   *  deletes. */
  stageEvent(event: SecurityEvent, skipDestinations: ReadonlySet<string> = new Set()): Statement[] {
    if (!this.database || !this.notifications.available) return [];
    if (!this.isAdmin(this.user(event.accountId))) return [];
    return this.statements(event, this.newId(), skipDestinations);
  }

  async stageSignIn(kind: SignInAlertKind, eventId: string): Promise<Statement[]> {
    if (!this.database || !this.notifications.available) return [];
    // The policy lock spans this read and the batch that inserts the transition and its alerts.
    const table = {
      "security.signInBan": "sign_in_bans",
      "security.signInBurst": "sign_in_bursts",
      "security.newAdminAddress": "sign_in_attempts",
    }[kind];
    if (await this.database.get(`SELECT 1 FROM ${table} WHERE id = ?`, [eventId])) return [];
    const recipients = recipientsFor(
      kind,
      undefined,
      this.users(),
      (userId) => this.notifications.prefsFor(userId),
    );
    return this.notifications.stage(recipients.map((recipient) => ({
      kind,
      recipient,
      dedupeKey: `${kind}:${eventId}`,
      subject: { eventId },
    })));
  }

  async farewell(change: SecurityChange, destinations: readonly DestinationRow[]): Promise<void> {
    const kind = SECURITY_KIND_OF[change];
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const sends = destinations.map(async (destination) => {
      try {
        const transport = this.transports[destination.kind];
        if (!transport || transport.wake) return;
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
        if (this.fingerprint(change, account) === intent.fingerprint) {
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

  private fingerprint(change: SecurityChange, user: UserRecord | undefined): string {
    return securityFingerprint(change, user, this.settings().requireAdminTwoFactor === true);
  }

  private async complete(event: SecurityEvent, id: string, deleteIntent: boolean): Promise<void> {
    const statements = this.statements(event, id);
    if (deleteIntent) {
      statements.push({ sql: "DELETE FROM security_intents WHERE id = ?", params: [id] });
    }
    if (statements.length) await this.database!.batch(statements);
  }

  private statements(
    event: SecurityEvent,
    id: string,
    skipDestinations: ReadonlySet<string> = new Set(),
  ): Statement[] {
    const kind = SECURITY_KIND_OF[event.change];
    const recipients = recipientsFor(
      kind,
      undefined,
      this.users(),
      (userId) => this.notifications.prefsFor(userId),
    );
    const dedupeKey = `security:${id}`;
    const subject = { change: event.change, eventId: id };
    return this.notifications.stage(recipients.map((recipient) => ({
      kind,
      recipient,
      dedupeKey,
      subject,
    })), { skipDestinations });
  }
}
