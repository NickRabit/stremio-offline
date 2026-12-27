import assert from "node:assert/strict";
import { test } from "node:test";
import { isPackagingFolderName, parseMediaName, parseMediaPath, partSignature, stripPartMarkers, stripSegmentMarkers, titleVariants, withYear } from "./library-parse.js";

const parsed = (relative: string) => {
  const result = parseMediaPath(relative);
  return {
    title: result.title,
    query: result.query,
    year: result.year,
    hints: result.providerHints,
    season: result.season,
    episode: result.episode,
  };
};

test("the examples table is the parser spec", () => {
  assert.deepEqual(parsed("Practical Magic/Practical Magic.mkv"), {
    title: "Practical Magic", query: "Practical Magic", year: undefined, hints: undefined, season: undefined, episode: undefined,
  });
  assert.deepEqual(parsed("Father Ted"), {
    title: "Father Ted", query: "Father Ted", year: undefined, hints: undefined, season: undefined, episode: undefined,
  });
  assert.deepEqual(parsed("Movie Name (2019)/file.mkv"), {
    title: "Movie Name", query: "Movie Name", year: 2019, hints: undefined, season: undefined, episode: undefined,
  });
  assert.deepEqual(parsed("Show Name (2015) {imdb-tt123}"), {
    title: "Show Name", query: "Show Name", year: 2015, hints: { imdb: "tt123" }, season: undefined, episode: undefined,
  });
  assert.deepEqual(parsed("Name [tmdbid-123] [imdbid-tt456].mkv"), {
    title: "Name", query: "Name", year: undefined, hints: { tmdb: "123", imdb: "tt456" }, season: undefined, episode: undefined,
  });
  assert.deepEqual(parsed("Jižanská pohostinnost-Southern Comfort CZ dabing.Dobrodružný Válečný 1981.avi"), {
    title: "Jižanská pohostinnost-Southern Comfort",
    query: "Southern Comfort",
    year: 1981,
    hints: undefined,
    season: undefined,
    episode: undefined,
  });
  assert.deepEqual(parsed("The.Movie.2020.1080p.BluRay.x264-GROUP.mkv"), {
    title: "The Movie", query: "The Movie", year: 2020, hints: undefined, season: undefined, episode: undefined,
  });
  assert.deepEqual(parsed("Internal Affairs (2002)"), {
    title: "Internal Affairs", query: "Internal Affairs", year: 2002, hints: undefined, season: undefined, episode: undefined,
  });
  assert.deepEqual(parsed("The Cut (2014)"), {
    title: "The Cut", query: "The Cut", year: 2014, hints: undefined, season: undefined, episode: undefined,
  });
});

test("a dotted year next to 1080p is a year, digits inside 1080p are not", () => {
  assert.equal(parseMediaPath("The.Movie.2020.1080p.mkv").year, 2020);
  assert.equal(parseMediaPath("Show.1080p.mkv").year, undefined);
  assert.equal(parseMediaPath("Show.2160p.mkv").year, undefined);
});

test("the web of a release is a tag, the Web of a name is a name", () => {
  assert.equal(parseMediaName("Charlotte's Web").title, "Charlotte's Web");
  assert.equal(parseMediaName("Charlotte's Web 2006 1080p WEB-DL x264").title, "Charlotte's Web");
  assert.equal(parseMediaName("Charlotte's.Web.2006.WEBRip.x264").title, "Charlotte's Web");
});

test("brackets separate fields without losing their content", () => {
  const result = parseMediaName("Transformers[2007]DvDrip[Eng]-aXXo");
  assert.equal(result.title, "Transformers");
  assert.equal(result.year, 2007);
});

test("digits glued to SxxExx are not a year", () => {
  const result = parseMediaPath("Show.S2020E01.mkv");
  assert.equal(result.year, undefined);
  assert.notEqual(result.title, "2020");
});

test("Plex and Jellyfin id tags are stripped", () => {
  assert.deepEqual(parseMediaPath("Title {tmdb-99} {tvdb-12}").providerHints, { tmdb: "99", tvdb: "12" });
  assert.deepEqual(parseMediaPath("Title [tvdbid-12]").providerHints, { tvdb: "12" });
  assert.equal(parseMediaPath("Title imdb-tt0816692").providerHints?.imdb, "tt0816692");
});

test("a hyphen without spaces splits a bilingual query", () => {
  const result = parseMediaPath("Jižanská pohostinnost-Southern Comfort");
  assert.equal(result.title, "Jižanská pohostinnost-Southern Comfort");
  assert.equal(result.query, "Southern Comfort");
});

