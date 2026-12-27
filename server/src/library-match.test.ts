import assert from "node:assert/strict";
import { test } from "node:test";
import {
  againstFiles, autoAccept, browseMeta, cacheFieldsFromMeta, clipText, comparableTitle, dropKeyed, episodeKey, episodeNumberOf, episodesFromMeta, isExtraName, reconcileUnits,
  folderMosaicUnits, knownEntryForPath, knownEntryForUnit, knownTitleOf, knownTitleForUnit, lookupSkipped, mosaicSkipped, matchKeyFor, mosaicIdentities, needsReevaluation, parseUnit, pendingSuggestionKeys, pinInherited, matchStatus, needsBackfill, needsEpisodes, needsRefresh, pickSuggestion, remapKeyed, scanMiss, unitFor,
  scannedRecently, scanSkipReason, scoreHit, normalizeTitle, dropAutomaticInside, staleSuggestionKeys, staleScanRecordKeys, suggestionFor, suggestionForUnit, titlePartConflict, titleUnits, unmatchAt, viewMeta, withSkipFlag, parsedFromRemoteItem, rememberUnmatch, wrongCountry,
  MATCH_RULE_VERSION, type LibraryMetaRecord, type LibrarySuggestion, type TitleUnit,
} from "./library-match.js";
import { fileMayUseFolderArtwork } from "./artwork.js";
import { parseMediaPath, partSignature, titleVariants } from "./library-parse.js";
import { posixBase } from "./libraries.js";
import { isPathWithin, type FoundFile } from "./library.js";
import type { MetaItem } from "./types.js";

const file = (relative: string): FoundFile => ({ relative, size: 1, modified: "2026-01-01T00:00:00.000Z" });
const keys = (files: string[]) => titleUnits(files.map(file)).map((unit) => `${unit.kind}:${unit.key}`).sort();
const meta = (name: string, year: string | number | undefined, type: string, id = name): MetaItem => ({
  id, type, name, ...(year != null ? { releaseInfo: String(year) } : {}),
});
const only = (names: string[]) => titleUnits(names.map(file))[0]!;

test("movie folder, season series, and an unrelated collection", () => {
  assert.deepEqual(
    keys(["Practical Magic/Practical Magic.mkv"]),
    ["movie:Practical Magic"],
  );
  assert.deepEqual(
    keys(["Father Ted/01 serie/01 - Good Luck, Father Ted.mkv"]),
    ["series:Father Ted"],
  );
  assert.deepEqual(
    keys(["xxx/one.mp4", "xxx/two.mp4", "xxx/I Prefer Anal/I Prefer Anal.mp4"]),
    ["movie:xxx/I Prefer Anal", "movie:xxx/one.mp4", "movie:xxx/two.mp4"],
    "a folder of unrelated films exposes each identity on its own file name",
  );
});

test("films named by a year keep a non-empty identity, while episodes keep their numbering", () => {
  assert.equal(comparableTitle("1917.mkv"), "1917");
  assert.equal(comparableTitle("1917 (2019)"), "1917");
  assert.equal(comparableTitle("2012 (2009)"), "2012");
  for (const files of [["Classic/1917.mkv"], ["1917 (2019)/1917.mkv"], ["2012 (2009)/2012.mkv"]]) {
    assert.deepEqual(titleUnits(files.map(file)).map((unit) => unit.kind), ["movie"]);
  }

  const first = comparableTitle("Show.S01E01.mkv");
  const second = comparableTitle("Show.S01E02.mkv");
  assert.match(first, /s1/);
  assert.match(first, /e1/);
  assert.match(second, /s1/);
  assert.match(second, /e2/);
  assert.notEqual(first, second);
  assert.deepEqual(keys(["Show.S01E01.mkv", "Show.S01E02.mkv"]), [
    "series:Show.S01E01.mkv", "series:Show.S01E02.mkv",
  ]);
});

test("a multipart film and its extra are one identity, not three films", () => {
  const twilight = [
    "Twilight Saga/Twilight/dmd-twilight-cd1.mkv",
    "Twilight Saga/Twilight/dmd-twilight-cd2.mkv",
    "Twilight Saga/Twilight/Twilight.2009.Deleted.Scene.mkv",
  ];
  const units = titleUnits(twilight.map(file));
  assert.deepEqual(units.map((unit) => `${unit.kind}:${unit.key}`), ["movie:Twilight Saga/Twilight"]);
  assert.equal(units[0]!.sampleFiles.length, 3, "the extra stays with the film it belongs to");

  // Adding or removing another part leaves the one identity alone.
  const withEncode = [...twilight, "Twilight Saga/Twilight/dmd-twilight-cd3.mkv"];
  assert.deepEqual(titleUnits(withEncode.map(file)).map((unit) => unit.key), ["Twilight Saga/Twilight"]);
  const withoutEncode = twilight.filter((name) => !name.includes("cd2"));
  assert.deepEqual(titleUnits(withoutEncode.map(file)).map((unit) => unit.key), ["Twilight Saga/Twilight"]);
});

test("independent films, encodes and installments in one folder keep one identity each", () => {
  const files = [
    "Dump/First Movie (2001).mkv",
    "Dump/First Movie (2001) 1080p.mkv",
    "Dump/Second Film Part 1.mkv",
    "Dump/Second Film Part 2.mkv",
    "Dump/Third.Film.2010.Extended.mkv",
  ].map(file);
  const units = titleUnits(files);
  assert.equal(units.length, 4, "the encodes are one film while the two installments are two");
  const first = units.find((unit) => unit.sampleFiles.some((name) => name.includes("First Movie")));
  assert.equal(first?.sampleFiles.length, 2, "the two encodes are one film");
  assert.deepEqual(
    units.filter((unit) => unit.key.startsWith("Dump/Second")).map((unit) => unit.key).sort(),
    ["Dump/Second Film Part 1.mkv", "Dump/Second Film Part 2.mkv"],
    "an installment is a film of its own, never merged into the one before it",
  );
  assert.ok(units.find((unit) => unit.sampleFiles.some((name) => name.includes("Third.Film"))));
});

test("sequel markers split a folder into films, physical segments and copies do not", () => {
  const unitsFor = (names: string[]) => titleUnits(names.map((name) => file(`Shelf/${name}`))).map((unit) => unit.key).sort();
  assert.deepEqual(unitsFor(["Godfather.mkv", "Godfather Part II.mkv"]), [
    "Shelf/Godfather Part II.mkv", "Shelf/Godfather.mkv",
  ], "a spelled-out installment is another film");
  assert.deepEqual(unitsFor(["Saw.mkv", "Saw III.mkv"]), [
    "Shelf/Saw III.mkv", "Shelf/Saw.mkv",
  ], "a Roman installment suffix is another film");
  assert.deepEqual(unitsFor(["Kill Bill Vol 1.mkv", "Kill Bill Vol 2.mkv"]), [
    "Shelf/Kill Bill Vol 1.mkv", "Shelf/Kill Bill Vol 2.mkv",
  ], "the two volumes are two films");
  assert.deepEqual(unitsFor(["Ronin.mkv", "Ronin 1080p.mkv"]), ["Shelf"], "an encode of one film stays one film");
});

test("a series stays grouped by series, season and episode", () => {
  const files = [
    "Show/Season 1/Show S01E01.mkv",
    "Show/Season 1/Show S01E02.mkv",
    "Show/Season 2/Show S02E01.mkv",
  ].map(file);
  assert.deepEqual(titleUnits(files).map((unit) => `${unit.kind}:${unit.key}`), ["series:Show"]);
  assert.equal(titleUnits(files)[0]!.sampleFiles.length, 3);
});

test("loose numbered episodes are one series, while sequels and disc halves are not", () => {
  const units = (names: string[]) => titleUnits(names.map((name) => file(`Folder/${name}`))).map((unit) => `${unit.kind}:${unit.key}`).sort();
  assert.deepEqual(units(["Navstevnici.01.avi", "Navstevnici.02.avi"]), ["series:Folder"],
    "zero-padded episode numbers sharing one title are one series");
  assert.deepEqual(units(["Show díl 01.avi", "Show díl 02.avi"]), ["series:Folder"],
    "an episode word says the same");
  assert.deepEqual(units(["Show-4x16-Name.avi", "Show-4x18-Name.avi"]), ["series:Folder"],
    "the NxNN spelling says the same too");
  assert.deepEqual(units(["Show E01.avi", "Show E02.avi"]), ["series:Folder"],
    "a plain episode word and number is enough");
  assert.deepEqual(units(["Show Ep. 1.avi", "Show Ep. 2.avi"]), ["series:Folder"],
    "so is the abbreviated one");
  assert.deepEqual(units(["Moonlight - 101.avi", "Moonlight - 102 - Out of the Past.avi"]), ["series:Folder"],
    "a compact SEE number behind a shared title says the same");
  assert.deepEqual(units(["Moonlight - 101.avi"]), ["movie:Folder"],
    "a lone compact SEE number is a film, not an episode: two files have to share the title");
  assert.deepEqual(units(["Okupace-01-Duben.avi", "Okupace-02-Kveten.avi"]), ["series:Folder"],
    "a padded number behind a shared title says the same, however many words follow");
  assert.deepEqual(units(["Toy Story 1.mkv", "Toy Story 2.mkv", "Toy Story 3.mkv"]), [
    "movie:Folder/Toy Story 1.mkv", "movie:Folder/Toy Story 2.mkv", "movie:Folder/Toy Story 3.mkv",
  ], "padded sequels are separate films");
  assert.deepEqual(units(["Film CD1.avi", "Film CD2.avi"]), ["movie:Folder"],
    "the two halves of one film stay one film");
});

/** The layouts a real series library was found in, one show each. Every one of them is one
 *  series at its show folder: the episodes are numbered, not units of their own. */
const SHOW_LAYOUTS: Array<{ show: string; files: string[] }> = [
  {
    show: "Čarodějky",
    files: ["Čarodějky/Čarodějky-4x16-Páté-kolo-u-vozu.avi", "Čarodějky/Carodejky-4x18 by k8.avi"],
  },
  {
    show: "Jiste pane ministře",
    files: ["Jiste pane ministře/jiste.pane.ministre.1x01.celem.k.volicum.dvb.xvid-bb.avi", "Jiste pane ministře/jiste.pane.ministre.1x02.celem.moralka.avi"],
  },
  {
    show: "Bratrsto neohrožených",
    files: ["Bratrsto neohrožených/Bratrstvo neohrozenych 1x01.avi", "Bratrsto neohrožených/Bratrstvo neohrozenych 1x02.avi"],
  },
  {
    show: "Moonlight",
    files: ["Moonlight/Moonlight - 101.avi", "Moonlight/Moonlight - 102 - Out of the Past.avi"],
  },
  {
    show: "Labyrint",
    files: ["Labyrint/Labyrint E01.avi", "Labyrint/Labyrint E02.avi"],
  },
  {
    show: "Okupace - Jo Nesbo",
    files: [
      "Okupace - Jo Nesbo/Okupace-01-Duben-2015-cz-Dansky-serial.avi",
      "Okupace - Jo Nesbo/Okupace-02-Kveten-2015-cz-Dansky-serial.avi",
    ],
  },
  {
    show: "The Vampire Diaries",
    files: [
      "The Vampire Diaries/I. SERIE/the-vampire-diaries-s01e01-pilot-hdtv-xvid-fqm-avi/the-vampire-diaries-s01e01-pilot-hdtv-xvid-fqm.avi",
      "The Vampire Diaries/II. SERIE/The.Vampire.Diaries.S02E01.HDTV.XviD-LOL.avi",
      "The Vampire Diaries/IV. SERIE/The.Vampire.Diaries.S04E01.HDTV.XviD-LOL.avi",
    ],
  },
  {
    show: "True Blood",
    files: [
      "True Blood/TRUE BLOOD - 1. serie/1x01 - Strange Love (Divná láska)/1x01 - Strange Love.avi",
      "True Blood/TRUE BLOOD - 4. serie/True.Blood.S04E01.HDTV.XviD-LOL.avi",
    ],
  },
  {
    show: "Rizzoli and Isles",
    files: ["Rizzoli and Isles/3. serie/Rizzoli.and.Isles.S03E01.HDTV.x264-LOL.mp4"],
  },
];

test("every real show layout is one series unit at its show folder", () => {
  for (const layout of SHOW_LAYOUTS) {
    for (const type of ["series", "mixed"] as const) {
      const units = titleUnits(layout.files.map(file), type);
      assert.deepEqual(units.map((unit) => `${unit.kind}:${unit.key}`), [`series:${layout.show}`], `${layout.show} (${type})`);
      assert.deepEqual([...units[0]!.sampleFiles].sort(), [...layout.files].sort(), `${layout.show} holds every file (${type})`);
    }
  }
});

test("a series library makes each top-level folder one show, and never the library root", () => {
  // The qualified keys the server builds, where the library itself is the top-level folder.
  const files = [
    "lib_aaaaaaaa/Hawaii Five - 0/Hawaii Five - 0 S01E01.avi",
    "lib_aaaaaaaa/Hawaii Five - 0/Hawaii Five - 0 S01E02.avi",
    "lib_aaaaaaaa/Chuck/4. serie/Chuck.S04E01.avi",
  ].map(file);
  for (const type of ["mixed", "series"] as const) {
    assert.deepEqual(
      titleUnits(files, type).map((unit) => `${unit.kind}:${unit.key}`).sort(),
      ["series:lib_aaaaaaaa/Chuck", "series:lib_aaaaaaaa/Hawaii Five - 0"],
      `${type}: one unit per show, none for the root`,
    );
  }
});

test("a series library walks a category of shows and keeps a stray extra with its show", () => {
  const kids = [
    "Kids/Peppa Pig/01 serie/Peppa Pig - S01E01.mkv",
    "Kids/Bluey/Season 1/Bluey - S01E01.mkv",
  ].map(file);
  assert.deepEqual(titleUnits(kids, "series").map((unit) => unit.key).sort(), ["Kids/Bluey", "Kids/Peppa Pig"],
    "the category is walked, each show is one unit");

  const stray = ["Chicago Fire/4. serie/Cross over dil/Chicago.PD.S03E10.avi"].map(file);
  const units = titleUnits(stray, "series");
  assert.deepEqual(units.map((unit) => `${unit.kind}:${unit.key}`), ["series:Chicago Fire"],
    "a stray episode folder does not split the show");
  assert.deepEqual(units[0]!.sampleFiles, ["Chicago Fire/4. serie/Cross over dil/Chicago.PD.S03E10.avi"]);
});

test("an episode rule never turns sequels, disc halves or a two-film folder into a series", () => {
  const units = (names: string[]) => titleUnits(names.map((name) => file(`Folder/${name}`))).map((unit) => `${unit.kind}:${unit.key}`).sort();
  assert.deepEqual(units(["Toy Story 1.mkv", "Toy Story 2.mkv", "Toy Story 3.mkv"]), [
    "movie:Folder/Toy Story 1.mkv", "movie:Folder/Toy Story 2.mkv", "movie:Folder/Toy Story 3.mkv",
  ], "sequels without padding or an episode word stay separate films");
  assert.deepEqual(units(["Film CD1.avi", "Film CD2.avi"]), ["movie:Folder"],
    "the two halves of one film stay one film");
  assert.deepEqual(units(["Heat (1995).mkv", "Ronin (1998).mkv"]), [
    "movie:Folder/Heat (1995).mkv", "movie:Folder/Ronin (1998).mkv",
  ], "two films in one folder stay two films");
});

test("a show that keeps every episode in a folder of its own is one series too", () => {
  const tagged = [
    "Fallout/1x01 - The End/Fallout.S01E01.mkv",
    "Fallout/1x02 - The Target/Fallout.S01E02.mkv",
    "Fallout/2x01 - Pilot/Fallout.S02E01.mkv",
  ].map(file);
  const units = titleUnits(tagged);
  assert.deepEqual(units.map((unit) => `${unit.kind}:${unit.key}`), ["series:Fallout"]);
  assert.equal(units[0]!.sampleFiles.length, 3, "the unit holds the files inside the episode folders");

  // The episode folder's own name may be the only place the tag sits.
  const named = titleUnits(["Show/1x01 - One/one.mkv", "Show/1x02 - Two/two.mkv"].map(file));
  assert.deepEqual(named.map((unit) => `${unit.kind}:${unit.key}`), ["series:Show"]);
});

test("an ampersand reads as the word 'and' in a title", () => {
  assert.equal(normalizeTitle("Rizzoli & Isles"), normalizeTitle("Rizzoli and Isles"));
  assert.equal(normalizeTitle("Lilo & Stitch"), normalizeTitle("Lilo and Stitch"));
  assert.equal(normalizeTitle("Lilo & Stitch"), normalizeTitle("Lilo & Stitch"));
  const hit = scoreHit(parseMediaPath("Rizzoli and Isles"), meta("Rizzoli & Isles", 2010, "series", "tt1"), "series");
  assert.equal(hit.titleSimilarity, 1);
});

test("a remote item becomes the parsed media the strict title matcher accepts", () => {
  const parsed = parsedFromRemoteItem({ name: "Jiste pane ministře", originalTitle: "Yes Minister", year: 1980 });
  assert.equal(parsed.title, "Jiste pane ministře");
  assert.equal(parsed.query, "Yes Minister");
  assert.equal(parsed.year, 1980);
  assert.equal(normalizeTitle("Jiste pane ministře"), normalizeTitle("Jistě, pane ministře"));

  const exact = scoreHit(parsed, meta("Jistě, pane ministře", 1980, "series", "tt0080297"), "series");
  assert.equal(autoAccept([exact])?.item.id, "tt0080297");

  const sequel = scoreHit(parsed, meta("Jistě, pane premiére", 1980, "series", "tt0088555"), "series");
  assert.equal(autoAccept([sequel]), undefined);
});

