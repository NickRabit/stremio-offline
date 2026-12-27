import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { TitleKind, TitleUnit } from "./library-match.js";
import {
  besideNfo, judgeFacts, judgeNames, NfoReader, nfoSignature, parseNfo, resolveNfoIds, videoHints, withNfoFiles,
  type NfoCatalogue, type NfoIds, type NfoPair, type NfoSearch,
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
  assert.deepEqual(guided("{\"tvdb\":\"1396\",\"tmdb\":\"81189\"}"), {}, "the number is there, but as another provider's");
  assert.deepEqual(guided("<url post=\"yes\">https://api.thetvdb.com/login?{&quot;apikey&quot;:&quot;K&quot;,&quot;id&quot;:81189}|Content-Type=application/json</url>"), { tvdb: "81189" });
  assert.deepEqual(guided("<url>https://api.thetvdb.com/login?{&quot;apikey&quot;: &quot;K&quot;, &quot;id&quot;: 81189}|Content-Type=application/json</url>"), { tvdb: "81189" });
  assert.deepEqual(guided("{\"tvdb\":\"81189junk\"}"), {}, "a number that goes on is another word");
  assert.deepEqual(guided("<url>http://www.thetvdb.com/series/81189-days</url>"), {});
  assert.deepEqual(guided(""), {});
});

test("an id of the wrong shape, or two of one provider, is no id", () => {
  assert.deepEqual(parse("<movie><title>Film</title><imdbid>1375666</imdbid><tmdbid>0</tmdbid><tvdbid>12a</tvdbid></movie>")?.ids, {});
  assert.deepEqual(parse("<movie><imdbid>tt1375666</imdbid><uniqueid type=\"imdb\">tt0133093</uniqueid><tmdbid>603</tmdbid></movie>")?.ids, { tmdb: "603" });
  assert.deepEqual(parse("<movie><imdbid>tt1375666</imdbid><uniqueid type=\"imdb\">tt1375666</uniqueid></movie>")?.ids, { imdb: "tt1375666" });
});

test("a file that names title after title is given up on, and years that differ are kept", () => {
  const titles = Array.from({ length: 1_000 }, (_, index) => `<title>Name ${index}</title>`).join("");
  assert.equal(parse(`<movie>${titles}</movie>`), undefined);
  assert.deepEqual(parse("<movie><title>Film</title><title>Film</title></movie>")?.titles, ["Film"]);
  assert.deepEqual(parse("<movie><premiered>2009-12-30</premiered><year>2010</year></movie>"), { ids: {}, titles: [], year: 2010 });
  assert.deepEqual(parse("<movie><premiered>2007-01-01</premiered><year>2010</year></movie>"), { ids: {}, titles: [], year: 2010 }, "a film may premiere years before its release");
  assert.deepEqual(parse("<movie><year>2010</year><year>2011</year><year>2010</year></movie>"), { ids: {}, titles: [], year: 2010, otherYears: [2011] });
  assert.deepEqual(parse("<movie><year>2010</year><year>1995</year></movie>"), { ids: {}, titles: [], year: 2010, otherYears: [1995] });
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
  assert.equal(filesOf(film("lib/Films/movie.mkv", "lib/Films/movie.mkv"), "lib/Films/movie.nfo", "lib/Films/MOVIE.nfo"), undefined, "not even beside a movie.mkv");
  assert.deepEqual(filesOf(film("lib/Film/movie.mkv", "lib/Film/movie.mkv"), "lib/Film/movie.nfo"), undefined);
  assert.deepEqual(filesOf(film("lib/Film", "lib/Film/movie.mkv"), "lib/Film/movie.nfo"), ["lib/Film/movie.nfo"]);
});

test("names that differ only in case are all read, so that they can contradict each other", () => {
  assert.deepEqual(filesOf(film("lib/Video.mkv", "lib/Video.mkv"), "lib/VIDEO.nfo", "lib/Video.nfo")?.sort(), ["lib/VIDEO.nfo", "lib/Video.nfo"]);
});