test("a library id is not a parent folder", () => {
  const flat = parseMediaPath("lib_00000001/Heat.1995.1080p.BluRay.x264.mkv");
  assert.equal(flat.title, "Heat");
  assert.equal(flat.year, 1995);
  assert.equal(parseMediaPath("lib_00000001/Heat.mkv").title, "Heat");
  assert.equal(parseMediaPath("lib_00000001/Films/Heat.mkv").title, "Films");
  assert.equal(parseMediaPath("Films/Heat.mkv").title, "Films");
});

test("a folder that only looks like a library id still counts as a parent", () => {
  assert.equal(parseMediaPath("lib_zzzzzzzz/Heat.mkv").title, "lib zzzzzzzz");
  assert.equal(parseMediaPath("lib_0000001/Heat.mkv").title, "lib 0000001");
});

test("a library root folder keeps its own name", () => {
  assert.equal(parseMediaPath("lib_00000001/Heat (1995)").title, "Heat");
});

test("a trailing country tag is read as a country, not as part of the name", () => {
  const office = parseMediaPath("The Office (US)");
  assert.equal(office.title, "The Office");
  assert.equal(office.country, "US");
  assert.equal(parseMediaPath("The Office (UK)").country, "UK");
  assert.equal(parseMediaPath("Doctor Who (2005)").year, 2005, "a parenthesised year is not a country");
  assert.equal(parseMediaPath("Doctor Who (2005)").country, undefined);
});

test("a part signature canonicalises the number, ignores tags and leaves segments alone", () => {
  assert.equal(partSignature("Saw 3", true), partSignature("Saw III", true), "Arabic and Roman spellings are one installment");
  assert.equal(partSignature("Rocky III", true), "part:3");
  assert.notEqual(partSignature("Saw III", true), partSignature("Saw IV", true), "another installment is another part");
  assert.equal(partSignature("Saw III IMAX", true), "part:3", "a release tag is not a part");
  assert.equal(partSignature("Saw III Director's Cut", true), "part:3", "an apostrophe in the tag does not hide the number");
  assert.equal(partSignature("Saw III Extended Edition", true), "part:3");
  assert.equal(partSignature("Nymfomanka - část 1"), "part:1");
  assert.equal(partSignature("Nymfomanka CD2"), "", "a CD half is a segment of one film, not an installment");
  assert.equal(partSignature("Blade Runner 2049", true), "", "a year-sized number is not an installment");
});

test("segment markers collapse while installment markers survive", () => {
  assert.equal(stripSegmentMarkers("dmd twilight cd2"), "dmd twilight", "the CD halves of one film are one name");
  assert.equal(stripSegmentMarkers("godfather part ii"), "godfather part ii", "an installment is no segment");
  assert.equal(stripSegmentMarkers("kill bill vol 2"), "kill bill vol 2");
});

test("a physical segment behind the installment numeral does not hide the installment", () => {
  assert.equal(partSignature("Saw III CD1", true), "part:3", "the first CD of part three is part three");
  assert.equal(partSignature("Saw 3 CD1", true), "part:3", "the Arabic spelling reads the same way");
  assert.equal(partSignature("Apollo 13 CD1", true), "part:13", "and so does a bare number in front of a segment");
  assert.equal(partSignature("Saw III Disc 2", true), "part:3");
  assert.equal(partSignature("Saw III CD1", true), partSignature("Saw III", true), "the split copy is the same installment as the whole one");
  assert.equal(partSignature("Rocky V Disc 1", true), "part:5");
  assert.equal(partSignature("Saw III CD1", false), "part:3", "a Roman numeral needs no bare-numeral permission");
  assert.equal(partSignature("Blade Runner 2049 Disc 1", true), "", "a year-sized number is no installment, segment or not");
  assert.equal(partSignature("Saw CD1", true), "", "a segment alone names no installment");
  assert.equal(partSignature("I Am Legend CD1", true), "", "a Roman-looking word is not the title's trailing numeral");
  assert.equal(partSignature("Kill Bill Vol 1 CD1", true), "part:1", "a spelled-out installment is the title's own");
});

test("the words a matcher drops carry the installment a segment left behind", () => {
  assert.equal(stripPartMarkers("saw iii cd1"), "saw", "scoring compares the film's own words");
  assert.equal(stripPartMarkers("apollo 13 cd1"), "apollo", "the bare number after the title goes with it");
  assert.equal(stripSegmentMarkers("saw iii cd1"), "saw iii", "only the physical half is a segment");
});