test("a remote year chooses the reading of a title that contains a year", () => {
  assert.deepEqual(parsedFromRemoteItem({ name: "Wonder Woman 1984", year: 2020 }), {
    title: "Wonder Woman 1984", query: "Wonder Woman 1984", year: 2020,
  });
  assert.deepEqual(parsedFromRemoteItem({
    name: "Wonder Woman 1984", originalTitle: "Wonder Woman 1984", year: 2020,
  }), {
    title: "Wonder Woman 1984", query: "Wonder Woman 1984", year: 2020,
  });
});

test("a typed library keeps the boundaries and changes only the kind", () => {
  const files = ["Father Ted/01 serie/01 - Good Luck, Father Ted.mkv", "Interstellar.avi"].map(file);
  assert.deepEqual(
    titleUnits(files, "mixed").map((unit) => `${unit.kind}:${unit.key}`).sort(),
    ["movie:Interstellar.avi", "series:Father Ted"],
  );
  assert.deepEqual(
    titleUnits(files, "movie").map((unit) => `${unit.kind}:${unit.key}`).sort(),
    ["movie:Father Ted", "movie:Interstellar.avi"],
    "a season folder no longer turns the folder into a series",
  );
  assert.deepEqual(
    titleUnits(files, "series").map((unit) => `${unit.kind}:${unit.key}`).sort(),
    ["series:Father Ted", "series:Interstellar.avi"],
    "a loose file at the root is a series of one file",
  );
  assert.deepEqual(
    titleUnits(files, "series").map((unit) => unit.key),
    titleUnits(files).map((unit) => unit.key),
    "only the kind is forced, never the unit set",
  );
});

test("same-title copies and a trailer next to one movie are one movie unit", () => {
  assert.deepEqual(
    keys(["Obsession/Obsession.mkv", "Obsession/Obsession (2).mkv"]),
    ["movie:Obsession"],
  );
  assert.deepEqual(
    keys(["Movie/Movie.mkv", "Movie/Movie-trailer.mkv"]),
    ["movie:Movie"],
  );
  assert.equal(isExtraName("Movie-trailer.mkv"), true);
  assert.deepEqual(keys(["Trailers/sample.mkv", "Trailers/bonus.mkv"]), []);
});

test("flat SxxExx files in one folder are a series", () => {
  assert.deepEqual(
    keys(["Show/Show S01E01.mkv", "Show/Show S01E02.mkv"]),
    ["series:Show"],
  );
});

test("loose files at a container sit next to title folders", () => {
  const files = ["Interstellar.avi", "Practical Magic/Practical Magic.mkv"].map(file);
  const units = titleUnits(files);
  assert.deepEqual(units.map((unit) => `${unit.kind}:${unit.key}`).sort(), [
    "movie:Interstellar.avi",
    "movie:Practical Magic",
  ]);
  assert.equal(matchKeyFor("Interstellar.avi", files), "Interstellar.avi");
  assert.equal(matchKeyFor("Practical Magic/Practical Magic.mkv", files), "Practical Magic");
});

test("grouping folders recurse and leftover files are units", () => {
  const files = [
    "Webshare/Movies/Title/file.mkv",
    "Webshare/Movies/leftover.mkv",
  ].map(file);
  const units = titleUnits(files);
  assert.deepEqual(units.map((unit) => `${unit.kind}:${unit.key}`).sort(), [
    "movie:Webshare/Movies/Title",
    "movie:Webshare/Movies/leftover.mkv",
  ]);
  assert.equal(units.some((unit) => unit.key === "Movies" || unit.kind === "series" && unit.key.endsWith("Movies")), false);
  assert.equal(matchKeyFor("Webshare/Movies/Title/file.mkv", files), "Webshare/Movies/Title");
});

test("a release-group folder under a named folder does not become the title", () => {
  const units = titleUnits(["lib_a/Ice Age 4/REFF/REFF.avi"].map(file));
  assert.deepEqual(units.map((unit) => `${unit.kind}:${unit.key}`), ["movie:lib_a/Ice Age 4"]);
  assert.deepEqual(units[0]!.sampleFiles, ["lib_a/Ice Age 4/REFF/REFF.avi"]);
  assert.deepEqual(parseUnit(units[0]!), { title: "Ice Age 4", query: "Ice Age 4" },
    "the release group is no name the film carries");
});

test("a package folder is re-keyed only where a person's name sits above it", () => {
  // A mixed-case title folder is a name, not a release group.
  assert.deepEqual(keys(["Sci-fi/Alien/Alien.avi"]), ["movie:Sci-fi/Alien"]);
  // Two different films inside the same release group stay two units of their own.
  assert.deepEqual(
    keys(["Film/REFF/a.avi", "Film/REFF/b.avi"]),
    ["movie:Film/REFF/a.avi", "movie:Film/REFF/b.avi"],
  );
  // A parent with a video of its own keeps every unit it had.
  assert.deepEqual(
    keys(["Film/REFF/REFF.avi", "Film/other.avi"]),
    ["movie:Film/REFF", "movie:Film/other.avi"],
  );
  // A release group directly under the library root never re-keys to the root.
  assert.deepEqual(keys(["lib_00000001/REFF/REFF.avi"]), ["movie:lib_00000001/REFF"]);
});

test("a season folder is never read as a release group", () => {
  assert.deepEqual(keys(["Show/S01/Show.S01E01.mkv", "Show/S01/Show.S01E02.mkv"]), ["series:Show"]);
});

test("matchKeyFor walks from an episode to the show and from a collection child to itself", () => {
  const series = ["Father Ted/01 serie/01 - Good Luck, Father Ted.mkv"].map(file);
  assert.equal(matchKeyFor("Father Ted/01 serie/01 - Good Luck, Father Ted.mkv", series), "Father Ted");
  const dump = ["xxx/one.mp4", "xxx/two.mp4", "xxx/I Prefer Anal/I Prefer Anal.mp4"].map(file);
  assert.equal(matchKeyFor("xxx/one.mp4", dump), "xxx/one.mp4");
  assert.equal(matchKeyFor("xxx/I Prefer Anal/I Prefer Anal.mp4", dump), "xxx/I Prefer Anal");
});

test("a unit is searched by its own name: the film for a loose file, the folder for an encode set", () => {
  // An independent film sitting in a collection folder is searched as the film, not as the
  // folder that happens to hold it.
  const dump = ["Collection/Heat (1995).mkv", "Collection/Ronin (1998).mkv"].map(file);
  const units = titleUnits(dump);
  const heat = units.find((unit) => unit.key.includes("Heat"))!;
  assert.equal(heat.key, "Collection/Heat (1995).mkv");
  assert.deepEqual(parseUnit(heat), { title: "Heat", query: "Heat", year: 1995 });
  // A folder named for a film keeps the folder title even when the files inside are encodes.
  const encoded = [
    "Practical Magic (1998)/Practical.Magic.1080p.mkv",
    "Practical Magic (1998)/Practical.Magic.1080p (2).mkv",
  ].map(file);
  const [folderUnit] = titleUnits(encoded);
  assert.equal(folderUnit!.key, "Practical Magic (1998)");
  assert.deepEqual(parseUnit(folderUnit!), { title: "Practical Magic", query: "Practical Magic", year: 1998 });
});

test("a folder's single film supplies the year and the name the folder lacks", () => {
  const only = (files: string[]) => titleUnits(files.map(file))[0]!;
  assert.deepEqual(parseUnit(only(["Sherlock Holomes/Sherlock Holmes 2009 720p BRRip.mp4"])), {
    title: "Sherlock Holomes", query: "Sherlock Holomes", year: 2009, fileTitle: "Sherlock Holmes",
  });
  assert.deepEqual(parseUnit(only(["Hanební parchanti/Hanebný pancharti.mkv"])), {
    title: "Hanební parchanti", query: "Hanební parchanti", fileTitle: "Hanebný pancharti",
  });
  assert.deepEqual(parseUnit(only(["Diktátor/The.Dictator.2012.UNRATED.avi"])), {
    title: "Diktátor", query: "Diktátor", year: 2012, fileTitle: "The Dictator",
  });
  const prince = parseUnit(only(["Malý princ/Malý-princ-[Little-Prince]-(2015)-CZ-dabing.avi"]));
  assert.equal(prince.year, 2015);
  assert.equal(prince.fileTitle, "Malý princ Little-Prince", "brackets are separators now, so their content is part of the name");
  assert.deepEqual(parseUnit(only(["Nevinnost/Nevinnost (2011) Cz.avi"])), {
    title: "Nevinnost", query: "Nevinnost", year: 2011,
  }, "a file whose name says the same thing adds nothing");
  assert.deepEqual(parseUnit(only(["Vzhůru do oblak (2009)/Up.mkv"])), {
    title: "Vzhůru do oblak", query: "Vzhůru do oblak", year: 2009,
  }, "a name too short to be a film's is not offered as one");
  assert.deepEqual(
    titleVariants(parseUnit(only(["Sherlock Holomes/Sherlock Holmes 2009 720p BRRip.mp4"]))).map((variant) => variant.text),
    ["Sherlock Holomes", "Sherlock Holmes"],
    "the film's own name is the last, weakest form of it",
  );
});

test("a folder named by its year uses the file's stated year as the provider year", () => {
  assert.deepEqual(parseUnit(only(["Wonder Woman 1984/Wonder.Woman.1984.2020.1080p.mkv"])), {
    title: "Wonder Woman 1984", query: "Wonder Woman 1984", year: 2020,
  });
  assert.deepEqual(parseUnit(only(["Wonder Woman 1984/Wonder.Woman.1984.mkv"])), {
    title: "Wonder Woman", query: "Wonder Woman", year: 1984, yearTitle: "Wonder Woman 1984",
  });
  assert.deepEqual(parseUnit(only(["Heat (1995)/Heat.2021.mkv"])), {
    title: "Heat", query: "Heat", year: 1995,
  }, "a folder with an ordinary release year still wins");
});

test("several movie files contribute a year or name only when they agree", () => {
  assert.deepEqual(parseUnit(only([
    "Dune Movie/Dune.1984.mkv", "Dune Movie/Dune.1984.1080p.mkv",
  ])), {
    title: "Dune Movie", query: "Dune Movie", year: 1984, fileTitle: "Dune",
  });
  assert.deepEqual(parseUnit(only([
    "Dune Movie/Dune.1984.mkv", "Dune Movie/Dune.mkv",
  ])), {
    title: "Dune Movie", query: "Dune Movie", year: 1984, fileTitle: "Dune",
  }, "a file that states no year does not contradict the one that does");
  assert.deepEqual(parseUnit(only([
    "Dune Movie/Dune CD1.mkv", "Dune Movie/Dune CD2.mkv",
  ])), {
    title: "Dune Movie", query: "Dune Movie", fileTitle: "Dune",
  });
  assert.deepEqual(parseUnit(only([
    "Dune Movie/Dune.1984.mkv", "Dune Movie/Dune-trailer.mkv",
  ])), {
    title: "Dune Movie", query: "Dune Movie", year: 1984, fileTitle: "Dune",
  }, "a trailer is not another statement about the film");
  assert.deepEqual(parseUnit(only([
    "Dune Movie/Dune.2001.mkv", "Dune Movie/Dune.2002.1080p.mkv",
  ])), {
    title: "Dune Movie", query: "Dune Movie", fileTitle: "Dune",
  }, "two disagreeing years are both left out");

  const disagreeing: TitleUnit = {
    key: "Dune", kind: "movie", relative: "Dune",
    sampleFiles: ["Dune/Dune.1984.mkv", "Dune/Heat.1984.mkv"],
  };
  assert.deepEqual(parseUnit(disagreeing), {
    title: "Dune", query: "Dune", year: 1984,
  }, "two disagreeing names are left out while their shared year remains");
});

test("a show folder uses the name most of its episode files write", () => {
  const britain: TitleUnit = {
    key: "Malá velká Británie USA", kind: "series", relative: "Malá velká Británie USA",
    sampleFiles: [
      "Malá velká Británie USA/Malá Velká Británie v USA 1.avi",
      "Malá velká Británie USA/Malá Velká Británie v USA 2.avi",
    ],
  };
  const parsed = parseUnit(britain);
  assert.equal(parsed.fileTitle, "Malá Velká Británie v USA");
  const hit = scoreHit(parsed, meta("Malá Velká Británie v USA", 2003, "series", "tt-britain"), "series");
  assert.equal(autoAccept([hit])?.item.id, "tt-britain", "the film's own name is close enough to bind");

  const holiday: TitleUnit = {
    key: "Seriály na dovolenou", kind: "series", relative: "Seriály na dovolenou",
    sampleFiles: ["Seriály na dovolenou/Chuck 01.avi", "Seriály na dovolenou/Chuck 02.avi"],
  };
  const chuck = parseUnit(holiday);
  assert.equal(chuck.fileTitle, "Chuck");
  const side = scoreHit(chuck, meta("Chuck", 2007, "series", "tt-chuck"), "series");
  assert.equal(side.sideMatch, true);
  assert.equal(autoAccept([side]), undefined, "an unrelated folder name may still only propose Chuck");
  assert.equal(pickSuggestion([side])?.id, "tt-chuck");

  const numbered: TitleUnit = {
    key: "Show", kind: "series", relative: "Show",
    sampleFiles: ["Show/01.avi", "Show/02.avi"],
  };
  assert.deepEqual(parseUnit(numbered), { title: "Show", query: "Show" });
});

test("a show unit keyed by a video takes the title before its episode number", () => {
  const episode: TitleUnit = {
    key: "Show - S01E02 - Pilot.mkv", kind: "series", relative: "Show - S01E02 - Pilot.mkv",
    sampleFiles: ["Show - S01E02 - Pilot.mkv"],
  };
  assert.deepEqual(parseUnit(episode), { title: "Show", query: "Show", season: 1, episode: 2 });

  episode.key = "Show 2019 - S01E02 - Pilot.mkv";
  episode.relative = episode.key;
  episode.sampleFiles = [episode.key];
  assert.deepEqual(parseUnit(episode), {
    title: "Show", query: "Show", season: 1, episode: 2, year: 2019, yearTitle: "Show 2019",
  });

  const short: TitleUnit = {
    key: "X - S01E02 - Pilot.mkv", kind: "series", relative: "X - S01E02 - Pilot.mkv",
    sampleFiles: ["X - S01E02 - Pilot.mkv"],
  };
  assert.equal(parseUnit(short).title, "X - Pilot", "a one-letter prefix is not enough");
});

test("a video-keyed series keeps the country and provider hints before its episode", () => {
  const office: TitleUnit = {
    key: "The Office (UK) {imdb-tt0290978} S01E01 Pilot.mkv",
    kind: "series",
    relative: "The Office (UK) {imdb-tt0290978} S01E01 Pilot.mkv",
    sampleFiles: ["The Office (UK) {imdb-tt0290978} S01E01 Pilot.mkv"],
  };
  const parsed = parseUnit(office);
  assert.equal(parsed.title, "The Office");
  assert.equal(parsed.country, "UK");
  assert.deepEqual(parsed.providerHints, { imdb: "tt0290978" });
});

test("two same-name films separated by year become separate movie units", () => {
  assert.deepEqual(keys(["Dune/Dune.1984.mkv", "Dune/Dune.2021.mkv"]), [
    "movie:Dune/Dune.1984.mkv", "movie:Dune/Dune.2021.mkv",
  ]);
  assert.deepEqual(keys(["Dune/Dune (2001).mkv", "Dune/Dune (2001) 1080p.mkv"]), ["movie:Dune"]);
  assert.deepEqual(keys(["Dune/Dune.2001.mkv", "Dune/Dune.2002.1080p.mkv"]), ["movie:Dune"],
    "years one apart do not split one film's encodes");
  assert.deepEqual(keys(["Dune/Dune.1984.mkv", "Dune/Dune.2021.mkv", "Dune/Dune.mkv"]), [
    "movie:Dune/Dune.1984.mkv", "movie:Dune/Dune.2021.mkv", "movie:Dune/Dune.mkv",
  ], "the yearless encode cannot be assigned to either film");
});

test("extras join the same-name film whose year they carry", () => {
  const units = titleUnits([
    "Dune/Dune.1984.mkv", "Dune/Dune.2021.mkv", "Dune/Dune.mkv",
    "Dune/Dune.1984.Trailer.mkv", "Dune/Dune.2021.trailer.mkv",
  ].map(file));
  assert.deepEqual(units.map((unit) => unit.key).sort(), [
    "Dune/Dune.1984.mkv", "Dune/Dune.2021.mkv", "Dune/Dune.mkv",
  ]);
  assert.deepEqual(units.find((unit) => unit.key.endsWith("1984.mkv"))?.sampleFiles.sort(), [
    "Dune/Dune.1984.Trailer.mkv", "Dune/Dune.1984.mkv",
  ]);
  assert.deepEqual(units.find((unit) => unit.key.endsWith("2021.mkv"))?.sampleFiles.sort(), [
    "Dune/Dune.2021.mkv", "Dune/Dune.2021.trailer.mkv",
  ]);
});

