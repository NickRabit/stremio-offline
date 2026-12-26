import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { newBackupFileKey, seal } from "./backup-file.js";
import { BackupTransfer, splitUpload } from "./backup-transfer.js";
import { messageKeyOf } from "./errors.js";
import { BACKUPS_KEPT, InstanceBackups, type InstanceBackupsOptions } from "./instance-backup.js";

const PASSWORD = "file password";
const HOUR = 60 * 60_000;

async function setup(t: TestContext, options: Partial<InstanceBackupsOptions> = {}, transferOptions: ConstructorParameters<typeof BackupTransfer>[1] = {}) {
  const dataDir = await mkdtemp(path.join(tmpdir(), "backup-transfer-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  await writeFile(path.join(dataDir, "state.json"), JSON.stringify({ users: [] }));
  await mkdir(path.join(dataDir, "library", "deep"), { recursive: true });
  await writeFile(path.join(dataDir, "library", "deep", "one.json"), Buffer.alloc(2_500_000, 7));
  await writeFile(path.join(dataDir, "library", "empty.json"), "");
  const clock = { now: Date.parse("2026-12-20T12:00:00Z") };
  const folder = path.join(dataDir, "backups");
  const backups = new InstanceBackups({ dataDir, folder, version: "1.2.3", database: undefined, schedule: () => "daily", flush: async () => undefined, betweenStateWrites: (work) => work(), now: () => clock.now, ...options });
  return { dataDir, folder, clock, backups, transfer: new BackupTransfer(backups, { now: () => clock.now, ...transferOptions }) };
}
type Env = Awaited<ReturnType<typeof setup>>;

const all = async (source: AsyncIterable<Buffer>) => { const parts: Buffer[] = []; for await (const part of source) parts.push(part); return Buffer.concat(parts); };
async function* pieces(data: Buffer, size = 65_536) { for (let at = 0; at < data.length; at += size) yield data.subarray(at, at + size); }
const refused = (work: Promise<unknown>, key: string, message?: string) => assert.rejects(work, (error) => { assert.equal(messageKeyOf(error), key, message); return true; }, message);
const download = async ({ transfer }: Env, name: string) => all((await transfer.open((await transfer.ticketFor(name, "sid", PASSWORD)).id, "sid")).content);

test("a backup goes out as one file, writes nothing, and comes back as the same backup on another server", async (t) => {
  const home = await setup(t);
  const { name } = await home.backups.create();
  const before = await readdir(home.folder, { recursive: true });
  const ticket = await home.transfer.ticketFor(name, "sid", PASSWORD);
  assert.equal(ticket.filename, `stremio-offline-backup-${name}.sobackup`);
  const { bytes, content } = await home.transfer.open(ticket.id, "sid");
  const file = await all(content);
  assert.equal(file.length, bytes, "the browser is told the right size");
  assert.deepEqual(await readdir(home.folder, { recursive: true }), before);

  const away = await setup(t);
  const added = await away.transfer.receive(pieces(file), PASSWORD);
  assert.equal(added.uploaded, true);
  assert.equal(added.version, "1.2.3");
  assert.deepEqual((await readdir(path.join(away.folder, added.name), { recursive: true })).sort(), (await readdir(path.join(home.folder, name), { recursive: true })).sort());
  for (const place of ["state.json", "library/deep/one.json", "library/empty.json"]) {
    assert.ok((await readFile(path.join(away.folder, added.name, place))).equals(await readFile(path.join(home.folder, name, place))), place);
  }
  if (process.platform !== "win32") assert.equal((await stat(path.join(away.folder, added.name, "state.json"))).mode & 0o777, 0o600);
});

test("a link works for its own session and for five minutes", async (t) => {
  const env = await setup(t);
  const { name } = await env.backups.create();
  const { id } = await env.transfer.ticketFor(name, "sid", PASSWORD);
  await refused(env.transfer.open(id, "another"), "err.downloadTicketExpired");
  await refused(env.transfer.open("made up", "sid"), "err.downloadTicketExpired");
  await env.transfer.open(id, "sid");
  env.clock.now += 5 * 60_000;
  await refused(env.transfer.open(id, "sid"), "err.downloadTicketExpired");
  await refused(env.transfer.ticketFor("2020-01-01_000000", "sid", PASSWORD), "err.backupGone");
  await refused(env.transfer.ticketFor("../..", "sid", PASSWORD), "err.backupGone");
});

test("a backup with a file missing or of another size is not sent, and one removed meanwhile is gone", async (t) => {
  const env = await setup(t);
  const { name } = await env.backups.create();
  const one = path.join(env.folder, name, "library", "deep", "one.json");
  const { id } = await env.transfer.ticketFor(name, "sid", PASSWORD);
  const { content } = await env.transfer.open(id, "sid");
  await truncate(one, 100);
  await assert.rejects(all(content), "a file cut while it is being sent breaks the download off");
  await refused(env.transfer.open(id, "sid"), "err.backupDamaged");
  await rm(one);
  await refused(env.transfer.open(id, "sid"), "err.backupDamaged");
  await rm(path.join(env.folder, name), { recursive: true });
  await refused(env.transfer.open(id, "sid"), "err.backupGone");
});

test("what cannot be taken in leaves nothing behind", async (t) => {
  const home = await setup(t);
  const { name } = await home.backups.create();
  const file = await download(home, name);
  const crafted = async (files: unknown, body = "") => {
    const index = Buffer.from(JSON.stringify({ files }));
    const length = Buffer.alloc(4);
    length.writeUInt32BE(index.length);
    return all(seal(pieces(Buffer.concat([length, index, Buffer.from(body)])), await newBackupFileKey(PASSWORD)));
  };
  const away = await setup(t);
  const attempts: Array<[string, Buffer, string, string?]> = [
    ["the wrong password", file, "err.backupPasswordWrong", "wrong"],
    ["a file cut short", file.subarray(0, file.length - 1000), "err.backupDamaged"],
    ["something else", Buffer.from("PK\u0003\u0004 a zip of holiday pictures, nothing else"), "err.backupNotAFile"],
    ["a name that leads out", await crafted([{ name: "../escape", bytes: 1 }], "x"), "err.backupDamaged"],
    ["a name that leads out on Windows", await crafted([{ name: "..\\escape", bytes: 1 }], "x"), "err.backupDamaged"],
    ["an absolute name", await crafted([{ name: "/escape", bytes: 1 }], "x"), "err.backupDamaged"],
    ["the same name twice", await crafted([{ name: "a", bytes: 1 }, { name: "A", bytes: 1 }], "xx"), "err.backupDamaged"],
    ["a negative size", await crafted([{ name: "a", bytes: -1 }]), "err.backupDamaged"],
    ["less than the list says", await crafted([{ name: "a", bytes: 5 }], "x"), "err.backupDamaged"],
    ["more than the list says", await crafted([{ name: "a", bytes: 1 }], "xyz"), "err.backupDamaged"],
    ["no manifest", await crafted([{ name: "a", bytes: 1 }], "x"), "err.backupDamaged"],
    ["no files", await crafted([]), "err.backupDamaged"],
    ["a list that is not one", await crafted("x"), "err.backupDamaged"],
  ];
  for (const [what, body, key, password = PASSWORD] of attempts) {
    await refused(away.transfer.receive(pieces(body), password), key, what);
    assert.deepEqual(await readdir(away.folder), [], what);
  }
  assert.equal(await stat(path.join(away.dataDir, "escape")).then(() => true, () => false), false);

  const full = await setup(t, {}, { freeBytes: async () => file.length });
  await refused(full.transfer.receive(pieces(file), PASSWORD), "err.backupSpace");
  async function* broken() { yield file.subarray(0, 2_000_000); throw new Error("aborted"); }
  await assert.rejects(away.transfer.receive(broken(), PASSWORD), /aborted/);
  assert.deepEqual([...await readdir(full.folder), ...await readdir(away.folder)], []);
  await away.transfer.receive(pieces(file), PASSWORD);
  await refused(away.transfer.receive(pieces(file), PASSWORD), "err.backupPresent");
  assert.equal((await readdir(away.folder)).length, 1);
});

test("one upload at a time, none during a restore, and what a crash left is swept", async (t) => {
  const home = await setup(t);
  const { name } = await home.backups.create();
  const file = await download(home, name);
  let restoring: string | undefined = name;
  const away = await setup(t, { restoring: () => restoring });
  await refused(away.transfer.receive(pieces(file), PASSWORD), "err.restoreRunning");
  restoring = undefined;
  let go!: () => void;
  const held = new Promise<void>((resolve) => { go = resolve; });
  async function* slow() { yield file.subarray(0, 1_500_000); await held; yield file.subarray(1_500_000); }
  const first = away.transfer.receive(slow(), PASSWORD);
  await refused(away.transfer.receive(pieces(file), PASSWORD), "err.backupUploading");
  await mkdir(path.join(away.folder, ".upload-0123456789ab"), { recursive: true });
  away.clock.now += HOUR;
  await away.backups.create();
  assert.equal((await readdir(away.folder)).filter((entry) => entry.startsWith(".upload-")).length, 1, "an ordinary backup sweeps the old one, not the one under way");
  go();
  await first;
  assert.deepEqual((await readdir(away.folder)).filter((entry) => entry.startsWith(".")), []);
});

test("the last uploaded backup is kept apart from the others and counts for nothing else", async (t) => {
  const home = await setup(t);
  const files: Buffer[] = [];
  for (let index = 0; index < 2; index += 1) { files.push(await download(home, (await home.backups.create()).name)); home.clock.now += HOUR; }
  const away = await setup(t);
  away.clock.now += 3 * HOUR;
  await away.transfer.receive(pieces(files[0]!), PASSWORD);
  await away.backups.runIfDue();
  const uploaded = async () => (await away.backups.list()).filter((backup) => backup.uploaded).map(({ createdAt }) => createdAt);
  assert.equal((await away.backups.list()).length, 2, "a fresh uploaded one does not put the schedule off");
  for (let index = 0; index < BACKUPS_KEPT; index += 1) { away.clock.now += HOUR; await away.backups.create(); }
  assert.deepEqual(await uploaded(), ["2026-12-20T12:00:00.000Z"]);
  assert.equal((await away.backups.list()).length, BACKUPS_KEPT + 1);
  await away.transfer.receive(pieces(files[1]!), PASSWORD);
  assert.deepEqual(await uploaded(), ["2026-12-20T13:00:00.000Z"]);
});

test("the password comes in front of the file", async () => {
  const secret = Buffer.from("žluťoučký");
  const body = Buffer.concat([Buffer.from([0, secret.length]), secret, Buffer.from("the file")]);
  for (const size of [1, 7, 1000]) {
    const { password, file } = await splitUpload(pieces(body, size));
    assert.equal(password, "žluťoučký");
    assert.equal((await all(file)).toString(), "the file");
  }
  for (const wrong of [Buffer.alloc(0), Buffer.from([0]), Buffer.from([0, 0]), Buffer.concat([Buffer.from([255, 255]), Buffer.alloc(70_000, 97)])]) await refused(splitUpload(pieces(wrong)), "err.backupPasswordNeeded");
});
