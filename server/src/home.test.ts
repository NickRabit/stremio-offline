import assert from "node:assert/strict";
import test from "node:test";
import { HOME_ROWS, HOME_ROW_LIMIT, HOME_SPOTLIGHT_LIMIT, boundCards, homeCatalogRowId, homeRowOrder, mergeResume, parseHomeCatalogRowId, parseHomeLayout, parseResumeFilter, resumePage, splitEpisodeTitle, withEpisodeNaming, type HomeCard, type RemoteHomeCard, type ResumeCatalogueItem, type ResumeFileItem, type ResumeFilter } from "./home.js";

const at = (day: number) => `2024-01-${String(day).padStart(2, "0")}T00:00:00.000Z`;

const forgetKeys = (card: HomeCard): string[] =>
  card.kind === "resume-file" || card.kind === "resume-catalogue" ? card.forgetKeys : [];

test("parseHomeLayout keeps a bounded, de-duplicated spotlight and ignores a non-array", () => {
  const layout = parseHomeLayout({
    order: ["resume"], hidden: [], feeds: [],
    spotlight: ["resume", "recent", "resume", "favorites", "tonight"],
  });
  assert.deepEqual(layout?.spotlight, ["resume", "recent", "favorites"]);
  assert.equal(layout?.spotlight?.length, HOME_SPOTLIGHT_LIMIT);
  assert.equal(parseHomeLayout({ order: [], hidden: [], feeds: [], spotlight: "resume" })?.spotlight, undefined);
  assert.deepEqual(parseHomeLayout({ order: [], hidden: [], feeds: [] }), { order: [], hidden: [], feeds: [] });
});

const file = (over: Partial<ResumeFileItem> & { key: string }): ResumeFileItem => ({
  updatedAt: at(1), title: "File", path: "Shows/01.mkv", progress: { position: 10, duration: 100 }, ...over,
});

const catalogue = (over: Partial<ResumeCatalogueItem> & { key: string }): ResumeCatalogueItem => ({
  updatedAt: at(1), title: "Catalogue", type: "series", id: "tt1", name: "Show", ...over,
});

const remoteCard = (over: Partial<RemoteHomeCard> & { key: string }): RemoteHomeCard => ({
  kind: "remote", title: "Remote", provider: "jellyfin", libraryId: "rlib_a", libraryName: "Server",
  itemId: "i1", itemType: "movie", updatedAt: at(1), ...over,
});

test("two cards with the same verified series id merge into one", () => {
  const { items } = mergeResume({
    files: [file({ key: "file:a", identity: { type: "series", id: "tt1" }, updatedAt: at(2) })],
    catalogue: [catalogue({ key: "series:tt1:1:2", identity: { type: "series", id: "tt1" }, updatedAt: at(1) })],
  });
  assert.equal(items.length, 1);
  assert.equal(items[0]!.kind, "resume-file");
  assert.deepEqual(forgetKeys(items[0]!), ["file:a", "series:tt1:1:2"]);
});

test("unequal series ids stay as two cards", () => {
  const { items } = mergeResume({
    files: [file({ key: "file:a", identity: { type: "series", id: "tt1" } })],
    catalogue: [catalogue({ key: "series:tt2:1:1", identity: { type: "series", id: "tt2" } })],
  });
  assert.equal(items.length, 2);
  assert.deepEqual(items.map((item) => item.key).sort(), ["file:a", "series:tt2:1:1"]);
});

test("a card without a series id never merges", () => {
  const { items } = mergeResume({
    files: [],
    catalogue: [
      catalogue({ key: "movie:tt1", type: "movie", id: "tt1", updatedAt: at(2) }),
      catalogue({ key: "movie:tt2", type: "movie", id: "tt2", updatedAt: at(1) }),
    ],
  });
  assert.equal(items.length, 2);
});

test("when the times tie the library file wins, because it is playable now", () => {
  const { items } = mergeResume({
    files: [file({ key: "file:a", identity: { type: "series", id: "tt1" }, updatedAt: at(2) })],
    catalogue: [catalogue({ key: "series:tt1:1:2", identity: { type: "series", id: "tt1" }, updatedAt: at(2) })],
  });
  assert.equal(items[0]!.kind, "resume-file");
});