test("a series unit, a multi-film folder and an encode set read as they always did", () => {
  const seriesUnit = titleUnits([file("Show/Show.S01E01.mkv")], "series")[0]!;
  assert.deepEqual(parseUnit(seriesUnit), { title: "Show", query: "Show" });
  // Two loose films in one folder are two file-keyed units, each read from its own name.
  const two = titleUnits(["Film/a.mp4", "Film/b.mp4"].map(file));
  assert.deepEqual(two.map((unit) => unit.key), ["Film/a.mp4", "Film/b.mp4"]);
  assert.deepEqual(two.map((unit) => parseUnit(unit).title), ["a", "b"]);
  // An encode set keeps the folder's own name: there is no single film to add to it.
  const encodes = titleUnits(["Movie/Movie.mkv", "Movie/Movie 1080p.mkv"].map(file));
  assert.deepEqual(parseUnit(encodes[0]!), { title: "Movie", query: "Movie" });
});

test("a loose tagged video is a series, while bare numbers stay movies", () => {
  assert.deepEqual(keys(["Show.S01E02.mkv"]), ["series:Show.S01E02.mkv"]);
  assert.deepEqual(keys(["Show.1x02.mkv", "Heat.1995.mkv"]), [
    "movie:Heat.1995.mkv", "series:Show.1x02.mkv",
  ]);
  assert.deepEqual(keys(["Show.02.mkv"]), ["movie:Show.02.mkv"]);
  assert.deepEqual(
    titleUnits([file("Show.S01E02.mkv")], "movie").map((unit) => `${unit.kind}:${unit.key}`),
    ["movie:Show.S01E02.mkv"],
    "a movie library still forces the kind",
  );
});

test("an extras folder does not take a film's name or enter its samples", () => {
  const files = ["Film (2010)/Film.2010.mkv", "Film (2010)/Extras/Making of.mkv"].map(file);
  const units = titleUnits(files);
  assert.deepEqual(units.map((unit) => `${unit.kind}:${unit.key}`), ["movie:Film (2010)"]);
  assert.deepEqual(units[0]!.sampleFiles, ["Film (2010)/Film.2010.mkv"]);
  assert.equal(unitFor("Film (2010)/Extras/Making of.mkv", units)?.key, "Film (2010)",
    "the folder unit still covers the extra by path");

  const collection = titleUnits([
    "Collection/Heat.1995.mkv", "Collection/Ronin.1998.mkv", "Collection/Bonusové materiály/Reunion.mkv",
  ].map(file));
  assert.deepEqual(collection.map((unit) => `${unit.kind}:${unit.key}`).sort(), [
    "movie:Collection/Heat.1995.mkv", "movie:Collection/Ronin.1998.mkv",
  ]);
  assert.equal(collection.some((unit) => unit.sampleFiles.some((sample) => sample.includes("Bonusové"))), false);
  assert.equal(unitFor("Collection/Bonusové materiály/Reunion.mkv", collection), undefined,
    "beside several films the extras belong to no title");
});

test("an Extras folder is only ignored beside a video of the parent folder", () => {
  const show = titleUnits([
    "Show/Season 1/Show.S01E01.mkv", "Show/Extras/Making of.mkv",
  ].map(file));
  assert.deepEqual(show.map((unit) => `${unit.kind}:${unit.key}`), ["series:Show"]);
  assert.equal(show[0]!.sampleFiles.includes("Show/Extras/Making of.mkv"), true,
    "a show without its own video keeps its extras");

  const root = titleUnits([
    "Extras/Season 1/Extras.S01E01.mkv",
  ].map(file));
  assert.deepEqual(root.map((unit) => `${unit.kind}:${unit.key}`), ["series:Extras"]);
});

test("an Extras folder that looks like a show is not ignored beside a film", () => {
  assert.deepEqual(keys([
    "Drop/Heat.1995.mkv", "Drop/Extras/Season 1/Extras.S01E01.mkv",
  ]).sort(), ["movie:Drop/Heat.1995.mkv", "series:Drop/Extras"]);
  assert.deepEqual(keys([
    "Drop/Heat.1995.mkv", "Drop/Extras/Extras.S01E01.mkv", "Drop/Extras/Extras.S01E02.mkv",
  ]).sort(), ["movie:Drop/Heat.1995.mkv", "series:Drop/Extras"]);
});

test("a video in an ignored Extras folder has no film identity of its own", () => {
  const file = "Film/Extras/Making of.mkv";
  const unit: TitleUnit = {
    key: "Film", kind: "movie", relative: "Film", sampleFiles: ["Film/Film.mkv"],
  };
  const records = {
    Film: { type: "movie", id: "tt-film", source: "user" as const },
  };
  assert.equal(knownEntryForUnit(unit, records, file), undefined);
  assert.equal(unitFor(file, [unit]), unit, "listing still places the extra under the film folder");
  const own = { ...records, [file]: { type: "movie" as const, id: "tt-extra", source: "user" as const } };
  assert.deepEqual(knownEntryForUnit(unit, own, file), { key: file, record: own[file] });
});

test("episodes beside a film are separate only when the folder is not the show", () => {
  const mixed = [
    "Stažené/Show.S01E01.mkv", "Stažené/Show.S01E02.mkv", "Stažené/Heat.1995.mkv",
  ];
  assert.deepEqual(keys(mixed), [
    "movie:Stažené/Heat.1995.mkv", "series:Stažené/Show.S01E01.mkv", "series:Stažené/Show.S01E02.mkv",
  ]);
  assert.deepEqual(keys([
    "Show/Show.S01E01.mkv", "Show/Show.S01E02.mkv", "Show/Heat.1995.mkv",
  ]), ["series:Show"], "a folder named for the show owns the film beside its episodes");
  assert.deepEqual(keys([
    "Stažené/Show.S01E01.mkv", "Stažené/Show.S01E02.mkv",
  ]), ["series:Stažené"], "without another film the folder remains one series");
  assert.deepEqual(keys([
    "Stažené/Show.S01E01.mkv", "Stažené/Show.S01E02.mkv", "Stažené/Heat.mkv",
  ]), ["series:Stažené"], "another name without a stated year is not a separate film proof");
  assert.deepEqual(keys([
    "Stažené/One.S01E01.mkv", "Stažené/Two.S01E02.mkv", "Stažené/Heat.1995.mkv",
  ]), ["series:Stažené"], "the tagged episodes must share one show name");
});

test("tagged episodes in a film folder stay series units of their own", () => {
  const units = titleUnits([
    "Dump/Heat.1995.mkv", "Dump/Ronin.1998.mkv", "Dump/Show.S01E01.mkv",
  ].map(file));
  assert.deepEqual(units.map((unit) => `${unit.kind}:${unit.key}`).sort(), [
    "movie:Dump/Heat.1995.mkv", "movie:Dump/Ronin.1998.mkv", "series:Dump/Show.S01E01.mkv",
  ]);
  assert.equal(units.some((unit) => unit.kind === "series" && unit.sampleFiles.some((sample) => sample.includes("Heat"))), false);
});

test("the matching rule version records the new unit rules", () => {
  assert.equal(MATCH_RULE_VERSION, 9);
});

test("reconciling split folders removes only automatic folder identities", () => {
  const units: TitleUnit[] = [
    { key: "Dune/Dune.1984.mkv", kind: "movie", relative: "Dune/Dune.1984.mkv", sampleFiles: ["Dune/Dune.1984.mkv"], splitFolder: true },
    { key: "Dune/Dune.2021.mkv", kind: "movie", relative: "Dune/Dune.2021.mkv", sampleFiles: ["Dune/Dune.2021.mkv"], splitFolder: true },
  ];
  const unchanged = { meta: {}, suggestions: {} };
  const same = reconcileUnits(unchanged.meta, unchanged.suggestions, units);
  assert.deepEqual(same, { changed: false, meta: {}, suggestions: {} }, "nothing to write when nothing changed");

  const meta: Record<string, LibraryMetaRecord> = {
    Dune: { type: "movie", id: "tt-old", source: "scan", locked: false },
  };
  const cleared = reconcileUnits(meta, {}, units);
  assert.ok("Dune" in cleared.meta && cleared.meta.Dune === undefined, "an unflagged automatic binding goes");
  assert.equal(meta.Dune?.id, "tt-old", "the input is not mutated");

  const flagged = reconcileUnits({
    Dune: { type: "movie", id: "tt-old", source: "scan", locked: false, skipMosaic: true },
  }, {}, units);
  assert.deepEqual(flagged.meta.Dune, {
    type: "movie", id: "", source: "user", skipMosaic: true,
  }, "the exclusion stays, as on a folder that was never matched");
  assert.equal(flagged.meta.Dune?.unmatched, undefined);

  const personal = { Dune: { type: "movie" as const, id: "tt-me", source: "user" as const, locked: true } };
  const kept = reconcileUnits(personal, {}, units);
  assert.equal(kept.changed, false, "a person's folder binding keeps covering the files");
});

test("the episodes of a mixed bag keep the show a person chose for the folder, the film does not", () => {
  const units = titleUnits(["Drop/Show.S01E01.mkv", "Drop/Show.S01E02.mkv", "Drop/Heat.1995.mkv"].map(file));
  const records: Record<string, LibraryMetaRecord> = { Drop: { type: "series", id: "tt-show", source: "user", locked: true } };
  const of = (key: string) => knownTitleForUnit(unitFor(key, units), records, key)?.id;
  assert.equal(of("Drop/Show.S01E02.mkv"), "tt-show");
  assert.equal(of("Drop/Heat.1995.mkv"), undefined);
});

test("a stored file asks for the units only inside a folder of extras", async () => {
  const units = titleUnits(["Heat (1995)/Heat.mkv", "Heat (1995)/Extras/Making of.mkv"].map(file));
  const records: Record<string, LibraryMetaRecord> = { "Heat (1995)": { type: "movie", id: "tt1", source: "scan" } };
  let asked = 0;
  const of = async (key: string) => (await knownEntryForPath(key, records, () => { asked += 1; return units; }))?.record.id;
  assert.equal(await of("Heat (1995)/Heat.mkv"), "tt1");
  assert.equal(asked, 0);
  assert.equal(await of("Heat (1995)/Extras/Making of.mkv"), undefined);
  assert.equal(asked, 1);
});

test("a dismissed folder proposal becomes a cautious row for each file unit", () => {
  const units: TitleUnit[] = [
    { key: "Dune/Dune.1984.mkv", kind: "movie", relative: "Dune/Dune.1984.mkv", sampleFiles: ["Dune/Dune.1984.mkv"] },
    { key: "Dune/Dune.2021.mkv", kind: "movie", relative: "Dune/Dune.2021.mkv", sampleFiles: ["Dune/Dune.2021.mkv"] },
  ];
  const existing: LibrarySuggestion = { type: "movie", id: "tt-one", name: "Dune", score: 90, scannedAt: "2026-01-01T00:00:00.000Z" };
  const suggestions: Record<string, LibrarySuggestion> = {
    Dune: { ...scanMiss("movie", undefined, true), nfo: "abc123" },
    "Dune/Dune.1984.mkv": existing,
  };
  const next = reconcileUnits({}, suggestions, units);
  assert.ok("Dune" in next.suggestions && next.suggestions.Dune === undefined);
  assert.equal(next.suggestions["Dune/Dune.1984.mkv"]?.id, "tt-one", "a file's own proposal stays one");
  assert.equal(next.suggestions["Dune/Dune.1984.mkv"]?.reopened, true, "and is not bound by itself either");
  assert.deepEqual(next.suggestions["Dune/Dune.2021.mkv"], {
    type: "movie", id: "", name: "", score: 0, rule: MATCH_RULE_VERSION,
    reopened: true, nfo: "abc123",
  });
  assert.equal("scannedAt" in (next.suggestions["Dune/Dune.2021.mkv"] ?? {}), false);
  assert.equal(suggestions.Dune?.dismissed, true, "the input is not mutated");
});

test("every sample file of a unit resolves to that unit, not to its own path", () => {
  const files = [
    "Twilight Saga/Twilight/dmd-twilight-cd1.mkv",
    "Twilight Saga/Twilight/dmd-twilight-cd2.mkv",
    "Twilight Saga/Twilight/Twilight.2009.Deleted.Scene.mkv",
  ].map(file);
  const units = titleUnits(files);
  assert.equal(units.length, 1);
  const [unit] = units;
  assert.equal(unitFor(unit!.sampleFiles[0]!, units)?.key, unit!.key);
  assert.equal(matchKeyFor(unit!.sampleFiles[1]!, files), unit!.key, "an alternate part resolves to the film");
  assert.equal(matchKeyFor(unit!.sampleFiles[2]!, files), unit!.key, "the extra resolves to the film too");
});

test("a unique year-and-title hit auto-accepts; close years do not", () => {
  const parsed = parseMediaPath("Practical Magic");
  const hit = scoreHit(parsed, meta("Practical Magic", 1998, "movie", "tt0120794"), "movie");
  assert.ok(hit.titleSimilarity >= 0.9);
  assert.equal(autoAccept([hit])?.item.id, "tt0120794");

  const obsession = parseMediaPath("Obsession");
  const years = [1949, 1976, 2009].map((year, index) => scoreHit(obsession, meta("Obsession", year, "movie", `tt${index}`), "movie"));
  assert.equal(autoAccept(years, 2026), undefined);
  assert.equal(pickSuggestion(years)?.id, years.sort((a, b) => b.score - a.score)[0]!.item.id);
});

test("namesakes are decided by how many people know them, never by which one is newer", () => {
  const parsed = parseMediaPath("The Secret Woman");
  const hits = [
    scoreHit(parsed, meta("The Secret Woman", 2026, "movie", "tt37275992"), "movie"),
    scoreHit(parsed, meta("The Secret Woman", 1918, "movie", "tt0009595"), "movie"),
    scoreHit(parsed, meta("Secret Woman", 2023, "movie", "tt39106713"), "movie"),
  ];
  assert.equal(autoAccept(hits, 2026), undefined, "a recent release date alone is not the answer");
});

test("a namesake wins only when it is far better known than its rivals", () => {
  const parsed = parseMediaPath("Peppa Pig");
  const czech = { id: "tt-peppa-2004", type: "series", name: "Prasátko Peppa", originalTitle: "Peppa Pig", releaseInfo: "2004", voteCount: 768 };
  const empty = { id: "tt-peppa-none", type: "series", name: "Peppa Pig", voteCount: 0 };
  assert.equal(autoAccept([scoreHit(parsed, czech, "series"), scoreHit(parsed, empty, "series")])?.item.id, "tt-peppa-2004",
    "the series 768 people know beats the one nobody has voted for");

  const avatar = parseMediaPath("Avatar");
  const film = { id: "tt-avatar-2009", type: "movie", name: "Avatar", releaseInfo: "2009", voteCount: 33000 };
  const namesake = { id: "tt-avatar-2025", type: "movie", name: "नरसिंहा Avatar", releaseInfo: "2025", voteCount: 3 };
  assert.ok(scoreHit(avatar, namesake, "movie").titleSimilarity < 0.95, "a name in another script is not the name Avatar");
  assert.equal(autoAccept([scoreHit(avatar, film, "movie"), scoreHit(avatar, namesake, "movie")])?.item.id, "tt-avatar-2009");

  const close = parseMediaPath("Some Film");
  const strong = { id: "tt-strong", type: "movie", name: "Some Film", voteCount: 120 };
  const weaker = { id: "tt-weaker", type: "movie", name: "Some Film", voteCount: 40 };
  assert.equal(autoAccept([scoreHit(close, strong, "movie"), scoreHit(close, weaker, "movie")]), undefined,
    "a namesake ten times smaller than the other is not dominant enough");
});

test("a country tag tells two series of the same name apart", () => {
  const parsed = parseMediaPath("The Office (US)");
  const us = { id: "tt-us", type: "series", name: "The Office", releaseInfo: "2005", originCountry: ["US"], voteCount: 3000 };
  const gb = { id: "tt-gb", type: "series", name: "The Office", releaseInfo: "2001", originCountry: ["GB"], voteCount: 1500 };
  assert.equal(autoAccept([scoreHit(parsed, us, "series"), scoreHit(parsed, gb, "series")], undefined, { country: parsed.country })?.item.id, "tt-us");
  assert.equal(autoAccept([scoreHit(parsed, us, "series"), scoreHit(parsed, gb, "series")]), undefined,
    "without the country the two namesakes stay ambiguous");
});

test("only a production-country tag may reject the winning candidate", () => {
  const office = parseMediaPath("The Office (UK)");
  const us = { id: "tt-us", type: "series", name: "The Office", releaseInfo: "2005", originCountry: ["US"] };
  assert.equal(wrongCountry(us, office.country), true);
  assert.equal(autoAccept([scoreHit(office, us, "series")], undefined, { country: office.country }), undefined,
    "the US series is not the UK one");

  const czech = parseMediaPath("Heat (CZ)");
  assert.equal(wrongCountry(meta("Heat", 1995, "movie"), czech.country), false,
    "a language tag is not a country that rejects the film");
});

test("a year the file states penalises a candidate with no year, but does not make an exact match ambiguous", () => {
  const parsed = parseMediaPath("Heat (1995)");
  const withoutYear = scoreHit(parsed, meta("Heat", undefined, "movie", "tt-no-year"), "movie");
  assert.equal(withoutYear.score, 90);
  assert.equal(withoutYear.autoEligible, true);

  const exact = scoreHit(parsed, meta("Heat", 1995, "movie", "tt-exact"), "movie");
  assert.equal(autoAccept([exact, withoutYear])?.item.id, "tt-exact",
    "a candidate that states no year is not a rival of the one the file states");
});

