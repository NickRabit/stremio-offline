import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { TitleKind, TitleUnit } from "./library-match.js";
import {
  judgeFacts, judgeNames, NfoReader, nfoSignature, parseNfo, resolveNfoIds, videoHints, withNfoFiles,
  type NfoCatalogue, type NfoSearch,
} from "./library-nfo.js";
import type { MetaItem } from "./types.js";

const parse = (text: string, kind: TitleKind = "movie") => parseNfo(Buffer.from(text), kind);
const film = (key: string, ...sampleFiles: string[]): TitleUnit => ({ key, kind: "movie", relative: key, sampleFiles });
const show = (key: string, ...sampleFiles: string[]): TitleUnit => ({ key, kind: "series", relative: key, sampleFiles });

// ---- What a file says

const JELLYFIN = `<?xml version="1.0" encoding="utf-8" standalone="yes"?>
<movie>
  <plot><![CDATA[A long story about tt9999999.]]></plot>
  <lockdata>false</lockdata>
  <title>Zkušební film</title>
  <originaltitle>The Test Film</originaltitle>
  <actor><name>Somebody</name><type>Actor</type><tmdbid>111</tmdbid><imdbid>nm0000001</imdbid></actor>
  <actor><name>Another</name><uniqueid type="imdb">tt7777777</uniqueid></actor>
  <year>2010</year>
  <imdbid>tt1375666</imdbid>
  <tmdbid>27205</tmdbid>
  <set tmdbcolid="86311"><name>A collection</name><tmdbid>86311</tmdbid></set>
  <art><poster>/media/poster.jpg</poster></art>
</movie>`;

test("the ids of a film are its own, not those of its actors or its collection", () => {
  assert.deepEqual(parse(JELLYFIN), {
    ids: { imdb: "tt1375666", tmdb: "27205" }, titles: ["Zkušební film", "The Test Film"], year: 2010,
  });
});

test("the way Kodi writes ids is read, together with the link it allows after the root", () => {
  const kodi = `<?xml version="1.0" encoding="UTF-8" standalone="yes" ?>
<movie>
  <title>Film</title><premiered>2010-07-16</premiered>
  <uniqueid type="tmdb" default="true">27205</uniqueid>
  <uniqueid type="IMDB">tt1375666</uniqueid>
  <uniqueid type="trakt">16662</uniqueid>
</movie>
https://www.themoviedb.org/movie/27205 & more`;
  assert.deepEqual(parse(kodi), { ids: { imdb: "tt1375666", tmdb: "27205" }, titles: ["Film"], year: 2010 });
});

test("an old id element counts only when it is an IMDb id", () => {
  assert.deepEqual(parse("<movie><id>tt0133093</id></movie>")?.ids, { imdb: "tt0133093" });
  assert.equal(parse("<movie><id>603</id></movie>"), undefined);
});

test("a bare series id is the TVDB one only when the episode guide says the same", () => {
  const guided = (guide: string) => parse(`<tvshow><title>Show</title><id>81189</id><episodeguide>${guide}</episodeguide></tvshow>`, "series")?.ids;
  assert.deepEqual(guided("<url cache=\"81189-en.xml\">http://www.thetvdb.com/api/KEY/series/81189/all/en.zip</url>"), { tvdb: "81189" });
  assert.deepEqual(guided("{\"tvdb\":\"81189\",\"tmdb\":\"1396\"}"), { tvdb: "81189" });
  assert.deepEqual(guided("<url>http://www.thetvdb.com/api/KEY/series/811890/all/en.zip</url>"), {});
  assert.deepEqual(guided("{\"tmdb\":\"81189\"}"), {});
  assert.deepEqual(guided(""), {});
});

