import { createHash, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, open, stat } from "node:fs/promises";
import path from "node:path";
import { CHUNK_BYTES, newBackupFileKey, Pieces, seal, sealedBytes, unseal, type BackupFileKey } from "./backup-file.js";
import { BACKUP_PASSWORD_MAX } from "./backup-encryption.js";
import { AppError } from "./errors.js";
import { filesIn, freeBytesAt, type BackupFiles, type InstanceBackup, type InstanceBackups } from "./instance-backup.js";

/** Long enough to answer the browser's question where to save, short enough to be worth nothing later. */
const TICKET_MS = 5 * 60_000;
const INDEX_MAX_BYTES = 16 * 1024 * 1024;
export const BACKUP_FILE_EXTENSION = ".sobackup";

interface Ticket { name: string; sid: string; key: BackupFileKey; expiresAt: number }
interface Entry { name: string; bytes: number }

const damaged = () => new AppError("The backup is damaged or incomplete.", "err.backupDamaged", 422);
const gone = () => new AppError("The backup is not there any more.", "err.backupGone", 404);

const WINDOWS = process.platform === "win32";
/** A place inside the backup and no way out of it. What only Windows gives a meaning is refused only
 *  there: elsewhere such a file may be in the backup, and it has to come back. */
const isInside = (name: unknown): name is string => typeof name === "string"
  && name.split("/").every((part) => part !== "" && part !== "." && part !== ".." && !part.includes("\0") && !(WINDOWS && /[\\:]/.test(part)));
/** Names the disk refuses although nothing is wrong with it. Windows says ENOENT for one that is too
 *  long or has a character it does not take; the folder itself was made a moment before. */
const BAD_NAME = new Set(["EEXIST", "EISDIR", "ENOTDIR", "ENAMETOOLONG", "EINVAL", ...(WINDOWS ? ["ENOENT"] : [])]);
const damagedName = (error: unknown): never => { throw BAD_NAME.has(String((error as NodeJS.ErrnoException).code)) ? damaged() : error; };

function indexOf(text: string): Entry[] {
  let files: unknown;
  try { files = (JSON.parse(text) as { files?: unknown } | null)?.files; } catch { throw damaged(); }
  if (!Array.isArray(files) || !files.length) throw damaged();
  const seen = new Set<string>();
  const same = (name: string) => WINDOWS ? name.toLowerCase() : name;
  return files.map((file: unknown) => {
    const { name, bytes } = (file ?? {}) as Partial<Entry>;
    if (!isInside(name) || !Number.isSafeInteger(bytes) || bytes! < 0 || seen.has(same(name))) throw damaged();
    seen.add(same(name));
    return { name, bytes: bytes! };
  });
}

/** An upload is the password, with its length in two bytes, and the file right after it: neither an
 *  address nor a header, which proxies like to log, is a place for a password. */
export async function splitUpload(body: AsyncIterable<Buffer>): Promise<{ password: string; file: AsyncIterable<Buffer> }> {
  const pieces = new Pieces(body);
  const length = await pieces.take(2);
  const password = length.length === 2 ? (await pieces.take(length.readUInt16BE())).toString("utf8") : "";
  if (!password || password.length > BACKUP_PASSWORD_MAX) throw new AppError("This backup is protected by a password.", "err.backupPasswordNeeded");
  return { password, file: pieces.rest() };
}

/** A backup as one encrypted file: out of the server and back into it. */
export class BackupTransfer {
  private readonly tickets = new Map<string, Ticket>();

  constructor(private readonly backups: InstanceBackups, private readonly options: { freeBytes?: (folder: string) => Promise<number>; now?: () => number } = {}) {}

  private now(): number { return (this.options.now ?? Date.now)(); }

  /** A link for one session; the password for the file is used up here. */
  async ticketFor(name: string, sid: string, password: string): Promise<{ id: string; filename: string }> {
    if (!await this.backups.find(name)) throw gone();
    const id = randomBytes(24).toString("base64url");
    this.tickets.set(id, { name, sid, key: await newBackupFileKey(password), expiresAt: this.now() + TICKET_MS });
    setTimeout(() => this.tickets.delete(id), TICKET_MS).unref();
    return { id, filename: this.filename(name) };
  }