test("a year written into the film name is name evidence rather than an offset", () => {
  const wonder = parseMediaPath("Wonder Woman 1984");
  const current = scoreHit(wonder, meta("Wonder Woman 1984", 2020, "movie", "tt-ww-2020"), "movie");
  assert.equal(current.yearDelta, undefined);
  assert.equal(current.score, 100);
  assert.equal(autoAccept([current])?.item.id, "tt-ww-2020");

  const other = scoreHit(wonder, meta("Wonder Woman", 2017, "movie", "tt-ww-2017"), "movie");
  assert.equal(other.yearDelta, 33);
  assert.equal(other.autoEligible, false, "the ordinary title reading still checks its year");

  const spaced = parseMediaPath("2001 A Space Odyssey");
  const odyssey = scoreHit(spaced, meta("2001: A Space Odyssey", 1968, "movie", "tt-odyssey"), "movie");
  assert.equal(odyssey.yearDelta, undefined);
  assert.equal(autoAccept([odyssey])?.item.id, "tt-odyssey");

  const matrix = scoreHit(parseMediaPath("The Matrix 1999"), meta("The Matrix", 1999, "movie", "tt-matrix"), "movie");
  assert.equal(matrix.yearDelta, 0, "the ordinary title beat its year-qualified variant");
  assert.equal(autoAccept([matrix])?.item.id, "tt-matrix");
});

test("an English name ranks a highly known localized film and preserves its part", () => {
  const parasite = parseMediaPath("Parasite");
  const known = scoreHit(parasite, {
    id: "tmdb:762504", type: "movie", name: "Parazit", originalTitle: "기생충",
    englishTitle: "Parasite", releaseInfo: "2019", voteCount: 19_000,
  }, "movie");
  const older = scoreHit(parasite, {
    id: "tmdb:11541", type: "movie", name: "Parasite", releaseInfo: "1982", voteCount: 200,
  }, "movie");
  assert.equal(autoAccept([known, older])?.item.id, "tmdb:762504");
  assert.equal(autoAccept([older])?.item.id, "tmdb:11541", "a namesake left alone still binds");

  const sequel = parseMediaPath("The Godfather Part II");
  const godfather = scoreHit(sequel, {
    id: "tmdb:240", type: "movie", name: "Kmotr II", originalTitle: "Kmotr II",
    englishTitle: "The Godfather: Part II", releaseInfo: "1974",
  }, "movie");
  assert.equal(godfather.partConflict, undefined, "the English name confirms the same installment");
  assert.equal(autoAccept([godfather])?.item.id, "tmdb:240");
});

test("a candidate's subtitle does not hide a matching head", () => {
  const parsed = parseMediaPath("Borat Subsequent Moviefilm");
  const hit = scoreHit(parsed, {
    id: "tt-borat", type: "movie", name: "Borat Subsequent Moviefilm: Delivery of Prodigious Bribe to American Regime",
  }, "movie");
  assert.equal(hit.titleSimilarity, 1);
  assert.equal(hit.sideMatch, true);
  assert.equal(autoAccept([hit]), undefined, "a name only the head explains is never bound on its own");
});

test("a candidate that is not out yet is never bound on its own", () => {
  const parsed = parseMediaPath("Some Obscure Film");
  const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const future = scoreHit(parsed, { id: "tt-future", type: "movie", name: "Some Obscure Film", released: tomorrow }, "movie");
  assert.equal(future.autoEligible, false);
  assert.equal(autoAccept([future]), undefined);
  assert.equal(pickSuggestion([future])?.id, "tt-future", "but a person may still be shown it");
});

test("a 15-point gap at score 85 auto-accepts the series", () => {
  const parsed = parseMediaPath("Father Ted");
  const show = scoreHit(parsed, meta("Father Ted", 1995, "series", "tt0111958"), "series");
  const special = scoreHit(parsed, meta("Father Ted Christmas Special", 1996, "movie", "tt012"), "series");
  assert.ok(show.score >= 85);
  assert.ok(show.score - special.score >= 15);
  assert.equal(autoAccept([show, special])?.item.id, "tt0111958");
});

test("a type mismatch is not auto-accepted", () => {
  const parsed = parseMediaPath("Brave (2012)");
  const wrong = scoreHit(parsed, meta("The Brave One", 2007, "movie", "tt"), "series");
  assert.equal(wrong.autoEligible, false);
  assert.equal(autoAccept([wrong]), undefined);
});

test("Cinemeta series releaseInfo 1995-1998 uses 1995", () => {
  const parsed = parseMediaPath("Father Ted");
  const hit = scoreHit(parsed, { id: "tt0111958", type: "series", name: "Father Ted", releaseInfo: "1995-1998" }, "series");
  assert.equal(hit.yearDelta, undefined);
  parsed.year = 1995;
  const withYear = scoreHit(parsed, { id: "tt0111958", type: "series", name: "Father Ted", releaseInfo: "1995-1998" }, "series");
  assert.equal(withYear.yearDelta, 0);
});

test("legacy libraryMeta rows are download and locked", () => {
  assert.deepEqual(viewMeta({ type: "movie", id: "tt1" }), {
    type: "movie", id: "tt1", source: "download", locked: true,
  });
  assert.equal(scanSkipReason({ type: "movie", id: "tt1" }), "bound");
  assert.equal(scanSkipReason({ type: "movie", id: "tt1", source: "scan", locked: false }), "bound");
  assert.equal(scanSkipReason({ type: "movie", id: "", source: "user", locked: true }), undefined);
  assert.equal(scanSkipReason({ type: "movie", id: "", source: "user", skipLookup: true }), "ignored");
  assert.equal(scanSkipReason(undefined), undefined);
});

test("a nameless catalog hit does not throw", () => {
  const parsed = parseMediaPath("The Secret Woman");
  const hit = scoreHit(parsed, { id: "x", type: "movie" } as MetaItem, "movie");
  assert.equal(hit.autoEligible, false);
  assert.equal(autoAccept([hit], 2026), undefined);
});

test("knownTitleOf ignores unmatch sentinels and walks parents", () => {
  const records = {
    "Father Ted": { type: "series", id: "tt0111958", name: "Father Ted", year: "1995" },
    "xxx": { type: "movie", id: "", source: "user" as const, skipLookup: true },
  };
  assert.equal(knownTitleOf("Father Ted/01 serie/01.mkv", records)?.id, "tt0111958");
  assert.equal(knownTitleOf("xxx/one.mp4", records), undefined);
  assert.equal(matchStatus("Father Ted", records), "matched");
  assert.equal(matchStatus("xxx", records), "rejected");
  assert.equal(matchStatus("orphan", records, { orphan: { type: "movie", id: "tt1", name: "Orphan", score: 90 } }), "suggested");
  assert.equal(matchStatus("missing", records), "unmatched");
});

test("unmatching one episode does not unmatch the rest of the series", () => {
  const records = {
    "Father Ted": { type: "series", id: "tt0111958", name: "Father Ted", year: "1995" },
  };
  const episode = "Father Ted/01 serie/01 - Good Luck, Father Ted.mkv";
  const other = "Father Ted/01 serie/02 - Entertaining Father Stone.avi";
  const next = unmatchAt(records, episode);
  assert.equal(knownTitleOf(episode, next), undefined);
  assert.equal(matchStatus(episode, next), "unmatched");
  assert.equal(knownTitleOf(other, next)?.id, "tt0111958");
  assert.equal(knownTitleOf("Father Ted", next)?.id, "tt0111958");
  assert.equal(unmatchAt(records, "Father Ted")["Father Ted"], undefined);
});

test("excluding a folder skips matching of its children", () => {
  const records = { Movies: { type: "movie", id: "", source: "user" as const, skipLookup: true } };
  assert.equal(lookupSkipped("Movies/Title", records), true);
  assert.equal(lookupSkipped("Movies", records), true);
  assert.equal(lookupSkipped("Other", records), false);
});

test("keeping a folder out of the mosaic covers everything below it", () => {
  const records = {
    Movies: { type: "movie", id: "", source: "user" as const, skipMosaic: true },
    "Movies/Extra": { type: "movie", id: "tt1", source: "user" as const },
  };
  assert.equal(mosaicSkipped("Movies/Extra/deep/one.mkv", records), true);
  assert.equal(mosaicSkipped("Movies", records), true);
  assert.equal(mosaicSkipped("Other", records), false);
});

test("keeping one file out of the mosaic leaves its neighbours alone", () => {
  const records = {
    Movies: { type: "movie", id: "", source: "user" as const },
    "Movies/one.mkv": { type: "movie", id: "tt1", source: "user" as const, skipMosaic: true },
  };
  assert.equal(mosaicSkipped("Movies/one.mkv", records), true);
  assert.equal(mosaicSkipped("Movies/two.mkv", records), false);
  assert.equal(mosaicSkipped("Movies", records), false);
});

test("clearing the folder flag stops covering its children and keeps their own", () => {
  const records = {
    Movies: { type: "movie", id: "", source: "user" as const, skipMosaic: true },
    "Movies/one.mkv": { type: "movie", id: "tt1", source: "user" as const, skipMosaic: true },
  };
  assert.equal(mosaicSkipped("Movies/two.mkv", records), true);
  const cleared = { ...records, Movies: { type: "movie", id: "", source: "user" as const } };
  assert.equal(mosaicSkipped("Movies/two.mkv", cleared), false);
  assert.equal(mosaicSkipped("Movies/one.mkv", cleared), true, "the child keeps its own flag");
});

test("browse meta reports the mosaic flag a key owns, not one it inherits", () => {
  const records = {
    Movies: { type: "movie", id: "", source: "user" as const, skipMosaic: true },
    "Movies/one.mkv": { type: "movie", id: "tt1", source: "user" as const, skipMosaic: true },
  };
  assert.equal(browseMeta("Movies", "Movies", records).skipMosaic, true);
  assert.equal(browseMeta("Movies/one.mkv", "one", records).skipMosaic, true);
  const inherited = { Movies: { type: "movie", id: "", source: "user" as const, skipMosaic: true } };
  assert.equal(browseMeta("Movies/one.mkv", "one", inherited).skipMosaic, undefined);
});

test("browse copy uses cached fields and a normalised catalog name", () => {
  const records = {
    "Practical Magic": { type: "movie", id: "tt1", name: "Practical Magic", year: "1998", description: "A witch." },
  };
  assert.deepEqual(browseMeta("Practical Magic", "Practical Magic", records), {
    match: "matched", year: "1998", description: "A witch.",
  });
  assert.equal(browseMeta("Practical Magic", "practical magic", records).catalogName, undefined);
  assert.equal(browseMeta("Practical Magic", "Kouzla", records).catalogName, "Practical Magic");
  assert.equal(needsBackfill({ type: "movie", id: "tt1" }), true);
  assert.equal(needsBackfill({ type: "movie", id: "tt1", name: "X", year: "1998" }), true);
  assert.equal(needsBackfill({ type: "movie", id: "tt1", name: "X", year: "1998", description: "Hi" }), false);
  assert.deepEqual(cacheFieldsFromMeta({ id: "tt1", type: "movie", name: "Film", releaseInfo: "2024", description: "Hi" }), {
    name: "Film", year: "2024", description: "Hi",
  });
});

test("a record in another language than the wanted one is stale again", () => {
  const full = { type: "movie", id: "tt1", name: "X", year: "1998", description: "Hi" };
  assert.equal(needsBackfill({ ...full, metaLanguage: "en" }, undefined, "cs"), true);
  assert.equal(needsBackfill({ ...full, metaLanguage: "en" }, undefined, "en"), false);
  assert.equal(needsBackfill(full, undefined, "cs"), true);
  assert.equal(needsBackfill(full, undefined, undefined), false);
  const hourAgo = new Date(Date.now() - 60 * 60_000).toISOString();
  assert.equal(needsBackfill({ ...full, metaLanguage: "en", backfilledAt: hourAgo }, undefined, "cs"), false);
});

test("the language of the meta is cached with the fields it filled", () => {
  assert.deepEqual(cacheFieldsFromMeta({ id: "tt1", type: "movie", name: "Film", nameLanguage: "cs" }), { name: "Film", metaLanguage: "cs" });
  assert.deepEqual(cacheFieldsFromMeta({ id: "tt1", type: "movie", name: "Film" }), { name: "Film" });
});

test("only a bound series older than the TTL needs a refresh", () => {
  const ttl = 14 * 24 * 60 * 60_000;
  const now = Date.parse("2026-06-01T00:00:00.000Z");
  const old = new Date(now - ttl - 1).toISOString();
  const fresh = new Date(now - ttl + 1).toISOString();
  assert.equal(needsRefresh({ type: "series", id: "tt1" }, ttl, now), true, "a series without a refresh date is due");
  assert.equal(needsRefresh({ type: "series", id: "tt1", refreshedAt: old }, ttl, now), true);
  assert.equal(needsRefresh({ type: "series", id: "tt1", refreshedAt: fresh }, ttl, now), false);
  assert.equal(needsRefresh({ type: "movie", id: "tt1" }, ttl, now), false, "a movie carries all it will ever carry");
  assert.equal(needsRefresh({ type: "series", id: "" }, ttl, now), false, "an id-less sentinel is not a binding");
  assert.equal(needsRefresh(undefined, ttl, now), false);
});

test("suggestions remap and drop like libraryMeta", () => {
  const suggestions = { "Foo/Bar": { type: "movie", id: "tt1", name: "Foo", score: 90 } };
  assert.deepEqual(remapKeyed(suggestions, "Foo", "Baz")["Baz/Bar"]?.id, "tt1");
  assert.deepEqual(dropKeyed(suggestions, "Foo"), {});
});

test("pendingSuggestionKeys keeps what the scan proposed and nobody confirmed", () => {
  const records = {
    "Films/Heat": { type: "movie", id: "tt0113277" },
    "Films/Ignored": { type: "movie", id: "", source: "user" as const, skipLookup: true },
  };
  const suggestions = {
    "Films/Heat": { type: "movie", id: "tt0113277", name: "Heat", score: 92 },
    "Films/Ignored": { type: "movie", id: "tt0118688", name: "Batman & Robin", score: 80 },
    "Films/Ronin": { type: "movie", id: "tt0122690", name: "Ronin", score: 88 },
    "Films/Nothing": { type: "movie", id: "", name: "", score: 0 },
  };

  assert.deepEqual(pendingSuggestionKeys(records, suggestions), ["Films/Ronin"]);
});

const seriesMeta = (): MetaItem => ({
  id: "tt1", type: "series", name: "Father Ted", description: "A priest.",
  videos: [
    { season: 1, episode: 1, name: "Good Luck", overview: "The parochial house.", released: "1995-04-21", thumbnail: "https://art/1.jpg" },
    { season: 1, episode: 2, name: "Entertaining Father", overview: "A visitor.", released: "1995-04-28" },
  ],
});

test("episode rows are read out of the series meta", () => {
  const rows = episodesFromMeta(seriesMeta());
  assert.deepEqual(rows[episodeKey("series", "tt1", 1, 1)], {
    season: 1, episode: 1, name: "Good Luck", description: "The parochial house.",
    released: "1995-04-21", thumbnail: "https://art/1.jpg",
  });
  assert.equal(rows[episodeKey("series", "tt1", 1, 2)]?.thumbnail, undefined);
  assert.deepEqual(episodesFromMeta({ id: "tt1", type: "series", name: "X" }), {});
});

test("episode numbering comes from the file name, then from the season folder", () => {
  assert.deepEqual(episodeNumberOf("Ted/Ted.S01E02.mkv"), { season: 1, episode: 2 });
  assert.deepEqual(episodeNumberOf("Ted/Ted 1x03.mkv"), { season: 1, episode: 3 });
  assert.deepEqual(episodeNumberOf("Ted/Serie 2/04 - Nazev.mkv"), { season: 2, episode: 4 });
  assert.equal(episodeNumberOf("Film (2024)/Film.mkv"), undefined);
  assert.deepEqual(episodeNumberOf("Ted/anything.mkv", { type: "series", id: "tt1", season: 3, episode: 7 }), { season: 3, episode: 7 });
});

test("each episode of a bound series gets its own copy, never the series plot", () => {
  const records = { Ted: { type: "series", id: "tt1", name: "Father Ted", year: "1995", description: "A priest." } };
  const episodes = episodesFromMeta(seriesMeta());
  const first = browseMeta("Ted/Ted.S01E01.mkv", "Ted.S01E01", records, {}, episodes);
  const second = browseMeta("Ted/Ted.S01E02.mkv", "Ted.S01E02", records, {}, episodes);
  assert.equal(first.description, "The parochial house.");
  assert.equal(second.description, "A visitor.");
  assert.equal(first.catalogName, "Good Luck");
  assert.equal(first.year, "1995");
  assert.deepEqual([first.season, first.episode], [1, 1]);
  // An episode nobody cached says nothing rather than repeating the series plot.
  const unknown = browseMeta("Ted/Ted.S09E09.mkv", "Ted.S09E09", records, {}, episodes);
  assert.equal(unknown.description, undefined);
  assert.equal(unknown.match, "matched");
  // The series folder itself still carries it.
  assert.equal(browseMeta("Ted", "Ted", records, {}, episodes).description, "A priest.");
  // And so does no season folder under it.
  assert.equal(browseMeta("Ted/Serie 1", "Serie 1", records, {}, episodes).description, undefined);
});

test("a file bound to one episode wins over the numbering in its name", () => {
  const key = "Ted/whatever.mkv";
  const records = {
    Ted: { type: "series", id: "tt1", name: "Father Ted" },
    [key]: { type: "series", id: "tt1", source: "user" as const, season: 1, episode: 2 },
  };
  const view = browseMeta(key, "whatever", records, {}, episodesFromMeta(seriesMeta()));
  assert.equal(view.description, "A visitor.");
  assert.deepEqual([view.season, view.episode], [1, 2]);
});