test("a number in front of a subtitle is the part the whole name states", () => {
  assert.equal(partSignature("Doba ledová 4: Země v pohybu", true), "part:4");
  assert.equal(partSignature("Hellboy II: The Golden Army", true), "part:2");
  assert.equal(partSignature("Ice Age: Continental Drift", true), "");
  assert.equal(partSignature("Alita: Battle Angel", true), "", "a single-token head names no part");
  assert.equal(partSignature("2001: A Space Odyssey", true), "");
  assert.equal(partSignature("Doba ledová 4: Země v pohybu", false), "", "a bare number still needs the caller's leave");
});

test("a scene name glued with hyphens is read field by field", () => {
  const name = (value: string) => {
    const result = parseMediaName(value);
    return { title: result.title, year: result.year };
  };
  assert.deepEqual(name("REZISTENCE-2015-HDRip-2.0-CZ-titulky - 2.dil"), { title: "REZISTENCE - 2 dil", year: 2015 });
  assert.deepEqual(name("Allegiant.2016.BRRip.XviD.CZtit - 3.dil"), { title: "Allegiant - 3 dil", year: 2016 });
  assert.deepEqual(name("The-Interview-(2014)-TIT"), { title: "The Interview", year: 2014 });
  assert.deepEqual(name("Sirotčinec-slečny-Peregrinové-pro-podivné-děti-(2016)-CZ-titulky"), {
    title: "Sirotčinec slečny Peregrinové pro podivné děti", year: 2016,
  });
  assert.deepEqual(name("Spider-Man"), { title: "Spider-Man", year: undefined }, "one hyphen with no year or quality is the word's own");
  assert.deepEqual(name("WALL-E"), { title: "WALL-E", year: undefined });
  assert.deepEqual(name("K-pop - Lovkyně démonů"), { title: "K-pop - Lovkyně démonů", year: undefined });
});

test("a name is compared and searched in every form worth trying", () => {
  assert.deepEqual(titleVariants(parseMediaName("Alita - Bojový Anděl")), [
    { text: "Alita", side: true },
    { text: "Alita - Bojový Anděl", side: false },
    { text: "Bojový Anděl", side: true },
  ]);
  assert.deepEqual(titleVariants(parseMediaName("Spider-Man")), [{ text: "Spider-Man", side: false }],
    "a hyphen without spaces never splits a name");
  assert.deepEqual(titleVariants(parseMediaName("Na hrane zitrka - Edge of Tomorrow")), [
    { text: "Na hrane zitrka - Edge of Tomorrow", side: false },
    { text: "Na hrane zitrka", side: true },
    { text: "Edge of Tomorrow", side: true },
  ]);
  assert.deepEqual(titleVariants(parseMediaName("Kill Bill - Vol 1")).map((variant) => variant.text),
    ["Kill Bill - Vol 1", "Kill Bill"],
    "a half that is only an installment marker is not a form of the name");
  assert.deepEqual(titleVariants(parseMediaName("Wonder Woman 1984")), [
    { text: "Wonder Woman", side: false },
    { text: "Wonder Woman 1984", side: false, yearTitle: true },
  ]);
});

test("an ampersand and the word 'and' are the same name", () => {
  assert.deepEqual(
    titleVariants(parseMediaName("Lilo & Stitch - Lilo and Stitch")).map((variant) => variant.text),
    ["Lilo & Stitch - Lilo and Stitch", "Lilo & Stitch"],
    "the two spellings of one half fold into one variant",
  );
});

test("only a release-group folder is packaging, never a title or a season", () => {
  assert.equal(isPackagingFolderName("REFF"), true);
  assert.equal(isPackagingFolderName("SPARKS"), true);
  assert.equal(isPackagingFolderName("Alien"), false);
  assert.equal(isPackagingFolderName("UP 2009"), false);
  assert.equal(isPackagingFolderName("2012"), false);
  assert.equal(isPackagingFolderName("S01"), false);
});

