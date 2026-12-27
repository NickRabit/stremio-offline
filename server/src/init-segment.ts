import { open } from "node:fs/promises";

const PARENTS = new Set(["moov", "trak", "mdia", "minf", "stbl"]);
/** An init segment is a few kilobytes; anything much larger is not one. */
const LARGEST = 1024 * 1024;

/** Where the type of every `sdtp` box that lists no samples is written. */
function emptySampleTables(bytes: Buffer, from = 0, to = bytes.length): number[] {
  const found: number[] = [];
  for (let at = from; at + 8 <= to;) {
    const size = bytes.readUInt32BE(at);
    if (size < 8 || at + size > to) break;
    const type = bytes.toString("latin1", at + 4, at + 8);
    if (type === "sdtp" && size === 12) found.push(at + 4);
    else if (PARENTS.has(type)) found.push(...emptySampleTables(bytes, at + 8, at + size));
    at += size;
  }
  return found;
}

/** FFmpeg 6.1 writes an empty `sdtp` box into the init segment when the source marks its
 *  disposable pictures, and AVPlayer then refuses the whole stream with -12848. Renaming the box
 *  to `free` keeps every offset. */
export async function hideEmptySampleTables(file: string): Promise<void> {
  const handle = await open(file, "r+");
  try {
    const { size } = await handle.stat();
    if (size > LARGEST) return;
    const bytes = Buffer.alloc(size);
    const { bytesRead } = await handle.read(bytes, 0, size, 0);
    for (const at of emptySampleTables(bytes.subarray(0, bytesRead))) await handle.write("free", at, "latin1");
  } finally { await handle.close(); }
}