test("unmatching a file inside a matched folder leaves a sentinel, not the parent binding", () => {
  const key = "Ted/a.mkv";
  const records = {
    Ted: { type: "series", id: "tt1" },
    [key]: { type: "series", id: "tt2", source: "user" as const },
  };
  const next = unmatchAt(records, key);
  assert.equal(next[key]?.id, "");
  assert.equal(knownTitleOf(key, next), undefined);
  assert.equal(knownTitleOf("Ted/b.mkv", next)?.id, "tt1");
  // Exclusion from matching survives the unmatch.
  const excluded = unmatchAt({ ...records, [key]: { type: "movie", id: "tt2", skipLookup: true } }, key);
  assert.equal(excluded[key]?.skipLookup, true);
});

test("unmatching the last binding of a unit remembers a dismissal under its key", () => {
  const unit: TitleUnit = {
    key: "Heat", kind: "movie", relative: "Heat", sampleFiles: ["Heat/Heat.mkv"], nfoFiles: ["Heat/movie.nfo"],
  };
  const suggestions: Record<string, LibrarySuggestion> = { other: scanMiss("movie") };
  const bound = { Heat: { type: "movie", id: "tt0113277", source: "user" as const } };
  const remembered = rememberUnmatch(bound, {}, suggestions, unit, "abc123");
  assert.equal(suggestions.Heat, undefined, "the input is not changed");
  assert.equal(remembered.Heat?.dismissed, true);
  assert.equal(remembered.Heat?.nfo, "abc123");
  assert.equal(remembered.other, suggestions.other);

  assert.equal(rememberUnmatch(bound, bound, suggestions, unit, "abc123"), suggestions,
    "a binding left on the unit keeps the old proposal state");
  const episode = { "Heat/Heat.mkv": bound.Heat };
  assert.equal(rememberUnmatch(episode, {}, suggestions, unit), suggestions,
    "a title that had no match of its own was not turned down");
});

test("a weak hit is no suggestion and a fruitless search is remembered", () => {
  const parsed = parseMediaPath("Nazev filmu (2024)");
  const weak = pickSuggestion([scoreHit(parsed, { id: "tt9", type: "movie", name: "Something else entirely" })]);
  assert.equal(weak, undefined);
  const miss = scanMiss("movie");
  assert.equal(scannedRecently(miss), true);
  assert.equal(scannedRecently(miss, 1, Date.now() + 10), false);
  assert.equal(scannedRecently(undefined), false);
  assert.equal(matchStatus("Foo", {}, { Foo: miss }), "unmatched");
  assert.equal(suggestionFor("Foo", { Foo: miss }), undefined);
  const real = { type: "movie", id: "tt1", name: "Film", score: 90 };
  assert.equal(matchStatus("Foo/a.mkv", {}, { Foo: real }), "suggested");
  assert.deepEqual(browseMeta("Foo/a.mkv", "a", {}, { Foo: real }).suggestion, real);
});

test("a description is cut on a word boundary and a finished backfill holds", () => {
  const long = `${"slovo ".repeat(400)}konec`;
  const stored = cacheFieldsFromMeta({ id: "tt1", type: "movie", name: "Film", description: long }).description!;
  assert.ok(stored.length <= 1201);
  assert.ok(stored.endsWith("…"));
  assert.equal(stored.includes("slov…"), false);
  assert.equal(clipText("kratky popis", 100), "kratky popis");
  const at = new Date().toISOString();
  assert.equal(needsBackfill({ type: "movie", id: "tt1", backfilledAt: at }), false);
  assert.equal(needsBackfill({ type: "movie", id: "tt1", backfilledAt: "2000-01-01T00:00:00.000Z" }), true);
  assert.equal(needsEpisodes({ type: "series", id: "tt1" }, { season: 1, episode: 1 }, {}), true);
  assert.equal(needsEpisodes({ type: "series", id: "tt1" }, { season: 1, episode: 1 }, episodesFromMeta(seriesMeta())), false);
  assert.equal(needsEpisodes({ type: "movie", id: "tt1" }, undefined, {}), false);
});

const join = (...parts: string[]) => parts.join("/");

test("a moved file takes the title it inherited from the folder it leaves", () => {
  const meta = { "Přátelé": { type: "series", id: "tt0108778", source: "user" as const, locked: true, name: "Přátelé" } };
  const from = join("Přátelé", "01.mkv");
  const to = join("xxx", "01.mkv");
  const pinned = pinInherited(meta, {}, from, to);
  assert.deepEqual(pinned.meta[from], meta["Přátelé"], "the binding becomes the file's own before the move");
  const moved = remapKeyed(pinned.meta, from, to);
  assert.equal(knownTitleOf(to, moved)?.id, "tt0108778");
});

test("a move inside the matched folder does not pin anything", () => {
  const meta = { "Přátelé": { type: "series", id: "tt0108778", source: "user" as const } };
  const from = join("Přátelé", "01 serie", "01.mkv");
  const to = join("Přátelé", "01.mkv");
  assert.deepEqual(pinInherited(meta, {}, from, to).meta, meta, "the folder still covers the new path");
});

test("the destination's title does not take over a moved item", () => {
  const meta = {
    "Přátelé": { type: "series", id: "tt0108778", source: "user" as const },
    "Filmy": { type: "movie", id: "tt0111161", source: "user" as const },
  };
  const from = join("Přátelé", "01.mkv");
  const to = join("Filmy", "01.mkv");
  const moved = remapKeyed(pinInherited(meta, {}, from, to).meta, from, to);
  assert.equal(knownTitleOf(to, moved)?.id, "tt0108778", "its own row wins over the folder it lands in");
  assert.equal(knownTitleOf(join("Filmy", "jiný.mkv"), moved)?.id, "tt0111161", "the neighbours keep the folder's title");
});

test("a suggestion and a switched-off lookup travel with the item too", () => {
  const meta = { "Ignorované": { type: "movie", id: "", source: "user" as const, skipLookup: true } };
  const suggestions = { "Ignorované": { type: "movie", id: "tt1", name: "Něco", score: 80, at: "2026-01-01T00:00:00.000Z" } };
  const from = join("Ignorované", "klip.mkv");
  const to = join("xxx", "klip.mkv");
  const pinned = pinInherited(meta, suggestions, from, to);
  assert.equal(pinned.meta[from]?.skipLookup, true);
  assert.equal(lookupSkipped(to, remapKeyed(pinned.meta, from, to)), true);
  assert.equal(suggestionFor(to, remapKeyed(pinned.suggestions, from, to))?.id, "tt1");
});

test("an item kept out of the mosaic takes the flag from the folder it leaves", () => {
  const meta = { "Skryté": { type: "movie", id: "", source: "user" as const, skipMosaic: true } };
  const from = join("Skryté", "klip.mkv");
  const to = join("xxx", "klip.mkv");
  const pinned = pinInherited(meta, {}, from, to);
  assert.equal(pinned.meta[from]?.skipMosaic, true);
  assert.equal(mosaicSkipped(to, remapKeyed(pinned.meta, from, to)), true);
});

test("an unmatched item inherits nothing and stays unmatched where it lands", () => {
  const meta = { "Filmy": { type: "movie", id: "tt0111161", source: "user" as const } };
  const from = "volný.mkv";
  const to = join("Filmy", "volný.mkv");
  const pinned = pinInherited(meta, {}, from, to);
  assert.deepEqual(pinned.meta, meta, "nothing covered it, so nothing is pinned");
});

test("browse meta says how many pictures a title's gallery holds, and nothing where it holds none", () => {
  const withGallery = {
    "Movies/one.mkv": {
      type: "movie", id: "tt1", source: "download" as const,
      gallery: [{ kind: "poster" as const, shape: "poster" as const }, { kind: "still" as const, shape: "wide" as const }],
    },
  };
  assert.equal(browseMeta("Movies/one.mkv", "one", withGallery).gallery, 2);
  const without = { "Movies/one.mkv": { type: "movie", id: "tt1", source: "download" as const } };
  assert.equal(browseMeta("Movies/one.mkv", "one", without).gallery, undefined);
  // A title bound through its folder does not lend its gallery to the files inside it: the
  // pictures are stored under the key that owns them.
  const folder = { Movies: { type: "movie", id: "tt1", source: "download" as const, gallery: [{ kind: "logo" as const, shape: "wide" as const }] } };
  assert.equal(browseMeta("Movies/one.mkv", "one", folder).gallery, undefined);
});

/** A hit built by hand, for the branches no amount of real title text reaches. */
const rawHit = (id: string, name: string, score: number, titleSimilarity = 1, autoEligible = true, yearDelta?: number) =>
  ({ item: { id, type: "movie", name } as MetaItem, score, titleSimilarity, autoEligible, ...(yearDelta != null ? { yearDelta } : {}) });

test("a proposal says why a high score still wants a look", () => {
  // The Avengers: one exact name and a sequel the score already separates. The file names no
  // year, so there is no year to check and nothing else to explain.
  const parsed = parseMediaPath("Avengers");
  const avengers = scoreHit(parsed, meta("The Avengers", 2012, "movie", "tt0848228"), "movie");
  const ultron = scoreHit(parsed, meta("Avengers: Age of Ultron", 2015, "movie", "tt2395427"), "movie");
  assert.equal(avengers.score, 100);
  const proposal = pickSuggestion([avengers, ultron]);
  assert.equal(proposal?.id, "tt0848228");
  assert.equal(proposal?.reason, undefined, "a missing file year is not a year to check");

  const ambiguous = pickSuggestion([rawHit("tt1", "Avengers", 100), rawHit("tt2", "Avengers Assemble", 96, 0.95)]);
  assert.equal(ambiguous?.reason, "ambiguous");

  const settled = parseMediaPath("Practical Magic (1998)");
  const exact = scoreHit(settled, meta("Practical Magic", 1998, "movie", "tt0120794"), "movie");
  assert.equal(pickSuggestion([exact])?.reason, undefined, "nothing to explain when the year agrees");

  // A year the file states and the candidate disagrees with is the one real year conflict.
  const offByOne = parseMediaPath("Heat (1996)");
  const previous = scoreHit(offByOne, meta("Heat", 1995, "movie", "tt0113277"), "movie");
  assert.equal(pickSuggestion([previous])?.reason, "year");
});

test("the displayed title similarity is independent of the year-adjusted ranking score", () => {
  const parsed = parseMediaPath("Heat (1996)");
  const oneYearOff = scoreHit(parsed, meta("Heat", 1995, "movie", "tt0113277"), "movie");
  const proposal = pickSuggestion([oneYearOff]);
  assert.equal(proposal?.score, 90, "the existing ranking still applies its year penalty");
  assert.equal(proposal?.titleSimilarity, 100, "the UI can report the name-only percentage accurately");
});

test("a proposal carries the candidate's own poster and nothing when it has none", () => {
  const parsed = parseMediaPath("Flashdance (1983)");
  const withPoster = scoreHit(parsed, { id: "tt0085549", type: "movie", name: "Flashdance", releaseInfo: "1983", poster: "https://art/f.jpg" }, "movie");
  assert.equal(pickSuggestion([withPoster])?.poster, "https://art/f.jpg");
  const without = scoreHit(parsed, meta("Flashdance", 1983, "movie", "tt0085549"), "movie");
  assert.equal("poster" in (pickSuggestion([without]) ?? {}), false);
});

test("a wrong-type or strongly conflicting-year candidate is not offered as a safe match", () => {
  const parsed = parseMediaPath("Brave (2012)");
  const wrong = scoreHit(parsed, meta("Brave", 2012, "movie", "tt1217209"), "series");
  assert.equal(pickSuggestion([wrong]), undefined);
  const farOff = scoreHit(parsed, meta("Brave", 1930, "movie", "tt0000001"), "movie");
  assert.equal(farOff.autoEligible, false);
  assert.equal(pickSuggestion([farOff]), undefined);
});

test("a correction of an unlocked automatic binding is a pending key, an ordinary one is not", () => {
  const records = {
    "Films/Ronin": { type: "movie", id: "tt0122690", source: "scan" as const, locked: false },
    "Films/User": { type: "movie", id: "tt-user", source: "user" as const },
    "Films/Locked": { type: "movie", id: "tt-locked", source: "scan" as const, locked: true },
    "Films/Heat": { type: "movie", id: "tt0113277", source: "scan" as const, locked: false },
  };
  const suggestions = {
    "Films/Ronin": { type: "movie", id: "tt1111111", name: "Ronin", score: 95, reason: "correction" as const, replacesId: "tt0122690", replacesName: "Ronin (old)" },
    "Films/User": { type: "movie", id: "tt2", name: "User pick", score: 90, reason: "correction" as const, replacesId: "tt-user" },
    "Films/Locked": { type: "movie", id: "tt3", name: "Locked pick", score: 90, reason: "correction" as const, replacesId: "tt-locked" },
    "Films/Heat": { type: "movie", id: "tt0113277", name: "Heat", score: 92 },
  };

  assert.deepEqual(pendingSuggestionKeys(records, suggestions), ["Films/Ronin"]);
});

test("a finished scan drops the proposals whose title unit is gone or is owned by a series", () => {
  const units: TitleUnit[] = [
    { key: "lib_aaaaaaaa/Films/Ronin", kind: "movie", relative: "Films/Ronin", sampleFiles: [] },
    { key: "lib_aaaaaaaa/Shows/Ted", kind: "series", relative: "Shows/Ted", sampleFiles: [] },
  ];
  const suggestions: Record<string, LibrarySuggestion> = {
    "lib_aaaaaaaa/Films/Ronin": { type: "movie", id: "tt0122690", name: "Ronin", score: 88 },
    "lib_aaaaaaaa/Films/Removed": { type: "movie", id: "tt999", name: "Removed", score: 99 },
    "lib_aaaaaaaa/Shows/Ted/01.mkv": { type: "series", id: "tt0111958", name: "Father Ted", score: 91 },
    // A film's own file may carry its own proposal on purpose, so a movie unit leaves it alone.
    "lib_aaaaaaaa/Films/Ronin/copy.mkv": { type: "movie", id: "tt0122690", name: "Ronin", score: 88 },
    // A library that is away keeps everything it remembers.
    "lib_bbbbbbbb/Films/Gone": { type: "movie", id: "tt1", name: "Gone", score: 90 },
  };

  assert.deepEqual(
    staleSuggestionKeys(suggestions, units, new Set(["lib_aaaaaaaa"])),
    ["lib_aaaaaaaa/Films/Removed", "lib_aaaaaaaa/Shows/Ted/01.mkv"],
  );
  assert.deepEqual(
    staleSuggestionKeys(suggestions, [], new Set(["lib_aaaaaaaa", "lib_bbbbbbbb"])).sort(),
    ["lib_aaaaaaaa/Films/Removed", "lib_aaaaaaaa/Films/Ronin", "lib_aaaaaaaa/Films/Ronin/copy.mkv", "lib_aaaaaaaa/Shows/Ted/01.mkv", "lib_bbbbbbbb/Films/Gone"],
    "the scan speaks about a library it can reach, and about nothing else",
  );
});

test("the prune drops the rows strictly inside a series unit, and a movie unit keeps its own", () => {
  const units: TitleUnit[] = [
    { key: "lib_aaaaaaaa/Shows/Ted", kind: "series", relative: "Shows/Ted", sampleFiles: [] },
    { key: "lib_aaaaaaaa/Films/Ronin", kind: "movie", relative: "Films/Ronin", sampleFiles: [] },
  ];
  const here = new Set(["lib_aaaaaaaa"]);
  const suggestions: Record<string, LibrarySuggestion> = {
    "lib_aaaaaaaa/Shows/Ted": { type: "series", id: "tt2", name: "Ted", score: 90 },
    "lib_aaaaaaaa/Shows/Ted/01 serie/01.mkv": { type: "series", id: "tt2", name: "Ted", score: 90 },
    "lib_aaaaaaaa/Films/Ronin": { type: "movie", id: "tt1", name: "Ronin", score: 90 },
    "lib_aaaaaaaa/Films/Ronin/copy.mkv": { type: "movie", id: "tt1", name: "Ronin", score: 90 },
  };
  assert.deepEqual(staleSuggestionKeys(suggestions, units, here), ["lib_aaaaaaaa/Shows/Ted/01 serie/01.mkv"],
    "the series unit's own proposal stays, its episodes' do not, and a film's own file does");

  const meta: Record<string, LibraryMetaRecord> = {
    "lib_aaaaaaaa/Shows/Ted": { type: "series", id: "tt2", source: "scan", locked: false },
    "lib_aaaaaaaa/Shows/Ted/01 serie": { type: "series", id: "tt2", source: "scan", locked: false },
    "lib_aaaaaaaa/Shows/Ted/01 serie/01.mkv": { type: "series", id: "tt2" },
    "lib_aaaaaaaa/Shows/Ted/01 serie/02.mkv": { type: "series", id: "tt2", source: "scan", locked: true },
    "lib_aaaaaaaa/Shows/Ted/01 serie/03.mkv": { type: "series", id: "tt2", source: "user" },
    "lib_aaaaaaaa/Films/Ronin/copy.mkv": { type: "movie", id: "tt1", source: "scan", locked: false },
  };
  assert.deepEqual(staleScanRecordKeys(meta, units, here), ["lib_aaaaaaaa/Shows/Ted/01 serie"],
    "only the unlocked automatic rows inside the series go");

  const file = (relative: string): FoundFile => ({ relative, size: 1, modified: "2026-01-01T00:00:00.000Z" });
  const row = (id: string): LibraryMetaRecord => ({ type: "movie", id, source: "scan", locked: false });
  const split = titleUnits(["Dune/Dune.1984.mkv", "Dune/Dune.2021.mkv", "Numbers/01-One.mkv", "Numbers/02-Two.mkv"].map((name) => file(`lib_aaaaaaaa/${name}`)));
  assert.deepEqual(
    staleScanRecordKeys({ "lib_aaaaaaaa/Dune": row("tt1"), "lib_aaaaaaaa/Numbers": row("tt2"), "lib_aaaaaaaa/Gone": row("tt3") }, split, here),
    [], "split folders are reconciled before the run instead of by final pruning");
});

