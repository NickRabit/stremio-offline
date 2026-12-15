import { log } from "../logger.js";
import type { ListStore } from "../lists.js";
import type { Store } from "../store.js";
import type { TrackerSecrets } from "../tracker-secrets.js";
import { traktClientId } from "./client-id.js";
import type { TrackerConnect } from "./connect.js";
import type { LifecycleGate } from "./lifecycle-gate.js";
import type { TrackerLinkStore } from "./link-store.js";
import { outboxOf } from "./outbox.js";
import type { TrackerSync } from "./sync.js";
import type { TraktClient } from "./trakt-client.js";
import type { TrackerLinkState, TrackerProvider, TrackerTokens } from "./types.js";
import type { TrackerWorker } from "./worker.js";

export interface TrackerLinkView {
  provider: TrackerProvider;
  serviceUserName: string;
  state: TrackerLinkState;
  linkedAt: string;
  pending: number;
  couldNotSend: number;
  lastSyncAt?: string;
  syncing: boolean;
  imported?: number;
  skipped?: number;
}

export interface TrackerOverview {
  enabled: boolean;
  clientIdConfigured: boolean;
  keyAvailable: boolean;
  links: TrackerLinkView[];
}

const REVOKE_TIMEOUT_MS = 10_000;
const RETRY_WAITS_MS = [1_000, 5_000, 30_000] as const;

const wait = (ms: number) => new Promise<void>((resolve) => {
  const timer = setTimeout(resolve, ms);
  timer.unref?.();
});

function abortableTimeout(signal: AbortSignal): { signal: AbortSignal; dispose(): void } {
  const controller = new AbortController();
  const abort = () => controller.abort(signal.reason);
  if (signal.aborted) abort();
  else signal.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(() => controller.abort(new Error("Tracker request timed out.")), REVOKE_TIMEOUT_MS);
  timer.unref?.();
  return {
    signal: controller.signal,
    dispose() {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
    },
  };
}

export class TrackerService {
  constructor(private readonly deps: {
    store: Store;
    links: TrackerLinkStore;
    secrets: TrackerSecrets;
    client: TraktClient;
    gate: LifecycleGate;
    worker: TrackerWorker;
    sync: TrackerSync;
    connect: TrackerConnect;
    lists: ListStore;
    accountActive(userId: string): boolean;
    forgetScrobble?(userId: string): void;
  }) {}

  overview(userId: string): TrackerOverview {
    const links = this.deps.links.providers(userId).flatMap((provider): TrackerLinkView[] => {
      const link = this.deps.links.link(userId, provider);
      if (!link) return [];
      const pending = Object.values(outboxOf(this.deps.store.userData(userId)))
        .filter((entry) => entry.provider === provider)
        .length;
      return [{
        provider,
        serviceUserName: link.serviceUserName,
        state: link.state,
        linkedAt: link.linkedAt,
        pending,
        couldNotSend: this.deps.worker.couldNotSend(userId),
        ...(link.sync ? {
          lastSyncAt: [link.sync.at, this.deps.sync.lastCompletedAt(userId)]
            .filter((value): value is string => value !== undefined)
            .reduce((left, right) => (right > left ? right : left)),
          imported: link.sync.imported,
          skipped: link.sync.skipped,
        } : {}),
        syncing: this.deps.sync.running(userId),
      }];
    });
    return {
      enabled: this.deps.links.enabled(),
      clientIdConfigured: traktClientId(this.deps.store.settings()) !== undefined,
      keyAvailable: this.deps.secrets.keyConfigured(),
      links,
    };
  }

  adminSummary(userId: string): Array<Pick<TrackerLinkView, "provider" | "serviceUserName" | "state">> {
    return this.deps.links.providers(userId).flatMap((provider) => {
      const link = this.deps.links.link(userId, provider);
      return link ? [{ provider, serviceUserName: link.serviceUserName, state: link.state }] : [];
    });
  }

  completeLink(userId: string, tokens: TrackerTokens, signal: AbortSignal): Promise<string> {
    return this.deps.gate.run(userId, async (gateSignal) => {
      if (signal.aborted) throw signal.reason;
      const combined = AbortSignal.any([signal, gateSignal]);
      let me: { slug: string; username: string };
      try {
        me = await this.deps.client.me(tokens.accessToken, combined);
      } catch (error) {
        // The pair was issued but will never be stored: give it back rather than leave it live.
        await this.revoke(tokens.accessToken, gateSignal);
        throw error;
      }
      if (!this.deps.accountActive(userId) || combined.aborted) {
        await this.revoke(tokens.accessToken, gateSignal);
        throw new Error("The account is no longer eligible for Tracker links.");
      }
      try {
        // Another Trakt account than the one linked now: its watchlist must not fill the list of
        // the previous one.
        const previous = this.deps.links.link(userId, "trakt");
        if (previous && previous.serviceUserId !== me.slug) await this.unlinkTraktLists(userId);
        await this.deps.links.save({
          userId,
          provider: "trakt",
          serviceUserId: me.slug,
          serviceUserName: me.username,
          secretRef: "",
          expiresAt: tokens.expiresAt,
          state: "ok",
          linkedAt: new Date().toISOString(),
        }, tokens);
      } catch (error) {
        await this.revoke(tokens.accessToken, gateSignal);
        throw error;
      }
      return me.username;
    });
  }

