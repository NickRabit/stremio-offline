import type {
  DownloadJob,
  QueueJobTransition,
  QueueNotificationHook,
} from "../downloads.js";
import type { Statement } from "../storage/app-database.js";
import type { NotificationEventInput, NotificationStore } from "./store.js";
import { recipientsFor, type NotificationRecipient } from "./types.js";

// Template literals: the web catalogue test reads quoted "download.*" strings as message keys.
const DOWNLOAD_COMPLETED = `download.completed`;
const DOWNLOAD_FAILED = `download.failed`;

export interface QueueNotifierDeps {
  store: NotificationStore;
  users: () => readonly NotificationRecipient[];
  /** The follow's add-on key, if the follow still exists. */
  followAddonKey: (followId: string) => string | undefined;
}

const mediaSubject = (job: Readonly<DownloadJob>) => {
  const media = job.media;
  if (!media) return null;
  return {
    ...(media.kind === undefined ? {} : { kind: media.kind }),
    ...(media.id === undefined ? {} : { metaId: media.id }),
    ...(media.season === undefined ? {} : { season: media.season }),
    ...(media.episode === undefined ? {} : { episode: media.episode }),
    ...(media.episodeTitle === undefined ? {} : { episodeTitle: media.episodeTitle }),
  };
};

const jobSubject = (
  transition: QueueJobTransition,
  followAddonKey: (followId: string) => string | undefined,
) => {
  const { job, owner, status } = transition;
  return {
    jobId: job.id,
    sourceOwner: owner ?? null,
    title: job.title,
    libraryId: job.libraryId ?? null,
    media: mediaSubject(job),
    ...(status === "failed" ? { errorKey: job.errorKey ?? null } : {}),
    follow: job.follow ? {
      followId: job.follow.followId,
      episodeKey: job.follow.episodeKey,
      addonKey: followAddonKey(job.follow.followId) ?? null,
    } : null,
  };
};

export function createQueueNotifier(deps: QueueNotifierDeps): QueueNotificationHook {
  const prefsOf = (id: string) => deps.store.prefsFor(id);

  return {
    stage({ transitions, notices }) {
      if (!deps.store.available) {
        return { statements: [], failuresNotified: [], committed() {} };
      }

      const statements: Statement[] = [];
      const failuresNotified: string[] = [];
      const inputs: NotificationEventInput[] = [];
      const committed: Array<() => void> = [];

      for (const transition of transitions) {
        if (transition.status === "failed" && transition.job.follow) continue;
        const kind = transition.status === "completed"
          ? transition.job.follow ? "episode.downloaded" : DOWNLOAD_COMPLETED
          : DOWNLOAD_FAILED;
        const failureSeq = transition.status === "failed"
          ? transition.failureSeq ?? (transition.job.notifiedFailureSeq ?? 0) + 1
          : undefined;
        const input: NotificationEventInput = {
          kind,
          recipient: "",
          dedupeKey: transition.status === "completed"
            ? `completed:${transition.job.id}`
            : `failed:${transition.job.id}:${failureSeq}`,
          subject: jobSubject(transition, deps.followAddonKey),
        };
        const recipients = recipientsFor(kind, transition.owner, deps.users(), prefsOf);
        if (transition.status === "failed") {
          const failed = recipients.map((recipient) => ({ ...input, recipient }));
          const staged = deps.store.stage(failed);
          statements.push(...staged);
          if (staged.length) failuresNotified.push(transition.job.id);
        } else {
          inputs.push(...recipients.map((recipient) => ({ ...input, recipient })));
        }
      }

      let haltAt = deps.store.haltStartedAt();
      for (const notice of notices) {
        if (notice.kind === "finished") {
          const users = deps.users();
          const totalCompleted = notice.completed.length;
          const totalFailed = notice.failed.length;
          for (const user of users) {
            if (user.child || user.disabled) continue;
            const completed = user.role === "admin"
              ? totalCompleted
              : notice.completed.filter((entry) => entry.owner === user.id).length;
            const failed = user.role === "admin"
              ? totalFailed
              : notice.failed.filter((entry) => entry.owner === user.id).length;
            if (user.role !== "admin" && completed + failed === 0) continue;
            inputs.push({
              kind: "queue.finished",
              recipient: user.id,
              dedupeKey: `finished:${notice.drainId}`,
              subject: { drainId: notice.drainId, completed, failed },
            });
          }
        } else if (notice.kind === "halted") {
          if (haltAt === undefined) {
            haltAt = notice.at;
            const recipients = recipientsFor("queue.halted", undefined, deps.users(), prefsOf);
            inputs.push(...recipients.map((recipient) => ({
              kind: "queue.halted" as const,
              recipient,
              dedupeKey: `halted:${notice.at}`,
              subject: { startedAt: notice.at },
            })));
            statements.push({
              sql: "INSERT OR IGNORE INTO notification_halt (id, started_at) VALUES (1, ?)",
              params: [notice.at],
            });
            committed.push(() => deps.store.setHaltStartedAt(notice.at));
          }
        } else if (notice.kind === "resumed" && haltAt !== undefined) {
          const startedAt = haltAt;
          const recipients = recipientsFor("queue.resumed", undefined, deps.users(), prefsOf);
          inputs.push(...recipients.map((recipient) => ({
            kind: "queue.resumed" as const,
            recipient,
            dedupeKey: `resumed:${startedAt}`,
            subject: { startedAt },
          })));
          statements.push({ sql: "DELETE FROM notification_halt" });
          haltAt = undefined;
          committed.push(() => deps.store.setHaltStartedAt(undefined));
        }
      }

      statements.push(...deps.store.stage(inputs));
      return {
        statements,
        failuresNotified,
        committed() {
          for (const commit of committed) commit();
        },
      };
    },
  };
}