test("an id of the wrong shape, or two of one provider, is no id", () => {
  assert.deepEqual(parse("<movie><title>Film</title><imdbid>1375666</imdbid><tmdbid>0</tmdbid><tvdbid>12a</tvdbid></movie>")?.ids, {});
  assert.deepEqual(parse("<movie><imdbid>tt1375666</imdbid><uniqueid type=\"imdb\">tt0133093</uniqueid><tmdbid>603</tmdbid></movie>")?.ids, { tmdb: "603" });
  assert.deepEqual(parse("<movie><imdbid>tt1375666</imdbid><uniqueid type=\"imdb\">tt1375666</uniqueid></movie>")?.ids, { imdb: "tt1375666" });
});

test("a file about something else is not evidence", () => {
  assert.equal(parse("<episodedetails><title>Pilot</title><imdbid>tt0959621</imdbid></episodedetails>", "series"), undefined);
  assert.equal(parse("<movie><imdbid>tt0133093</imdbid></movie>", "series"), undefined);
  assert.equal(parse("<tvshow><imdbid>tt0903747</imdbid></tvshow>"), undefined);
  assert.equal(parse("Some release notes\nhttps://www.imdb.com/title/tt0133093/"), undefined);
  assert.equal(parse(""), undefined);
  assert.equal(parse("<movie></movie>"), undefined);
});

test("a file cut short is ignored as a whole", () => {
  assert.equal(parse(JELLYFIN.slice(0, JELLYFIN.indexOf("<set"))), undefined);
  assert.equal(parse("<movie><imdbid>tt0133093</imdbid><title>A & B</title></movie>"), undefined);
});

test("no declared entity is expanded and nothing external is asked for", () => {
  const external = `<!DOCTYPE movie [<!ENTITY secret SYSTEM "file:///etc/passwd"><!ENTITY a "aaaa"><!ENTITY b "&a;&a;&a;">]>`;
  assert.equal(parse(`${external}<movie><title>&secret;</title><imdbid>tt0133093</imdbid></movie>`), undefined);
  assert.equal(parse(`${external}<movie><title>&b;</title><imdbid>tt0133093</imdbid></movie>`), undefined);
  assert.deepEqual(parse(`${external}<movie><title>A &amp; B</title><imdbid>tt0133093</imdbid></movie>`),
    { ids: { imdb: "tt0133093" }, titles: ["A & B"] });
});

test("a file built to exhaust the parser is given up on", () => {
  assert.equal(parse(`<movie><imdbid>tt0133093</imdbid>${"<a>".repeat(200)}${"</a>".repeat(200)}</movie>`), undefined);
  assert.equal(parse(`<movie><imdbid>tt0133093</imdbid>${"<a/>".repeat(100_001)}</movie>`), undefined);
});

test("every encoding these programs leave behind is read", () => {
  const body = "<movie><title>Žluťoučký kůň</title></movie>";
  assert.deepEqual(parseNfo(Buffer.from(`\uFEFF${body}`), "movie")?.titles, ["Žluťoučký kůň"]);
  assert.deepEqual(parseNfo(Buffer.from(`\uFEFF${body}`, "utf16le"), "movie")?.titles, ["Žluťoučký kůň"]);
  const windows1250 = Buffer.concat([
    Buffer.from("<?xml version=\"1.0\" encoding=\"windows-1250\"?><movie><title>"),
    Buffer.from([0x8e, 0x6c, 0x75, 0x9d, 0x6f, 0x75, 0xe8, 0x6b, 0xfd]),
    Buffer.from("</title></movie>"),
  ]);
  assert.deepEqual(parseNfo(windows1250, "movie")?.titles, ["Žluťoučký"]);
  const undeclared = Buffer.concat([Buffer.from("<movie><title>Am"), Buffer.from([0xe9]), Buffer.from("lie</title></movie>")]);
  assert.deepEqual(parseNfo(undeclared, "movie")?.titles, ["Amélie"]);
});

// ---- Which file belongs to which title

const filesOf = (unit: TitleUnit, ...paths: string[]) => withNfoFiles([unit], paths)[0]!.nfoFiles;

