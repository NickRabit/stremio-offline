import assert from "node:assert/strict";
import test from "node:test";
import { cleanTitle, itemTitle, renderMessage } from "./render.js";
import type { NotificationKind } from "./types.js";

test("an episode title gets padded season and episode numbers", () => {
  assert.equal(itemTitle("episode.released", { name: "Example Show", season: 1, episode: 2 }), "Example Show S01E02");
  assert.deepEqual(
    renderMessage("episode.released", [{ name: "Example Show", season: 1, episode: 2 }], "titles", "en"),
    { title: "Stremio Offline", body: "Example Show S01E02 is out" },
  );
});

test("seven folded titles show five and the remainder", () => {
  const subjects = Array.from({ length: 7 }, (_, index) => ({
    name: `Show ${index + 1}`,
    season: 1,
    episode: index + 1,
  }));
  assert.equal(
    renderMessage("episode.released", subjects, "titles", "en").body,
    "7 new episodes are out: Show 1 S01E01, Show 2 S01E02, Show 3 S01E03, Show 4 S01E04, Show 5 S01E05 and 2 more",
  );
});

test("Czech plural categories use few and other forms", () => {
  const three = [{ name: "A" }, { name: "B" }, { name: "C" }];
  const five = [{ name: "A" }, { name: "B" }, { name: "C" }, { name: "D" }, { name: "E" }];
  assert.equal(renderMessage("episode.released", three, "titles", "cs").body, "Vyšly 3 nové díly: A, B, C");
  assert.equal(renderMessage("episode.released", five, "titles", "cs").body, "Vyšlo 5 nových dílů: A, B, C, D, E");
});

test("plain variants do not name titles", () => {
  const cases: Array<[NotificationKind, string]> = [
    ["episode.released", "name"],
    ["episode.downloaded", "title"],
    ["download.completed", "title"],
    ["download.failed", "title"],
    ["follow.attention", "name"],
  ];
  for (const [kind, field] of cases) {
    const body = renderMessage(kind, [{ [field]: "Hidden Title" }], "plain", "en").body;
    assert.ok(!body.includes("Hidden Title"), kind);
  }
  assert.equal(renderMessage("episode.downloaded", [{ title: "One" }, { title: "Two" }], "plain", "en").body,
    "2 new episodes are downloaded");
});

test("queue finished sums integer counts", () => {
  assert.equal(
    renderMessage("queue.finished", [
      { completed: 2, failed: 1 },
      { completed: 3, failed: 4 },
      { completed: 2.5, failed: "9" },
    ], "titles", "en").body,
    "The download queue finished: 5 downloaded, 5 failed",
  );
});

test("titles are cleaned and cut to 120 characters", () => {
  const cleaned = cleanTitle(`  First\nSecond\u0007 ${"x".repeat(200)}  `);
  assert.ok(cleaned);
  assert.equal(Array.from(cleaned).length, 120);
  assert.ok(cleaned.startsWith("First Second "));
  assert.ok(cleaned.endsWith("…"));
  assert.ok(!cleaned.includes("\n") && !cleaned.includes("\u0007"));
  assert.equal(cleanTitle("\u0000 \u001f"), undefined);
  assert.equal(cleanTitle(42), undefined);
});

test("hostile non-rendered subject fields never reach the message", () => {
  const subject = {
    name: "Safe Show",
    title: "Safe Movie",
    path: "/mnt/private/library/file.mkv",
    url: "https://addon.example.invalid/secret",
    addonName: "Private Addon",
    sourceOwner: "another-username",
    errorKey: "https://errors.example.invalid/source",
    season: 2,
    episode: 3,
  };
  for (const kind of ["episode.released", "episode.downloaded", "download.completed", "download.failed", "follow.attention"] as const) {
    const body = renderMessage(kind, [subject], "titles", "en").body;
    for (const hostile of [subject.path, subject.url, subject.addonName, subject.sourceOwner, subject.errorKey]) {
      assert.ok(!body.includes(hostile), `${kind}: ${hostile}`);
    }
  }
});

test("an unknown language falls back to English", () => {
  assert.equal(renderMessage("queue.halted", [], "titles", "xx").body,
    "The download queue stopped: a disk is full or not available");
});