test("the newest candidate wins over the library file", () => {
  const { items } = mergeResume({
    files: [file({ key: "file:a", identity: { type: "series", id: "tt1" }, updatedAt: at(1) })],
    catalogue: [catalogue({ key: "series:tt1:1:2", identity: { type: "series", id: "tt1" }, updatedAt: at(3) })],
  });
  assert.equal(items[0]!.kind, "resume-catalogue");
});

test("a pending next episode is chosen only when the show has no playable candidate", () => {
  const alone = mergeResume({ files: [], catalogue: [catalogue({ key: "series:tt1:1:3", identity: { type: "series", id: "tt1" }, pending: true, updatedAt: at(5) })] });
  assert.equal(alone.items[0]!.kind, "resume-catalogue");
  assert.deepEqual((alone.items[0] as { pending?: true }).pending, true);
  assert.equal("progress" in alone.items[0]!, false, "a pending row carries no invented progress bar");

  const together = mergeResume({
    files: [file({ key: "file:a", identity: { type: "series", id: "tt1" }, updatedAt: at(1) })],
    catalogue: [catalogue({ key: "series:tt1:1:3", identity: { type: "series", id: "tt1" }, pending: true, updatedAt: at(5) })],
  });
  assert.equal(together.items[0]!.kind, "resume-file", "unfinished playback beats a later marker");
});

test("the winning card forgets every key the show stands for", () => {
  const { items } = mergeResume({
    files: [file({ key: "file:a", identity: { type: "series", id: "tt1" }, updatedAt: at(3) })],
    catalogue: [
      catalogue({ key: "series:tt1:1:2", identity: { type: "series", id: "tt1" }, updatedAt: at(1) }),
      catalogue({ key: "series:tt1:1:3", identity: { type: "series", id: "tt1" }, pending: true, updatedAt: at(2) }),
    ],
  });
  assert.deepEqual(forgetKeys(items[0]!), ["file:a", "series:tt1:1:2", "series:tt1:1:3"]);
});

test("a library film and its catalogue row merge into one card, whichever half is newer", () => {
  const fileHalf = file({ key: "file:a", identity: { type: "movie", id: "tt9" }, updatedAt: at(2) });
  const catalogueHalf = catalogue({ key: "movie:tt9", type: "movie", id: "tt9", identity: { type: "movie", id: "tt9" }, updatedAt: at(1) });

  const { items } = mergeResume({ files: [fileHalf], catalogue: [catalogueHalf] });
  assert.equal(items.length, 1);
  assert.equal(items[0]!.kind, "resume-file", "the playable file wins when it is the newer half");
  assert.deepEqual(forgetKeys(items[0]!), ["file:a", "movie:tt9"]);

  const newer = mergeResume({ files: [fileHalf], catalogue: [{ ...catalogueHalf, updatedAt: at(3) }] });
  assert.equal(newer.items.length, 1);
  assert.equal(newer.items[0]!.kind, "resume-catalogue");
  assert.deepEqual(forgetKeys(newer.items[0]!), ["file:a", "movie:tt9"]);

  const tie = mergeResume({ files: [fileHalf], catalogue: [{ ...catalogueHalf, updatedAt: at(2) }] });
  assert.equal(tie.items.length, 1);
  assert.equal(tie.items[0]!.kind, "resume-file");
});

