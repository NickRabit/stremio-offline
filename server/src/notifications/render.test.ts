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

test("security alerts are title-free at both detail levels", () => {
  const subject = { change: "passwordChanged", accountId: "usr_private", actor: "Private Name", address: "secret@example" };
  const english = [
    renderMessage("security.adminSignIn", [subject], "titles", "en").body,
    renderMessage("security.adminSignIn", [subject], "plain", "en").body,
  ];
  const czech = [
    renderMessage("security.adminSignIn", [subject], "titles", "cs").body,
    renderMessage("security.adminSignIn", [subject], "plain", "cs").body,
  ];
  assert.ok(english.every((body) => body.includes("The password of an administrator account was changed.")));
  assert.ok(czech.every((body) => body.includes("Heslo účtu správce bylo změněno.")));
  for (const body of [...english, ...czech]) {
    assert.ok(!body.includes("Private Name"));
    assert.ok(!body.includes("usr_private"));
    assert.ok(!body.includes("secret@example"));
  }
});

test("folded and unknown security changes use the plural count", () => {
  const folded = [
    { change: "appAdded", accountId: "usr_private", name: "Private Name" },
    { change: "passwordChanged", actor: "Private Actor", address: "secret@example" },
  ];
  for (const language of ["en", "cs"]) {
    for (const detail of ["titles", "plain"] as const) {
      const body = renderMessage("security.adminSignIn", folded, detail, language).body;
      assert.match(body, /2/, `${language} ${detail}`);
      for (const privateValue of ["usr_private", "Private Name", "Private Actor", "secret@example"]) {
        assert.ok(!body.includes(privateValue), `${language} ${detail}`);
      }
    }
  }
  assert.equal(
    renderMessage("security.adminSignIn", folded, "titles", "en").body,
    "2 security changes on administrator accounts. If it wasn't you or another administrator, open Stremio Offline, sign out the other devices and change the password.",
  );
  assert.equal(
    renderMessage("security.admins", [{ change: "privateValue" }], "plain", "cs").body,
    "1 bezpečnostní změna na účtech správců. Pokud jste to nebyli vy ani jiný správce, otevřete Stremio Offline, odhlaste ostatní zařízení a změňte heslo.",
  );
  assert.equal(
    renderMessage("security.admins", [{ change: "privateValue" }], "titles", "en").body,
    "1 security change on administrator accounts. If it wasn't you or another administrator, open Stremio Offline, sign out the other devices and change the password.",
  );
});

test("sign-in alerts render generic singular and plural text without subjects", () => {
  const cases = [
    ["security.signInBan", "1 sign-in source was banned.", "2 sign-in sources were banned."],
    ["security.signInBurst", "Repeated sign-in failures from 1 source.", "Repeated sign-in failures from 2 sources."],
    ["security.newAdminAddress", "1 administrator sign-in from a new address.", "2 administrator sign-ins from new addresses."],
  ] as const;
  for (const [kind, singular, plural] of cases) {
    const privateSubject = {
      eventId: "private-event",
      address: "203.0.113.99",
      name: "Private Name",
      device: "Private Device",
    };
    for (const detail of ["titles", "plain"] as const) {
      const one = renderMessage(kind, [privateSubject], detail, "en");
      assert.equal(one.title, "Stremio Offline");
      assert.ok(one.body.includes(singular), `${kind} ${detail} singular`);
      const many = renderMessage(kind, [privateSubject, privateSubject], detail, "en");
      assert.equal(many.title, "Stremio Offline");
      assert.ok(many.body.includes(plural), `${kind} ${detail} plural`);
      for (const body of [one.body, many.body]) {
        for (const leaked of ["private-event", "203.0.113.99", "Private Name", "Private Device"]) {
          assert.ok(!body.includes(leaked), `${kind} leaked ${leaked}`);
        }
      }
    }
  }
});
