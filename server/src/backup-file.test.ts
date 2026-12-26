import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { CHUNK_BYTES, newBackupFileKey, seal, sealedBytes, unseal } from "./backup-file.js";
import { messageKeyOf } from "./errors.js";

const PASSWORD = "correct horse";
const HEADER = 32;
const TAG = 16;
async function* pieces(data: Buffer, size: number) { for (let at = 0; at < data.length; at += size) yield data.subarray(at, at + size); }
const all = async (source: AsyncIterable<Buffer>) => { const parts: Buffer[] = []; for await (const part of source) parts.push(part); return Buffer.concat(parts); };
const sealed = async (content: Buffer, size = 70_000) => all(seal(pieces(content, size), await newBackupFileKey(PASSWORD)));
const refused = async (file: Buffer, key: string, password = PASSWORD, what = "") => {
  const handed: Buffer[] = [];
  await assert.rejects((async () => { for await (const part of unseal(pieces(file, 100_000), password)) handed.push(part); })(), (error) => { assert.equal(messageKeyOf(error), key, what); return true; }, what);
  return Buffer.concat(handed);
};

test("what goes in comes out, whatever the size and however the bytes arrive", async () => {
  for (const size of [0, 1, CHUNK_BYTES - 1, CHUNK_BYTES, CHUNK_BYTES + 1, 2 * CHUNK_BYTES, 2 * CHUNK_BYTES + 12_345]) {
    const content = randomBytes(size);
    const file = await sealed(content, 333_333);
    assert.equal(file.length, sealedBytes(size), `the size of ${size} bytes is known beforehand`);
    for (const piece of [65_537, file.length]) assert.ok((await all(unseal(pieces(file, piece), PASSWORD))).equals(content), `${size} bytes in pieces of ${piece}`);
  }
});

test("the content cannot be read in the file, and two files of the same content differ", async () => {
  const content = Buffer.from("a password hash ".repeat(50));
  const key = await newBackupFileKey(PASSWORD);
  const [one, two] = [await all(seal(pieces(content, 100), key)), await all(seal(pieces(content, 100), key))];
  assert.equal(one.includes("a password hash"), false);
  assert.equal(one.subarray(HEADER).equals(two.subarray(HEADER)), false, "the same key never meets the same nonce");
});

test("another password opens nothing", async () => {
  assert.equal((await refused(await sealed(randomBytes(1000)), "err.backupPasswordWrong", "wrong horse")).length, 0);
});

test("a changed, shortened, reordered or extended file is refused, and nothing unverified is handed on", async () => {
  const content = randomBytes(3 * CHUNK_BYTES + 500);
  const file = await sealed(content);
  const chunk = CHUNK_BYTES + TAG;
  const changed = Buffer.from(file);
  changed[HEADER + chunk + 5]! ^= 1;
  assert.ok((await refused(changed, "err.backupDamaged")).equals(content.subarray(0, CHUNK_BYTES)), "only the chunk before the change");
  await refused(file.subarray(0, HEADER + 2 * chunk), "err.backupDamaged", PASSWORD, "cut between two chunks");
  await refused(file.subarray(0, file.length - 1), "err.backupDamaged", PASSWORD, "cut inside the last one");
  await refused(file.subarray(0, HEADER + 2 * chunk + 3), "err.backupDamaged", PASSWORD, "cut inside a tag");
  const at = (index: number) => file.subarray(HEADER + index * chunk, HEADER + (index + 1) * chunk);
  await refused(Buffer.concat([file.subarray(0, HEADER), at(0), at(2), at(1), at(3)]), "err.backupDamaged", PASSWORD, "two chunks swapped");
  await refused(Buffer.concat([file, Buffer.from("x")]), "err.backupDamaged", PASSWORD, "something added");
  const header = Buffer.from(file);
  header[HEADER - 1]! ^= 1;
  await refused(header, "err.backupPasswordWrong", PASSWORD, "the header is verified too");
});

test("something else than a backup is recognised before the password is tried", async () => {
  await refused(Buffer.from("{\"format\":\"stremio-offline-settings\"}"), "err.backupNotAFile");
  await refused(Buffer.alloc(0), "err.backupNotAFile");
  await refused(Buffer.from("SOBACKUP"), "err.backupNotAFile");
  const newer = await sealed(Buffer.from("x"));
  newer[8] = 2;
  await refused(newer, "err.backupNewer");
});