test("a file bound through TMDB and a catalogue row keyed by IMDb are one card once the pair is known", () => {
  // Real case: "Já, kocour" played from a library file bound as tmdb:322240 and from a Jellyfin
  // version in the catalogue detail, keyed tt4383594.
  const fileHalf = file({ key: "file:lib/Ja kocour.mkv", identity: { type: "movie", id: "tmdb:322240" }, updatedAt: at(3) });
  const catalogueHalf = catalogue({ key: "movie:tt4383594", type: "movie", id: "tt4383594", identity: { type: "movie", id: "tt4383594" }, updatedAt: at(2) });
  const remoteHalf = remoteCard({ key: "remote:k", identity: { type: "movie", id: "tmdb:322240" }, updatedAt: at(1) });

  assert.equal(mergeResume({ files: [fileHalf], catalogue: [catalogueHalf] }).items.length, 2, "an unknown pair stays two cards");

  const pairs = (type: "movie" | "series", tmdbId: number) => type === "movie" && tmdbId === 322240 ? "tt4383594" : undefined;
  const { items } = mergeResume({ files: [fileHalf], catalogue: [catalogueHalf], remote: [remoteHalf], imdbOf: pairs });
  assert.equal(items.length, 1);
  assert.equal(items[0]!.kind, "resume-file", "the newest half wins");
  assert.deepEqual(forgetKeys(items[0]!), ["file:lib/Ja kocour.mkv", "movie:tt4383594"]);

  const series = mergeResume({
    files: [file({ key: "file:s", identity: { type: "series", id: "tmdb:322240" } })],
    catalogue: [catalogueHalf],
    imdbOf: pairs,
  });
  assert.equal(series.items.length, 2, "the pair is typed: a series with the same TMDB number stays apart");
});

test("a film and a series that share an id never merge, because the identity is typed", () => {
  const { items } = mergeResume({
    files: [],
    catalogue: [
      catalogue({ key: "movie:tt1", type: "movie", id: "tt1", identity: { type: "movie", id: "tt1" }, updatedAt: at(2) }),
      catalogue({ key: "series:tt1:1:1", identity: { type: "series", id: "tt1" }, updatedAt: at(1) }),
    ],
  });
  assert.equal(items.length, 2);
  assert.deepEqual(items.map((item) => item.key).sort(), ["movie:tt1", "series:tt1:1:1"]);
});

test("two library files bound to the same film merge into one card", () => {
  const { items } = mergeResume({
    files: [
      file({ key: "file:a", identity: { type: "movie", id: "tt9" }, updatedAt: at(1) }),
      file({ key: "file:b", identity: { type: "movie", id: "tt9" }, updatedAt: at(2) }),
    ],
    catalogue: [],
  });
  assert.equal(items.length, 1);
  assert.equal(items[0]!.key, "file:b");
  assert.deepEqual(forgetKeys(items[0]!), ["file:a", "file:b"]);
});

test("an unbound file and a catalogue row of another title stay their own cards", () => {
  const { items } = mergeResume({
    files: [file({ key: "file:a", updatedAt: at(2) })],
    catalogue: [catalogue({ key: "movie:tt9", type: "movie", id: "tt9", identity: { type: "movie", id: "tt9" }, updatedAt: at(1) })],
  });
  assert.equal(items.length, 2);
  assert.deepEqual(items.map((item) => item.key).sort(), ["file:a", "movie:tt9"]);
});

test("a merged film answers both the library and the catalogue filter", () => {
  const sources = {
    files: [file({ key: "file:a", identity: { type: "movie", id: "tt9" }, updatedAt: at(1) })],
    // The newer marker wins the card; the film still has a local copy behind it.
    catalogue: [catalogue({ key: "movie:tt9", type: "movie", id: "tt9", identity: { type: "movie", id: "tt9" }, updatedAt: at(3) })],
  };
  assert.equal(resumePage(sources, {}).items[0]!.kind, "resume-catalogue");
  assert.deepEqual(resumePage(sources, { filter: "library" }).items.map((item) => item.key), ["movie:tt9"]);
  assert.equal(resumePage(sources, { filter: "library" }).total, 1);
  assert.deepEqual(resumePage(sources, { filter: "catalog" }).items.map((item) => item.key), ["movie:tt9"]);
  assert.equal(resumePage(sources, { filter: "catalog" }).total, 1);
});

test("cards are ordered newest first, cut to the row limit, and report hasMore", () => {
  const catalogue = Array.from({ length: HOME_ROW_LIMIT + 5 }, (_, index) =>
    ({ key: `movie:tt${index}`, updatedAt: at(index + 1), title: `T${index}`, type: "movie", id: `tt${index}`, name: `T${index}` }));
  const { items, hasMore } = mergeResume({ files: [], catalogue });
  assert.equal(items.length, HOME_ROW_LIMIT);
  assert.equal(hasMore, true);
  assert.equal(items[0]!.key, `movie:tt${HOME_ROW_LIMIT + 4}`);
  assert.equal(items.at(-1)!.key, `movie:tt5`);
});