test("an unbound series keeps automatic episode rows until the show itself is bound", () => {
  const units: TitleUnit[] = [
    { key: "lib_aaaaaaaa/Drop/Show", kind: "series", relative: "Drop/Show", sampleFiles: [] },
  ];
  const here = new Set(["lib_aaaaaaaa"]);
  const episode: LibraryMetaRecord = { type: "series", id: "tt-show", source: "scan", locked: false };
  assert.deepEqual(staleScanRecordKeys({ "lib_aaaaaaaa/Drop/Show/S01E01.mkv": episode }, units, here), []);
  assert.deepEqual(staleScanRecordKeys({
    "lib_aaaaaaaa/Drop/Show": { type: "series", id: "tt-show", source: "scan", locked: false },
    "lib_aaaaaaaa/Drop/Show/S01E01.mkv": episode,
  }, units, here), ["lib_aaaaaaaa/Drop/Show/S01E01.mkv"]);
  assert.deepEqual(staleScanRecordKeys({
    "lib_aaaaaaaa/Drop": { type: "series", id: "tt-show", source: "user" },
    "lib_aaaaaaaa/Drop/Show/S01E01.mkv": episode,
  }, units, here), ["lib_aaaaaaaa/Drop/Show/S01E01.mkv"], "an ancestor binding covers the show");
});

test("binding a folder drops the automatic records inside it and keeps a person's", () => {
  const records: Record<string, LibraryMetaRecord> = {
    "Shows/Ted": { type: "series", id: "tt1", source: "scan", locked: false },
    "Shows/Ted/01 serie": { type: "series", id: "tt1", source: "scan", locked: false },
    "Shows/Ted/01 serie/01.mkv": { type: "series", id: "tt1", source: "scan", locked: false },
    "Shows/Ted/01 serie/02.mkv": { type: "series", id: "tt9", source: "user", locked: true },
    "Shows/Ted/03 serie": { type: "series", id: "tt2", source: "user" },
    "Films/Ronin": { type: "movie", id: "tt3", source: "scan", locked: false },
  };
  assert.deepEqual(
    Object.keys(dropAutomaticInside(records, "Shows/Ted")).sort(),
    ["Films/Ronin", "Shows/Ted", "Shows/Ted/01 serie/02.mkv", "Shows/Ted/03 serie"],
  );
});

test("a candidate is judged on its original title as well as its localized one", () => {
  const czech = parseMediaPath("Sirotcinec");
  const localized = scoreHit(czech, { id: "tt1", type: "movie", name: "The Orphanage", originalTitle: "El Orfanato" }, "movie");
  const original = scoreHit(czech, { id: "tt2", type: "movie", name: "Sedm statečných", originalTitle: "Sirotčinec" }, "movie");
  assert.ok(localized.score < 60, "no phrase in common is no evidence, so the row is not even a proposal");
  assert.equal(pickSuggestion([localized]), undefined);
  assert.ok(original.titleSimilarity >= 0.9, "the original title carries the match");
  assert.equal(autoAccept([original])?.item.id, "tt2");
});

test("a token coincidence is not title evidence", () => {
  const wallE = parseMediaPath("WALL-E");
  const wallGame = scoreHit(wallE, meta("Eton Wall Game", 2017, "movie", "tt1"), "movie");
  assert.ok(wallGame.score < 60, "a shared word is not title evidence");
  assert.equal(pickSuggestion([wallGame]), undefined, "WALL-E is not Eton Wall Game");
  const real = scoreHit(wallE, meta("WALL-E", 2008, "movie", "tt0910970"), "movie");
  assert.equal(autoAccept([real])?.item.id, "tt0910970");

  const orphanage = parseMediaPath("Sirotčinec");
  assert.equal(pickSuggestion([scoreHit(orphanage, meta("Semi-Pro", 2008, "movie", "tt2"), "movie")]), undefined);
});

test("a name written with and without its space is the same words", () => {
  const spaced = parseMediaPath("Amazing Spiderman");
  const film = scoreHit(spaced, meta("The Amazing Spider-Man", 2012, "movie", "tt-spider"), "movie");
  assert.equal(film.titleSimilarity, 1, "one space does not make two names");
  assert.equal(autoAccept([film])?.item.id, "tt-spider");
  const sequel = scoreHit(spaced, meta("The Amazing Spider-Man 2", 2014, "movie", "tt-spider-2"), "movie");
  assert.equal(sequel.partConflict, true, "the sequel is a different film, not another spelling");
});

test("sequel and part markers are evidence, and a conflict is never auto-accepted", () => {
  const partOne = parseMediaPath("Second Film Part 1");
  const partTwo = scoreHit(partOne, meta("Second Film Part 2", 2004, "movie", "tt2"), "movie");
  assert.equal(partTwo.partConflict, true);
  assert.equal(partTwo.autoEligible, false);
  assert.equal(autoAccept([partTwo]), undefined, "a different part is a different film");
  assert.equal(pickSuggestion([partTwo])?.reason, "part");
  const rockyThree = scoreHit(parseMediaPath("Rocky 3"), meta("Rocky III", 1976, "movie", "tt-rocky-3"), "movie");
  assert.equal(rockyThree.partConflict, undefined, "Arabic and Roman numerals identify the same installment");
  assert.equal(partSignature("Saw 3", true), partSignature("Saw III", true));

  const whole = parseMediaPath("Second Film");
  const sequel = scoreHit(whole, meta("Second Film 2", 2006, "movie", "tt3"), "movie");
  assert.equal(sequel.partConflict, true);
  const first = scoreHit(whole, meta("Second Film", 2004, "movie", "tt1"), "movie");
  assert.equal(first.partConflict, undefined);
  assert.equal(autoAccept([first, sequel])?.item.id, "tt1");
});

test("the whole name is scored, so a localized title meets its own spelling", () => {
  const hit = scoreHit(
    parseMediaPath("lib_a/Alita - Bojový Anděl"),
    { id: "tt-alita", type: "movie", name: "Alita: Bojový anděl", originalTitle: "Alita: Battle Angel", releaseInfo: "2019" },
    "movie",
  );
  assert.ok(hit.titleSimilarity >= 0.95, `expected a near-exact name, got ${hit.titleSimilarity}`);
  assert.ok(hit.score >= 95, `expected a high score, got ${hit.score}`);
  assert.equal(hit.autoEligible, true, "the whole title won the comparison, not a weaker half");
});

test("the name cut out of a bilingual title is only a half", () => {
  const parsed = parseUnit(only(["Alita - Bojový Anděl/Alita - Bojový Anděl.mkv"]));
  const short = scoreHit(parsed, meta("Alita", 2019, "movie", "tt-short"), "movie");
  assert.equal(short.sideMatch, true);
  assert.equal(autoAccept([short]), undefined, "the half alone does not bind a film named just Alita");

  const full = scoreHit(parsed, {
    id: "tt-alita", type: "movie", name: "Alita: Bojový anděl", originalTitle: "Alita: Battle Angel", releaseInfo: "2019",
  }, "movie");
  assert.equal(autoAccept([full])?.item.id, "tt-alita", "both halves still name the whole film");
});

test("files inside a folder can contradict the candidate year or installment", () => {
  const heat = only(["Heat (1995)/Heat.2021.mkv"]);
  const heat1995 = againstFiles(heat, scoreHit(parseUnit(heat), meta("Heat", 1995, "movie", "tt-1995"), "movie"));
  assert.equal(heat1995.fileConflict, "year");
  assert.equal(heat1995.autoEligible, false);
  assert.equal(pickSuggestion([heat1995])?.reason, "year");
  const heat2021 = againstFiles(heat, scoreHit(parseUnit(heat), meta("Heat", 2021, "movie", "tt-2021"), "movie"));
  assert.equal(autoAccept([heat1995, heat2021]), undefined, "neither year can bind the self-contradicting folder");

  const rocky = only(["Rocky/Rocky.II.mkv"]);
  const rockyOne = againstFiles(rocky, scoreHit(parseUnit(rocky), meta("Rocky", 1976, "movie", "tt-rocky"), "movie"));
  assert.equal(rockyOne.fileConflict, "part");
  assert.equal(autoAccept([rockyOne]), undefined);
  assert.equal(pickSuggestion([rockyOne])?.reason, "part");

  const dune = titleUnits(["Dune/Dune.1984.mkv", "Dune/Dune.2021.mkv"].map(file));
  assert.equal(dune.length, 2, "two Dune films are separate title units");
  for (const [unit, year, id] of [[dune[0]!, 1984, "tt-dune-old"], [dune[1]!, 2021, "tt-dune-new"]] as const) {
    const hit = scoreHit(parseUnit(unit), meta("Dune", year, "movie", id), "movie");
    assert.equal(againstFiles(unit, hit), hit);
    assert.equal(autoAccept([hit])?.item.id, id, "each file binds its own Dune film");
  }
});

test("a lone letter among release words is no installment", () => {
  const unit: TitleUnit = { key: "Danska divka", kind: "movie", relative: "Danska divka", sampleFiles: ["Danska divka/Danska-divka-2015-tit-cz-v-obraze.avi"] };
  const hit = scoreHit(parseUnit(unit), { id: "tt0810819", type: "movie", name: "Dánská dívka", releaseInfo: "2015" }, "movie");
  assert.equal(againstFiles(unit, hit), hit);
});

test("a file named differently from its folder and CD halves do not create conflicts", () => {
  const iceAge = only(["Doba ledova 4/Ice.Age.Continental.Drift.mkv"]);
  const iceAgeHit = scoreHit(parseUnit(iceAge), {
    id: "tt-ice-age", type: "movie", name: "Ice Age: Continental Drift", originalTitle: "Doba ledova 4", releaseInfo: "2012",
  }, "movie");
  assert.equal(againstFiles(iceAge, iceAgeHit), iceAgeHit);
  assert.equal(autoAccept([againstFiles(iceAge, iceAgeHit)])?.item.id, "tt-ice-age");

  const saw = only(["Saw III/Saw.III.CD1.avi", "Saw III/Saw.III.CD2.avi"]);
  const sawHit = scoreHit(parseUnit(saw), meta("Saw III", 2006, "movie", "tt-saw-3"), "movie");
  assert.equal(againstFiles(saw, sawHit), sawHit);
  assert.equal(autoAccept([againstFiles(saw, sawHit)])?.item.id, "tt-saw-3");
});

test("a file's yearTitle agrees with the candidate that carries that year in its name", () => {
  const unit: TitleUnit = {
    key: "Wonder Woman", kind: "movie", relative: "Wonder Woman",
    sampleFiles: ["Wonder Woman/Wonder.Woman.1984.mkv"],
  };
  const named = scoreHit(parseMediaPath("Wonder Woman"), meta("Wonder Woman 1984", 2020, "movie", "tt-ww-1984"), "movie");
  assert.equal(againstFiles(unit, named), named);

  const plain = scoreHit(parseMediaPath("Wonder Woman"), meta("Wonder Woman", 2020, "movie", "tt-ww"), "movie");
  const checked = againstFiles(unit, plain);
  assert.equal(checked.fileConflict, "year");
  assert.equal(checked.autoEligible, false);
});

test("a localized name that states the part is agreement, not a conflict", () => {
  assert.equal(partSignature("Doba ledová 4: Země v pohybu", true), "part:4");
  const hit = scoreHit(
    parseMediaPath("lib_a/Ice Age 4"),
    { id: "tt-ice-age-4", type: "movie", name: "Doba ledová 4: Země v pohybu", originalTitle: "Ice Age: Continental Drift", releaseInfo: "2012" },
    "movie",
  );
  assert.equal(hit.partConflict, undefined, "one name that states part four is enough to agree");
});

test("a part a candidate's localized name states is agreement even when the file writes no marker", () => {
  const hotel3 = scoreHit(
    parseMediaPath("Hotel Transylvania 3 Summer Vacation"),
    { id: "tt-ht3", type: "movie", name: "Hotel Transylvánie 3: Příšerózní dovolená", originalTitle: "Hotel Transylvania 3: Summer Vacation", releaseInfo: "2018" },
    "movie",
  );
  assert.equal(hotel3.partConflict, undefined, "the file names part three without a marker");
  assert.equal(autoAccept([hotel3])?.item.id, "tt-ht3");

  const hotel4 = scoreHit(
    parseMediaPath("Hotel Transylvania 4 Transformania"),
    { id: "tt-ht4", type: "movie", name: "Hotel Transylvánie 4: Transformánie", originalTitle: "Hotel Transylvania: Transformania", releaseInfo: "2022" },
    "movie",
  );
  assert.equal(hotel4.partConflict, undefined, "the localized name states part four, the original does not");
});

test("a number glued to a 3D copy still names the part the file is", () => {
  const hit = scoreHit(
    parseMediaPath("Jackass 3D"),
    { id: "tt-3d", type: "movie", name: "Jackass 3", originalTitle: "Jackass 3D", releaseInfo: "2010" },
    "movie",
  );
  assert.equal(hit.partConflict, undefined, "the 3D copy is part three, not a different film");
  assert.equal(hit.titleSimilarity, 1, "the original title carries the name");
  assert.equal(autoAccept([hit])?.item.id, "tt-3d");
});

test("a candidate that states a part the file itself does not is a conflict", () => {
  const sequel = scoreHit(
    parseMediaPath("Alvin a Chipmunkove"),
    { id: "tt-alvin-2", type: "movie", name: "Alvin a Chipmunkové 2", originalTitle: "Alvin and the Chipmunks: The Squeakquel", releaseInfo: "2009" },
    "movie",
  );
  assert.equal(sequel.partConflict, true, "the file names no part, the candidate is the sequel");
  assert.equal(sequel.autoEligible, false);

  const nuts = scoreHit(
    parseMediaPath("Ice Age 4"),
    { id: "tt-nuts", type: "movie", name: "Ice Age: No Time for Nuts 4-D", originalTitle: "Ice Age: No Time for Nuts 4-D" },
    "movie",
  );
  assert.equal(nuts.partConflict, true, "a number welded into a word is not the part the file states");
  assert.equal(nuts.autoEligible, false);
});

test("a half of a spaced name may identify, but never binds on its own", () => {
  const hit = scoreHit(
    parseMediaPath("Star Wars - The Empire Strikes Back"),
    meta("Star Wars", 1977, "movie", "tt0076759"),
    "movie",
  );
  assert.equal(hit.titleSimilarity, 1, "the half matches the candidate exactly");
  assert.equal(hit.sideMatch, true, "a weaker half of the name is never enough to bind");
  assert.equal(autoAccept([hit]), undefined);
  assert.equal(pickSuggestion([hit])?.id, "tt0076759", "but it can still be proposed");
});

test("both halves of a bilingual name naming one candidate are not a weaker half", () => {
  const cases: Array<[string, MetaItem]> = [
    ["Blockers - Kazisuci", { id: "tt-blockers", type: "movie", name: "Kazišuci", originalTitle: "Blockers", releaseInfo: "2018" }],
    ["Na hrane zitrka - Edge of Tomorrow", { id: "tt1631867", type: "movie", name: "Na hraně zítřka", originalTitle: "Edge of Tomorrow", releaseInfo: "2014" }],
    ["Dum kouzel - The House of Magic", { id: "tt-magic", type: "movie", name: "Dům kouzel", originalTitle: "The House of Magic", releaseInfo: "2013" }],
    ["Zustan se mnou - If I Stay", { id: "tt-stay", type: "movie", name: "Zůstaň se mnou", originalTitle: "If I Stay", releaseInfo: "2014" }],
  ];
  for (const [name, candidate] of cases) {
    const hit = scoreHit(parseMediaPath(name), candidate, "movie");
    assert.equal(hit.sideMatch, undefined, `${name}: each half names the one candidate`);
    assert.equal(autoAccept([hit])?.item.id, candidate.id, `${name} is bound`);
  }

  // The other half names nothing the candidate knows, so one half of the name is all there is.
  const starWars = scoreHit(parseMediaPath("Star Wars - The Empire Strikes Back"), meta("Star Wars", 1977, "movie", "tt0076759"), "movie");
  assert.equal(starWars.sideMatch, true);
  assert.equal(autoAccept([starWars]), undefined);
});

test("a folder misspelt but named by its file is the film inside it", () => {
  const only = (files: string[]) => titleUnits(files.map(file))[0]!;
  const sherlock = scoreHit(
    parseUnit(only(["Sherlock Holomes/Sherlock Holmes 2009 720p BRRip.mp4"])),
    meta("Sherlock Holmes", 2009, "movie", "tt0988045"),
    "movie",
  );
  assert.equal(sherlock.sideMatch, undefined, "the folder and the file spell the one name");
  assert.equal(autoAccept([sherlock])?.item.id, "tt0988045");

  const hanebni = scoreHit(
    parseUnit(only(["Hanební parchanti/Hanebný pancharti.mkv"])),
    { id: "tt0361748", type: "movie", name: "Hanebný pancharti", originalTitle: "Inglourious Basterds", releaseInfo: "2009" },
    "movie",
  );
  assert.equal(hanebni.sideMatch, undefined, "two letters off is still the folder's own name");
  assert.equal(autoAccept([hanebni])?.item.id, "tt0361748");

  // A folder naming something else is not the film the file names, however well they each score.
  const obsession = scoreHit(
    parseUnit(only(["Obsession/The.Voices.2014.mkv"])),
    meta("The Voices", 2014, "movie", "tt1567437"),
    "movie",
  );
  assert.equal(obsession.sideMatch, true);
  assert.equal(autoAccept([obsession]), undefined);
});