test("a title that holds a year keeps it, and the release year is the last one", () => {
  const result = parseMediaName("Blade.Runner.2049.2017.2160p.UHD");
  assert.equal(result.title, "Blade Runner 2049");
  assert.equal(result.year, 2017);
  assert.equal(parseMediaName("2001.A.Space.Odyssey.1968.1080p").title, "2001 A Space Odyssey");
  assert.equal(parseMediaName("2001.A.Space.Odyssey.1968.1080p").year, 1968);
  assert.equal(parseMediaName("The.Matrix.1999.1080p").year, 1999, "a single year is still the year");
  assert.equal(parseMediaName("Blade Runner (2049) 2017 1080p").year, 2017, "a parenthesised title year does not outrank a later release year");
  assert.equal(parseMediaName("Blade Runner 2049 (2017)").year, 2017, "the final parenthesised year is still a release year");
  assert.equal(parseMediaName("Movie.2017.Alternate.2017.1080p").title, "Movie 2017 Alternate", "only the final repeated year is removed");
});

test("a file holding several episodes is read as its first one", () => {
  for (const name of ["The.Office.US.S02E01E02", "The.Office.US.S02E01-E02", "The Office US S02E01-02"]) {
    const result = parseMediaName(name);
    assert.equal(result.title, "The Office US", name);
    assert.equal(result.season, 2, name);
    assert.equal(result.episode, 1, name);
  }
});

test("a Czech or Slovak dub or subtitle phrase is not part of the title", () => {
  const title = (name: string) => parseMediaName(name).title;
  for (const name of [
    "Film cesky dabing", "Film český dabing", "Film Česky Dabing", "Film ČESKÉ ZNĚNÍ", "Film ceske zneni",
    "Film slovenský dabing", "Film slovensky dabing", "Film CZ-titulky", "Film české titulky", "Film ceske titulky",
    "Film.cesky.dabing", "Film_ceske_titulky",
  ]) assert.equal(title(name), "Film", name);
  assert.deepEqual(
    { ...parseMediaName("Pelisky 1999 cesky dabing") },
    { title: "Pelisky", query: "Pelisky", year: 1999, yearTitle: "Pelisky 1999" },
  );
  // The same name written in decomposed form reads the same.
  assert.equal(title("Film český dabing".normalize("NFD")), "Film");
});

test("words that only look like a language phrase stay in the title", () => {
  const title = (name: string) => parseMediaName(name).title;
  assert.equal(title("Český sen"), "Český sen");
  assert.equal(title("Slovenský příběh"), "Slovenský příběh");
  assert.equal(title("It dabing 2017"), "It");
  // What follows the phrase is not presumed to be an uploader.
  assert.equal(title("Film CZ dabing Návrat"), "Film Návrat");
  assert.equal(title("Neceskydabing"), "Neceskydabing");
  const series = parseMediaName("Show S02E03 cesky dabing");
  assert.deepEqual({ title: series.title, season: series.season, episode: series.episode }, { title: "Show", season: 2, episode: 3 });
  const country = parseMediaName("The Office cesky dabing (US)");
  assert.deepEqual({ title: country.title, country: country.country }, { title: "The Office", country: "US" });
});

test("an episode tag between dashes leaves one dash, not two", () => {
  const playgroup = parseMediaPath("Prasátko Peppa - S01E06 - The Playgroup.mp4");
  assert.equal(playgroup.title, "Prasátko Peppa - The Playgroup");
  assert.equal(playgroup.season, 1);
  assert.equal(playgroup.episode, 6);
  assert.doesNotMatch(playgroup.query, /^-|- -/);
  assert.equal(parseMediaPath("Show - 1x02 - Pilot.mkv").title, "Show - Pilot");
  assert.equal(parseMediaPath("Show - S01E02.mkv").title, "Show");
});

test("release names are read as the film before the release words", () => {
  for (const [name, title] of [
    ["The.Matrix.1999.1080p.BluRay.x264-GROUP", "The Matrix"],
    ["Dune.Part.Two.2024.1080p.WEB-DL.DDP5.1.H.264-FLUX", "Dune Part Two"],
    ["Oppenheimer.2023.2160p.UHD.BluRay.REMUX.HDR.DTS-HD.MA.5.1.HEVC-GRP", "Oppenheimer"],
    ["Barbie.2023.1080p.AMZN.WEB-DL.DDP5.1.Atmos.H.264-GRP", "Barbie"],
    ["Tenet.2020.1080p.WEBRip.AAC5.1.x265", "Tenet"],
    ["Heat (1995) [1080p] [BluRay] [5.1] [YTS.MX]", "Heat"],
    ["Avatar.The.Way.of.Water.2022.HYBRID.2160p.MULTI.DV.HDR10", "Avatar The Way of Water"],
    ["Sám doma 1990 dvdrip cz dab", "Sám doma"],
    ["Vlastníci CZ 2019 1080p CSFD 80%", "Vlastníci"],
    ["Pelíšky (1999) CZ DVDRip", "Pelíšky"],
    ["Nosferatu.2024.EXTENDED.1080p.BluRay.DDP7.1.x265.10bit-GRP", "Nosferatu"],
    ["Zootopia.2.2025.1080p.NF.WEB-DL.CZ.EN.DD5.1.H.264", "Zootopia 2"],
    ["Gladiátor II (2024) CZ Dabing FullHD", "Gladiátor II"],
    ["Spider-Man.No.Way.Home.2021.IMAX.1080p.DSNP.WEB-DL.DDP5.1.H.264-GRP", "Spider-Man No Way Home"],
    ["Amelie z Montmartru 2001 BRRip XviD CZ", "Amelie z Montmartru"],
  ]) assert.equal(parseMediaName(name).title, title, name);
});

