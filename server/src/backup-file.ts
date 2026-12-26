import { createCipheriv, createDecipheriv, randomBytes, scrypt as scryptCallback } from "node:crypto";
import { promisify } from "node:util";
import { AppError } from "./errors.js";

const scrypt = promisify(scryptCallback) as (
  password: string, salt: Buffer, keylen: number, options: { N: number; r: number; p: number; maxmem: number },
) => Promise<Buffer>;

const MARK = Buffer.from("SOBACKUP", "latin1");
const VERSION = 1;
const SALT_BYTES = 16;
const PREFIX_BYTES = 7;
const TAG_BYTES = 16;
const HEADER_BYTES = MARK.length + 1 + SALT_BYTES + PREFIX_BYTES;
export const CHUNK_BYTES = 1 << 20;
/** Fixed per version, never read from the file: a crafted one must not choose the memory. */
const COST = { N: 2 ** 15, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };

/** A password made into a key once, so reading the file again does not cost it again. */
export interface BackupFileKey { salt: Buffer; key: Buffer }

const derive = (password: string, salt: Buffer) => scrypt(password.normalize("NFKC"), salt, 32, COST);

export async function newBackupFileKey(password: string): Promise<BackupFileKey> {
  const salt = randomBytes(SALT_BYTES);
  return { salt, key: await derive(password, salt) };
}

const damaged = () => new AppError("The backup is damaged or incomplete.", "err.backupDamaged", 422);
const notABackup = () => new AppError("This file is not a server backup.", "err.backupNotAFile", 422);

function nonceOf(prefix: Buffer, index: number, last: boolean): Buffer {
  const nonce = Buffer.alloc(12);
  prefix.copy(nonce);
  nonce.writeUInt32BE(index, PREFIX_BYTES);
  nonce[11] = last ? 1 : 0;
  return nonce;
}

/** How big the file for so much content is. */
export const sealedBytes = (content: number) => HEADER_BYTES + content + TAG_BYTES * Math.max(1, Math.ceil(content / CHUNK_BYTES));

/** Collects a stream into pieces of an asked size. */
export class Pieces {
  private readonly iterator: AsyncIterator<Buffer>;
  private held: Buffer[] = [];
  private size = 0;
  constructor(source: AsyncIterable<Buffer>) { this.iterator = source[Symbol.asyncIterator](); }

  /** Whether at least so much is left. */
  async has(bytes: number): Promise<boolean> {
    while (this.size < bytes) {
      const { done, value } = await this.iterator.next();
      if (done) return false;
      this.held.push(value);
      this.size += value.length;
    }
    return true;
  }

  /** So much, or less at the end. */
  async take(bytes: number): Promise<Buffer> {
    await this.has(bytes);
    const all = this.held.length === 1 ? this.held[0]! : Buffer.concat(this.held);
    const piece = all.subarray(0, bytes);
    const rest = all.subarray(bytes);
    this.held = rest.length ? [rest] : [];
    this.size = rest.length;
    return piece;
  }

  /** Ends the source too, which closes the file it reads. Not for a request: ending that would
   *  take the way to answer it. */
  async close(): Promise<void> { await this.iterator.return?.(); }

  async* rest(): AsyncGenerator<Buffer> {
    while (await this.has(1)) yield await this.take(this.size);
  }
}

/** Encrypts a stream chunk by chunk. The last chunk is marked, so a file cut short shows. */
export async function* seal(content: AsyncIterable<Buffer>, { salt, key }: BackupFileKey): AsyncGenerator<Buffer> {
  const prefix = randomBytes(PREFIX_BYTES);
  const header = Buffer.concat([MARK, Buffer.from([VERSION]), salt, prefix]);
  yield header;
  const pieces = new Pieces(content);
  try {
    for (let index = 0, last = false; !last; index += 1) {
      last = !await pieces.has(CHUNK_BYTES + 1);
      const cipher = createCipheriv("aes-256-gcm", key, nonceOf(prefix, index, last));
      cipher.setAAD(header);
      const body = cipher.update(await pieces.take(CHUNK_BYTES));
      cipher.final();
      yield Buffer.concat([body, cipher.getAuthTag()]);
    }
  } finally { await pieces.close(); }
}

/** The content of such a file. Nothing is handed on before it has been verified. */
export async function* unseal(file: AsyncIterable<Buffer>, password: string): AsyncGenerator<Buffer> {
  const pieces = new Pieces(file);
  const header = Buffer.from(await pieces.take(HEADER_BYTES));
  if (header.length < HEADER_BYTES || !header.subarray(0, MARK.length).equals(MARK)) throw notABackup();
  if (header[MARK.length] !== VERSION) throw new AppError("This backup was made by a newer version of the application. Update the application first.", "err.backupNewer", 409);
  const key = await derive(password, header.subarray(MARK.length + 1, MARK.length + 1 + SALT_BYTES));
  const prefix = header.subarray(HEADER_BYTES - PREFIX_BYTES);
  for (let index = 0, last = false; !last; index += 1) {
    last = !await pieces.has(CHUNK_BYTES + TAG_BYTES + 1);
    const chunk = await pieces.take(CHUNK_BYTES + TAG_BYTES);
    if (chunk.length < TAG_BYTES) throw damaged();
    const decipher = createDecipheriv("aes-256-gcm", key, nonceOf(prefix, index, last), { authTagLength: TAG_BYTES });
    decipher.setAAD(header);
    decipher.setAuthTag(chunk.subarray(chunk.length - TAG_BYTES));
    const body = decipher.update(chunk.subarray(0, chunk.length - TAG_BYTES));
    try {
      decipher.final();
    } catch {
      // The cipher cannot tell a wrong password from a changed first chunk, so neither can the answer.
      throw index === 0 ? new AppError("The password is wrong, or the file is damaged.", "err.backupPasswordWrong", 400) : damaged();
    }
    yield body;
  }
}
