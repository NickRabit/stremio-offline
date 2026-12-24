import { Transform } from "node:stream";
import { assMillis } from "./subtitle-text.js";

const NEWLINE = 0x0a;
const EVENT = /^dialogue:/i;

/** The most of an embedded track that is kept: every refresh reads the file whole. */
export const ASS_TRACK_MAX_BYTES = 16 * 1024 * 1024;
const LINE_MAX_BYTES = 1024 * 1024;
export class AssTooLarge extends Error {
  constructor() { super("The ASS track is too large to be styled"); }
}

/** How far into the film the events of a text written by FFmpeg go: the latest start says what
 *  has been read, the latest end how long there is something to show. A sign that stays for a
 *  quarter of an hour says nothing about the dialogue in between. FFmpeg always writes the
 *  layer, the start and the end first, whatever the columns of the file it read. */
export function assReach(text: string): { start: number; end: number } {
  const reach = { start: -Infinity, end: -Infinity };
  for (const [line] of text.matchAll(/[^\r\n]+/g)) {
    if (!EVENT.test(line)) continue;
    const [, start, end] = line.split(",", 3);
    reach.start = Math.max(reach.start, (assMillis(start) ?? -Infinity) / 1000);
    reach.end = Math.max(reach.end, (assMillis(end) ?? -Infinity) / 1000);
  }
  return reach;
}

/** The part of a file still being written that ends with a whole line. */
export const wholeLines = (bytes: Buffer): Buffer => bytes.subarray(0, bytes.lastIndexOf(NEWLINE) + 1);

/** Passes an ASS track on to its file by whole lines, and fails once it grows over its limit.
 *
 *  A resumed burst starts a little before the last event the file holds and overlaps with it.
 *  With `written`, this drops its header and as many copies of each event as `written` already has, so that a
 *  line the author repeats on purpose keeps all its copies. Lines are cut and compared in bytes:
 *  the pipe splits wherever it likes, also inside a letter. */
export const assLines = (written?: Buffer, limit = ASS_TRACK_MAX_BYTES) => {
  const held = new Map<string, number>();
  let size = written?.length ?? 0;
  for (const line of written?.toString("latin1").split("\n") ?? []) {
    if (EVENT.test(line)) held.set(line, (held.get(line) ?? 0) + 1);
  }
  let section: "header" | "format" | "events" = written ? "header" : "events";
  let pending: Buffer = Buffer.alloc(0);
  /** Its line break aside, which may not have arrived yet. */
  const tooLong = (line: Buffer) => line.length - (line.at(-1) === NEWLINE ? 1 : 0) > LINE_MAX_BYTES;
  const keep = (bytes: Buffer): boolean => {
    const line = bytes.toString("latin1").replace(/\n$/, "");
    if (section !== "events") {
      if (section === "header") { if (/^\[events\]/i.test(line)) section = "format"; }
      else if (/^format:/i.test(line)) section = "events";
      return false;
    }
    const copies = held.get(line);
    if (!copies) return true;
    held.set(line, copies - 1);
    return false;
  };
  return new Transform({
    transform(chunk: Buffer, _encoding, next) {
      const bytes = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      const kept: Buffer[] = [];
      let from = 0;
      for (let at = bytes.indexOf(NEWLINE); at >= 0; at = bytes.indexOf(NEWLINE, from)) {
        const line = bytes.subarray(from, at + 1);
        if (tooLong(line)) return next(new AssTooLarge());
        if (keep(line)) kept.push(line);
        from = at + 1;
      }
      pending = Buffer.from(bytes.subarray(from));
      size += kept.reduce((sum, line) => sum + line.length, 0);
      if (size > limit || tooLong(pending)) return next(new AssTooLarge());
      next(null, kept.length ? Buffer.concat(kept) : undefined);
    },
    flush(next) {
      if (!pending.length || !keep(pending)) return next();
      next(size + pending.length > limit ? new AssTooLarge() : null, pending);
    },
  });
};