test("a year can be part of the title or the release year", () => {
  assert.deepEqual(parseMediaName("1917"), { title: "1917", query: "1917" });
  assert.deepEqual(parseMediaName("2012"), { title: "2012", query: "2012" });
  assert.deepEqual(parseMediaName("1917.1080p.BluRay"), { title: "1917", query: "1917" });
  assert.deepEqual(parseMediaName("1917 (2019)"), { title: "1917", query: "1917", year: 2019 });
  assert.equal(parseMediaName("Blade Runner 2049").title, "Blade Runner 2049");
  assert.equal("yearTitle" in parseMediaName("Blade Runner 2049 2017"), false);
  assert.equal("yearTitle" in parseMediaName("Heat (1995)"), false);
  assert.equal("yearTitle" in parseMediaName("Transformers[2007]DvDrip[Eng]-aXXo"), false);

  assert.deepEqual(parseMediaName("Wonder Woman 1984"), {
    title: "Wonder Woman", query: "Wonder Woman", year: 1984, yearTitle: "Wonder Woman 1984",
  });
  assert.deepEqual(parseMediaName("2001 A Space Odyssey"), {
    title: "A Space Odyssey", query: "A Space Odyssey", year: 2001, yearTitle: "2001 A Space Odyssey",
  });
  const future = `${new Date().getFullYear() + 2}`;
  assert.equal(parseMediaName(`Future Film ${future}`).title, `Future Film ${future}`);
});

test("year readings switch without reparsing", () => {
  const parsed = parseMediaName("Wonder Woman 1984");
  assert.equal(withYear(parsed), parsed);
  assert.deepEqual(withYear(parsed, 1984), { title: "Wonder Woman", query: "Wonder Woman", year: 1984 });
  assert.deepEqual(withYear(parsed, 2020), { title: "Wonder Woman 1984", query: "Wonder Woman 1984", year: 2020 });

  const ordinary = parseMediaName("Heat (1995)");
  assert.deepEqual(withYear(ordinary, 1996), { title: "Heat", query: "Heat", year: 1996 });
});

test("article, season and language forms keep their ordinary meanings", () => {
  assert.deepEqual(parseMediaName("Matrix, The (1999)"), { title: "The Matrix", query: "The Matrix", year: 1999 });
  assert.deepEqual(parseMediaName("Fallout.S01.2160p.AMZN.WEB-DL.DDP5.1.HDR.H.265-GRP"), {
    title: "Fallout", query: "Fallout", season: 1,
  });
  assert.deepEqual(parseMediaName("The.Bear.S01E01.1080p.WEB.H264-GRP"), {
    title: "The Bear", query: "The Bear", season: 1, episode: 1,
  });
  assert.equal(parseMediaName("Show - 1x02 - Pilot").title, "Show - Pilot");
  for (const name of ["Film CZ dab", "Film CZ.tit"]) assert.equal(parseMediaName(name).title, "Film", name);
  assert.equal(parseMediaName("Allegiant.2016.BRRip.XviD.CZtit - 3.dil").title, "Allegiant - 3 dil");
});