test("a film in a shared folder has only the file named after its video", () => {
  const unit = film("lib/Films/One.mkv", "lib/Films/One.mkv");
  assert.deepEqual(filesOf(unit, "lib/Films/movie.nfo", "lib/Films/Two.nfo", "lib/Films/ONE.NFO"), ["lib/Films/ONE.NFO"]);
  assert.equal(filesOf(unit, "lib/Films/movie.nfo"), undefined, "movie.nfo cannot say which film it means");
});

test("a film in its own folder has the files of its videos and then movie.nfo", () => {
  const unit = film("lib/Film (2010)", "lib/Film (2010)/Film.1080p.mkv", "lib/Film (2010)/Film.2160p.mkv", "lib/Film (2010)/Film-trailer.mkv");
  assert.deepEqual(
    filesOf(unit, "lib/Film (2010)/Movie.nfo", "lib/Film (2010)/Film-trailer.nfo", "lib/Film (2010)/Film.2160p.nfo", "lib/Film (2010)/other.nfo"),
    ["lib/Film (2010)/Film.2160p.nfo", "lib/Film (2010)/Movie.nfo"],
  );
});

test("a film kept as versions keyed by a video reads the file of each version", () => {
  const unit = film("lib/Film.1080p.mkv", "lib/Film.1080p.mkv", "lib/Film.2160p.mkv");
  assert.deepEqual(filesOf(unit, "lib/Film.2160p.nfo", "lib/movie.nfo"), ["lib/Film.2160p.nfo"]);
});

test("a show has the tvshow.nfo of its own folder and no other", () => {
  const unit = show("lib/Show", "lib/Show/Season 01/Show S01E01.mkv");
  assert.deepEqual(filesOf(unit, "lib/Show/tvshow.nfo", "lib/Show/Season 01/season.nfo", "lib/Show/Season 01/Show S01E01.nfo"), ["lib/Show/tvshow.nfo"]);
  assert.equal(filesOf(unit, "lib/Show/Season 01/tvshow.nfo", "lib/tvshow.nfo"), undefined);
  assert.equal(filesOf(show("lib/Show.S01E01.mkv", "lib/Show.S01E01.mkv"), "lib/tvshow.nfo", "lib/Show.S01E01.nfo"), undefined);
});

test("a title without a file is the unit it was", () => {
  const unit = film("lib/Film", "lib/Film/a.mkv");
  assert.equal(withNfoFiles([unit], ["lib/Other/movie.nfo"])[0], unit);
});

test("the signature follows the names of the files, not where the folder is", () => {
  const at = (folder: string, ...names: string[]) => nfoSignature({ ...film(folder, `${folder}/a.mkv`), nfoFiles: names.map((name) => `${folder}/${name}`) });
  assert.equal(at("lib/Film", "a.nfo", "movie.nfo"), at("lib/Renamed", "movie.nfo", "a.nfo"));
  assert.notEqual(at("lib/Film", "a.nfo"), at("lib/Film", "a.nfo", "movie.nfo"));
  assert.equal(at("lib/Film"), undefined);
});

// ---- Reading it off a disk

const inFolder = async (run: (root: string, read: (unit: TitleUnit, excluded?: string[]) => ReturnType<NfoReader["read"]>) => Promise<void>) => {
  const base = await mkdtemp(path.join(tmpdir(), "stremio-nfo-"));
  const root = path.join(base, "library");
  await mkdir(root);
  try {
    await run(root, (unit, excluded = []) =>
      new NfoReader({ locate: (key) => ({ absolute: path.join(root, key), root, excluded }) }).read(unit));
  } finally { await rm(base, { recursive: true, force: true }); }
};
const withFiles = (...nfoFiles: string[]): TitleUnit => ({ ...film("Film", "Film/a.mkv"), nfoFiles });
const NFO = "<movie><imdbid>tt0133093</imdbid></movie>";