test("a picture stays away from an NFO file also in a folder that is no title of its own", () => {
  const units = withNfoFiles([film("lib/Dune/Dune.mkv", "lib/Dune/Dune.mkv"), film("lib/Heat", "lib/Heat/a.mkv")], ["lib/Dune/Dune.nfo"]);
  assert.equal(besideNfo("lib/Dune", units), true);
  assert.equal(besideNfo("lib/Dune/Dune.mkv", units), true);
  assert.equal(besideNfo("lib/Heat", units), false);
  assert.equal(besideNfo("lib", units), false);
  const shared = withNfoFiles([film("lib/Heat", "lib/Heat/Heat.mkv"), film("lib/Heat/Dune.mkv", "lib/Heat/Dune.mkv")], ["lib/Heat/Dune.nfo"]);
  assert.equal(besideNfo("lib/Heat", shared), true, "the folder of one film holds the file of another");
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

test("a show with file after file is not read without end", () => {
  const spellings = Array.from({ length: 24 }, (_, index) => [..."tvshow"].map((letter, at) => (index >> at & 1 ? letter.toUpperCase() : letter)).join(""));
  assert.equal(filesOf(show("lib/Show", "lib/Show/S01E01.mkv"), ...spellings.map((name) => `lib/Show/${name}.nfo`))?.length, 20);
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
    await writeFile(path.join(root, "f.nfo"), "<movie><year>1950</year></movie>");
    assert.equal((await read(withFiles("c.nfo", "f.nfo"))).status, "contradiction", "a year alone is evidence too");
    await writeFile(path.join(root, "g.nfo"), "<movie><title>One 2</title><imdbid>tt0133093</imdbid><year>1950</year></movie>");
    assert.deepEqual(await read(withFiles("c.nfo", "d.nfo", "g.nfo")), { status: "read", file: "c.nfo",
      facts: { ids: { imdb: "tt0133093", tmdb: "603" }, titles: ["One", "One 2"], year: 1999, otherYears: [1950] } }, "nothing one of them says is lost");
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

test("two ids are checked against each other, whichever of them led to the title", async () => {
  const pair = async (ids: NfoIds, over: Parameters<typeof catalogue>[0] = {}) => {
    const answer = await resolveNfoIds("movie", ids, catalogue(over));
    return answer.status === "found" ? answer.pair : answer.status;
  };
  assert.equal(await pair({ imdb: "tt1375666" }), undefined);
  assert.equal(await pair({ imdb: "tt1375666", tmdb: "27205" }), "same");
  assert.equal(await pair({ imdb: "tt1375666", tmdb: "603" }), "other");
  assert.equal(await pair({ imdb: "tt0000001", tmdb: "27205" }), "other", "the IMDb id is unknown and the TMDB one is another title");
  assert.equal(await pair({ imdb: "tt1375666", tmdb: "603" }, { tmdb: undefined }), "unverified");
  const unpaired = { ...catalogue().tmdb!, tmdbOf: async () => null };
  assert.equal(await pair({ imdb: "tt1375666", tmdb: "27205" }, { tmdb: unpaired }), "same");
  assert.equal(await pair({ imdb: "tt1375666", tmdb: "603" }, { tmdb: unpaired, down: ["tmdb:603"] }), "failed");
  assert.equal(await pair({ imdb: "tt1375666", tmdb: "404404" }, { tmdb: unpaired }), "unverified", "TMDB has no such title");
  RECORDS["tmdb:603"] = { id: "tmdb:603", type: "movie", name: "The Matrix" };
  try { assert.equal(await pair({ imdb: "tt1375666", tmdb: "603" }, { tmdb: unpaired }), "failed", "the title is there, only its pair did not come"); }
  finally { delete RECORDS["tmdb:603"]; }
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

test("an id answer about another identity is absent", async () => {
  const wrongImdb = await resolveNfoIds("movie", { imdb: "tt0000001" }, catalogue({
    metadata: async () => RECORDS.tt1375666!,
  }));
  assert.deepEqual(wrongImdb, { status: "absent" });
  const wrongTmdb = await resolveNfoIds("movie", { tmdb: "900" }, catalogue({
    tmdb: { ...catalogue().tmdb!, imdbOf: async () => ({ status: "none" }) },
    metadata: async () => ({ id: "tmdb:901", type: "movie", name: "Another film" }),
  }));
  assert.deepEqual(wrongTmdb, { status: "absent" });
});

// ---- Whether to believe it

const record = (over: Partial<MetaItem> = {}): MetaItem => ({ id: "tt1375666", tmdbId: "tmdb:27205", type: "movie", name: "Počátek", originalTitle: "Inception", releaseInfo: "2010", ...over });
const knows = (...items: MetaItem[]): NfoSearch => async () => ({ found: items.map((item) => ({ item, provider: "tmdb" as const })), failed: false });
const silent: NfoSearch = async () => ({ found: [], failed: false });
const broken: NfoSearch = async () => ({ found: [], failed: true });
const never: NfoSearch = async () => { throw new Error("no search was needed"); };

test("everything a file states has to fit the record of its id", async () => {
  const judge = (facts: Partial<Parameters<typeof judgeFacts>[0]>, item = record(), search: NfoSearch = never, pair?: NfoPair) =>
    judgeFacts({ ids: { imdb: "tt1375666" }, titles: [], ...facts }, item, "movie", search, pair);
  assert.equal(await judge({}), "agrees", "an id alone stands on its own");
  assert.equal(await judge({ titles: ["Inception"], year: 2011 }), "agrees");
  assert.equal(await judge({ titles: ["Počátek"] }), "agrees");
  assert.equal(await judge({ year: 2014 }), "disagrees");
  assert.equal(await judge({ year: 2010, otherYears: [1995] }), "disagrees");
  for (const [year, ...otherYears] of [[2011, 2012], [2012, 2011], [2010, 2009, 2011], [2009, 2011, 2010]]) {
    assert.equal(await judge({ year, otherYears }), "disagrees", `${year} and ${otherYears}`);
  }
  assert.equal(await judge({ year: 2010, otherYears: [2011] }), "agrees");
  assert.equal(await judge({ titles: ["Inception"] }, record(), never, "other"), "disagrees");
  assert.equal(await judge({ year: 2010 }, record(), never, "unverified"), "disagrees", "nothing says which of the two ids is right");
  assert.equal(await judge({ titles: ["Inception"] }, record(), never, "unverified"), "agrees");
  assert.equal(await judge({ titles: ["Inception", "Inception 2"] }), "disagrees", "a name that fits does not excuse the other");
  const second = record({ name: "Rambo II", originalTitle: undefined, releaseInfo: "1985" });
  assert.equal(await judge({ titles: ["Rambo II", "Rambo"] }, second), "agrees", "a name without the number is no other film");
  assert.equal(await judge({ titles: ["Rambo"] }, second), "disagrees");
  assert.equal(await judge({ titles: ["Shutter Island"], year: 2010 }, record(), knows({ id: "tmdb:11324", type: "movie", name: "Shutter Island" })), "disagrees");
  assert.equal(await judge({ titles: ["El origen"] }, record(), knows({ id: "tmdb:27205", type: "movie", name: "Inception" })), "agrees");
  assert.equal(await judge({ titles: ["El origen"] }, record(), broken), "unanswered");
  assert.equal(await judge({ titles: ["Inception 2"] }), "disagrees");
  const story = record({ name: "Toy Story 2", originalTitle: undefined, releaseInfo: "1999" });
  assert.equal(await judge({ titles: ["Toy Story 2", "Příběh hraček 3"] }, story), "disagrees", "two numbers are two films in any language");
  assert.equal(await judge({ titles: ["Toy Story 2", "Příběh hraček 2"] }, story), "agrees");
  assert.equal(await judge({ titles: ["Toy Story 2", "Příběh hraček"] }, story), "agrees");
  const trolls = record({ name: "Trollové 3", originalTitle: "Trolls Band Together", releaseInfo: "2023" });
  assert.equal(await judge({ titles: ["Trolls 2", "Trolls Band Together"] }, trolls), "disagrees", "the number of the record counts in any language too");
  assert.equal(await judge({ titles: ["Trolls 3", "Trolls Band Together"] }, trolls), "agrees");
  assert.equal(await judge({ titles: ["Trolls Band Together"] }, trolls), "agrees");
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
  assert.equal(await judgeNames(film("lib/Boxer II", "lib/Boxer II/Boxer.mkv"), facts, second, never), "disagrees", "the folder does not number the video");
  assert.equal(await judgeNames(film("lib/Boxer", "lib/Boxer/Boxer II.mkv"), facts, second, never), "agrees");
});

test("a folder that fits does not vouch for a video named after another film", async () => {
  const island = { id: "tmdb:11324", type: "movie", name: "Shutter Island", releaseInfo: "2010" };
  const unit = film("lib/Inception (2010)", "lib/Inception (2010)/Shutter Island (2010).mkv");
  const facts = { ids: { imdb: "tt1375666" }, titles: ["Inception"], year: 2010 };
  assert.equal(await judgeNames(unit, facts, record(), knows(island)), "disagrees");
  assert.equal(await judgeNames(unit, facts, record(), broken), "unanswered", "a search that failed is not an unknown name");
  assert.equal(await judgeNames(unit, facts, record(), async (parsed) => ({ ...await knows(island)(parsed), failed: true })), "unanswered", "nor is half an answer");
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
  for (const name of ["Breaking.Bad.E01.mkv", "Breaking.Bad.1x1.mkv", "Breaking Bad - díl 3.mkv"]) {
    assert.equal(await judgeNames(show("lib/Lost", `lib/Lost/${name}`), facts, lost, knows(other)), "disagrees", name);
  }
  for (const [name, title] of [["Season", "Episode"], ["Lost Season", "Episode"], ["Lost S", " Ep"], ["Lost - řada", "díl"]]) {
    const seasons = [1, 2, 3, 4, 5, 6].map((season) => `lib/Lost/Season ${season}/${name} ${season} ${title} 1.mkv`);
    assert.equal(await judgeNames(show("lib/Lost", ...seasons), facts, lost, never), "agrees", `${name} is a season, not a title`);
  }
  for (const spelled of [(roman: string) => `Lost Season ${roman} Episode 1`, (roman: string) => `Lost ${roman}. série díl 1`]) {
    const seasons = ["I", "II", "III", "IV", "V", "VI"].map((roman) => `lib/Lost/${spelled(roman)}.mkv`);
    assert.equal(await judgeNames(show("lib/Lost", ...seasons), facts, lost, never), "agrees", spelled("I"));
  }
  for (const names of [["Breaking.Bad.101", "Breaking.Bad.102"], ["Breaking Bad 01"], ["Breaking Bad 0101"], ["Breaking Bad 3"]]) {
    assert.equal(await judgeNames(show("lib/Lost", ...names.map((name) => `lib/Lost/${name}.mkv`)), facts, lost, knows(other)), "disagrees", names[0]);
  }
  assert.equal(await judgeNames(show("lib/Lost", "lib/Lost/Lost.101.mkv", "lib/Lost/Lost.102.mkv"), facts, lost, never), "agrees");
  const named = ["Pilot", "Tabula Rasa", "Walkabout", "White Rabbit", "Solitary", "Raised"].map((name, index) => `lib/Lost/${name} 0${index + 1}.mkv`);
  assert.equal(await judgeNames(show("lib/Lost", ...named), facts, lost, never), "agrees", "the names of episodes are not names of shows");
  const later = [1, 2, 3, 4, 5].map((episode) => `lib/Lost/S01E0${episode}.mkv`);
  assert.equal(await judgeNames(show("lib/Lost", ...later, "lib/Lost/Breaking Bad S01E06.mkv"), facts, lost, knows(other)), "disagrees");
  let asked = 0;
  const many = ["Aaa", "Bbb", "Ccc", "Ddd", "Eee"].map((name) => `lib/Lost/${name} S01E01.mkv`);
  assert.equal(await judgeNames(show("lib/Lost", ...many), facts, lost, async () => { asked += 1; return { found: [], failed: false }; }), "disagrees");
  assert.equal(asked, 0, "that many names are for a person to look at");
});

test("a number in the name of a show is not the number of an episode", async () => {
  for (const [name, files] of [["Station 19", ["Station 19 - 01", "Station 19 - 02"]], ["Station 19", ["Station.19.101", "Station.19.102"]], ["Room 104", ["Room 104 01"]],
    ["Station 19", ["Station 19 - Season 1 - 01", "Station 19 - Season 1 - 02"]], ["Station 19", ["Station 19 S01 - 01", "Station 19 S01 - 02"]], ["Station 19", ["Station 19 - 01 1080p"]],
    ["Station 19", ["Station 19 - 1 1080p", "Station 19 - 2 1080p"]], ["Station 19", ["Station 19 - 01 WEB-DL 5.1", "Station 19 - 02 WEB-DL 5.1"]]] as const) {
    const item = record({ type: "series", name, originalTitle: name, releaseInfo: "2018" });
    const unit = show(`lib/${name}`, ...files.map((file) => `lib/${name}/${file}.mkv`));
    assert.equal(await judgeNames(unit, { ids: { imdb: item.id }, titles: [name] }, item, never), "agrees", files[0]);
  }
  const nineteenth = record({ type: "series", name: "Station 19", originalTitle: "Station 19", releaseInfo: "2018" });
  for (const rest of ["", " 1080p", ".2160p.WEB", " WEB-DL 5.1", " [5.1] [1080p]", ".2018"]) assert.equal(await judgeNames(show("lib/x7f3", `lib/x7f3/Station 18${rest}.mkv`, `lib/x7f3/Station 19${rest}.mkv`), { ids: { imdb: nineteenth.id }, titles: ["Station 19"] }, nineteenth,
    knows({ id: "tmdb:1", type: "series", name: "Station" })), "disagrees", "the nineteenth episode of another show");
  const station = record({ type: "series", name: "Station 19", originalTitle: "Station 19", releaseInfo: "2018" });
  const other = { id: "tmdb:1", type: "series", name: "Station" };
  assert.equal(await judgeNames(show("lib/x", "lib/x/Station 01.mkv", "lib/x/Station 02.mkv"), { ids: { imdb: station.id }, titles: [] }, station, knows(other)), "disagrees");
});

test("a show of thousands of loosely numbered episodes is judged without holding up the server", async () => {
  const item = record({ type: "series", name: "General Hospital", originalTitle: "General Hospital", releaseInfo: "1963" });
  const files = Array.from({ length: 4_000 }, (_, index) => `lib/General Hospital/Episode name ${index % 50} - ${String(index + 1).padStart(4, "0")}.mkv`);
  const started = performance.now();
  await judgeNames(show("lib/General Hospital", ...files), { ids: { imdb: item.id }, titles: ["General Hospital"] }, item, silent);
  assert.ok(performance.now() - started < 1_000, `took ${Math.round(performance.now() - started)} ms`);
});

test("ids in the names of a film's own videos are found, and disagreement among them too", () => {
  assert.deepEqual(videoHints(film("lib/Film", "lib/Film/a {imdb-tt0133093}.mkv")), { hints: { imdb: "tt0133093" }, conflicting: false });
  assert.equal(videoHints(film("lib/Film", "lib/Film/a {imdb-tt0133093}.mkv", "lib/Film/b {imdb-tt0234215}.mkv")).conflicting, true);
  assert.deepEqual(videoHints(film("lib/Film", "lib/Film/a.mkv")), { conflicting: false });
});