test("ordinary titles around release-like words do not change", () => {
  for (const [name, title, query, year] of [
    ["Charlotte's Web", "Charlotte's Web", "Charlotte's Web", undefined],
    ["Český sen", "Český sen", "Český sen", undefined],
    ["Malý princ", "Malý princ", "Malý princ", undefined],
    ["Čarodějky", "Čarodějky", "Čarodějky", undefined],
    ["V", "V", "V", undefined],
    ["X", "X", "X", undefined],
    ["Apollo 13", "Apollo 13", "Apollo 13", undefined],
    ["Kill Bill Vol 2", "Kill Bill Vol 2", "Kill Bill Vol 2", undefined],
    ["300 (2006)", "300", "300", 2006],
    ["Se7en", "Se7en", "Se7en", undefined],
    ["WALL-E", "WALL-E", "WALL-E", undefined],
    ["The Hybrid", "The Hybrid", "The Hybrid", undefined],
    ["Generation 4K Story", "Generation Story", "Generation Story", undefined],
    ["K-pop - Lovkyně démonů", "K-pop - Lovkyně démonů", "K-pop", undefined],
    ["Rudá jako rubín - Rubinrot 2013 - 1.dil", "Rudá jako rubín - Rubinrot - 1 dil", "Rudá jako rubín - Rubinrot - 1 dil", 2013],
  ] as const) {
    const result = parseMediaName(name);
    assert.deepEqual({ title: result.title, query: result.query, year: result.year, yearTitle: result.yearTitle },
      { title, query, year, yearTitle: undefined }, name);
  }
});

test("a title statement behind the release words keeps the name intact", () => {
  assert.deepEqual(
    (({ title, year }) => ({ title, year }))(parseMediaName("Rocky.1976.Part.2.1080p")),
    { title: "Rocky Part 2", year: 1976 },
  );
  assert.deepEqual(
    (({ title, year }) => ({ title, year }))(parseMediaName("Dune.1984.1080p.trailer")),
    { title: "Dune trailer", year: 1984 },
  );
  assert.deepEqual(
    (({ title, year }) => ({ title, year }))(parseMediaName("Dune.1080p.1984")),
    { title: "Dune", year: 1984 },
  );
  assert.deepEqual(
    (({ title, year }) => ({ title, year }))(parseMediaName("Rocky.1080p.2")),
    { title: "Rocky 2", year: undefined },
  );
  const tagged = parseMediaName("Film.1080p.S01E02");
  assert.deepEqual(
    { title: tagged.title, season: tagged.season, episode: tagged.episode },
    { title: "Film", season: 1, episode: 2 },
  );
  const crossed = parseMediaName("Film.1080p.1x02");
  assert.deepEqual(
    { title: crossed.title, season: crossed.season, episode: crossed.episode },
    { title: "Film", season: 1, episode: 2 },
  );
});

test("ordinary release tails are still cut", () => {
  for (const [name, title] of [
    ["Film.2010.1080p.DDP5.1.H.264-GRP", "Film"],
    ["Show.S01E01.720p.WEBRip.AAC2.0.h.264-GRP", "Show"],
  ]) assert.equal(parseMediaName(name).title, title, name);
});

test("trimming a long separator run stays linear", () => {
  const name = `Heat${".".repeat(150_000)}1080p`;
  const started = performance.now();
  assert.equal(parseMediaName(name).title, "Heat");
  assert.ok(performance.now() - started < 250, "a long run of separators must not go quadratic");
});

test("a cut inside a bracket or before a hyphen leaves no loose end", () => {
  const read = (name: string) => { const { title, year } = parseMediaName(name); return { title, year }; };
  assert.deepEqual(read("Osm hrozných (2015, cz+eng, tit. cz, 1080p)"), { title: "Osm hrozných", year: 2015 });
  assert.deepEqual(read("Heat (1080p BluRay)"), { title: "Heat", year: undefined });
  assert.deepEqual(read("Grimm-S03E11.HDTV.XviD-GRP-cz-titulky"), { title: "Grimm", year: undefined });
  assert.deepEqual(read("Kazišuci-cz tit_2018"), { title: "Kazišuci", year: 2018 });
});

test("a word that marks an extra counts also before the release words", () => {
  assert.match(parseMediaName("Dune.1984.trailer.1080p.x264").title, /trailer/);
});

test("an episode behind the year keeps its number and still loses the release words", () => {
  const { title, year, season, episode } = parseMediaName("Hawaii.Five-0.2010.S01E04.HDTV.XviD-GRP");
  assert.deepEqual({ title, year, season, episode }, { title: "Hawaii Five-0", year: 2010, season: 1, episode: 4 });
  assert.equal(partSignature(parseMediaName("Rocky.1976.Part.2.1080p.x264-GRP").title), "part:2");
});

test("a bare number between the year and the release words, or behind the picture, is a part", () => {
  assert.equal(partSignature(parseMediaName("Rocky.1976.II.1080p").title), "part:2");
  assert.equal(parseMediaName("Rocky.1080p.x264.2").title, "Rocky 2");
  assert.equal(parseMediaName("Heat.1995.1080p.DDP5.1").title, "Heat");
});