test("exactly the limit is not reported as more", () => {
  const items = Array.from({ length: HOME_ROW_LIMIT }, (_, index) => index);
  assert.deepEqual(boundCards(items), { items, hasMore: false });
});

test("the winner of a merged show does not depend on the input order", () => {
  const sources = {
    files: [file({ key: "file:a", identity: { type: "series", id: "tt1" }, updatedAt: at(2) })],
    catalogue: [catalogue({ key: "series:tt1:1:2", identity: { type: "series", id: "tt1" }, updatedAt: at(3) })],
  };
  const forward = mergeResume(sources);
  const reversed = mergeResume({ files: [...sources.files].reverse(), catalogue: [...sources.catalogue].reverse() });
  assert.deepEqual(forward, reversed);
});

test("parseResumeFilter keeps the two card kinds and folds anything else into all", () => {
  assert.equal(parseResumeFilter("movies"), "movies");
  assert.equal(parseResumeFilter("series"), "series");
  assert.equal(parseResumeFilter("library"), "library");
  assert.equal(parseResumeFilter("catalog"), "catalog");
  assert.equal(parseResumeFilter("remote"), "remote");
  assert.equal(parseResumeFilter("all"), "all");
  assert.equal(parseResumeFilter(undefined), "all");
  assert.equal(parseResumeFilter("nope"), "all");
});

test("the two title filters read every kind of card", () => {
  const sources = {
    files: [
      file({ key: "file:film", identity: { type: "movie", id: "tt1" }, updatedAt: at(1) }),
      file({ key: "file:episode", identity: { type: "series", id: "tt5" }, season: 1, episode: 2, updatedAt: at(2) }),
      // An unbound file carries no title: its numbering is all it says about itself.
      file({ key: "file:numbered", season: 3, episode: 4, updatedAt: at(3) }),
      file({ key: "file:loose", updatedAt: at(4) }),
    ],
    catalogue: [
      catalogue({ key: "movie:tt9", type: "movie", id: "tt9", updatedAt: at(5) }),
      catalogue({ key: "series:tt6:1:1", type: "series", id: "tt6", name: "Show", updatedAt: at(6) }),
    ],
    remote: [
      { kind: "remote" as const, key: "remote:a", title: "Remote film", libraryId: "rlib_a", itemId: "1", provider: "jellyfin" as const, libraryName: "Server", itemType: "movie" as const, updatedAt: at(7) },
      { kind: "remote" as const, key: "remote:b", title: "Remote episode", libraryId: "rlib_a", itemId: "2", provider: "jellyfin" as const, libraryName: "Server", itemType: "episode" as const, season: 1, episode: 1, updatedAt: at(8) },
    ],
  };
  const keys = (filter: "movies" | "series") => resumePage(sources, { filter }).items.map((item) => item.key).sort();

  assert.deepEqual(keys("movies"), ["file:film", "file:loose", "movie:tt9", "remote:a"]);
  assert.deepEqual(keys("series"), ["file:episode", "file:numbered", "remote:b", "series:tt6:1:1"]);
});

test("the first page of resumePage is exactly Home's row", () => {
  const sources = {
    files: [file({ key: "file:a", identity: { type: "series", id: "tt1" }, updatedAt: at(1) })],
    catalogue: [
      catalogue({ key: "movie:tt2", type: "movie", id: "tt2", updatedAt: at(3) }),
      catalogue({ key: "series:tt1:1:2", identity: { type: "series", id: "tt1" }, updatedAt: at(2) }),
    ],
  };
  const row = mergeResume(sources);
  const page = resumePage(sources, { limit: HOME_ROW_LIMIT });
  assert.deepEqual(page.items.map((item) => item.key), row.items.map((item) => item.key));
  assert.equal(page.hasMore, row.hasMore);
});