test("a whole-name match wins a tie with the head or the half of a longer name", () => {
  const toyStory = scoreHit(
    parseMediaPath("Toy Story 3"),
    { id: "tt-ts3", type: "movie", name: "Toy Story 3: Příběh hraček", originalTitle: "Toy Story 3", releaseInfo: "2010" },
    "movie",
  );
  assert.equal(toyStory.sideMatch, undefined, "the original title carries the whole name");
  assert.equal(toyStory.titleSimilarity, 1);
  assert.equal(autoAccept([toyStory])?.item.id, "tt-ts3");

  const pulp = scoreHit(parseMediaPath("Pulp Fiction"), {
    id: "tt0110912", type: "movie", name: "Pulp Fiction", releaseInfo: "1994", voteCount: 28000,
  }, "movie");
  const facts = scoreHit(parseMediaPath("Pulp Fiction"), {
    id: "tt-facts", type: "movie", name: "Pulp Fiction: The Facts", releaseInfo: "1994", voteCount: 5,
  }, "movie");
  assert.equal(facts.sideMatch, true, "the head of the longer name is only half of it");
  assert.equal(autoAccept([pulp, facts])?.item.id, "tt0110912", "a namesake nobody watched is no rival of it");
});

test("a part is agreed with the name that states one, whichever name it is", () => {
  // The localized name numbers the sequel; the original states no part at all.
  const trolls = scoreHit(
    parseMediaPath("Trolls Band Together"),
    { id: "tt-trolls-3", type: "movie", name: "Trollové 3", originalTitle: "Trolls Band Together", releaseInfo: "2023" },
    "movie",
  );
  assert.equal(trolls.partConflict, undefined, "the name the file matched states no part");
  assert.equal(autoAccept([trolls])?.item.id, "tt-trolls-3");

  // The first film of a name is seldom numbered, so a lone "I" beside no number is no conflict.
  const transformers = scoreHit(parseMediaPath("Transformers I"), meta("Transformers", 2007, "movie", "tt0418279"), "movie");
  assert.equal(transformers.partConflict, undefined);
  assert.equal(autoAccept([transformers])?.item.id, "tt0418279");
});

test("a missing year on both sides leans on the name alone", () => {
  const parsed = parseMediaPath("Some Obscure Film");
  const hit = scoreHit(parsed, { id: "tt9", type: "movie", name: "Some Obscure Film" }, "movie");
  assert.equal(hit.yearDelta, undefined);
  assert.equal(hit.score, 100);
  assert.equal(autoAccept([hit])?.item.id, "tt9");
});

test("a Czech part marker is read, and two parts stay two films", () => {
  assert.notEqual(partSignature("Nymfomanka - část 1"), "", "the Czech word for a part is a part marker");
  assert.equal(partSignature("Nymfomanka díl 3"), partSignature("Nymfomanka cast 3"), "the plain spelling counts too");
  assert.notEqual(partSignature("Nymfomanka - část 1"), partSignature("Nymfomanka, část II"), "the two halves carry different markers");

  const first = parseMediaPath("Nymfomanka - část 1");
  const second = scoreHit(first, meta("Nymfomanka, část II.", 2009, "movie", "tt-part-2"), "movie");
  assert.equal(second.partConflict, true, "the two halves are not one film");
  assert.equal(second.autoEligible, false);
  assert.equal(autoAccept([second]), undefined);
  assert.equal(pickSuggestion([second])?.reason, "part");
});

test("same-title remakes stay a proposal: their ambiguity names them, a lone exact title says nothing", () => {
  // The Dictator, 1940 and 2012, and the file never wrote a year down.
  const parsed = parseMediaPath("Diktátor");
  const hits = [
    scoreHit(parsed, meta("Diktátor", 1940, "movie", "tt-old"), "movie"),
    scoreHit(parsed, meta("Diktátor", 2012, "movie", "tt-new"), "movie"),
  ];
  assert.equal(autoAccept(hits, 2026), undefined, "two same-name remakes are not bound on their own");
  const proposal = pickSuggestion(hits);
  assert.equal(proposal?.reason, "ambiguous", "the missing year is not itself the reason");
  assert.equal(proposal?.titleSimilarity, 100, "the number beside the row stays name-only");
  const named = [proposal?.id, ...(proposal?.alternatives ?? []).map((item) => item.id)].sort();
  assert.deepEqual(named, ["tt-new", "tt-old"], "both remakes are named");

  // A lone exact title with no year on either side is not a review item at all.
  const lone = parseMediaPath("Some Obscure Film");
  const only = scoreHit(lone, { id: "tt9", type: "movie", name: "Some Obscure Film" }, "movie");
  assert.equal(pickSuggestion([only])?.reason, undefined);
  assert.equal(pickSuggestion([only])?.id, "tt9");
});

test("an ambiguous proposal carries its competing candidates, bounded and without payloads", () => {
  const parsed = parseMediaPath("Avengers");
  const hits = [
    scoreHit(parsed, meta("The Avengers", 2012, "movie", "tt0848228"), "movie"),
    scoreHit(parsed, meta("Avengers: Age of Ultron", 2015, "movie", "tt2395427"), "movie"),
    scoreHit(parsed, meta("Avengers: Endgame", 2019, "movie", "tt4154796"), "movie"),
  ];
  const proposal = pickSuggestion(hits)!;
  assert.ok(proposal.alternatives?.length, "the competing identities are named");
  const allowed = new Set(["type", "id", "name", "year", "score", "titleSimilarity"]);
  for (const alternative of proposal.alternatives ?? []) {
    for (const key of Object.keys(alternative)) {
      assert.ok(allowed.has(key), `${key} is not part of a bounded alternative`);
    }
    assert.equal("poster" in alternative, false, "no image address is persisted");
  }
  assert.ok((proposal.alternatives?.length ?? 0) <= 3, "the list stays bounded");
});

test("a suggestion carries the rule version and a stale one asks to be re-evaluated", () => {
  const parsed = parseMediaPath("Practical Magic (1998)");
  const proposal = pickSuggestion([scoreHit(parsed, meta("Practical Magic", 1998, "movie", "tt0120794"), "movie")])!;
  assert.equal(proposal.rule, MATCH_RULE_VERSION);
  assert.equal(needsReevaluation(proposal), false);
  assert.equal(needsReevaluation({ ...proposal, rule: MATCH_RULE_VERSION - 1 }), true);
  assert.equal(needsReevaluation({ ...proposal, rule: undefined }), true, "a row from before the field existed is stale");
  assert.equal(needsReevaluation(scanMiss("movie")), false, "a fresh miss is current");
  assert.equal(needsReevaluation({ ...scanMiss("movie"), rule: MATCH_RULE_VERSION - 1 }), true);
  assert.equal(needsReevaluation(scanMiss("movie", undefined, true)), false, "a dismissal is never stale");
  assert.equal(needsReevaluation(undefined), false);
});

test("a collection mosaic shows one poster per distinct film identity", () => {
  const entries = [
    { key: "lib/Films/A", meta: { type: "movie", id: "tt1" } },
    { key: "lib/Films/A-copy", meta: { type: "movie", id: "tt1" } },
    { key: "lib/Films/B", meta: { type: "movie", id: "tt2" } },
    { key: "lib/Films/Loose", meta: undefined },
    { key: "lib/Films/Loose" },
    { key: "lib/Films/C", meta: { type: "movie", id: "tt3" } },
    { key: "lib/Films/D", meta: { type: "movie", id: "tt4" } },
  ];
  assert.deepEqual(mosaicIdentities(entries, 5).map((entry) => entry.key), [
    "lib/Films/A", "lib/Films/B", "lib/Films/Loose", "lib/Films/C", "lib/Films/D",
  ]);
});

test("a folder mosaic names each distinct film once, honours the exclusion flag, and skips a series", () => {
  const files = [
    "lib_00000001/Collection/Heat (1995).mkv",
    "lib_00000001/Collection/Heat (1995) 1080p.mkv",
    "lib_00000001/Collection/Ronin (1998).mkv",
    "lib_00000001/Series/Season 1/Show S01E01.mkv",
  ].map(file);
  const units = titleUnits(files);
  const records = {
    "lib_00000001/Collection/Heat (1995).mkv": { type: "movie", id: "tt-heat", source: "scan" as const },
    "lib_00000001/Collection/Heat (1995) 1080p.mkv": { type: "movie", id: "tt-heat", source: "scan" as const },
    "lib_00000001/Collection/Ronin (1998).mkv": { type: "movie", id: "tt-ronin", source: "scan" as const },
  };
  const collection = folderMosaicUnits(units, "lib_00000001/Collection", records, {}, 5);
  assert.equal(collection.length, 2, "the two encodes of Heat are one identity, Ronin is the other");
  assert.deepEqual(collection.map((unit) => records[unit.key as keyof typeof records]?.id).sort(), ["tt-heat", "tt-ronin"]);
  assert.deepEqual(folderMosaicUnits(units, "lib_00000001/Series", records, {}, 5), [], "a series is not a movie mosaic");

  const hidden = { ...records, "lib_00000001/Collection/Ronin (1998).mkv": { type: "movie", id: "tt-ronin", source: "scan" as const, skipMosaic: true } };
  assert.equal(folderMosaicUnits(units, "lib_00000001/Collection", hidden, {}, 5).length, 1, "a film kept out of the mosaic is left out");
});

test("a collection binding does not replace identities of loose movies inside it", () => {
  const files = [
    "lib/Whisper Man/Whisper Man.mkv",
    "lib/Whisper Man/Whisper Man 1080p.mkv",
    "lib/Whisper Man/Harry Potter and the Sorcerer's Stone.mp4",
  ].map(file);
  const units = titleUnits(files);
  const records = {
    "lib/Whisper Man": { type: "movie", id: "tt-whisper", source: "scan" as const },
  };
  const harry = units.find((unit) => unit.key.endsWith("Harry Potter and the Sorcerer's Stone.mp4"))!;
  const whisper = units.find((unit) => parseUnit(unit).title === "Whisper Man")!;
  assert.equal(knownTitleForUnit(whisper, records)?.id, "tt-whisper", "a title-named folder retains its binding for same-title copies");
  assert.equal(knownTitleForUnit(harry, records)?.id, undefined, "a differently named loose file does not inherit the collection binding");
  assert.equal(browseMeta(harry.key, "Harry Potter", records, {}, {}, harry).match, "unmatched",
    "a file row shows its own matching state instead of the collection's metadata");
  const folder = browseMeta("lib/Whisper Man", "Whisper Man", records, {}, {}, undefined, true);
  assert.equal(folder.match, "unmatched", "a mosaic folder does not present its stale parent binding as the collection's identity");
  assert.equal(folder.description, undefined);
  const posters = folderMosaicUnits(units, "lib/Whisper Man", records);
  assert.deepEqual(posters.map((unit) => knownTitleForUnit(unit, records)?.id ?? unit.key), ["tt-whisper", harry.key],
    "alternate encodes collapse to one poster while the distinct unmatched film remains its own tile");
});

test("a file in a folder unit answers with its own binding, its own proposal and its own key", () => {
  const files = ["Heat/Heat.mkv", "Heat/Heat (2).mkv"].map(file);
  const [unit] = titleUnits(files);
  assert.equal(unit!.key, "Heat", "the two encodes are one unit at the folder");
  const child: LibraryMetaRecord = { type: "movie", id: "tt-ronin", source: "user", name: "Ronin", year: "1998" };
  const records: Record<string, LibraryMetaRecord> = {
    Heat: { type: "movie", id: "tt-heat", source: "user", name: "Heat", year: "1995" },
    "Heat/Heat.mkv": child,
  };

  assert.deepEqual(knownEntryForUnit(unit, records, "Heat/Heat.mkv"), { key: "Heat/Heat.mkv", record: child },
    "the key that supplied the file's binding is kept, not swapped for the folder's");
  assert.equal(knownTitleForUnit(unit, records, "Heat/Heat (2).mkv")?.id, "tt-heat", "a sibling still inherits the folder");

  const row = browseMeta("Heat/Heat.mkv", "Heat.mkv", records, {}, {}, unit);
  assert.equal(row.match, "matched");
  assert.equal(row.catalogName, "Ronin", "the file's own binding describes the row");
  assert.equal(row.year, "1998");
  assert.equal(browseMeta("Heat/Heat (2).mkv", "Heat (2).mkv", records, {}, {}, unit).year, "1995", "the sibling stays Heat");

  // A sentinel on one file keeps the folder's binding away from that file alone.
  const unmatched: Record<string, LibraryMetaRecord> = {
    ...records,
    "Heat/Heat.mkv": { type: "movie", id: "", source: "user" },
  };
  assert.equal(knownEntryForUnit(unit, unmatched, "Heat/Heat.mkv"), undefined, "an unmatched file stays unmatched");
  assert.equal(knownTitleForUnit(unit, unmatched, "Heat/Heat (2).mkv")?.id, "tt-heat", "and only that file comes loose");
  assert.equal(browseMeta("Heat/Heat.mkv", "Heat.mkv", unmatched, {}, {}, unit).match, "unmatched");
});

test("a file's own proposal beats the folder unit's, and its absence falls back to the folder", () => {
  const files = ["Heat/Heat.mkv", "Heat/Heat (2).mkv"].map(file);
  const [unit] = titleUnits(files);
  const suggestions = {
    Heat: { type: "movie", id: "tt-folder", name: "Heat", score: 90 },
    "Heat/Heat.mkv": { type: "movie", id: "tt-child", name: "Ronin", score: 88 },
  };
  assert.equal(suggestionForUnit(unit, suggestions, "Heat/Heat.mkv")?.id, "tt-child", "the file's own proposal comes first");
  assert.equal(suggestionForUnit(unit, suggestions, "Heat/Heat (2).mkv")?.id, "tt-folder", "a sibling keeps the unit's proposal");
  assert.equal(suggestionForUnit(unit, suggestions)?.id, "tt-folder", "a caller without a concrete file reads the unit");
  assert.equal(browseMeta("Heat/Heat.mkv", "Heat.mkv", {}, suggestions, {}, unit).suggestion?.id, "tt-child");
});

test("Arabic and Roman spellings of one installment are one name, different ones a conflict", () => {
  const rocky = scoreHit(parseMediaPath("Rocky 3"), meta("Rocky III", 1976, "movie", "tt-rocky-3"), "movie");
  assert.equal(rocky.partConflict, undefined, "the same installment in two spellings is no conflict");
  assert.equal(rocky.titleSimilarity, 1, "and it does not cost name similarity");
  assert.equal(autoAccept([rocky])?.item.id, "tt-rocky-3");

  const saw = scoreHit(parseMediaPath("Saw 3"), meta("Saw III", 2006, "movie", "tt-saw-3"), "movie");
  assert.equal(saw.titleSimilarity, 1);
  assert.equal(pickSuggestion([saw])?.id, "tt-saw-3");
  assert.equal(pickSuggestion([saw])?.reason, undefined, "an agreeing installment has nothing to explain");

  const next = scoreHit(parseMediaPath("Saw 3"), meta("Saw IV", 2007, "movie", "tt-saw-4"), "movie");
  assert.equal(next.partConflict, true, "another installment is another film");
  assert.equal(next.autoEligible, false);
  assert.equal(pickSuggestion([next])?.reason, "part");
});

test("a release or edition tag behind the installment number is not a part conflict", () => {
  const imax = parseMediaPath("Saw III IMAX.mkv");
  const hit = scoreHit(imax, meta("Saw III", 2006, "movie", "tt-saw-3"), "movie");
  assert.equal(hit.partConflict, undefined, "IMAX says how the copy was made, not which film it is");
  assert.equal(hit.titleSimilarity, 1, "the tag does not push the two names apart");
  assert.equal(autoAccept([hit])?.item.id, "tt-saw-3");

  const cut = scoreHit(parseMediaPath("Saw III Director's Cut.mkv"), meta("Saw III", 2006, "movie", "tt-saw-3"), "movie");
  assert.equal(cut.partConflict, undefined, "an apostrophe in the tag does not invent a part either");
  assert.equal(cut.titleSimilarity, 1);
});

test("a CD half of a named installment is the film, not a conflict", () => {
  const hit = scoreHit(parseMediaPath("Saw III CD1.mkv"), meta("Saw III", 2006, "movie", "tt-saw-3"), "movie");
  assert.equal(hit.partConflict, undefined, "the first half of part three is part three");
  assert.equal(hit.titleSimilarity, 1, "the half costs the name nothing");
  assert.equal(autoAccept([hit])?.item.id, "tt-saw-3");

  const apollo = scoreHit(parseMediaPath("Apollo 13 CD1.mkv"), meta("Apollo 13", 1995, "movie", "tt-apollo"), "movie");
  assert.equal(apollo.partConflict, undefined);
  assert.equal(apollo.titleSimilarity, 1, "the number before the segment is the title's, not a second installment");
  assert.equal(titlePartConflict("Saw III CD1", "Saw III"), false);
  assert.equal(titlePartConflict("Saw III CD1", "Saw IV"), true, "but the next installment is still another film");
});

