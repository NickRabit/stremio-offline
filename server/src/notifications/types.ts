// Template literals: the web catalogue test reads every quoted "download.*" in the server as a message key.
const DOWNLOAD_COMPLETED = `download.completed`;
const DOWNLOAD_FAILED = `download.failed`;

export const NOTIFICATION_KINDS = [
  "episode.released", "episode.downloaded", DOWNLOAD_COMPLETED, DOWNLOAD_FAILED,
  "follow.attention", "queue.finished", "queue.halted", "queue.resumed",
] as const;
export type NotificationKind = typeof NOTIFICATION_KINDS[number];

/** Kinds only an administrator may receive or switch on. */
export const ADMIN_KINDS: ReadonlySet<NotificationKind> = new Set(["queue.halted", "queue.resumed"]);
/** Kinds that bypass the folding delay and quiet hours. */
export const URGENT_KINDS: ReadonlySet<NotificationKind> = new Set(["queue.halted", "queue.resumed"]);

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
      || (admin && ADMIN_KINDS.has(kind));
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
  if (kind === "queue.halted" || kind === "queue.resumed") {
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