test("a file inside the library is read, a missing one is simply not there", async () => {
  await inFolder(async (root, read) => {
    await writeFile(path.join(root, "a.nfo"), NFO);
    assert.deepEqual(await read(withFiles("a.nfo")), { status: "read", file: "a.nfo", facts: { ids: { imdb: "tt0133093" }, titles: [] } });
    assert.deepEqual(await read(withFiles("gone.nfo")), { status: "unusable", file: "gone.nfo" });
    assert.deepEqual(await read(withFiles("gone.nfo", "a.nfo")), { status: "read", file: "a.nfo", facts: { ids: { imdb: "tt0133093" }, titles: [] } });
  });
});

test("two files about two titles are a contradiction, two about one are read together", async () => {
  await inFolder(async (root, read) => {
    await writeFile(path.join(root, "a.nfo"), NFO);
    await writeFile(path.join(root, "b.nfo"), "<movie><imdbid>tt0234215</imdbid></movie>");
    await writeFile(path.join(root, "c.nfo"), "<movie><imdbid>tt0133093</imdbid><tmdbid>603</tmdbid><year>1999</year></movie>");
    await writeFile(path.join(root, "d.nfo"), "<movie><title>One</title><imdbid>tt0133093</imdbid></movie>");
    await writeFile(path.join(root, "e.nfo"), "<movie><title>Quite another</title><tmdbid>604</tmdbid></movie>");
    assert.equal((await read(withFiles("a.nfo", "b.nfo"))).status, "contradiction");
    assert.equal((await read(withFiles("d.nfo", "e.nfo"))).status, "contradiction");
    assert.deepEqual(await read(withFiles("a.nfo", "c.nfo")),
      { status: "read", file: "a.nfo", facts: { ids: { imdb: "tt0133093", tmdb: "603" }, titles: [], year: 1999 } });
  });
});

test("a link that leaves the library, or enters another one inside it, is not followed", async () => {
  await inFolder(async (root, read) => {
    await writeFile(path.join(root, "..", "outside.nfo"), NFO);
    await symlink(path.join(root, "..", "outside.nfo"), path.join(root, "out.nfo"));
    await mkdir(path.join(root, "nested"));
    await writeFile(path.join(root, "nested", "in.nfo"), NFO);
    await symlink(path.join(root, "nested", "in.nfo"), path.join(root, "into.nfo"));
    assert.equal((await read(withFiles("out.nfo"))).status, "unusable");
    assert.equal((await read(withFiles("into.nfo"), [path.join(root, "nested")])).status, "unusable");
    assert.equal((await read(withFiles("into.nfo"))).status, "read", "a link inside the library is fine");
  });
});

test("anything but a regular file of a sensible size is left alone", async () => {
  await inFolder(async (root, read) => {
    await mkdir(path.join(root, "movie.nfo"));
    assert.equal((await read(withFiles("movie.nfo"))).status, "unusable");
    await writeFile(path.join(root, "big.nfo"), `${NFO}${" ".repeat(2 * 1024 * 1024)}`);
    assert.equal((await read(withFiles("big.nfo"))).status, "unusable");
    if (process.platform === "win32") return;
    execFileSync("mkfifo", [path.join(root, "pipe.nfo")]);
    assert.equal((await read(withFiles("pipe.nfo"))).status, "unusable", "a pipe nobody writes to does not hold the read");
  });
});

test("a disk that does not answer holds up one title and is not asked by the next", async () => {
  let release: (value: Buffer) => void = () => undefined;
  let opened = 0;
  const reader = new NfoReader({
    locate: (key) => ({ absolute: key, root: "/", excluded: [] }),
    timeoutMs: 20,
    readFile: () => { opened += 1; return new Promise((resolve) => { release = resolve; }); },
  });
  assert.equal((await reader.read(withFiles("a.nfo", "b.nfo"))).status, "unread");
  assert.equal((await reader.read(withFiles("c.nfo"))).status, "unread");
  assert.equal(opened, 1, "no second thread is spent on a dead mount");
  release(Buffer.from(NFO));
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(opened, 1, "the late title does not go on to its next file");
  const again = reader.read(withFiles("c.nfo"));
  await new Promise((resolve) => setTimeout(resolve, 0));
  release(Buffer.from(NFO));
  assert.equal((await again).status, "read", "a disk that came back is asked again");
});

