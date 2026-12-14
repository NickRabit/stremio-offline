import type { NotificationTransport, TransportResult } from "./notifications/sender.js";

/** A second instance that runs on a copy of another instance's data. It keeps everything a
 *  person does by hand, but nothing that starts on its own reaches the outside world: the
 *  queue comes back paused, followed series are not checked, trackers are not written,
 *  the library is not scanned on a timer, and no notification leaves. */
export const testInstance = (): boolean => process.env.TEST_INSTANCE === "1";

const held: TransportResult = { ok: false, retry: false, reason: "Not sent: this is a test instance." };

/** The same transports, but every send answers without contacting anyone. */
export function heldTransports<T extends Partial<Record<string, NotificationTransport>>>(transports: T): T {
  const result: Partial<Record<string, NotificationTransport>> = {};
  for (const [name, transport] of Object.entries(transports)) {
    if (!transport) continue;
    result[name] = { ...(transport.wake === undefined ? {} : { wake: transport.wake }), send: async () => held };
  }
  return result as T;
}