  /** Every list of this account that follows Trakt stops following it and keeps its titles. */
  private async unlinkTraktLists(userId: string): Promise<void> {
    if (!this.deps.lists.persistent) return;
    for (const list of this.deps.lists.ownedBy(userId)) {
      if (list.source?.kind === "trakt") await this.deps.lists.setSource(list.id, undefined);
    }
  }

  async disconnect(userId: string, provider: TrackerProvider): Promise<void> {
    this.deps.forgetScrobble?.(userId);
    this.deps.connect.cancel(userId);
    // Queued at once behind the cancel, so no delivery started in between can reach Trakt first.
    const cancelled = this.deps.gate.cancel(userId);
    await this.deps.gate.run(userId, async (signal) => {
      const link = this.deps.links.link(userId, provider);
      // Before the link goes: a crash in between leaves a link and an unlinked list, never a
      // list that follows a Trakt nothing reads any more.
      await this.unlinkTraktLists(userId);
      if (link) {
        try {
          const tokens = await this.deps.links.tokens(userId, provider);
          await this.revoke(tokens.accessToken, signal);
        } catch {
          // Local removal still has to finish when the vault or Trakt cannot answer.
        }
        await this.deps.links.remove(userId, provider);
      }
      await this.removeOutbox(userId, provider);
    });
    await cancelled;
  }

  /** `listsGoToo`: the account is being deleted and its lists with it, so unlinking them first
   *  would only write rows about to go. */
  async forgetAccount(userId: string, options: { listsGoToo?: boolean } = {}): Promise<void> {
    this.deps.forgetScrobble?.(userId);
    this.deps.connect.cancel(userId);
    // Queued at once behind the cancel, so no delivery started in between can reach Trakt first.
    const cancelled = this.deps.gate.cancel(userId);
    await this.deps.gate.run(userId, async (signal) => {
      for (const provider of this.deps.links.providers(userId)) {
        try {
          const tokens = await this.deps.links.tokens(userId, provider);
          await this.revoke(tokens.accessToken, signal);
        } catch {
          // The local cleanup is the part that must not be lost.
        }
      }
      try {
        if (!options.listsGoToo) await this.unlinkTraktLists(userId);
      } catch {
        // The links and outbox below are the part that must not be lost.
      }
      let lastError: unknown;
      for (let attempt = 0; attempt <= RETRY_WAITS_MS.length; attempt += 1) {
        try {
          await this.deps.links.removeUser(userId);
          await this.removeOutbox(userId);
          return;
        } catch (error) {
          lastError = error;
          const delay = RETRY_WAITS_MS[attempt];
          if (delay !== undefined) await wait(delay);
        }
      }
      // The account change is already committed; failing its request now would only hide
      // that. The next start drops a vault entry no link points to.
      log("WARN", "Tracker account cleanup failed", {
        userId,
        reason: lastError instanceof Error ? lastError.message : String(lastError),
      });
    });
    await cancelled;
  }

  /** Finishes what an interrupted cleanup left behind: links of accounts that may no longer
   *  hold one, and queued entries whose link is gone. */
  async reconcile(): Promise<void> {
    for (const userId of this.deps.links.userIds()) {
      if (!this.deps.accountActive(userId)) await this.forgetAccount(userId);
    }
    for (const user of this.deps.store.users()) {
      const linkless = (provider: TrackerProvider) => !this.deps.links.link(user.id, provider);
      if (!Object.values(outboxOf(this.deps.store.userData(user.id))).some((entry) => linkless(entry.provider))) continue;
      await this.deps.gate.run(user.id, () => this.deps.store.update((state) => {
        const data = state.userData?.[user.id];
        if (!data) return false;
        const current = outboxOf(data);
        const next = Object.fromEntries(Object.entries(current).filter(([, entry]) => !linkless(entry.provider)));
        if (Object.keys(next).length === Object.keys(current).length) return false;
        data.trackerOutbox = next;
      }));
    }
  }

  private async revoke(accessToken: string, signal: AbortSignal): Promise<void> {
    const timeout = abortableTimeout(signal);
    try {
      await this.deps.client.revoke(accessToken, timeout.signal);
    } catch {
      // Revocation is best effort; the local link is removed either way.
    } finally {
      timeout.dispose();
    }
  }

  private async removeOutbox(userId: string, provider?: TrackerProvider): Promise<void> {
    await this.deps.store.update((state) => {
      const data = state.userData?.[userId];
      if (!data) return false;
      const current = outboxOf(data);
      const next = Object.fromEntries(Object.entries(current).filter(([, entry]) =>
        provider !== undefined && entry.provider !== provider));
      if (Object.keys(next).length === Object.keys(current).length) return false;
      data.trackerOutbox = next;
    });
  }
}