test("a disk error is not a missing file", async () => {
  const failing = (code: string) => new NfoReader({
    locate: (key) => ({ absolute: key, root: "/", excluded: [] }),
    readFile: async () => { throw Object.assign(new Error(code), { code }); },
  }).read(withFiles("a.nfo"));
  assert.equal((await failing("EIO")).status, "unread");
  assert.equal((await failing("ESTALE")).status, "unread");
  assert.equal((await failing("EACCES")).status, "unusable");
});

// ---- From an id to a record

const RECORDS: Record<string, MetaItem> = {
  tt1375666: { id: "tt1375666", type: "movie", name: "Inception", releaseInfo: "2010" },
  "tmdb:900": { id: "tmdb:900", type: "movie", name: "Festival film", releaseInfo: "2015" },
};
const catalogue = (over: Partial<NfoCatalogue> & { down?: string[] } = {}): NfoCatalogue => ({
  metadata: async (_kind, id, outcome) => { if (over.down?.includes(id)) outcome.failed = true; return over.down?.includes(id) ? null : RECORDS[id] ?? null; },
  tmdb: {
    imdbOf: async (_kind, id) => (id === 27205 ? { status: "found", imdb: "tt1375666" } : id === 900 ? { status: "none" } : { status: "failed" }),
    tmdbOf: async (_kind, imdb) => (imdb === "tt1375666" ? 27205 : null),
    fromTvdb: async (_kind, id) => (id === "5" ? { status: "found", tmdbId: 27205 } : id === "6" ? { status: "failed" } : { status: "none" }),
  },
  prefixed: () => undefined,
  ...over,
});

test("each kind of id leads to the title, as the IMDb record when there is one", async () => {
  for (const ids of [{ imdb: "tt1375666" }, { tmdb: "27205" }, { tvdb: "5" }]) {
    const answer = await resolveNfoIds("movie", ids, catalogue());
    assert.equal(answer.status, "found");
    assert.equal(answer.status === "found" && answer.item.id, "tt1375666", JSON.stringify(ids));
    assert.equal(answer.status === "found" && answer.item.tmdbId, "tmdb:27205");
  }
  const own = await resolveNfoIds("movie", { tmdb: "900" }, catalogue());
  assert.equal(own.status === "found" && own.item.id, "tmdb:900");
});

test("an id nobody knows gives way to the next, a provider that failed does not", async () => {
  const next = await resolveNfoIds("movie", { imdb: "tt0000001", tmdb: "27205" }, catalogue());
  assert.equal(next.status === "found" && next.by, "tmdb");
  assert.deepEqual(await resolveNfoIds("movie", { imdb: "tt0000001", tmdb: "27205" }, catalogue({ down: ["tt0000001"] })), { status: "failed", by: "imdb" });
  assert.deepEqual(await resolveNfoIds("movie", { tvdb: "6" }, catalogue()), { status: "failed", by: "tvdb" });
  assert.deepEqual(await resolveNfoIds("movie", { tvdb: "7" }, catalogue()), { status: "absent" });
});

test("a title deleted at TMDB is absent although its id lookup fails", async () => {
  assert.deepEqual(await resolveNfoIds("movie", { tmdb: "404404" }, catalogue()), { status: "absent" });
  assert.deepEqual(await resolveNfoIds("movie", { tmdb: "404404" }, catalogue({ down: ["tmdb:404404"] })), { status: "failed", by: "tmdb" });
});