test("a folded show that kept a local copy answers both filters, whichever card won", () => {
  const sources = {
    files: [file({ key: "file:a", identity: { type: "series", id: "tt1" }, updatedAt: at(1) })],
    // The newer marker wins the card, but the show still has a local copy behind it.
    catalogue: [catalogue({ key: "series:tt1:1:2", identity: { type: "series", id: "tt1" }, updatedAt: at(3) })],
  };
  assert.equal(resumePage(sources, {}).items[0]!.kind, "resume-catalogue");
  assert.deepEqual(resumePage(sources, { filter: "library" }).items.map((item) => item.key), ["series:tt1:1:2"]);
  assert.deepEqual(resumePage(sources, { filter: "catalog" }).items.map((item) => item.key), ["series:tt1:1:2"]);
});

test("a card with only one source answers only its own filter", () => {
  const local = { files: [file({ key: "file:a" })], catalogue: [] };
  const remote = { files: [], catalogue: [catalogue({ key: "movie:tt1", type: "movie", id: "tt1" })] };
  assert.deepEqual(resumePage(local, { filter: "library" }).items.map((item) => item.key), ["file:a"]);
  assert.deepEqual(resumePage(local, { filter: "catalog" }).items, []);
  assert.deepEqual(resumePage(remote, { filter: "library" }).items, []);
  assert.deepEqual(resumePage(remote, { filter: "catalog" }).items.map((item) => item.key), ["movie:tt1"]);
});

test("a media-server card of a named title merges with the same title's local rows", () => {
  const identity = { type: "movie" as const, id: "tt1" };
  const newer = { files: [], catalogue: [catalogue({ key: "movie:tt1", type: "movie", id: "tt1", identity, updatedAt: at(3) })], remote: [remoteCard({ key: "remote:a", identity, updatedAt: at(1) })] };
  const merged = mergeResume(newer);
  assert.equal(merged.items.length, 1, "one card for the title");
  assert.equal(merged.items[0]!.kind, "resume-catalogue", "the newest row speaks for it");

  const remoteWins = { ...newer, remote: [remoteCard({ key: "remote:a", identity, updatedAt: at(9) })] };
  const card = mergeResume(remoteWins).items[0]!;
  assert.equal(card.kind, "remote");
  assert.deepEqual(card.kind === "remote" ? card.forgetKeys : undefined, ["movie:tt1"], "the media-server card carries the local keys it stands for");
});

test("a merged card written without artwork borrows the title's pictures from another copy", () => {
  const identity = { type: "movie" as const, id: "tt1" };
  // A media-server version played under the title's key wrote no poster; the item's own card has one.
  const sources = {
    files: [],
    catalogue: [catalogue({ key: "movie:tt1", type: "movie", id: "tt1", identity, updatedAt: at(5) })],
    remote: [remoteCard({ key: "remote:a", identity, poster: "/remote/poster", wide: "/remote/wide", updatedAt: at(1) })],
  };
  const card = mergeResume(sources).items[0]!;
  assert.equal(card.kind, "resume-catalogue");
  assert.equal(card.poster, "/remote/poster");
  assert.equal(card.wide, "/remote/wide");
});

test("a media-server card of a show merges by the show's own id", () => {
  const identity = { type: "series" as const, id: "tt5" };
  const sources = {
    files: [file({ key: "file:a", identity, season: 1, episode: 2, updatedAt: at(1) })],
    catalogue: [catalogue({ key: "series:tt5:1:2", identity, season: 1, episode: 2, updatedAt: at(2) })],
    remote: [remoteCard({ key: "remote:a", identity, itemType: "episode", season: 1, episode: 2, updatedAt: at(4) })],
  };
  const card = mergeResume(sources).items[0]!;
  assert.equal(card.kind, "remote", "the newest episode is the media server's");
  assert.deepEqual(card.kind === "remote" ? card.forgetKeys : undefined, ["file:a", "series:tt5:1:2"], "and it forgets the rows behind it");
});

