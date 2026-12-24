import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { openAppDatabase } from "../storage/app-database.js";
import { createBackupNotifier } from "./backup-events.js";
import { eventAllowed } from "./access.js";
import { renderMessage } from "./render.js";
import { NotificationStore } from "./store.js";
import type { NotificationRecipient } from "./types.js";

const users: NotificationRecipient[] = [
  { id: "admin", role: "admin" }, { id: "quiet", role: "admin" }, { id: "off", role: "admin", disabled: true },
  { id: "user", role: "user" }, { id: "child", role: "user", child: true },
];

test("a failing backup is told once to each administrator until another one succeeds", async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "backup-events-"));
  const database = await openAppDatabase({ dataDir });
  t.after(async () => { await database.close(); await rm(dataDir, { recursive: true, force: true }); });
  for (const { id } of users) {
    await database.run("INSERT INTO notification_destinations (id, owner, kind, detail, created_at) VALUES (?, ?, 'ntfy', 'titles', ?)", [`d-${id}`, id, "2026-12-24T00:00:00.000Z"]);
  }
  await database.run("INSERT INTO notification_prefs (owner, data, updated_at) VALUES ('quiet', ?, ?)", [JSON.stringify({ events: { "backup.failed": false } }), "2026-12-24T00:00:00.000Z"]);
  const open = async () => {
    const store = new NotificationStore({ database, users: () => users, now: () => Date.parse("2026-12-24T12:00:00Z"), timeZone: () => "UTC" });
    await store.load();
    return { store, notify: createBackupNotifier({ database, store, users: () => users }) };
  };
  const count = async (table: string) => Number((await database.get<{ n: number }>(`SELECT count(*) AS n FROM ${table}`))!.n);

  const first = await open();
  await first.notify.healthy();
  await first.notify.failed();
  assert.deepEqual((await database.all<{ owner: string }>("SELECT owner FROM notification_events")).map(({ owner }) => owner), ["admin"]);
  await first.notify.failed();
  await (await open()).notify.failed();
  assert.deepEqual([await count("notification_events"), await count("notification_deliveries")], [1, 1], "a repeated pass or a restart adds nothing");
  for (const outage of [2, 3]) {
    await (await open()).notify.healthy();
    await first.notify.failed();
    assert.equal(await count("notification_events"), outage, "each new outage is told");
  }

  const access = { users: () => users, prefsFor: (id: string) => first.store.prefsFor(id), addons: () => [], libraries: () => [] };
  assert.equal(eventAllowed("admin", "backup.failed", {}, access), true);
  assert.equal(eventAllowed("user", "backup.failed", {}, access), false);
  assert.match(renderMessage("backup.failed", [{}], "titles", "en").body, /server backup failed/);
});

test("without a database nothing is sent and nothing breaks", async () => {
  const store = new NotificationStore({ database: undefined, users: () => users, now: () => 0, timeZone: () => "UTC" });
  const notify = createBackupNotifier({ database: undefined, store, users: () => users });
  await notify.failed();
  await notify.healthy();
});