test("without a TMDB key its ids are asked of an addon that declares them", async () => {
  const bare = catalogue({ tmdb: undefined, prefixed: (provider, id) => (provider === "tmdb" ? `tmdb:${id}` : undefined) });
  assert.equal((await resolveNfoIds("movie", { tmdb: "900" }, bare)).status, "found");
  assert.equal((await resolveNfoIds("movie", { tvdb: "5" }, bare)).status, "absent");
});

test("a record of the other kind is not this title", async () => {
  assert.deepEqual(await resolveNfoIds("series", { imdb: "tt1375666" }, catalogue()), { status: "absent" });
});

// ---- Whether to believe it

const record = (over: Partial<MetaItem> = {}): MetaItem => ({ id: "tt1375666", tmdbId: "tmdb:27205", type: "movie", name: "Počátek", originalTitle: "Inception", releaseInfo: "2010", ...over });
const knows = (...items: MetaItem[]): NfoSearch => async () => ({ found: items.map((item) => ({ item, provider: "tmdb" as const })), failed: false });
const silent: NfoSearch = async () => ({ found: [], failed: false });
const broken: NfoSearch = async () => ({ found: [], failed: true });
const never: NfoSearch = async () => { throw new Error("no search was needed"); };

test("everything a file states has to fit the record of its id", async () => {
  const judge = (facts: Partial<Parameters<typeof judgeFacts>[0]>, item = record(), search: NfoSearch = never) =>
    judgeFacts({ ids: { imdb: "tt1375666" }, titles: [], ...facts }, item, "movie", search);
  assert.equal(await judge({}), "agrees", "an id alone stands on its own");
  assert.equal(await judge({ titles: ["Inception"], year: 2011 }), "agrees");
  assert.equal(await judge({ titles: ["Počátek"] }), "agrees");
  assert.equal(await judge({ year: 2014 }), "disagrees");
  assert.equal(await judge({ ids: { imdb: "tt1375666", tmdb: "603" } }), "disagrees");
  assert.equal(await judge({ titles: ["Shutter Island"], year: 2010 }, record(), knows({ id: "tmdb:11324", type: "movie", name: "Shutter Island" })), "disagrees");
  assert.equal(await judge({ titles: ["El origen"] }, record(), knows({ id: "tmdb:27205", type: "movie", name: "Inception" })), "agrees");
  assert.equal(await judge({ titles: ["El origen"] }, record(), broken), "unanswered");
  assert.equal(await judge({ titles: ["Inception 2"] }), "disagrees");
});

test("a name that says nothing never speaks against the file", async () => {
  const facts = { ids: { imdb: "tt1375666" }, titles: ["Inception"], year: 2010 };
  for (const unit of [film("lib/x7f3.mkv", "lib/x7f3.mkv"), film("lib/Film", "lib/Film/movie.mkv"), film("lib/Inception (2010)", "lib/Inception (2010)/video.mkv")]) {
    assert.equal(await judgeNames(unit, facts, record(), silent), "agrees", unit.key);
  }
});

test("a file copied from another film is told by the names beside it", async () => {
  const dune = record({ id: "tt0087182", tmdbId: "tmdb:841", name: "Dune", originalTitle: "Dune", releaseInfo: "1984" });
  const facts = { ids: { imdb: "tt0087182" }, titles: ["Dune"], year: 1984 };
  assert.equal(await judgeNames(film("lib/Dune (2021)", "lib/Dune (2021)/movie.mkv"), facts, dune, never), "disagrees", "the year");
  assert.equal(await judgeNames(film("lib/Dune", "lib/Dune/Dune.2021.mkv"), facts, dune, never), "disagrees", "the year of the video");
  assert.equal(await judgeNames(film("lib/Dune", "lib/Dune/Dune 2.mkv"), facts, dune, never), "disagrees", "the part");
  const island = { id: "tmdb:11324", type: "movie", name: "Shutter Island", releaseInfo: "2010" };
  assert.equal(await judgeNames(film("lib/Shutter Island (2010).mkv", "lib/Shutter Island (2010).mkv"),
    { ids: { imdb: "tt1375666" }, titles: ["Inception"], year: 2010 }, record(), knows(island)), "disagrees", "the title");
});

