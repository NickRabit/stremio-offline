import type { Follow, FollowEpisode, FollowNotificationHook } from "../follows.js";
import type { NotificationEventInput, NotificationStore } from "./store.js";
import { recipientsFor, type NotificationRecipient } from "./types.js";

export interface FollowNotifierDeps {
  store: NotificationStore;
  users: () => readonly NotificationRecipient[];
}

const attentionEpisode = (follow: Readonly<Follow>, episodeKey: string | undefined): FollowEpisode | undefined =>
  episodeKey && Object.hasOwn(follow.episodes, episodeKey) ? follow.episodes[episodeKey] : undefined;

export function createFollowNotifier(deps: FollowNotifierDeps): FollowNotificationHook {
  const prefsOf = (id: string) => deps.store.prefsFor(id);

  return {
    released(follow, episodes) {
      const since = deps.store.releaseSince(follow.ownerUserId);
      const sinceAt = since ? Date.parse(since) : NaN;
      if (!Number.isFinite(sinceAt)) return { statements: [], announced: [], committed() {} };

      const statements = [];
      const announced: string[] = [];
      for (const episode of episodes) {
        if (!episode.released || !(Date.parse(episode.released) > sinceAt)) continue;
        const input: NotificationEventInput = {
          kind: "episode.released",
          recipient: "",
          dedupeKey: `released:${follow.id}:${episode.key}`,
          subject: {
            followId: follow.id,
            episodeKey: episode.key,
            addonKey: follow.addonKey ?? null,
            type: follow.type,
            metaId: follow.metaId,
            name: follow.name,
            season: episode.season,
            episode: episode.episode,
            title: episode.title ?? null,
            released: episode.released,
          },
        };
        const recipients = recipientsFor("episode.released", follow.ownerUserId, deps.users(), prefsOf);
        const staged = deps.store.stage(recipients.map((recipient) => ({ ...input, recipient })));
        statements.push(...staged);
        if (staged.length) announced.push(episode.key);
      }
      return { statements, announced, committed() {} };
    },

    attention(follow, dedupeKey, detail) {
      const episode = attentionEpisode(follow, detail.episodeKey);
      const input: NotificationEventInput = {
        kind: "follow.attention",
        recipient: "",
        dedupeKey,
        subject: {
          followId: follow.id,
          addonKey: follow.addonKey ?? null,
          type: follow.type,
          metaId: follow.metaId,
          name: follow.name,
          episodeKey: detail.episodeKey ?? null,
          season: episode?.season ?? null,
          episode: episode?.episode ?? null,
          title: episode?.title ?? null,
          reasonKey: detail.reasonKey,
        },
      };
      const recipients = recipientsFor("follow.attention", follow.ownerUserId, deps.users(), prefsOf);
      return {
        statements: deps.store.stage(recipients.map((recipient) => ({ ...input, recipient }))),
        committed() {},
      };
    },
  };
}
