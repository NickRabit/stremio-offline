import type { DeviceDownloadTicket, ResourceOwner } from "./media-resources.js";
import { isRemoteMediaStream, openRemoteContent, sealRemoteContent, type RemoteContentRef } from "./media-server-reference.js";
import { saveRows, takeRows } from "./playback-handover.js";

const FILE = "device-tickets.json";

/** A media server's address is sealed with the key of one process, so what it names is kept instead. */
interface TicketRow { id: string; ticket: DeviceDownloadTicket; remote?: RemoteContentRef }

/** Writes the open download links at shutdown. Without them a phone in the middle of a film has to start it over. */
export async function saveDeviceTickets(dataDir: string, tickets: ReadonlyMap<string, DeviceDownloadTicket>, now: number): Promise<number> {
  const rows: TicketRow[] = [];
  for (const [id, ticket] of tickets) {
    // Another version of the server may make a film this one could not: the phone asks for a new link.
    if (ticket.expiresAt <= now || ticket.unmakeable) continue;
    if (ticket.source.kind === "local" || !isRemoteMediaStream(ticket.source.stream)) {
      rows.push({ id, ticket });
      continue;
    }
    const remote = openRemoteContent(ticket.source.stream.url);
    if (!remote) continue;
    const { url: _url, subtitles: _subtitles, ...stream } = ticket.source.stream;
    rows.push({ id, ticket: { ...ticket, source: { ...ticket.source, stream } }, remote });
  }
  await saveRows(dataDir, FILE, rows, now);
  return rows.length;
}

const isRow = (row: TicketRow): boolean => {
  const { owner, source } = row?.ticket ?? {};
  return Boolean(typeof row?.id === "string" && typeof row.ticket?.expiresAt === "number" && typeof row.ticket.filename === "string"
    && owner && typeof owner.userId === "string" && typeof owner.sid === "string" && typeof owner.expiresAt === "number"
    && source && (source.kind === "local" ? typeof source.path === "string" : source.kind === "remote" && source.stream && typeof source.stream === "object"));
};

/** Reads the links back under the addresses the phones know, and deletes the file. */
export async function takeDeviceTickets(dataDir: string, tickets: Map<string, DeviceDownloadTicket>, now: number,
  accept: (owner: ResourceOwner) => boolean): Promise<number> {
  let taken = 0;
  for (const { id, ticket, remote } of (await takeRows<TicketRow>(dataDir, FILE, now, Infinity)).filter(isRow)) {
    if (ticket.expiresAt <= now || tickets.has(id) || !accept(ticket.owner)) continue;
    if (remote && ticket.source.kind === "remote") {
      try { ticket.source.stream.url = sealRemoteContent(remote); } catch { continue; }
    }
    tickets.set(id, ticket);
    taken += 1;
  }
  return taken;
}