test("a part that only the record numbers is settled by the year", async () => {
  const second = record({ id: "tt0000022", tmdbId: "tmdb:22", name: "Boxer II", originalTitle: "Boxer II", releaseInfo: "1979" });
  const facts = { ids: { imdb: "tt0000022" }, titles: ["Boxer II"], year: 1979 };
  assert.equal(await judgeNames(film("lib/Boxer.mkv", "lib/Boxer.mkv"), facts, second, never), "disagrees");
  assert.equal(await judgeNames(film("lib/Boxer (1979).mkv", "lib/Boxer (1979).mkv"), facts, second, never), "agrees");
});

test("a folder that fits does not vouch for a video named after another film", async () => {
  const island = { id: "tmdb:11324", type: "movie", name: "Shutter Island", releaseInfo: "2010" };
  const unit = film("lib/Inception (2010)", "lib/Inception (2010)/Shutter Island (2010).mkv");
  const facts = { ids: { imdb: "tt1375666" }, titles: ["Inception"], year: 2010 };
  assert.equal(await judgeNames(unit, facts, record(), knows(island)), "disagrees");
  assert.equal(await judgeNames(unit, facts, record(), broken), "unanswered", "a search that failed is not an unknown name");
});

test("a video that fits settles a folder named after a shelf", async () => {
  const unit = film("lib/Science fiction", "lib/Science fiction/Inception (2010).mkv");
  assert.equal(await judgeNames(unit, { ids: { imdb: "tt1375666" }, titles: [] }, record(), never), "agrees");
});

test("a number that belongs to the title is not a year", async () => {
  const runner = record({ id: "tt1856101", tmdbId: "tmdb:335984", name: "Blade Runner 2049", originalTitle: "Blade Runner 2049", releaseInfo: "2017" });
  assert.equal(await judgeNames(film("lib/Blade Runner 2049.mkv", "lib/Blade Runner 2049.mkv"), { ids: { imdb: "tt1856101" }, titles: [] }, runner, silent), "agrees");
});

test("another id written in the name disagrees with the file", async () => {
  const unit = film("lib/Film {imdb-tt0133093}", "lib/Film {imdb-tt0133093}/a.mkv");
  assert.equal(await judgeNames(unit, { ids: { imdb: "tt1375666" }, titles: [] }, record(), silent), "disagrees");
});

test("a show is judged by what its episodes write before their number", async () => {
  const lost = record({ id: "tt0411008", tmdbId: "tmdb:4607", type: "series", name: "Lost", originalTitle: "Lost", releaseInfo: "2004" });
  const other = { id: "tmdb:1396", type: "series", name: "Breaking Bad", releaseInfo: "2008" };
  const facts = { ids: { imdb: "tt0411008" }, titles: ["Lost"] };
  assert.equal(await judgeNames(show("lib/Lost", "lib/Lost/Season 01/S01E01.mkv"), facts, lost, never), "agrees");
  assert.equal(await judgeNames(show("lib/Lost", "lib/Lost/Season 01/Breaking.Bad.S01E01.mkv"), facts, lost, knows(other)), "disagrees");
});

test("ids in the names of a film's own videos are found, and disagreement among them too", () => {
  assert.deepEqual(videoHints(film("lib/Film", "lib/Film/a {imdb-tt0133093}.mkv")), { hints: { imdb: "tt0133093" }, conflicting: false });
  assert.equal(videoHints(film("lib/Film", "lib/Film/a {imdb-tt0133093}.mkv", "lib/Film/b {imdb-tt0234215}.mkv")).conflicting, true);
  assert.deepEqual(videoHints(film("lib/Film", "lib/Film/a.mkv")), { conflicting: false });
});
