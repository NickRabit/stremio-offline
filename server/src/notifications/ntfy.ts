import { randomBytes } from "node:crypto";
import type { NotificationTransport, OutgoingMessage, TransportResult } from "./sender.js";
import { notificationFetch } from "./outbound.js";
import type { DestinationRow, NtfyChannel } from "./store.js";

const TOPIC_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";
const TOPIC_LENGTH = 26;

export function ntfyTopic(): string {
  const bytes = randomBytes(17);
  let buffer = 0;
  let bits = 0;
  let topic = "";
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5 && topic.length < TOPIC_LENGTH) {
      bits -= 5;
      topic += TOPIC_ALPHABET[(buffer >>> bits) & 31];
    }
  }
  return topic;
}

export function subscribeUrl(server: string, topic: string): string {
  return `${server.replace(/\/+$/, "")}/${topic}`;
}

const retryAfterMs = (value: string | null): number | undefined => {
  if (value === null) return undefined;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000;
  const at = Date.parse(trimmed);
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : undefined;
};

const cancelBody = async (response: Response): Promise<void> => {
  try {
    await response.body?.cancel();
  } catch {
    // The outcome is already known from the status line.
  }
};

const resultFor = async (response: Response): Promise<TransportResult> => {
  const wait = response.status === 429 ? retryAfterMs(response.headers.get("retry-after")) : undefined;
  await cancelBody(response);
  if (response.status >= 200 && response.status < 300) return { ok: true };
  if (response.status === 401 || response.status === 403) {
    return { ok: false, retry: false, gone: "disable", reason: "unauthorized" };
  }
  if (response.status === 429 || response.status >= 500) {
    return {
      ok: false,
      retry: true,
      ...(wait === undefined ? {} : { retryAfterMs: wait }),
      reason: `http ${response.status}`,
    };
  }
  return { ok: false, retry: false, reason: `http ${response.status}` };
};

export function createNtfyTransport(deps: {
  channel: () => NtfyChannel;
  fetch?: typeof notificationFetch;
}): NotificationTransport {
  const sendFetch = deps.fetch ?? notificationFetch;
  return {
    async send(destination: DestinationRow, message: OutgoingMessage): Promise<TransportResult> {
      const channel = deps.channel();
      if (!channel.enabled || channel.server === "" || !destination.topic) {
        return { ok: false, retry: false, reason: "channel off" };
      }

      const headers: Record<string, string> = {
        Title: message.title,
        Priority: message.urgent ? "high" : "default",
      };
      if (channel.token !== "") headers.Authorization = `Bearer ${channel.token}`;

      let response: Response;
      try {
        response = await sendFetch(
          subscribeUrl(channel.server, destination.topic),
          {
            method: "POST",
            headers,
            body: message.body,
          },
          { allowLan: channel.allowLan },
        );
      } catch {
        return { ok: false, retry: true, reason: "network error" };
      }
      return resultFor(response);
    },
  };
}