  private filename(name: string): string { return `stremio-offline-backup-${name}${BACKUP_FILE_EXTENSION}`; }

  /** The file behind a link, read and encrypted as it is sent. Nothing is written here. */
  async open(id: string, sid: string): Promise<{ filename: string; bytes: number; content: AsyncIterable<Buffer> }> {
    const ticket = this.tickets.get(id);
    if (!ticket || ticket.sid !== sid || ticket.expiresAt <= this.now()) {
      throw new AppError("The download link expired. Start the download again.", "err.downloadTicketExpired", 404);
    }
    const found = await this.backups.find(ticket.name);
    if (!found) throw gone();
    const { folder, manifest } = found;
    const files = await Promise.all((await filesIn(folder)).map(async (name) => ({ name, bytes: (await stat(path.join(folder, name))).size })));
    const index = Buffer.from(JSON.stringify({ files }));
    if (index.length > INDEX_MAX_BYTES) throw new Error("The backup has too many files for one file.");
    const length = Buffer.alloc(4);
    length.writeUInt32BE(index.length);
    const total = files.reduce((sum, { bytes }) => sum + bytes, length.length + index.length);
    async function* content() {
      yield length;
      yield index;
      for (const file of files) {
        let sent = 0;
        const hash = createHash("sha256");
        for await (const piece of createReadStream(path.join(folder, file.name), { highWaterMark: 1 << 18 }) as AsyncIterable<Buffer>) {
          sent += piece.length;
          hash.update(piece);
          yield piece;
        }
        // The size went out with the list, so a file of another one would shift all that follow.
        if (sent !== file.bytes) throw damaged();
        const listed = manifest.files?.[file.name]?.sha256;
        if (listed !== undefined && hash.digest("hex") !== listed) throw damaged();
      }
    }
    // What the backup should hold is known, and a file with a hole in it is worse than none.
    for (const [name, { bytes }] of Object.entries(manifest.files ?? {})) {
      if (files.find((file) => file.name === name)?.bytes !== bytes) throw damaged();
    }
    return { filename: this.filename(ticket.name), bytes: sealedBytes(total), content: seal(content(), ticket.key) };
  }

  /** Takes such a file in and puts it among the backups. */
  async receive(file: AsyncIterable<Buffer>, password: string): Promise<InstanceBackup> {
    return this.backups.adopt((folder) => this.unpack(unseal(file, password), folder));
  }

  private async unpack(content: AsyncIterable<Buffer>, folder: string): Promise<BackupFiles> {
    const pieces = new Pieces(content);
    const take = async (bytes: number) => {
      const piece = await pieces.take(bytes);
      if (piece.length !== bytes) throw damaged();
      return piece;
    };
    const length = (await take(4)).readUInt32BE();
    if (length > INDEX_MAX_BYTES) throw damaged();
    const files = indexOf((await take(length)).toString("utf8"));
    const total = files.reduce((sum, { bytes }) => sum + bytes, 0);
    if (await (this.options.freeBytes ?? freeBytesAt)(folder) < total * 2) throw new AppError("There is not enough free space for a backup.", "err.backupSpace", 507);

    const unpacked: BackupFiles = {};
    for (const { name, bytes } of files) {
      const target = path.join(folder, name);
      await mkdir(path.dirname(target), { recursive: true, mode: 0o700 }).catch(damagedName);
      const handle = await open(target, "wx", 0o600).catch(damagedName);
      const hash = createHash("sha256");
      try {
        for (let missing = bytes; missing > 0; missing -= CHUNK_BYTES) {
          const piece = await take(Math.min(missing, CHUNK_BYTES));
          hash.update(piece);
          await handle.writeFile(piece);
        }
        await handle.sync();
      } finally { await handle.close(); }
      unpacked[name] = { bytes, sha256: hash.digest("hex") };
    }
    // Read to the end: only the last chunk says that nothing was cut off.
    if (await pieces.has(1)) throw damaged();
    return unpacked;
  }
}