test("within one title a tie goes to the library file, then the catalogue, then the media server", () => {
  const identity = { type: "movie" as const, id: "tt1" };
  const remote = remoteCard({ key: "remote:a", identity, updatedAt: at(2) });
  const catalogued = catalogue({ key: "movie:tt1", type: "movie", id: "tt1", identity, updatedAt: at(2) });
  const local = file({ key: "file:a", identity, updatedAt: at(2) });
  const kind = (sources: Parameters<typeof mergeResume>[0]) => mergeResume(sources).items[0]!.kind;

  assert.equal(kind({ files: [local], catalogue: [catalogued], remote: [remote] }), "resume-file");
  assert.equal(kind({ files: [], catalogue: [catalogued], remote: [remote] }), "resume-catalogue");
  assert.equal(kind({ files: [], catalogue: [], remote: [remote] }), "remote");
});

test("a media-server card nothing can name stays its own card and forgets nothing else", () => {
  const sources = {
    files: [],
    catalogue: [catalogue({ key: "movie:tt1", type: "movie", id: "tt1", updatedAt: at(1) })],
    remote: [remoteCard({ key: "remote:a", updatedAt: at(9) })],
  };
  const cards = mergeResume(sources).items;
  assert.deepEqual(cards.map((card) => card.kind).sort(), ["remote", "resume-catalogue"]);
  const card = cards.find((item) => item.kind === "remote")!;
  assert.equal(card.kind === "remote" ? card.forgetKeys : undefined, undefined);
});

test("a merged group answers each filter by the members it holds", () => {
  const identity = { type: "movie" as const, id: "tt1" };
  const sources = {
    files: [file({ key: "file:a", identity, updatedAt: at(1) })],
    catalogue: [],
    remote: [remoteCard({ key: "remote:a", identity, updatedAt: at(9) })],
  };
  const keys = (filter: ResumeFilter) => resumePage(sources, { filter }).items.map((item) => item.key);

  assert.equal(resumePage(sources, {}).items[0]!.kind, "remote", "the newer media-server card is the card");
  assert.deepEqual(keys("library"), ["remote:a"], "the group still answers the library filter");
  assert.deepEqual(keys("remote"), ["remote:a"]);
  assert.deepEqual(keys("movies"), ["remote:a"]);
});

test("paging walks one stable, de-duplicated order past the Home bound", () => {
  const catalogue = Array.from({ length: HOME_ROW_LIMIT + 10 }, (_, index) =>
    ({ key: `movie:tt${index}`, updatedAt: at(index + 1), title: `T${index}`, type: "movie", id: `tt${index}`, name: `T${index}` }));
  const sources = { files: [], catalogue };
  const first = resumePage(sources, { skip: 0, limit: HOME_ROW_LIMIT });
  const second = resumePage(sources, { skip: HOME_ROW_LIMIT, limit: HOME_ROW_LIMIT });
  const whole = resumePage(sources, { skip: 0, limit: 200 });
  assert.equal(first.total, HOME_ROW_LIMIT + 10);
  assert.equal(first.hasMore, true);
  assert.equal(second.hasMore, false);
  assert.equal(first.items.length, HOME_ROW_LIMIT);
  assert.equal(second.items.length, 10);
  const seen = new Set([...first.items, ...second.items].map((item) => item.key));
  assert.equal(seen.size, HOME_ROW_LIMIT + 10, "no page repeats a card");
  assert.deepEqual([...first.items, ...second.items].map((item) => item.key), whole.items.map((item) => item.key));
});

test("a catalogue row id names its addon, type and catalogue back, even with colons inside", () => {
  assert.deepEqual(parseHomeCatalogRowId(homeCatalogRowId("key:1", "movie", "top/a b")), { addonKey: "key:1", type: "movie", id: "top/a b" });
  assert.equal(parseHomeCatalogRowId("resume"), undefined);
  assert.equal(parseHomeCatalogRowId("catalog:%E0:movie:top"), undefined);
});

test("homeRowOrder lists the built-ins in display order for an administrator", () => {
  assert.deepEqual(homeRowOrder(true, []), [
    { id: "resume" }, { id: "favorites" }, { id: "tonight" }, { id: "because" },
    { id: "episodes" }, { id: "completed" }, { id: "recent" }, { id: "confirm" },
  ]);
  assert.deepEqual(homeRowOrder(true, []).map((entry) => entry.id), [...HOME_ROWS]);
});

