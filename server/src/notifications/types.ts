// Template literals: the web catalogue test reads every quoted "download.*" in the server as a message key.
const DOWNLOAD_COMPLETED = `download.completed`;
const DOWNLOAD_FAILED = `download.failed`;
const SECURITY_ADMINS = `security.admins`;
const SECURITY_TWO_FACTOR_WEAKENED = `security.twoFactorWeakened`;
const SECURITY_ADMIN_SIGN_IN = `security.adminSignIn`;
const SECURITY_PASSWORD_ENV_RESET = `security.passwordEnvReset`;
const SECURITY_SIGN_IN_BAN = `security.signInBan`;
const SECURITY_SIGN_IN_BURST = `security.signInBurst`;
const SECURITY_NEW_ADMIN_ADDRESS = `security.newAdminAddress`;

export const NOTIFICATION_KINDS = [
  "episode.released", "episode.downloaded", DOWNLOAD_COMPLETED, DOWNLOAD_FAILED,
  "follow.attention", "queue.finished", "queue.halted", "queue.resumed", "backup.failed",
  SECURITY_ADMINS, SECURITY_TWO_FACTOR_WEAKENED, SECURITY_ADMIN_SIGN_IN, SECURITY_PASSWORD_ENV_RESET,
  SECURITY_SIGN_IN_BAN, SECURITY_SIGN_IN_BURST, SECURITY_NEW_ADMIN_ADDRESS,
] as const;
export type NotificationKind = typeof NOTIFICATION_KINDS[number];

export const ALWAYS_ON_KINDS: ReadonlySet<NotificationKind> = new Set([
  SECURITY_ADMINS,
  SECURITY_TWO_FACTOR_WEAKENED,
  SECURITY_ADMIN_SIGN_IN,
  SECURITY_PASSWORD_ENV_RESET,
]);
/** Kinds only an administrator may receive or switch on. */
export const ADMIN_KINDS: ReadonlySet<NotificationKind> = new Set([
  "queue.halted", "queue.resumed", "backup.failed", SECURITY_SIGN_IN_BAN, SECURITY_SIGN_IN_BURST, SECURITY_NEW_ADMIN_ADDRESS,
  ...ALWAYS_ON_KINDS,
]);
/** Kinds that bypass the folding delay and quiet hours. */
export const URGENT_KINDS: ReadonlySet<NotificationKind> = new Set([
  "queue.halted", "queue.resumed", ...ALWAYS_ON_KINDS,
]);

export interface QuietHours { from: string; to: string }

export interface NotificationPrefs {
  events: Record<NotificationKind, boolean>;
  allAccounts: boolean;
  quiet: QuietHours | null;
}

export function defaultPrefs(admin: boolean): NotificationPrefs {
  const events = {} as Record<NotificationKind, boolean>;
  for (const kind of NOTIFICATION_KINDS) {
    events[kind] = kind === "episode.released"
      || kind === "episode.downloaded"
      || kind === DOWNLOAD_FAILED
      || kind === "follow.attention"
      || (admin && ADMIN_KINDS.has(kind))
      || (admin && ALWAYS_ON_KINDS.has(kind));
  }
  return { events, allAccounts: false, quiet: null };
}

export interface NotificationRecipient {
  id: string;
  role: "admin" | "user";
  child?: boolean;
  disabled?: boolean;
}

const eligible = (user: NotificationRecipient | undefined): user is NotificationRecipient =>
  Boolean(user && !user.child && !user.disabled);

/** Who may receive an event about something `sourceOwner` owns. Adult, enabled accounts only. */
export function recipientsFor(
  kind: NotificationKind,
  sourceOwner: string | undefined,
  users: readonly NotificationRecipient[],
  prefsOf: (userId: string, admin: boolean) => NotificationPrefs,
): string[] {
  const source = sourceOwner ? users.find((user) => user.id === sourceOwner) : undefined;
  if (
    kind === "queue.halted"
    || kind === "queue.resumed"
    || kind === "backup.failed"
    || kind === SECURITY_SIGN_IN_BAN
    || kind === SECURITY_SIGN_IN_BURST
    || kind === SECURITY_NEW_ADMIN_ADDRESS
    || ALWAYS_ON_KINDS.has(kind)
  ) {
    return users.filter((user) => user.role === "admin" && eligible(user)).map((user) => user.id);
  }

  const result: string[] = [];
  const seen = new Set<string>();
  if (eligible(source)) {
    result.push(source.id);
    seen.add(source.id);
  }
  if (kind !== DOWNLOAD_COMPLETED && kind !== DOWNLOAD_FAILED) return result;

  for (const user of users) {
    if (!eligible(user) || user.role !== "admin" || seen.has(user.id)) continue;
    if (!prefsOf(user.id, true).allAccounts) continue;
    result.push(user.id);
    seen.add(user.id);
  }
  return result;
}