test("one installment written two ways is one film in a folder, and a different one is not", () => {
  const unitsFor = (names: string[]) => titleUnits(names.map((name) => file(`Shelf/${name}`))).map((unit) => unit.key).sort();

  assert.deepEqual(unitsFor(["Saw 3.mkv", "Saw III.mkv"]), ["Shelf"], "the two spellings of one installment are one film");
  assert.deepEqual(unitsFor(["Rocky 3.mkv", "Rocky III.mkv"]), ["Shelf"]);
  assert.deepEqual(unitsFor(["Saw Part 3.mkv", "Saw 3.mkv"]), ["Shelf"], "a spelled-out marker and the bare number agree");
  assert.deepEqual(unitsFor(["Saw III CD1.mkv", "Saw 3 CD2.mkv"]), ["Shelf"], "the CD halves of one installment stay one film");
  assert.deepEqual(unitsFor(["Saw III.mkv", "Saw 3 1080p.mkv"]), ["Shelf"], "an encode of the same installment is no second film");

  assert.deepEqual(unitsFor(["Saw.mkv", "Saw III.mkv"]), ["Shelf/Saw III.mkv", "Shelf/Saw.mkv"], "the bare title is a film of its own");
  assert.deepEqual(unitsFor(["Saw III.mkv", "Saw IV.mkv"]), ["Shelf/Saw III.mkv", "Shelf/Saw IV.mkv"], "installment three is not installment four");
  assert.deepEqual(unitsFor(["Godfather.mkv", "Godfather Part II.mkv"]), ["Shelf/Godfather Part II.mkv", "Shelf/Godfather.mkv"], "a spelled-out sequel is another film");
});

test("a file kept out of matching or the mosaic keeps the title its folder gave it", () => {
  const files = ["Heat/Heat.mkv", "Heat/Heat (2).mkv"].map(file);
  const [unit] = titleUnits(files);
  const records: Record<string, LibraryMetaRecord> = {
    Heat: { type: "movie", id: "tt-heat", source: "user", locked: true, name: "Heat", year: "1995", description: "A crew." },
    "Heat/Heat.mkv": { type: "movie", id: "", source: "user", skipLookup: true },
    "Heat/Heat (2).mkv": { type: "movie", id: "", source: "user", skipMosaic: true },
  };

  for (const child of ["Heat/Heat.mkv", "Heat/Heat (2).mkv"]) {
    const entry = knownEntryForUnit(unit, records, child);
    assert.equal(entry?.key, "Heat", "the folder is still the key that names the file");
    assert.equal(entry?.record.id, "tt-heat");
    assert.equal(fileMayUseFolderArtwork(child, entry?.record.type, entry?.key), true, "so the folder's picture still fits it");
    const row = browseMeta(child, posixBase(child), records, {}, {}, unit);
    assert.equal(row.match, "matched", "an exclusion is not an unmatch");
    assert.equal(row.year, "1995");
    assert.equal(row.catalogName, "Heat");
  }
  assert.equal(browseMeta("Heat/Heat.mkv", "Heat.mkv", records, {}, {}, unit).skipLookup, true, "the row still says it is kept out of matching");
  assert.equal(browseMeta("Heat/Heat (2).mkv", "Heat (2).mkv", records, {}, {}, unit).skipMosaic, true);
  assert.equal(lookupSkipped("Heat/Heat.mkv", records), true);
  assert.equal(mosaicSkipped("Heat/Heat (2).mkv", records), true);
  assert.equal(lookupSkipped("Heat", records), false, "the folder itself is not excluded");
});

test("a flagged episode of a series keeps its series, its episode and its exclusion", () => {
  const episode = "Ted/Serie 1/02 - Nazev.mkv";
  const records: Record<string, LibraryMetaRecord> = {
    Ted: { type: "series", id: "tt1", name: "Father Ted", year: "1995", description: "A priest." },
    [episode]: { type: "series", id: "", source: "user", skipMosaic: true },
  };
  const unit: TitleUnit = { key: "Ted", kind: "series", relative: "Ted", sampleFiles: [episode] };
  const episodes = episodesFromMeta(seriesMeta());

  const view = browseMeta(episode, "02 - Nazev.mkv", records, {}, episodes, unit);
  assert.equal(view.match, "matched");
  assert.deepEqual([view.season, view.episode], [1, 2], "the episode chips stay");
  assert.equal(view.description, "A visitor.");
  assert.equal(view.catalogName, "Entertaining Father");
  assert.equal(view.skipMosaic, true);

  const unmatched = browseMeta(episode, "02 - Nazev.mkv", unmatchAt(records, episode), {}, episodes, unit);
  assert.equal(unmatched.match, "unmatched", "an unmatch still comes loose from the series");
});

test("a flag on a child leaves the binding where it lives, and never releases an unmatch", () => {
  const [unit] = titleUnits([file("Heat/Heat.mkv")]);
  const records: Record<string, LibraryMetaRecord> = {
    Heat: { type: "movie", id: "tt-heat", source: "user", locked: true, name: "Heat", year: "1995" },
  };

  const flagged = withSkipFlag(records, "Heat/Heat.mkv", "skipLookup", true);
  assert.deepEqual(flagged["Heat/Heat.mkv"], { type: "movie", id: "", source: "user", skipLookup: true },
    "the flag says nothing about which film the file is, so the row carries no identity of its own");
  assert.equal(knownTitleForUnit(unit, flagged, "Heat/Heat.mkv")?.id, "tt-heat", "and the folder still names it");
  assert.equal(browseMeta("Heat/Heat.mkv", "Heat.mkv", flagged, {}, {}, unit).match, "matched");
  assert.deepEqual(withSkipFlag(flagged, "Heat/Heat.mkv", "skipLookup", false), records, "taking the flag off leaves the row as it was");

  const sentinel = unmatchAt(records, "Heat/Heat.mkv");
  assert.equal(sentinel["Heat/Heat.mkv"]?.unmatched, true, "an unmatch says so out loud");
  assert.equal(knownEntryForUnit(unit, sentinel, "Heat/Heat.mkv"), undefined, "and only the marker takes the binding away");
  const flaggedSentinel = withSkipFlag(sentinel, "Heat/Heat.mkv", "skipMosaic", true);
  assert.equal(flaggedSentinel["Heat/Heat.mkv"]?.unmatched, true, "a flag on an unmatched file keeps it unmatched");
  assert.equal(flaggedSentinel["Heat/Heat.mkv"]?.skipMosaic, true);
  assert.equal(knownEntryForUnit(unit, flaggedSentinel, "Heat/Heat.mkv"), undefined);
  const cleared = withSkipFlag(flaggedSentinel, "Heat/Heat.mkv", "skipMosaic", false);
  assert.equal(cleared["Heat/Heat.mkv"]?.unmatched, true, "and taking the flag off does not release it");
  assert.equal(knownTitleForUnit(unit, cleared, "Heat/Heat.mkv"), undefined);
});

test("adding a flag to a legacy unmatch sentinel keeps it from inheriting", () => {
  const unit: TitleUnit = { key: "Heat", kind: "movie", relative: "Heat", sampleFiles: ["Heat/Heat.mkv"] };
  const records: Record<string, LibraryMetaRecord> = {
    Heat: { type: "movie", id: "tt-heat", source: "user", name: "Heat" },
    "Heat/Heat.mkv": { type: "movie", id: "", source: "user" },
  };

  const flagged = withSkipFlag(records, "Heat/Heat.mkv", "skipLookup", true);
  assert.equal(flagged["Heat/Heat.mkv"]?.unmatched, true);
  assert.equal(knownTitleForUnit(unit, flagged, "Heat/Heat.mkv"), undefined);

  const moved = pinInherited({
    Destination: { type: "movie", id: "tt-destination", source: "user" },
    Movies: { type: "movie", id: "", source: "user", skipLookup: true },
    "Movies/Film.mkv": { type: "movie", id: "", source: "user" },
  }, {}, "Movies/Film.mkv", "Destination/Film.mkv");
  assert.equal(moved.meta["Movies/Film.mkv"]?.unmatched, true, "pinning a legacy sentinel keeps its meaning");
  assert.equal(knownTitleOf("Destination/Film.mkv", {
    Destination: { type: "movie", id: "tt-destination", source: "user" },
    "Destination/Film.mkv": moved.meta["Movies/Film.mkv"]!,
  }), undefined, "the next folder cannot claim the moved file");
});

test("clearing a flag preserves a legacy unmatch sentinel but removes a legacy exclusion", () => {
  const unit: TitleUnit = { key: "Heat", kind: "movie", relative: "Heat", sampleFiles: ["Heat/Heat.mkv"] };
  const records: Record<string, LibraryMetaRecord> = {
    Heat: { type: "movie", id: "tt-heat", source: "user" },
    "Heat/Heat.mkv": { type: "movie", id: "", source: "user" },
  };

  const unmatched = withSkipFlag(records, "Heat/Heat.mkv", "skipLookup", false);
  assert.ok(unmatched["Heat/Heat.mkv"], "a legacy sentinel remains stored even when this flag was never present");
  assert.equal(knownTitleForUnit(unit, unmatched, "Heat/Heat.mkv"), undefined);

  const exclusion = { ...records, "Heat/Heat.mkv": { type: "movie" as const, id: "", source: "user" as const, skipLookup: true } };
  const included = withSkipFlag(exclusion, "Heat/Heat.mkv", "skipLookup", false);
  assert.equal(included["Heat/Heat.mkv"], undefined, "a flag-only record is removed when its last flag is cleared");
  assert.equal(knownTitleForUnit(unit, included, "Heat/Heat.mkv")?.id, "tt-heat", "the cleared exclusion still inherits the folder");
});

test("unitFor answers the same from its index as from a pass over every unit", () => {
  const unit = (key: string, sampleFiles: string[] = []) => ({ key, kind: "movie", sampleFiles } as unknown as Parameters<typeof unitFor>[1][number]);
  const linear = (relative: string, units: Parameters<typeof unitFor>[1]) => {
    const sampled = units.find((item) => item.key === relative || item.sampleFiles.includes(relative));
    if (sampled) return sampled;
    return units.filter((item) => isPathWithin(relative, item.key)).sort((a, b) => b.key.length - a.key.length)[0];
  };
  const units = [
    unit("Films"),
    unit("Films/Alien (1979)", ["Films/Alien (1979)/Alien.mkv", "Films/Alien (1979)/Extras/Trailer.mkv"]),
    unit("Films/Alien (1979)/Extras"),
    unit("Films/Alien (1979)", ["Films/Alien (1979)/Duplicate.mkv"]),
    unit("Loose.mkv", ["Loose.mkv"]),
    unit("Shows/Dark", ["Shows/Dark/S01/Dark.S01E01.mkv"]),
  ];
  const paths = [
    "Films", "Films/Alien (1979)", "Films/Alien (1979)/Alien.mkv", "Films/Alien (1979)/Extras/Trailer.mkv",
    "Films/Alien (1979)/Extras/Other.mkv", "Films/Alien (1979)/Duplicate.mkv", "Films/Other.mkv", "Loose.mkv",
    "Shows/Dark/S01/Dark.S01E02.mkv", "Shows/Darker/x.mkv", "Elsewhere/x.mkv", "Film", "",
  ];
  // Twice over: the first call on an array scans it, later ones answer from the index.
  for (let round = 0; round < 3; round += 1) {
    for (const relative of paths) assert.equal(unitFor(relative, units), linear(relative, units), `${relative} (round ${round})`);
  }
});

test("a folder's mosaic units are the same from the folder index as from a pass over every unit", () => {
  const unit = (key: string, kind = "movie") => ({ key, kind, sampleFiles: [key] } as unknown as Parameters<typeof folderMosaicUnits>[0][number]);
  const units = [
    unit("Films/A.mkv"), unit("Films/Sub/B.mkv"), unit("Films/Sub/C (2001)"), unit("Films/Show", "series"),
    unit("Filmsy/D.mkv"), unit("Films/E.mkv"), unit("Films/F.mkv"), unit("Films/G.mkv"), unit("Other/H.mkv"),
  ];
  const fresh = () => [...units];
  for (const folder of ["Films", "Films/Sub", "Filmsy", "Other", "Nowhere", "Films/A.mkv"]) {
    const once = folderMosaicUnits(fresh(), folder, {}, {}, 5).map((item) => item.key);
    // The same list asked again answers from its index.
    const list = fresh();
    folderMosaicUnits(list, folder, {}, {}, 5);
    for (let round = 0; round < 2; round += 1) {
      assert.deepEqual(folderMosaicUnits(list, folder, {}, {}, 5).map((item) => item.key), once, `${folder} (round ${round})`);
    }
  }
});

test("the stale rows of a finished scan are the same from the units' keys as from a pass over every unit", () => {
  const unit = (key: string, kind: string) => ({ key, kind, sampleFiles: [] } as unknown as TitleUnit);
  const units = [
    unit("lib_aaaaaaaa/Shows/Dark", "series"), unit("lib_aaaaaaaa/Shows/Ted/", "series"),
    unit("lib_aaaaaaaa/Films/Alien (1979)", "movie"), unit("lib_aaaaaaaa/Films/Loose.mkv", "movie"),
    unit("lib_aaaaaaaa/Films", "movie"), unit("lib_bbbbbbbb/Show", "series"),
  ];
  const keys = [
    "lib_aaaaaaaa/Shows/Dark", "lib_aaaaaaaa/Shows/Dark/S01", "lib_aaaaaaaa/Shows/Dark/S01/E01.mkv",
    "lib_aaaaaaaa/Shows/Darker/E01.mkv", "lib_aaaaaaaa/Shows/Ted/", "lib_aaaaaaaa/Shows/Ted//x.mkv",
    "lib_aaaaaaaa/Shows/Ted/01 serie", "lib_aaaaaaaa/Films/Alien (1979)/Alien.mkv", "lib_aaaaaaaa/Films/Loose.mkv",
    "lib_aaaaaaaa/Elsewhere/x.mkv", "lib_aaaaaaaa/Shows", "lib_bbbbbbbb/Show/S01/E01.mkv", "lib_cccccccc/Show/x.mkv",
  ];
  const insideSeries = (key: string) => units.some((item) => item.kind === "series" && item.key !== key && isPathWithin(key, item.key));
  const here = new Set(["lib_aaaaaaaa", "lib_bbbbbbbb"]);
  const reachable = (key: string) => here.has(key.slice(0, 12));
  const suggestions = Object.fromEntries(keys.map((key) => [key, {} as unknown as LibrarySuggestion]));
  assert.deepEqual(
    staleSuggestionKeys(suggestions, units, here),
    keys.filter((key) => reachable(key) && (insideSeries(key) || !units.some((item) => isPathWithin(key, item.key)))),
  );
  const meta = Object.fromEntries(keys.map((key) => [key, { type: "series", id: "tt1", source: "scan" } as LibraryMetaRecord]));
  const bound = units.filter((item) => item.kind === "series" && knownTitleOf(item.key, meta)?.id);
  assert.deepEqual(staleScanRecordKeys(meta, units, here), keys.filter((key) =>
    reachable(key) && bound.some((item) => item.key !== key && isPathWithin(key, item.key))));
});

test("a dismissed loose episode leaves the show of its folder a proposal", () => {
  const units = titleUnits(["Blue/Blue.S01E01.mkv", "Blue/Blue.S01E02.mkv"].map(file));
  const rows = { "Blue/Blue.S01E01.mkv": scanMiss("series", undefined, true) };
  assert.equal(reconcileUnits({}, rows, units).suggestions.Blue?.reopened, true);
  const bound: Record<string, LibraryMetaRecord> = { Blue: { type: "series", id: "tt1", source: "scan" } };
  assert.equal(reconcileUnits(bound, rows, units).changed, false);
});

test("the automatic match of a folder that was split does not cover its episodes", () => {
  const units = titleUnits(["Drop/Blue.S01E01.mkv", "Drop/Blue.S01E02.mkv", "Drop/Heat.1995.mkv"].map(file));
  const records: Record<string, LibraryMetaRecord> = { Drop: { type: "series", id: "tt-red", source: "scan", locked: false } };
  assert.equal(knownTitleForUnit(unitFor("Drop/Blue.S01E01.mkv", units), records, "Drop/Blue.S01E01.mkv"), undefined);
});

test("one episode in a folder called Extras is a show beside the film", () => {
  const units = titleUnits(["Heat/Heat.1995.mkv", "Heat/Extras/Extras.S01E01.mkv"].map(file));
  assert.deepEqual(units.map((unit) => unit.kind).sort(), ["movie", "series"]);
  assert.equal(unitFor("Heat/Heat.1995.mkv", units)?.kind, "movie");
});

test("an automatic episode row stays below a show folder bound as a film", () => {
  const units: TitleUnit[] = [{ key: "lib_aaaaaaaa/Heat", kind: "series", relative: "lib_aaaaaaaa/Heat", sampleFiles: ["lib_aaaaaaaa/Heat/a.S01E01.mkv"] }];
  const records: Record<string, LibraryMetaRecord> = {
    "lib_aaaaaaaa/Heat": { type: "movie", id: "tt1", source: "scan" },
    "lib_aaaaaaaa/Heat/a.S01E01.mkv": { type: "series", id: "tt2", source: "scan" },
  };
  assert.deepEqual(staleScanRecordKeys(records, units, new Set(["lib_aaaaaaaa"])), []);
});

test("an id behind the episode number is read", () => {
  const name = "Blue.S01E02.Pilot.{imdb-tt1234567}.mkv";
  assert.equal(parseUnit({ key: name, kind: "series", relative: name, sampleFiles: [name] }).providerHints?.imdb, "tt1234567");
});