test("homeRowOrder leaves confirm out for an ordinary account", () => {
  const ids = homeRowOrder(false, []).map((entry) => entry.id);
  assert.deepEqual(ids, ["resume", "favorites", "tonight", "because", "episodes", "completed", "recent"]);
  assert.equal(ids.includes("confirm"), false);
});

test("homeRowOrder copies catalogue entries between because and episodes, titles included", () => {
  const shelves = [
    { id: homeCatalogRowId("cinemeta", "movie", "top"), title: "Cinemeta · Top" },
    { id: homeCatalogRowId("cinemeta", "series", "top"), title: "Cinemeta · Top series" },
  ];
  const order = homeRowOrder(true, shelves);
  assert.deepEqual(order.map((entry) => entry.id), [
    "resume", "favorites", "tonight", "because",
    ...shelves.map((entry) => entry.id),
    "episodes", "completed", "recent", "confirm",
  ]);
  assert.deepEqual(order.slice(4, 6), shelves);
  assert.equal("title" in order[0]!, false, "a built-in entry carries no title");
});

test("an episode card names its show and the episode, whatever wrote its title", () => {
  assert.deepEqual(splitEpisodeTitle("Prasátko Peppa - S01E04 - Polly Parrot"), { series: "Prasátko Peppa", episodeName: "Polly Parrot" });
  assert.deepEqual(splitEpisodeTitle("South Park · 01×05"), { series: "South Park" });
  assert.deepEqual(splitEpisodeTitle("Show.Name.S02E10.The.End"), { series: "Show Name", episodeName: "The End" });
  assert.deepEqual(splitEpisodeTitle("Mr. Robot - S01E01 - eps1.0_hellofriend.mov"), { series: "Mr. Robot", episodeName: "eps1.0_hellofriend.mov" });
  assert.deepEqual(splitEpisodeTitle("Heat"), {});

  const file = withEpisodeNaming({ kind: "resume-file", key: "f", title: "Prasátko Peppa - S01E04 - Polly Parrot", path: "lib/a.mkv", progress: { position: 1, duration: 4 }, season: 1, episode: 4, updatedAt: "", forgetKeys: [] });
  assert.equal(file.series, "Prasátko Peppa");
  assert.equal(file.episodeName, "Polly Parrot");
  const catalogue = withEpisodeNaming({ kind: "resume-catalogue", key: "c", title: "South Park · 01×05", type: "series", id: "tt1", name: "South Park", season: 1, episode: 5, updatedAt: "", forgetKeys: [] });
  assert.equal(catalogue.series, "South Park");
  assert.equal(catalogue.episodeName, undefined);
  const remote = withEpisodeNaming({ kind: "remote", key: "r", title: "Pilot", provider: "jellyfin", libraryId: "l", libraryName: "L", itemId: "i", itemType: "episode", season: 1, episode: 1, seriesName: "Lost", updatedAt: "" });
  assert.deepEqual([remote.series, remote.episodeName], ["Lost", "Pilot"]);
  // A film, or an episode file whose name carries no numbering, keeps its title as written.
  const film = withEpisodeNaming({ kind: "resume-catalogue", key: "m", title: "Heat", type: "movie", id: "tt2", name: "Heat", updatedAt: "", forgetKeys: [] });
  assert.equal(film.series, undefined);
  const loose = withEpisodeNaming({ kind: "resume-file", key: "g", title: "Pilot", path: "lib/b.mkv", progress: { position: 1, duration: 4 }, season: 1, episode: 1, updatedAt: "", forgetKeys: [] });
  assert.equal(loose.series, undefined);
});

test("a catalogue card names the source and media-server version that wrote it", () => {
  const remote = { libraryId: "rlib_a", itemId: "i1", mediaSourceId: "ms2" };
  const { items } = mergeResume({
    files: [],
    catalogue: [catalogue({ key: "movie:tt9", type: "movie", id: "tt9", stableKey: "m:abc", remote, progress: { position: 50, duration: 100 } })],
  });
  const card = items[0]!;
  assert.equal(card.kind, "resume-catalogue");
  if (card.kind !== "resume-catalogue") return;
  assert.equal(card.stableKey, "m:abc");
  assert.deepEqual(card.remote, remote);
});
